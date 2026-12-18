namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a single private wire line being tested
/// </summary>
public class PrivateWireLine
{
    public string LineId { get; set; } = Guid.NewGuid().ToString();
    public string LineNumber { get; set; } = string.Empty;
    public string LineUri { get; set; } = string.Empty;
    public PrivateWireLineType LineType { get; set; } = PrivateWireLineType.Regular;
    
    // Call direction - Each line is configured for ONE direction only (Inbound OR Outbound)
    // If you need both directions, configure two separate lines
    // - Outbound: Line makes calls to DestinationUri
    // - Inbound: Line waits for incoming calls (no DestinationUri needed)
    public CallDirection Direction { get; set; } = CallDirection.Outbound;
    
    // Destination URI for outgoing calls (only used when Direction = Outbound)
    // For Inbound lines, this is not used - calls come from the far end
    public string? DestinationUri { get; set; }
    
    // Current state
    public PrivateWireLineState State { get; set; } = PrivateWireLineState.Idle;
    public DateTime? LastStateChange { get; set; }
    public string? CurrentCallId { get; set; }
    
    // Test configuration
    public TimeSpan PlayAudioDuration { get; set; } = TimeSpan.FromSeconds(5);
    public TimeSpan WaitAfterPlayback { get; set; } = TimeSpan.FromSeconds(2);
    public TimeSpan WaitForAudioCapture { get; set; } = TimeSpan.FromSeconds(10);
    public TimeSpan WaitAfterAudioFinishes { get; set; } = TimeSpan.FromSeconds(2);
    
    // Audio configuration
    public string? AudioFilePath { get; set; }
    public string? CaptureOutputPath { get; set; }
    
    // Statistics
    public int TotalTests { get; set; }
    public int SuccessfulTests { get; set; }
    public int FailedTests { get; set; }
    public DateTime? LastTestTime { get; set; }
    public TimeSpan? LastTestDuration { get; set; }
    
    // Error tracking
    public string? LastError { get; set; }
    public DateTime? LastErrorTime { get; set; }
}

/// <summary>
/// Type of private wire line
/// </summary>
public enum PrivateWireLineType
{
    Regular,    // Standard line: Ring → Answer → Play Audio → Wait → Capture → End
    MRD,        // Message Retrieval Device: Ring → Answer → Play Audio → Wait → Capture → End
    ARD,        // Auto Ring Down: Ring → Answer → Play Audio → Wait → Capture → End
    Hoot        // Hoot and Holler: Open line → Wait for audio → Wait after audio → Play back → End → Re-enter call → Play → Wait for capture → End
}

/// <summary>
/// Current state of a private wire line during testing
/// </summary>
public enum PrivateWireLineState
{
    Idle,                   // Line is idle, ready for next test
    Ringing,                // Line is ringing (for Regular/MRD/ARD)
    Answered,               // Call has been answered
    PlayingAudio,           // Currently playing audio
    WaitingAfterPlayback,   // Waiting after audio playback
    CapturingAudio,         // Capturing audio from other end
    WaitingForAudio,        // Waiting for audio to arrive (Hoot lines)
    WaitingAfterAudio,      // Waiting after audio finishes (Hoot lines)
    PlayingBack,            // Playing audio back (Hoot lines)
    ReEnteringCall,         // Re-entering call after end (Hoot lines)
    EndingCall,             // Ending the call
    CallEnded,              // Call has ended
    Error                   // Error state
}

