namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a call in the load testing system
/// RFC 3261 compliant structure for SIP call information
/// </summary>
public class CallInfo
{
    // RFC 3261: Call-ID header - unique identifier for the call
    public string CallId { get; set; } = Guid.NewGuid().ToString();
    
    // RFC 3261: From header URI - originator of the call
    public string FromUri { get; set; } = string.Empty;
    
    // RFC 3261: From header display name (optional)
    public string FromDisplayName { get; set; } = string.Empty;
    
    // RFC 3261: To header URI - destination of the call
    public string ToUri { get; set; } = string.Empty;
    
    // RFC 3261: To header display name (optional)
    public string ToDisplayName { get; set; } = string.Empty;
    
    // RFC 3261: Contact header URI - where to send responses
    public string? ContactUri { get; set; }
    
    // Legacy: Kept for backward compatibility
    [Obsolete("Use FromDisplayName or ToDisplayName instead. This property is kept for backward compatibility.")]
    public string DisplayName 
    { 
        get => Direction == CallDirection.Outbound ? ToDisplayName : FromDisplayName;
        set 
        {
            if (Direction == CallDirection.Outbound)
                ToDisplayName = value;
            else
                FromDisplayName = value;
        }
    }
    
    public CallDirection Direction { get; set; }
    public CallState State { get; set; } = CallState.Idle;
    public DateTime StartTime { get; set; }
    public DateTime? ConnectTime { get; set; }
    public DateTime? EndTime { get; set; }
    public TimeSpan? Duration => ConnectTime.HasValue ? (EndTime ?? DateTime.UtcNow) - ConnectTime : null;
    public string? ErrorMessage { get; set; }
    
    // RFC 3261: SIP response code (e.g., 200, 404, 500)
    public int? ResponseCode { get; set; }
    
    // RFC 3261: SIP response reason phrase (e.g., "OK", "Not Found")
    public string? ResponseReason { get; set; }
    
    // Codec information
    public SipCodec? NegotiatedCodec { get; set; }
    public double? MosScore { get; set; }
    public double? RFactor { get; set; }
    public int? PacketLoss { get; set; }
    public int? Jitter { get; set; }
    
    public Dictionary<string, string> Metadata { get; set; } = new();
    
    /// <summary>
    /// Formats From header according to RFC 3261
    /// Format: "Display Name" <sip:uri> or sip:uri if no display name
    /// </summary>
    public string FormatFromHeader()
    {
        if (!string.IsNullOrWhiteSpace(FromDisplayName))
            return $"\"{FromDisplayName}\" <{FromUri}>";
        return FromUri;
    }
    
    /// <summary>
    /// Formats To header according to RFC 3261
    /// Format: "Display Name" <sip:uri> or sip:uri if no display name
    /// </summary>
    public string FormatToHeader()
    {
        if (!string.IsNullOrWhiteSpace(ToDisplayName))
            return $"\"{ToDisplayName}\" <{ToUri}>";
        return ToUri;
    }
    
    /// <summary>
    /// Gets the Contact URI, defaulting to FromUri if not specified
    /// RFC 3261: Contact header indicates where responses should be sent
    /// </summary>
    public string GetContactUri() => ContactUri ?? FromUri;
}

