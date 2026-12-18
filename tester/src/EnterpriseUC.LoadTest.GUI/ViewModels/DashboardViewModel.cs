using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Linq;
using System.Runtime.CompilerServices;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

/// <summary>
/// ViewModel for dashboard with real-time statistics and charts
/// </summary>
public class DashboardViewModel : INotifyPropertyChanged
{
    private int _activeTests = 0;
    private int _totalCallsAttempted = 0;
    private int _totalCallsConnected = 0;
    private int _totalCallsFailed = 0;
    private int _activeCalls = 0;
    private double _successRate = 0.0;
    private double _callsPerSecond = 0.0;
    private double _averageCallDuration = 0.0;
    private double _testProgress = 0.0;
    private TimeSpan _elapsedTime = TimeSpan.Zero;
    
    // Chart data points (last 60 seconds)
    private readonly ObservableCollection<ChartDataPoint> _callsPerSecondData = new();
    private readonly ObservableCollection<ChartDataPoint> _successRateData = new();
    private readonly ObservableCollection<ChartDataPoint> _activeCallsData = new();
    private readonly ObservableCollection<ChartDataPoint> _callDurationData = new();
    
    // All Connection Statuses
    private readonly ObservableCollection<ConnectionStatusBase> _allConnections = new();
    private readonly ObservableCollection<ExtensionStatus> _extensionStatuses = new();
    private readonly ObservableCollection<TrunkStatus> _trunkStatuses = new();
    private readonly ObservableCollection<JTAPIStatus> _jtapiStatuses = new();
    private readonly ObservableCollection<VoiceRecordingStatus> _recordingStatuses = new();
    private readonly ObservableCollection<SIPProxyStatus> _sipProxyStatuses = new();
    private readonly ObservableCollection<PrivateWireStatus> _privateWireStatuses = new();
    
    // Extension counts
    private int _connectedExtensions = 0;
    private int _notConnectedExtensions = 0;
    private int _errorExtensions = 0;
    
    // Trunk counts
    private int _connectedTrunks = 0;
    private int _notConnectedTrunks = 0;
    private int _errorTrunks = 0;
    
    // JTAPI counts
    private int _connectedJTAPI = 0;
    private int _notConnectedJTAPI = 0;
    private int _errorJTAPI = 0;
    
    // Recording counts
    private int _connectedRecordings = 0;
    private int _notConnectedRecordings = 0;
    private int _errorRecordings = 0;
    
    // SIP Proxy counts
    private int _connectedSIPProxies = 0;
    private int _notConnectedSIPProxies = 0;
    private int _errorSIPProxies = 0;
    
    // Private Wire counts
    private int _connectedPrivateWires = 0;
    private int _notConnectedPrivateWires = 0;
    private int _errorPrivateWires = 0;
    
    public int TotalCallsAttempted
    {
        get => _totalCallsAttempted;
        set => SetProperty(ref _totalCallsAttempted, value);
    }
    
    public int TotalCallsConnected
    {
        get => _totalCallsConnected;
        set => SetProperty(ref _totalCallsConnected, value);
    }
    
    public int TotalCallsFailed
    {
        get => _totalCallsFailed;
        set => SetProperty(ref _totalCallsFailed, value);
    }
    
    public int ActiveCalls
    {
        get => _activeCalls;
        set => SetProperty(ref _activeCalls, value);
    }
    
    public double SuccessRate
    {
        get => _successRate;
        set => SetProperty(ref _successRate, value);
    }
    
    public double CallsPerSecond
    {
        get => _callsPerSecond;
        set => SetProperty(ref _callsPerSecond, value);
    }
    
    public double AverageCallDuration
    {
        get => _averageCallDuration;
        set => SetProperty(ref _averageCallDuration, value);
    }
    
    public int ActiveTests
    {
        get => _activeTests;
        set => SetProperty(ref _activeTests, value);
    }
    
    public double TestProgress
    {
        get => _testProgress;
        set => SetProperty(ref _testProgress, value);
    }
    
    public TimeSpan ElapsedTime
    {
        get => _elapsedTime;
        set
        {
            if (SetProperty(ref _elapsedTime, value))
            {
                OnPropertyChanged(nameof(ElapsedTimeDisplay));
            }
        }
    }
    
    public string ElapsedTimeDisplay => $"{_elapsedTime.Hours:D2}:{_elapsedTime.Minutes:D2}:{_elapsedTime.Seconds:D2}";
    
    public ObservableCollection<ChartDataPoint> CallsPerSecondData => _callsPerSecondData;
    public ObservableCollection<ChartDataPoint> SuccessRateData => _successRateData;
    public ObservableCollection<ChartDataPoint> ActiveCallsData => _activeCallsData;
    public ObservableCollection<ChartDataPoint> CallDurationData => _callDurationData;
    
    public ObservableCollection<ConnectionStatusBase> AllConnections => _allConnections;
    public ObservableCollection<ExtensionStatus> ExtensionStatuses => _extensionStatuses;
    public ObservableCollection<TrunkStatus> TrunkStatuses => _trunkStatuses;
    public ObservableCollection<JTAPIStatus> JTAPIStatuses => _jtapiStatuses;
    public ObservableCollection<VoiceRecordingStatus> RecordingStatuses => _recordingStatuses;
    public ObservableCollection<SIPProxyStatus> SIPProxyStatuses => _sipProxyStatuses;
    public ObservableCollection<PrivateWireStatus> PrivateWireStatuses => _privateWireStatuses;
    
    public int ConnectedExtensions
    {
        get => _connectedExtensions;
        set => SetProperty(ref _connectedExtensions, value);
    }
    
    public int NotConnectedExtensions
    {
        get => _notConnectedExtensions;
        set => SetProperty(ref _notConnectedExtensions, value);
    }
    
    public int ErrorExtensions
    {
        get => _errorExtensions;
        set => SetProperty(ref _errorExtensions, value);
    }
    
    public int ConnectedTrunks
    {
        get => _connectedTrunks;
        set => SetProperty(ref _connectedTrunks, value);
    }
    
    public int NotConnectedTrunks
    {
        get => _notConnectedTrunks;
        set => SetProperty(ref _notConnectedTrunks, value);
    }
    
    public int ErrorTrunks
    {
        get => _errorTrunks;
        set => SetProperty(ref _errorTrunks, value);
    }
    
    public int ConnectedJTAPI
    {
        get => _connectedJTAPI;
        set => SetProperty(ref _connectedJTAPI, value);
    }
    
    public int NotConnectedJTAPI
    {
        get => _notConnectedJTAPI;
        set => SetProperty(ref _notConnectedJTAPI, value);
    }
    
    public int ErrorJTAPI
    {
        get => _errorJTAPI;
        set => SetProperty(ref _errorJTAPI, value);
    }
    
    public int ConnectedRecordings
    {
        get => _connectedRecordings;
        set => SetProperty(ref _connectedRecordings, value);
    }
    
    public int NotConnectedRecordings
    {
        get => _notConnectedRecordings;
        set => SetProperty(ref _notConnectedRecordings, value);
    }
    
    public int ErrorRecordings
    {
        get => _errorRecordings;
        set => SetProperty(ref _errorRecordings, value);
    }
    
    public int ConnectedSIPProxies
    {
        get => _connectedSIPProxies;
        set => SetProperty(ref _connectedSIPProxies, value);
    }
    
    public int NotConnectedSIPProxies
    {
        get => _notConnectedSIPProxies;
        set => SetProperty(ref _notConnectedSIPProxies, value);
    }
    
    public int ErrorSIPProxies
    {
        get => _errorSIPProxies;
        set => SetProperty(ref _errorSIPProxies, value);
    }
    
    public int ConnectedPrivateWires
    {
        get => _connectedPrivateWires;
        set => SetProperty(ref _connectedPrivateWires, value);
    }
    
    public int NotConnectedPrivateWires
    {
        get => _notConnectedPrivateWires;
        set => SetProperty(ref _notConnectedPrivateWires, value);
    }
    
    public int ErrorPrivateWires
    {
        get => _errorPrivateWires;
        set => SetProperty(ref _errorPrivateWires, value);
    }
    
    public void UpdateExtensionStatus(ExtensionStatus status)
    {
        var existing = _extensionStatuses.FirstOrDefault(s => s.ExtensionUri == status.ExtensionUri);
        if (existing != null)
        {
            var index = _extensionStatuses.IndexOf(existing);
            _extensionStatuses[index] = status;
        }
        else
        {
            _extensionStatuses.Add(status);
        }
        
        UpdateExtensionCounts();
    }
    
    public void UpdateTrunkStatus(TrunkStatus status)
    {
        UpdateConnectionStatus(status, _trunkStatuses, s => s.TrunkName == status.TrunkName);
        UpdateTrunkCounts();
    }
    
    public void UpdateJTAPIStatus(JTAPIStatus status)
    {
        UpdateConnectionStatus(status, _jtapiStatuses, s => s.ConnectionName == status.ConnectionName);
        UpdateJTAPICounts();
    }
    
    public void UpdateRecordingStatus(VoiceRecordingStatus status)
    {
        UpdateConnectionStatus(status, _recordingStatuses, s => s.ConnectionName == status.ConnectionName);
        UpdateRecordingCounts();
    }
    
    public void UpdateSIPProxyStatus(SIPProxyStatus status)
    {
        UpdateConnectionStatus(status, _sipProxyStatuses, s => s.ConnectionName == status.ConnectionName);
        UpdateSIPProxyCounts();
    }
    
    public void UpdatePrivateWireStatus(PrivateWireStatus status)
    {
        UpdateConnectionStatus(status, _privateWireStatuses, s => s.ConnectionName == status.ConnectionName);
        UpdatePrivateWireCounts();
    }
    
    private void UpdateConnectionStatus<T>(T status, ObservableCollection<T> collection, Func<T, bool> findPredicate) where T : ConnectionStatusBase
    {
        var existing = collection.FirstOrDefault(findPredicate);
        if (existing != null)
        {
            var index = collection.IndexOf(existing);
            collection[index] = status;
            
            // Update in all connections
            var allExisting = _allConnections.FirstOrDefault(c => c.ConnectionName == status.ConnectionName && c.Type == status.Type);
            if (allExisting != null)
            {
                var allIndex = _allConnections.IndexOf(allExisting);
                _allConnections[allIndex] = status;
            }
            else
            {
                _allConnections.Add(status);
            }
        }
        else
        {
            collection.Add(status);
            _allConnections.Add(status);
        }
        
        // Force collection change notification
        OnPropertyChanged(nameof(AllConnections));
    }
    
    private void UpdateExtensionCounts()
    {
        ConnectedExtensions = _extensionStatuses.Count(s => s.Status == ConnectionStatus.Connected);
        NotConnectedExtensions = _extensionStatuses.Count(s => s.Status == ConnectionStatus.NotConnected);
        ErrorExtensions = _extensionStatuses.Count(s => s.Status == ConnectionStatus.Error);
    }
    
    private void UpdateTrunkCounts()
    {
        ConnectedTrunks = _trunkStatuses.Count(s => s.Status == ConnectionStatus.Connected);
        NotConnectedTrunks = _trunkStatuses.Count(s => s.Status == ConnectionStatus.NotConnected);
        ErrorTrunks = _trunkStatuses.Count(s => s.Status == ConnectionStatus.Error);
    }
    
    private void UpdateJTAPICounts()
    {
        ConnectedJTAPI = _jtapiStatuses.Count(s => s.Status == ConnectionStatus.Connected);
        NotConnectedJTAPI = _jtapiStatuses.Count(s => s.Status == ConnectionStatus.NotConnected);
        ErrorJTAPI = _jtapiStatuses.Count(s => s.Status == ConnectionStatus.Error);
    }
    
    private void UpdateRecordingCounts()
    {
        ConnectedRecordings = _recordingStatuses.Count(s => s.Status == ConnectionStatus.Connected);
        NotConnectedRecordings = _recordingStatuses.Count(s => s.Status == ConnectionStatus.NotConnected);
        ErrorRecordings = _recordingStatuses.Count(s => s.Status == ConnectionStatus.Error);
    }
    
    private void UpdateSIPProxyCounts()
    {
        ConnectedSIPProxies = _sipProxyStatuses.Count(s => s.Status == ConnectionStatus.Connected);
        NotConnectedSIPProxies = _sipProxyStatuses.Count(s => s.Status == ConnectionStatus.NotConnected);
        ErrorSIPProxies = _sipProxyStatuses.Count(s => s.Status == ConnectionStatus.Error);
    }
    
    private void UpdatePrivateWireCounts()
    {
        ConnectedPrivateWires = _privateWireStatuses.Count(s => s.Status == ConnectionStatus.Connected);
        NotConnectedPrivateWires = _privateWireStatuses.Count(s => s.Status == ConnectionStatus.NotConnected);
        ErrorPrivateWires = _privateWireStatuses.Count(s => s.Status == ConnectionStatus.Error);
    }
    
    public void AddDataPoint(string series, double value, DateTime timestamp)
    {
        var dataPoint = new ChartDataPoint { Value = value, Timestamp = timestamp };
        
        switch (series)
        {
            case "CallsPerSecond":
                _callsPerSecondData.Add(dataPoint);
                if (_callsPerSecondData.Count > 60) _callsPerSecondData.RemoveAt(0);
                break;
            case "SuccessRate":
                _successRateData.Add(dataPoint);
                if (_successRateData.Count > 60) _successRateData.RemoveAt(0);
                break;
            case "ActiveCalls":
                _activeCallsData.Add(dataPoint);
                if (_activeCallsData.Count > 60) _activeCallsData.RemoveAt(0);
                break;
            case "CallDuration":
                _callDurationData.Add(dataPoint);
                if (_callDurationData.Count > 60) _callDurationData.RemoveAt(0);
                break;
        }
    }
    
    public void ClearData()
    {
        _callsPerSecondData.Clear();
        _successRateData.Clear();
        _activeCallsData.Clear();
        _callDurationData.Clear();
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    public void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
    
    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
    {
        if (Equals(field, value)) return false;
        field = value;
        OnPropertyChanged(propertyName);
        return true;
    }
}

/// <summary>
/// Data point for charts
/// </summary>
public class ChartDataPoint
{
    public double Value { get; set; }
    public DateTime Timestamp { get; set; }
}

