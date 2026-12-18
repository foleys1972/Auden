using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Avalonia.Threading;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.Cisco;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

public class MainWindowViewModel : INotifyPropertyChanged
{
    private static string LogFilePath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "SIPUrge",
        "error.log");

    private static void WriteToLog(string message)
    {
        try
        {
            var logDir = Path.GetDirectoryName(LogFilePath);
            if (!string.IsNullOrEmpty(logDir) && !Directory.Exists(logDir))
            {
                Directory.CreateDirectory(logDir);
            }

            var timestamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
            File.AppendAllText(LogFilePath, $"[{timestamp}] {message}\r\n");
        }
        catch
        {
            System.Diagnostics.Debug.WriteLine(message);
        }
    }

    private void InitializeDealerboardLines()
    {
        DealerboardLines.Clear();
        for (var i = 1; i <= 20; i++)
        {
            DealerboardLines.Add(new DealerboardLineViewModel(i));
        }
    }

    public void ClearDealerboardLines()
    {
        foreach (var line in DealerboardLines)
        {
            line.Clear();
        }
        SelectedDealerboardLine = null;
    }

    public void AutoFillDealerboardLinesFromRegisteredExtensions()
    {
        var registered = Extensions
            .Where(e => string.Equals(e.Status, "Registered", StringComparison.OrdinalIgnoreCase))
            .ToList();

        for (var i = 0; i < DealerboardLines.Count; i++)
        {
            var line = DealerboardLines[i];
            if (i < registered.Count)
            {
                line.AssignExtension(registered[i]);
            }
            else
            {
                line.Clear();
            }
        }
    }

    public enum DealerboardLineType
    {
        Empty = 0,
        Extension = 1,
        PrivateWire = 2
    }

    public sealed class DealerboardLineViewModel : INotifyPropertyChanged
    {
        private DealerboardLineType _lineType = DealerboardLineType.Empty;
        private ExtensionViewModel? _extension;
        private ManualPrivateWireLineViewModel? _privateWire;
        private PropertyChangedEventHandler? _privateWirePropertyChangedHandler;
        private PropertyChangedEventHandler? _extensionPropertyChangedHandler;

        public int LineNumber { get; }

        public DealerboardLineType LineType
        {
            get => _lineType;
            private set
            {
                if (_lineType != value)
                {
                    _lineType = value;
                    OnPropertyChanged(nameof(LineType));
                    OnPropertyChanged(nameof(DisplayLabel));
                    OnPropertyChanged(nameof(SubLabel));
                }
            }
        }

        public ExtensionViewModel? Extension
        {
            get => _extension;
            private set
            {
                if (!ReferenceEquals(_extension, value))
                {
                    _extension = value;
                    OnPropertyChanged(nameof(Extension));
                    OnPropertyChanged(nameof(DisplayLabel));
                    OnPropertyChanged(nameof(SubLabel));
                }
            }
        }

        public ManualPrivateWireLineViewModel? PrivateWire
        {
            get => _privateWire;
            private set
            {
                if (!ReferenceEquals(_privateWire, value))
                {
                    _privateWire = value;
                    OnPropertyChanged(nameof(PrivateWire));
                    OnPropertyChanged(nameof(DisplayLabel));
                    OnPropertyChanged(nameof(SubLabel));
                }
            }
        }

        public string DisplayLabel
        {
            get
            {
                return LineType switch
                {
                    DealerboardLineType.Extension when Extension != null => $"{LineNumber}: EXT {Extension.ExtensionNumber}",
                    DealerboardLineType.PrivateWire when PrivateWire != null => $"{LineNumber}: WIRE {PrivateWire.LineNumber}",
                    _ => $"{LineNumber}: (Empty)"
                };
            }
        }

        public string SubLabel
        {
            get
            {
                return LineType switch
                {
                    DealerboardLineType.Extension when Extension != null => Extension.CallStatus,
                    DealerboardLineType.PrivateWire when PrivateWire != null => PrivateWire.StateDisplay,
                    _ => string.Empty
                };
            }
        }

        public DealerboardLineViewModel(int lineNumber)
        {
            LineNumber = lineNumber;
        }

        public void Clear()
        {
            UnsubscribeFromExtension();
            UnsubscribeFromPrivateWire();
            Extension = null;
            PrivateWire = null;
            LineType = DealerboardLineType.Empty;
        }

        public void AssignExtension(ExtensionViewModel extension)
        {
            UnsubscribeFromPrivateWire();
            UnsubscribeFromExtension();
            Extension = extension;
            SubscribeToExtension(extension);
            PrivateWire = null;
            LineType = DealerboardLineType.Extension;
        }

        public void AssignPrivateWire(ManualPrivateWireLineViewModel line)
        {
            Extension = null;
            UnsubscribeFromExtension();
            UnsubscribeFromPrivateWire();
            PrivateWire = line;
            SubscribeToPrivateWire(line);
            LineType = DealerboardLineType.PrivateWire;
        }

        private void SubscribeToExtension(ExtensionViewModel extension)
        {
            _extensionPropertyChangedHandler = (_, e) =>
            {
                if (e.PropertyName == nameof(ExtensionViewModel.CallStatus) ||
                    e.PropertyName == nameof(ExtensionViewModel.CallStatusDisplay))
                {
                    OnPropertyChanged(nameof(SubLabel));
                }
            };

            extension.PropertyChanged += _extensionPropertyChangedHandler;
        }

        private void UnsubscribeFromExtension()
        {
            if (_extension != null && _extensionPropertyChangedHandler != null)
            {
                _extension.PropertyChanged -= _extensionPropertyChangedHandler;
            }

            _extensionPropertyChangedHandler = null;
        }

        private void SubscribeToPrivateWire(ManualPrivateWireLineViewModel line)
        {
            _privateWirePropertyChangedHandler = (_, e) =>
            {
                if (e.PropertyName == nameof(ManualPrivateWireLineViewModel.State) ||
                    e.PropertyName == nameof(ManualPrivateWireLineViewModel.StateDisplay))
                {
                    OnPropertyChanged(nameof(SubLabel));
                }
            };

            line.PropertyChanged += _privateWirePropertyChangedHandler;
        }

        private void UnsubscribeFromPrivateWire()
        {
            if (_privateWire != null && _privateWirePropertyChangedHandler != null)
            {
                _privateWire.PropertyChanged -= _privateWirePropertyChangedHandler;
            }

            _privateWirePropertyChangedHandler = null;
        }

        public event PropertyChangedEventHandler? PropertyChanged;

        private void OnPropertyChanged(string propertyName)
        {
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
        }
    }

    private string _testName = string.Empty;
    private string _description = string.Empty;
    private string _sipProxyHost = string.Empty;
    private int _sipProxyPort = 5060;
    private string _sipTransport = "UDP";
    private bool _useSrtp = true;
    private int _concurrentCalls = 100;
    private int _callsPerSecond = 10;
    private string _testDuration = "00:05:00";
    private string _callDuration = "00:02:00";
    private string _selectedPlatform = "Cisco CUCM";
    private string _extensionSearchText = string.Empty;
    private SIPExtensionPool? _selectedExtensionPool;
    private SIPExtensionPool? _selectedExtensionPoolForConnection; // For Connections tab
    private ExtensionViewModel? _selectedExtension;

    private DealerboardLineViewModel? _selectedDealerboardLine;
    private DealerboardLineType _dealerboardAssignType = DealerboardLineType.Extension;
    private ExtensionViewModel? _selectedDealerboardAssignExtension;
    private ManualPrivateWireLineViewModel? _selectedDealerboardAssignPrivateWire;

    private string _extensionCallAudioFile = string.Empty;
    private bool _extensionCallPlayTone = false;
    private int _extensionCallToneFrequency = 1000;
    private bool _extensionMonitorAudio = true;
    
    // Call Pattern
    private string _fromNumbersText = string.Empty;
    private string _toNumbersText = string.Empty;
    private string _callDirection = "Outbound";
    
    // SIP Trunking
    private bool _enableTrunking = false;
    private string _trunkAlias = string.Empty;
    private string _trunkName = string.Empty;
    private string _trunkHost = string.Empty;
    private int _trunkPort = 5060;
    private string _trunkTransport = "UDP";
    private string _trunkUsername = string.Empty;
    private string _trunkPassword = string.Empty;
    private string _trunkRealm = string.Empty;
    private bool _trunkUseSrtp = true;
    private bool _trunkRegisterTrunk = true;
    private bool _trunkAutoAcceptIncomingCalls = false;
    private bool _trunkAcceptIncomingTrunkConnections = false;
    private int _trunkListenPort = 5060;
    private string _trunkListenTransport = "UDP";
    private bool _trunkAutoAcceptIncomingTrunkRegistrations = true;
    private int _trunkRegistrationInterval = 3600;
    private int _trunkMaxConcurrentCalls = 1000;
    
    // Advanced SIP Trunk Configuration
    private string _trunkUserAgent = "SIPUrge/1.0";
    private string? _trunkRouteHeader;
    private string? _trunkRecordRouteHeader;
    private string? _trunkViaHeader;
    private string? _trunkLocalIP;
    private int? _trunkLocalPort;
    private bool _trunkEnableNATTraversal = false;
    private string? _trunkPublicIP;
    private string? _trunkSTUNServerHost;
    private int _trunkSTUNServerPort = 3478;
    private bool _trunkUseSTUN = false;
    private int _trunkRtpPortMin = 10000;
    private int _trunkRtpPortMax = 20000;
    private bool _trunkEnableRtpEcho = false;
    private string? _trunkCallIdPrefix;
    private bool _trunkUseRandomCallId = true;
    
    // Private Wire
    private bool _enablePrivateWire = false;
    private string _privateWireType = "ARD";
    private string _wireHost = string.Empty;
    private int _wirePort = 5060;
    private string _destinationUri = string.Empty;
    
    // Private Wire SBC Configuration
    private string _privateWireSbcHost = string.Empty;
    private int _privateWireSbcPort = 5060;
    private string _privateWireSbcTransport = "UDP";
    private bool _privateWireUseSrtp = true;
    private string _privateWireSbcUsername = string.Empty;
    private string _privateWireSbcPassword = string.Empty;
    private string _privateWireSbcRealm = string.Empty;
    
    // Audio Configuration
    private bool _enableAudioPlayback = false;
    private string? _audioFilePath;
    private int _playbackLoops = 1;
    private bool _loopUntilDisconnect = false;
    private bool _enableRecording = false;
    private string? _recordingOutputPath;
    private bool _generateTone = false;
    private int _toneFrequency = 1000;
    
    // Jabber Client Mode (for Extension Load Test)
    private bool _enableJabberClientMode = false;
    private string _jabberJtapiHost = string.Empty;
    private int _jabberJtapiPort = 2748;
    private string _jabberJtapiUsername = string.Empty;
    private string _jabberJtapiPassword = string.Empty;
    private string _jabberJtapiProtocol = "TLS"; // TLS or TCP
    
    // SIPREC Recording for Extension Load Test (works with Zoom, Teams, etc.)
    private string _extensionRecordingMethod = "None"; // None, BiB, SIPREC
    private ObservableCollection<SiprecRecordingServerViewModel> _extensionSiprecServers = new();
    
    // Voice Recording System Test (BiB Recording)
    // App simulates CUCM cluster connecting to voice recorder via JTAPI
    // Extensions set up recording channels and send audio from WAV files
    private string _recordingMethod = "BiB"; // BiB, SIPREC, or BT IPTrade SIPREC
    private bool _btMixedMode;
    private string _btUserId = "jsmith";
    private string _btTurretId = "T-0042";
    private bool _useDirectRecordingMode = true; // Skip SIP calls, connect directly to recording server
    private string _recordingProvider = "Verint";
    private string _recordingServerHost = string.Empty;
    private int _recordingServerPort = 443;
    private string _recordingUsername = string.Empty;
    private string _recordingPassword = string.Empty;
    
    // Extension Pool Configuration (for Connections tab)
    private string _extensionPoolName = string.Empty;
    private string _extensionBaseExtension = "1000";
    private int _extensionCount = 100;
    private string _extensionDomain = string.Empty;
    private string _extensionUsername = string.Empty;
    private string _extensionPassword = string.Empty;
    private bool _extensionAutoRegister = true;
    private int _extensionRegistrationInterval = 3600;
    
    // Per-extension credential configuration
    private string _extensionCredentialMode = "Pattern"; // "Pattern" or "Individual"
    private string _extensionUsernamePattern = "{extension}";
    private string _extensionPasswordPattern = string.Empty;
    
    // Auto-answer configuration
    private bool _extensionAutoAnswer = false;
    private string _extensionAutoAnswerAudioFile = string.Empty;
    private bool _extensionAutoAnswerPlayTone = false;
    private int _extensionAutoAnswerToneFrequency = 1000;
    private AudioSource _extensionPlayAudioFrom = AudioSource.Extension;
    
    // JTAPI connection from simulated CUCM to voice recorder
    private string _jtapiHost = string.Empty;
    private int _jtapiPort = 2748;
    private string _jtapiUsername = string.Empty;
    private string _jtapiPassword = string.Empty;
    private bool _jtapiUseTls = true; // Use TLS for JTAPI (default true)
    private bool _jtapiAutoReconnect = true;
    private string _jtapiApplicationName = "EnterpriseUC.LoadTest";
    
    // CUCM Cluster Configuration
    private string _cucmClusterMode = "Single"; // Single or Multiple
    private int _cucmNodeCount = 1;
    
    // Audio Codec Configuration
    private string _audioCodec = "G.711"; // OPUS, G.711, G.729
    
    // Voice Recording Test Load Configuration
    private int _voiceRecordingExtensionCount = 100;
    private int _voiceRecordingConcurrentCalls = 10;
    private int _voiceRecordingTotalCalls = 1000;
    
    // Signalling Test Properties
    private bool _enableSignallingTests = false;
    private bool _testInvite = true;
    private bool _testBye = true;
    private bool _testCancel = false;
    private bool _testAck = true;
    private bool _testRegister = true;
    private bool _captureAllMessages = true;
    private bool _captureHeaders = true;
    private bool _captureBody = true;
    private int _signallingTestDuration = 60;
    private int _messagesPerSecond = 10;
    
    // Codec Configuration Properties
    private ObservableCollection<string> _preferredCodecs = new() { "PCMA", "PCMU", "G.722" };
    private string? _selectedCodecToAdd;
    private bool _testCodecNegotiation = true;
    private bool _testCodecFallback = true;
    private bool _measureAudioQuality = true;
    private double _minMosScore = 3.5;
    private double _minRFactor = 70.0;
    
    // SIP Registration Stress Test Properties
    private int _registrationStressExtensionCount = 100;
    private int _registrationStressRegistrationsPerSecond = 10;
    private string _registrationStressRefreshInterval = "00:30:00";
    private int _registrationStressCycles = 1;
    private string _registrationStressCycleDelay = "00:00:05";
    private string _registrationStressTestDuration = "00:10:00";
    private bool _registrationStressUnregisterAtEnd = true;
    private string _registrationStressRegistrarHost = string.Empty;
    private int _registrationStressRegistrarPort = 5060;
    private string _registrationStressTransport = "UDP";
    private string _registrationStressDomain = string.Empty;
    private string _registrationStressExtensionPrefix = "1000";
    private string? _registrationStressUsername;
    private string? _registrationStressPassword;
    private bool _registrationStressUseAuthentication = false;
    
    // Reporting
    private bool _generateDetailedReport = true;
    private string _reportFormat = "HTML";
    private string? _reportOutputPath;
    
    // Test Type Selection
    private TestType _selectedTestType = TestType.ExtensionLoadTestToPbx;
    
    // Test Execution Status
    private bool _isTestRunning = false;
    private string _testStatus = "Ready";
    
    // Quick Test Call
    private string _testCallNumber = string.Empty;
    private string _testCallStatus = string.Empty;
    private TrunkStatus? _selectedTrunkForTestCall;
    private TrunkStatus? _selectedTrunkForLoadTest;
    
    // Trunk Test Configuration
    private TrunkStatus? _selectedTrunkForTest;
    private int _trunkTestTotalCalls = 100;
    private int _trunkTestConcurrentCalls = 10;
    private string _trunkTestDestinationNumbers = string.Empty;
    private string _trunkTestAudioSource = "None";
    private string _trunkTestAudioFilePath = string.Empty;
    private int _trunkTestToneFrequency = 1000;
    private string _trunkTestStatus = string.Empty;
    private int _trunkTestPauseBetweenCalls = 0; // Pause in seconds between each call

    private int _trunkTestCallDurationSeconds = 30;

    // Extensions Tab - outbound dial
    private string _extensionDialDestination = string.Empty;
    
    // SIP Message Capture
    private bool _isSIPCaptureRunning = false;
    private int _sipMessageCount = 0;
    private string _sipMessagesText = string.Empty;
    private string _sipCaptureStatus = "Stopped";
    private string _sipCaptureStats = string.Empty;
    private string _sipMessageFilter = string.Empty;
    private string _allSIPMessagesText = string.Empty; // Store all messages for filtering
    
    // Real-time Test Statistics
    private int _activeTests = 0;
    private int _totalCallsAttempted = 0;
    private int _totalCallsConnected = 0;
    private int _totalCallsFailed = 0;
    private int _activeCalls = 0;
    private double _testProgress = 0.0;
    private TimeSpan _elapsedTime = TimeSpan.Zero;
    private DateTime? _testStartTime;
    
    // Test Scheduling
    private ObservableCollection<TestSchedule> _testSchedules = new();
    
    public TestType SelectedTestType
    {
        get => _selectedTestType;
        set
        {
            if (SetProperty(ref _selectedTestType, value))
            {
                // Update visibility properties when test type changes
                OnPropertyChanged(nameof(ShowSipTrunkingConfig));
                OnPropertyChanged(nameof(ShowLoadParameters));
                OnPropertyChanged(nameof(ShowPlatformSelection));
                OnPropertyChanged(nameof(ShowPrivateWireConfig));
                OnPropertyChanged(nameof(ShowVoiceRecordingConfig));
                OnPropertyChanged(nameof(ShowSipRegistrationStressConfig));
                OnPropertyChanged(nameof(ShowCodecConfiguration));
                OnPropertyChanged(nameof(ShowSignallingTests));
                OnPropertyChanged(nameof(ShowCallPattern));
                OnPropertyChanged(nameof(ShowSipConfigForTrunk));
                OnPropertyChanged(nameof(ShowAudioPlaybackForTrunk));
                
                // For Voice Recording test, force CUCM platform and enable audio playback
                if (value == TestType.VoiceRecordingSystemTest)
                {
                    SelectedPlatform = "Cisco CUCM";
                    EnableAudioPlayback = true;
                }
            }
        }
    }
    
    // Visibility properties for configuration sections
    public bool ShowSipTrunkingConfig => _selectedTestType == TestType.SipPstnTrunkToSbc && !ShowTrunkTest;
    public bool ShowLoadParameters => _selectedTestType != TestType.PrivateWireTest && _selectedTestType != TestType.VoiceRecordingSystemTest && !ShowTrunkTest;
    public bool ShowPlatformSelection => _selectedTestType != TestType.SipPstnTrunkToSbc && _selectedTestType != TestType.VoiceRecordingSystemTest && !ShowTrunkTest;
    public bool ShowPrivateWireConfig => _selectedTestType == TestType.PrivateWireTest;
    public bool ShowVoiceRecordingConfig => _selectedTestType == TestType.VoiceRecordingSystemTest;
    public bool ShowSipRegistrationStressConfig => _selectedTestType == TestType.SipRegistrationStressTest;
    public bool ShowCodecConfiguration => (_selectedTestType == TestType.SipPstnTrunkToSbc || 
                                          _selectedTestType == TestType.ExtensionLoadTestToPbx ||
                                          _selectedTestType == TestType.PrivateWireTest) && !ShowTrunkTest;
    public bool ShowSignallingTests => _selectedTestType != TestType.VoiceRecordingSystemTest && !ShowTrunkTest;
    public bool ShowCallPattern => (_selectedTestType == TestType.SipPstnTrunkToSbc || _selectedTestType == TestType.ExtensionLoadTestToPbx) && !ShowTrunkTest;
    public bool ShowSipConfigForTrunk => false; // Removed - using Trunk Host/Port directly
    public bool ShowJabberClientMode => _selectedTestType == TestType.ExtensionLoadTestToPbx && SupportsRecording && !ShowTrunkTest;
    public bool ShowJabberJtapiConfig => _selectedTestType == TestType.ExtensionLoadTestToPbx && _enableJabberClientMode && SupportsRecording && !ShowTrunkTest;
    public bool ShowExtensionRecordingMethod => _selectedTestType == TestType.ExtensionLoadTestToPbx && SupportsRecording && !ShowTrunkTest;
    public bool ShowExtensionSiprecConfig => _selectedTestType == TestType.ExtensionLoadTestToPbx && _extensionRecordingMethod == "SIPREC" && SupportsRecording && !ShowTrunkTest;
    public bool ShowAudioPlaybackForTrunk => (_selectedTestType == TestType.SipPstnTrunkToSbc || _selectedTestType == TestType.ExtensionLoadTestToPbx) && !ShowTrunkTest;
    
    // New test type visibility properties for reorganized Testing tab
    public bool ShowTrunkTest => _selectedTestTypeString == "TrunkTest";
    public bool ShowExtensionTest => _selectedTestTypeString == "ExtensionTest";
    public bool ShowTrunkToExtensionTest => _selectedTestTypeString == "TrunkToExtensionTest";
    public bool ShowJtapiTest => _selectedTestTypeString == "JtapiTest";
    public bool ShowBtTest => _selectedTestTypeString == "BtTest";
    public bool ShowIpcTest => _selectedTestTypeString == "IpcTest";
    
    private string _selectedTestTypeString = "TrunkTest";

    public string TestSetupTitle => _selectedTestTypeString switch
    {
        "ExtensionTest" => "Extension load",
        "TrunkToExtensionTest" => "Trunk to extension",
        "JtapiTest" => "Recording",
        "PrivateWireTest" => "Private wires",
        "BtTest" => "BT",
        "IpcTest" => "IPC",
        _ => "Test setup"
    };

    public string TestSetupSummary => _selectedTestTypeString switch
    {
        "ExtensionTest" => "Extensions place calls through the platform you pick. Set the load, then the numbers.",
        "TrunkToExtensionTest" => "Calls leave a trunk and land on extensions. Set the load and the dial pattern.",
        "JtapiTest" => "Send recording calls the way a CUCM or an SBC would, into the destinations below.",
        "PrivateWireTest" => "ARD, MRD, and hoot. Set how the wires behave, then start the run.",
        "BtTest" => "Load calls through a BT trade SBC. Set the volume and the dial pattern.",
        "IpcTest" => "Load calls through IPC Unigy. Set the volume and the dial pattern.",
        _ => "Set the load for this run, then start it."
    };

    public string SelectedTestTypeString
    {
        get => _selectedTestTypeString;
        set
        {
            if (SetProperty(ref _selectedTestTypeString, value))
            {
                OnPropertyChanged(nameof(ShowTrunkTest));
                OnPropertyChanged(nameof(TestSetupTitle));
                OnPropertyChanged(nameof(TestSetupSummary));
                OnPropertyChanged(nameof(ShowExtensionTest));
                OnPropertyChanged(nameof(ShowTrunkToExtensionTest));
                OnPropertyChanged(nameof(ShowJtapiTest));
                OnPropertyChanged(nameof(ShowBtTest));
                OnPropertyChanged(nameof(ShowIpcTest));
            }
        }
    }
    
    // Check if current platform supports recording (SIPREC/BiB)
    // Only Cisco CUCM supports recording - BT, IPC, Zoom, Teams are load calling only
    public bool SupportsRecording => _selectedPlatform == "Cisco CUCM";
    
    // Check if current platform is load calling only (no recording support)
    public bool IsLoadCallingOnly => !SupportsRecording;
    
    // Private Wire Testing
    private PrivateWireViewModel _privateWireViewModel = new();
    private ManualPrivateWireViewModel _manualPrivateWireViewModel = new();
    private DashboardViewModel _dashboardViewModel = new();
    
    public PrivateWireViewModel PrivateWireViewModel
    {
        get => _privateWireViewModel;
        set => SetProperty(ref _privateWireViewModel, value);
    }
    
    public ManualPrivateWireViewModel ManualPrivateWireViewModel
    {
        get => _manualPrivateWireViewModel;
        set => SetProperty(ref _manualPrivateWireViewModel, value);
    }
    
    public DashboardViewModel DashboardViewModel
    {
        get => _dashboardViewModel;
        set => SetProperty(ref _dashboardViewModel, value);
    }
    
    // Audio device lists - populated from system
    private List<string> _availableMicrophones = new();
    private List<string> _availableSpeakers = new();
    
    public List<string> AvailableMicrophones
    {
        get
        {
            if (_availableMicrophones.Count == 0)
            {
                RefreshAudioDevices();
            }
            return _availableMicrophones;
        }
    }
    
    public List<string> AvailableSpeakers
    {
        get
        {
            if (_availableSpeakers.Count == 0)
            {
                RefreshAudioDevices();
            }
            return _availableSpeakers;
        }
    }
    
    private void RefreshAudioDevices()
    {
        try
        {
            _availableMicrophones = EnterpriseUC.LoadTest.GUI.Services.AudioDeviceService.GetMicrophones();
            _availableSpeakers = EnterpriseUC.LoadTest.GUI.Services.AudioDeviceService.GetSpeakers();
            OnPropertyChanged(nameof(AvailableMicrophones));
            OnPropertyChanged(nameof(AvailableSpeakers));
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error refreshing audio devices: {ex.Message}");
            _availableMicrophones = new List<string> { "Default Microphone" };
            _availableSpeakers = new List<string> { "Default Speaker" };
        }
    }

    public string TestName
    {
        get => _testName;
        set => SetProperty(ref _testName, value);
    }

    public string Description
    {
        get => _description;
        set => SetProperty(ref _description, value);
    }

    public string SipProxyHost
    {
        get => _sipProxyHost;
        set => SetProperty(ref _sipProxyHost, value);
    }

    public int SipProxyPort
    {
        get => _sipProxyPort;
        set => SetProperty(ref _sipProxyPort, value);
    }

    public string SipTransport
    {
        get => _sipTransport;
        set => SetProperty(ref _sipTransport, value);
    }

    public bool UseSrtp
    {
        get => _useSrtp;
        set => SetProperty(ref _useSrtp, value);
    }

    public int ConcurrentCalls
    {
        get => _concurrentCalls;
        set => SetProperty(ref _concurrentCalls, value);
    }

    public int CallsPerSecond
    {
        get => _callsPerSecond;
        set => SetProperty(ref _callsPerSecond, value);
    }

    public string TestDuration
    {
        get => _testDuration;
        set => SetProperty(ref _testDuration, value);
    }

    public string CallDuration
    {
        get => _callDuration;
        set => SetProperty(ref _callDuration, value);
    }

    public string SelectedPlatform
    {
        get => _selectedPlatform;
        set
        {
            if (SetProperty(ref _selectedPlatform, value))
            {
                // Update visibility when platform changes
                OnPropertyChanged(nameof(SupportsRecording));
                OnPropertyChanged(nameof(IsLoadCallingOnly));
                OnPropertyChanged(nameof(ShowJabberClientMode));
                OnPropertyChanged(nameof(ShowJabberJtapiConfig));
                OnPropertyChanged(nameof(ShowExtensionRecordingMethod));
                OnPropertyChanged(nameof(ShowExtensionSiprecConfig));
                
                // Reset recording method for platforms that don't support recording
                if (!SupportsRecording && _extensionRecordingMethod != "None")
                {
                    ExtensionRecordingMethod = "None";
                }
            }
        }
    }

    public string ExtensionSearchText
    {
        get => _extensionSearchText;
        set
        {
            if (SetProperty(ref _extensionSearchText, value))
            {
                FilterExtensions();
            }
        }
    }

    public ObservableCollection<SIPExtensionPool> ExtensionPools { get; } = new();
    public ObservableCollection<ExtensionViewModel> Extensions { get; } = new();
    public ObservableCollection<ExtensionViewModel> FilteredExtensions { get; } = new();
    public ObservableCollection<DealerboardLineViewModel> DealerboardLines { get; } = new();
    public ObservableCollection<DealerboardLineType> DealerboardAssignTypeOptions { get; } = new() { DealerboardLineType.Extension, DealerboardLineType.PrivateWire };
    public ObservableCollection<SiprecRecordingServerViewModel> SiprecRecordingServers { get; } = new();
    public ObservableCollection<SiprecRecordingServerViewModel> ExtensionSiprecServers { get; } = new();
    
    // Transport options for ComboBox
    public ObservableCollection<string> TrunkTransportOptions { get; } = new() { "UDP", "TCP", "TLS" };
    public ObservableCollection<AudioSource> AudioSourceOptions { get; } = new() { AudioSource.Extension, AudioSource.Trunk };
    
    // Application Logging
    private ObservableCollection<string> _applicationLogLines = new();
    private bool _logAutoRefresh = true;
    private string _logLevel = "All";
    
    public ObservableCollection<string> ApplicationLogLines
    {
        get => _applicationLogLines;
        set => SetProperty(ref _applicationLogLines, value);
    }
    
    public bool LogAutoRefresh
    {
        get => _logAutoRefresh;
        set => SetProperty(ref _logAutoRefresh, value);
    }
    
    public string LogLevel
    {
        get => _logLevel;
        set => SetProperty(ref _logLevel, value);
    }
    
    public void AddLogLine(string line)
    {
        Dispatcher.UIThread.Post(() =>
        {
            ApplicationLogLines.Add($"[{DateTime.Now:HH:mm:ss.fff}] {line}");
            
            // Keep only last 1000 lines to prevent memory issues
            if (ApplicationLogLines.Count > 1000)
            {
                ApplicationLogLines.RemoveAt(0);
            }
        });
    }
    
    public void ClearLogLines()
    {
        Dispatcher.UIThread.Post(() =>
        {
            ApplicationLogLines.Clear();
        });
    }
    
    public void AddSiprecRecordingServer()
    {
        var server = new SiprecRecordingServerViewModel
        {
            Name = $"Recording Server {SiprecRecordingServers.Count + 1}",
            Host = "recording.example.com",
            Port = 5060
        };
        SiprecRecordingServers.Add(server);
        OnPropertyChanged(nameof(HasNoSiprecServers));
    }
    
    public void RemoveSiprecRecordingServer(SiprecRecordingServerViewModel server)
    {
        SiprecRecordingServers.Remove(server);
        OnPropertyChanged(nameof(HasNoSiprecServers));
    }
    
    public bool HasNoSiprecServers => SiprecRecordingServers.Count == 0;

    public SIPExtensionPool? SelectedExtensionPool
    {
        get => _selectedExtensionPool;
        set
        {
            if (SetProperty(ref _selectedExtensionPool, value))
            {
                if (value != null)
                {
                    LoadExtensionsFromPool(value);
                }
                OnPropertyChanged(nameof(HasSelectedExtensionPool));
                OnPropertyChanged(nameof(ShowNoExtensionPoolWarning));
            }
        }
    }
    
    public bool HasSelectedExtensionPool => _selectedExtensionPool != null;
    public bool ShowNoExtensionPoolWarning => _selectedExtensionPool == null;

    public ExtensionViewModel? SelectedExtension
    {
        get => _selectedExtension;
        set => SetProperty(ref _selectedExtension, value);
    }

    public DealerboardLineViewModel? SelectedDealerboardLine
    {
        get => _selectedDealerboardLine;
        set => SetProperty(ref _selectedDealerboardLine, value);
    }

    public DealerboardLineType DealerboardAssignType
    {
        get => _dealerboardAssignType;
        set
        {
            if (SetProperty(ref _dealerboardAssignType, value))
            {
                OnPropertyChanged(nameof(IsDealerboardAssigningExtension));
                OnPropertyChanged(nameof(IsDealerboardAssigningPrivateWire));
            }
        }
    }

    public bool IsDealerboardAssigningExtension => DealerboardAssignType == DealerboardLineType.Extension;

    public bool IsDealerboardAssigningPrivateWire => DealerboardAssignType == DealerboardLineType.PrivateWire;

    public ExtensionViewModel? SelectedDealerboardAssignExtension
    {
        get => _selectedDealerboardAssignExtension;
        set => SetProperty(ref _selectedDealerboardAssignExtension, value);
    }

    public ManualPrivateWireLineViewModel? SelectedDealerboardAssignPrivateWire
    {
        get => _selectedDealerboardAssignPrivateWire;
        set => SetProperty(ref _selectedDealerboardAssignPrivateWire, value);
    }

    public string ExtensionCallAudioFile
    {
        get => _extensionCallAudioFile;
        set => SetProperty(ref _extensionCallAudioFile, value);
    }

    public bool ExtensionCallPlayTone
    {
        get => _extensionCallPlayTone;
        set => SetProperty(ref _extensionCallPlayTone, value);
    }

    public int ExtensionCallToneFrequency
    {
        get => _extensionCallToneFrequency;
        set => SetProperty(ref _extensionCallToneFrequency, value);
    }

    public bool ExtensionMonitorAudio
    {
        get => _extensionMonitorAudio;
        set => SetProperty(ref _extensionMonitorAudio, value);
    }
    
    /// <summary>
    /// Selected extension pool for Connections tab (separate from Extensions tab selection)
    /// </summary>
    public SIPExtensionPool? SelectedExtensionPoolForConnection
    {
        get => _selectedExtensionPoolForConnection;
        set => SetProperty(ref _selectedExtensionPoolForConnection, value);
    }

    /// <summary>
    /// Loads saved Voice Recording test settings (destinations, source IP, extensions…) at start-up from
    /// %APPDATA%/SIPSurge/recording-test.json, or recording-test.json next to the program.
    /// </summary>
    /// <summary>True when saved settings chose a test: the window opens on the Testing tab with that test selected.</summary>
    public bool StartOnTestingTab { get; private set; }

    private void LoadRecordingTestSettings()
    {
        var candidates = new[]
        {
            System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "SIPSurge", "recording-test.json"),
            System.IO.Path.Combine(AppContext.BaseDirectory, "recording-test.json"),
        };
        var file = candidates.FirstOrDefault(System.IO.File.Exists);
        if (file == null) return;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(System.IO.File.ReadAllText(file));
            var r = doc.RootElement;
            string? Str(string name) => r.TryGetProperty(name, out var v) && v.ValueKind == System.Text.Json.JsonValueKind.String ? v.GetString() : null;
            int? Int(string name) => r.TryGetProperty(name, out var v) && v.ValueKind == System.Text.Json.JsonValueKind.Number ? v.GetInt32() : null;

            if (r.TryGetProperty("destinations", out var dests) && dests.ValueKind == System.Text.Json.JsonValueKind.Array)
            {
                SiprecRecordingServers.Clear();
                foreach (var d in dests.EnumerateArray())
                {
                    SiprecRecordingServers.Add(new SiprecRecordingServerViewModel
                    {
                        Name = d.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "",
                        Host = d.TryGetProperty("host", out var h) ? h.GetString() ?? "" : "",
                        Port = d.TryGetProperty("port", out var p) ? p.GetInt32() : 5060,
                        Protocol = (d.TryGetProperty("protocol", out var pr) ? pr.GetString() : null)?.ToUpperInvariant() ?? "UDP",
                    });
                }
                OnPropertyChanged(nameof(HasNoSiprecServers));
            }
            if (Str("recordingMethod") is { } method) RecordingMethod = method;
            if (Str("localIp") is { } ip) RecordingLocalIp = ip;
            if (Str("ciscoClusterId") is { } cluster) CiscoClusterId = cluster;
            if (Int("totalCalls") is { } total) VoiceRecordingTotalCalls = total;
            if (Int("concurrentCalls") is { } conc) VoiceRecordingConcurrentCalls = conc;
            if (Str("callDuration") is { } dur && TimeSpan.TryParse(dur, out _)) CallDuration = dur;
            if (Str("audioFile") is { } audio && System.IO.File.Exists(audio)) AudioFilePath = audio;

            if (r.TryGetProperty("extensionPool", out var ep) && ep.ValueKind == System.Text.Json.JsonValueKind.Object)
            {
                var pool = new SIPExtensionPool
                {
                    PoolName = ep.TryGetProperty("name", out var pn) ? pn.GetString() ?? "Recording test" : "Recording test",
                    BaseExtension = ep.TryGetProperty("baseExtension", out var be) ? be.GetString() ?? "1000" : "1000",
                    ExtensionCount = ep.TryGetProperty("count", out var ec) ? ec.GetInt32() : 10,
                    Domain = ep.TryGetProperty("domain", out var dm) ? dm.GetString() ?? "recording.test" : "recording.test",
                    AutoRegister = false,
                };
                var existing = ExtensionPools.FirstOrDefault(x => x.PoolName == pool.PoolName);
                if (existing != null) ExtensionPools.Remove(existing);
                ExtensionPools.Add(pool);
                SelectedExtensionPool = pool;
                VoiceRecordingExtensionCount = pool.ExtensionCount;
            }
            if (Str("testType") is { } tt && Enum.TryParse<TestType>(tt, true, out var testType))
            {
                SelectedTestType = testType;
                // the Testing tab shows panels by its button selection; the recording test is button 4
                if (testType == TestType.VoiceRecordingSystemTest) SelectedTestTypeString = "JtapiTest";
                StartOnTestingTab = true;
            }
            WriteToLog($"Recording test settings loaded from {file}");
        }
        catch (Exception ex)
        {
            WriteToLog($"Could not load recording test settings from {file}: {ex.Message}");
        }
    }

    public MainWindowViewModel()
    {
        try
        {
            WriteToLog("Initializing MainWindowViewModel...");
            // Initialize with sample data
            InitializeSampleData();

            InitializeDealerboardLines();
            LoadRecordingTestSettings();
            WriteToLog("MainWindowViewModel initialized successfully");
        }
        catch (Exception ex)
        {
            var errorMsg = $"Error initializing MainWindowViewModel: {ex.Message}";
            var stackTrace = $"Stack trace: {ex.StackTrace}";
            
            System.Diagnostics.Debug.WriteLine(errorMsg);
            System.Diagnostics.Debug.WriteLine(stackTrace);
            WriteToLog(errorMsg);
            WriteToLog(stackTrace);
            
            if (ex.InnerException != null)
            {
                var inner = $"Inner exception: {ex.InnerException.Message}\r\nInner stack trace: {ex.InnerException.StackTrace}";
                System.Diagnostics.Debug.WriteLine(inner);
                WriteToLog(inner);
            }
            
            // Continue with empty state rather than crashing
        }
    }

    private void InitializeSampleData()
    {
        try
        {
            WriteToLog("Initializing sample data...");
            // No default extension pools - user will create their own
            WriteToLog("Sample data initialized successfully");
        }
        catch (Exception ex)
        {
            var errorMsg = $"Error in InitializeSampleData: {ex.Message}";
            var stackTrace = $"Stack trace: {ex.StackTrace}";
            
            System.Diagnostics.Debug.WriteLine(errorMsg);
            System.Diagnostics.Debug.WriteLine(stackTrace);
            WriteToLog(errorMsg);
            WriteToLog(stackTrace);
            
            throw; // Re-throw to be caught by constructor
        }
    }

    private void LoadExtensionsFromPool(SIPExtensionPool pool)
    {
        try
        {
            if (pool == null)
            {
                System.Diagnostics.Debug.WriteLine("Warning: LoadExtensionsFromPool called with null pool");
                Extensions.Clear();
                FilteredExtensions.Clear();
                return;
            }

            Extensions.Clear();
            FilteredExtensions.Clear();

            // Safely parse the base extension number
            if (string.IsNullOrWhiteSpace(pool.BaseExtension) || !int.TryParse(pool.BaseExtension, out var baseNum))
            {
                // If parsing fails, use default value and log
                var warning = $"Warning: Could not parse BaseExtension '{pool.BaseExtension}', using default 1000";
                System.Diagnostics.Debug.WriteLine(warning);
                WriteToLog(warning);
                baseNum = 1000;
            }

            // Limit extension count to prevent UI performance issues
            var maxExtensions = Math.Min(pool.ExtensionCount, 10000);
            
            // Use default domain if empty
            var domain = string.IsNullOrWhiteSpace(pool.Domain) ? "example.com" : pool.Domain;
            
            for (int i = 0; i < maxExtensions; i++)
            {
                var ext = (baseNum + i).ToString();
                // Get credentials for this extension from the pool
                var credentials = pool.GetExtensionCredentials(i);
                
                var extension = new ExtensionViewModel
                {
                    ExtensionNumber = ext,
                    Uri = $"sip:{ext}@{domain}",
                    Status = "Not Registered",
                    Index = i,
                    Username = credentials.Username,
                    Password = credentials.Password
                };
                Extensions.Add(extension);
            }

            FilterExtensions();
        }
        catch (Exception ex)
        {
            var errorMsg = $"Error loading extensions from pool: {ex.Message}";
            var stackTrace = $"Stack trace: {ex.StackTrace}";
            
            System.Diagnostics.Debug.WriteLine(errorMsg);
            System.Diagnostics.Debug.WriteLine(stackTrace);
            WriteToLog(errorMsg);
            WriteToLog(stackTrace);
            
            if (ex.InnerException != null)
            {
                var inner = $"Inner exception: {ex.InnerException.Message}\r\nInner stack trace: {ex.InnerException.StackTrace}";
                System.Diagnostics.Debug.WriteLine(inner);
                WriteToLog(inner);
            }
        }
    }
    
    /// <summary>
    /// Sync credentials from ExtensionViewModel list back to the pool's ExtensionCredentials dictionary
    /// This allows individual credential editing in the UI to be saved to the pool
    /// </summary>
    public void SyncExtensionCredentialsToPool()
    {
        if (_selectedExtensionPool == null)
            return;
        
        // Switch pool to Individual mode if not already
        if (_selectedExtensionPool.CredentialMode != "Individual")
        {
            _selectedExtensionPool.CredentialMode = "Individual";
            _selectedExtensionPool.ExtensionCredentials.Clear();
        }
        
        // Update pool credentials from view models
        foreach (var ext in Extensions)
        {
            if (!string.IsNullOrWhiteSpace(ext.ExtensionNumber))
            {
                _selectedExtensionPool.ExtensionCredentials[ext.ExtensionNumber] = new ExtensionCredentials
                {
                    Username = ext.Username,
                    Password = ext.Password
                };
            }
        }
    }

    private void FilterExtensions()
    {
        FilteredExtensions.Clear();
        
        if (string.IsNullOrWhiteSpace(ExtensionSearchText))
        {
            foreach (var ext in Extensions)
            {
                FilteredExtensions.Add(ext);
            }
        }
        else
        {
            var searchLower = ExtensionSearchText.ToLowerInvariant();
            foreach (var ext in Extensions)
            {
                if (ext.ExtensionNumber.Contains(searchLower, StringComparison.OrdinalIgnoreCase) ||
                    ext.Uri.Contains(searchLower, StringComparison.OrdinalIgnoreCase))
                {
                    FilteredExtensions.Add(ext);
                }
            }
        }
    }

    public void AddExtensionPool(string poolName, string baseExtension, int extensionCount, string domain)
    {
        var newPool = new SIPExtensionPool
        {
            PoolName = poolName,
            BaseExtension = baseExtension,
            ExtensionCount = extensionCount,
            Domain = domain,
            AutoRegister = true,
            CredentialMode = ExtensionCredentialMode,
            UsernamePattern = ExtensionUsernamePattern,
            PasswordPattern = ExtensionPasswordPattern
        };
        ExtensionPools.Add(newPool);
        SelectedExtensionPool = newPool; // Automatically select the new pool
    }

    public void UpdateExtensionPool(
        SIPExtensionPool pool,
        string poolName,
        string baseExtension,
        int extensionCount,
        string domain,
        string usernamePattern,
        string passwordPattern)
    {
        var patternsChanged = pool.UsernamePattern != usernamePattern || pool.PasswordPattern != passwordPattern;
        var listChanged = pool.BaseExtension != baseExtension
            || pool.ExtensionCount != extensionCount
            || pool.Domain != domain
            || patternsChanged;

        pool.PoolName = poolName;
        pool.BaseExtension = baseExtension;
        pool.ExtensionCount = extensionCount;
        pool.Domain = domain;
        pool.UsernamePattern = string.IsNullOrWhiteSpace(usernamePattern) ? "{extension}" : usernamePattern;
        pool.PasswordPattern = passwordPattern ?? string.Empty;
        if (patternsChanged)
            pool.CredentialMode = "Pattern";

        if (listChanged)
            LoadExtensionsFromPool(pool);

        var index = ExtensionPools.IndexOf(pool);
        if (index >= 0)
            ExtensionPools[index] = pool;

        OnPropertyChanged(nameof(SelectedExtensionPool));
    }
    
    public void RemoveExtensionPool(SIPExtensionPool pool)
    {
        if (pool == SelectedExtensionPool)
        {
            SelectedExtensionPool = null;
        }
        ExtensionPools.Remove(pool);
    }

    // SIP Trunking Properties
    public bool EnableTrunking
    {
        get => _enableTrunking;
        set => SetProperty(ref _enableTrunking, value);
    }

    public string TrunkAlias
    {
        get => _trunkAlias;
        set => SetProperty(ref _trunkAlias, value);
    }

    public string TrunkName
    {
        get => _trunkName;
        set => SetProperty(ref _trunkName, value);
    }

    public string TrunkHost
    {
        get => _trunkHost;
        set => SetProperty(ref _trunkHost, value);
    }

    public int TrunkPort
    {
        get => _trunkPort;
        set => SetProperty(ref _trunkPort, value);
    }

    public string TrunkTransport
    {
        get
        {
            // Return stored value, but ensure it's a valid transport string
            var value = _trunkTransport ?? "UDP";
            // If somehow we got a ComboBoxItem string representation, try to extract
            if (value.Contains("ComboBoxItem") || value == "Avalonia.Controls.ComboBoxItem")
            {
                // Reset to default if corrupted
                _trunkTransport = "UDP";
                return "UDP";
            }
            return value;
        }
        set
        {
            // Extract string value if ComboBoxItem object is passed
            var stringValue = ExtractStringFromComboBoxItem(value);
            // Validate it's a valid transport
            if (string.IsNullOrWhiteSpace(stringValue) || 
                (!stringValue.Equals("UDP", StringComparison.OrdinalIgnoreCase) &&
                 !stringValue.Equals("TCP", StringComparison.OrdinalIgnoreCase) &&
                 !stringValue.Equals("TLS", StringComparison.OrdinalIgnoreCase)))
            {
                // If extraction failed or invalid, default to UDP
                stringValue = "UDP";
            }
            SetProperty(ref _trunkTransport, stringValue);
        }
    }
    
    /// <summary>
    /// Extract string value from ComboBoxItem or return string as-is
    /// </summary>
    private string ExtractStringFromComboBoxItem(object? value)
    {
        if (value == null)
            return string.Empty;
            
        // If it's already a string, return it
        if (value is string str)
            return str;
            
        // If it's a ComboBoxItem (from Avalonia), extract the Content
        var valueType = value.GetType();
        if (valueType.Name == "ComboBoxItem")
        {
            try
            {
                var contentProperty = valueType.GetProperty("Content");
                if (contentProperty != null)
                {
                    var content = contentProperty.GetValue(value);
                    return content?.ToString() ?? string.Empty;
                }
            }
            catch
            {
                // Fall through to ToString()
            }
        }
        
        // Fallback to ToString()
        return value.ToString() ?? string.Empty;
    }

    public string TrunkUsername
    {
        get => _trunkUsername;
        set => SetProperty(ref _trunkUsername, value);
    }

    public string TrunkPassword
    {
        get => _trunkPassword;
        set => SetProperty(ref _trunkPassword, value);
    }

    public string TrunkRealm
    {
        get => _trunkRealm;
        set => SetProperty(ref _trunkRealm, value);
    }

    public bool TrunkUseSrtp
    {
        get => _trunkUseSrtp;
        set => SetProperty(ref _trunkUseSrtp, value);
    }

    public bool TrunkRegisterTrunk
    {
        get => _trunkRegisterTrunk;
        set => SetProperty(ref _trunkRegisterTrunk, value);
    }

    public bool TrunkAutoAcceptIncomingCalls
    {
        get => _trunkAutoAcceptIncomingCalls;
        set => SetProperty(ref _trunkAutoAcceptIncomingCalls, value);
    }

    public bool TrunkAcceptIncomingTrunkConnections
    {
        get => _trunkAcceptIncomingTrunkConnections;
        set => SetProperty(ref _trunkAcceptIncomingTrunkConnections, value);
    }

    public int TrunkListenPort
    {
        get => _trunkListenPort;
        set => SetProperty(ref _trunkListenPort, value);
    }

    public string TrunkListenTransport
    {
        get
        {
            // Return stored value, but ensure it's a valid transport string
            var value = _trunkListenTransport ?? "UDP";
            // If somehow we got a ComboBoxItem string representation, try to extract
            if (value.Contains("ComboBoxItem") || value == "Avalonia.Controls.ComboBoxItem")
            {
                // Reset to default if corrupted
                _trunkListenTransport = "UDP";
                return "UDP";
            }
            return value;
        }
        set
        {
            // Extract string value if ComboBoxItem object is passed
            var stringValue = ExtractStringFromComboBoxItem(value);
            // Validate it's a valid transport
            if (string.IsNullOrWhiteSpace(stringValue) || 
                (!stringValue.Equals("UDP", StringComparison.OrdinalIgnoreCase) &&
                 !stringValue.Equals("TCP", StringComparison.OrdinalIgnoreCase) &&
                 !stringValue.Equals("TLS", StringComparison.OrdinalIgnoreCase)))
            {
                // If extraction failed or invalid, default to UDP
                stringValue = "UDP";
            }
            SetProperty(ref _trunkListenTransport, stringValue);
        }
    }

    public bool TrunkAutoAcceptIncomingTrunkRegistrations
    {
        get => _trunkAutoAcceptIncomingTrunkRegistrations;
        set => SetProperty(ref _trunkAutoAcceptIncomingTrunkRegistrations, value);
    }

    public int TrunkRegistrationInterval
    {
        get => _trunkRegistrationInterval;
        set => SetProperty(ref _trunkRegistrationInterval, value);
    }

    public int TrunkMaxConcurrentCalls
    {
        get => _trunkMaxConcurrentCalls;
        set => SetProperty(ref _trunkMaxConcurrentCalls, value);
    }

    // Advanced SIP Trunk Configuration Properties
    public string TrunkUserAgent
    {
        get => _trunkUserAgent;
        set => SetProperty(ref _trunkUserAgent, value);
    }

    public string? TrunkRouteHeader
    {
        get => _trunkRouteHeader;
        set => SetProperty(ref _trunkRouteHeader, value);
    }

    public string? TrunkRecordRouteHeader
    {
        get => _trunkRecordRouteHeader;
        set => SetProperty(ref _trunkRecordRouteHeader, value);
    }

    public string? TrunkViaHeader
    {
        get => _trunkViaHeader;
        set => SetProperty(ref _trunkViaHeader, value);
    }

    public string? TrunkLocalIP
    {
        get => _trunkLocalIP;
        set => SetProperty(ref _trunkLocalIP, value);
    }

    public int? TrunkLocalPort
    {
        get => _trunkLocalPort;
        set => SetProperty(ref _trunkLocalPort, value);
    }

    public bool TrunkEnableNATTraversal
    {
        get => _trunkEnableNATTraversal;
        set => SetProperty(ref _trunkEnableNATTraversal, value);
    }

    public string? TrunkPublicIP
    {
        get => _trunkPublicIP;
        set => SetProperty(ref _trunkPublicIP, value);
    }

    public string? TrunkSTUNServerHost
    {
        get => _trunkSTUNServerHost;
        set => SetProperty(ref _trunkSTUNServerHost, value);
    }

    public int TrunkSTUNServerPort
    {
        get => _trunkSTUNServerPort;
        set => SetProperty(ref _trunkSTUNServerPort, value);
    }

    public bool TrunkUseSTUN
    {
        get => _trunkUseSTUN;
        set => SetProperty(ref _trunkUseSTUN, value);
    }

    public int TrunkRtpPortMin
    {
        get => _trunkRtpPortMin;
        set => SetProperty(ref _trunkRtpPortMin, value);
    }

    public int TrunkRtpPortMax
    {
        get => _trunkRtpPortMax;
        set => SetProperty(ref _trunkRtpPortMax, value);
    }

    public bool TrunkEnableRtpEcho
    {
        get => _trunkEnableRtpEcho;
        set => SetProperty(ref _trunkEnableRtpEcho, value);
    }

    public string? TrunkCallIdPrefix
    {
        get => _trunkCallIdPrefix;
        set => SetProperty(ref _trunkCallIdPrefix, value);
    }

    public bool TrunkUseRandomCallId
    {
        get => _trunkUseRandomCallId;
        set => SetProperty(ref _trunkUseRandomCallId, value);
    }

    // Private Wire Properties
    public bool EnablePrivateWire
    {
        get => _enablePrivateWire;
        set => SetProperty(ref _enablePrivateWire, value);
    }

    public string PrivateWireType
    {
        get => _privateWireType;
        set => SetProperty(ref _privateWireType, value);
    }

    public string WireHost
    {
        get => _wireHost;
        set => SetProperty(ref _wireHost, value);
    }

    public int WirePort
    {
        get => _wirePort;
        set => SetProperty(ref _wirePort, value);
    }

    public string DestinationUri
    {
        get => _destinationUri;
        set => SetProperty(ref _destinationUri, value);
    }
    
    // Private Wire SBC Configuration Properties
    public string PrivateWireSbcHost
    {
        get => _privateWireSbcHost;
        set => SetProperty(ref _privateWireSbcHost, value);
    }
    
    public int PrivateWireSbcPort
    {
        get => _privateWireSbcPort;
        set => SetProperty(ref _privateWireSbcPort, value);
    }
    
    public string PrivateWireSbcTransport
    {
        get => _privateWireSbcTransport;
        set => SetProperty(ref _privateWireSbcTransport, value);
    }
    
    public bool PrivateWireUseSrtp
    {
        get => _privateWireUseSrtp;
        set => SetProperty(ref _privateWireUseSrtp, value);
    }
    
    public string PrivateWireSbcUsername
    {
        get => _privateWireSbcUsername;
        set => SetProperty(ref _privateWireSbcUsername, value);
    }
    
    public string PrivateWireSbcPassword
    {
        get => _privateWireSbcPassword;
        set => SetProperty(ref _privateWireSbcPassword, value);
    }
    
    public string PrivateWireSbcRealm
    {
        get => _privateWireSbcRealm;
        set => SetProperty(ref _privateWireSbcRealm, value);
    }
    
    // SIP Registration Stress Test Properties
    public int RegistrationStressExtensionCount
    {
        get => _registrationStressExtensionCount;
        set => SetProperty(ref _registrationStressExtensionCount, value);
    }
    
    public int RegistrationStressRegistrationsPerSecond
    {
        get => _registrationStressRegistrationsPerSecond;
        set => SetProperty(ref _registrationStressRegistrationsPerSecond, value);
    }
    
    public string RegistrationStressRefreshInterval
    {
        get => _registrationStressRefreshInterval;
        set => SetProperty(ref _registrationStressRefreshInterval, value);
    }
    
    public int RegistrationStressCycles
    {
        get => _registrationStressCycles;
        set => SetProperty(ref _registrationStressCycles, value);
    }
    
    public string RegistrationStressCycleDelay
    {
        get => _registrationStressCycleDelay;
        set => SetProperty(ref _registrationStressCycleDelay, value);
    }
    
    public string RegistrationStressTestDuration
    {
        get => _registrationStressTestDuration;
        set => SetProperty(ref _registrationStressTestDuration, value);
    }
    
    public bool RegistrationStressUnregisterAtEnd
    {
        get => _registrationStressUnregisterAtEnd;
        set => SetProperty(ref _registrationStressUnregisterAtEnd, value);
    }
    
    public string RegistrationStressRegistrarHost
    {
        get => _registrationStressRegistrarHost;
        set => SetProperty(ref _registrationStressRegistrarHost, value);
    }
    
    public int RegistrationStressRegistrarPort
    {
        get => _registrationStressRegistrarPort;
        set => SetProperty(ref _registrationStressRegistrarPort, value);
    }
    
    public string RegistrationStressTransport
    {
        get => _registrationStressTransport;
        set => SetProperty(ref _registrationStressTransport, value);
    }
    
    public string RegistrationStressDomain
    {
        get => _registrationStressDomain;
        set => SetProperty(ref _registrationStressDomain, value);
    }
    
    public string RegistrationStressExtensionPrefix
    {
        get => _registrationStressExtensionPrefix;
        set => SetProperty(ref _registrationStressExtensionPrefix, value);
    }
    
    public string? RegistrationStressUsername
    {
        get => _registrationStressUsername;
        set => SetProperty(ref _registrationStressUsername, value);
    }
    
    public string? RegistrationStressPassword
    {
        get => _registrationStressPassword;
        set => SetProperty(ref _registrationStressPassword, value);
    }
    
    public bool RegistrationStressUseAuthentication
    {
        get => _registrationStressUseAuthentication;
        set => SetProperty(ref _registrationStressUseAuthentication, value);
    }

    // Audio Configuration Properties
    public bool EnableAudioPlayback
    {
        get => _enableAudioPlayback;
        set => SetProperty(ref _enableAudioPlayback, value);
    }

    public string? AudioFilePath
    {
        get => _audioFilePath;
        set
        {
            if (SetProperty(ref _audioFilePath, value))
            {
                OnPropertyChanged(nameof(HasAudioFile));
            }
        }
    }
    
    public bool HasAudioFile => !string.IsNullOrWhiteSpace(_audioFilePath);
    
    private AudioSource _playAudioFrom = AudioSource.Trunk; // Default to Trunk for outbound calls
    public AudioSource PlayAudioFrom
    {
        get => _playAudioFrom;
        set => SetProperty(ref _playAudioFrom, value);
    }
    
    // Call Pattern Properties
    public string FromNumbersText
    {
        get => _fromNumbersText;
        set => SetProperty(ref _fromNumbersText, value);
    }
    
    public string ToNumbersText
    {
        get => _toNumbersText;
        set => SetProperty(ref _toNumbersText, value);
    }
    
    public string CallDirection
    {
        get => _callDirection;
        set => SetProperty(ref _callDirection, value);
    }
    
    public bool GenerateTone
    {
        get => _generateTone;
        set => SetProperty(ref _generateTone, value);
    }
    
    public int ToneFrequency
    {
        get => _toneFrequency;
        set => SetProperty(ref _toneFrequency, value);
    }
    
    // Jabber Client Mode Properties
    public bool EnableJabberClientMode
    {
        get => _enableJabberClientMode;
        set
        {
            if (SetProperty(ref _enableJabberClientMode, value))
            {
                OnPropertyChanged(nameof(ShowJabberJtapiConfig));
            }
        }
    }
    
    public string JabberJtapiHost
    {
        get => _jabberJtapiHost;
        set => SetProperty(ref _jabberJtapiHost, value);
    }
    
    public int JabberJtapiPort
    {
        get => _jabberJtapiPort;
        set => SetProperty(ref _jabberJtapiPort, value);
    }
    
    public string JabberJtapiUsername
    {
        get => _jabberJtapiUsername;
        set => SetProperty(ref _jabberJtapiUsername, value);
    }
    
    public string JabberJtapiPassword
    {
        get => _jabberJtapiPassword;
        set => SetProperty(ref _jabberJtapiPassword, value);
    }
    
    public string JabberJtapiProtocol
    {
        get => _jabberJtapiProtocol;
        set => SetProperty(ref _jabberJtapiProtocol, value);
    }
    
    // Extension Load Test Recording Method
    public string ExtensionRecordingMethod
    {
        get => _extensionRecordingMethod;
        set
        {
            if (SetProperty(ref _extensionRecordingMethod, value))
            {
                OnPropertyChanged(nameof(ShowExtensionSiprecConfig));
                OnPropertyChanged(nameof(ShowJabberClientMode));
            }
        }
    }
    
    public void AddExtensionSiprecServer()
    {
        var server = new SiprecRecordingServerViewModel
        {
            Name = $"Recording Server {ExtensionSiprecServers.Count + 1}",
            Host = "recording.example.com",
            Port = 5060
        };
        ExtensionSiprecServers.Add(server);
        OnPropertyChanged(nameof(HasNoExtensionSiprecServers));
    }
    
    public void RemoveExtensionSiprecServer(SiprecRecordingServerViewModel server)
    {
        ExtensionSiprecServers.Remove(server);
        OnPropertyChanged(nameof(HasNoExtensionSiprecServers));
    }
    
    public bool HasNoExtensionSiprecServers => ExtensionSiprecServers.Count == 0;

    public int PlaybackLoops
    {
        get => _playbackLoops;
        set => SetProperty(ref _playbackLoops, value);
    }

    public bool LoopUntilDisconnect
    {
        get => _loopUntilDisconnect;
        set => SetProperty(ref _loopUntilDisconnect, value);
    }

    public bool EnableRecording
    {
        get => _enableRecording;
        set => SetProperty(ref _enableRecording, value);
    }

    public string? RecordingOutputPath
    {
        get => _recordingOutputPath;
        set => SetProperty(ref _recordingOutputPath, value);
    }

    // Voice Recording System Test Properties
    public object? RecordingMethod
    {
        get => _recordingMethod;
        set
        {
            // Extract string from ComboBoxItem or use string directly
            string stringValue = "BiB";
            if (value is string str)
            {
                stringValue = str;
            }
            else if (value != null)
            {
                // Try to get Content property if it's a ComboBoxItem
                var type = value.GetType();
                var contentProp = type.GetProperty("Content");
                if (contentProp != null)
                {
                    var content = contentProp.GetValue(value);
                    stringValue = content?.ToString() ?? value.ToString() ?? "BiB";
                }
                else
                {
                    stringValue = value.ToString() ?? "BiB";
                }
            }
            
            if (SetProperty(ref _recordingMethod, stringValue))
            {
                System.Diagnostics.Debug.WriteLine($"RecordingMethod changed to: {_recordingMethod}, ShowSiprecRecordingConfig: {ShowSiprecRecordingConfig}");
                OnPropertyChanged(nameof(ShowBibConfiguration));
                OnPropertyChanged(nameof(ShowSiprecConfiguration));
                OnPropertyChanged(nameof(ShowBtSiprecConfiguration));
                OnPropertyChanged(nameof(ShowBibRecordingConfig));
                OnPropertyChanged(nameof(ShowSiprecRecordingConfig));
                OnPropertyChanged(nameof(ShowSipConfigForRecording));
            }
        }
    }
    
    // Helper property to get RecordingMethod as string for dictionary operations
    private string RecordingMethodString => _recordingMethod;

    public bool ShowBibConfiguration => _recordingMethod == "BiB";
    public bool ShowSiprecConfiguration => _recordingMethod is "SIPREC" or "BT IPTrade SIPREC";
    public bool ShowBtSiprecConfiguration => _recordingMethod == "BT IPTrade SIPREC";
    public bool ShowBibRecordingConfig => _recordingMethod == "BiB";
    public bool ShowSiprecRecordingConfig => _recordingMethod is "SIPREC" or "BT IPTrade SIPREC";

    public bool BtMixedMode
    {
        get => _btMixedMode;
        set => SetProperty(ref _btMixedMode, value);
    }

    public string BtUserId
    {
        get => _btUserId;
        set => SetProperty(ref _btUserId, value);
    }

    public string BtTurretId
    {
        get => _btTurretId;
        set => SetProperty(ref _btTurretId, value);
    }
    public bool ShowSipConfigForRecording => false; // SIP Proxy is optional for BiB - can use peer-to-peer

    public bool UseDirectRecordingMode
    {
        get => _useDirectRecordingMode;
        set => SetProperty(ref _useDirectRecordingMode, value);
    }

    private string _recordingLocalIp = string.Empty;
    /// <summary>Local address the recording test sends SIP/RTP from (empty = automatic).</summary>
    public string RecordingLocalIp
    {
        get => _recordingLocalIp;
        set => SetProperty(ref _recordingLocalIp, value);
    }

    private string _ciscoClusterId = "StandAloneCluster";
    /// <summary>CUCM cluster ID sent in the Built-in-Bridge From-URI parameters.</summary>
    public string CiscoClusterId
    {
        get => _ciscoClusterId;
        set => SetProperty(ref _ciscoClusterId, value);
    }

    public string RecordingProvider
    {
        get => _recordingProvider;
        set => SetProperty(ref _recordingProvider, value);
    }

    public string RecordingServerHost
    {
        get => _recordingServerHost;
        set => SetProperty(ref _recordingServerHost, value);
    }

    public int RecordingServerPort
    {
        get => _recordingServerPort;
        set => SetProperty(ref _recordingServerPort, value);
    }

    public string RecordingUsername
    {
        get => _recordingUsername;
        set => SetProperty(ref _recordingUsername, value);
    }

    public string RecordingPassword
    {
        get => _recordingPassword;
        set => SetProperty(ref _recordingPassword, value);
    }

    // Test Execution Status
    public bool IsTestRunning
    {
        get => _isTestRunning;
        set => SetProperty(ref _isTestRunning, value);
    }

    private int _selectedPageIndex;
    public int SelectedPageIndex
    {
        get => _selectedPageIndex;
        set
        {
            if (SetProperty(ref _selectedPageIndex, value))
            {
                OnPropertyChanged(nameof(PageTitle));
                OnPropertyChanged(nameof(PageSubtitle));
            }
        }
    }

    public string PageTitle => _selectedPageIndex switch
    {
        0 => "Dashboard",
        1 => "Connections",
        2 => "Testing",
        3 => "Extensions",
        4 => "History",
        5 => "Monitoring",
        6 => "Private Wires",
        7 => "Terminal",
        8 => "Scheduling",
        9 => "Reporting",
        10 => "Settings",
        11 => "SIP Client",
        _ => "SIPUrge"
    };

    public string PageSubtitle => _selectedPageIndex switch
    {
        0 => "Live call totals and connection health",
        1 => "Trunks, extensions, and recording endpoints",
        2 => "Choose a test and run it",
        3 => "Extension pools and registration",
        4 => "Completed test runs",
        5 => "Calls in progress",
        6 => "Private wire lines",
        7 => "SIP message capture",
        8 => "Tests that run on a schedule",
        9 => "Export captured signalling",
        10 => "Log level for this session",
        11 => "Dealerboard, dial pad, and line monitor",
        _ => "SIP load testing"
    };
    
    // Quick Test Call Properties
    public string TestCallNumber
    {
        get => _testCallNumber;
        set => SetProperty(ref _testCallNumber, value);
    }
    
    public string TestCallStatus
    {
        get => _testCallStatus;
        set => SetProperty(ref _testCallStatus, value);
    }
    
    public TrunkStatus? SelectedTrunkForTestCall
    {
        get => _selectedTrunkForTestCall;
        set => SetProperty(ref _selectedTrunkForTestCall, value);
    }

    public TrunkStatus? SelectedTrunkForLoadTest
    {
        get => _selectedTrunkForLoadTest;
        set => SetProperty(ref _selectedTrunkForLoadTest, value);
    }
    
    // Trunk Test Configuration Properties
    public TrunkStatus? SelectedTrunkForTest
    {
        get => _selectedTrunkForTest;
        set => SetProperty(ref _selectedTrunkForTest, value);
    }
    
    public int TrunkTestTotalCalls
    {
        get => _trunkTestTotalCalls;
        set => SetProperty(ref _trunkTestTotalCalls, value);
    }
    
    public int TrunkTestConcurrentCalls
    {
        get => _trunkTestConcurrentCalls;
        set => SetProperty(ref _trunkTestConcurrentCalls, value);
    }
    
    public string TrunkTestDestinationNumbers
    {
        get => _trunkTestDestinationNumbers;
        set => SetProperty(ref _trunkTestDestinationNumbers, value);
    }
    
    public string TrunkTestAudioSource
    {
        get => _trunkTestAudioSource;
        set => SetProperty(ref _trunkTestAudioSource, value);
    }
    
    public string TrunkTestAudioFilePath
    {
        get => _trunkTestAudioFilePath;
        set => SetProperty(ref _trunkTestAudioFilePath, value);
    }
    
    public int TrunkTestToneFrequency
    {
        get => _trunkTestToneFrequency;
        set => SetProperty(ref _trunkTestToneFrequency, value);
    }
    
    public string TrunkTestStatus
    {
        get => _trunkTestStatus;
        set => SetProperty(ref _trunkTestStatus, value);
    }
    
    public int TrunkTestPauseBetweenCalls
    {
        get => _trunkTestPauseBetweenCalls;
        set => SetProperty(ref _trunkTestPauseBetweenCalls, value);
    }

    public int TrunkTestCallDurationSeconds
    {
        get => _trunkTestCallDurationSeconds;
        set => SetProperty(ref _trunkTestCallDurationSeconds, value);
    }

    public string ExtensionDialDestination
    {
        get => _extensionDialDestination;
        set => SetProperty(ref _extensionDialDestination, value);
    }

    // SIP Message Capture Properties
    public bool IsSIPCaptureRunning
    {
        get => _isSIPCaptureRunning;
        set => SetProperty(ref _isSIPCaptureRunning, value);
    }
    
    public int SIPMessageCount
    {
        get => _sipMessageCount;
        set
        {
            if (SetProperty(ref _sipMessageCount, value))
            {
                OnPropertyChanged(nameof(HasSIPMessages));
            }
        }
    }
    
    public string SIPMessagesText
    {
        get => _sipMessagesText;
        set
        {
            if (SetProperty(ref _sipMessagesText, value))
            {
                // Store all messages for filtering
                _allSIPMessagesText = value;
                // Apply current filter if any
                if (!string.IsNullOrWhiteSpace(_sipMessageFilter))
                {
                    ApplySIPMessageFilter();
                }
            }
        }
    }
    
    public string SIPCaptureStatus
    {
        get => _sipCaptureStatus;
        set => SetProperty(ref _sipCaptureStatus, value);
    }
    
    public string SIPCaptureStats
    {
        get => _sipCaptureStats;
        set => SetProperty(ref _sipCaptureStats, value);
    }
    
    public bool HasSIPMessages => _sipMessageCount > 0;
    
    public string SIPCaptureStatusColorString => _isSIPCaptureRunning ? "Green" : "Gray";
    
    public string SIPMessageFilter
    {
        get => _sipMessageFilter;
        set
        {
            if (SetProperty(ref _sipMessageFilter, value))
            {
                ApplySIPMessageFilter();
            }
        }
    }
    
    private void ApplySIPMessageFilter()
    {
        if (string.IsNullOrWhiteSpace(_sipMessageFilter))
        {
            _sipMessagesText = _allSIPMessagesText;
        }
        else
        {
            var filter = _sipMessageFilter.ToLowerInvariant();
            var lines = _allSIPMessagesText.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
            var filteredLines = lines.Where(line => line.ToLowerInvariant().Contains(filter)).ToArray();
            _sipMessagesText = string.Join("\r\n", filteredLines);
        }
        OnPropertyChanged(nameof(SIPMessagesText));
    }

    public string TestStatus
    {
        get => _testStatus;
        set => SetProperty(ref _testStatus, value);
    }
    
    // Real-time Statistics Properties
    public int ActiveTests
    {
        get => _activeTests;
        set => SetProperty(ref _activeTests, value);
    }
    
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
    
    public string ElapsedTimeDisplay => $"{_elapsedTime:hh\\:mm\\:ss}";
    
    public double SuccessRate => _totalCallsAttempted > 0 
        ? (double)_totalCallsConnected / _totalCallsAttempted * 100.0 
        : 0.0;
    
    public void ResetTestStatistics()
    {
        TotalCallsAttempted = 0;
        TotalCallsConnected = 0;
        TotalCallsFailed = 0;
        ActiveCalls = 0;
        TestProgress = 0.0;
        ElapsedTime = TimeSpan.Zero;
        _testStartTime = null;
        
        // Reset dashboard statistics
        DashboardViewModel.TotalCallsAttempted = 0;
        DashboardViewModel.TotalCallsConnected = 0;
        DashboardViewModel.TotalCallsFailed = 0;
        DashboardViewModel.ActiveCalls = 0;
        DashboardViewModel.TestProgress = 0.0;
        DashboardViewModel.ElapsedTime = TimeSpan.Zero;
        DashboardViewModel.SuccessRate = 0.0;
        DashboardViewModel.ActiveTests = 0;
        DashboardViewModel.ClearData();
    }
    
    public void StartTestTimer()
    {
        _testStartTime = DateTime.Now;
    }
    
    public void UpdateElapsedTime()
    {
        if (_testStartTime.HasValue)
        {
            ElapsedTime = DateTime.Now - _testStartTime.Value;
            
            // Sync to dashboard
            DashboardViewModel.ElapsedTime = ElapsedTime;
            DashboardViewModel.TestProgress = TestProgress;
        }
    }
    
    /// <summary>
    /// Sync all test statistics to dashboard
    /// </summary>
    public void SyncStatisticsToDashboard()
    {
        DashboardViewModel.ActiveTests = ActiveTests;
        DashboardViewModel.TotalCallsAttempted = TotalCallsAttempted;
        DashboardViewModel.TotalCallsConnected = TotalCallsConnected;
        DashboardViewModel.TotalCallsFailed = TotalCallsFailed;
        DashboardViewModel.ActiveCalls = ActiveCalls;
        DashboardViewModel.TestProgress = TestProgress;
        DashboardViewModel.ElapsedTime = ElapsedTime;
        
        if (TotalCallsAttempted > 0)
        {
            DashboardViewModel.SuccessRate = (double)TotalCallsConnected / TotalCallsAttempted * 100.0;
        }
    }

    // JTAPI Connection (from simulated CUCM to voice recorder)
    public string JtapiHost
    {
        get => _jtapiHost;
        set => SetProperty(ref _jtapiHost, value);
    }

    public int JtapiPort
    {
        get => _jtapiPort;
        set => SetProperty(ref _jtapiPort, value);
    }

    public string JtapiUsername
    {
        get => _jtapiUsername;
        set => SetProperty(ref _jtapiUsername, value);
    }

    public string JtapiPassword
    {
        get => _jtapiPassword;
        set => SetProperty(ref _jtapiPassword, value);
    }
    
    public object? JtapiUseTls
    {
        get => _jtapiUseTls ? "TLS (Recommended)" : "TCP";
        set
        {
            // Extract boolean from ComboBoxItem or use string directly
            bool useTls = true;
            if (value is string str)
            {
                useTls = str.Contains("TLS", StringComparison.OrdinalIgnoreCase);
            }
            else if (value != null)
            {
                // Try to get Tag or Content property if it's a ComboBoxItem
                var type = value.GetType();
                var tagProp = type.GetProperty("Tag");
                if (tagProp != null)
                {
                    var tag = tagProp.GetValue(value);
                    if (tag is bool boolTag)
                    {
                        useTls = boolTag;
                    }
                    else if (tag is string tagStr)
                    {
                        useTls = tagStr == "true" || tagStr.Equals("True", StringComparison.OrdinalIgnoreCase);
                    }
                }
                else
                {
                    var contentProp = type.GetProperty("Content");
                    if (contentProp != null)
                    {
                        var content = contentProp.GetValue(value)?.ToString() ?? "";
                        useTls = content.Contains("TLS", StringComparison.OrdinalIgnoreCase);
                    }
                }
            }
            
            if (SetProperty(ref _jtapiUseTls, useTls))
            {
                OnPropertyChanged(nameof(JtapiUseTls));
            }
        }
    }

    // CUCM Cluster Configuration
    public string CucmClusterMode
    {
        get => _cucmClusterMode;
        set
        {
            if (SetProperty(ref _cucmClusterMode, value))
            {
                OnPropertyChanged(nameof(ShowCucmNodeCount));
            }
        }
    }

    public int CucmNodeCount
    {
        get => _cucmNodeCount;
        set => SetProperty(ref _cucmNodeCount, value);
    }

    public bool ShowCucmNodeCount => _cucmClusterMode == "Multiple";

    // Audio Codec Configuration
    // Plain strings (not ComboBoxItems) so the selection binds to AudioCodec: with ComboBoxItems it never changed from G.711
    public string[] AudioCodecOptions { get; } = { "G.711", "G.711 A-law", "G.729", "OPUS" };

    public string AudioCodec
    {
        get => _audioCodec;
        set => SetProperty(ref _audioCodec, value);
    }
    
    // Multi-Codec Configuration
    public ObservableCollection<string> PreferredCodecs
    {
        get => _preferredCodecs;
        set => SetProperty(ref _preferredCodecs, value);
    }
    
    public string? SelectedCodecToAdd
    {
        get => _selectedCodecToAdd;
        set => SetProperty(ref _selectedCodecToAdd, value);
    }
    
    public bool TestCodecNegotiation
    {
        get => _testCodecNegotiation;
        set => SetProperty(ref _testCodecNegotiation, value);
    }
    
    public bool TestCodecFallback
    {
        get => _testCodecFallback;
        set => SetProperty(ref _testCodecFallback, value);
    }
    
    public bool MeasureAudioQuality
    {
        get => _measureAudioQuality;
        set => SetProperty(ref _measureAudioQuality, value);
    }
    
    public double MinMosScore
    {
        get => _minMosScore;
        set => SetProperty(ref _minMosScore, value);
    }
    
    public double MinRFactor
    {
        get => _minRFactor;
        set => SetProperty(ref _minRFactor, value);
    }
    
    public void AddCodec(string codec)
    {
        if (!string.IsNullOrWhiteSpace(codec) && !_preferredCodecs.Contains(codec))
        {
            _preferredCodecs.Add(codec);
            OnPropertyChanged(nameof(PreferredCodecs));
        }
    }
    
    public void RemoveCodec(string codec)
    {
        if (_preferredCodecs.Remove(codec))
        {
            OnPropertyChanged(nameof(PreferredCodecs));
        }
    }
    
    // Test Scheduling Properties
    public ObservableCollection<TestSchedule> TestSchedules
    {
        get => _testSchedules;
        set => SetProperty(ref _testSchedules, value);
    }
    
    public bool HasNoSchedules => _testSchedules.Count == 0;

    // Voice Recording Test Load Configuration
    public int VoiceRecordingExtensionCount
    {
        get => _voiceRecordingExtensionCount;
        set => SetProperty(ref _voiceRecordingExtensionCount, value);
    }

    public int VoiceRecordingConcurrentCalls
    {
        get => _voiceRecordingConcurrentCalls;
        set => SetProperty(ref _voiceRecordingConcurrentCalls, value);
    }

    public int VoiceRecordingTotalCalls
    {
        get => _voiceRecordingTotalCalls;
        set => SetProperty(ref _voiceRecordingTotalCalls, value);
    }

    // Signalling Test Properties
    public bool EnableSignallingTests
    {
        get => _enableSignallingTests;
        set => SetProperty(ref _enableSignallingTests, value);
    }

    public bool TestInvite
    {
        get => _testInvite;
        set => SetProperty(ref _testInvite, value);
    }

    public bool TestBye
    {
        get => _testBye;
        set => SetProperty(ref _testBye, value);
    }

    public bool TestCancel
    {
        get => _testCancel;
        set => SetProperty(ref _testCancel, value);
    }

    public bool TestAck
    {
        get => _testAck;
        set => SetProperty(ref _testAck, value);
    }

    public bool TestRegister
    {
        get => _testRegister;
        set => SetProperty(ref _testRegister, value);
    }

    public bool CaptureAllMessages
    {
        get => _captureAllMessages;
        set => SetProperty(ref _captureAllMessages, value);
    }

    public bool CaptureHeaders
    {
        get => _captureHeaders;
        set => SetProperty(ref _captureHeaders, value);
    }

    public bool CaptureBody
    {
        get => _captureBody;
        set => SetProperty(ref _captureBody, value);
    }

    public int SignallingTestDuration
    {
        get => _signallingTestDuration;
        set => SetProperty(ref _signallingTestDuration, value);
    }

    public int MessagesPerSecond
    {
        get => _messagesPerSecond;
        set => SetProperty(ref _messagesPerSecond, value);
    }

    public bool GenerateDetailedReport
    {
        get => _generateDetailedReport;
        set => SetProperty(ref _generateDetailedReport, value);
    }

    public string ReportFormat
    {
        get => _reportFormat;
        set => SetProperty(ref _reportFormat, value);
    }

    public string? ReportOutputPath
    {
        get => _reportOutputPath;
        set => SetProperty(ref _reportOutputPath, value);
    }

    public LoadTestConfiguration CreateConfiguration()
    {
        var config = new LoadTestConfiguration
        {
            TestName = TestName,
            Description = Description,
            SipProxyHost = SipProxyHost,
            SipProxyPort = SipProxyPort,
            SipTransport = SipTransport,
            UseSrtp = UseSrtp,
            ConcurrentCalls = ConcurrentCalls,
            CallsPerSecond = CallsPerSecond,
            TestDuration = TimeSpan.Parse(TestDuration),
            CallDuration = TimeSpan.Parse(CallDuration),
            Platform = ParsePlatformType(SelectedPlatform),
            EnableAudio = EnableAudioPlayback,
            AudioFile = AudioFilePath,
            EnableRecording = EnableRecording,
            GenerateTone = GenerateTone,
            ToneFrequency = ToneFrequency,
            Direction = CallDirection == "Outbound" ? Core.Models.CallDirection.Outbound : Core.Models.CallDirection.Inbound,
            FromNumbers = ParsePhoneNumbers(FromNumbersText),
            ToNumbers = ParsePhoneNumbers(ToNumbersText)
        };
        
        // Create AudioConfiguration if audio is enabled
        if (EnableAudioPlayback)
        {
            // For trunk tests, always use Trunk audio source to send audio to far end
            var audioSource = PlayAudioFrom;
            if (SelectedTestType == TestType.SipPstnTrunkToSbc)
            {
                audioSource = AudioSource.Trunk; // Force Trunk for trunk tests
            }
            
            config.AudioConfiguration = new AudioConfiguration
            {
                EnableAudioPlayback = true,
                AudioFilePath = AudioFilePath,
                GenerateTone = GenerateTone,
                ToneFrequency = ToneFrequency,
                PlayAudioFrom = audioSource,
                PlaybackLoops = PlaybackLoops,
                LoopUntilDisconnect = LoopUntilDisconnect
            };
        }

        // Handle Extension Load Test with Recording (BiB or SIPREC)
        if (SelectedTestType == TestType.ExtensionLoadTestToPbx)
        {
            if (ExtensionRecordingMethod == "BiB" && EnableJabberClientMode)
            {
                // Add JTAPI configuration for CUCM to get recording endpoint
                var jtapiConfig = new JTAPIConfiguration
                {
                    CUCMHost = JabberJtapiHost,
                    CUCMPort = JabberJtapiPort,
                    Username = JabberJtapiUsername,
                    Password = JabberJtapiPassword,
                    UseTLS = JabberJtapiProtocol == "TLS"
                };
                config.PlatformSettings["JTAPI"] = jtapiConfig;
                config.PlatformSettings["EnableJabberClientMode"] = true;
                config.EnableRecording = true; // Enable recording for Jabber BiB
                config.RecordingSettings["RecordingMethod"] = "BiB";
            }
            else if (ExtensionRecordingMethod == "SIPREC")
            {
                // SIPREC recording for Extension Load Test (works with Zoom, Teams, etc.)
                config.EnableRecording = true;
                config.RecordingSettings["RecordingMethod"] = "SIPREC";
                
                if (ExtensionSiprecServers.Count == 0)
                {
                    throw new InvalidOperationException("SIPREC requires at least one recording server to be configured. Please add recording servers using the 'Add Server' button.");
                }
                
                // Store SIPREC server pool
                var serverList = string.Join(";", ExtensionSiprecServers.Select(s => $"{s.Host}:{s.Port}:{s.Protocol}"));
                config.RecordingSettings["SiprecServerPool"] = serverList;
                config.RecordingSettings["SiprecServerCount"] = ExtensionSiprecServers.Count.ToString();
                
                // Store individual server details for load balancing
                for (int i = 0; i < ExtensionSiprecServers.Count; i++)
                {
                    var server = ExtensionSiprecServers[i];
                    config.RecordingSettings[$"SiprecServer{i}_Host"] = server.Host;
                    config.RecordingSettings[$"SiprecServer{i}_Port"] = server.Port.ToString();
                    config.RecordingSettings[$"SiprecServer{i}_Protocol"] = server.Protocol;
                }
            }
        }

        // Handle Voice Recording System Test
        if (SelectedTestType == TestType.VoiceRecordingSystemTest)
        {
            // Override load parameters with Voice Recording specific settings
            config.ConcurrentCalls = VoiceRecordingConcurrentCalls;
            config.CallsPerSecond = VoiceRecordingConcurrentCalls; // Use concurrent calls as calls per second for Voice Recording
            
            // Estimated run time (shown only; the recording test ends when every call has been placed and has finished):
            // rounds of simultaneous calls × (call length + set-up/tear-down)
            var rounds = Math.Ceiling(VoiceRecordingTotalCalls / (double)Math.Max(1, VoiceRecordingConcurrentCalls));
            config.TestDuration = TimeSpan.FromSeconds(rounds * (config.CallDuration.TotalSeconds + 2) + 30);
            
                config.EnableRecording = true;
                config.RecordingProvider = ParseRecordingProvider(RecordingProvider);
                
                var recordingSettings = new Dictionary<string, string>
                {
                    { "AudioCodec", AudioCodec },
                    { "CucmClusterMode", CucmClusterMode },
                    { "CucmNodeCount", CucmNodeCount.ToString() },
                    { "ExtensionCount", VoiceRecordingExtensionCount.ToString() },
                    { "ConcurrentCalls", VoiceRecordingConcurrentCalls.ToString() },
                    { "TotalCalls", VoiceRecordingTotalCalls.ToString() },
                    { "RecordingMethod", RecordingMethodString },
                    { "UseDirectRecordingMode", "true" },
                    { "VoiceRecordingTest", "true" },
                    { "LocalIp", (RecordingLocalIp ?? string.Empty).Trim() },
                    { "CiscoClusterId", string.IsNullOrWhiteSpace(CiscoClusterId) ? "StandAloneCluster" : CiscoClusterId.Trim() }
                };
                if (RecordingMethodString == "BT IPTrade SIPREC")
                {
                    recordingSettings["BtUserId"] = string.IsNullOrWhiteSpace(BtUserId) ? "jsmith" : BtUserId.Trim();
                    recordingSettings["BtTurretId"] = string.IsNullOrWhiteSpace(BtTurretId) ? "T-0042" : BtTurretId.Trim();
                    recordingSettings["BtMode"] = BtMixedMode ? "mixed" : "separated";
                }
                
                // Recording destinations (the Recording Router, or loggers) — used by both BiB and SIPREC
                var destinations = SiprecRecordingServers.Where(s => !string.IsNullOrWhiteSpace(s.Host)).ToList();
                if (destinations.Count == 0)
                {
                    throw new InvalidOperationException("Add at least one recording destination (the Recording Router's address, or a logger) using the 'Add Server' button.");
                }
                recordingSettings["ServerHost"] = destinations[0].Host.Trim();
                recordingSettings["ServerPort"] = destinations[0].Port.ToString();
                recordingSettings["SiprecServerPool"] = string.Join(";", destinations.Select(s => $"{s.Host.Trim()}:{s.Port}:{(string.IsNullOrWhiteSpace(s.Protocol) ? "UDP" : s.Protocol)}"));
                recordingSettings["SiprecServerCount"] = destinations.Count.ToString();
                
                // Legacy fields (for backward compatibility)
                recordingSettings["Username"] = RecordingUsername;
                recordingSettings["Password"] = RecordingPassword;
                
                config.RecordingSettings = recordingSettings;

            // Add JTAPI configuration for voice recorder connection
            var jtapiConfig = new JTAPIConfiguration
            {
                CUCMHost = JtapiHost,
                CUCMPort = JtapiPort,
                Username = JtapiUsername,
                Password = JtapiPassword,
                UseTLS = _jtapiUseTls
            };
            config.PlatformSettings["JTAPI"] = jtapiConfig;
            
            // Use the extension pool from the Extensions tab as a resource pool
            if (SelectedExtensionPool == null)
            {
                throw new InvalidOperationException("Please select an extension pool from the Extensions tab. The Voice Recording test uses these extensions as a pool of resources to make calls.");
            }
            
            // Use the selected extension pool - limit to VoiceRecordingExtensionCount if specified
            var pool = SelectedExtensionPool;
            var uris = pool.GenerateExtensionURIs();
            
            // Limit the number of extensions used if VoiceRecordingExtensionCount is less than pool size
            if (VoiceRecordingExtensionCount > 0 && VoiceRecordingExtensionCount < uris.Count)
            {
                uris = uris.Take(VoiceRecordingExtensionCount).ToList();
            }
            
            // Store the pool and the limited extension list
            config.PlatformSettings["SIPExtensionPool"] = pool;
            config.FromNumbers = uris;
            config.ToNumbers = uris; // For Voice Recording, extensions call each other
            
            // Store the actual number of extensions being used
            config.RecordingSettings["ActualExtensionCount"] = uris.Count.ToString();
            
            // Add Audio Configuration with codec
            if (config.AudioConfiguration == null)
            {
                config.AudioConfiguration = new AudioConfiguration();
            }
            config.AudioConfiguration.RecordingFormat = ParseAudioCodec(AudioCodec);
        }

        // Handle SIP Trunking Test
        if (SelectedTestType == TestType.SipPstnTrunkToSbc && EnableTrunking)
        {
            // Force platform to Asterisk for trunk tests
            config.Platform = PlatformType.Asterisk;
            
            config.TrunkConfiguration = new SIPTrunkConfiguration
            {
                EnableTrunking = true,
                TrunkName = TrunkName,
                Alias = TrunkAlias,
                TrunkHost = TrunkHost,
                TrunkPort = TrunkPort,
                TrunkTransport = TrunkTransport,
                TrunkUsername = TrunkUsername,
                TrunkPassword = TrunkPassword,
                TrunkRealm = string.IsNullOrWhiteSpace(TrunkRealm) ? TrunkHost : TrunkRealm,
                UseSrtp = TrunkUseSrtp,
                RegisterTrunk = TrunkRegisterTrunk,
                RegistrationInterval = TrunkRegistrationInterval,
                MaxConcurrentCalls = TrunkMaxConcurrentCalls,
                AutoAcceptIncomingCalls = TrunkAutoAcceptIncomingCalls,
                AcceptIncomingTrunkConnections = TrunkAcceptIncomingTrunkConnections,
                ListenPort = TrunkListenPort,
                ListenTransport = TrunkListenTransport,
                AutoAcceptIncomingTrunkRegistrations = TrunkAutoAcceptIncomingTrunkRegistrations,
                // Advanced SIP Headers
                UserAgent = TrunkUserAgent,
                RouteHeader = TrunkRouteHeader,
                RecordRouteHeader = TrunkRecordRouteHeader,
                ViaHeader = TrunkViaHeader,
                // Local Binding
                LocalIP = TrunkLocalIP,
                LocalPort = TrunkLocalPort,
                // NAT Traversal
                EnableNATTraversal = TrunkEnableNATTraversal,
                PublicIP = TrunkPublicIP,
                STUNServerHost = TrunkSTUNServerHost,
                STUNServerPort = TrunkSTUNServerPort,
                UseSTUN = TrunkUseSTUN,
                // RTP Configuration
                RtpPortMin = TrunkRtpPortMin,
                RtpPortMax = TrunkRtpPortMax,
                EnableRtpEcho = TrunkEnableRtpEcho,
                // Call ID
                CallIdPrefix = TrunkCallIdPrefix,
                UseRandomCallId = TrunkUseRandomCallId
            };
            
            // Always use trunk host/port for SIP proxy (no separate SIP config needed)
            config.SipProxyHost = TrunkHost;
            config.SipProxyPort = TrunkPort;
            config.SipTransport = TrunkTransport;
            config.UseSrtp = TrunkUseSrtp;
        }

        // Handle SIP Registration Stress Test
        if (SelectedTestType == TestType.SipRegistrationStressTest)
        {
            var regConfig = new SipRegistrationStressConfiguration
            {
                ExtensionCount = RegistrationStressExtensionCount,
                RegistrationsPerSecond = RegistrationStressRegistrationsPerSecond,
                RegistrationRefreshInterval = TimeSpan.TryParse(RegistrationStressRefreshInterval, out var refreshInterval) 
                    ? refreshInterval 
                    : TimeSpan.FromMinutes(30),
                RegistrationCycles = RegistrationStressCycles,
                CycleDelay = TimeSpan.TryParse(RegistrationStressCycleDelay, out var cycleDelay) 
                    ? cycleDelay 
                    : TimeSpan.FromSeconds(5),
                TestDuration = TimeSpan.TryParse(RegistrationStressTestDuration, out var testDuration) 
                    ? testDuration 
                    : TimeSpan.FromMinutes(10),
                UnregisterAtEnd = RegistrationStressUnregisterAtEnd,
                RegistrarHost = RegistrationStressRegistrarHost,
                RegistrarPort = RegistrationStressRegistrarPort,
                Transport = RegistrationStressTransport,
                Domain = RegistrationStressDomain,
                ExtensionPrefix = RegistrationStressExtensionPrefix,
                Username = RegistrationStressUsername,
                Password = RegistrationStressPassword,
                UseAuthentication = RegistrationStressUseAuthentication
            };
            config.SipRegistrationStressConfiguration = regConfig;
        }
        
        // Handle Private Wire Test
        if (SelectedTestType == TestType.PrivateWireTest)
        {
            // Convert PrivateWireTestConfiguration to PrivateWireConfiguration
            var pwConfig = new PrivateWireConfiguration
            {
                EnablePrivateWire = EnablePrivateWire,
                WireType = ParsePrivateWireType(PrivateWireType),
                WireHost = WireHost,
                WirePort = WirePort,
                WireTransport = "UDP",
                DestinationUri = DestinationUri
            };
            config.PrivateWireConfiguration = pwConfig;
            
            // Update PrivateWireTestConfiguration with SBC settings
            PrivateWireViewModel.Configuration.SbcHost = PrivateWireSbcHost;
            PrivateWireViewModel.Configuration.SbcPort = PrivateWireSbcPort;
            PrivateWireViewModel.Configuration.SbcTransport = PrivateWireSbcTransport;
            PrivateWireViewModel.Configuration.UseSrtp = PrivateWireUseSrtp;
            PrivateWireViewModel.Configuration.SbcUsername = PrivateWireSbcUsername;
            PrivateWireViewModel.Configuration.SbcPassword = PrivateWireSbcPassword;
            PrivateWireViewModel.Configuration.SbcRealm = PrivateWireSbcRealm;
            
            // Store the full test configuration in platform settings
            config.PlatformSettings["PrivateWireTestConfiguration"] = PrivateWireViewModel.Configuration;
        }

        // Add extension pool if selected
        if (SelectedExtensionPool != null)
        {
            config.PlatformSettings["SIPExtensionPool"] = SelectedExtensionPool;
            
            // Generate FromNumbers and ToNumbers from extension pool
            var uris = SelectedExtensionPool.GenerateExtensionURIs();
            config.FromNumbers = uris;
            config.ToNumbers = uris; // For now, use same pool for both
        }

        return config;
    }

    private Core.Models.RecordingProvider ParseRecordingProvider(string provider)
    {
        if (string.IsNullOrWhiteSpace(provider))
            return Core.Models.RecordingProvider.None;
            
        var upperProvider = provider.ToUpperInvariant();
        if (upperProvider == "NICE")
            return Core.Models.RecordingProvider.NICE;
        if (upperProvider == "VFC")
            return Core.Models.RecordingProvider.VFC;
        if (upperProvider == "VERINT")
            return Core.Models.RecordingProvider.Verint;
        if (upperProvider == "OTHER")
            return Core.Models.RecordingProvider.Other;
            
        return Core.Models.RecordingProvider.None;
    }
    
    private Core.Models.PrivateWireType ParsePrivateWireType(string type)
    {
        if (string.IsNullOrWhiteSpace(type))
            return Core.Models.PrivateWireType.ARD;
            
        var upperType = type.ToUpperInvariant();
        if (upperType == "ARD")
            return Core.Models.PrivateWireType.ARD;
        if (upperType == "MRD")
            return Core.Models.PrivateWireType.MRD;
        if (upperType == "HOOT")
            return Core.Models.PrivateWireType.Hoot;
            
        return Core.Models.PrivateWireType.ARD;
    }

    private Core.Models.RecordingFormat ParseAudioCodec(string codec)
    {
        if (string.IsNullOrWhiteSpace(codec))
            return Core.Models.RecordingFormat.G711;
            
        var upperCodec = codec.ToUpperInvariant();
        if (upperCodec == "OPUS" || upperCodec.Contains("OPUS"))
            return Core.Models.RecordingFormat.Opus;
        if (upperCodec == "G.711" || upperCodec.Contains("G711") || upperCodec == "G711")
            return Core.Models.RecordingFormat.G711;
        if (upperCodec == "G.729" || upperCodec.Contains("G729") || upperCodec == "G729")
            return Core.Models.RecordingFormat.G729;
            
        return Core.Models.RecordingFormat.G711;
    }

    public void LoadFromConfiguration(LoadTestConfiguration config)
    {
        TestName = config.TestName;
        Description = config.Description;
        SipProxyHost = config.SipProxyHost;
        SipProxyPort = config.SipProxyPort;
        SipTransport = config.SipTransport;
        UseSrtp = config.UseSrtp;
        ConcurrentCalls = config.ConcurrentCalls;
        CallsPerSecond = config.CallsPerSecond;
        TestDuration = config.TestDuration.ToString(@"hh\:mm\:ss");
        CallDuration = config.CallDuration.ToString(@"hh\:mm\:ss");
        SelectedPlatform = config.Platform.ToString();
    }

    private PlatformType ParsePlatformType(string platform)
    {
        return platform switch
        {
            "Cisco CUCM" => PlatformType.CiscoCUCM,
            "Asterisk" => PlatformType.Asterisk,
            "BT" => PlatformType.BTITS,
            "IPC" => PlatformType.BTIPC,
            "Zoom" => PlatformType.ZoomPhone,
            "Teams" => PlatformType.TeamsDirectRouting,
            _ => PlatformType.CiscoCUCM
        };
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value))
            return false;

        field = value;
        OnPropertyChanged(propertyName);
        return true;
    }

    public void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
    
    private List<string> ParsePhoneNumbers(string numbersText)
    {
        if (string.IsNullOrWhiteSpace(numbersText))
            return new List<string>();
        
        return numbersText
            .Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)
            .Select(line => line.Trim())
            .Where(line => !string.IsNullOrWhiteSpace(line))
            .ToList();
    }
    
    // Extension Pool Properties (for Connections tab)
    public string ExtensionPoolName
    {
        get => _extensionPoolName;
        set => SetProperty(ref _extensionPoolName, value);
    }
    
    public string ExtensionBaseExtension
    {
        get => _extensionBaseExtension;
        set => SetProperty(ref _extensionBaseExtension, value);
    }
    
    public int ExtensionCount
    {
        get => _extensionCount;
        set => SetProperty(ref _extensionCount, value);
    }
    
    public string ExtensionDomain
    {
        get => _extensionDomain;
        set => SetProperty(ref _extensionDomain, value);
    }
    
    public string ExtensionUsername
    {
        get => _extensionUsername;
        set => SetProperty(ref _extensionUsername, value);
    }
    
    public string ExtensionPassword
    {
        get => _extensionPassword;
        set => SetProperty(ref _extensionPassword, value);
    }
    
    public bool ExtensionAutoRegister
    {
        get => _extensionAutoRegister;
        set => SetProperty(ref _extensionAutoRegister, value);
    }
    
    public int ExtensionRegistrationInterval
    {
        get => _extensionRegistrationInterval;
        set => SetProperty(ref _extensionRegistrationInterval, value);
    }
    
    public bool ExtensionAutoAnswer
    {
        get => _extensionAutoAnswer;
        set
        {
            if (SetProperty(ref _extensionAutoAnswer, value))
            {
                // When auto-answer is enabled, ensure PlayAudioFrom is set to Extension
                if (value && _extensionPlayAudioFrom != AudioSource.Extension)
                {
                    ExtensionPlayAudioFrom = AudioSource.Extension;
                }
            }
        }
    }
    
    public string ExtensionAutoAnswerAudioFile
    {
        get => _extensionAutoAnswerAudioFile;
        set => SetProperty(ref _extensionAutoAnswerAudioFile, value);
    }
    
    public bool ExtensionAutoAnswerPlayTone
    {
        get => _extensionAutoAnswerPlayTone;
        set => SetProperty(ref _extensionAutoAnswerPlayTone, value);
    }
    
    public int ExtensionAutoAnswerToneFrequency
    {
        get => _extensionAutoAnswerToneFrequency;
        set => SetProperty(ref _extensionAutoAnswerToneFrequency, value);
    }
    
    public AudioSource ExtensionPlayAudioFrom
    {
        get => _extensionPlayAudioFrom;
        set => SetProperty(ref _extensionPlayAudioFrom, value);
    }
    
    public string ExtensionCredentialMode
    {
        get => _extensionCredentialMode;
        set => SetProperty(ref _extensionCredentialMode, value);
    }
    
    public string ExtensionUsernamePattern
    {
        get => _extensionUsernamePattern;
        set => SetProperty(ref _extensionUsernamePattern, value);
    }
    
    public string ExtensionPasswordPattern
    {
        get => _extensionPasswordPattern;
        set => SetProperty(ref _extensionPasswordPattern, value);
    }
    
    // Additional JTAPI Properties (for Connections tab)
    public bool JTAPIAutoReconnect
    {
        get => _jtapiAutoReconnect;
        set => SetProperty(ref _jtapiAutoReconnect, value);
    }
    
    public string JTAPIApplicationName
    {
        get => _jtapiApplicationName;
        set => SetProperty(ref _jtapiApplicationName, value);
    }
    
    // Property aliases for binding (JTAPI - using existing properties)
    public string JTAPIHost
    {
        get => _jtapiHost;
        set => SetProperty(ref _jtapiHost, value);
    }
    
    public int JTAPIPort
    {
        get => _jtapiPort;
        set => SetProperty(ref _jtapiPort, value);
    }
    
    public string JTAPIUsername
    {
        get => _jtapiUsername;
        set => SetProperty(ref _jtapiUsername, value);
    }
    
    public string JTAPIPassword
    {
        get => _jtapiPassword;
        set => SetProperty(ref _jtapiPassword, value);
    }
    
    public bool JTAPIUseTls
    {
        get => _jtapiUseTls;
        set => SetProperty(ref _jtapiUseTls, value);
    }
}

public class ExtensionViewModel : INotifyPropertyChanged
{
    private string _extensionNumber = string.Empty;
    private string _uri = string.Empty;
    private string _status = "Not Registered";
    private int _index;
    private string _username = string.Empty;
    private string _password = string.Empty;
    private string _callStatus = "Idle";
    private DateTime? _callStatusTimestamp;
    private string _callStatusDisplay = string.Empty;
    private int? _activeCallId;

    public string ExtensionNumber
    {
        get => _extensionNumber;
        set => SetProperty(ref _extensionNumber, value);
    }

    public string Uri
    {
        get => _uri;
        set => SetProperty(ref _uri, value);
    }

    public string Status
    {
        get => _status;
        set => SetProperty(ref _status, value);
    }

    public int Index
    {
        get => _index;
        set => SetProperty(ref _index, value);
    }

    public string Username
    {
        get => _username;
        set => SetProperty(ref _username, value);
    }

    public string Password
    {
        get => _password;
        set => SetProperty(ref _password, value);
    }

    public int? ActiveCallId
    {
        get => _activeCallId;
        set => SetProperty(ref _activeCallId, value);
    }
    
    public string CallStatus
    {
        get => _callStatus;
        set
        {
            if (SetProperty(ref _callStatus, value))
            {
                _callStatusTimestamp = DateTime.Now;
                UpdateCallStatusDisplay();
            }
        }
    }
    
    public DateTime? CallStatusTimestamp
    {
        get => _callStatusTimestamp;
        set
        {
            if (SetProperty(ref _callStatusTimestamp, value))
            {
                UpdateCallStatusDisplay();
            }
        }
    }
    
    public string CallStatusDisplay
    {
        get => _callStatusDisplay;
        set => SetProperty(ref _callStatusDisplay, value);
    }
    
    private void UpdateCallStatusDisplay()
    {
        if (_callStatusTimestamp.HasValue)
        {
            var timeStr = _callStatusTimestamp.Value.ToString("HH:mm:ss");
            CallStatusDisplay = $"{_callStatus} @ {timeStr}";
        }
        else
        {
            CallStatusDisplay = _callStatus;
        }
    }
    
    /// <summary>
    /// Returns masked password for display purposes
    /// </summary>
    public string MaskedPassword => string.IsNullOrEmpty(Password) ? "(not set)" : new string('•', Math.Min(Password.Length, 8));

    public event PropertyChangedEventHandler? PropertyChanged;

    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value))
            return false;

        field = value;
        OnPropertyChanged(propertyName);
        return true;
    }

    public void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
}

