namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Configuration for SIP signalling tests
/// Tests various SIP messages and call flows
/// </summary>
public class SignallingTestConfiguration
{
    public bool EnableSignallingTests { get; set; } = false;
    
    // Test Types
    public bool TestInvite { get; set; } = true;
    public bool TestBye { get; set; } = true;
    public bool TestCancel { get; set; } = false;
    public bool TestAck { get; set; } = true;
    public bool TestOptions { get; set; } = false;
    public bool TestRegister { get; set; } = true;
    public bool TestSubscribe { get; set; } = false;
    public bool TestNotify { get; set; } = false;
    public bool TestInfo { get; set; } = false;
    
    // Signalling Parameters
    public int SignallingTestDuration { get; set; } = 60; // seconds
    public int MessagesPerSecond { get; set; } = 10;
    public bool CaptureAllMessages { get; set; } = true;
    public bool CaptureHeaders { get; set; } = true;
    public bool CaptureBody { get; set; } = true;
    public bool CaptureTimestamps { get; set; } = true;
    
    // Message Filtering
    public List<string> CaptureMessageTypes { get; set; } = new() { "INVITE", "200 OK", "BYE", "ACK", "CANCEL" };
    public List<string> ExcludeMessageTypes { get; set; } = new();
    
    // Reporting
    public bool GenerateDetailedReport { get; set; } = true;
    public ReportFormat ReportFormat { get; set; } = ReportFormat.HTML;
    public string? ReportOutputPath { get; set; }
}

/// <summary>
/// Captured SIP message for reporting
/// </summary>
public class CapturedSIPMessage
{
    public DateTime Timestamp { get; set; }
    public string MessageType { get; set; } = string.Empty; // INVITE, 200 OK, BYE, etc.
    public string Method { get; set; } = string.Empty;
    public string FromUri { get; set; } = string.Empty;
    public string ToUri { get; set; } = string.Empty;
    public string CallId { get; set; } = string.Empty;
    public int CSeq { get; set; }
    public string Direction { get; set; } = string.Empty; // Inbound/Outbound
    public Dictionary<string, string> Headers { get; set; } = new();
    public string? Body { get; set; }
    public string RawMessage { get; set; } = string.Empty;
    public int ResponseCode { get; set; }
    public string? ResponseReason { get; set; }
    public TimeSpan? ResponseTime { get; set; } // Time to receive response
}

/// <summary>
/// Signalling test results
/// </summary>
public class SignallingTestResult
{
    public string TestId { get; set; } = Guid.NewGuid().ToString();
    public DateTime StartTime { get; set; }
    public DateTime EndTime { get; set; }
    public TimeSpan Duration => EndTime - StartTime;
    
    // Statistics
    public int TotalMessagesSent { get; set; }
    public int TotalMessagesReceived { get; set; }
    public int SuccessfulMessages { get; set; }
    public int FailedMessages { get; set; }
    public int TimeoutMessages { get; set; }
    
    // Message Type Breakdown
    public Dictionary<string, int> MessagesByType { get; set; } = new();
    public Dictionary<int, int> ResponsesByCode { get; set; } = new(); // 200, 404, 500, etc.
    
    // Timing Statistics
    public TimeSpan AverageResponseTime { get; set; }
    public TimeSpan MinResponseTime { get; set; }
    public TimeSpan MaxResponseTime { get; set; }
    
    // Captured Messages
    public List<CapturedSIPMessage> CapturedMessages { get; set; } = new();
    
    // Errors
    public List<string> Errors { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
}

public enum ReportFormat
{
    HTML,
    CSV,
    JSON,
    XML,
    PDF
}

