namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents the state of a call in the load testing system
/// </summary>
public enum CallState
{
    Idle,
    Initiating,
    Ringing,
    Connected,
    OnHold,
    Transferring,
    Conferencing,
    Terminated,
    Failed
}

