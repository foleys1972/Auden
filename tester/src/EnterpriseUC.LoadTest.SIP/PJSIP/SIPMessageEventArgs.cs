namespace EnterpriseUC.LoadTest.SIP.PJSIP;

/// <summary>
/// Event arguments for SIP message capture
/// </summary>
public class SIPMessageEventArgs : EventArgs
{
    public string Message { get; set; } = string.Empty;
    public string Direction { get; set; } = string.Empty; // "Outgoing" or "Incoming"
    public string SourceIP { get; set; } = string.Empty;
    public int SourcePort { get; set; }
    public string DestinationIP { get; set; } = string.Empty;
    public int DestinationPort { get; set; }
}

