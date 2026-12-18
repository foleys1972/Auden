namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Call direction (inbound or outbound)
/// 
/// For private wire lines:
/// - Each line is configured for ONE direction only (Inbound OR Outbound)
/// - If you need both directions, configure two separate lines
/// 
/// - Outbound: Line initiates calls to a destination
/// - Inbound: Line waits for and receives incoming calls
/// </summary>
public enum CallDirection
{
    /// <summary>
    /// Inbound: Line receives incoming calls from the far end
    /// No DestinationUri needed - calls come TO this line
    /// </summary>
    Inbound,
    
    /// <summary>
    /// Outbound: Line makes outgoing calls to a destination
    /// DestinationUri must be configured - calls go FROM this line
    /// </summary>
    Outbound
}

