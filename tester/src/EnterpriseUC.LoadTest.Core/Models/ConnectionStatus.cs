namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Connection status for all connection types
/// </summary>
public enum ConnectionStatus
{
    NotConnected,
    Connected,
    Error,
    Connecting,
    Disconnecting
}

/// <summary>
/// Connection type for different services
/// </summary>
public enum ConnectionType
{
    Extension,
    Trunk,
    JTAPI,
    VoiceRecording,
    SIPProxy,
    SBC,
    PrivateWire,
    SIPRegistration
}

/// <summary>
/// Base class for connection status information
/// </summary>
public abstract class ConnectionStatusBase
{
    public string ConnectionName { get; set; } = string.Empty;
    public ConnectionType Type { get; set; }
    public ConnectionStatus Status { get; set; } = ConnectionStatus.NotConnected;
    public string? ErrorMessage { get; set; }
    public DateTime? LastConnected { get; set; }
    public DateTime? LastDisconnected { get; set; }
    public int ConnectionAttempts { get; set; }
    public string? Host { get; set; }
    public int? Port { get; set; }
}

/// <summary>
/// Extension connection status information
/// </summary>
public class ExtensionStatus : ConnectionStatusBase
{
    public ExtensionStatus()
    {
        Type = ConnectionType.Extension;
    }
    
    public string ExtensionUri { get; set; } = string.Empty;
    public string ExtensionNumber { get; set; } = string.Empty;
    public int RegistrationAttempts { get; set; }
    public string? PoolName { get; set; }
}

/// <summary>
/// Trunk connection status information
/// </summary>
public class TrunkStatus : ConnectionStatusBase
{
    public TrunkStatus()
    {
        Type = ConnectionType.Trunk;
    }
    
    public string TrunkName { get; set; } = string.Empty;
    public string Alias { get; set; } = string.Empty;
    public string TrunkHost { get; set; } = string.Empty;
    public int TrunkPort { get; set; } = 5060;
    public int ActiveCalls { get; set; }
    public int MaxConcurrentCalls { get; set; }
}

/// <summary>
/// JTAPI connection status information
/// </summary>
public class JTAPIStatus : ConnectionStatusBase
{
    public JTAPIStatus()
    {
        Type = ConnectionType.JTAPI;
    }
    
    public string CUCMHost { get; set; } = string.Empty;
    public int CUCMPort { get; set; } = 2748;
    public string ApplicationName { get; set; } = string.Empty;
    public bool UseTLS { get; set; } = true;
    public int ActiveSessions { get; set; }
}

/// <summary>
/// Voice recording connection status information
/// </summary>
public class VoiceRecordingStatus : ConnectionStatusBase
{
    public VoiceRecordingStatus()
    {
        Type = ConnectionType.VoiceRecording;
    }
    
    public string Provider { get; set; } = string.Empty; // Verint, NICE, RedBox, etc.
    public string RecordingMethod { get; set; } = string.Empty; // BiB, SIPREC
    public int ActiveRecordingSessions { get; set; }
    public int TotalRecordings { get; set; }
}

/// <summary>
/// SIP Proxy/SBC connection status information
/// </summary>
public class SIPProxyStatus : ConnectionStatusBase
{
    public SIPProxyStatus()
    {
        Type = ConnectionType.SIPProxy;
    }
    
    public string ProxyHost { get; set; } = string.Empty;
    public int ProxyPort { get; set; } = 5060;
    public string Transport { get; set; } = "UDP";
    public bool UseSRTP { get; set; } = false;
    public int ActiveRegistrations { get; set; }
    public int ActiveCalls { get; set; }
}

/// <summary>
/// Private Wire connection status information
/// </summary>
public class PrivateWireStatus : ConnectionStatusBase
{
    public PrivateWireStatus()
    {
        Type = ConnectionType.PrivateWire;
    }
    
    public string WireType { get; set; } = string.Empty; // ARD, MRD, Hoot
    public string ApplicationEndUri { get; set; } = string.Empty;
    public string FarEndUri { get; set; } = string.Empty;
    public int ActiveCalls { get; set; }
}

