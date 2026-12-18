namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// SIP Trunk configuration for trunk-based load testing
/// Similar to SIPp trunking capabilities
/// </summary>
public class SIPTrunkConfiguration
{
    public bool EnableTrunking { get; set; } = false;
    public string TrunkName { get; set; } = string.Empty;
    public string Alias { get; set; } = string.Empty;
    public string TrunkHost { get; set; } = string.Empty;
    public int TrunkPort { get; set; } = 5060;
    public string TrunkTransport { get; set; } = "UDP"; // UDP, TCP, TLS
    public bool UseSrtp { get; set; } = true;
    
    // Authentication
    public string TrunkUsername { get; set; } = string.Empty;
    public string TrunkPassword { get; set; } = string.Empty;
    public string TrunkRealm { get; set; } = string.Empty;
    
    // Trunk-specific settings
    public int MaxConcurrentCalls { get; set; } = 1000;
    public bool RegisterTrunk { get; set; } = true;
    public int RegistrationInterval { get; set; } = 3600; // seconds
    public bool AutoAcceptIncomingCalls { get; set; } = false; // Automatically accept incoming calls on this trunk
    
    // Incoming trunk connection settings (when app acts as SIP server)
    public bool AcceptIncomingTrunkConnections { get; set; } = false; // Accept incoming trunk registrations from PBX/SBC
    public int ListenPort { get; set; } = 5060; // Port to listen on for incoming trunk connections
    public string ListenTransport { get; set; } = "UDP"; // Transport to listen on (UDP/TCP/TLS)
    public bool AutoAcceptIncomingTrunkRegistrations { get; set; } = true; // Automatically accept/approve incoming trunk registrations
    
    // SIP Headers for trunking
    public Dictionary<string, string> CustomHeaders { get; set; } = new();
    public string FromHeader { get; set; } = string.Empty;
    public string ToHeader { get; set; } = string.Empty;
    public string ContactHeader { get; set; } = string.Empty;
    public string UserAgent { get; set; } = "SIPUrge/1.0"; // User-Agent header
    public string? RouteHeader { get; set; } // Route header for proxy routing
    public string? RecordRouteHeader { get; set; } // Record-Route header
    public string? ViaHeader { get; set; } // Custom Via header template
    
    // Local Binding (for multi-homed systems and NAT)
    public string? LocalIP { get; set; } // Local IP address to bind to (null = auto-detect)
    public int? LocalPort { get; set; } // Local port to bind to (null = auto-assign, 0 = any available)
    
    // NAT Traversal Support
    public bool EnableNATTraversal { get; set; } = false;
    public string? PublicIP { get; set; } // Public IP address for NAT (if known)
    public string? STUNServerHost { get; set; } // STUN server hostname/IP
    public int STUNServerPort { get; set; } = 3478; // STUN server port
    public bool UseSTUN { get; set; } = false; // Enable STUN for NAT detection
    
    // RTP Configuration
    public int RtpPortMin { get; set; } = 10000; // Minimum RTP port
    public int RtpPortMax { get; set; } = 20000; // Maximum RTP port
    public bool EnableRtpEcho { get; set; } = false; // Echo RTP packets back (for testing)
    
    // Call ID Customization
    public string? CallIdPrefix { get; set; } // Prefix for Call-ID generation (e.g., "test-")
    public bool UseRandomCallId { get; set; } = true; // Use random Call-ID (RFC 3261 compliant)
}

/// <summary>
/// Private Wire configuration for direct SIP testing (ARD/MRD/Hoot)
/// </summary>
public class PrivateWireConfiguration
{
    public bool EnablePrivateWire { get; set; } = false;
    public PrivateWireType WireType { get; set; } = PrivateWireType.ARD;
    
    // Connection settings
    public string WireHost { get; set; } = string.Empty;
    public int WirePort { get; set; } = 5060;
    public string WireTransport { get; set; } = "UDP";
    
    // Authentication
    public string WireUsername { get; set; } = string.Empty;
    public string WirePassword { get; set; } = string.Empty;
    
    // Call settings
    public string DestinationUri { get; set; } = string.Empty;
    public bool AutoAnswer { get; set; } = true;
}

public enum PrivateWireType
{
    ARD,    // Answer Record Disconnect
    MRD,    // Monitor Record Disconnect
    Hoot    // Hoot and Holler
}

/// <summary>
/// Audio playback and recording configuration
/// </summary>
public class AudioConfiguration
{
    public bool EnableAudioPlayback { get; set; } = false;
    public string? AudioFilePath { get; set; }
    public AudioFormat AudioFormat { get; set; } = AudioFormat.WAV;
    
    // Audio source: where to play audio from (Trunk or Extension)
    public AudioSource PlayAudioFrom { get; set; } = AudioSource.Extension;
    
    // Tone generation (alternative to audio file)
    public bool GenerateTone { get; set; } = false;
    public int ToneFrequency { get; set; } = 1000; // Hz
    
    // Playback settings
    public int PlaybackLoops { get; set; } = 1; // Number of times to play audio
    public bool LoopUntilDisconnect { get; set; } = false; // Play until call ends
    public int PlaybackDelay { get; set; } = 0; // Delay before starting playback (ms)
    
    // Recording settings
    public bool EnableRecording { get; set; } = false;
    public string? RecordingOutputPath { get; set; }
    public RecordingFormat RecordingFormat { get; set; } = RecordingFormat.G711;
    public bool RecordBothDirections { get; set; } = true; // Record both send and receive
    
    // Audio processing
    public int AudioVolume { get; set; } = 100; // 0-100
    public bool EnableEchoCancellation { get; set; } = true;
    public bool EnableNoiseReduction { get; set; } = false;
}

/// <summary>
/// Audio source location - where to play audio from
/// </summary>
public enum AudioSource
{
    Extension,  // Play audio from extension end (incoming auto-answer)
    Trunk       // Play audio from trunk end (outbound calls)
}

public enum AudioFormat
{
    WAV,
    MP3,
    G711,
    G729,
    G722,
    Opus,
    PCM
}

