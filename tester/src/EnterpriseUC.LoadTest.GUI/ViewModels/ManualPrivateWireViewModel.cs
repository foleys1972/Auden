using System;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

/// <summary>
/// ViewModel for manual private wire testing - interactive line testing with mic/speaker
/// </summary>
public class ManualPrivateWireViewModel : INotifyPropertyChanged
{
    private bool _isConnected = false;
    private string _selectedLineId = string.Empty;
    
    // SBC Configuration
    private string _sbcHost = string.Empty;
    private int _sbcPort = 5060;
    private string _sbcTransport = "UDP";
    private bool _useSrtp = true;
    private string _sbcUsername = string.Empty;
    private string _sbcPassword = string.Empty;
    private string _sbcRealm = string.Empty;
    
    // Audio settings
    private bool _micEnabled = false;
    private bool _speakerEnabled = false;
    private string? _selectedMicrophone;
    private string? _selectedSpeaker;
    
    // Terminal/Logging
    private ObservableCollection<SipEvent> _terminalEvents = new();
    private ObservableCollection<string> _selectedLineIds = new();
    private bool _autoScroll = true;
    private int _maxTerminalLines = 1000;
    private string _terminalFilter = string.Empty;
    private SipEventType? _filterEventType = null;
    
    public ObservableCollection<ManualPrivateWireLineViewModel> Lines { get; } = new();
    public ObservableCollection<SipEvent> TerminalEvents { get; } = new();
    public ObservableCollection<SipEvent> FilteredTerminalEvents { get; } = new();
    public ObservableCollection<string> SelectedLineIds { get; } = new();
    public ObservableCollection<ManualPrivateWireLineViewModel> SelectedLines { get; } = new();
    
    public bool HasSelectedLines => SelectedLines.Count > 0;
    
    public bool IsConnected
    {
        get => _isConnected;
        set => SetProperty(ref _isConnected, value);
    }
    
    public string SelectedLineId
    {
        get => _selectedLineId;
        set => SetProperty(ref _selectedLineId, value);
    }
    
    public ManualPrivateWireLineViewModel? SelectedLine => 
        Lines.FirstOrDefault(l => l.LineId == SelectedLineId);
    
    // SBC Configuration Properties
    public string SbcHost
    {
        get => _sbcHost;
        set => SetProperty(ref _sbcHost, value);
    }
    
    public int SbcPort
    {
        get => _sbcPort;
        set => SetProperty(ref _sbcPort, value);
    }
    
    public string SbcTransport
    {
        get => _sbcTransport;
        set => SetProperty(ref _sbcTransport, value);
    }
    
    public bool UseSrtp
    {
        get => _useSrtp;
        set => SetProperty(ref _useSrtp, value);
    }
    
    public string SbcUsername
    {
        get => _sbcUsername;
        set => SetProperty(ref _sbcUsername, value);
    }
    
    public string SbcPassword
    {
        get => _sbcPassword;
        set => SetProperty(ref _sbcPassword, value);
    }
    
    public string SbcRealm
    {
        get => _sbcRealm;
        set => SetProperty(ref _sbcRealm, value);
    }
    
    // Audio Properties
    public bool MicEnabled
    {
        get => _micEnabled;
        set => SetProperty(ref _micEnabled, value);
    }
    
    public bool SpeakerEnabled
    {
        get => _speakerEnabled;
        set => SetProperty(ref _speakerEnabled, value);
    }
    
    public string? SelectedMicrophone
    {
        get => _selectedMicrophone;
        set => SetProperty(ref _selectedMicrophone, value);
    }
    
    public string? SelectedSpeaker
    {
        get => _selectedSpeaker;
        set => SetProperty(ref _selectedSpeaker, value);
    }
    
    // Terminal Properties
    public bool AutoScroll
    {
        get => _autoScroll;
        set => SetProperty(ref _autoScroll, value);
    }
    
    public int MaxTerminalLines
    {
        get => _maxTerminalLines;
        set => SetProperty(ref _maxTerminalLines, value);
    }
    
    public string TerminalFilter
    {
        get => _terminalFilter;
        set
        {
            if (SetProperty(ref _terminalFilter, value))
            {
                ApplyTerminalFilter();
            }
        }
    }
    
    public SipEventType? FilterEventType
    {
        get => _filterEventType;
        set
        {
            if (SetProperty(ref _filterEventType, value))
            {
                ApplyTerminalFilter();
            }
        }
    }
    
    public void AddTerminalEvent(SipEvent sipEvent)
    {
        // Filter by monitored lines - if any lines are explicitly monitored, only show those
        // If no lines are monitored (all unchecked), show all events
        var monitoredLines = Lines.Where(l => l.IsMonitored).Select(l => l.LineId).ToList();
        if (monitoredLines.Count > 0 && !monitoredLines.Contains(sipEvent.LineId))
        {
            return;
        }
        
        // Add event
        TerminalEvents.Add(sipEvent);
        
        // Limit terminal size
        while (TerminalEvents.Count > MaxTerminalLines)
        {
            TerminalEvents.RemoveAt(0);
        }
        
        // Apply filter to update filtered collection
        ApplyTerminalFilter();
        
        OnPropertyChanged(nameof(TerminalEvents));
    }
    
    private void ApplyTerminalFilter()
    {
        FilteredTerminalEvents.Clear();
        
        var filtered = TerminalEvents.AsEnumerable();
        
        // Filter by event type if specified
        if (_filterEventType.HasValue)
        {
            filtered = filtered.Where(e => e.EventType == _filterEventType.Value);
        }
        
        // Filter by search text if specified
        if (!string.IsNullOrWhiteSpace(_terminalFilter))
        {
            var filterLower = _terminalFilter.ToLowerInvariant();
            filtered = filtered.Where(e => 
                e.Message.ToLowerInvariant().Contains(filterLower) ||
                e.LineNumber.ToLowerInvariant().Contains(filterLower) ||
                (e.Details?.ToLowerInvariant().Contains(filterLower) ?? false));
        }
        
        foreach (var evt in filtered)
        {
            FilteredTerminalEvents.Add(evt);
        }
        
        OnPropertyChanged(nameof(FilteredTerminalEvents));
    }
    
    public void ClearTerminalFilter()
    {
        TerminalFilter = string.Empty;
        FilterEventType = null;
    }
    
    public void ClearTerminal()
    {
        TerminalEvents.Clear();
        OnPropertyChanged(nameof(TerminalEvents));
    }
    
    public string ExportTerminalToText()
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("SIP/RTP Event Log");
        sb.AppendLine($"Generated: {DateTime.Now:yyyy-MM-dd HH:mm:ss}");
        sb.AppendLine(new string('=', 80));
        sb.AppendLine();
        
        foreach (var evt in TerminalEvents)
        {
            sb.AppendLine($"[{evt.Timestamp:HH:mm:ss.fff}] {evt.Direction} {evt.LineNumber}: {evt.Message}");
            if (!string.IsNullOrEmpty(evt.Details))
            {
                sb.AppendLine($"    {evt.Details}");
            }
            // Include full SIP message if available
            if (!string.IsNullOrEmpty(evt.FullMessage))
            {
                sb.AppendLine("    Full SIP Message:");
                sb.AppendLine("    " + evt.FullMessage.Replace("\r\n", "\r\n    "));
            }
            // Include source/destination info if available
            if (!string.IsNullOrEmpty(evt.SourceIp))
            {
                sb.AppendLine($"    Source: {evt.SourceIp}:{evt.SourcePort}");
            }
            if (!string.IsNullOrEmpty(evt.DestinationIp))
            {
                sb.AppendLine($"    Destination: {evt.DestinationIp}:{evt.DestinationPort}");
            }
            sb.AppendLine();
        }
        
        return sb.ToString();
    }
    
    /// <summary>
    /// Get formatted display text for a SIP event, including full message if available
    /// </summary>
    public string GetEventDisplayText(SipEvent evt)
    {
        var sb = new StringBuilder();
        sb.Append($"[{evt.Timestamp:HH:mm:ss.fff}] {evt.Direction} {evt.LineNumber}: {evt.Message}");
        
        if (!string.IsNullOrEmpty(evt.FullMessage))
        {
            sb.AppendLine();
            sb.Append("Full Message: ");
            sb.Append(evt.FullMessage);
        }
        
        if (!string.IsNullOrEmpty(evt.SourceIp))
        {
            sb.AppendLine();
            sb.Append($"From: {evt.SourceIp}:{evt.SourcePort}");
        }
        
        if (!string.IsNullOrEmpty(evt.DestinationIp))
        {
            sb.Append($" → {evt.DestinationIp}:{evt.DestinationPort}");
        }
        
        return sb.ToString();
    }
    
    public void AddLine()
    {
        var line = new ManualPrivateWireLine
        {
            LineId = Guid.NewGuid().ToString(),
            LineNumber = $"Line {Lines.Count + 1}",
            ApplicationEndUri = $"sip:app-line{Lines.Count + 1}@example.com",
            FarEndUri = string.Empty,
            FarEndDisplayName = string.Empty,
            // RFC 3261: Manual private wire lines support both inbound and outbound
            // Direction is set based on usage, not configuration
            Direction = CallDirection.Outbound, // Default, but can be used for both directions
            State = ManualPrivateWireLineState.Idle
        };
        
        var viewModel = new ManualPrivateWireLineViewModel(line);
        Lines.Add(viewModel);
    }
    
    public void RemoveLine(ManualPrivateWireLineViewModel line)
    {
        Lines.Remove(line);
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected virtual void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
    
    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
    {
        if (Equals(field, value)) return false;
        field = value;
        OnPropertyChanged(propertyName);
        OnPropertyChanged(nameof(SelectedLine));
        return true;
    }
}

/// <summary>
/// ViewModel for a single manual private wire line
/// </summary>
public class ManualPrivateWireLineViewModel : INotifyPropertyChanged
{
    private ManualPrivateWireLine _line;
    
    public ManualPrivateWireLine Line => _line;
    public string LineId => _line.LineId;
    
    public string LineNumber
    {
        get => _line.LineNumber;
        set
        {
            if (_line.LineNumber != value)
            {
                _line.LineNumber = value;
                OnPropertyChanged();
            }
        }
    }
    
    // Legacy properties - map to new standards-compliant properties
    [Obsolete("Use ApplicationEndUri instead")]
    public string LineUri
    {
        get => _line.ApplicationEndUri;
        set
        {
            if (_line.ApplicationEndUri != value)
            {
                _line.ApplicationEndUri = value;
                OnPropertyChanged();
                OnPropertyChanged(nameof(ApplicationEndUri));
            }
        }
    }
    
    [Obsolete("Use FarEndUri instead")]
    public string DestinationUri
    {
        get => _line.FarEndUri;
        set
        {
            if (_line.FarEndUri != value)
            {
                _line.FarEndUri = value;
                OnPropertyChanged();
                OnPropertyChanged(nameof(FarEndUri));
            }
        }
    }
    
    // Standards-compliant properties
    public string ApplicationEndUri
    {
        get => _line.ApplicationEndUri;
        set
        {
            if (_line.ApplicationEndUri != value)
            {
                _line.ApplicationEndUri = value;
                OnPropertyChanged();
                OnPropertyChanged(nameof(LineUri)); // For backward compatibility
            }
        }
    }
    
    public string FarEndUri
    {
        get => _line.FarEndUri;
        set
        {
            if (_line.FarEndUri != value)
            {
                _line.FarEndUri = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string FarEndDisplayName
    {
        get => _line.FarEndDisplayName;
        set
        {
            if (_line.FarEndDisplayName != value)
            {
                _line.FarEndDisplayName = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string? ContactUri
    {
        get => _line.ContactUri;
        set
        {
            if (_line.ContactUri != value)
            {
                _line.ContactUri = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string? Username
    {
        get => _line.Username;
        set
        {
            if (_line.Username != value)
            {
                _line.Username = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string? Password
    {
        get => _line.Password;
        set
        {
            if (_line.Password != value)
            {
                _line.Password = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string? Realm
    {
        get => _line.Realm;
        set
        {
            if (_line.Realm != value)
            {
                _line.Realm = value;
                OnPropertyChanged();
            }
        }
    }
    
    public CallDirection Direction
    {
        get => _line.Direction;
        set
        {
            if (_line.Direction != value)
            {
                _line.Direction = value;
                OnPropertyChanged();
            }
        }
    }
    
    public ManualPrivateWireLineState State
    {
        get => _line.State;
        set
        {
            if (_line.State != value)
            {
                _line.State = value;
                OnPropertyChanged();
                OnPropertyChanged(nameof(StateDisplay));
                OnPropertyChanged(nameof(StateColor));
                OnPropertyChanged(nameof(CanRing));
                OnPropertyChanged(nameof(CanEndCall));
            }
        }
    }
    
    public string StateDisplay => State.ToString();
    
    public string StateColor
    {
        get
        {
            return State switch
            {
                ManualPrivateWireLineState.Idle => "#6B7280",
                ManualPrivateWireLineState.Registering => "#F59E0B",
                ManualPrivateWireLineState.Registered => "#10B981",
                ManualPrivateWireLineState.Ringing => "#F59E0B",
                ManualPrivateWireLineState.Connected => "#3B82F6",
                ManualPrivateWireLineState.InCall => "#10B981",
                ManualPrivateWireLineState.Error => "#DC2626",
                _ => "#6B7280"
            };
        }
    }
    
    public bool CanRing => State == ManualPrivateWireLineState.Registered || State == ManualPrivateWireLineState.Idle;
    public bool CanEndCall => State == ManualPrivateWireLineState.Connected || State == ManualPrivateWireLineState.InCall || State == ManualPrivateWireLineState.Ringing;
    
    private bool _isMonitored = true;
    
    public bool IsMonitored
    {
        get => _isMonitored;
        set
        {
            if (_isMonitored != value)
            {
                _isMonitored = value;
                OnPropertyChanged();
            }
        }
    }
    
    public ManualPrivateWireLineViewModel(ManualPrivateWireLine line)
    {
        _line = line;
    }
    
    public void UpdateFromLine(ManualPrivateWireLine line)
    {
        _line = line;
        OnPropertyChanged(nameof(State));
        OnPropertyChanged(nameof(StateDisplay));
        OnPropertyChanged(nameof(StateColor));
        OnPropertyChanged(nameof(CanRing));
        OnPropertyChanged(nameof(CanEndCall));
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected virtual void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
}

/// <summary>
/// Model for a manual private wire line
/// Complies with RFC 3261 (SIP) standards for point-to-point connections
/// </summary>
public class ManualPrivateWireLine
{
    public string LineId { get; set; } = Guid.NewGuid().ToString();
    public string LineNumber { get; set; } = string.Empty;
    
    // RFC 3261 Compliant URI Structure
    // Application End URI: Local endpoint (used in From header for outbound, To header for inbound)
    // Format: sip:user@domain or sip:user@domain:port
    public string ApplicationEndUri { get; set; } = string.Empty;
    
    // Far End URI: Remote endpoint (used in To header for outbound, From header for inbound)
    // Format: sip:user@domain or sip:user@domain:port
    public string FarEndUri { get; set; } = string.Empty;
    
    // Far End Display Name: Optional display name for far end party
    // Used in SIP headers: "Display Name" <sip:user@domain>
    public string FarEndDisplayName { get; set; } = string.Empty;
    
    // Contact URI: Where to send SIP responses (defaults to ApplicationEndUri if not specified)
    // May differ from ApplicationEndUri when behind NAT or using SBC
    // Format: sip:user@domain:port
    public string? ContactUri { get; set; }
    
    // Legacy/Destination URI: Kept for backward compatibility
    // Maps to FarEndUri for outbound calls
    [Obsolete("Use FarEndUri instead. This property is kept for backward compatibility.")]
    public string DestinationUri 
    { 
        get => FarEndUri; 
        set => FarEndUri = value ?? string.Empty; 
    }
    
    // Legacy/Line URI: Kept for backward compatibility
    // Maps to ApplicationEndUri
    [Obsolete("Use ApplicationEndUri instead. This property is kept for backward compatibility.")]
    public string LineUri 
    { 
        get => ApplicationEndUri; 
        set => ApplicationEndUri = value ?? string.Empty; 
    }
    
    public CallDirection Direction { get; set; } = CallDirection.Outbound;
    public ManualPrivateWireLineState State { get; set; } = ManualPrivateWireLineState.Idle;
    public DateTime? LastStateChange { get; set; }
    public string? CurrentCallId { get; set; }
    
    // Per-line authentication (optional - if not set, uses SBC-level credentials)
    // Required if each line needs to register separately with unique credentials
    public string? Username { get; set; }
    public string? Password { get; set; }
    public string? Realm { get; set; }
    
    /// <summary>
    /// Gets the effective Contact URI (returns ContactUri if set, otherwise ApplicationEndUri)
    /// </summary>
    public string GetContactUri() => ContactUri ?? ApplicationEndUri;
    
    /// <summary>
    /// Validates that URIs follow RFC 3261 format
    /// </summary>
    public bool ValidateUris()
    {
        if (string.IsNullOrWhiteSpace(ApplicationEndUri) || string.IsNullOrWhiteSpace(FarEndUri))
            return false;
            
        // Basic SIP URI format validation: sip:user@domain
        var sipUriPattern = @"^sip:[^@]+@[^\s;]+";
        return System.Text.RegularExpressions.Regex.IsMatch(ApplicationEndUri, sipUriPattern, System.Text.RegularExpressions.RegexOptions.IgnoreCase) &&
               System.Text.RegularExpressions.Regex.IsMatch(FarEndUri, sipUriPattern, System.Text.RegularExpressions.RegexOptions.IgnoreCase);
    }
}

/// <summary>
/// State of a manual private wire line
/// </summary>
public enum ManualPrivateWireLineState
{
    Idle,
    Registering,
    Registered,
    Ringing,
    Connected,
    InCall,
    Error
}

