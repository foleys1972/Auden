namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Configuration for JTAPI (Java Telephony API) connection to CUCM
/// Replicates JTAPI provider connection for call control and monitoring
/// </summary>
public class JTAPIConfiguration
{
    public string CUCMHost { get; set; } = string.Empty;
    public int CUCMPort { get; set; } = 2748; // Default JTAPI port
    public string Username { get; set; } = string.Empty;
    public string Password { get; set; } = string.Empty;
    public string ApplicationName { get; set; } = "EnterpriseUC.LoadTest";
    public bool UseTLS { get; set; } = true;
    
    // JTAPI Provider settings
    public string ProviderString { get; set; } = string.Empty; // e.g., "CiscoJTAPI;host=..."
    public int ConnectionTimeout { get; set; } = 30000; // milliseconds
    public bool AutoReconnect { get; set; } = true;
    public int ReconnectInterval { get; set; } = 5000; // milliseconds
    
    // Call control settings
    public bool EnableCallControl { get; set; } = true;
    public bool EnableCallObservation { get; set; } = true;
    public List<string> MonitoredExtensions { get; set; } = new();
    
    /// <summary>
    /// Generate JTAPI provider string for CUCM
    /// </summary>
    public string GenerateProviderString()
    {
        if (!string.IsNullOrEmpty(ProviderString))
            return ProviderString;
            
        var protocol = UseTLS ? "tls" : "tcp";
        return $"CiscoJTAPI;host={CUCMHost};port={CUCMPort};protocol={protocol}";
    }
}

