namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Configuration for SIP Registration Stress Testing
/// </summary>
public class SipRegistrationStressConfiguration
{
    /// <summary>
    /// Number of extensions to register
    /// </summary>
    public int ExtensionCount { get; set; } = 100;
    
    /// <summary>
    /// Registration rate (registrations per second)
    /// </summary>
    public int RegistrationsPerSecond { get; set; } = 10;
    
    /// <summary>
    /// Registration refresh interval (how often to re-register)
    /// </summary>
    public TimeSpan RegistrationRefreshInterval { get; set; } = TimeSpan.FromMinutes(30);
    
    /// <summary>
    /// Number of registration cycles to perform
    /// </summary>
    public int RegistrationCycles { get; set; } = 1;
    
    /// <summary>
    /// Delay between registration cycles
    /// </summary>
    public TimeSpan CycleDelay { get; set; } = TimeSpan.FromSeconds(5);
    
    /// <summary>
    /// Test duration (overall test time limit)
    /// </summary>
    public TimeSpan TestDuration { get; set; } = TimeSpan.FromMinutes(10);
    
    /// <summary>
    /// Whether to unregister all extensions at the end
    /// </summary>
    public bool UnregisterAtEnd { get; set; } = true;
    
    /// <summary>
    /// SIP Registrar host
    /// </summary>
    public string RegistrarHost { get; set; } = string.Empty;
    
    /// <summary>
    /// SIP Registrar port
    /// </summary>
    public int RegistrarPort { get; set; } = 5060;
    
    /// <summary>
    /// SIP transport (UDP, TCP, TLS)
    /// </summary>
    public string Transport { get; set; } = "UDP";
    
    /// <summary>
    /// Domain for extensions (e.g., "example.com")
    /// </summary>
    public string Domain { get; set; } = string.Empty;
    
    /// <summary>
    /// Extension number prefix (e.g., "1000" for extensions 1000-1999)
    /// </summary>
    public string ExtensionPrefix { get; set; } = "1000";
    
    /// <summary>
    /// Username for authentication (if required)
    /// </summary>
    public string? Username { get; set; }
    
    /// <summary>
    /// Password for authentication (if required)
    /// </summary>
    public string? Password { get; set; }
    
    /// <summary>
    /// Whether to use authentication
    /// </summary>
    public bool UseAuthentication { get; set; } = false;
}

