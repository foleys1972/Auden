namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Configuration for a load test scenario
/// </summary>
public class LoadTestConfiguration
{
    public string TestName { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;
    
    // SIP Configuration
    public string SipProxyHost { get; set; } = string.Empty;
    public int SipProxyPort { get; set; } = 5060;
    public string SipTransport { get; set; } = "UDP"; // UDP, TCP, TLS
    public bool UseSrtp { get; set; } = true;
    
    // Load Parameters
    public int ConcurrentCalls { get; set; } = 100;
    public int CallsPerSecond { get; set; } = 10;
    public TimeSpan TestDuration { get; set; } = TimeSpan.FromMinutes(5);
    public TimeSpan CallDuration { get; set; } = TimeSpan.FromMinutes(2);
    
    // Call Pattern
    public List<string> FromNumbers { get; set; } = new();
    public List<string> ToNumbers { get; set; } = new();
    public CallDirection Direction { get; set; } = CallDirection.Outbound;
    
    // Platform-Specific
    public PlatformType Platform { get; set; } = PlatformType.CiscoCUCM;
    public Dictionary<string, object> PlatformSettings { get; set; } = new();
    
    // Recording
    public bool EnableRecording { get; set; } = false;
    public RecordingProvider RecordingProvider { get; set; } = RecordingProvider.None;
    public Dictionary<string, string> RecordingSettings { get; set; } = new();
    
    // Audio
    public bool EnableAudio { get; set; } = true;
    public string? AudioFile { get; set; }
    public bool GenerateTone { get; set; } = false;
    public int ToneFrequency { get; set; } = 1000;
    
    // SIP Trunking
    public SIPTrunkConfiguration? TrunkConfiguration { get; set; }
    
    // Private Wire Testing
    public PrivateWireConfiguration? PrivateWireConfiguration { get; set; }
    
    // Enhanced Audio Configuration
    public AudioConfiguration? AudioConfiguration { get; set; }
    
    // SIP Registration Stress Testing
    public SipRegistrationStressConfiguration? SipRegistrationStressConfiguration { get; set; }
    
    // Codec Configuration
    public CodecConfiguration? CodecConfiguration { get; set; }
}

public enum PlatformType
{
    CiscoCUCM,
    BTITS,
    BTIPC,
    Speakerbus,
    Asterisk,
    ZoomPhone,
    TeamsDirectRouting,
    WebexCalling
}

public enum RecordingProvider
{
    None,
    Verint,
    NICE,
    VFC,
    RedBox,
    Other,
    ZoomNative
}

