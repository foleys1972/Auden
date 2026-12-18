using System;

namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a captured SIP message for analysis
/// </summary>
public class SipMessageCapture
{
    /// <summary>
    /// Unique identifier for this message
    /// </summary>
    public string MessageId { get; set; } = Guid.NewGuid().ToString();
    
    /// <summary>
    /// Timestamp when message was captured
    /// </summary>
    public DateTime Timestamp { get; set; } = DateTime.UtcNow;
    
    /// <summary>
    /// SIP method (INVITE, REGISTER, BYE, etc.) or response code
    /// </summary>
    public string Method { get; set; } = string.Empty;
    
    /// <summary>
    /// Full SIP message text
    /// </summary>
    public string MessageText { get; set; } = string.Empty;
    
    /// <summary>
    /// Direction (Inbound/Outbound)
    /// </summary>
    public CallDirection Direction { get; set; }
    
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
    
    /// <summary>
    /// Call-ID header value
    /// </summary>
    public string? CallId { get; set; }
    
    /// <summary>
    /// From header value
    /// </summary>
    public string? From { get; set; }
    
    /// <summary>
    /// To header value
    /// </summary>
    public string? To { get; set; }
    
    /// <summary>
    /// Contact header value
    /// </summary>
    public string? Contact { get; set; }
    
    /// <summary>
    /// Request-URI or Status-Line
    /// </summary>
    public string? RequestUri { get; set; }
    
    /// <summary>
    /// Response code (for responses)
    /// </summary>
    public int? ResponseCode { get; set; }
    
    /// <summary>
    /// Response reason phrase (for responses)
    /// </summary>
    public string? ResponseReason { get; set; }
    
    /// <summary>
    /// All SIP headers as key-value pairs
    /// </summary>
    public Dictionary<string, string> Headers { get; set; } = new();
    
    /// <summary>
    /// Message body (if present)
    /// </summary>
    public string? Body { get; set; }
    
    /// <summary>
    /// Associated line ID (for private wire testing)
    /// </summary>
    public string? LineId { get; set; }
    
    /// <summary>
    /// Associated call ID (for call tracking)
    /// </summary>
    public string? AssociatedCallId { get; set; }
}

