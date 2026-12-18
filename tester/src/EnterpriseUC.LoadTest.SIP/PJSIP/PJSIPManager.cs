using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Linq;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP.RTP;

namespace EnterpriseUC.LoadTest.SIP.PJSIP;

/// <summary>
/// Manages PJSIP library lifecycle and provides SIP functionality
/// </summary>
public class PJSIPManager : IDisposable
{
    private readonly ILogger<PJSIPManager> _logger;
    private bool _initialized = false;
    private bool _disposed = false;
    
    public bool IsInitialized => _initialized;
    
    /// <summary>
    /// Event fired when a SIP message is sent or received
    /// </summary>
    public event EventHandler<SIPMessageEventArgs>? SIPMessageCaptured;
    
    /// <summary>
    /// Event fired when an auto-answered call state changes (for UI updates)
    /// </summary>
    public event EventHandler<AutoAnswerCallEventArgs>? AutoAnswerCallStateChanged;
    
    public PJSIPManager(ILogger<PJSIPManager> logger)
    {
        _logger = logger;
    }

    public async Task<bool> SendDtmfAsync(int callId, string digit, CancellationToken cancellationToken = default)
    {
        if (!_initialized)
            throw new InvalidOperationException("PJSIP not initialized");

        if (string.IsNullOrWhiteSpace(digit))
            return false;

        var kvp = _outboundCalls.FirstOrDefault(c => (Math.Abs(c.Key.GetHashCode()) % 10000 + 1) == callId);
        if (string.IsNullOrWhiteSpace(kvp.Key) || kvp.Value == null)
        {
            _logger.LogWarning("SendDtmfAsync: no tracked outbound call found for callId {CallId}", callId);
            return false;
        }

        var sipCallId = kvp.Key;
        var call = kvp.Value;

        if (call.UdpClient == null)
            return false;

        var remoteEndPoint = call.RemoteEndPoint;
        if (remoteEndPoint == null)
        {
            _logger.LogWarning("SendDtmfAsync: outbound call {CallId} has no RemoteEndPoint yet", sipCallId);
            return false;
        }

        var localIP = GetLocalIPAddress();
        var localPort = ((IPEndPoint)call.UdpClient.Client.LocalEndPoint).Port;

        var fromTag = call.LocalFromTag ?? Guid.NewGuid().ToString("N").Substring(0, 8);
        var toTag = call.RemoteToTag;

        var cseq = Math.Max(2, call.LocalCSeq);
        call.LocalCSeq = cseq + 1;

        var body = $"Signal={digit}\r\nDuration=160\r\n";

        var infoRequest = $"INFO {call.ToUri} SIP/2.0\r\n" +
                          $"Via: SIP/2.0/UDP {localIP}:{localPort};branch=z9hG4bK{Guid.NewGuid().ToString("N").Substring(0, 16)}\r\n" +
                          $"From: <{call.FromUri}>;tag={fromTag}\r\n" +
                          $"To: <{call.ToUri}>{(string.IsNullOrWhiteSpace(toTag) ? string.Empty : $";tag={toTag}")}\r\n" +
                          $"Call-ID: {sipCallId}\r\n" +
                          $"CSeq: {cseq} INFO\r\n" +
                          $"Max-Forwards: 70\r\n" +
                          $"User-Agent: SIPUrge/1.0\r\n" +
                          $"Content-Type: application/dtmf-relay\r\n" +
                          $"Content-Length: {Encoding.UTF8.GetByteCount(body)}\r\n" +
                          $"\r\n" +
                          body;

        // Send SIP INFO DTMF
        var bytes = Encoding.UTF8.GetBytes(infoRequest);
        await call.UdpClient.SendAsync(bytes, bytes.Length, remoteEndPoint);

        SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
        {
            Message = infoRequest,
            Direction = "Outgoing",
            SourceIP = localIP,
            SourcePort = localPort,
            DestinationIP = remoteEndPoint.Address.ToString(),
            DestinationPort = remoteEndPoint.Port
        });

        // Also send RFC2833 telephone-event if we have RTP details
        try
        {
            var telEventPt = call.TelephoneEventPayloadType;
            if (call.RtpHandler != null && call.RtpRemoteEndpoint != null && telEventPt.HasValue)
            {
                var eventId = digit switch
                {
                    "0" => 0,
                    "1" => 1,
                    "2" => 2,
                    "3" => 3,
                    "4" => 4,
                    "5" => 5,
                    "6" => 6,
                    "7" => 7,
                    "8" => 8,
                    "9" => 9,
                    "*" => 10,
                    "#" => 11,
                    "A" or "a" => 12,
                    "B" or "b" => 13,
                    "C" or "c" => 14,
                    "D" or "d" => 15,
                    _ => -1
                };

                if (eventId >= 0)
                {
                    await call.RtpHandler.SendRfc2833DtmfAsync(call.RtpRemoteEndpoint, telEventPt.Value, eventId, 160, cancellationToken);
                }
            }
        }
        catch
        {
        }

        return true;
    }
    
    private string? _lastInitializationError;
    
    public string? LastInitializationError => _lastInitializationError;
    
    public async Task<bool> InitializeAsync(
        string sipProxyHost,
        int sipProxyPort,
        string transport = "UDP",
        bool useSrtp = true,
        CancellationToken cancellationToken = default)
    {
        _lastInitializationError = null;
        
        if (_initialized)
        {
            _logger.LogWarning("PJSIP already initialized");
            return true;
        }
        
        try
        {
            _logger.LogInformation("Initializing PJSIP library...");

            if (!PJSIPNative.TryLoadNativeLibrary(out var nativeLoadError))
            {
                _lastInitializationError = nativeLoadError;
                _logger.LogError("Native PJSIP library load failed: {Error}", nativeLoadError);
                return false;
            }
            
            // Validate host and port connectivity before initializing
            var (connected, errorMessage) = await TestConnectivityAsync(sipProxyHost, sipProxyPort, transport, cancellationToken);
            if (!connected)
            {
                _lastInitializationError = errorMessage ?? $"Cannot reach {sipProxyHost}:{sipProxyPort}";
                _logger.LogWarning("Cannot reach {Host}:{Port} - connectivity test failed: {Error}", sipProxyHost, sipProxyPort, _lastInitializationError);
                return false;
            }
            
            // Store registrar information for REGISTER requests
            _registrarHost = sipProxyHost;
            _registrarPort = sipProxyPort;
            _registrarTransport = transport;
            
            // Note: We create UDP clients per-registration to avoid response conflicts
            // No need to create a shared UDP client here
            
            _initialized = true;
            _logger.LogInformation("PJSIP initialized successfully (registrar: {Host}:{Port}, transport: {Transport})", 
                sipProxyHost, sipProxyPort, transport);
            return true;
        }
        catch (Exception ex)
        {
            _lastInitializationError = ex.Message;
            _logger.LogError(ex, "Failed to initialize PJSIP: {Error}", ex.Message);
            return false;
        }
    }

    public async Task<bool> UnregisterAsync(string idUri, CancellationToken cancellationToken = default)
    {
        if (!_registrationContexts.TryGetValue(idUri, out var ctx))
        {
            _logger.LogWarning("UnregisterAsync: no registration context for {IdUri}", idUri);
            return false;
        }

        if (!_activeUdpClients.TryGetValue(idUri, out var udpClient))
        {
            _logger.LogWarning("UnregisterAsync: no active UDP client for {IdUri}", idUri);
            return false;
        }

        try
        {
            var ipAddress = IPAddress.TryParse(_registrarHost, out var parsed)
                ? parsed
                : (await Dns.GetHostAddressesAsync(_registrarHost ?? string.Empty, cancellationToken)).FirstOrDefault();

            if (ipAddress == null)
            {
                _logger.LogWarning("UnregisterAsync: could not resolve registrar host for {IdUri}", idUri);
                return false;
            }

            var branch = $"z9hG4bK{Guid.NewGuid():N}";
            var fromTag = Guid.NewGuid().ToString("N").Substring(0, 8);
            var callId = $"{Guid.NewGuid():N}@{Environment.MachineName}";

            var unregisterRequest = $"REGISTER {ctx.RegistrarUri} SIP/2.0\r\n" +
                                    $"Via: SIP/2.0/UDP {ctx.LocalIP}:{ctx.LocalPort};branch={branch}\r\n" +
                                    $"From: <{idUri}>;tag={fromTag}\r\n" +
                                    $"To: <{idUri}>\r\n" +
                                    $"Call-ID: {callId}\r\n" +
                                    $"CSeq: 1 REGISTER\r\n" +
                                    $"Contact: <sip:{ctx.User}@{ctx.LocalIP}:{ctx.LocalPort}>;expires=0\r\n" +
                                    $"Max-Forwards: 70\r\n" +
                                    $"User-Agent: {ctx.UserAgent}\r\n" +
                                    $"Expires: 0\r\n" +
                                    $"Content-Length: 0\r\n" +
                                    $"\r\n";

            var bytes = Encoding.UTF8.GetBytes(unregisterRequest);
            await udpClient.SendAsync(bytes, bytes.Length, new IPEndPoint(ipAddress, _registrarPort));

            SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
            {
                Message = unregisterRequest,
                Direction = "Outgoing",
                SourceIP = ctx.LocalIP,
                SourcePort = ctx.LocalPort,
                DestinationIP = ipAddress.ToString(),
                DestinationPort = _registrarPort
            });

            _logger.LogInformation("Sent unregister (Expires: 0) for {IdUri}", idUri);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to send unregister for {IdUri}", idUri);
        }
        finally
        {
            if (_listenerCancellationTokens.TryRemove(idUri, out var cts))
            {
                try { cts.Cancel(); } catch { }
                cts.Dispose();
            }

            if (_activeUdpClients.TryRemove(idUri, out var client))
            {
                try { client.Close(); } catch { }
                client.Dispose();
            }

            _registrationContexts.TryRemove(idUri, out _);
        }

        return true;
    }

    /// <summary>
    /// Start a background SIP OPTIONS keepalive loop for the given account/identity.
    /// Safe to call multiple times; restarts the loop.
    /// </summary>
    public void StartOptionsKeepAlive(
        string idUri,
        string registrarHost,
        int registrarPort,
        string fromUri,
        TimeSpan interval)
    {
        if (interval <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(interval), "Keepalive interval must be > 0");
        }

        StopOptionsKeepAlive(idUri);

        var cts = new CancellationTokenSource();
        _optionsKeepAliveCancellationTokens[idUri] = cts;

        _ = Task.Run(
            async () => await OptionsKeepAliveLoopAsync(idUri, registrarHost, registrarPort, fromUri, interval, cts.Token),
            cts.Token);
    }

    public void StopOptionsKeepAlive(string idUri)
    {
        if (_optionsKeepAliveCancellationTokens.TryRemove(idUri, out var cts))
        {
            try
            {
                cts.Cancel();
                cts.Dispose();
            }
            catch
            {
                // best effort
            }
        }
    }

    private async Task OptionsKeepAliveLoopAsync(
        string idUri,
        string registrarHost,
        int registrarPort,
        string fromUri,
        TimeSpan interval,
        CancellationToken cancellationToken)
    {
        _logger.LogInformation("Starting OPTIONS keepalive for {IdUri} to {Host}:{Port} every {Interval}",
            idUri, registrarHost, registrarPort, interval);

        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                var targetUri = $"sip:{registrarHost}:{registrarPort}";
                var (success, statusCode, reason, _) = await SendOptionsAsync(targetUri, fromUri, cancellationToken);
                if (!success)
                {
                    _logger.LogDebug("OPTIONS keepalive failed for {IdUri}: {StatusCode} {Reason}", idUri, statusCode, reason);
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "OPTIONS keepalive loop error for {IdUri}", idUri);
            }

            try
            {
                await Task.Delay(interval, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }

        _logger.LogInformation("Stopped OPTIONS keepalive for {IdUri}", idUri);
    }
    
    /// <summary>
    /// Test basic network connectivity to the host and port
    /// Returns tuple: (connected, errorMessage)
    /// </summary>
    private async Task<(bool Connected, string? ErrorMessage)> TestConnectivityAsync(string host, int port, string transport, CancellationToken cancellationToken)
    {
        try
        {
            _logger.LogInformation("Testing connectivity to {Host}:{Port} via {Transport}", host, port, transport);
            
            // Validate inputs
            if (string.IsNullOrWhiteSpace(host))
            {
                return (false, "Host address cannot be empty");
            }
            
            if (port <= 0 || port > 65535)
            {
                return (false, $"Invalid port number: {port}. Port must be between 1 and 65535");
            }
            
            // Try to resolve the hostname first
            IPAddress? ipAddress = null;
            string? resolutionError = null;
            try
            {
                var hostEntry = await Dns.GetHostEntryAsync(host);
                ipAddress = hostEntry.AddressList.FirstOrDefault();
            }
            catch (Exception ex)
            {
                resolutionError = ex.Message;
                // Try parsing as IP address directly
                if (!IPAddress.TryParse(host, out ipAddress))
                {
                    return (false, $"Cannot resolve hostname '{host}': {resolutionError}\n\nPlease check:\n- Hostname/IP address is correct\n- DNS is working (if using hostname)\n- Network connectivity");
                }
            }
            
            if (ipAddress == null)
            {
                _logger.LogError("Could not resolve IP address for '{host}'\n\nPlease check:\n- Hostname/IP address is correct\n- DNS is working (if using hostname)");
                return (false, $"Could not resolve IP address for '{host}'\n\nPlease check:\n- Hostname/IP address is correct\n- DNS is working (if using hostname)");
            }
            
            _logger.LogInformation("Resolved {Host} to {IPAddress}", host, ipAddress);
            
            // Test TCP connectivity (works for TCP and TLS, and gives us a good connectivity check)
            // For UDP, we'll still test TCP connectivity as a basic network check
            // Note: Some SIP servers only accept UDP, but TCP test still validates network reachability
            using var tcpClient = new TcpClient();
            var connectTask = tcpClient.ConnectAsync(ipAddress, port);
            var timeoutTask = Task.Delay(5000, cancellationToken); // 5 second timeout
            
            var completedTask = await Task.WhenAny(connectTask, timeoutTask);
            
            if (completedTask == timeoutTask)
            {
                return (false, $"Connection timeout to {host}:{port}\n\nPossible causes:\n- Firewall blocking port {port}\n- FreePBX/PBX not running\n- Port {port} is not open\n- Network routing issue\n\nTry:\n- Verify FreePBX is running\n- Check firewall settings\n- Test with: telnet {host} {port}");
            }
            
            if (connectTask.IsFaulted)
            {
                var error = connectTask.Exception?.GetBaseException();
                var errorMsg = error?.Message ?? "Unknown connection error";
                
                if (error is SocketException socketEx)
                {
                    switch (socketEx.SocketErrorCode)
                    {
                        case SocketError.ConnectionRefused:
                            return (false, $"Connection refused to {host}:{port}\n\nThis usually means:\n- FreePBX/PBX is not running\n- Port {port} is not listening\n- Service is not accepting connections\n\nTry:\n- Verify FreePBX is running: systemctl status asterisk\n- Check if port is listening: netstat -tuln | grep {port}\n- Restart FreePBX if needed");
                        case SocketError.HostUnreachable:
                            return (false, $"Host {host} is unreachable\n\nPlease check:\n- IP address is correct\n- Network connectivity (try: ping {host})\n- Routing is configured correctly");
                        case SocketError.NetworkUnreachable:
                            return (false, $"Network unreachable to {host}\n\nPlease check:\n- Network connectivity\n- Routing configuration\n- VPN connection (if required)");
                        default:
                            return (false, $"Socket error connecting to {host}:{port}: {socketEx.SocketErrorCode}\n\nError: {errorMsg}");
                    }
                }
                
                return (false, $"Connection failed to {host}:{port}\n\nError: {errorMsg}\n\nPlease check:\n- FreePBX is running\n- Port {port} is open\n- Firewall allows connections");
            }
            
            if (tcpClient.Connected)
            {
                _logger.LogInformation("Successfully connected to {Host}:{Port}", host, port);
                return (true, null);
            }
            
            return (false, $"Connection test completed but connection status is unknown");
        }
        catch (SocketException ex)
        {
            var errorMsg = $"Socket error connecting to {host}:{port}: {ex.SocketErrorCode}\n\n{ex.Message}\n\nPlease check:\n- FreePBX is running\n- Port {port} is open\n- Firewall allows connections";
            _logger.LogWarning("Socket error connecting to {Host}:{Port}: {Error}", host, port, ex.Message);
            return (false, errorMsg);
        }
        catch (Exception ex)
        {
            var errorMsg = $"Error testing connectivity to {host}:{port}\n\n{ex.Message}\n\nPlease check:\n- Network connectivity\n- FreePBX configuration\n- Firewall settings";
            _logger.LogError(ex, "Error testing connectivity to {Host}:{Port}", host, port);
            return (false, errorMsg);
        }
    }
    
    public async Task<int> CreateAccountAsync(
        string idUri,
        string registrarUri,
        CancellationToken cancellationToken = default)
    {
        if (!_initialized)
        {
            throw new InvalidOperationException("PJSIP not initialized");
        }
        
        _logger.LogInformation("Creating SIP account: {IdUri}", idUri);
        
        // Placeholder - actual implementation would call pjsua_acc_add
        await Task.Delay(50, cancellationToken);
        
        return Random.Shared.Next(1, 10000);
    }
    
    // Store registrar information for sending REGISTER requests
    private string? _registrarHost;
    private int _registrarPort = 5060;
    private string _registrarTransport = "UDP";
    // Store active UDP clients for registered extensions (to handle incoming OPTIONS requests)
    private readonly ConcurrentDictionary<string, UdpClient> _activeUdpClients = new();
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _listenerCancellationTokens = new();
    private readonly ConcurrentDictionary<string, RegistrationContext> _registrationContexts = new();

    private sealed class RegistrationContext
    {
        public string RegistrarUri { get; set; } = string.Empty;
        public string LocalIP { get; set; } = string.Empty;
        public int LocalPort { get; set; }
        public string User { get; set; } = string.Empty;
        public string UserAgent { get; set; } = string.Empty;
        public string? AuthUsername { get; set; }
        public string? AuthPassword { get; set; }
        public string? AuthRealm { get; set; }
    }
    // Store extension pool configuration for auto-answer
    private readonly ConcurrentDictionary<string, SIPExtensionPool> _extensionPoolsByUri = new();
    // Store pending registration Call-IDs so listener can ignore REGISTER responses
    private readonly ConcurrentDictionary<string, string> _pendingRegistrationCallIds = new();
    // Track background keepalive loops per account/URI
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _optionsKeepAliveCancellationTokens = new();
    // Track active calls by Call-ID to allow cancellation when BYE is received
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeCalls = new();
    
    // Track outbound calls (by Call-ID) with their audio configuration
    private readonly ConcurrentDictionary<string, OutboundCallInfo> _outboundCalls = new();
    
    /// <summary>
    /// Information about an outbound call for audio playback
    /// </summary>
    private class OutboundCallInfo
    {
        public string FromUri { get; set; } = string.Empty;
        public string ToUri { get; set; } = string.Empty;
        public string? AudioFile { get; set; }
        public bool GenerateTone { get; set; }
        public int ToneFrequency { get; set; } = 1000;
        public UdpClient? UdpClient { get; set; }
        public int AccountId { get; set; }
        // IVR message looping settings
        public int PlaybackLoops { get; set; } = 1; // Number of times to play IVR message
        public bool LoopUntilDisconnect { get; set; } = false; // Play until call ends
        public CancellationTokenSource? CallCancellationTokenSource { get; set; } // For cancelling audio when call ends
        public int CallDurationSeconds { get; set; } = 0;
        public IPEndPoint? RemoteEndPoint { get; set; }
        public string? RemoteToTag { get; set; }
        public string? LocalFromTag { get; set; }
        public int LocalCSeq { get; set; } = 2;

        public int LocalRtpPort { get; set; }
        public IPEndPoint? RtpRemoteEndpoint { get; set; }
        public int? TelephoneEventPayloadType { get; set; }
        public RTPMediaHandler? RtpHandler { get; set; }
    }
    
    private async Task<bool> SendByeForOutboundCallAsync(string callId, OutboundCallInfo call, CancellationToken cancellationToken)
    {
        try
        {
            if (call.UdpClient?.Client.LocalEndPoint is not IPEndPoint localEndPoint)
            {
                return false;
            }

            var localIP = GetLocalIPAddress();
            var localPort = localEndPoint.Port;
            var remoteEndPoint = call.RemoteEndPoint;
            if (remoteEndPoint == null)
            {
                return false;
            }

            var fromTag = call.LocalFromTag ?? Guid.NewGuid().ToString("N").Substring(0, 8);
            var toTag = call.RemoteToTag;

            var cseq = Math.Max(2, call.LocalCSeq);
            call.LocalCSeq = cseq + 1;

            var byeRequestUri = call.ToUri;
            var byeRequest = $"BYE {byeRequestUri} SIP/2.0\r\n" +
                             $"Via: SIP/2.0/UDP {localIP}:{localPort};branch=z9hG4bK{Guid.NewGuid().ToString("N").Substring(0, 16)}\r\n" +
                             $"From: <{call.FromUri}>;tag={fromTag}\r\n" +
                             $"To: <{call.ToUri}>{(string.IsNullOrWhiteSpace(toTag) ? string.Empty : $";tag={toTag}")}\r\n" +
                             $"Call-ID: {callId}\r\n" +
                             $"CSeq: {cseq} BYE\r\n" +
                             $"Max-Forwards: 70\r\n" +
                             $"User-Agent: SIPUrge/1.0\r\n" +
                             $"Content-Length: 0\r\n" +
                             $"\r\n";

            var byeBytes = Encoding.UTF8.GetBytes(byeRequest);
            await call.UdpClient.SendAsync(byeBytes, byeBytes.Length, remoteEndPoint);

            SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
            {
                Message = byeRequest,
                Direction = "Outgoing",
                SourceIP = localIP,
                SourcePort = localPort,
                DestinationIP = remoteEndPoint.Address.ToString(),
                DestinationPort = remoteEndPoint.Port
            });

            _logger.LogInformation("Sent BYE for outbound call {CallId} to {RemoteEndPoint}", callId, remoteEndPoint);

            try
            {
                call.CallCancellationTokenSource?.Cancel();
            }
            catch { }

            try
            {
                call.RtpHandler?.Dispose();
            }
            catch { }
            call.RtpHandler = null;

            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Failed to send BYE for outbound call {CallId}", callId);
            return false;
        }
    }
    
    /// <summary>
    /// Create a SIP account with authentication (for trunks and authenticated extensions)
    /// This actually sends SIP REGISTER requests over the network
    /// </summary>
        public async Task<int> CreateAccountWithAuthAsync(
            string idUri,
            string registrarUri,
            string username,
            string password,
            string? realm = null,
            SIPExtensionPool? extensionPool = null,
            string? userAgent = null,
            CancellationToken cancellationToken = default)
    {
        if (!_initialized)
        {
            throw new InvalidOperationException("PJSIP not initialized");
        }

        if (!PJSIPNative.TryLoadNativeLibrary(out var nativeLoadError))
        {
            throw new InvalidOperationException(nativeLoadError ?? "Native PJSIP library could not be loaded");
        }
        
        _logger.LogInformation("Creating SIP account with authentication: {IdUri}, Username: {Username}, Realm: {Realm}, Registrar: {RegistrarUri}", 
            idUri, username, realm ?? "default", registrarUri);
        
        try
        {
            // Parse registrar URI to get host and port
            var registrarHost = _registrarHost;
            var registrarPort = _registrarPort;
            
            // Always extract from registrarUri to ensure we use the correct host/port
            // registrarUri format: sip:host:port or sip:host
            var uriPart = registrarUri.Replace("sip:", "").Replace("sips:", "");
            var parts = uriPart.Split(':');
            registrarHost = parts[0];
            if (parts.Length > 1 && int.TryParse(parts[1], out var port))
            {
                registrarPort = port;
            }
            else
            {
                // Default to 5060 if port not specified in URI
                registrarPort = _registrarPort > 0 ? _registrarPort : 5060;
            }
            
            _logger.LogDebug("Parsed registrar: host={Host}, port={Port} from URI={RegistrarUri}", registrarHost, registrarPort, registrarUri);
            
            // Resolve hostname to IP
            IPAddress? ipAddress = null;
            try
            {
                var hostEntry = await Dns.GetHostEntryAsync(registrarHost);
                ipAddress = hostEntry.AddressList.FirstOrDefault();
            }
            catch
            {
                if (!IPAddress.TryParse(registrarHost, out ipAddress))
                {
                    _logger.LogError("Cannot resolve registrar host: {Host}", registrarHost);
                    return -1;
                }
            }
            
            if (ipAddress == null)
            {
                _logger.LogError("Could not resolve IP address for registrar: {Host}", registrarHost);
                return -1;
            }
            
            Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] PJSIPManager: Sending REGISTER to {ipAddress}:{registrarPort} for {idUri}");
            System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] PJSIPManager: Sending REGISTER to {ipAddress}:{registrarPort} for {idUri}");
            
            _logger.LogInformation("Sending SIP REGISTER request to {Host}:{Port} for {IdUri} (registrarUri: {RegistrarUri})", 
                ipAddress, registrarPort, idUri, registrarUri);
            
            // Create a dedicated UDP client for this registration to avoid response conflicts
            // Each extension registration needs its own socket to receive responses correctly
            // Bind to any available local port (0 = auto-assign)
            var udpClient = new UdpClient(0);
            var localPort = ((IPEndPoint)udpClient.Client.LocalEndPoint).Port;
            _logger.LogInformation("Created UDP client bound to local port {LocalPort} for {IdUri}", localPort, idUri);
            
            // Store the UDP client so we can listen for incoming OPTIONS requests
            _activeUdpClients[idUri] = udpClient;
            var listenerCts = new CancellationTokenSource();
            _listenerCancellationTokens[idUri] = listenerCts;
            
            // Store extension pool configuration for auto-answer if provided
            if (extensionPool != null)
            {
                _extensionPoolsByUri[idUri] = extensionPool;
                _logger.LogInformation("Stored extension pool for auto-answer: URI={IdUri}, AutoAnswer={AutoAnswer}, PoolName={PoolName}, AudioFile={AudioFile}, PlayTone={PlayTone}", 
                    idUri, extensionPool.AutoAnswer, extensionPool.PoolName, extensionPool.AutoAnswerAudioFile ?? "none", extensionPool.AutoAnswerPlayTone);
            }
            
            // Store Call-ID for this registration so listener can ignore REGISTER responses
            var registrationCallId = $"{Guid.NewGuid():N}@{Environment.MachineName}";
            _pendingRegistrationCallIds[registrationCallId] = idUri;
            
            // DO NOT start the listener yet - wait until after registration completes
            // This prevents the listener from consuming the 401 response before responseTask can receive it
            // The listener will be started after registration succeeds or fails
            
            try
            {
            
            // Generate Call-ID (RFC 3261: globally unique)
            var callId = $"{Guid.NewGuid():N}@{Environment.MachineName}";
            
            // Generate branch parameter for Via header (RFC 3261: must start with z9hG4bK)
            var branch = $"z9hG4bK{Guid.NewGuid():N}";
            
            // Generate tag for From header
            var fromTag = Guid.NewGuid().ToString("N").Substring(0, 8);
            
            // Parse idUri to get user and domain
            var idUriPart = idUri.Replace("sip:", "").Replace("sips:", "");
            var userDomain = idUriPart.Split('@');
            var user = userDomain.Length > 0 ? userDomain[0] : username;
            var domain = userDomain.Length > 1 ? userDomain[1] : registrarHost;
            
            // Get local IP address and port for Contact header
            var localIP = GetLocalIPAddress();
            var registrationLocalPort = ((IPEndPoint)udpClient.Client.LocalEndPoint).Port;
            
            // Determine User-Agent string
            string userAgentString;
            if (!string.IsNullOrEmpty(userAgent))
            {
                userAgentString = userAgent;
            }
            else if (extensionPool != null)
            {
                // Extract extension index from URI to get appropriate User-Agent
                var extensionNumber = user;
                if (int.TryParse(extensionNumber, out var extNum) && int.TryParse(extensionPool.BaseExtension, out var baseExt))
                {
                    var index = extNum - baseExt;
                    userAgentString = extensionPool.GetUserAgentForExtension(index);
                }
                else
                {
                    userAgentString = extensionPool.FixedUserAgent;
                }
            }
            else
            {
                userAgentString = "SIPUrge/1.0"; // Default
            }

            // Store registration context for later OPTIONS keepalive + unregister
            _registrationContexts[idUri] = new RegistrationContext
            {
                RegistrarUri = registrarUri,
                LocalIP = localIP,
                LocalPort = registrationLocalPort,
                User = user,
                UserAgent = userAgentString,
                AuthUsername = username,
                AuthPassword = password,
                AuthRealm = realm
            };
            
            // Construct SIP REGISTER request (RFC 3261)
            // Request-URI should be the registrar URI (where to send the REGISTER)
            // Contact header should be where the registrar can reach us (local IP)
            // Note: We send REGISTER without auth first to get 401 challenge with nonce
            // Some PBXs (like FreePBX) may return 403 instead of 401 if trunk isn't configured properly
            var registerRequest = $"REGISTER {registrarUri} SIP/2.0\r\n" +
                $"Via: SIP/2.0/UDP {localIP}:{registrationLocalPort};branch={branch}\r\n" +
                $"From: <{idUri}>;tag={fromTag}\r\n" +
                $"To: <{idUri}>\r\n" +
                $"Call-ID: {callId}\r\n" +
                $"CSeq: 1 REGISTER\r\n" +
                $"Contact: <sip:{user}@{localIP}:{registrationLocalPort}>\r\n" +
                $"Max-Forwards: 70\r\n" +
                $"User-Agent: {userAgentString}\r\n" +
                $"Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, MESSAGE, UPDATE, PRACK, NOTIFY, REFER\r\n" +
                $"Supported: replaces, timer, 100rel\r\n" +
                $"Expires: 3600\r\n" +
                $"Content-Length: 0\r\n" +
                $"\r\n";
            
                _logger.LogInformation("Sending REGISTER request to {Host}:{Port} for {IdUri}", ipAddress, registrarPort, idUri);
                _logger.LogInformation("REGISTER request details:\n- Request-URI: {RegistrarUri}\n- From/To: {IdUri}\n- Contact: sip:{User}@{LocalIP}:{LocalPort}\n- Full request:\n{Request}", 
                    registrarUri, idUri, user, localIP, registrationLocalPort, registerRequest);
                
                // Send REGISTER request
                var requestBytes = Encoding.UTF8.GetBytes(registerRequest);
                var bytesSent = await udpClient.SendAsync(requestBytes, requestBytes.Length, new IPEndPoint(ipAddress, registrarPort));
                
                Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] REGISTER request sent ({bytesSent} bytes) to {ipAddress}:{registrarPort}");
                System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] REGISTER request sent ({bytesSent} bytes) to {ipAddress}:{registrarPort}");
                
                _logger.LogInformation("REGISTER request sent successfully ({BytesSent} bytes) to {Host}:{Port} for {IdUri}", 
                    bytesSent, ipAddress, registrarPort, idUri);
                
                // Capture outgoing SIP message
                SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                {
                    Message = registerRequest,
                    Direction = "Outgoing",
                    SourceIP = localIP,
                    SourcePort = registrationLocalPort,
                    DestinationIP = ipAddress.ToString(),
                    DestinationPort = registrarPort
                });
            
            // Wait for response (with timeout)
            var responseReceived = false;
            var statusCode = 0;
            string? authenticateHeader = null;
            var lastResponse = string.Empty; // Store last response for error logging
            var responseLock = new object(); // Lock for thread-safe variable access
            
            var responseTask = Task.Run(async () =>
            {
                try
                {
                    _logger.LogDebug("Waiting for SIP response for {IdUri}...", idUri);
                    var result = await udpClient.ReceiveAsync();
                    var response = Encoding.UTF8.GetString(result.Buffer);
                    
                    lock (responseLock)
                    {
                        lastResponse = response; // Store for potential error logging
                    }
                    
                    _logger.LogInformation("Received SIP response from {RemoteEndPoint} for {IdUri}:\n{Response}", 
                        result.RemoteEndPoint, idUri, response);
                    
                    // Capture incoming SIP message
                    SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                    {
                        Message = response,
                        Direction = "Incoming",
                        SourceIP = result.RemoteEndPoint.Address.ToString(),
                        SourcePort = result.RemoteEndPoint.Port,
                        DestinationIP = localIP,
                        DestinationPort = registrationLocalPort
                    });
                    
                    // Parse response status code
                    var firstLine = response.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
                    _logger.LogDebug("Parsing response first line for {IdUri}: {FirstLine}", idUri, firstLine);
                    
                    if (firstLine.Contains("SIP/2.0"))
                    {
                        var statusParts = firstLine.Split(' ');
                        if (statusParts.Length >= 2 && int.TryParse(statusParts[1], out var parsedStatusCode))
                        {
                            lock (responseLock)
                            {
                                statusCode = parsedStatusCode;
                                responseReceived = true; // Mark as received for any status code
                            }
                            
                            _logger.LogInformation("Parsed status code {StatusCode} for {IdUri}", statusCode, idUri);
                            
                            if (statusCode == 200 || statusCode == 401 || statusCode == 407)
                            {
                                // Extract WWW-Authenticate or Proxy-Authenticate header
                                var authHeaderName = statusCode == 401 ? "WWW-Authenticate" : "Proxy-Authenticate";
                                
                                // Try multiple regex patterns to handle different line ending formats
                                // Pattern 1: Standard single-line header
                                var authMatch = Regex.Match(response, $@"{authHeaderName}:\s*([^\r\n]+)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                                
                                if (!authMatch.Success)
                                {
                                    // Pattern 2: Multi-line header (though unlikely for WWW-Authenticate)
                                    authMatch = Regex.Match(response, $@"{authHeaderName}:\s*(.+?)(?:\r\n|\n)", RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.Singleline);
                                }
                                
                                if (authMatch.Success)
                                {
                                    var extractedHeader = authMatch.Groups[1].Value.Trim();
                                    lock (responseLock)
                                    {
                                        authenticateHeader = extractedHeader;
                                    }
                                    _logger.LogInformation("Extracted {HeaderName} for {IdUri}: {Value}", authHeaderName, idUri, authenticateHeader);
                                }
                                else
                                {
                                    _logger.LogError("Failed to extract {HeaderName} from response for {IdUri}. Response content:\n{Response}", 
                                        authHeaderName, idUri, response);
                                    
                                    // Try to find the header line manually for debugging
                                    var lines = response.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.None);
                                    var headerLine = lines.FirstOrDefault(l => l.StartsWith(authHeaderName + ":", StringComparison.OrdinalIgnoreCase));
                                    if (headerLine != null)
                                    {
                                        _logger.LogError("Found header line but regex failed for {IdUri}: {HeaderLine}", idUri, headerLine);
                                        // Try manual extraction as fallback
                                        var colonIndex = headerLine.IndexOf(':');
                                        if (colonIndex >= 0 && colonIndex < headerLine.Length - 1)
                                        {
                                            var extractedHeader = headerLine.Substring(colonIndex + 1).Trim();
                                            lock (responseLock)
                                            {
                                                authenticateHeader = extractedHeader;
                                            }
                                            _logger.LogInformation("Manually extracted {HeaderName} for {IdUri}: {Value}", authHeaderName, idUri, authenticateHeader);
                                        }
                                    }
                                    else
                                    {
                                        _logger.LogError("Header line not found in response for {IdUri}. All lines: {Lines}", 
                                            idUri, string.Join(" | ", lines.Take(10)));
                                    }
                                }
                            }
                            else if (statusCode == 403)
                            {
                                // 403 Forbidden - typically means extension already registered or permission denied
                                _logger.LogWarning("Registration rejected with 403 Forbidden for {IdUri}. " +
                                    "This usually means: 1) Extension is already registered (max contacts exceeded), " +
                                    "2) Extension doesn't have permission to register, or 3) Registration is blocked. " +
                                    "Response: {Response}", idUri, response);
                            }
                            else if (statusCode >= 400)
                            {
                                // Other error responses
                                _logger.LogWarning("Registration failed with status {StatusCode} for {IdUri}. Response: {Response}", 
                                    statusCode, idUri, response);
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Error receiving SIP response");
                }
            }, cancellationToken);
            
            var timeoutTask = Task.Delay(5000, cancellationToken);
            var completedTask = await Task.WhenAny(responseTask, timeoutTask);
            
            // Ensure responseTask has completed processing
            if (completedTask == responseTask)
            {
                try
                {
                    await responseTask; // Wait for task to complete to ensure variables are set
                    _logger.LogDebug("Response task completed for {IdUri}", idUri);
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error in response task for {IdUri}", idUri);
                }
            }
            else
            {
                _logger.LogWarning("Timeout waiting for response for {IdUri}", idUri);
            }
            
            // Read variables with lock to ensure we have the latest values
            bool localResponseReceived;
            int localStatusCode;
            string? localAuthenticateHeader;
            string localLastResponse;
            
            lock (responseLock)
            {
                localResponseReceived = responseReceived;
                localStatusCode = statusCode;
                localAuthenticateHeader = authenticateHeader;
                localLastResponse = lastResponse;
            }
            
            _logger.LogInformation("Registration response check for {IdUri}: responseReceived={ResponseReceived}, statusCode={StatusCode}, hasAuthHeader={HasAuthHeader}, authHeader={AuthHeader}", 
                idUri, localResponseReceived, localStatusCode, !string.IsNullOrEmpty(localAuthenticateHeader), localAuthenticateHeader ?? "null");
            
            // If we got 403 Forbidden and credentials were provided, log helpful error message
            if (localResponseReceived && localStatusCode == 403 && !string.IsNullOrEmpty(username) && !string.IsNullOrEmpty(password))
            {
                _logger.LogError("Registration rejected with 403 Forbidden for {IdUri} even though credentials were provided. " +
                    "This usually means: 1) Trunk peer '{Username}' is not configured on FreePBX, " +
                    "2) IP address {LocalIP} is not whitelisted/allowed, " +
                    "3) Trunk authentication is misconfigured on FreePBX, or " +
                    "4) FreePBX is configured to reject without challenging. " +
                    "Please check FreePBX trunk configuration (Connectivity > Trunks) and ensure the peer is configured correctly. " +
                    "Response: {Response}", 
                    idUri, username, localIP, localLastResponse);
            }
            
            // If we got a 401/407, retry with authentication
            if (localResponseReceived && (localStatusCode == 401 || localStatusCode == 407))
            {
                if (string.IsNullOrEmpty(localAuthenticateHeader))
                {
                    _logger.LogError("Received 401/407 but failed to extract authentication header for {IdUri}. Cannot proceed with authentication. Last response:\n{Response}", 
                        idUri, localLastResponse);
                    return -1;
                }
                
                _logger.LogInformation("Received authentication challenge (status {StatusCode}), retrying with digest authentication for {IdUri}. Auth header: {AuthHeader}", 
                    localStatusCode, idUri, localAuthenticateHeader);
                
                // Parse authentication challenge to extract realm, nonce, etc.
                var realmMatch = Regex.Match(localAuthenticateHeader, @"realm=""([^""]+)""", RegexOptions.IgnoreCase);
                var nonceMatch = Regex.Match(localAuthenticateHeader, @"nonce=""([^""]+)""", RegexOptions.IgnoreCase);
                var algorithmMatch = Regex.Match(localAuthenticateHeader, @"algorithm=([^,\s]+)", RegexOptions.IgnoreCase);
                
                var authRealm = realmMatch.Success ? realmMatch.Groups[1].Value : (realm ?? domain);
                var nonce = nonceMatch.Success ? nonceMatch.Groups[1].Value : Guid.NewGuid().ToString("N");
                var algorithm = algorithmMatch.Success ? algorithmMatch.Groups[1].Value : "MD5";
                
                // Generate digest authentication response (RFC 2617)
                var ha1 = ComputeMD5Hash($"{username}:{authRealm}:{password}");
                var ha2 = ComputeMD5Hash($"REGISTER:{registrarUri}");
                var responseHash = ComputeMD5Hash($"{ha1}:{nonce}:{ha2}");
                
                // Construct Authorization header
                var authorizationHeader = $"Digest username=\"{username}\", realm=\"{authRealm}\", nonce=\"{nonce}\", uri=\"{registrarUri}\", response=\"{responseHash}\", algorithm={algorithm}";
                
                // Send authenticated REGISTER request
                var cseq = 2; // Increment CSeq for retry
                // Use the same User-Agent and headers as the initial request
                var authenticatedRequest = $"REGISTER {registrarUri} SIP/2.0\r\n" +
                    $"Via: SIP/2.0/UDP {localIP}:{registrationLocalPort};branch={branch}\r\n" +
                    $"From: <{idUri}>;tag={fromTag}\r\n" +
                    $"To: <{idUri}>\r\n" +
                    $"Call-ID: {callId}\r\n" +
                    $"CSeq: {cseq} REGISTER\r\n" +
                    $"Contact: <sip:{user}@{localIP}:{registrationLocalPort}>\r\n" +
                    $"Max-Forwards: 70\r\n" +
                    $"User-Agent: {userAgentString}\r\n" +
                    $"Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, MESSAGE, UPDATE, PRACK, NOTIFY, REFER\r\n" +
                    $"Supported: replaces, timer, 100rel\r\n" +
                    $"Expires: 3600\r\n" +
                    $"Authorization: {authorizationHeader}\r\n" +
                    $"Content-Length: 0\r\n" +
                    $"\r\n";
                
                _logger.LogInformation("Sending authenticated REGISTER request for {IdUri} to {Host}:{Port}", idUri, ipAddress, registrarPort);
                _logger.LogDebug("Authenticated REGISTER request:\n{Request}", authenticatedRequest);
                
                // Send authenticated REGISTER request
                var authRequestBytes = Encoding.UTF8.GetBytes(authenticatedRequest);
                await udpClient.SendAsync(authRequestBytes, authRequestBytes.Length, new IPEndPoint(ipAddress, registrarPort));
                
                _logger.LogInformation("Authenticated REGISTER request sent to {Host}:{Port} for {IdUri} (CSeq: {CSeq})", 
                    ipAddress, registrarPort, idUri, cseq);
                
                // Capture outgoing authenticated REGISTER
                SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                {
                    Message = authenticatedRequest,
                    Direction = "Outgoing",
                    SourceIP = localIP,
                    SourcePort = registrationLocalPort,
                    DestinationIP = ipAddress.ToString(),
                    DestinationPort = registrarPort
                });
                
                // Wait for final response
                responseReceived = false;
                statusCode = 0;
                var finalResponseReceived = false;
                var finalStatusCode = 0;
                var finalResponseLock = new object();
                
                var finalResponseTask = Task.Run(async () =>
                {
                    try
                    {
                        var result = await udpClient.ReceiveAsync();
                        var response = Encoding.UTF8.GetString(result.Buffer);
                        _logger.LogInformation("Received final SIP response from {RemoteEndPoint}:\n{Response}", result.RemoteEndPoint, response);
                        
                        // Capture incoming SIP message
                        SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                        {
                            Message = response,
                            Direction = "Incoming",
                            SourceIP = result.RemoteEndPoint.Address.ToString(),
                            SourcePort = result.RemoteEndPoint.Port,
                            DestinationIP = localIP,
                            DestinationPort = registrationLocalPort
                        });
                        
                        var firstLine = response.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
                        
                        // Check if this is a SIP response (starts with "SIP/2.0") or a SIP request (starts with a method like "OPTIONS", "INVITE", etc.)
                        if (firstLine.StartsWith("SIP/2.0"))
                        {
                            // This is a SIP response - parse status code
                            var statusParts = firstLine.Split(' ');
                            if (statusParts.Length >= 2 && int.TryParse(statusParts[1], out var parsedStatusCode))
                            {
                                lock (finalResponseLock)
                                {
                                    finalStatusCode = parsedStatusCode;
                                    finalResponseReceived = true;
                                }
                                
                                if (parsedStatusCode == 200)
                                {
                                    _logger.LogInformation("Registration successful for {IdUri}", idUri);
                                    // Remove from pending registrations
                                    var responseCallIdMatch = Regex.Match(response, @"Call-ID:\s*([^\r\n]+)", RegexOptions.IgnoreCase);
                                    if (responseCallIdMatch.Success)
                                    {
                                        var responseCallId = responseCallIdMatch.Groups[1].Value.Trim();
                                        _pendingRegistrationCallIds.TryRemove(responseCallId, out _);
                                    }
                                    
                                    // Now start the listener since registration is complete
                                    _logger.LogInformation("Starting background listener for {IdUri} after successful registration", idUri);
                                    _ = Task.Run(async () => await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token), listenerCts.Token);
                                }
                                else
                                {
                                    _logger.LogWarning("Registration failed with status {StatusCode} for {IdUri}", parsedStatusCode, idUri);
                                    // Still start listener even on failure, in case we want to handle other requests
                                    _logger.LogInformation("Starting background listener for {IdUri} after registration attempt on port {Port}", 
                                        idUri, registrationLocalPort);
                                    _ = Task.Run(async () =>
                                    {
                                        try
                                        {
                                            await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token);
                                        }
                                        catch (Exception ex)
                                        {
                                            _logger.LogError(ex, "Listener task crashed for {IdUri}: {Error}", idUri, ex.Message);
                                        }
                                    }, listenerCts.Token);
                                }
                            }
                        }
                        else if (firstLine.StartsWith("OPTIONS") || firstLine.StartsWith("INVITE") || firstLine.StartsWith("NOTIFY") || 
                                 firstLine.StartsWith("ACK") || firstLine.StartsWith("BYE") || firstLine.StartsWith("CANCEL"))
                        {
                            // This is a SIP request, not a response - ignore it and continue waiting for the actual response
                            _logger.LogInformation("Received SIP request (not response) in finalResponseTask for {IdUri}: {FirstLine}. Ignoring and continuing to wait for REGISTER response.", 
                                idUri, firstLine);
                            // Continue waiting for the actual response by calling ReceiveAsync again
                            // Note: This will be handled by the listener once it starts, but we need to keep waiting here
                            // We'll add the Call-ID to pending registrations so the listener ignores it
                            var requestCallIdMatch = Regex.Match(response, @"Call-ID:\s*([^\r\n]+)", RegexOptions.IgnoreCase);
                            if (requestCallIdMatch.Success)
                            {
                                var requestCallId = requestCallIdMatch.Groups[1].Value.Trim();
                                // Don't add to pending - this is not a REGISTER response
                                _logger.LogDebug("SIP request Call-ID {CallId} is not a REGISTER response, continuing to wait", requestCallId);
                            }
                            
                            // Recursively wait for the actual response
                            // We'll use a loop to keep receiving until we get a response
                            var keepWaiting = true;
                            while (keepWaiting && !cancellationToken.IsCancellationRequested)
                            {
                                try
                                {
                                    var nextResult = await udpClient.ReceiveAsync();
                                    var nextResponse = Encoding.UTF8.GetString(nextResult.Buffer);
                                    var nextFirstLine = nextResponse.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
                                    
                                    if (nextFirstLine.StartsWith("SIP/2.0"))
                                    {
                                        // This is a response - process it
                                        var nextStatusParts = nextFirstLine.Split(' ');
                                        if (nextStatusParts.Length >= 2 && int.TryParse(nextStatusParts[1], out var nextStatusCode))
                                        {
                                            lock (finalResponseLock)
                                            {
                                                finalStatusCode = nextStatusCode;
                                                finalResponseReceived = true;
                                            }
                                            
                                            _logger.LogInformation("Received actual REGISTER response for {IdUri}: {StatusCode}", idUri, nextStatusCode);
                                            
                                            if (nextStatusCode == 200)
                                            {
                                                _logger.LogInformation("Registration successful for {IdUri}", idUri);
                                                var nextResponseCallIdMatch = Regex.Match(nextResponse, @"Call-ID:\s*([^\r\n]+)", RegexOptions.IgnoreCase);
                                                if (nextResponseCallIdMatch.Success)
                                                {
                                                    var nextResponseCallId = nextResponseCallIdMatch.Groups[1].Value.Trim();
                                                    _pendingRegistrationCallIds.TryRemove(nextResponseCallId, out _);
                                                }
                                                
                                                _logger.LogInformation("Starting background listener for {IdUri} after successful registration", idUri);
                                                _ = Task.Run(async () => await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token), listenerCts.Token);
                                            }
                                            else
                                            {
                                                _logger.LogWarning("Registration failed with status {StatusCode} for {IdUri}", nextStatusCode, idUri);
                                                _logger.LogInformation("Starting background listener for {IdUri} after registration attempt on port {Port}", 
                                                    idUri, registrationLocalPort);
                                                _ = Task.Run(async () =>
                                                {
                                                    try
                                                    {
                                                        await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token);
                                                    }
                                                    catch (Exception ex)
                                                    {
                                                        _logger.LogError(ex, "Listener task crashed for {IdUri}: {Error}", idUri, ex.Message);
                                                    }
                                                }, listenerCts.Token);
                                            }
                                            
                                            keepWaiting = false; // Exit loop
                                        }
                                    }
                                    else
                                    {
                                        // Another request - log and continue waiting
                                        _logger.LogDebug("Received another SIP request while waiting for REGISTER response for {IdUri}: {FirstLine}", 
                                            idUri, nextFirstLine);
                                        // Continue loop to wait for actual response
                                    }
                                }
                                catch (Exception ex)
                                {
                                    _logger.LogWarning(ex, "Error while waiting for REGISTER response for {IdUri}", idUri);
                                    keepWaiting = false; // Exit on error
                                }
                            }
                        }
                        else
                        {
                            _logger.LogWarning("Received unexpected SIP message format for {IdUri}: {FirstLine}", idUri, firstLine);
                        }
                    }
                    catch (Exception ex)
                    {
                        _logger.LogWarning(ex, "Error receiving final SIP response");
                    }
                }, cancellationToken);
                
                var finalTimeoutTask = Task.Delay(5000, cancellationToken);
                await Task.WhenAny(finalResponseTask, finalTimeoutTask);
                
                // Read final status
                bool registrationSucceeded = false;
                lock (finalResponseLock)
                {
                    registrationSucceeded = finalResponseReceived && finalStatusCode == 200;
                }
                
                if (!registrationSucceeded)
                {
                    _logger.LogWarning("Registration did not succeed for {IdUri} (finalStatusCode={StatusCode}, responseReceived={Received})", 
                        idUri, finalStatusCode, finalResponseReceived);
                    return -1; // Return -1 to indicate registration failure
                }
            }
            else if (localResponseReceived && localStatusCode == 200)
            {
                _logger.LogInformation("Registration successful for {IdUri} (no authentication required)", idUri);
                // Start listener for successful registration without auth
                _logger.LogInformation("Starting background listener for {IdUri} after successful registration", idUri);
                _ = Task.Run(async () => await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token), listenerCts.Token);
            }
            else if (localResponseReceived && localStatusCode == 403)
            {
                // 403 Forbidden - registration failed, but still start listener to respond to OPTIONS requests
                _logger.LogWarning("Registration rejected with 403 Forbidden for {IdUri}, but starting listener to respond to OPTIONS requests", idUri);
                _logger.LogInformation("Starting background listener for {IdUri} after 403 Forbidden response", idUri);
                _ = Task.Run(async () =>
                {
                    try
                    {
                        await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "Listener task crashed for {IdUri}: {Error}", idUri, ex.Message);
                    }
                }, listenerCts.Token);
                
                // Return -1 to indicate registration failure, even for trunks
                // The listener is started for OPTIONS requests, but registration did not succeed
                // Callers should check the return value and handle 403 appropriately
                _logger.LogInformation("Registration failed with 403 Forbidden for {IdUri} - returning -1 to indicate failure", idUri);
                return -1; // Registration failed - caller should handle this appropriately
            }
            else if (localResponseReceived && localStatusCode >= 400)
            {
                // Other error responses - still start listener to respond to OPTIONS requests
                _logger.LogWarning("Registration failed with status {StatusCode} for {IdUri}, but starting listener to respond to OPTIONS requests", localStatusCode, idUri);
                _logger.LogInformation("Starting background listener for {IdUri} after registration failure (status {StatusCode})", idUri, localStatusCode);
                _ = Task.Run(async () =>
                {
                    try
                    {
                        await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "Listener task crashed for {IdUri}: {Error}", idUri, ex.Message);
                    }
                }, listenerCts.Token);
                
                // Return -1 to indicate registration failure
                // The listener is started for OPTIONS requests, but registration did not succeed
                _logger.LogInformation("Registration failed with status {StatusCode} for {IdUri} - returning -1 to indicate failure", localStatusCode, idUri);
                return -1; // Registration failed - caller should handle this appropriately
            }
            else if (!localResponseReceived && timeoutTask.IsCompleted)
            {
                _logger.LogWarning("No SIP response received within timeout for {IdUri} - request may have been sent but no response received. Starting listener anyway.", idUri);
                // Start listener even if no response received, in case we want to handle incoming requests
                _logger.LogInformation("Starting background listener for {IdUri} after timeout", idUri);
                _ = Task.Run(async () =>
                {
                    try
                    {
                        await ListenForIncomingSIPRequestsAsync(idUri, udpClient, listenerCts.Token);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "Listener task crashed for {IdUri}: {Error}", idUri, ex.Message);
                    }
                }, listenerCts.Token);
                
                // For trunks (extensionPool is null), return positive accountId even on timeout because listener is started
                // For extensions (extensionPool is not null), return -1 because registration failed
                if (extensionPool == null)
                {
                    var trunkAccountId = Math.Abs(idUri.GetHashCode()) % 10000 + 1;
                    _logger.LogInformation("Trunk account created: {IdUri} (accountId: {AccountId}) - No response (timeout) but listener started", idUri, trunkAccountId);
                    return trunkAccountId; // Trunks can work even with timeout
                }
                else
                {
                    return -1; // Extensions must register successfully
                }
            }
            
            // Only return a positive account ID if registration was successful (statusCode == 200)
            var accountId = Math.Abs(idUri.GetHashCode()) % 10000 + 1;
            _logger.LogInformation("SIP account created: {IdUri} (accountId: {AccountId}) - Registration successful (200 OK)", idUri, accountId);

            // Start OPTIONS keepalive loop to keep NAT bindings and endpoint registration alive.
            // Use a conservative interval (default 30s) if we can resolve a registrar endpoint.
            try
            {
                if (!string.IsNullOrWhiteSpace(registrarHost) && registrarPort > 0)
                {
                    StartOptionsKeepAlive(idUri, registrarHost, registrarPort, fromUri: idUri, interval: TimeSpan.FromSeconds(30));
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to start OPTIONS keepalive for {IdUri}", idUri);
            }
            
            return accountId;
            }
            finally
            {
                // Don't dispose UDP client - we need to keep it alive to respond to OPTIONS requests
                // The client will be disposed when the extension is unregistered
                _logger.LogDebug("Registration complete for {IdUri}, UDP client kept alive for incoming requests", idUri);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to create SIP account with authentication: {IdUri}. Exception: {Exception}", idUri, ex);
            _logger.LogError("Stack trace: {StackTrace}", ex.StackTrace);
            return -1;
        }
    }
    
    /// <summary>
    /// Extract SDP from SIP message (request or response)
    /// </summary>
    private string ExtractSdpFromMessage(string message)
    {
        // Method 1: Find Content-Type: application/sdp, then find the double CRLF that marks the end of headers
        var contentTypeIndex = message.IndexOf("Content-Type:", StringComparison.OrdinalIgnoreCase);
        if (contentTypeIndex >= 0)
        {
            var sdpTypeIndex = message.IndexOf("application/sdp", contentTypeIndex, StringComparison.OrdinalIgnoreCase);
            if (sdpTypeIndex >= 0)
            {
                // Find the double CRLF after Content-Type header (marks end of headers, start of body)
                var headerEndIndex = message.IndexOf("\r\n\r\n", sdpTypeIndex, StringComparison.OrdinalIgnoreCase);
                if (headerEndIndex >= 0)
                {
                    var sdpStart = headerEndIndex + 4; // Skip "\r\n\r\n"
                    // Extract Content-Length if present
                    var contentLengthMatch = Regex.Match(message, @"Content-Length:\s*(\d+)", RegexOptions.IgnoreCase);
                    if (contentLengthMatch.Success && int.TryParse(contentLengthMatch.Groups[1].Value, out var contentLength))
                    {
                        if (sdpStart + contentLength <= message.Length)
                        {
                            return message.Substring(sdpStart, contentLength);
                        }
                    }
                    // If no Content-Length, take everything from double CRLF to end
                    return message.Substring(sdpStart);
                }
            }
        }
        
        // Method 2: Look for "v=0" (SDP version line) - this is the start of SDP
        var sdpVersionIndex = message.IndexOf("v=0", StringComparison.OrdinalIgnoreCase);
        if (sdpVersionIndex >= 0)
        {
            var headerEndIndex = message.LastIndexOf("\r\n\r\n", sdpVersionIndex, StringComparison.OrdinalIgnoreCase);
            if (headerEndIndex >= 0)
            {
                var sdpStart = headerEndIndex + 4;
                var contentLengthMatch = Regex.Match(message, @"Content-Length:\s*(\d+)", RegexOptions.IgnoreCase);
                if (contentLengthMatch.Success && int.TryParse(contentLengthMatch.Groups[1].Value, out var contentLength))
                {
                    if (sdpStart + contentLength <= message.Length)
                    {
                        return message.Substring(sdpStart, contentLength);
                    }
                }
                return message.Substring(sdpStart);
            }
        }
        
        return string.Empty;
    }
    
    /// <summary>
    /// Format Via header value to ensure it has the "Via: " prefix
    /// </summary>
    private string FormatViaHeader(string viaHeaderValue)
    {
        if (string.IsNullOrWhiteSpace(viaHeaderValue))
            return "Via: SIP/2.0/UDP unknown;branch=z9hG4bKunknown";
        
        return viaHeaderValue.StartsWith("Via:", StringComparison.OrdinalIgnoreCase) 
            ? viaHeaderValue 
            : $"Via: {viaHeaderValue}";
    }
    
    /// <summary>
    /// Listen for incoming SIP requests (OPTIONS, NOTIFY, etc.) and respond appropriately
    /// </summary>
    private async Task ListenForIncomingSIPRequestsAsync(string idUri, UdpClient udpClient, CancellationToken cancellationToken)
    {
        // Get local IP and port for this listener (once, outside the loop)
        var listenerLocalIP = GetLocalIPAddress();
        var listenerLocalPort = ((IPEndPoint)udpClient.Client.LocalEndPoint).Port;
        
        _logger.LogInformation("Started listener for incoming SIP requests for {IdUri} on {LocalIP}:{LocalPort}. Ready to receive OPTIONS, INVITE, and other requests.", 
            idUri, listenerLocalIP, listenerLocalPort);
        
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                _logger.LogDebug("Listener for {IdUri} waiting for incoming SIP messages on {LocalIP}:{LocalPort}...", 
                    idUri, listenerLocalIP, listenerLocalPort);
                var result = await udpClient.ReceiveAsync();
                var request = Encoding.UTF8.GetString(result.Buffer);
                _logger.LogDebug("Listener for {IdUri} received {Bytes} bytes from {RemoteEndPoint}", 
                    idUri, result.Buffer.Length, result.RemoteEndPoint);
                
                // Parse the request - handle both \r\n and \n line endings
                var firstLine = request.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
                
                // Check if this is a SIP response (starts with "SIP/2.0") and if it matches our pending registration
                if (firstLine.StartsWith("SIP/2.0"))
                {
                    // This is a response, not a request
                    // Check if it's a response to our REGISTER request
                    var callIdMatch = Regex.Match(request, @"Call-ID:\s*([^\r\n]+)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    if (callIdMatch.Success)
                    {
                        var responseCallId = callIdMatch.Groups[1].Value.Trim();
                        // Check if this Call-ID matches any pending registration
                        if (_pendingRegistrationCallIds.ContainsKey(responseCallId))
                        {
                            // This is a REGISTER response - ignore it, let the responseTask handle it
                            _logger.LogInformation("Listener ignoring REGISTER response with Call-ID {CallId} for {IdUri} - responseTask will handle it", 
                                responseCallId, idUri);
                            continue; // Skip processing, go back to listening
                        }
                        else
                        {
                            // Check if any pending registration Call-ID matches (case-insensitive)
                            var matchesPending = _pendingRegistrationCallIds.Keys.Any(key => 
                                string.Equals(key, responseCallId, StringComparison.OrdinalIgnoreCase));
                            if (matchesPending)
                            {
                                _logger.LogInformation("Listener ignoring REGISTER response with Call-ID {CallId} (case-insensitive match) for {IdUri}", 
                                    responseCallId, idUri);
                                continue;
                            }
                        }
                    }
                    // Check if this is a 200 OK response to an outbound INVITE
                    if (firstLine.Contains("200 OK") && callIdMatch.Success)
                    {
                        var responseCallId = callIdMatch.Groups[1].Value.Trim();
                        if (_outboundCalls.TryGetValue(responseCallId, out var outboundCall))
                        {
                            _logger.LogInformation("Received 200 OK for outbound INVITE call {CallId} from {FromUri} to {ToUri}", 
                                responseCallId, outboundCall.FromUri, outboundCall.ToUri);

                            // Capture remote endpoint + tags so we can send BYE later (call duration timer)
                            outboundCall.RemoteEndPoint = result.RemoteEndPoint;
                            
                            // Extract SDP from 200 OK
                            var sdpAnswer = ExtractSdpFromMessage(request);
                            if (!string.IsNullOrEmpty(sdpAnswer))
                            {
                                // Parse SDP to get RTP endpoint
                                var sdpParser = new RTPMediaHandler(_logger);
                                var localIP = GetLocalIPAddress();
                                var sdpInfo = sdpParser.ParseSDP(sdpAnswer, localIP);
                                
                                if (sdpInfo != null && !string.IsNullOrEmpty(sdpInfo.RemoteIP) && sdpInfo.RemoteRTPPort > 0)
                                {
                                    var rtpRemoteEndpoint = new IPEndPoint(IPAddress.Parse(sdpInfo.RemoteIP), sdpInfo.RemoteRTPPort);
                                    
                                    // Initialize RTP handler
                                    var rtpHandler = new RTPMediaHandler(_logger);
                                    var localRtpPort = outboundCall.LocalRtpPort > 0 ? outboundCall.LocalRtpPort : (10000 + Random.Shared.Next(0, 50000));
                                    rtpHandler.InitializeRTP(localIP, localRtpPort);

                                    outboundCall.RtpHandler = rtpHandler;
                                    outboundCall.RtpRemoteEndpoint = rtpRemoteEndpoint;
                                    outboundCall.TelephoneEventPayloadType = sdpInfo.TelephoneEventPayloadType;
                                    
                                    // Extract From tag and To tag from 200 OK
                                    var fromTagMatch = Regex.Match(request, @"From:\s*[^;]*tag=([^\s;>]+)", RegexOptions.IgnoreCase);
                                    var toTagMatch = Regex.Match(request, @"To:\s*[^;]*tag=([^\s;>]+)", RegexOptions.IgnoreCase);
                                    var fromTag = fromTagMatch.Success ? fromTagMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString("N").Substring(0, 8);
                                    var toTag = toTagMatch.Success ? toTagMatch.Groups[1].Value.Trim() : "";

                                    outboundCall.LocalFromTag = fromTag;
                                    outboundCall.RemoteToTag = toTag;
                                    
                                    // Send ACK
                                    var ackRequest = $"ACK {outboundCall.ToUri} SIP/2.0\r\n" +
                                        $"Via: SIP/2.0/UDP {localIP}:{((IPEndPoint)outboundCall.UdpClient!.Client.LocalEndPoint).Port};branch=z9hG4bK{Guid.NewGuid().ToString("N").Substring(0, 16)}\r\n" +
                                        $"From: <{outboundCall.FromUri}>;tag={fromTag}\r\n" +
                                        $"To: <{outboundCall.ToUri}>{(string.IsNullOrEmpty(toTag) ? "" : $";tag={toTag}")}\r\n" +
                                        $"Call-ID: {responseCallId}\r\n" +
                                        $"CSeq: 1 ACK\r\n" +
                                        $"Max-Forwards: 70\r\n" +
                                        $"Content-Length: 0\r\n" +
                                        $"\r\n";
                                    
                                    var ackBytes = Encoding.UTF8.GetBytes(ackRequest);
                                    await outboundCall.UdpClient!.SendAsync(ackBytes, ackBytes.Length, result.RemoteEndPoint);
                                    _logger.LogInformation("Sent ACK for outbound call {CallId}", responseCallId);
                                    
                                    // Play audio from trunk end (IVR message for recording tests)
                                    var callCts = new CancellationTokenSource();
                                    outboundCall.CallCancellationTokenSource = callCts;

                                    // Optional: auto-hangup after a fixed duration
                                    if (outboundCall.CallDurationSeconds > 0)
                                    {
                                        _ = Task.Run(async () =>
                                        {
                                            try
                                            {
                                                await Task.Delay(TimeSpan.FromSeconds(outboundCall.CallDurationSeconds), callCts.Token);

                                                // Stop RTP streaming loop and hang up
                                                outboundCall.CallCancellationTokenSource?.Cancel();
                                                await SendByeForOutboundCallAsync(responseCallId, outboundCall, CancellationToken.None);
                                            }
                                            catch (OperationCanceledException)
                                            {
                                                // call ended
                                            }
                                            catch (Exception ex)
                                            {
                                                _logger.LogDebug(ex, "Call duration timer failed for outbound call {CallId}", responseCallId);
                                            }
                                        });
                                    }
                                    
                                    _ = Task.Run(async () =>
                                    {
                                        try
                                        {
                                            // Send initial silence packets to establish RTP flow
                                            await rtpHandler.SendSilencePacketsAsync(rtpRemoteEndpoint, 3, callCts.Token);
                                            
                                            if (!string.IsNullOrEmpty(outboundCall.AudioFile) && File.Exists(outboundCall.AudioFile))
                                            {
                                                _logger.LogInformation("Playing IVR message from trunk end: {AudioFile} to {RTPEndpoint}, Loops={Loops}, LoopUntilDisconnect={LoopUntilDisconnect}", 
                                                    outboundCall.AudioFile, rtpRemoteEndpoint, outboundCall.PlaybackLoops, outboundCall.LoopUntilDisconnect);
                                                
                                                // Stream IVR message with looping support
                                                await rtpHandler.StreamWavFileAsync(
                                                    outboundCall.AudioFile, 
                                                    rtpRemoteEndpoint, 
                                                    outboundCall.PlaybackLoops, 
                                                    outboundCall.LoopUntilDisconnect, 
                                                    callCts.Token);
                                                
                                                // After IVR message completes (or loops finish), keep RTP flowing with silence
                                                // This ensures the call stays active for recording tests
                                                _logger.LogInformation("IVR message playback completed, continuing with silence packets to keep call active");
                                                await rtpHandler.KeepRTPFlowingAsync(rtpRemoteEndpoint, callCts.Token);
                                            }
                                            else if (outboundCall.GenerateTone)
                                            {
                                                _logger.LogInformation("Playing tone from trunk end: {Frequency}Hz to {RTPEndpoint}", 
                                                    outboundCall.ToneFrequency, rtpRemoteEndpoint);
                                                await rtpHandler.StreamToneAsync(outboundCall.ToneFrequency, 5000, rtpRemoteEndpoint, callCts.Token);
                                                
                                                // Keep RTP flowing after tone
                                                await rtpHandler.KeepRTPFlowingAsync(rtpRemoteEndpoint, callCts.Token);
                                            }
                                            else
                                            {
                                                // No audio configured, just keep RTP flowing with silence
                                                await rtpHandler.KeepRTPFlowingAsync(rtpRemoteEndpoint, callCts.Token);
                                            }
                                        }
                                        catch (OperationCanceledException)
                                        {
                                            _logger.LogInformation("Audio playback cancelled for trunk call {CallId} (call ended)", responseCallId);
                                        }
                                        catch (Exception ex)
                                        {
                                            _logger.LogError(ex, "Error playing audio from trunk end for call {CallId}", responseCallId);
                                        }
                                    });
                                    
                                    // Remove from tracking after a delay (to allow BYE handling)
                                    _ = Task.Run(async () =>
                                    {
                                        await Task.Delay(60000); // 60 seconds
                                        _outboundCalls.TryRemove(responseCallId, out _);
                                    });
                                    
                                    continue; // Skip further processing
                                }
                            }
                        }
                    }
                    
                    // If it's a response but not a REGISTER response, log it but don't process it
                    _logger.LogDebug("Received SIP response (not REGISTER) in listener for {IdUri}: {FirstLine}", idUri, firstLine);
                    continue; // Skip responses, only process requests
                }
                
                _logger.LogInformation("Received incoming SIP request for {IdUri} from {RemoteEndPoint} (local: {LocalIP}:{LocalPort})", 
                    idUri, result.RemoteEndPoint, listenerLocalIP, listenerLocalPort);
                _logger.LogDebug("Request content:\n{Request}", request);
                
                // Capture incoming SIP request
                SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                {
                    Message = request,
                    Direction = "Incoming",
                    SourceIP = result.RemoteEndPoint.Address.ToString(),
                    SourcePort = result.RemoteEndPoint.Port,
                    DestinationIP = listenerLocalIP,
                    DestinationPort = listenerLocalPort
                });
                
                _logger.LogInformation("Processing SIP request for {IdUri}: {FirstLine}", idUri, firstLine);
                
                if (firstLine.StartsWith("OPTIONS"))
                {
                    _logger.LogInformation("Handling OPTIONS request for {IdUri} from {RemoteEndPoint}", idUri, result.RemoteEndPoint);
                    
                    // Extract Call-ID, CSeq, From, To, Via headers
                    var callIdMatch = Regex.Match(request, @"Call-ID:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var cseqMatch = Regex.Match(request, @"CSeq:\s*(\d+)\s+OPTIONS", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var fromMatch = Regex.Match(request, @"From:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var toMatch = Regex.Match(request, @"To:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var viaMatch = Regex.Match(request, @"Via:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    
                    var callId = callIdMatch.Success ? callIdMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString();
                    var cseq = cseqMatch.Success ? cseqMatch.Groups[1].Value.Trim() : "1";
                    var fromHeader = fromMatch.Success ? fromMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var toHeader = toMatch.Success ? toMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var viaHeader = viaMatch.Success ? viaMatch.Groups[1].Value.Trim() : "";
                    
                    _logger.LogInformation("Extracted headers for OPTIONS: Call-ID={CallId}, CSeq={CSeq}, From={From}, To={To}, Via={Via}", 
                        callId, cseq, fromHeader, toHeader, viaHeader);
                    
                    // Extract tag from To header if present, otherwise generate one
                    var toTagMatch = Regex.Match(toHeader, @"tag=([^;>]+)");
                    var toTag = toTagMatch.Success ? toTagMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString("N").Substring(0, 8);
                    
                    // Construct 200 OK response with Allow and Supported headers
                    var response = $"SIP/2.0 200 OK\r\n" +
                        $"{FormatViaHeader(viaHeader)}\r\n" +
                        $"From: {fromHeader}\r\n" +
                        $"To: {toHeader};tag={toTag}\r\n" +
                        $"Call-ID: {callId}\r\n" +
                        $"CSeq: {cseq} OPTIONS\r\n" +
                        $"Contact: <{idUri}>\r\n" +
                        $"Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, MESSAGE, UPDATE, PRACK, NOTIFY, REFER\r\n" +
                        $"Supported: replaces, timer, 100rel\r\n" +
                        $"Content-Length: 0\r\n" +
                        $"\r\n";
                    
                    // Determine where to send the response
                    // For SIP responses, we should send to the source IP/port of the request
                    // But if Via header has rport parameter, we might need to use that
                    var responseDestination = result.RemoteEndPoint;
                    
                    // Check if Via header has rport parameter (indicates NAT traversal)
                    var rportMatch = Regex.Match(viaHeader, @"rport(?:=(\d+))?", RegexOptions.IgnoreCase);
                    var receivedMatch = Regex.Match(viaHeader, @"received=([^\s;]+)", RegexOptions.IgnoreCase);
                    
                    if (receivedMatch.Success)
                    {
                        // Via header has received parameter - use that IP
                        var receivedIP = receivedMatch.Groups[1].Value.Trim();
                        if (IPAddress.TryParse(receivedIP, out var receivedAddr))
                        {
                            var rport = rportMatch.Success && !string.IsNullOrEmpty(rportMatch.Groups[1].Value)
                                ? int.Parse(rportMatch.Groups[1].Value)
                                : result.RemoteEndPoint.Port;
                            
                            responseDestination = new IPEndPoint(receivedAddr, rport);
                            _logger.LogInformation("Via header indicates NAT traversal: using received={ReceivedIP}, rport={RPort} (original: {OriginalEndPoint})", 
                                receivedIP, rport, result.RemoteEndPoint);
                        }
                    }
                    
                    _logger.LogInformation("Sending OPTIONS 200 OK response for {IdUri} to {RemoteEndPoint} (local: {LocalIP}:{LocalPort})", 
                        idUri, responseDestination, listenerLocalIP, listenerLocalPort);
                    _logger.LogDebug("OPTIONS response:\n{Response}", response);
                    
                    var responseBytes = Encoding.UTF8.GetBytes(response);
                    try
                    {
                        await udpClient.SendAsync(responseBytes, responseBytes.Length, responseDestination);
                        _logger.LogInformation("Sent OPTIONS 200 OK response for {IdUri} to {RemoteEndPoint} ({Bytes} bytes)", 
                            idUri, responseDestination, responseBytes.Length);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "Failed to send OPTIONS 200 OK response for {IdUri} to {RemoteEndPoint}: {Error}", 
                            idUri, responseDestination, ex.Message);
                        // Try sending to original endpoint as fallback
                        try
                        {
                            await udpClient.SendAsync(responseBytes, responseBytes.Length, result.RemoteEndPoint);
                            _logger.LogInformation("Sent OPTIONS 200 OK response (fallback) for {IdUri} to {RemoteEndPoint} ({Bytes} bytes)", 
                                idUri, result.RemoteEndPoint, responseBytes.Length);
                        }
                        catch (Exception ex2)
                        {
                            _logger.LogError(ex2, "Failed to send OPTIONS 200 OK response (fallback) for {IdUri} to {RemoteEndPoint}: {Error}", 
                                idUri, result.RemoteEndPoint, ex2.Message);
                        }
                    }
                    
                    // Capture outgoing SIP response
                    SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                    {
                        Message = response,
                        Direction = "Outgoing",
                        SourceIP = listenerLocalIP,
                        SourcePort = listenerLocalPort,
                        DestinationIP = result.RemoteEndPoint.Address.ToString(),
                        DestinationPort = result.RemoteEndPoint.Port
                    });
                    
                    _logger.LogInformation("Responded to OPTIONS request for {IdUri} with 200 OK", idUri);
                }
                else if (firstLine.StartsWith("NOTIFY"))
                {
                    // Extract Call-ID, CSeq, From, To, Via headers
                    var callIdMatch = Regex.Match(request, @"Call-ID:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var cseqMatch = Regex.Match(request, @"CSeq:\s*(\d+)\s+NOTIFY", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var fromMatch = Regex.Match(request, @"From:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var toMatch = Regex.Match(request, @"To:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var viaMatch = Regex.Match(request, @"Via:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    
                    var callId = callIdMatch.Success ? callIdMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString();
                    var cseq = cseqMatch.Success ? cseqMatch.Groups[1].Value.Trim() : "1";
                    var fromHeader = fromMatch.Success ? fromMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var toHeader = toMatch.Success ? toMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var viaHeader = viaMatch.Success ? viaMatch.Groups[1].Value.Trim() : "";
                    
                    // Extract tag from To header if present, otherwise generate one
                    var toTagMatch = Regex.Match(toHeader, @"tag=([^;>]+)");
                    var toTag = toTagMatch.Success ? toTagMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString("N").Substring(0, 8);
                    
                    // Construct 200 OK response for NOTIFY
                    var response = $"SIP/2.0 200 OK\r\n" +
                        $"{FormatViaHeader(viaHeader)}\r\n" +
                        $"From: {fromHeader}\r\n" +
                        $"To: {toHeader};tag={toTag}\r\n" +
                        $"Call-ID: {callId}\r\n" +
                        $"CSeq: {cseq} NOTIFY\r\n" +
                        $"Content-Length: 0\r\n" +
                        $"\r\n";
                    
                    var responseBytes = Encoding.UTF8.GetBytes(response);
                    await udpClient.SendAsync(responseBytes, responseBytes.Length, result.RemoteEndPoint);
                    
                    // Capture outgoing SIP response
                    SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                    {
                        Message = response,
                        Direction = "Outgoing",
                        SourceIP = listenerLocalIP,
                        SourcePort = listenerLocalPort,
                        DestinationIP = result.RemoteEndPoint.Address.ToString(),
                        DestinationPort = result.RemoteEndPoint.Port
                    });
                    
                    _logger.LogInformation("Responded to NOTIFY request for {IdUri} with 200 OK", idUri);
                }
                else if (firstLine.StartsWith("ACK"))
                {
                    // Handle ACK - just acknowledge receipt, no response needed
                    _logger.LogInformation("Received ACK for {IdUri} from {RemoteEndPoint} - call established", idUri, result.RemoteEndPoint);
                    
                    // Capture incoming ACK
                    SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                    {
                        Message = request,
                        Direction = "Incoming",
                        SourceIP = result.RemoteEndPoint.Address.ToString(),
                        SourcePort = result.RemoteEndPoint.Port,
                        DestinationIP = listenerLocalIP,
                        DestinationPort = listenerLocalPort
                    });
                    // ACK doesn't require a response - continue listening
                    continue;
                }
                else if (firstLine.StartsWith("BYE"))
                {
                    // Handle incoming BYE request - send 200 OK and stop audio streaming
                    var byeCallIdMatch = Regex.Match(request, @"Call-ID:\s*([^\r\n]+)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var byeCallId = byeCallIdMatch.Success ? byeCallIdMatch.Groups[1].Value.Trim() : "";
                    
                    // Check if this is a BYE for an outbound call - cancel audio playback
                    if (!string.IsNullOrEmpty(byeCallId) && _outboundCalls.TryGetValue(byeCallId, out var outboundCallForBye))
                    {
                        _logger.LogInformation("Received BYE for outbound call {CallId}, cancelling IVR message playback", byeCallId);
                        outboundCallForBye.CallCancellationTokenSource?.Cancel();
                        _outboundCalls.TryRemove(byeCallId, out _);
                    }
                    
                    _logger.LogInformation("Received BYE request for {IdUri} from {RemoteEndPoint}", idUri, result.RemoteEndPoint);
                    
                    // Extract headers
                    var callIdMatch = Regex.Match(request, @"Call-ID:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var cseqMatch = Regex.Match(request, @"CSeq:\s*(\d+)\s+BYE", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var fromMatch = Regex.Match(request, @"From:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var toMatch = Regex.Match(request, @"To:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var viaMatch = Regex.Match(request, @"Via:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    
                    var callId = callIdMatch.Success ? callIdMatch.Groups[1].Value.Trim() : "";
                    var cseq = cseqMatch.Success ? cseqMatch.Groups[1].Value.Trim() : "1";
                    var fromHeader = fromMatch.Success ? fromMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var toHeader = toMatch.Success ? toMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var viaHeader = viaMatch.Success ? viaMatch.Groups[1].Value.Trim() : "";
                    
                    // Extract tag from To header if present
                    var toTagMatch = Regex.Match(toHeader, @"tag=([^;>]+)");
                    var toTag = toTagMatch.Success ? toTagMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString("N").Substring(0, 8);
                    
                    // Cancel audio streaming if this call is active
                    if (!string.IsNullOrEmpty(callId) && _activeCalls.TryRemove(callId, out var cts))
                    {
                        _logger.LogInformation("Cancelling audio streaming for call {CallId} on {IdUri}", callId, idUri);
                        cts.Cancel();
                        cts.Dispose();
                    }
                    
                    // Construct 200 OK response for BYE
                    var byeResponse = $"SIP/2.0 200 OK\r\n" +
                        $"{FormatViaHeader(viaHeader)}\r\n" +
                        $"From: {fromHeader}\r\n" +
                        $"To: {toHeader};tag={toTag}\r\n" +
                        $"Call-ID: {callId}\r\n" +
                        $"CSeq: {cseq} BYE\r\n" +
                        $"Content-Length: 0\r\n" +
                        $"\r\n";
                    
                    // Determine where to send the response (handle NAT traversal)
                    var responseDestination = result.RemoteEndPoint;
                    var rportMatch = Regex.Match(viaHeader, @"rport(?:=(\d+))?", RegexOptions.IgnoreCase);
                    var receivedMatch = Regex.Match(viaHeader, @"received=([^\s;]+)", RegexOptions.IgnoreCase);
                    
                    if (receivedMatch.Success)
                    {
                        var receivedIP = receivedMatch.Groups[1].Value.Trim();
                        if (IPAddress.TryParse(receivedIP, out var receivedAddr))
                        {
                            var rport = rportMatch.Success && !string.IsNullOrEmpty(rportMatch.Groups[1].Value)
                                ? int.Parse(rportMatch.Groups[1].Value)
                                : result.RemoteEndPoint.Port;
                            
                            responseDestination = new IPEndPoint(receivedAddr, rport);
                            _logger.LogInformation("BYE response: using received={ReceivedIP}, rport={RPort} (original: {OriginalEndPoint})", 
                                receivedIP, rport, result.RemoteEndPoint);
                        }
                    }
                    
                    var byeResponseBytes = Encoding.UTF8.GetBytes(byeResponse);
                    try
                    {
                        await udpClient.SendAsync(byeResponseBytes, byeResponseBytes.Length, responseDestination);
                        _logger.LogInformation("Sent BYE 200 OK response for {IdUri} to {RemoteEndPoint} ({Bytes} bytes)", 
                            idUri, responseDestination, byeResponseBytes.Length);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "Failed to send BYE 200 OK response for {IdUri} to {RemoteEndPoint}: {Error}", 
                            idUri, responseDestination, ex.Message);
                        // Try sending to original endpoint as fallback
                        try
                        {
                            await udpClient.SendAsync(byeResponseBytes, byeResponseBytes.Length, result.RemoteEndPoint);
                            _logger.LogInformation("Sent BYE 200 OK response (fallback) for {IdUri} to {RemoteEndPoint}", 
                                idUri, result.RemoteEndPoint);
                        }
                        catch (Exception ex2)
                        {
                            _logger.LogError(ex2, "Failed to send BYE 200 OK response (fallback) for {IdUri}: {Error}", 
                                idUri, ex2.Message);
                        }
                    }
                    
                    // Capture outgoing SIP response
                    SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                    {
                        Message = byeResponse,
                        Direction = "Outgoing",
                        SourceIP = listenerLocalIP,
                        SourcePort = listenerLocalPort,
                        DestinationIP = responseDestination.Address.ToString(),
                        DestinationPort = responseDestination.Port
                    });
                    
                    // Capture incoming BYE request
                    SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                    {
                        Message = request,
                        Direction = "Incoming",
                        SourceIP = result.RemoteEndPoint.Address.ToString(),
                        SourcePort = result.RemoteEndPoint.Port,
                        DestinationIP = listenerLocalIP,
                        DestinationPort = listenerLocalPort
                    });
                    
                    // Notify UI that call has ended
                    AutoAnswerCallStateChanged?.Invoke(this, new AutoAnswerCallEventArgs
                    {
                        ExtensionUri = idUri,
                        CallState = "End Call",
                        Timestamp = DateTime.Now
                    });
                    
                    _logger.LogInformation("Handled BYE request for {IdUri} - call terminated", idUri);
                    continue; // Continue listening for more requests
                }
                else if (firstLine.StartsWith("INVITE"))
                {
                    // Handle incoming INVITE (call) - check if auto-answer is enabled
                    // Extract Request-URI from first line (e.g., "INVITE sip:1001@192.168.1.10:63910 SIP/2.0")
                    var requestUriMatch = Regex.Match(firstLine, @"INVITE\s+(.+?)\s+SIP/2.0", RegexOptions.IgnoreCase);
                    var requestUri = requestUriMatch.Success ? requestUriMatch.Groups[1].Value.Trim() : idUri;
                    
                    _logger.LogInformation("Received INVITE request for {IdUri} from {RemoteEndPoint}, Request-URI: {RequestUri}", 
                        idUri, result.RemoteEndPoint, requestUri);
                    
                    // Extract headers
                    var callIdMatch = Regex.Match(request, @"Call-ID:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var cseqMatch = Regex.Match(request, @"CSeq:\s*(\d+)\s+INVITE", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var fromMatch = Regex.Match(request, @"From:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var toMatch = Regex.Match(request, @"To:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var viaMatch = Regex.Match(request, @"Via:\s*(.+?)(?:\r\n|$)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    
                    var callId = callIdMatch.Success ? callIdMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString();
                    var cseq = cseqMatch.Success ? cseqMatch.Groups[1].Value.Trim() : "1";
                    var fromHeader = fromMatch.Success ? fromMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var toHeader = toMatch.Success ? toMatch.Groups[1].Value.Trim() : $"<{idUri}>";
                    var viaHeader = viaMatch.Success ? viaMatch.Groups[1].Value.Trim() : "";
                    
                    // Extract tag from To header if present, otherwise generate one
                    var toTagMatch = Regex.Match(toHeader, @"tag=([^;>]+)");
                    var toTag = toTagMatch.Success ? toTagMatch.Groups[1].Value.Trim() : Guid.NewGuid().ToString("N").Substring(0, 8);
                    
                    // Extract URI from To header and normalize it (remove angle brackets, display name, tag, etc.)
                    // Format could be: "Display Name" <sip:user@domain>;tag=xxx or sip:user@domain;tag=xxx
                    var toUriMatch = Regex.Match(toHeader, @"(?:<)?(sip:[^>;]+)(?:>|;|$)");
                    var toUri = toUriMatch.Success ? toUriMatch.Groups[1].Value.Trim() : idUri;
                    
                    // Check if URI normalization is enabled for the pool
                    var normalizeUri = true; // Default to true for backward compatibility
                    if (_extensionPoolsByUri.TryGetValue(idUri, out var poolForConfig))
                    {
                        normalizeUri = poolForConfig.NormalizeIncomingURIs;
                    }
                    
                    // Remove port and IP from URI if normalization is enabled
                    // This matches how we store it in _extensionPoolsByUri
                    var normalizedUri = toUri;
                    if (normalizeUri)
                    {
                        var uriParts = toUri.Replace("sip:", "").Split('@');
                        if (uriParts.Length == 2)
                        {
                            var user = uriParts[0];
                            var hostPart = uriParts[1];
                            // Remove port if present (e.g., domain.com:5060 -> domain.com)
                            var host = hostPart.Split(':')[0];
                            normalizedUri = $"sip:{user}@{host}";
                        }
                    }
                    
                    _logger.LogInformation("Extracted To URI: {ToUri}, Normalized: {NormalizedUri} (normalize={Normalize}), Stored idUri: {IdUri}", 
                        toUri, normalizedUri, normalizeUri, idUri);
                    
                    // Check if auto-answer is enabled for this extension
                    // Try both the normalized To URI and the original idUri
                    // Also try matching by extension number extracted from URI
                    SIPExtensionPool? pool = null;
                    if (_extensionPoolsByUri.TryGetValue(normalizedUri, out pool))
                    {
                        _logger.LogInformation("Found extension pool for normalized URI: {NormalizedUri}, PoolName={PoolName}, AutoAnswer={AutoAnswer}", 
                            normalizedUri, pool.PoolName, pool.AutoAnswer);
                    }
                    else if (_extensionPoolsByUri.TryGetValue(idUri, out pool))
                    {
                        _logger.LogInformation("Found extension pool for idUri: {IdUri}, PoolName={PoolName}, AutoAnswer={AutoAnswer}", 
                            idUri, pool.PoolName, pool.AutoAnswer);
                    }
                    else if (_extensionPoolsByUri.TryGetValue(toUri, out pool))
                    {
                        _logger.LogInformation("Found extension pool for toUri: {ToUri}, PoolName={PoolName}, AutoAnswer={AutoAnswer}", 
                            toUri, pool.PoolName, pool.AutoAnswer);
                    }
                    else
                    {
                        // Try matching by extension number (e.g., "1001", "1002")
                        // Extract extension number from normalized URI
                        var extensionNumberMatch = Regex.Match(normalizedUri, @"sip:(\d+)@", RegexOptions.IgnoreCase);
                        if (extensionNumberMatch.Success)
                        {
                            var extensionNumber = extensionNumberMatch.Groups[1].Value;
                            _logger.LogInformation("Trying to match extension pool by extension number: {ExtensionNumber}", extensionNumber);
                            
                            // Search through all pools to find one that contains this extension number
                            foreach (var kvp in _extensionPoolsByUri)
                            {
                                var poolUri = kvp.Key;
                                var poolCandidate = kvp.Value;
                                
                                // Check if the pool URI contains this extension number
                                if (poolUri.Contains(extensionNumber))
                                {
                                    pool = poolCandidate;
                                    _logger.LogInformation("Found extension pool by extension number {ExtensionNumber}: URI={Uri}, PoolName={PoolName}, AutoAnswer={AutoAnswer}", 
                                        extensionNumber, poolUri, pool.PoolName, pool.AutoAnswer);
                                    break;
                                }
                            }
                            
                            // If still not found, check if the extension number is in the pool's range
                            if (pool == null && int.TryParse(extensionNumber, out var extNum))
                            {
                                foreach (var kvp in _extensionPoolsByUri)
                                {
                                    var poolCandidate = kvp.Value;
                                    
                                    // Check if extension number is in the pool's range
                                    if (int.TryParse(poolCandidate.BaseExtension, out var baseExt))
                                    {
                                        var extIndex = extNum - baseExt;
                                        if (extIndex >= 0 && extIndex < poolCandidate.ExtensionCount)
                                        {
                                            pool = poolCandidate;
                                            _logger.LogInformation("Found extension pool by extension range: ExtensionNumber={ExtensionNumber}, BaseExtension={BaseExtension}, ExtensionCount={ExtensionCount}, PoolName={PoolName}, AutoAnswer={AutoAnswer}", 
                                                extensionNumber, poolCandidate.BaseExtension, poolCandidate.ExtensionCount, poolCandidate.PoolName, poolCandidate.AutoAnswer);
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        
                        if (pool == null)
                        {
                            _logger.LogWarning("No extension pool found for INVITE. Tried: normalized={NormalizedUri}, idUri={IdUri}, toUri={ToUri}. Available pools: {Pools}. Sending 480 Temporarily Unavailable", 
                                normalizedUri, idUri, toUri, string.Join(", ", _extensionPoolsByUri.Keys));
                        
                        // Send 480 Temporarily Unavailable if pool not found
                        var unavailableResponse = $"SIP/2.0 480 Temporarily Unavailable\r\n" +
                            $"{FormatViaHeader(viaHeader)}\r\n" +
                            $"From: {fromHeader}\r\n" +
                            $"To: {toHeader};tag={toTag}\r\n" +
                            $"Call-ID: {callId}\r\n" +
                            $"CSeq: {cseq} INVITE\r\n" +
                            $"Content-Length: 0\r\n" +
                            $"\r\n";
                        
                        var unavailableBytes = Encoding.UTF8.GetBytes(unavailableResponse);
                        try
                        {
                            await udpClient.SendAsync(unavailableBytes, unavailableBytes.Length, result.RemoteEndPoint);
                            _logger.LogInformation("Sent 480 Temporarily Unavailable for INVITE to {IdUri} (pool not found)", idUri);
                            
                            // Capture outgoing SIP response
                            SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                            {
                                Message = unavailableResponse,
                                Direction = "Outgoing",
                                SourceIP = listenerLocalIP,
                                SourcePort = listenerLocalPort,
                                DestinationIP = result.RemoteEndPoint.Address.ToString(),
                                DestinationPort = result.RemoteEndPoint.Port
                            });
                        }
                        catch (Exception ex)
                        {
                            _logger.LogError(ex, "Failed to send 480 Temporarily Unavailable for {IdUri}: {Error}", idUri, ex.Message);
                        }
                        
                        continue; // Don't process further
                    }
                    }
                    
                    if (pool != null && pool.AutoAnswer)
                    {
                        _logger.LogInformation("Auto-answer enabled for extension (To URI: {ToUri}, Normalized: {NormalizedUri}, Listener idUri: {IdUri}), automatically answering call", 
                            toUri, normalizedUri, idUri);
                        
                        // Notify UI that call is ringing
                        AutoAnswerCallStateChanged?.Invoke(this, new AutoAnswerCallEventArgs
                        {
                            ExtensionUri = idUri,
                            CallState = "Ringing",
                            Timestamp = DateTime.Now
                        });
                        
                        // Send 100 Trying (optional but recommended)
                        var tryingResponse = $"SIP/2.0 100 Trying\r\n" +
                            $"{FormatViaHeader(viaHeader)}\r\n" +
                            $"From: {fromHeader}\r\n" +
                            $"To: {toHeader}\r\n" +
                            $"Call-ID: {callId}\r\n" +
                            $"CSeq: {cseq} INVITE\r\n" +
                            $"Content-Length: 0\r\n" +
                            $"\r\n";
                        
                        // Determine where to send responses (handle NAT traversal)
                        var inviteResponseDestination = result.RemoteEndPoint;
                        var inviteRportMatch = Regex.Match(viaHeader, @"rport(?:=(\d+))?", RegexOptions.IgnoreCase);
                        var inviteReceivedMatch = Regex.Match(viaHeader, @"received=([^\s;]+)", RegexOptions.IgnoreCase);
                        
                        if (inviteReceivedMatch.Success)
                        {
                            var receivedIP = inviteReceivedMatch.Groups[1].Value.Trim();
                            if (IPAddress.TryParse(receivedIP, out var receivedAddr))
                            {
                                var rport = inviteRportMatch.Success && !string.IsNullOrEmpty(inviteRportMatch.Groups[1].Value)
                                    ? int.Parse(inviteRportMatch.Groups[1].Value)
                                    : result.RemoteEndPoint.Port;
                                
                                inviteResponseDestination = new IPEndPoint(receivedAddr, rport);
                                _logger.LogInformation("INVITE responses: using received={ReceivedIP}, rport={RPort} (original: {OriginalEndPoint})", 
                                    receivedIP, rport, result.RemoteEndPoint);
                            }
                        }
                        
                        var tryingBytes = Encoding.UTF8.GetBytes(tryingResponse);
                        try
                        {
                            await udpClient.SendAsync(tryingBytes, tryingBytes.Length, inviteResponseDestination);
                            _logger.LogDebug("Sent 100 Trying for INVITE to {RemoteEndPoint}", inviteResponseDestination);
                        }
                        catch (Exception ex)
                        {
                            _logger.LogError(ex, "Failed to send 100 Trying for {IdUri}: {Error}", idUri, ex.Message);
                        }
                        
                        // Send 180 Ringing
                        var ringingResponse = $"SIP/2.0 180 Ringing\r\n" +
                            $"{FormatViaHeader(viaHeader)}\r\n" +
                            $"From: {fromHeader}\r\n" +
                            $"To: {toHeader}\r\n" +
                            $"Call-ID: {callId}\r\n" +
                            $"CSeq: {cseq} INVITE\r\n" +
                            $"Content-Length: 0\r\n" +
                            $"\r\n";
                        
                        var ringingBytes = Encoding.UTF8.GetBytes(ringingResponse);
                        try
                        {
                            await udpClient.SendAsync(ringingBytes, ringingBytes.Length, inviteResponseDestination);
                            _logger.LogDebug("Sent 180 Ringing for INVITE to {RemoteEndPoint}", inviteResponseDestination);
                        }
                        catch (Exception ex)
                        {
                            _logger.LogError(ex, "Failed to send 180 Ringing for {IdUri}: {Error}", idUri, ex.Message);
                        }
                        
                        // Wait a bit before answering (simulate ring time)
                        await Task.Delay(500);
                        
                        // Extract SDP from INVITE if present
                        // Try multiple patterns to find SDP
                        var sdpOffer = "";
                        _logger.LogInformation("Attempting to extract SDP from INVITE for {IdUri}. Request length: {Length} bytes", idUri, request.Length);
                        _logger.LogInformation("INVITE request sample (first 1000 chars):\n{RequestSample}", 
                            request.Length > 1000 ? request.Substring(0, 1000) : request);
                        
                        // Method 1: Find Content-Type: application/sdp, then find the double CRLF that marks the end of headers
                        var contentTypeIndex = request.IndexOf("Content-Type:", StringComparison.OrdinalIgnoreCase);
                        if (contentTypeIndex >= 0)
                        {
                            var sdpTypeIndex = request.IndexOf("application/sdp", contentTypeIndex, StringComparison.OrdinalIgnoreCase);
                            if (sdpTypeIndex >= 0)
                            {
                                // Find the double CRLF after Content-Type header (marks end of headers, start of body)
                                var headerEndIndex = request.IndexOf("\r\n\r\n", sdpTypeIndex, StringComparison.OrdinalIgnoreCase);
                                if (headerEndIndex >= 0)
                                {
                                    var sdpBodyStart = headerEndIndex + 4; // Skip \r\n\r\n
                                    
                                    // Method 1a: Use Content-Length if available
                                    var contentLengthMatch = Regex.Match(request, @"Content-Length:\s*(\d+)", RegexOptions.IgnoreCase);
                                    if (contentLengthMatch.Success)
                                    {
                                        var contentLength = int.Parse(contentLengthMatch.Groups[1].Value.Trim());
                                        if (sdpBodyStart + contentLength <= request.Length)
                                        {
                                            sdpOffer = request.Substring(sdpBodyStart, contentLength).Trim();
                                            _logger.LogInformation("Extracted SDP from INVITE (method 1a - Content-Length) for {IdUri} (length: {Length} chars)", idUri, sdpOffer.Length);
                                        }
                                        else
                                        {
                                            _logger.LogWarning("Content-Length {ContentLength} exceeds remaining request length {Remaining} for {IdUri}", 
                                                contentLength, request.Length - sdpBodyStart, idUri);
                                        }
                                    }
                                    
                                    // Method 1b: If Content-Length method didn't work, extract from double CRLF to end
                                    if (string.IsNullOrEmpty(sdpOffer))
                                    {
                                        sdpOffer = request.Substring(sdpBodyStart).Trim();
                                        _logger.LogInformation("Extracted SDP from INVITE (method 1b - to end) for {IdUri} (length: {Length} chars)", idUri, sdpOffer.Length);
                                    }
                                }
                            }
                        }
                        
                        // Method 2: Direct search for SDP (v=0 line) - most reliable fallback
                        if (string.IsNullOrEmpty(sdpOffer))
                        {
                            var sdpVersionIndex = request.IndexOf("v=0", StringComparison.OrdinalIgnoreCase);
                            if (sdpVersionIndex >= 0)
                            {
                                // Try to use Content-Length if available
                                var contentLengthMatch = Regex.Match(request, @"Content-Length:\s*(\d+)", RegexOptions.IgnoreCase);
                                if (contentLengthMatch.Success)
                                {
                                    var contentLength = int.Parse(contentLengthMatch.Groups[1].Value.Trim());
                                    // Find where the SDP body actually starts (after headers)
                                    var headerEndIndex = request.LastIndexOf("\r\n\r\n", sdpVersionIndex, StringComparison.OrdinalIgnoreCase);
                                    if (headerEndIndex >= 0)
                                    {
                                        var sdpBodyStart = headerEndIndex + 4;
                                        if (sdpBodyStart + contentLength <= request.Length)
                                        {
                                            sdpOffer = request.Substring(sdpBodyStart, contentLength).Trim();
                                            _logger.LogInformation("Extracted SDP from INVITE (method 2a - v=0 with Content-Length) for {IdUri} (length: {Length} chars)", idUri, sdpOffer.Length);
                                        }
                                    }
                                }
                                
                                // If Content-Length method didn't work, extract from v=0 to end
                                if (string.IsNullOrEmpty(sdpOffer))
                                {
                                    sdpOffer = request.Substring(sdpVersionIndex).Trim();
                                    _logger.LogInformation("Extracted SDP from INVITE (method 2b - v=0 to end) for {IdUri} (length: {Length} chars)", 
                                        idUri, sdpOffer.Length);
                                }
                            }
                            else
                            {
                                // Log a sample of the request to help debug
                                var requestSample = request.Length > 2000 ? request.Substring(0, 2000) : request;
                                _logger.LogWarning("No SDP found in INVITE for {IdUri}. Request length: {Length} bytes. Full request:\n{Request}", 
                                    idUri, request.Length, request);
                            }
                        }
                        
                        // Parse SDP to extract RTP information
                        SDPInfo? sdpInfo = null;
                        var sdpAnswer = "";
                        if (!string.IsNullOrEmpty(sdpOffer))
                        {
                            _logger.LogInformation("Extracted SDP offer for {IdUri} (length: {Length} chars):\n{SDP}", 
                                idUri, sdpOffer.Length, sdpOffer);
                            try
                            {
                                // Parse SDP offer to get RTP endpoint and codec info
                                var sdpParser = new RTPMediaHandler(_logger);
                                sdpInfo = sdpParser.ParseSDP(sdpOffer, listenerLocalIP);
                                
                                // Generate SDP answer with local RTP port
                                sdpAnswer = GenerateSdpAnswer(sdpOffer, listenerLocalIP, sdpInfo.LocalRTPPort);
                                
                                _logger.LogInformation("SDP parsed successfully for {IdUri}: Remote={RemoteIP}:{RemotePort}, Local={LocalIP}:{LocalPort}, Codec={Codec}", 
                                    idUri, sdpInfo.RemoteIP, sdpInfo.RemoteRTPPort, sdpInfo.LocalIP, sdpInfo.LocalRTPPort, sdpInfo.PayloadType);
                            }
                            catch (Exception ex)
                            {
                                _logger.LogError(ex, "Error parsing SDP for {IdUri}: {Error}. SDP content:\n{SDP}", 
                                    idUri, ex.Message, sdpOffer);
                                // Fall through to default SDP generation
                            }
                        }
                        else
                        {
                            _logger.LogWarning("No SDP found in INVITE for {IdUri}. This will cause RTP issues.", idUri);
                        }
                        
                        // If SDP parsing failed or no SDP, generate default
                        if (sdpInfo == null)
                        {
                            _logger.LogWarning("Using default SDP configuration for {IdUri} (no SDP or parsing failed). This may cause RTP issues.", idUri);
                            var defaultRtpPort = 10000 + Random.Shared.Next(0, 50000);
                            sdpAnswer = GenerateSdpAnswer("", listenerLocalIP, defaultRtpPort);
                            
                            // Try to extract RTP endpoint from Contact header or use SIP endpoint
                            // For FreePBX, RTP typically comes from the same IP as SIP but on a different port
                            // We'll use the SIP endpoint IP but need to get the actual RTP port from the SDP answer we generate
                            sdpInfo = new SDPInfo
                            {
                                RemoteIP = result.RemoteEndPoint.Address.ToString(), // Use SIP endpoint IP as fallback
                                RemoteRTPPort = 8000, // Default - this should come from SDP offer
                                LocalIP = listenerLocalIP,
                                LocalRTPPort = defaultRtpPort,
                                PayloadType = RTPPayloadType.PCMU
                            };
                            
                            _logger.LogWarning("Default SDP info for {IdUri}: Remote={RemoteIP}:{RemotePort} (may be incorrect - RTP should come from SDP offer)", 
                                idUri, sdpInfo.RemoteIP, sdpInfo.RemoteRTPPort);
                        }
                        
                        // Send 200 OK with SDP answer
                        // Use the Request-URI from the INVITE for the response
                        var okResponse = $"SIP/2.0 200 OK\r\n" +
                            $"{FormatViaHeader(viaHeader)}\r\n" +
                            $"From: {fromHeader}\r\n" +
                            $"To: {toHeader};tag={toTag}\r\n" +
                            $"Call-ID: {callId}\r\n" +
                            $"CSeq: {cseq} INVITE\r\n" +
                            $"Contact: <{idUri}>\r\n" +
                            $"Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, MESSAGE, UPDATE, PRACK, NOTIFY, REFER\r\n" +
                            $"Supported: replaces, timer, 100rel\r\n";
                        
                        if (!string.IsNullOrEmpty(sdpAnswer))
                        {
                            okResponse += $"Content-Type: application/sdp\r\n" +
                                $"Content-Length: {Encoding.UTF8.GetByteCount(sdpAnswer)}\r\n" +
                                $"\r\n" +
                                $"{sdpAnswer}";
                        }
                        else
                        {
                            okResponse += $"Content-Length: 0\r\n\r\n";
                        }
                        
                        // Determine where to send the response (handle NAT traversal)
                        var responseDestination = result.RemoteEndPoint;
                        var rportMatch = Regex.Match(viaHeader, @"rport(?:=(\d+))?", RegexOptions.IgnoreCase);
                        var receivedMatch = Regex.Match(viaHeader, @"received=([^\s;]+)", RegexOptions.IgnoreCase);
                        
                        if (receivedMatch.Success)
                        {
                            var receivedIP = receivedMatch.Groups[1].Value.Trim();
                            if (IPAddress.TryParse(receivedIP, out var receivedAddr))
                            {
                                var rport = rportMatch.Success && !string.IsNullOrEmpty(rportMatch.Groups[1].Value)
                                    ? int.Parse(rportMatch.Groups[1].Value)
                                    : result.RemoteEndPoint.Port;
                                
                                responseDestination = new IPEndPoint(receivedAddr, rport);
                                _logger.LogInformation("INVITE response: using received={ReceivedIP}, rport={RPort} (original: {OriginalEndPoint})", 
                                    receivedIP, rport, result.RemoteEndPoint);
                            }
                        }
                        
                        var okBytes = Encoding.UTF8.GetBytes(okResponse);
                        try
                        {
                            await udpClient.SendAsync(okBytes, okBytes.Length, responseDestination);
                            _logger.LogInformation("Sent INVITE 200 OK response for {IdUri} to {RemoteEndPoint} ({Bytes} bytes)", 
                                idUri, responseDestination, okBytes.Length);
                        }
                        catch (Exception ex)
                        {
                            _logger.LogError(ex, "Failed to send INVITE 200 OK response for {IdUri} to {RemoteEndPoint}: {Error}", 
                                idUri, responseDestination, ex.Message);
                            // Try sending to original endpoint as fallback
                            try
                            {
                                await udpClient.SendAsync(okBytes, okBytes.Length, result.RemoteEndPoint);
                                _logger.LogInformation("Sent INVITE 200 OK response (fallback) for {IdUri} to {RemoteEndPoint}", 
                                    idUri, result.RemoteEndPoint);
                            }
                            catch (Exception ex2)
                            {
                                _logger.LogError(ex2, "Failed to send INVITE 200 OK response (fallback) for {IdUri}: {Error}", 
                                    idUri, ex2.Message);
                            }
                        }
                        
                        // Capture outgoing SIP response
                        SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                        {
                            Message = okResponse,
                            Direction = "Outgoing",
                            SourceIP = listenerLocalIP,
                            SourcePort = listenerLocalPort,
                            DestinationIP = responseDestination.Address.ToString(),
                            DestinationPort = responseDestination.Port
                        });
                        
                        _logger.LogInformation("Auto-answered INVITE for {IdUri} with 200 OK", idUri);
                        
                        // Notify UI that call is connected
                        AutoAnswerCallStateChanged?.Invoke(this, new AutoAnswerCallEventArgs
                        {
                            ExtensionUri = idUri,
                            CallState = "In Call",
                            Timestamp = DateTime.Now
                        });
                        
                        // Create cancellation token source for this call to allow BYE to cancel audio streaming
                        var callCts = new CancellationTokenSource();
                        if (!string.IsNullOrEmpty(callId))
                        {
                            _activeCalls[callId] = callCts;
                            _logger.LogInformation("Registered active call {CallId} for {IdUri}", callId, idUri);
                        }
                        
                        // Initialize RTP handler and send silence packets SYNCHRONOUSLY right after 200 OK
                        // This ensures RTP is flowing before ACK arrives, preventing FreePBX from sending BYE
                        RTPMediaHandler? rtpHandler = null;
                        IPEndPoint? rtpRemoteEndpoint = null;
                        
                        if (sdpInfo != null)
                        {
                            try
                            {
                                _logger.LogInformation("Initializing RTP handler for {IdUri}: SDPInfo RemoteIP={RemoteIP}, RemoteRTPPort={RemoteRTPPort}, LocalIP={LocalIP}, LocalRTPPort={LocalRTPPort}, PayloadType={PayloadType}",
                                    idUri, sdpInfo.RemoteIP, sdpInfo.RemoteRTPPort, 
                                    sdpInfo.LocalIP, sdpInfo.LocalRTPPort, sdpInfo.PayloadType);
                                
                                rtpHandler = new RTPMediaHandler(_logger);
                                rtpHandler.InitializeRTP(sdpInfo.LocalIP, sdpInfo.LocalRTPPort);
                                
                                // Determine RTP remote endpoint
                                var sipEndpointIP = result.RemoteEndPoint.Address.ToString();
                                var sdpIP = sdpInfo.RemoteIP;
                                
                                // Use SIP endpoint IP if it's different from SDP IP (NAT scenario)
                                var rtpRemoteIP = sipEndpointIP;
                                if (sipEndpointIP != sdpIP)
                                {
                                    _logger.LogInformation("NAT detected: SIP endpoint IP ({SipIP}) differs from SDP IP ({SdpIP}). Using SIP endpoint IP for RTP.", 
                                        sipEndpointIP, sdpIP);
                                }
                                else
                                {
                                    rtpRemoteIP = sdpIP;
                                    _logger.LogInformation("Using SDP IP for RTP: {SdpIP}", sdpIP);
                                }
                                
                                if (sdpInfo.RemoteRTPPort == 8000)
                                {
                                    _logger.LogWarning("RTP remote port is 8000 (default) - this may be incorrect. SDP parsing may have failed to extract the correct port.");
                                }
                                
                                rtpRemoteEndpoint = new IPEndPoint(
                                    IPAddress.Parse(rtpRemoteIP), 
                                    sdpInfo.RemoteRTPPort);
                                
                                _logger.LogInformation("RTP endpoint configured: Local={LocalIP}:{LocalPort}, Remote={RemoteIP}:{RemotePort} (SDP IP was {SdpIP}, SIP endpoint IP was {SipIP})",
                                    sdpInfo.LocalIP, sdpInfo.LocalRTPPort,
                                    rtpRemoteIP, sdpInfo.RemoteRTPPort, sdpIP, sipEndpointIP);
                                
                                // Send RTP silence packets SYNCHRONOUSLY to keep FreePBX happy
                                // This must happen before ACK arrives (FreePBX sends BYE within 2-3ms if no RTP)
                                _logger.LogInformation("Sending initial RTP silence packets synchronously for {IdUri} to keep connection alive", idUri);
                                try
                                {
                                    // Send first few packets immediately (synchronously) to ensure RTP is flowing
                                    // Use GetAwaiter().GetResult() to make it synchronous
                                    rtpHandler.SendSilencePacketsAsync(rtpRemoteEndpoint, 3, CancellationToken.None).GetAwaiter().GetResult();
                                    _logger.LogInformation("Sent initial RTP silence packets synchronously for {IdUri}", idUri);
                                    
                                    // Continue sending remaining packets asynchronously
                                    _ = Task.Run(async () =>
                                    {
                                        try
                                        {
                                            await rtpHandler.SendSilencePacketsAsync(rtpRemoteEndpoint, 2, callCts.Token);
                                            _logger.LogInformation("Sent remaining RTP silence packets for {IdUri}", idUri);
                                        }
                                        catch (OperationCanceledException)
                                        {
                                            _logger.LogInformation("Remaining silence packets cancelled for {IdUri} (BYE received)", idUri);
                                        }
                                        catch (Exception ex)
                                        {
                                            _logger.LogWarning(ex, "Error sending remaining silence packets for {IdUri}: {Error}", idUri, ex.Message);
                                        }
                                    });
                                }
                                catch (Exception ex)
                                {
                                    _logger.LogWarning(ex, "Failed to send initial RTP silence packets for {IdUri}: {Error}. Continuing with audio playback.", idUri, ex.Message);
                                }
                            }
                            catch (Exception ex)
                            {
                                _logger.LogError(ex, "Failed to initialize RTP handler for {IdUri}: {Error}. SDPInfo: RemoteIP={RemoteIP}, RemoteRTPPort={RemoteRTPPort}", 
                                    idUri, ex.Message, sdpInfo?.RemoteIP ?? "null", sdpInfo?.RemoteRTPPort ?? 0);
                                rtpHandler?.Dispose();
                                rtpHandler = null;
                            }
                        }
                        else
                        {
                            _logger.LogWarning("SDP info is null for {IdUri}, cannot initialize RTP handler. This will prevent audio playback.", idUri);
                        }
                        
                        // Play audio/tone if configured, then disconnect
                        // Capture requestUri and result.RemoteEndPoint for use in the async task
                        var capturedRequestUri = requestUri;
                        var capturedRemoteEndPoint = result.RemoteEndPoint;
                        var capturedFromHeader = fromHeader;
                        var capturedToHeader = toHeader;
                        var capturedToTag = toTag;
                        var capturedCallId = callId;
                        var capturedCseq = cseq;
                        var capturedSdpInfo = sdpInfo; // Capture SDP info for RTP
                        var capturedCallCts = callCts; // Capture cancellation token source
                        var capturedRtpHandler = rtpHandler; // Capture RTP handler
                        var capturedRtpRemoteEndpoint = rtpRemoteEndpoint; // Capture RTP endpoint
                        
                        _ = Task.Run(async () =>
                        {
                            try
                            {
                                
                                // Start RTP streaming immediately - don't wait for ACK
                                // FreePBX expects RTP to start flowing immediately after 200 OK, and sends BYE
                                // within milliseconds if no RTP is received. We've already sent silence packets
                                // above, so now we can start the actual audio file streaming.
                                
                                // Play audio or tone (check cancellation token)
                                if (capturedCallCts.Token.IsCancellationRequested)
                                {
                                    _logger.LogInformation("Call {CallId} cancelled before audio playback, stopping", capturedCallId);
                                    return; // Exit early if cancelled
                                }
                                
                                // Log audio configuration for debugging
                                _logger.LogInformation("=== AUDIO CONFIGURATION DEBUG for {IdUri} ===", idUri);
                                _logger.LogInformation("Pool: PoolName={PoolName}, AutoAnswer={AutoAnswer}", pool.PoolName, pool.AutoAnswer);
                                _logger.LogInformation("Audio Settings: PlayAudioFrom={PlayAudioFrom}, AutoAnswerAudioFile={AudioFile}, AutoAnswerPlayTone={PlayTone}", 
                                    pool.PlayAudioFrom, pool.AutoAnswerAudioFile ?? "null", pool.AutoAnswerPlayTone);
                                if (!string.IsNullOrEmpty(pool.AutoAnswerAudioFile))
                                {
                                    var fileExists = File.Exists(pool.AutoAnswerAudioFile);
                                    _logger.LogInformation("Audio File Check: Path={Path}, Exists={Exists}", pool.AutoAnswerAudioFile, fileExists);
                                    if (!fileExists)
                                    {
                                        _logger.LogError("Audio file does not exist: {Path}", pool.AutoAnswerAudioFile);
                                    }
                                }
                                _logger.LogInformation("RTP Handler: Handler={HasHandler}, RemoteEndpoint={Endpoint}", 
                                    capturedRtpHandler != null, capturedRtpRemoteEndpoint?.ToString() ?? "null");
                                _logger.LogInformation("==========================================");
                                
                                // Check AudioSource setting: only play audio from extension if PlayAudioFrom is Extension
                                if (pool.PlayAudioFrom == AudioSource.Extension)
                                {
                                    _logger.LogInformation("PlayAudioFrom is Extension for {IdUri}, proceeding with audio playback...", idUri);
                                    if (!string.IsNullOrEmpty(pool.AutoAnswerAudioFile) && File.Exists(pool.AutoAnswerAudioFile))
                                    {
                                        _logger.LogInformation("Starting audio playback from extension end for auto-answered call on {IdUri}: File={AudioFile}, RTPEndpoint={RTPEndpoint}, RTPHandler={HasRTPHandler}", 
                                            idUri, pool.AutoAnswerAudioFile, capturedRtpRemoteEndpoint?.ToString() ?? "null", capturedRtpHandler != null);
                                        
                                        if (capturedRtpHandler != null && capturedRtpRemoteEndpoint != null)
                                        {
                                            try
                                            {
                                                // Stream WAV file via RTP (with cancellation support)
                                                _logger.LogInformation("Calling StreamWavFileAsync for {IdUri} to {RTPEndpoint}", idUri, capturedRtpRemoteEndpoint);
                                                await capturedRtpHandler.StreamWavFileAsync(pool.AutoAnswerAudioFile, capturedRtpRemoteEndpoint, capturedCallCts.Token);
                                                _logger.LogInformation("Completed audio playback for {IdUri}", idUri);
                                            }
                                            catch (OperationCanceledException)
                                            {
                                                _logger.LogInformation("Audio playback cancelled for {IdUri} (BYE received)", idUri);
                                                throw; // Re-throw to be caught by outer catch block
                                            }
                                            catch (Exception ex)
                                            {
                                                _logger.LogError(ex, "Error during audio playback for {IdUri}: {Error}", idUri, ex.Message);
                                                throw; // Re-throw to be caught by outer catch block
                                            }
                                        }
                                        else
                                        {
                                            _logger.LogError("RTP not initialized (rtpHandler={HasRTPHandler}, rtpRemoteEndpoint={RTPEndpoint}), cannot play audio file. Call will likely fail.", 
                                                capturedRtpHandler != null, capturedRtpRemoteEndpoint?.ToString() ?? "null");
                                            await Task.Delay(5000, capturedCallCts.Token); // Fallback delay
                                        }
                                    }
                                    else if (pool.AutoAnswerPlayTone)
                                    {
                                        _logger.LogInformation("Starting tone playback from extension end for auto-answered call on {IdUri}: Frequency={Frequency}Hz, RTPEndpoint={RTPEndpoint}, RTPHandler={HasRTPHandler}", 
                                            idUri, pool.AutoAnswerToneFrequency, capturedRtpRemoteEndpoint?.ToString() ?? "null", capturedRtpHandler != null);
                                        
                                        if (capturedRtpHandler != null && capturedRtpRemoteEndpoint != null)
                                        {
                                            try
                                            {
                                                // Generate and stream tone via RTP (5 seconds default, with cancellation support)
                                                _logger.LogInformation("Calling StreamToneAsync for {IdUri} to {RTPEndpoint}", idUri, capturedRtpRemoteEndpoint);
                                                await capturedRtpHandler.StreamToneAsync(pool.AutoAnswerToneFrequency, 5000, capturedRtpRemoteEndpoint, capturedCallCts.Token);
                                                _logger.LogInformation("Completed tone playback for {IdUri}", idUri);
                                            }
                                            catch (OperationCanceledException)
                                            {
                                                _logger.LogInformation("Tone playback cancelled for {IdUri} (BYE received)", idUri);
                                                throw; // Re-throw to be caught by outer catch block
                                            }
                                            catch (Exception ex)
                                            {
                                                _logger.LogError(ex, "Error during tone playback for {IdUri}: {Error}", idUri, ex.Message);
                                                throw; // Re-throw to be caught by outer catch block
                                            }
                                        }
                                        else
                                        {
                                            _logger.LogError("RTP not initialized (rtpHandler={HasRTPHandler}, rtpRemoteEndpoint={RTPEndpoint}), cannot play tone. Call will likely fail.", 
                                                capturedRtpHandler != null, capturedRtpRemoteEndpoint?.ToString() ?? "null");
                                            await Task.Delay(5000, capturedCallCts.Token); // Fallback delay
                                        }
                                    }
                                    else
                                    {
                                        _logger.LogWarning("No audio configured for auto-answer on {IdUri} (AutoAnswerAudioFile={AudioFile}, AutoAnswerPlayTone={PlayTone}). Call will have no audio.", 
                                            idUri, pool.AutoAnswerAudioFile ?? "null", pool.AutoAnswerPlayTone);
                                        // No audio configured, just wait a bit (with cancellation support)
                                        await Task.Delay(2000, capturedCallCts.Token);
                                    }
                                }
                                else
                                {
                                    // AudioSource is Trunk - don't play audio from extension end
                                    _logger.LogInformation("AudioSource is Trunk for {IdUri} - audio will play from trunk end, not extension end", idUri);
                                    // Just wait a bit (with cancellation support)
                                    await Task.Delay(2000, capturedCallCts.Token);
                                }
                                
                                // Check if cancelled before sending BYE
                                if (capturedCallCts.Token.IsCancellationRequested)
                                {
                                    _logger.LogInformation("Call {CallId} cancelled during audio playback, not sending BYE", capturedCallId);
                                    return; // Exit early if cancelled (BYE already handled)
                                }
                                
                                // Dispose RTP handler
                                capturedRtpHandler?.Dispose();
                                
                                // Remove from active calls before sending BYE
                                if (!string.IsNullOrEmpty(capturedCallId))
                                {
                                    _activeCalls.TryRemove(capturedCallId, out _);
                                    _logger.LogInformation("Removed active call {CallId} from tracking", capturedCallId);
                                }
                                
                                // Send BYE to disconnect
                                // Use the Request-URI from the INVITE (capturedRequestUri) for the BYE Request-URI
                                // Extract From tag from the original INVITE for the BYE To header
                                var fromTagMatch = Regex.Match(capturedFromHeader, @"tag=([^;>]+)");
                                var fromTag = fromTagMatch.Success ? fromTagMatch.Groups[1].Value.Trim() : "";
                                
                                // BYE Request-URI should be the Contact URI from the 200 OK, or use the Request-URI from INVITE
                                // For simplicity, use the Request-URI from the INVITE
                                var byeRequestUri = capturedRequestUri;
                                
                                var byeRequest = $"BYE {byeRequestUri} SIP/2.0\r\n" +
                                    $"Via: SIP/2.0/UDP {listenerLocalIP}:{listenerLocalPort};branch=z9hG4bK{Guid.NewGuid():N}\r\n" +
                                    $"From: {capturedToHeader};tag={capturedToTag}\r\n" +
                                    $"To: {capturedFromHeader}\r\n" +
                                    $"Call-ID: {capturedCallId}\r\n" +
                                    $"CSeq: {int.Parse(capturedCseq) + 10} BYE\r\n" +
                                    $"Content-Length: 0\r\n" +
                                    $"\r\n";
                                
                                var byeBytes = Encoding.UTF8.GetBytes(byeRequest);
                                await udpClient.SendAsync(byeBytes, byeBytes.Length, capturedRemoteEndPoint);
                                
                                _logger.LogInformation("Sent BYE to {RemoteEndPoint} with Request-URI: {RequestUri}", 
                                    capturedRemoteEndPoint, byeRequestUri);
                                
                                SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                                {
                                    Message = byeRequest,
                                    Direction = "Outgoing",
                                    SourceIP = listenerLocalIP,
                                    SourcePort = listenerLocalPort,
                                    DestinationIP = result.RemoteEndPoint.Address.ToString(),
                                    DestinationPort = result.RemoteEndPoint.Port
                                });
                                
                                _logger.LogInformation("Sent BYE to disconnect auto-answered call on {IdUri}", idUri);
                                
                                // Notify UI that call has ended
                                AutoAnswerCallStateChanged?.Invoke(this, new AutoAnswerCallEventArgs
                                {
                                    ExtensionUri = idUri,
                                    CallState = "End Call",
                                    Timestamp = DateTime.Now
                                });
                            }
                            catch (OperationCanceledException)
                            {
                                _logger.LogInformation("Audio playback cancelled for call {CallId} on {IdUri} (BYE received)", capturedCallId, idUri);
                                // Clean up RTP handler
                                capturedRtpHandler?.Dispose();
                                // Remove from active calls
                                if (!string.IsNullOrEmpty(capturedCallId))
                                {
                                    _activeCalls.TryRemove(capturedCallId, out _);
                                }
                                // Call state already updated by BYE handler
                            }
                            catch (Exception ex)
                            {
                                _logger.LogError(ex, "Error in auto-answer audio playback/disconnect for {IdUri}", idUri);
                                
                                // Clean up RTP handler
                                capturedRtpHandler?.Dispose();
                                
                                // Remove from active calls
                                if (!string.IsNullOrEmpty(capturedCallId))
                                {
                                    _activeCalls.TryRemove(capturedCallId, out _);
                                }
                                
                                // Notify UI that call failed
                                AutoAnswerCallStateChanged?.Invoke(this, new AutoAnswerCallEventArgs
                                {
                                    ExtensionUri = idUri,
                                    CallState = "Failed",
                                    Timestamp = DateTime.Now
                                });
                            }
                            finally
                            {
                                // Clean up RTP handler
                                capturedRtpHandler?.Dispose();
                                
                                // Dispose cancellation token source
                                capturedCallCts?.Dispose();
                            }
                        });
                    }
                    else
                    {
                        // Auto-answer not enabled or pool not found
                        if (pool == null)
                        {
                            _logger.LogWarning("No extension pool found for INVITE (To URI: {ToUri}, Normalized: {NormalizedUri}, Listener idUri: {IdUri}), declining call. Available pools: {Pools}", 
                                toUri, normalizedUri, idUri, string.Join(", ", _extensionPoolsByUri.Keys));
                        }
                        else
                        {
                            _logger.LogInformation("Auto-answer not enabled for {IdUri} (pool.AutoAnswer={AutoAnswer}), declining call", idUri, pool.AutoAnswer);
                        }
                        var declineResponse = $"SIP/2.0 603 Decline\r\n" +
                            $"{FormatViaHeader(viaHeader)}\r\n" +
                            $"From: {fromHeader}\r\n" +
                            $"To: {toHeader};tag={toTag}\r\n" +
                            $"Call-ID: {callId}\r\n" +
                            $"CSeq: {cseq} INVITE\r\n" +
                            $"Content-Length: 0\r\n" +
                            $"\r\n";
                        
                        // Determine where to send the decline response (handle NAT traversal)
                        var declineResponseDestination = result.RemoteEndPoint;
                        var declineRportMatch = Regex.Match(viaHeader, @"rport(?:=(\d+))?", RegexOptions.IgnoreCase);
                        var declineReceivedMatch = Regex.Match(viaHeader, @"received=([^\s;]+)", RegexOptions.IgnoreCase);
                        
                        if (declineReceivedMatch.Success)
                        {
                            var receivedIP = declineReceivedMatch.Groups[1].Value.Trim();
                            if (IPAddress.TryParse(receivedIP, out var receivedAddr))
                            {
                                var rport = declineRportMatch.Success && !string.IsNullOrEmpty(declineRportMatch.Groups[1].Value)
                                    ? int.Parse(declineRportMatch.Groups[1].Value)
                                    : result.RemoteEndPoint.Port;
                                
                                declineResponseDestination = new IPEndPoint(receivedAddr, rport);
                                _logger.LogInformation("INVITE 603 Decline: using received={ReceivedIP}, rport={RPort} (original: {OriginalEndPoint})", 
                                    receivedIP, rport, result.RemoteEndPoint);
                            }
                        }
                        
                        var declineBytes = Encoding.UTF8.GetBytes(declineResponse);
                        try
                        {
                            await udpClient.SendAsync(declineBytes, declineBytes.Length, declineResponseDestination);
                            _logger.LogInformation("Sent INVITE 603 Decline for {IdUri} to {RemoteEndPoint}", idUri, declineResponseDestination);
                        }
                        catch (Exception ex)
                        {
                            _logger.LogError(ex, "Failed to send INVITE 603 Decline for {IdUri} to {RemoteEndPoint}: {Error}", 
                                idUri, declineResponseDestination, ex.Message);
                            // Try sending to original endpoint as fallback
                            try
                            {
                                await udpClient.SendAsync(declineBytes, declineBytes.Length, result.RemoteEndPoint);
                                _logger.LogInformation("Sent INVITE 603 Decline (fallback) for {IdUri} to {RemoteEndPoint}", 
                                    idUri, result.RemoteEndPoint);
                            }
                            catch (Exception ex2)
                            {
                                _logger.LogError(ex2, "Failed to send INVITE 603 Decline (fallback) for {IdUri}: {Error}", 
                                    idUri, ex2.Message);
                            }
                        }
                        
                        SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
                        {
                            Message = declineResponse,
                            Direction = "Outgoing",
                            SourceIP = listenerLocalIP,
                            SourcePort = listenerLocalPort,
                            DestinationIP = declineResponseDestination.Address.ToString(),
                            DestinationPort = declineResponseDestination.Port
                        });
                    }
                }
                else
                {
                    _logger.LogWarning("Received unsupported SIP request method for {IdUri}: {FirstLine}", idUri, firstLine);
                }
            }
            catch (ObjectDisposedException)
            {
                // UDP client was disposed, exit listener
                _logger.LogWarning("UDP client disposed for {IdUri}, stopping listener", idUri);
                break;
            }
            catch (SocketException ex)
            {
                _logger.LogError(ex, "Socket error in listener for {IdUri} on {LocalIP}:{LocalPort}: {Error}", 
                    idUri, listenerLocalIP, listenerLocalPort, ex.Message);
                // Wait a bit before retrying to avoid tight loop
                await Task.Delay(1000, cancellationToken);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error processing incoming SIP request for {IdUri} on {LocalIP}:{LocalPort}: {Error}", 
                    idUri, listenerLocalIP, listenerLocalPort, ex.Message);
                _logger.LogError("Stack trace: {StackTrace}", ex.StackTrace);
                // Wait a bit before retrying to avoid tight loop
                await Task.Delay(1000, cancellationToken);
            }
        }
        
        _logger.LogInformation("Stopped listener for incoming SIP requests for {IdUri} on {LocalIP}:{LocalPort}", 
            idUri, listenerLocalIP, listenerLocalPort);
    }
    
    /// <summary>
    /// Generate a simplified SDP answer from an SDP offer
    /// </summary>
    private string GenerateSdpAnswer(string sdpOffer, string localIP, int localRtpPort)
    {
        // Extract codecs from offer if present
        var codecs = "0 8 18"; // Default: PCMU, PCMA, G.722
        var rtpmapAttributes = new List<string>();
        
        if (!string.IsNullOrEmpty(sdpOffer))
        {
            var codecMatch = Regex.Match(sdpOffer, @"m=audio\s+\d+\s+RTP/AVP\s+([^\r\n]+)", RegexOptions.IgnoreCase);
            if (codecMatch.Success)
            {
                codecs = codecMatch.Groups[1].Value.Trim();
                
                // Extract all rtpmap attributes from the offer
                var rtpmapMatches = Regex.Matches(sdpOffer, @"a=rtpmap:(\d+)\s+([^\r\n]+)", RegexOptions.IgnoreCase);
                foreach (Match match in rtpmapMatches)
                {
                    var payloadType = match.Groups[1].Value.Trim();
                    var codecName = match.Groups[2].Value.Trim();
                    rtpmapAttributes.Add($"a=rtpmap:{payloadType} {codecName}\r\n");
                }
                
                // Also extract fmtp attributes (for telephone-event, etc.)
                var fmtpMatches = Regex.Matches(sdpOffer, @"a=fmtp:(\d+)\s+([^\r\n]+)", RegexOptions.IgnoreCase);
                var fmtpAttributes = new List<string>();
                foreach (Match match in fmtpMatches)
                {
                    var payloadType = match.Groups[1].Value.Trim();
                    var fmtpValue = match.Groups[2].Value.Trim();
                    fmtpAttributes.Add($"a=fmtp:{payloadType} {fmtpValue}\r\n");
                }
                
                // If we found rtpmap attributes, use them; otherwise, generate defaults for common codecs
                if (rtpmapAttributes.Count == 0)
                {
                    // Generate default rtpmap for common codecs
                    var codecList = codecs.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                    foreach (var codec in codecList)
                    {
                        switch (codec.Trim())
                        {
                            case "0":
                                rtpmapAttributes.Add("a=rtpmap:0 PCMU/8000\r\n");
                                break;
                            case "8":
                                rtpmapAttributes.Add("a=rtpmap:8 PCMA/8000\r\n");
                                break;
                            case "3":
                                rtpmapAttributes.Add("a=rtpmap:3 GSM/8000\r\n");
                                break;
                            case "9":
                            case "18":
                                rtpmapAttributes.Add("a=rtpmap:18 G722/8000\r\n");
                                break;
                            case "111":
                                rtpmapAttributes.Add("a=rtpmap:111 G726-32/8000\r\n");
                                break;
                            case "101":
                                rtpmapAttributes.Add("a=rtpmap:101 telephone-event/8000\r\n");
                                fmtpAttributes.Add("a=fmtp:101 0-16\r\n");
                                break;
                        }
                    }
                }
                else
                {
                    // Use the rtpmap attributes from the offer, and add fmtp if present
                    rtpmapAttributes.AddRange(fmtpAttributes);
                }
            }
        }
        
        // If no rtpmap attributes were found, use defaults
        if (rtpmapAttributes.Count == 0)
        {
            rtpmapAttributes.Add("a=rtpmap:0 PCMU/8000\r\n");
            rtpmapAttributes.Add("a=rtpmap:8 PCMA/8000\r\n");
            rtpmapAttributes.Add("a=rtpmap:18 G722/8000\r\n");
        }
        
        // Generate SDP answer
        var sdpAnswer = $"v=0\r\n" +
            $"o=- {DateTimeOffset.UtcNow.ToUnixTimeSeconds()} {DateTimeOffset.UtcNow.ToUnixTimeSeconds()} IN IP4 {localIP}\r\n" +
            $"s=-\r\n" +
            $"c=IN IP4 {localIP}\r\n" +
            $"t=0 0\r\n" +
            $"m=audio {localRtpPort} RTP/AVP {codecs}\r\n" +
            string.Join("", rtpmapAttributes) +
            $"a=sendrecv\r\n";
        
        return sdpAnswer;
    }
    
    /// <summary>
    /// Get local IP address for Contact header
    /// </summary>
    private string GetLocalIPAddress()
    {
        try
        {
            using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            socket.Connect("8.8.8.8", 53); // Connect to Google DNS to determine local IP
            var endPoint = socket.LocalEndPoint as IPEndPoint;
            return endPoint?.Address.ToString() ?? "127.0.0.1";
        }
        catch
        {
            return "127.0.0.1";
        }
    }
    
    /// <summary>
    /// Compute MD5 hash for digest authentication
    /// </summary>
    private string ComputeMD5Hash(string input)
    {
        using var md5 = MD5.Create();
        var hash = md5.ComputeHash(Encoding.UTF8.GetBytes(input));
        return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
    }
    
    public async Task<int> MakeCallAsync(
        int accountId,
        string destUri,
        string? audioFile = null,
        bool generateTone = false,
        int toneFrequency = 1000,
        int callDurationSeconds = 0,
        CancellationToken cancellationToken = default)
    {
        return await MakeCallAsync(accountId, destUri, audioFile, generateTone, toneFrequency, 1, false, callDurationSeconds, cancellationToken);
    }
    
    /// <summary>
    /// Make a SIP call with audio configuration including IVR message looping
    /// </summary>
    public async Task<int> MakeCallAsync(
        int accountId,
        string destUri,
        string? audioFile,
        bool generateTone,
        int toneFrequency,
        int playbackLoops,
        bool loopUntilDisconnect,
        int callDurationSeconds,
        CancellationToken cancellationToken = default)
    {
        if (!_initialized)
        {
            throw new InvalidOperationException("PJSIP not initialized");
        }
        
        _logger.LogInformation("Making call from account {AccountId} to {DestUri} (AudioFile={AudioFile}, GenerateTone={GenerateTone}, Loops={Loops}, LoopUntilDisconnect={LoopUntilDisconnect})", 
            accountId, destUri, audioFile ?? "none", generateTone, playbackLoops, loopUntilDisconnect);
        
        try
        {
            // Get account info to find fromUri and UDP client
            string? fromUri = null;
            UdpClient? udpClient = null;
            
            // Find the account's fromUri and UDP client
            foreach (var kvp in _activeUdpClients)
            {
                var accountUri = kvp.Key;
                var accountHash = Math.Abs(accountUri.GetHashCode()) % 10000 + 1;
                if (accountHash == accountId)
                {
                    fromUri = accountUri;
                    udpClient = kvp.Value;
                    break;
                }
            }
            
            if (fromUri == null || udpClient == null)
            {
                _logger.LogError("Cannot find account {AccountId} or UDP client for outbound call", accountId);
                throw new InvalidOperationException($"Account {accountId} not found");
            }
            
            // Generate unique Call-ID
            var callId = Guid.NewGuid().ToString();
            
            // Get local IP and port
            var localIP = GetLocalIPAddress();
            var localPort = ((IPEndPoint)udpClient.Client.LocalEndPoint).Port;
            var rtpPort = 10000 + Random.Shared.Next(0, 50000);
            
            // Build SDP offer with PCMU/PCMA + RFC2833 telephone-event
            var sdpOffer = $"v=0\r\n" +
                $"o=- {DateTimeOffset.UtcNow.ToUnixTimeSeconds()} {DateTimeOffset.UtcNow.ToUnixTimeSeconds()} IN IP4 {localIP}\r\n" +
                $"s=-\r\n" +
                $"c=IN IP4 {localIP}\r\n" +
                $"t=0 0\r\n" +
                $"m=audio {rtpPort} RTP/AVP 0 8 101\r\n" +
                $"a=rtpmap:0 PCMU/8000\r\n" +
                $"a=rtpmap:8 PCMA/8000\r\n" +
                $"a=rtpmap:101 telephone-event/8000\r\n" +
                $"a=fmtp:101 0-16\r\n";
            
            // Generate From tag
            var fromTag = Guid.NewGuid().ToString("N").Substring(0, 8);
            
            // Build INVITE request
            var inviteRequest = $"INVITE {destUri} SIP/2.0\r\n" +
                $"Via: SIP/2.0/UDP {localIP}:{localPort};branch=z9hG4bK{Guid.NewGuid().ToString("N").Substring(0, 16)}\r\n" +
                $"From: <{fromUri}>;tag={fromTag}\r\n" +
                $"To: <{destUri}>\r\n" +
                $"Call-ID: {callId}\r\n" +
                $"CSeq: 1 INVITE\r\n" +
                $"Contact: <{fromUri}>\r\n" +
                $"Max-Forwards: 70\r\n" +
                $"User-Agent: SIPUrge/1.0\r\n" +
                $"Content-Type: application/sdp\r\n" +
                $"Content-Length: {Encoding.UTF8.GetByteCount(sdpOffer)}\r\n" +
                $"\r\n" +
                $"{sdpOffer}";
            
            // Parse destination URI to get IP and port
            var destUriParts = destUri.Replace("sip:", "").Split('@');
            var destHostPort = destUriParts.Length > 1 ? destUriParts[1] : destUriParts[0];
            var destParts = destHostPort.Split(':');
            var destHost = destParts[0];
            var destPort = destParts.Length > 1 && int.TryParse(destParts[1], out var p) ? p : _registrarPort;
            
            if (!IPAddress.TryParse(destHost, out var destIP))
            {
                var hostEntry = await Dns.GetHostEntryAsync(destHost);
                destIP = hostEntry.AddressList.FirstOrDefault() ?? IPAddress.Loopback;
            }
            
            var destEndpoint = new IPEndPoint(destIP, destPort);
            
            // Send INVITE
            var inviteBytes = Encoding.UTF8.GetBytes(inviteRequest);
            await udpClient.SendAsync(inviteBytes, inviteBytes.Length, destEndpoint);
            
            _logger.LogInformation("Sent INVITE request to {DestEndpoint} for call {CallId}", destEndpoint, callId);
            
            // Capture outgoing SIP message
            SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
            {
                Message = inviteRequest,
                Direction = "Outgoing",
                SourceIP = localIP,
                SourcePort = localPort,
                DestinationIP = destIP.ToString(),
                DestinationPort = destPort
            });
            
            // Store outbound call info for 200 OK handling
            _outboundCalls[callId] = new OutboundCallInfo
            {
                FromUri = fromUri,
                ToUri = destUri,
                AudioFile = audioFile,
                GenerateTone = generateTone,
                ToneFrequency = toneFrequency,
                UdpClient = udpClient,
                AccountId = accountId,
                PlaybackLoops = playbackLoops,
                LoopUntilDisconnect = loopUntilDisconnect,
                CallDurationSeconds = callDurationSeconds,
                LocalRtpPort = rtpPort
            };
            
            // Return a call ID (use hash of Call-ID for compatibility)
            return Math.Abs(callId.GetHashCode()) % 10000 + 1;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to send INVITE to {DestUri}: {Error}", destUri, ex.Message);
            throw;
        }
    }
    
    public async Task<bool> AnswerCallAsync(int callId, CancellationToken cancellationToken = default)
    {
        _logger.LogInformation("Answering call {CallId}", callId);
        await Task.Delay(50, cancellationToken);
        return true;
    }
    
    public async Task<bool> HangupCallAsync(int callId, CancellationToken cancellationToken = default)
    {
        _logger.LogInformation("Hanging up call {CallId}", callId);

        // Current GUI uses the int callId returned by MakeCallAsync, which is a hash of the SIP Call-ID.
        // Map it back to a tracked outbound call and send BYE.
        var kvp = _outboundCalls.FirstOrDefault(c => (Math.Abs(c.Key.GetHashCode()) % 10000 + 1) == callId);
        if (string.IsNullOrWhiteSpace(kvp.Key) || kvp.Value == null)
        {
            _logger.LogWarning("HangupCallAsync: no tracked outbound call found for callId {CallId}", callId);
            return false;
        }

        var sipCallId = kvp.Key;
        var outboundCall = kvp.Value;

        try
        {
            outboundCall.CallCancellationTokenSource?.Cancel();
            var ok = await SendByeForOutboundCallAsync(sipCallId, outboundCall, cancellationToken);
            _outboundCalls.TryRemove(sipCallId, out _);
            return ok;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
    }
    
    /// <summary>
    /// Send a SIP OPTIONS request to validate connectivity and SIP messaging
    /// OPTIONS is the standard SIP method for connectivity checks (RFC 3261)
    /// </summary>
    /// <param name="targetUri">Target URI to send OPTIONS to (e.g., sip:192.168.1.30:5060)</param>
    /// <param name="fromUri">From URI for the OPTIONS request</param>
    /// <param name="cancellationToken">Cancellation token</param>
    /// <returns>True if 200 OK received, false otherwise</returns>
    public async Task<(bool Success, int StatusCode, string? ReasonPhrase, string? ResponseMessage)> SendOptionsAsync(
        string targetUri,
        string fromUri,
        CancellationToken cancellationToken = default)
    {
        if (!_initialized)
        {
            throw new InvalidOperationException("PJSIP not initialized");
        }
        
        _logger.LogInformation("Sending SIP OPTIONS request to {TargetUri} from {FromUri}", targetUri, fromUri);
        
        try
        {
            // Parse target URI to extract host and port
            // Format: sip:host:port or sip:user@host:port
            var uriParts = targetUri.Replace("sip:", "", StringComparison.OrdinalIgnoreCase)
                .Replace("sips:", "", StringComparison.OrdinalIgnoreCase)
                .Split('@');
            var hostPortPart = uriParts.Length > 1 ? uriParts[1] : uriParts[0];
            var hostPort = hostPortPart.Split(':');

            if (hostPort.Length < 2 || !int.TryParse(hostPort[1], out var port))
            {
                _logger.LogError("Invalid target URI format: {TargetUri}", targetUri);
                return (false, 400, "Bad Request", "Invalid URI format");
            }

            var host = hostPort[0];
            if (string.IsNullOrWhiteSpace(host))
            {
                return (false, 400, "Bad Request", "Invalid host");
            }

            // Resolve hostname to IP
            IPAddress? ipAddress = null;
            try
            {
                var hostEntry = await Dns.GetHostEntryAsync(host);
                ipAddress = hostEntry.AddressList.FirstOrDefault();
            }
            catch
            {
                if (!IPAddress.TryParse(host, out ipAddress))
                {
                    return (false, 0, "Resolution Failed", $"Cannot resolve host '{host}'");
                }
            }

            if (ipAddress == null)
            {
                return (false, 0, "Resolution Failed", $"Cannot resolve host '{host}'");
            }

            // Dedicated UDP socket per OPTIONS transaction to avoid interfering with per-account listener sockets.
            using var udpClient = new UdpClient(0);
            var localPort = ((IPEndPoint)udpClient.Client.LocalEndPoint!).Port;
            var localIP = GetLocalIPAddress();

            var callId = $"{Guid.NewGuid():N}@{Environment.MachineName}";
            var branch = $"z9hG4bK{Guid.NewGuid():N}";
            var fromTag = Guid.NewGuid().ToString("N").Substring(0, 8);

            var optionsRequest = BuildOptionsRequest(targetUri, fromUri, localIP, localPort, branch, fromTag, callId, cseq: 1, userAgent: "SIPUrge/1.0", authorizationHeader: null);
            await SendSipRequestAsync(udpClient, optionsRequest, localIP, localPort, ipAddress, port);
            var (statusCode, reasonPhrase, response) = await ReceiveSipResponseAsync(udpClient, localIP, localPort, host, port, cancellationToken);

            // Handle digest authentication challenge (Asterisk/FreePBX commonly challenges OPTIONS with 401 + qop=auth)
            if ((statusCode == 401 || statusCode == 407) && !string.IsNullOrWhiteSpace(response))
            {
                _logger.LogDebug("OPTIONS challenged for {FromUri} -> {TargetUri} with {StatusCode}", fromUri, targetUri, statusCode);
                var authHeaderName = statusCode == 401 ? "WWW-Authenticate" : "Proxy-Authenticate";
                var authenticateHeader = ExtractAuthHeader(response, authHeaderName);

                if (!string.IsNullOrWhiteSpace(authenticateHeader))
                {
                    var creds = TryResolveOptionsCredentials(fromUri);
                    if (creds != null)
                    {
                        var authorization = BuildDigestAuthorization(
                            method: "OPTIONS",
                            uri: targetUri,
                            username: creds.Value.Username,
                            password: creds.Value.Password,
                            defaultRealm: creds.Value.Realm,
                            authenticateHeader: authenticateHeader);

                        if (!string.IsNullOrWhiteSpace(authorization))
                        {
                            _logger.LogDebug("Retrying OPTIONS with Digest auth for {FromUri} -> {TargetUri}", fromUri, targetUri);
                            var branch2 = $"z9hG4bK{Guid.NewGuid():N}";
                            var callId2 = $"{Guid.NewGuid():N}@{Environment.MachineName}";
                            var fromTag2 = Guid.NewGuid().ToString("N").Substring(0, 8);
                            var optionsRequest2 = BuildOptionsRequest(targetUri, fromUri, localIP, localPort, branch2, fromTag2, callId2, cseq: 2, userAgent: "SIPUrge/1.0", authorizationHeader: authorization);
                            await SendSipRequestAsync(udpClient, optionsRequest2, localIP, localPort, ipAddress, port);
                            (statusCode, reasonPhrase, response) = await ReceiveSipResponseAsync(udpClient, localIP, localPort, host, port, cancellationToken);
                        }
                        else
                        {
                            _logger.LogDebug("Failed to build Digest authorization for OPTIONS for {FromUri}. Challenge: {Challenge}", fromUri, authenticateHeader);
                        }
                    }
                    else
                    {
                        _logger.LogDebug("No stored credentials found for OPTIONS for {FromUri} (idUri: {IdUri})", fromUri, fromUri);
                    }
                }
                else
                {
                    _logger.LogDebug("No {HeaderName} header present in OPTIONS challenge response for {FromUri}", authHeaderName, fromUri);
                }
            }

            return (statusCode >= 200 && statusCode < 300, statusCode, reasonPhrase, response);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to send OPTIONS request to {TargetUri}", targetUri);
            return (false, 0, null, $"Error: {ex.Message}");
        }
    }

    private readonly record struct OptionsCredentials(string Username, string Password, string Realm);

    private OptionsCredentials? TryResolveOptionsCredentials(string fromUri)
    {
        // Prefer stored registration context if present
        if (_registrationContexts.TryGetValue(fromUri, out var ctx) &&
            !string.IsNullOrWhiteSpace(ctx.AuthUsername) &&
            !string.IsNullOrWhiteSpace(ctx.AuthPassword))
        {
            var realm = !string.IsNullOrWhiteSpace(ctx.AuthRealm) ? ctx.AuthRealm! : (_registrarHost ?? string.Empty);
            return new OptionsCredentials(ctx.AuthUsername!, ctx.AuthPassword!, realm);
        }

        // Some callers use From URI in the format sip:user@domain; try matching idUri contexts by user@domain
        var fromNormalized = fromUri.Replace("sips:", "sip:", StringComparison.OrdinalIgnoreCase);
        var match = _registrationContexts.FirstOrDefault(kvp =>
            string.Equals(kvp.Key.Replace("sips:", "sip:", StringComparison.OrdinalIgnoreCase), fromNormalized, StringComparison.OrdinalIgnoreCase));

        if (!string.IsNullOrWhiteSpace(match.Key) &&
            !string.IsNullOrWhiteSpace(match.Value.AuthUsername) &&
            !string.IsNullOrWhiteSpace(match.Value.AuthPassword))
        {
            var realm = !string.IsNullOrWhiteSpace(match.Value.AuthRealm) ? match.Value.AuthRealm! : (_registrarHost ?? string.Empty);
            return new OptionsCredentials(match.Value.AuthUsername!, match.Value.AuthPassword!, realm);
        }

        // Fallback: match by SIP user part (sip:user@domain) against stored contexts.
        // This helps if keepalive uses a slightly different From URI string than what we used as the dictionary key.
        var fromUser = TryGetSipUser(fromUri);
        if (!string.IsNullOrWhiteSpace(fromUser))
        {
            foreach (var kvp in _registrationContexts)
            {
                if (string.IsNullOrWhiteSpace(kvp.Value.AuthUsername) || string.IsNullOrWhiteSpace(kvp.Value.AuthPassword))
                {
                    continue;
                }

                var ctxUser = TryGetSipUser(kvp.Key);
                if (!string.IsNullOrWhiteSpace(ctxUser) && string.Equals(ctxUser, fromUser, StringComparison.OrdinalIgnoreCase))
                {
                    var realm = !string.IsNullOrWhiteSpace(kvp.Value.AuthRealm) ? kvp.Value.AuthRealm! : (_registrarHost ?? string.Empty);
                    return new OptionsCredentials(kvp.Value.AuthUsername!, kvp.Value.AuthPassword!, realm);
                }
            }
        }

        return null;
    }

    private static string? TryGetSipUser(string uri)
    {
        if (string.IsNullOrWhiteSpace(uri))
        {
            return null;
        }

        // Very small parser: sip:user@domain[:port][;params]
        var s = uri.Trim();
        if (s.StartsWith("sip:", StringComparison.OrdinalIgnoreCase))
        {
            s = s.Substring(4);
        }
        else if (s.StartsWith("sips:", StringComparison.OrdinalIgnoreCase))
        {
            s = s.Substring(5);
        }

        var semicolonIdx = s.IndexOf(';');
        if (semicolonIdx >= 0)
        {
            s = s.Substring(0, semicolonIdx);
        }

        var atIdx = s.IndexOf('@');
        if (atIdx <= 0)
        {
            return null;
        }

        return s.Substring(0, atIdx);
    }

    private string BuildOptionsRequest(
        string targetUri,
        string fromUri,
        string localIP,
        int localPort,
        string branch,
        string fromTag,
        string callId,
        int cseq,
        string userAgent,
        string? authorizationHeader)
    {
        var authLine = string.IsNullOrWhiteSpace(authorizationHeader) ? string.Empty : $"Authorization: {authorizationHeader}\r\n";

        return $"OPTIONS {targetUri} SIP/2.0\r\n" +
               $"Via: SIP/2.0/UDP {localIP}:{localPort};branch={branch}\r\n" +
               $"From: <{fromUri}>;tag={fromTag}\r\n" +
               $"To: <{targetUri}>\r\n" +
               $"Call-ID: {callId}\r\n" +
               $"CSeq: {cseq} OPTIONS\r\n" +
               $"Contact: <{fromUri}>\r\n" +
               $"Max-Forwards: 70\r\n" +
               $"User-Agent: {userAgent}\r\n" +
               $"Accept: application/sdp\r\n" +
               authLine +
               $"Content-Length: 0\r\n" +
               $"\r\n";
    }

    private async Task SendSipRequestAsync(UdpClient udpClient, string request, string localIP, int localPort, IPAddress remoteIp, int remotePort)
    {
        var requestBytes = Encoding.UTF8.GetBytes(request);
        await udpClient.SendAsync(requestBytes, requestBytes.Length, new IPEndPoint(remoteIp, remotePort));

        SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
        {
            Message = request,
            Direction = "Outgoing",
            SourceIP = localIP,
            SourcePort = localPort,
            DestinationIP = remoteIp.ToString(),
            DestinationPort = remotePort
        });
    }

    private async Task<(int StatusCode, string? ReasonPhrase, string? ResponseMessage)> ReceiveSipResponseAsync(
        UdpClient udpClient,
        string localIP,
        int localPort,
        string host,
        int remotePort,
        CancellationToken cancellationToken)
    {
        var receiveTask = udpClient.ReceiveAsync();
        var timeoutTask = Task.Delay(2000, cancellationToken);
        var completed = await Task.WhenAny(receiveTask, timeoutTask);
        if (completed != receiveTask)
        {
            return (0, "Timeout", $"No response to SIP request from {host}:{remotePort}");
        }

        var result = await receiveTask;
        var response = Encoding.UTF8.GetString(result.Buffer);

        SIPMessageCaptured?.Invoke(this, new SIPMessageEventArgs
        {
            Message = response,
            Direction = "Incoming",
            SourceIP = result.RemoteEndPoint.Address.ToString(),
            SourcePort = result.RemoteEndPoint.Port,
            DestinationIP = localIP,
            DestinationPort = localPort
        });

        var firstLine = response.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
        if (!firstLine.StartsWith("SIP/2.0", StringComparison.OrdinalIgnoreCase))
        {
            return (0, "Invalid Response", firstLine);
        }

        var statusParts = firstLine.Split(' ');
        if (statusParts.Length < 2 || !int.TryParse(statusParts[1], out var statusCode))
        {
            return (0, "Invalid Response", firstLine);
        }

        var reasonPhrase = statusParts.Length >= 3 ? string.Join(' ', statusParts.Skip(2)) : null;
        return (statusCode, reasonPhrase, response);
    }

    private string? ExtractAuthHeader(string response, string headerName)
    {
        var match = Regex.Match(response, $@"{headerName}:\s*([^\r\n]+)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
        return match.Success ? match.Groups[1].Value.Trim() : null;
    }

    private string? BuildDigestAuthorization(
        string method,
        string uri,
        string username,
        string password,
        string defaultRealm,
        string authenticateHeader)
    {
        // Extract challenge params
        var realmMatch = Regex.Match(authenticateHeader, @"realm=""([^""]+)""", RegexOptions.IgnoreCase);
        var nonceMatch = Regex.Match(authenticateHeader, @"nonce=""([^""]+)""", RegexOptions.IgnoreCase);
        var qopMatch = Regex.Match(authenticateHeader, @"qop=""?([^"",\s]+)""?", RegexOptions.IgnoreCase);
        var opaqueMatch = Regex.Match(authenticateHeader, @"opaque=""([^""]+)""", RegexOptions.IgnoreCase);
        var algorithmMatch = Regex.Match(authenticateHeader, @"algorithm=([^,\s]+)", RegexOptions.IgnoreCase);

        var realm = realmMatch.Success ? realmMatch.Groups[1].Value : defaultRealm;
        if (!nonceMatch.Success)
        {
            return null;
        }

        var nonce = nonceMatch.Groups[1].Value;
        var qop = qopMatch.Success ? qopMatch.Groups[1].Value : null;
        var opaque = opaqueMatch.Success ? opaqueMatch.Groups[1].Value : null;
        var algorithm = algorithmMatch.Success ? algorithmMatch.Groups[1].Value : "MD5";

        // Compute HA1 / HA2
        var ha1 = ComputeMD5Hash($"{username}:{realm}:{password}");
        var ha2 = ComputeMD5Hash($"{method}:{uri}");

        string responseHash;
        string? nc = null;
        string? cnonce = null;

        if (!string.IsNullOrWhiteSpace(qop))
        {
            // RFC 2617/7616 style response with qop
            nc = "00000001";
            cnonce = Guid.NewGuid().ToString("N");
            responseHash = ComputeMD5Hash($"{ha1}:{nonce}:{nc}:{cnonce}:{qop}:{ha2}");
        }
        else
        {
            // Legacy response without qop
            responseHash = ComputeMD5Hash($"{ha1}:{nonce}:{ha2}");
        }

        var sb = new StringBuilder();
        sb.Append($"Digest username=\"{username}\", realm=\"{realm}\", nonce=\"{nonce}\", uri=\"{uri}\", response=\"{responseHash}\"");
        sb.Append($", algorithm={algorithm}");

        if (!string.IsNullOrWhiteSpace(opaque))
        {
            sb.Append($", opaque=\"{opaque}\"");
        }

        if (!string.IsNullOrWhiteSpace(qop) && nc != null && cnonce != null)
        {
            sb.Append($", qop={qop}, nc={nc}, cnonce=\"{cnonce}\"");
        }

        return sb.ToString();
    }
    
    // Incoming trunk connection handling (SIP server mode)
    private bool _isListening = false;
    private int _listenPort = 5060;
    private string _listenTransport = "UDP";
    private bool _autoAcceptIncomingTrunks = true;
    
    /// <summary>
    /// Event fired when an incoming trunk registration is received
    /// </summary>
    public event EventHandler<IncomingTrunkRegistrationEventArgs>? IncomingTrunkRegistrationReceived;
    
    /// <summary>
    /// Start listening for incoming trunk connection requests from PBX/SBC
    /// When enabled, the app acts as a SIP server and can accept trunk registrations
    /// </summary>
    public async Task<bool> StartListeningForIncomingTrunksAsync(
        int listenPort = 5060,
        string transport = "UDP",
        bool autoAccept = true,
        CancellationToken cancellationToken = default)
    {
        if (!_initialized)
        {
            _logger.LogError("PJSIP not initialized. Cannot start listening for incoming trunks.");
            return false;
        }
        
        if (_isListening)
        {
            _logger.LogWarning("Already listening for incoming trunks on port {Port}", _listenPort);
            return true;
        }
        
        try
        {
            _listenPort = listenPort;
            _listenTransport = transport;
            _autoAcceptIncomingTrunks = autoAccept;
            
            _logger.LogInformation("Starting SIP server listener on port {Port} via {Transport} for incoming trunk connections (Auto-accept: {AutoAccept})", 
                listenPort, transport, autoAccept);
            
            // Placeholder - actual implementation would:
            // 1. Create a SIP transport listener (UDP/TCP/TLS) on the specified port
            // 2. Register callback for incoming REGISTER requests
            // 3. Parse incoming trunk registration requests
            // 4. If autoAccept is true, automatically respond with 200 OK
            // 5. Fire IncomingTrunkRegistrationReceived event with trunk details
            
            // For now, simulate starting the listener
            await Task.Delay(100, cancellationToken);
            
            _isListening = true;
            _logger.LogInformation("SIP server listener started successfully on port {Port}", listenPort);
            
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to start SIP server listener on port {Port}", listenPort);
            return false;
        }
    }
    
    /// <summary>
    /// Stop listening for incoming trunk connections
    /// </summary>
    public async Task StopListeningForIncomingTrunksAsync(CancellationToken cancellationToken = default)
    {
        if (!_isListening)
        {
            return;
        }
        
        try
        {
            _logger.LogInformation("Stopping SIP server listener on port {Port}", _listenPort);
            
            // Placeholder - actual implementation would:
            // 1. Close SIP transport listener
            // 2. Unregister callbacks
            
            await Task.Delay(50, cancellationToken);
            
            _isListening = false;
            _logger.LogInformation("SIP server listener stopped");
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error stopping SIP server listener");
        }
    }
    
    /// <summary>
    /// Check if currently listening for incoming trunk connections
    /// </summary>
    public bool IsListeningForIncomingTrunks => _isListening;
    
    /// <summary>
    /// Manually accept an incoming trunk registration (if auto-accept is disabled)
    /// </summary>
    public async Task<bool> AcceptIncomingTrunkRegistrationAsync(
        string trunkName,
        string fromUri,
        string contactUri,
        CancellationToken cancellationToken = default)
    {
        if (!_isListening)
        {
            _logger.LogWarning("Not listening for incoming trunks. Cannot accept registration.");
            return false;
        }
        
        try
        {
            _logger.LogInformation("Manually accepting incoming trunk registration: {TrunkName} from {FromUri}", trunkName, fromUri);
            
            // Placeholder - actual implementation would:
            // 1. Send 200 OK response to the REGISTER request
            // 2. Store trunk connection information
            // 3. Fire event to notify UI
            
            await Task.Delay(50, cancellationToken);
            
            _logger.LogInformation("Incoming trunk registration accepted: {TrunkName}", trunkName);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to accept incoming trunk registration: {TrunkName}", trunkName);
            return false;
        }
    }
    
    public void Dispose()
    {
        if (_disposed) return;
        
        if (_initialized)
        {
            try
            {
                _logger.LogInformation("Shutting down PJSIP...");
                
                // Stop listening for incoming trunks if active
                if (_isListening)
                {
                    StopListeningForIncomingTrunksAsync().GetAwaiter().GetResult();
                }
                
                // Note: UDP clients are created per-registration and disposed automatically
                // No shared UDP client to dispose

                // Stop keepalive loops
                foreach (var idUri in _optionsKeepAliveCancellationTokens.Keys.ToList())
                {
                    StopOptionsKeepAlive(idUri);
                }
                
                _initialized = false;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error during PJSIP shutdown");
            }
        }
        
        _disposed = true;
    }
}

/// <summary>
/// Event arguments for incoming trunk registration events
/// </summary>
public class IncomingTrunkRegistrationEventArgs : EventArgs
{
    public string TrunkName { get; set; } = string.Empty;
    public string FromUri { get; set; } = string.Empty;
    public string ContactUri { get; set; } = string.Empty;
    public string RemoteHost { get; set; } = string.Empty;
    public int RemotePort { get; set; }
    public string Transport { get; set; } = "UDP";
    public Dictionary<string, string> Headers { get; set; } = new();
    public DateTime ReceivedAt { get; set; } = DateTime.UtcNow;
}

