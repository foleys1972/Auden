namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a recording server endpoint (IP:port) returned from JTAPI/RIS pool
/// Used for BiB recording where the endpoint is dynamically allocated
/// </summary>
public class RecordingEndpoint
{
    public string Host { get; set; } = string.Empty;
    public int Port { get; set; }
    public string? Protocol { get; set; } // RTP, TCP, UDP
    public Dictionary<string, string>? AdditionalInfo { get; set; }
    
    public override string ToString() => $"{Host}:{Port}";
}

