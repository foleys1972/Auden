using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Captures and stores SIP messages for live viewing and export
/// </summary>
public class SIPMessageCaptureService
{
    private readonly ConcurrentQueue<SIPMessage> _capturedMessages = new();
    private bool _isCapturing = false;
    private DateTime _captureStartTime;
    private readonly object _lock = new object();
    
    public bool IsCapturing => _isCapturing;
    public int MessageCount => _capturedMessages.Count;
    
    public event EventHandler<SIPMessage>? MessageCaptured;
    
    /// <summary>
    /// Start capturing SIP messages
    /// </summary>
    public void StartCapture()
    {
        lock (_lock)
        {
            if (_isCapturing)
                return;
                
            _isCapturing = true;
            _captureStartTime = DateTime.Now;
        }
    }
    
    /// <summary>
    /// Stop capturing SIP messages
    /// </summary>
    public void StopCapture()
    {
        lock (_lock)
        {
            _isCapturing = false;
        }
    }
    
    /// <summary>
    /// Clear all captured messages
    /// </summary>
    public void ClearMessages()
    {
        while (_capturedMessages.TryDequeue(out _)) { }
    }
    
    /// <summary>
    /// Capture a SIP message
    /// Always stores the message, but only fires the event if capturing is active (for UI updates)
    /// </summary>
    public void CaptureMessage(string message, string direction, string sourceIP, int sourcePort, string destinationIP, int destinationPort)
    {
        var sipMessage = new SIPMessage
        {
            Timestamp = DateTime.Now,
            Direction = direction, // "Outgoing" or "Incoming"
            Message = message,
            SourceIP = sourceIP,
            SourcePort = sourcePort,
            DestinationIP = destinationIP,
            DestinationPort = destinationPort
        };
        
        _capturedMessages.Enqueue(sipMessage);
        
        // Limit queue size to prevent memory issues (keep last 10,000 messages)
        while (_capturedMessages.Count > 10000)
        {
            _capturedMessages.TryDequeue(out _);
        }
        
        // Only fire event if capturing is active (for real-time UI updates)
        if (_isCapturing)
        {
            MessageCaptured?.Invoke(this, sipMessage);
        }
    }
    
    /// <summary>
    /// Get all captured messages
    /// </summary>
    public List<SIPMessage> GetAllMessages()
    {
        return _capturedMessages.ToList();
    }
    
    /// <summary>
    /// Get messages since a specific time
    /// </summary>
    public List<SIPMessage> GetMessagesSince(DateTime since)
    {
        return _capturedMessages.Where(m => m.Timestamp >= since).ToList();
    }
}

/// <summary>
/// Represents a captured SIP message
/// </summary>
public class SIPMessage
{
    public DateTime Timestamp { get; set; }
    public string Direction { get; set; } = string.Empty; // "Outgoing" or "Incoming"
    public string Message { get; set; } = string.Empty;
    public string SourceIP { get; set; } = string.Empty;
    public int SourcePort { get; set; }
    public string DestinationIP { get; set; } = string.Empty;
    public int DestinationPort { get; set; }
    
    public string GetFormattedMessage()
    {
        var sb = new StringBuilder();
        sb.AppendLine($"[{Timestamp:yyyy-MM-dd HH:mm:ss.fff}] {Direction}");
        sb.AppendLine($"From: {SourceIP}:{SourcePort} → To: {DestinationIP}:{DestinationPort}");
        sb.AppendLine("---");
        sb.AppendLine(Message);
        sb.AppendLine("---");
        return sb.ToString();
    }
}

