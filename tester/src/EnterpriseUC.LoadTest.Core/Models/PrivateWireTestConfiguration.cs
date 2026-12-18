using System.Collections.Generic;

namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Configuration for private wire testing
/// </summary>
public class PrivateWireTestConfiguration
{
    public bool EnablePrivateWireTesting { get; set; } = false;
    
    // Lines to test
    public List<PrivateWireLine> Lines { get; set; } = new();
    
    // Global timing configuration
    public TimeSpan DefaultPlayAudioDuration { get; set; } = TimeSpan.FromSeconds(5);
    public TimeSpan DefaultWaitAfterPlayback { get; set; } = TimeSpan.FromSeconds(2);
    public TimeSpan DefaultWaitForAudioCapture { get; set; } = TimeSpan.FromSeconds(10);
    public TimeSpan DefaultWaitAfterAudioFinishes { get; set; } = TimeSpan.FromSeconds(2);
    
    // Test behavior
    public bool RunContinuously { get; set; } = true; // Keep testing lines in loop
    public TimeSpan DelayBetweenTests { get; set; } = TimeSpan.FromSeconds(1);
    public int MaxTestsPerLine { get; set; } = 0; // 0 = unlimited
    
    // Audio settings
    public string? DefaultAudioFilePath { get; set; }
    public string? CaptureOutputDirectory { get; set; }
    
    // SBC (Session Border Controller) Configuration
    public string SbcHost { get; set; } = string.Empty;
    public int SbcPort { get; set; } = 5060;
    public string SbcTransport { get; set; } = "UDP"; // UDP, TCP, TLS
    public bool UseSrtp { get; set; } = true;
    
    // SBC Authentication (if required)
    public string SbcUsername { get; set; } = string.Empty;
    public string SbcPassword { get; set; } = string.Empty;
    public string SbcRealm { get; set; } = string.Empty;
    
    // Legacy SIP Proxy fields (for backward compatibility, maps to SBC)
    [Obsolete("Use SbcHost instead")]
    public string SipProxyHost 
    { 
        get => SbcHost; 
        set => SbcHost = value; 
    }
    
    [Obsolete("Use SbcPort instead")]
    public int SipProxyPort 
    { 
        get => SbcPort; 
        set => SbcPort = value; 
    }
    
    [Obsolete("Use SbcTransport instead")]
    public string SipTransport 
    { 
        get => SbcTransport; 
        set => SbcTransport = value; 
    }
}

