using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.Core.Services;

/// <summary>
/// Comprehensive validation service for SIP trunks and extensions
/// Provides detailed validation for FreePBX and other SIP systems
/// </summary>
public class SIPValidationService
{
    private readonly ILogger<SIPValidationService>? _logger;

    public SIPValidationService(ILogger<SIPValidationService>? logger = null)
    {
        _logger = logger;
    }

    /// <summary>
    /// Validation result with detailed information
    /// </summary>
    public class ValidationResult
    {
        public bool IsValid { get; set; }
        public List<ValidationIssue> Issues { get; set; } = new();
        public List<string> Warnings { get; set; } = new();
        public List<string> Recommendations { get; set; } = new();
    }

    public class ValidationIssue
    {
        public string Field { get; set; } = string.Empty;
        public string Severity { get; set; } = "Error"; // Error, Warning, Info
        public string Message { get; set; } = string.Empty;
        public string? FreePBXSpecific { get; set; }
    }

    /// <summary>
    /// Extract string value from transport parameter (handles ComboBoxItem objects)
    /// </summary>
    private string ExtractTransportValue(object? transport)
    {
        if (transport == null)
            return "UDP"; // Default to UDP
            
        // If it's already a string, validate and return it
        if (transport is string str)
        {
            // Check if it's a corrupted string (contains ComboBoxItem type name)
            if (str.Contains("ComboBoxItem") || str == "Avalonia.Controls.ComboBoxItem")
            {
                return "UDP"; // Return default if corrupted
            }
            // Validate it's a valid transport
            if (str.Equals("UDP", StringComparison.OrdinalIgnoreCase) ||
                str.Equals("TCP", StringComparison.OrdinalIgnoreCase) ||
                str.Equals("TLS", StringComparison.OrdinalIgnoreCase))
            {
                return str.ToUpper(); // Normalize to uppercase
            }
            // If invalid string, return default
            return "UDP";
        }
            
        // If it's a ComboBoxItem (from Avalonia), extract the Content
        var transportType = transport.GetType();
        var typeName = transportType.Name;
        
        // Check for ComboBoxItem by name (works even if type isn't directly accessible)
        if (typeName == "ComboBoxItem" || typeName.Contains("ComboBoxItem"))
        {
            try
            {
                // Try to get Content property via reflection
                var contentProperty = transportType.GetProperty("Content");
                if (contentProperty != null)
                {
                    var content = contentProperty.GetValue(transport);
                    if (content != null)
                    {
                        // Content might be a string or another object
                        if (content is string contentStr)
                        {
                            // Validate the content string
                            if (contentStr.Equals("UDP", StringComparison.OrdinalIgnoreCase) ||
                                contentStr.Equals("TCP", StringComparison.OrdinalIgnoreCase) ||
                                contentStr.Equals("TLS", StringComparison.OrdinalIgnoreCase))
                            {
                                return contentStr.ToUpper();
                            }
                        }
                        else
                        {
                            var contentStrValue = content.ToString();
                            if (!string.IsNullOrWhiteSpace(contentStrValue) &&
                                (contentStrValue.Equals("UDP", StringComparison.OrdinalIgnoreCase) ||
                                 contentStrValue.Equals("TCP", StringComparison.OrdinalIgnoreCase) ||
                                 contentStrValue.Equals("TLS", StringComparison.OrdinalIgnoreCase)))
                            {
                                return contentStrValue.ToUpper();
                            }
                        }
                    }
                }
                
                // Try Tag property as fallback
                var tagProperty = transportType.GetProperty("Tag");
                if (tagProperty != null)
                {
                    var tag = tagProperty.GetValue(transport);
                    if (tag is string tagStr && 
                        (tagStr.Equals("UDP", StringComparison.OrdinalIgnoreCase) ||
                         tagStr.Equals("TCP", StringComparison.OrdinalIgnoreCase) ||
                         tagStr.Equals("TLS", StringComparison.OrdinalIgnoreCase)))
                    {
                        return tagStr.ToUpper();
                    }
                }
            }
            catch (Exception ex)
            {
                _logger?.LogWarning("Error extracting ComboBoxItem content: {Error}", ex.Message);
                // Fall through to default
            }
        }
        
        // Fallback: try ToString() but validate the result
        var toStringResult = transport.ToString();
        if (!string.IsNullOrWhiteSpace(toStringResult))
        {
            // Check if ToString() returned a valid transport
            if (toStringResult.Equals("UDP", StringComparison.OrdinalIgnoreCase) ||
                toStringResult.Equals("TCP", StringComparison.OrdinalIgnoreCase) ||
                toStringResult.Equals("TLS", StringComparison.OrdinalIgnoreCase))
            {
                return toStringResult.ToUpper();
            }
        }
        
        // Last resort: return default
        _logger?.LogWarning("Could not extract transport value from {Type}, defaulting to UDP", transportType.Name);
        return "UDP";
    }

    /// <summary>
    /// Validate outgoing SIP trunk configuration
    /// </summary>
    public async Task<ValidationResult> ValidateOutgoingTrunkAsync(
        string trunkName,
        string host,
        int port,
        object? transport, // Changed to object to handle ComboBoxItem
        string? username,
        string? password,
        string? realm,
        bool useSrtp,
        int maxConcurrentCalls = 1000,
        bool registerTrunk = true,
        int registrationInterval = 3600,
        CancellationToken cancellationToken = default)
    {
        var result = new ValidationResult { IsValid = true };
        
        // Extract transport string value
        var transportStr = ExtractTransportValue(transport);

        _logger?.LogInformation("Validating outgoing trunk: {TrunkName} to {Host}:{Port}", trunkName, host, port);

        // 1. Trunk Name validation
        if (string.IsNullOrWhiteSpace(trunkName))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Trunk Name",
                Severity = "Error",
                Message = "Trunk name is required",
                FreePBXSpecific = "FreePBX trunk names must be alphanumeric and may contain hyphens/underscores"
            });
            result.IsValid = false;
        }
        else if (trunkName.Length > 50)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Trunk Name",
                Severity = "Warning",
                Message = "Trunk name is longer than recommended (50 characters)"
            });
        }

        // 2. Host validation
        if (string.IsNullOrWhiteSpace(host))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Host",
                Severity = "Error",
                Message = "Host address is required",
                FreePBXSpecific = "FreePBX typically uses the server's IP address or hostname"
            });
            result.IsValid = false;
        }
        else
        {
            // Validate host format
            if (!IsValidHost(host))
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Host",
                    Severity = "Error",
                    Message = $"Invalid host format: '{host}'",
                    FreePBXSpecific = "FreePBX host should be an IP address (e.g., 192.168.1.100) or valid hostname"
                });
                result.IsValid = false;
            }
            else
            {
                // Test DNS resolution
                var (resolved, resolutionError) = await ResolveHostAsync(host, cancellationToken);
                if (!resolved)
                {
                    result.Issues.Add(new ValidationIssue
                    {
                        Field = "Host",
                        Severity = "Error",
                        Message = $"Cannot resolve hostname: {resolutionError}",
                        FreePBXSpecific = "If using hostname, ensure DNS is configured or use IP address instead"
                    });
                    result.IsValid = false;
                }
            }
        }

        // 3. Port validation
        if (port <= 0 || port > 65535)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Port",
                Severity = "Error",
                Message = $"Invalid port number: {port}. Must be between 1 and 65535",
                FreePBXSpecific = "FreePBX default SIP port is 5060 (UDP/TCP) or 5061 (TLS)"
            });
            result.IsValid = false;
        }
        else
        {
            // Common port checks
            if (transport == "TLS" && port == 5060)
            {
                result.Warnings.Add("TLS typically uses port 5061, not 5060");
            }
            if (transport == "UDP" && port == 5061)
            {
                result.Warnings.Add("UDP typically uses port 5060, not 5061");
            }
        }

        // 4. Transport validation
        if (string.IsNullOrWhiteSpace(transportStr) || !new[] { "UDP", "TCP", "TLS" }.Contains(transportStr.ToUpper()))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Transport",
                Severity = "Error",
                Message = $"Invalid transport: '{transportStr}'. Must be UDP, TCP, or TLS",
                FreePBXSpecific = "FreePBX supports UDP (default), TCP, and TLS. UDP is most common."
            });
            result.IsValid = false;
        }

        // 5. Authentication validation
        if (string.IsNullOrWhiteSpace(username))
        {
            result.Warnings.Add("Username is empty. Some FreePBX trunks require authentication");
            result.Recommendations.Add("Check FreePBX trunk settings to see if authentication is required");
        }
        else if (username.Length > 100)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Username",
                Severity = "Warning",
                Message = "Username is longer than recommended (100 characters)"
            });
        }

        if (string.IsNullOrWhiteSpace(password))
        {
            result.Warnings.Add("Password is empty. Authentication may fail if required by FreePBX");
        }
        else if (password.Length < 6)
        {
            result.Warnings.Add("Password is very short. FreePBX may require stronger passwords");
        }

        // 6. Realm validation
        if (!string.IsNullOrWhiteSpace(realm) && !IsValidHost(realm))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Realm",
                Severity = "Warning",
                Message = $"Realm format may be invalid: '{realm}'",
                FreePBXSpecific = "Realm should match the host or be the FreePBX domain"
            });
        }

        // 7. Network connectivity test
        if (!string.IsNullOrWhiteSpace(host) && port > 0 && port <= 65535)
        {
            var (connected, connectError) = await TestConnectivityAsync(host, port, transportStr, cancellationToken);
            if (!connected)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Network Connectivity",
                    Severity = "Error",
                    Message = $"Cannot connect to {host}:{port}",
                    FreePBXSpecific = GetFreePBXTroubleshootingSteps(host, port, connectError)
                });
                result.IsValid = false;
            }
        }

        // 8. SRTP validation
        if (useSrtp && transportStr != "TLS")
        {
            result.Warnings.Add("SRTP is enabled but transport is not TLS. SRTP typically requires TLS transport");
        }

        // 9. Max Concurrent Calls validation
        if (maxConcurrentCalls <= 0)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Max Concurrent Calls",
                Severity = "Error",
                Message = "Max concurrent calls must be greater than 0",
                FreePBXSpecific = "Set a reasonable limit based on your FreePBX capacity (typically 100-10000)"
            });
            result.IsValid = false;
        }
        else if (maxConcurrentCalls > 10000)
        {
            result.Warnings.Add($"Max concurrent calls ({maxConcurrentCalls}) is very high. Ensure your system can handle this load");
        }
        else if (maxConcurrentCalls < 10)
        {
            result.Warnings.Add("Max concurrent calls is very low. Consider increasing for meaningful load testing");
        }

        // 10. Registration Interval validation (if trunk registration is enabled)
        if (registerTrunk)
        {
            if (registrationInterval < 60)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Registration Interval",
                    Severity = "Error",
                    Message = $"Registration interval ({registrationInterval}s) is too short. Minimum is 60 seconds",
                    FreePBXSpecific = "FreePBX typically uses 3600 seconds (1 hour) for trunk registration intervals"
                });
                result.IsValid = false;
            }
            else if (registrationInterval > 86400)
            {
                result.Warnings.Add($"Registration interval ({registrationInterval}s = {registrationInterval / 3600}h) is longer than 24 hours. This may cause registration to expire");
            }
            else if (registrationInterval < 300)
            {
                result.Warnings.Add($"Registration interval ({registrationInterval}s) is shorter than recommended. FreePBX typically uses 3600 seconds");
            }
        }

        // 11. RTP Port Range validation
        if (maxConcurrentCalls > 0)
        {
            // Estimate RTP ports needed (2 ports per call: RTP and RTCP)
            var estimatedPortsNeeded = maxConcurrentCalls * 2;
            // Note: RTP port validation would be added here if RTP port range is passed to validation
        }

        // FreePBX-specific recommendations
        if (result.IsValid)
        {
            result.Recommendations.Add("Verify FreePBX trunk is configured to accept connections from this IP");
            result.Recommendations.Add("Check FreePBX firewall rules allow SIP traffic");
            result.Recommendations.Add("Ensure FreePBX SIP service is running: systemctl status asterisk");
        }

        return result;
    }
    
    /// <summary>
    /// Validate RTP port range configuration
    /// </summary>
    public ValidationResult ValidateRtpPortRange(int rtpPortMin, int rtpPortMax, int maxConcurrentCalls = 1000)
    {
        var result = new ValidationResult { IsValid = true };
        
        // RTP ports must be even numbers (RFC 3550)
        if (rtpPortMin % 2 != 0)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "RTP Port Min",
                Severity = "Error",
                Message = $"RTP port must be an even number (RFC 3550). Current value: {rtpPortMin}",
                FreePBXSpecific = "RTP uses even ports, RTCP uses the next odd port"
            });
            result.IsValid = false;
        }
        
        if (rtpPortMax % 2 != 0)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "RTP Port Max",
                Severity = "Error",
                Message = $"RTP port must be an even number (RFC 3550). Current value: {rtpPortMax}",
                FreePBXSpecific = "RTP uses even ports, RTCP uses the next odd port"
            });
            result.IsValid = false;
        }
        
        // Port range validation
        if (rtpPortMin < 1024)
        {
            result.Warnings.Add("RTP port minimum is below 1024. Ports below 1024 are typically reserved for system services");
        }
        
        if (rtpPortMin >= rtpPortMax)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "RTP Port Range",
                Severity = "Error",
                Message = $"RTP port minimum ({rtpPortMin}) must be less than maximum ({rtpPortMax})",
                FreePBXSpecific = "Ensure sufficient port range for concurrent calls"
            });
            result.IsValid = false;
        }
        
        // Check if port range is sufficient for max concurrent calls
        // Each call needs 2 ports (RTP + RTCP), so we need at least maxConcurrentCalls * 2 ports
        var availablePorts = (rtpPortMax - rtpPortMin) / 2; // Divide by 2 because RTP uses even ports
        if (availablePorts < maxConcurrentCalls)
        {
            result.Warnings.Add($"RTP port range ({rtpPortMin}-{rtpPortMax}) may be insufficient for {maxConcurrentCalls} concurrent calls. Each call requires 2 ports (RTP + RTCP)");
        }
        
        if (rtpPortMax > 65535)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "RTP Port Max",
                Severity = "Error",
                Message = $"RTP port maximum ({rtpPortMax}) exceeds maximum port number (65535)",
                FreePBXSpecific = "Port numbers must be between 1 and 65535"
            });
            result.IsValid = false;
        }
        
        return result;
    }
    
    /// <summary>
    /// Validate STUN server configuration
    /// </summary>
    public async Task<ValidationResult> ValidateSTUNServerAsync(string? stunServerHost, int stunServerPort, CancellationToken cancellationToken = default)
    {
        var result = new ValidationResult { IsValid = true };
        
        if (string.IsNullOrWhiteSpace(stunServerHost))
        {
            return result; // STUN is optional
        }
        
        // Validate STUN server host
        if (!IsValidHost(stunServerHost))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "STUN Server",
                Severity = "Error",
                Message = $"Invalid STUN server hostname: '{stunServerHost}'",
                FreePBXSpecific = "STUN server should be a valid hostname or IP address"
            });
            result.IsValid = false;
        }
        
        // Validate STUN port
        if (stunServerPort <= 0 || stunServerPort > 65535)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "STUN Port",
                Severity = "Error",
                Message = $"Invalid STUN server port: {stunServerPort}",
                FreePBXSpecific = "STUN typically uses port 3478 (standard) or 5349 (TLS)"
            });
            result.IsValid = false;
        }
        
        // Test STUN server connectivity if host and port are valid
        if (result.IsValid && !string.IsNullOrWhiteSpace(stunServerHost))
        {
            var (connected, connectError) = await TestConnectivityAsync(stunServerHost, stunServerPort, "UDP", cancellationToken);
            if (!connected)
            {
                result.Warnings.Add($"Cannot connect to STUN server {stunServerHost}:{stunServerPort}. STUN may not work correctly.");
                result.Recommendations.Add("Verify STUN server is accessible and firewall allows UDP traffic on port " + stunServerPort);
            }
        }
        
        return result;
    }

    /// <summary>
    /// Validate incoming trunk configuration (when app acts as SIP server)
    /// </summary>
    public async Task<ValidationResult> ValidateIncomingTrunkAsync(
        int listenPort,
        object? transport, // Changed to object to handle ComboBoxItem
        CancellationToken cancellationToken = default)
    {
        var result = new ValidationResult { IsValid = true };
        
        // Extract transport string value
        var transportStr = ExtractTransportValue(transport);

        _logger?.LogInformation("Validating incoming trunk listener on port {Port} via {Transport}", listenPort, transportStr);

        // 1. Port validation
        if (listenPort <= 0 || listenPort > 65535)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Listen Port",
                Severity = "Error",
                Message = $"Invalid port number: {listenPort}",
                FreePBXSpecific = "Use port 5060 for UDP/TCP or 5061 for TLS"
            });
            result.IsValid = false;
        }
        else
        {
            // Check if port is already in use
            var (portAvailable, portError) = await CheckPortAvailableAsync(listenPort, transportStr, cancellationToken);
            if (!portAvailable)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Listen Port",
                    Severity = "Error",
                    Message = $"Port {listenPort} is already in use or cannot be bound",
                    FreePBXSpecific = $"Another application may be using port {listenPort}. Check with: netstat -ano | findstr {listenPort}"
                });
                result.IsValid = false;
            }
        }

        // 2. Transport validation
        if (string.IsNullOrWhiteSpace(transportStr) || !new[] { "UDP", "TCP", "TLS" }.Contains(transportStr.ToUpper()))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Transport",
                Severity = "Error",
                Message = $"Invalid transport protocol: '{transportStr}'. Must be UDP, TCP, or TLS",
                FreePBXSpecific = "FreePBX typically uses UDP for SIP trunks"
            });
            result.IsValid = false;
        }

        // 3. Firewall recommendations
        result.Recommendations.Add($"Ensure Windows Firewall allows incoming connections on port {listenPort}");
        result.Recommendations.Add("Configure FreePBX to send trunk registrations to this application's IP and port");

        return result;
    }

    /// <summary>
    /// Validate extension pool configuration
    /// </summary>
    public async Task<ValidationResult> ValidateExtensionPoolAsync(
        string poolName,
        string baseExtension,
        int extensionCount,
        string domain,
        string? username,
        string? password,
        bool autoRegister = true,
        int registrationInterval = 3600,
        CancellationToken cancellationToken = default)
    {
        var result = new ValidationResult { IsValid = true };

        _logger?.LogInformation("Validating extension pool: {PoolName} with {Count} extensions", poolName, extensionCount);

        // 1. Pool name validation
        if (string.IsNullOrWhiteSpace(poolName))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Pool Name",
                Severity = "Error",
                Message = "Pool name is required"
            });
            result.IsValid = false;
        }

        // 2. Base extension validation
        if (string.IsNullOrWhiteSpace(baseExtension))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Base Extension",
                Severity = "Error",
                Message = "Base extension is required",
                FreePBXSpecific = "FreePBX extensions are typically 3-5 digits (e.g., 1000, 2000)"
            });
            result.IsValid = false;
        }
        else
        {
            if (!Regex.IsMatch(baseExtension, @"^\d+$"))
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Base Extension",
                    Severity = "Error",
                    Message = "Base extension must be numeric",
                    FreePBXSpecific = "FreePBX extensions are numeric only"
                });
                result.IsValid = false;
            }

            if (baseExtension.Length > 10)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Base Extension",
                    Severity = "Warning",
                    Message = "Base extension is unusually long"
                });
            }
        }

        // 3. Extension count validation
        if (extensionCount <= 0)
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Extension Count",
                Severity = "Error",
                Message = "Extension count must be greater than 0"
            });
            result.IsValid = false;
        }
        else if (extensionCount > 1000)
        {
            result.Warnings.Add("Large extension pools (>1000) may impact performance");
        }

        // 4. Domain validation
        if (string.IsNullOrWhiteSpace(domain))
        {
            result.Issues.Add(new ValidationIssue
            {
                Field = "Domain",
                Severity = "Error",
                Message = "Domain is required",
                FreePBXSpecific = "FreePBX domain is typically the server hostname or IP (e.g., freepbx.example.com or 192.168.1.100)"
            });
            result.IsValid = false;
        }
        else
        {
            if (!IsValidHost(domain))
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Domain",
                    Severity = "Warning",
                    Message = $"Domain format may be invalid: '{domain}'",
                    FreePBXSpecific = "Domain should match FreePBX SIP domain setting"
                });
            }
        }

        // 5. Authentication validation
        if (string.IsNullOrWhiteSpace(username))
        {
            result.Warnings.Add("Username is empty. Extensions may require individual authentication");
        }

        if (string.IsNullOrWhiteSpace(password))
        {
            result.Warnings.Add("Password is empty. Extensions may require individual authentication");
        }

        // 6. Range validation
        if (!string.IsNullOrWhiteSpace(baseExtension) && int.TryParse(baseExtension, out var baseNum))
        {
            var lastExtension = baseNum + extensionCount - 1;
            if (lastExtension > 999999)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Extension Range",
                    Severity = "Warning",
                    Message = $"Extension range extends to {lastExtension}, which is very large"
                });
            }
            
            // Check for overlapping ranges (basic check)
            if (baseNum < 0)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Base Extension",
                    Severity = "Error",
                    Message = "Base extension cannot be negative",
                    FreePBXSpecific = "FreePBX extensions are positive integers"
                });
                result.IsValid = false;
            }
        }

        // 7. Registration Interval validation (if auto-register is enabled)
        if (autoRegister)
        {
            if (registrationInterval < 60)
            {
                result.Issues.Add(new ValidationIssue
                {
                    Field = "Registration Interval",
                    Severity = "Error",
                    Message = $"Registration interval ({registrationInterval}s) is too short. Minimum is 60 seconds",
                    FreePBXSpecific = "FreePBX typically uses 3600 seconds (1 hour) for extension registration intervals"
                });
                result.IsValid = false;
            }
            else if (registrationInterval > 86400)
            {
                result.Warnings.Add($"Registration interval ({registrationInterval}s = {registrationInterval / 3600}h) is longer than 24 hours. Extensions may need to re-register more frequently");
            }
            else if (registrationInterval < 300)
            {
                result.Warnings.Add($"Registration interval ({registrationInterval}s) is shorter than recommended. FreePBX typically uses 3600 seconds");
            }
        }

        // FreePBX-specific recommendations
        result.Recommendations.Add("Verify extensions exist in FreePBX and are configured for SIP");
        result.Recommendations.Add("Check FreePBX extension passwords match the configured passwords");
        result.Recommendations.Add("Ensure FreePBX allows registrations from this application's IP");

        return result;
    }

    private bool IsValidHost(string host)
    {
        if (string.IsNullOrWhiteSpace(host))
            return false;

        // Check if it's a valid IP address
        if (IPAddress.TryParse(host, out _))
            return true;

        // Check if it's a valid hostname (basic check)
        // Hostname should contain only letters, numbers, dots, and hyphens
        return Regex.IsMatch(host, @"^[a-zA-Z0-9]([a-zA-Z0-9\-\.]*[a-zA-Z0-9])?$") && host.Length <= 253;
    }

    private async Task<(bool Resolved, string? Error)> ResolveHostAsync(string host, CancellationToken cancellationToken)
    {
        try
        {
            // If it's already an IP, it's resolved
            if (IPAddress.TryParse(host, out _))
                return (true, null);

            var hostEntry = await Dns.GetHostEntryAsync(host);
            return (hostEntry.AddressList.Length > 0, null);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    private async Task<(bool Connected, string? Error)> TestConnectivityAsync(
        string host, int port, string transport, CancellationToken cancellationToken)
    {
        try
        {
            IPAddress? ipAddress = null;
            
            // Resolve hostname
            if (IPAddress.TryParse(host, out var parsedIp))
            {
                ipAddress = parsedIp;
            }
            else
            {
                try
                {
                    var hostEntry = await Dns.GetHostEntryAsync(host);
                    ipAddress = hostEntry.AddressList.FirstOrDefault();
                }
                catch
                {
                    return (false, "Cannot resolve hostname");
                }
            }

            if (ipAddress == null)
                return (false, "Could not resolve IP address");

            if (string.Equals(transport, "UDP", StringComparison.OrdinalIgnoreCase))
            {
                using var udpClient = new UdpClient();
                udpClient.Connect(ipAddress, port);

                var localIp = Dns.GetHostAddresses(Dns.GetHostName())
                    .FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork)?.ToString() ?? "127.0.0.1";

                var branch = Guid.NewGuid().ToString("N");
                var callId = Guid.NewGuid().ToString("N");

                var optionsMessage =
                    $"OPTIONS sip:{host}:{port} SIP/2.0\r\n" +
                    $"Via: SIP/2.0/UDP {localIp};branch=z9hG4bK{branch}\r\n" +
                    $"Max-Forwards: 70\r\n" +
                    $"To: <sip:{host}>\r\n" +
                    $"From: <sip:validation@{localIp}>;tag={branch.Substring(0, 8)}\r\n" +
                    $"Call-ID: {callId}\r\n" +
                    $"CSeq: 1 OPTIONS\r\n" +
                    $"Contact: <sip:validation@{localIp}>\r\n" +
                    $"Content-Length: 0\r\n\r\n";

                var bytes = System.Text.Encoding.ASCII.GetBytes(optionsMessage);
                await udpClient.SendAsync(bytes, bytes.Length);

                return (true, null);
            }

            // TCP connectivity (TCP/TLS)
            using var tcpClient = new TcpClient();
            var connectTask = tcpClient.ConnectAsync(ipAddress, port);
            var timeoutTask = Task.Delay(5000, cancellationToken);

            var completedTask = await Task.WhenAny(connectTask, timeoutTask);

            if (completedTask == timeoutTask)
                return (false, "Connection timeout");

            if (connectTask.IsFaulted)
            {
                var error = connectTask.Exception?.GetBaseException();
                return (false, error?.Message ?? "Connection failed");
            }

            return (tcpClient.Connected, null);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    private async Task<(bool Available, string? Error)> CheckPortAvailableAsync(int port, string transport, CancellationToken cancellationToken)
    {
        try
        {
            if (string.Equals(transport, "UDP", StringComparison.OrdinalIgnoreCase))
            {
                using var udp = new UdpClient(new IPEndPoint(IPAddress.Any, port));
                return (true, null);
            }
            else
            {
                using var listener = new TcpListener(IPAddress.Any, port);
                listener.Start();
                listener.Stop();
                return (true, null);
            }
        }
        catch (SocketException ex)
        {
            return (false, ex.Message);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    private string GetFreePBXTroubleshootingSteps(string host, int port, string? error)
    {
        var steps = new List<string>
        {
            "1. Verify FreePBX is running: systemctl status asterisk",
            $"2. Check if Asterisk is listening: netstat -tuln | grep {port}",
            $"3. Test connectivity: telnet {host} {port}",
            "4. Check FreePBX firewall: iptables -L -n | grep 5060",
            "5. Verify SIP settings in FreePBX: Admin → Asterisk SIP Settings",
            "6. Check FreePBX trunk configuration allows this IP address",
            "7. Review FreePBX logs: tail -f /var/log/asterisk/full"
        };

        if (!string.IsNullOrWhiteSpace(error))
        {
            steps.Insert(0, $"Error: {error}");
        }

        return string.Join("\n", steps);
    }
}

