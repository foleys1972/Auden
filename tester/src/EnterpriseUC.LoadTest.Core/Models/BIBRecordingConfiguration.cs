namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Built-in Bridge (BIB) recording configuration for Verint
/// BIB allows CUCM to bridge recording streams without external hardware
/// </summary>
public class BIBRecordingConfiguration
{
    public RecordingProvider Provider { get; set; } = RecordingProvider.Verint;
    
    // Verint BIB Settings
    public string VerintServerHost { get; set; } = string.Empty;
    public int VerintServerPort { get; set; } = 443;
    public string VerintUsername { get; set; } = string.Empty;
    public string VerintPassword { get; set; } = string.Empty;
    public string VerintApplicationId { get; set; } = string.Empty;
    
    // BIB Bridge Configuration
    public string BIBBridgeURI { get; set; } = string.Empty; // sip:bib-bridge@cucm
    public bool UseBIBForAllCalls { get; set; } = true;
    public BIBTriggerMode TriggerMode { get; set; } = BIBTriggerMode.Automatic;
    
    // Recording Parameters
    public bool RecordAudio { get; set; } = true;
    public bool RecordVideo { get; set; } = false;
    public RecordingFormat AudioFormat { get; set; } = RecordingFormat.G711;
    public int RecordingBitrate { get; set; } = 64; // kbps
    
    // Metadata
    public Dictionary<string, string> RecordingMetadata { get; set; } = new();
    public bool IncludeCallDetails { get; set; } = true;
    public bool IncludeUserData { get; set; } = true;
}

public enum BIBTriggerMode
{
    Automatic,      // CUCM automatically bridges recording
    OnDemand,       // Manual trigger via API
    Scheduled,      // Based on schedule
    Conditional     // Based on call attributes
}

public enum RecordingFormat
{
    G711,           // G.711 u-law/a-law
    G729,           // G.729
    G722,           // G.722
    Opus,           // Opus codec
    AAC             // AAC
}

