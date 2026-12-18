namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a SIP signalling event or RTP event
/// </summary>
public class SipEvent
{
    public string EventId { get; set; } = Guid.NewGuid().ToString();
    public DateTime Timestamp { get; set; } = DateTime.UtcNow;
    public string LineId { get; set; } = string.Empty;
    public string LineNumber { get; set; } = string.Empty;
    public SipEventType EventType { get; set; }
    public string Message { get; set; } = string.Empty;
    public string Direction { get; set; } = "→"; // → (outbound) or ← (inbound)
    public string? Details { get; set; }
    public Dictionary<string, string> Metadata { get; set; } = new();
    
    /// <summary>
    /// Full SIP message text (for message capture)
    /// </summary>
    public string? FullMessage { get; set; }
    
    /// <summary>
    /// Source IP address
    /// </summary>
    public string? SourceIp { get; set; }
    
    /// <summary>
    /// Source port
    /// </summary>
    public int? SourcePort { get; set; }
    
    /// <summary>
    /// Destination IP address
    /// </summary>
    public string? DestinationIp { get; set; }
    
    /// <summary>
    /// Destination port
    /// </summary>
    public int? DestinationPort { get; set; }
}

/// <summary>
/// Type of SIP/RTP event
/// </summary>
public enum SipEventType
{
    // SIP Signalling Events
    Register,
    Unregister,
    RegisterOk,
    RegisterFailed,
    Invite,
    InviteOk,
    InviteRinging,
    InviteAccepted,
    InviteFailed,
    Ack,
    Bye,
    Cancel,
    Options,
    Notify,
    Subscribe,
    Update,
    ReInvite,
    
    // SIP Response Codes
    Response100, // Trying
    Response180, // Ringing
    Response200, // OK
    Response401, // Unauthorized
    Response403, // Forbidden
    Response404, // Not Found
    Response408, // Request Timeout
    Response486, // Busy Here
    Response487, // Request Terminated
    Response500, // Server Internal Error
    Response503, // Service Unavailable
    
    // RTP Events
    RtpStarted,
    RtpStopped,
    RtpAudioReceived,
    AudioReceived, // Alias for RtpAudioReceived for convenience
    RtpAudioTransmitted,
    RtpCodecChanged,
    RtpPacketLoss,
    RtpJitter,
    
    // Call State Events
    CallInitiated,
    CallRinging,
    CallAnswered,
    CallConnected,
    CallDisconnected,
    CallFailed,
    CallHold,
    CallUnhold,
    CallTransfer,
    
    // General Events
    Info,
    Warning,
    Error
}

