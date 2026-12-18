namespace EnterpriseUC.LoadTest.SIP;

/// <summary>
/// Event arguments for auto-answered calls
/// </summary>
public class AutoAnswerCallEventArgs : EventArgs
{
    public string ExtensionUri { get; set; } = string.Empty;
    public string CallState { get; set; } = "Ringing"; // Ringing, In Call, End Call
    public DateTime Timestamp { get; set; } = DateTime.Now;
}

