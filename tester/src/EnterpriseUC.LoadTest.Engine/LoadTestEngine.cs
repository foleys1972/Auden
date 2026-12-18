using System.Collections.Concurrent;
using System.Diagnostics;
using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP.PJSIP;
using EnterpriseUC.LoadTest.Cisco;
using EnterpriseUC.LoadTest.Asterisk;
using EnterpriseUC.LoadTest.Engine.RecordingClient;
using System.Linq;

namespace EnterpriseUC.LoadTest.Engine;

/// <summary>
/// Main load testing engine that orchestrates call generation and monitoring
/// </summary>
public class LoadTestEngine : ILoadTestEngine
{
    private readonly ILogger<LoadTestEngine> _logger;
    private readonly ILoggerFactory _loggerFactory;
    private readonly IServiceProvider _serviceProvider;
    private readonly PJSIPManager _pjsipManager;
    
    private LoadTestConfiguration? _currentConfiguration;
    private LoadTestResult? _currentResult;
    private bool _isRunning = false;
    private CancellationTokenSource? _cancellationTokenSource;
    private readonly ConcurrentDictionary<string, ICallAgent> _activeAgents = new();
    private readonly ConcurrentBag<CallInfo> _allCalls = new();
    private readonly ConcurrentDictionary<string, DirectRecordingSession> _activeRecordingSessions = new();
    private readonly Stopwatch _testStopwatch = new();
    private IPlatformAdapter? _platformAdapter;
    private IRecordingProvider? _recordingProvider;
    
    public bool IsRunning => _isRunning;
    public LoadTestConfiguration? CurrentConfiguration => _currentConfiguration;
    public LoadTestResult? CurrentResult => _currentResult;
    
    public event EventHandler<LoadTestResult>? TestCompleted;
    public event EventHandler<CallInfo>? CallStarted;
    public event EventHandler<CallInfo>? CallCompleted;
    public event EventHandler<string>? StatusChanged;
    
    public LoadTestEngine(
        ILogger<LoadTestEngine> logger,
        IServiceProvider serviceProvider,
        PJSIPManager pjsipManager)
    {
        _logger = logger;
        _serviceProvider = serviceProvider;
        _pjsipManager = pjsipManager;
        _loggerFactory = serviceProvider.GetService(typeof(ILoggerFactory)) as ILoggerFactory 
            ?? LoggerFactory.Create(builder => builder.AddConsole().AddDebug());
    }
    
    /// <summary>Raises an event without letting a subscriber's exception abort the test (it used to leave the engine stuck "running").</summary>
    private void Raise<T>(EventHandler<T>? handler, T arg)
    {
        if (handler == null) return;
        try { handler(this, arg); }
        catch (Exception ex) { _logger.LogWarning(ex, "Event handler failed: {Message}", ex.Message); }
    }

    public async Task<LoadTestResult> RunTestAsync(
        LoadTestConfiguration configuration,
        CancellationToken cancellationToken = default)
    {
        if (_isRunning)
        {
            throw new InvalidOperationException("Test is already running");
        }
        
        _currentConfiguration = configuration;
        _isRunning = true;
        _cancellationTokenSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var ct = _cancellationTokenSource.Token;
        
        _logger.LogInformation("Starting load test: {TestName}", configuration.TestName);
        Raise(StatusChanged, $"Starting test: {configuration.TestName}");

        // The engine instance is reused. Drop the previous run so totals are for this test only.
        while (_allCalls.TryTake(out _)) { }
        _activeAgents.Clear();
        _activeRecordingSessions.Clear();
        _testStopwatch.Reset();
        
        _currentResult = new LoadTestResult
        {
            TestId = Guid.NewGuid().ToString(),
            TestName = configuration.TestName,
            StartTime = DateTime.UtcNow
        };
        
        _testStopwatch.Start();
        
        try
        {
            // Voice recording system test: calls go straight to the recorder — no PBX, PJSIP or platform adapter
            if (configuration.RecordingSettings.GetValueOrDefault("VoiceRecordingTest", "false") == "true")
            {
                return await RunRecordingTestAsync(configuration, ct);
            }

            // Initialize platform adapter
            _platformAdapter = CreatePlatformAdapter(configuration.Platform);
            if (_platformAdapter == null)
            {
                throw new NotSupportedException($"Platform {configuration.Platform} is not supported");
            }
            
            var initialized = await _platformAdapter.InitializeAsync(configuration, ct);
            if (!initialized)
            {
                var errorMsg = $"Failed to initialize platform adapter for {configuration.Platform}";
                if (configuration.TrunkConfiguration != null && configuration.TrunkConfiguration.EnableTrunking)
                {
                    errorMsg = $"Failed to connect/register trunk '{configuration.TrunkConfiguration.TrunkName}' to {configuration.TrunkConfiguration.TrunkHost}:{configuration.TrunkConfiguration.TrunkPort}. " +
                              $"Please check: 1) Trunk credentials (username/password), 2) Network connectivity, 3) FreePBX trunk configuration allows registration from this IP, 4) Firewall rules.";
                }
                _logger.LogError(errorMsg);
                Raise(StatusChanged, errorMsg);
                throw new InvalidOperationException(errorMsg);
            }
            
            // Initialize recording provider if enabled
            if (configuration.EnableRecording && configuration.RecordingProvider != RecordingProvider.None)
            {
                _recordingProvider = CreateRecordingProvider(configuration.RecordingProvider);
                if (_recordingProvider != null)
                {
                    await _recordingProvider.InitializeAsync(configuration.RecordingSettings, ct);
                }
            }
            
            // Check if direct recording mode is enabled (skip SIP calls, direct to recording server)
            var useDirectRecording = configuration.RecordingSettings.GetValueOrDefault("UseDirectRecordingMode", "true") == "true";
            
            // Start call generation or direct recording
            Task callGenerationTask;
            if (useDirectRecording && configuration.EnableRecording && configuration.RecordingProvider != RecordingProvider.None)
            {
                _logger.LogInformation("Using Direct Recording Mode - skipping SIP calls, connecting directly to recording server");
                Raise(StatusChanged, "Starting direct recording sessions...");
                callGenerationTask = Task.Run(() => GenerateDirectRecordingsAsync(configuration, ct), ct);
            }
            else
            {
                callGenerationTask = Task.Run(() => GenerateCallsAsync(configuration, ct), ct);
            }
            
            var monitoringTask = Task.Run(() => MonitorTestAsync(configuration, ct), ct);
            
            // Wait for test duration or cancellation
            await Task.Delay(configuration.TestDuration, ct);
            
            _logger.LogInformation("Test duration completed, stopping test...");
            Raise(StatusChanged, "Test duration completed, stopping...");
            
            // Stop call generation
            _cancellationTokenSource.Cancel();
            
            await Task.WhenAll(callGenerationTask, monitoringTask).ContinueWith(_ => { }, TaskContinuationOptions.OnlyOnFaulted);
            
            // Wait for all calls/recordings to complete
            if (useDirectRecording && configuration.EnableRecording)
            {
                await WaitForRecordingSessionsToCompleteAsync(TimeSpan.FromSeconds(30), ct);
            }
            else
            {
                await WaitForCallsToCompleteAsync(TimeSpan.FromSeconds(30), ct);
            }
            
            // Finalize results
            FinalizeResults();
            
            _logger.LogInformation("Load test completed: {TestName}", configuration.TestName);
            Raise(StatusChanged, "Test completed");
            
            Raise(TestCompleted, _currentResult);
            
            return _currentResult;
        }
        catch (OperationCanceledException)
        {
            _logger.LogInformation("Test was cancelled");
            Raise(StatusChanged, "Test cancelled");
            FinalizeResults();
            return _currentResult!;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error during load test execution");
            Raise(StatusChanged, $"Error: {ex.Message}");
            FinalizeResults();
            throw;
        }
        finally
        {
            _isRunning = false;
            _testStopwatch.Stop();
            
            // Cleanup
            await CleanupAsync();
        }
    }
    
    private async Task GenerateCallsAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken)
    {
        var callsPerSecond = configuration.CallsPerSecond;
        var delayBetweenCalls = TimeSpan.FromMilliseconds(1000.0 / callsPerSecond);
        var fromNumbers = configuration.FromNumbers;
        var toNumbers = configuration.ToNumbers;
        
        if (fromNumbers.Count == 0 || toNumbers.Count == 0)
        {
            _logger.LogWarning("No phone numbers configured for test");
            return;
        }
        
        var random = new Random();
        var callCount = 0;
        
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                var fromUri = fromNumbers[random.Next(fromNumbers.Count)];
                var toUri = toNumbers[random.Next(toNumbers.Count)];
                var agentId = $"agent_{callCount++}";
                
                var agent = await _platformAdapter!.CreateCallAgentAsync(agentId, fromUri, cancellationToken);
                _activeAgents.TryAdd(agentId, agent);
                
                // Set audio configuration if agent supports it (SIPCallAgent)
                if (agent is SIP.SIPCallAgent sipAgent)
                {
                    // Check AudioConfiguration to determine audio source
                    var audioConfig = configuration.AudioConfiguration;
                    if (audioConfig != null && audioConfig.EnableAudioPlayback)
                    {
                        // Only set audio if PlayAudioFrom is Trunk (extension audio is handled in auto-answer)
                        if (audioConfig.PlayAudioFrom == AudioSource.Trunk)
                        {
                            sipAgent.SetAudioConfiguration(
                                audioConfig.AudioFilePath,
                                audioConfig.GenerateTone,
                                audioConfig.ToneFrequency,
                                audioConfig.PlaybackLoops,
                                audioConfig.LoopUntilDisconnect);
                        }
                    }
                    // Fallback to legacy audio settings if AudioConfiguration not set
                    else if (configuration.EnableAudio)
                    {
                        // Default to trunk audio if audio is enabled
                        sipAgent.SetAudioConfiguration(
                            configuration.AudioFile,
                            configuration.GenerateTone,
                            configuration.ToneFrequency);
                    }
                }
                
                agent.CallCompleted += (sender, call) =>
                {
                    _allCalls.Add(call);
                    Raise(CallCompleted, call);
                    _activeAgents.TryRemove(agentId, out _);
                    agent.Dispose();
                };
                
                agent.ErrorOccurred += (sender, error) =>
                {
                    _logger.LogWarning("Call agent error: {Error}", error);
                };
                
                var call = await agent.MakeCallAsync(toUri, cancellationToken);
                _allCalls.Add(call);
                Raise(CallStarted, call);
                
                // Schedule call hangup after configured duration
                _ = Task.Run(async () =>
                {
                    await Task.Delay(configuration.CallDuration, cancellationToken);
                    if (!cancellationToken.IsCancellationRequested)
                    {
                        await agent.HangupAsync(cancellationToken);
                    }
                }, cancellationToken);
                
                // Start recording if enabled
                if (configuration.EnableRecording && _recordingProvider != null)
                {
                    await _recordingProvider.StartRecordingAsync(call.CallId, fromUri, toUri, cancellationToken);
                }
                
                await Task.Delay(delayBetweenCalls, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error generating call");
            }
        }
    }
    
    private async Task MonitorTestAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(5), cancellationToken);
                
                if (_currentResult != null)
                {
                    var connectedCalls = _allCalls.Count(c => c.State == CallState.Connected);
                    var activeAgents = _activeAgents.Count;
                    var activeRecordings = _activeRecordingSessions.Count;
                    
                    if (activeRecordings > 0)
                    {
                        Raise(StatusChanged, 
                            $"Active recordings: {activeRecordings}, Total: {_allCalls.Count}, Completed: {_allCalls.Count(c => c.State == CallState.Terminated)}");
                    }
                    else
                    {
                        Raise(StatusChanged, 
                            $"Active calls: {connectedCalls}, Total calls: {_allCalls.Count}, Active agents: {activeAgents}");
                    }
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }
    
    /// <summary>
    /// Voice recording system test: sends recording calls straight to the recording system (Recording Router or logger)
    /// as an SBC (SIPREC) or CUCM (Built-in-Bridge) would. No PBX, PJSIP or platform adapter is involved.
    /// The test ends when every call has been placed and has finished (or when it is stopped).
    /// </summary>
    private async Task<LoadTestResult> RunRecordingTestAsync(LoadTestConfiguration configuration, CancellationToken ct)
    {
        Raise(StatusChanged, "Starting recording calls...");
        using var monitorCts = new CancellationTokenSource();
        var monitoringTask = Task.Run(() => MonitorTestAsync(configuration, monitorCts.Token));

        try { await GenerateDirectRecordingsAsync(configuration, ct); }
        catch (OperationCanceledException) { }

        // let the calls in progress run to their end (or hang them up now if the test was stopped)
        var deadline = DateTime.UtcNow + configuration.CallDuration + TimeSpan.FromSeconds(60);
        while (!_activeRecordingSessions.IsEmpty && DateTime.UtcNow < deadline && !ct.IsCancellationRequested)
        {
            await Task.Delay(500, CancellationToken.None);
        }
        await Task.WhenAll(_activeRecordingSessions.Values.Select(s => s.StopAsync()));
        _activeRecordingSessions.Clear();

        monitorCts.Cancel();
        try { await monitoringTask; } catch (OperationCanceledException) { }

        FinalizeResults();
        var result = _currentResult!;
        result.PeakConcurrentCalls = _peakRecordingSessions;
        var summary = $"{(ct.IsCancellationRequested ? "Test stopped" : "Test completed")}: {result.TotalCallsAttempted} recording calls, " +
                      $"{result.TotalCallsAttempted - result.TotalCallsFailed} completed, {result.TotalCallsFailed} failed";
        _logger.LogInformation("{Summary}", summary);
        Raise(StatusChanged, summary);
        Raise(TestCompleted, result);
        return result;
    }

    private int _peakRecordingSessions;

    /// <summary>
    /// Places the recording calls: SIPREC sessions or Cisco BiB call pairs, spread round-robin over the destinations.
    /// </summary>
    private async Task GenerateDirectRecordingsAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken)
    {
        var settings = configuration.RecordingSettings;
        var concurrentCalls = Math.Max(1, configuration.ConcurrentCalls);
        var callsPerSecond = Math.Max(1, configuration.CallsPerSecond);
        var delayBetweenCalls = TimeSpan.FromMilliseconds(1000.0 / callsPerSecond);
        var fromNumbers = configuration.FromNumbers;
        var toNumbers = configuration.ToNumbers;
        var totalCalls = int.TryParse(settings.GetValueOrDefault("TotalCalls", "1000"), out var tc) ? tc : 1000;
        var method = settings.GetValueOrDefault("RecordingMethod", "BiB");
        var type = method.Equals("SIPREC", StringComparison.OrdinalIgnoreCase)
            ? RecordingCallType.Siprec
            : method.Equals("BT IPTrade SIPREC", StringComparison.OrdinalIgnoreCase)
                ? RecordingCallType.BtIpTradeSiprec
                : RecordingCallType.CiscoBib;

        var targets = RecordingTarget.ParsePool(settings.GetValueOrDefault("SiprecServerPool", ""));
        var host = settings.GetValueOrDefault("ServerHost", "");
        if (targets.Count == 0 && !string.IsNullOrWhiteSpace(host) && int.TryParse(settings.GetValueOrDefault("ServerPort", "5060"), out var hostPort) && hostPort > 0)
        {
            targets.Add(new RecordingTarget(host, hostPort, "UDP"));
        }
        if (targets.Count == 0)
        {
            const string msg = "No recording destination configured — add the Recording Router (or a logger) under Recording Destinations";
            _logger.LogError(msg);
            Raise(StatusChanged, msg);
            return;
        }

        var audioFilePath = configuration.AudioFile;
        if (!string.IsNullOrWhiteSpace(audioFilePath) && !File.Exists(audioFilePath))
        {
            var msg = $"Audio file not found: {audioFilePath}";
            _logger.LogError(msg);
            Raise(StatusChanged, msg);
            return;
        }
        if (string.IsNullOrWhiteSpace(audioFilePath))
        {
            _logger.LogInformation("No audio file selected — sending test tones (440 Hz near end, 660 Hz far end)");
        }

        if (fromNumbers.Count == 0)
        {
            const string msg = "No extensions configured for the recording test — select an extension pool";
            _logger.LogWarning(msg);
            Raise(StatusChanged, msg);
            return;
        }

        var codecSetting = settings.GetValueOrDefault("AudioCodec", "G.711");
        string codec;
        if (codecSetting.Contains("OPUS", StringComparison.OrdinalIgnoreCase)) codec = "OPUS";
        else if (codecSetting.Contains("a-law", StringComparison.OrdinalIgnoreCase) || codecSetting.Contains("PCMA", StringComparison.OrdinalIgnoreCase)) codec = "PCMA";
        else codec = "PCMU";
        if (codec == "PCMU" && ParseRecordingFormat(codecSetting) != RecordingFormat.G711)
        {
            _logger.LogWarning("Codec {Codec} is not supported by the recording test client — sending G.711 µ-law", codecSetting);
        }
        var localIp = settings.GetValueOrDefault("LocalIp", "");
        var clusterId = settings.GetValueOrDefault("CiscoClusterId", "StandAloneCluster");
        var domain = settings.GetValueOrDefault("SipDomain", "recording.test");

        _logger.LogInformation(
            "Recording test: {Total} {Type} calls, {Concurrent} at a time, {Cps}/s, {Duration} each → {Targets}",
            totalCalls, type, concurrentCalls, callsPerSecond, configuration.CallDuration, string.Join(", ", targets));

        var semaphore = new SemaphoreSlim(concurrentCalls, concurrentCalls);
        var callCount = 0;

        while (callCount < totalCalls && !cancellationToken.IsCancellationRequested)
        {
            await semaphore.WaitAsync(cancellationToken);

            var fromUri = fromNumbers[Random.Shared.Next(fromNumbers.Count)];
            var pool = toNumbers.Count > 0 ? toNumbers : fromNumbers;
            var toUri = pool[Random.Shared.Next(pool.Count)];
            for (var tries = 0; toUri == fromUri && pool.Count > 1 && tries < 5; tries++) toUri = pool[Random.Shared.Next(pool.Count)];

            var target = targets[callCount % targets.Count];
            var callId = $"rec{callCount + 1}_{Guid.NewGuid():N}";
            callCount++;

            var info = new CallInfo
            {
                CallId = callId,
                FromUri = fromUri,
                ToUri = toUri,
                State = CallState.Initiating,
                StartTime = DateTime.UtcNow,
                Direction = Core.Models.CallDirection.Outbound,
            };
            info.Metadata["RecordingMethod"] = type switch
            {
                RecordingCallType.Siprec => "SIPREC",
                RecordingCallType.BtIpTradeSiprec => "BT IPTrade SIPREC",
                _ => "Cisco BiB",
            };
            info.Metadata["Destination"] = target.ToString();
            _allCalls.Add(info);

            var session = new DirectRecordingSession(
                _loggerFactory.CreateLogger<DirectRecordingSession>(),
                new RecordingSessionOptions
                {
                    Type = type,
                    Target = target,
                    LocalIp = localIp,
                    AudioFile = audioFilePath,
                    Duration = configuration.CallDuration,
                    CallId = callId,
                    FromUri = fromUri,
                    ToUri = toUri,
                    Codec = codec,
                    ClusterId = clusterId,
                    Domain = domain,
                    BtUserId = settings.GetValueOrDefault("BtUserId", ""),
                    BtTurretId = settings.GetValueOrDefault("BtTurretId", ""),
                    BtMixedMode = settings.GetValueOrDefault("BtMode", "separated").Equals("mixed", StringComparison.OrdinalIgnoreCase),
                });

            session.SessionCompleted += (sender, s) =>
            {
                info.ConnectTime = s.ConnectTime;
                info.EndTime = s.EndTime ?? DateTime.UtcNow;
                info.State = s.State;
                info.ErrorMessage = s.ErrorMessage;
                if (s.State == CallState.Failed && _currentResult != null)
                {
                    lock (_currentResult)
                    {
                        _currentResult.FailedCalls.Add(info);
                        var key = s.ErrorMessage ?? "Unknown error";
                        if (key.Length > 80) key = key[..80];
                        _currentResult.ErrorCounts[key] = _currentResult.ErrorCounts.GetValueOrDefault(key) + 1;
                    }
                }
                _activeRecordingSessions.TryRemove(s.CallId, out _);
                semaphore.Release();
                Raise(CallCompleted, info);
                s.Dispose();
            };

            _activeRecordingSessions[callId] = session;
            var active = _activeRecordingSessions.Count;
            if (active > _peakRecordingSessions) _peakRecordingSessions = active;

            _ = Task.Run(async () =>
            {
                if (await session.StartAsync(cancellationToken))
                {
                    info.State = CallState.Connected;
                    info.ConnectTime = session.ConnectTime;
                    Raise(CallStarted, info);
                }
            }, CancellationToken.None);

            try { await Task.Delay(delayBetweenCalls, cancellationToken); }
            catch (OperationCanceledException) { break; }
        }

        _logger.LogInformation("Recording call generation finished: {Count} calls placed", callCount);
    }
    
    private RecordingFormat ParseRecordingFormat(string codec)
    {
        return codec.ToUpperInvariant() switch
        {
            "OPUS" or "OPUS" => RecordingFormat.Opus,
            "G.711" or "G711" => RecordingFormat.G711,
            "G.729" or "G729" => RecordingFormat.G729,
            _ => RecordingFormat.G711
        };
    }
    
    private async Task WaitForRecordingSessionsToCompleteAsync(TimeSpan timeout, CancellationToken cancellationToken)
    {
        var startTime = DateTime.UtcNow;
        
        while (_activeRecordingSessions.Count > 0 && (DateTime.UtcNow - startTime) < timeout)
        {
            await Task.Delay(1000, cancellationToken);
        }
        
        // Force cleanup remaining sessions
        foreach (var session in _activeRecordingSessions.Values)
        {
            try
            {
                await session.StopAsync(cancellationToken);
                session.Dispose();
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error cleaning up recording session");
            }
        }
        
        _activeRecordingSessions.Clear();
    }
    
    private async Task WaitForCallsToCompleteAsync(TimeSpan timeout, CancellationToken cancellationToken)
    {
        var startTime = DateTime.UtcNow;
        
        while (_activeAgents.Count > 0 && (DateTime.UtcNow - startTime) < timeout)
        {
            await Task.Delay(1000, cancellationToken);
        }
        
        // Force cleanup remaining agents
        foreach (var agent in _activeAgents.Values)
        {
            try
            {
                await agent.HangupAsync(cancellationToken);
                agent.Dispose();
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error cleaning up agent");
            }
        }
        
        _activeAgents.Clear();
    }
    
    private void FinalizeResults()
    {
        if (_currentResult == null) return;
        
        _currentResult.EndTime = DateTime.UtcNow;
        _currentResult.TotalCallsAttempted = _allCalls.Count;
        _currentResult.TotalCallsConnected = _allCalls.Count(c => c.State == CallState.Connected || c.State == CallState.Terminated);
        _currentResult.TotalCallsFailed = _allCalls.Count(c => c.State == CallState.Failed);
        
        var completedCalls = _allCalls.Where(c => c.Duration.HasValue).ToList();
        if (completedCalls.Any())
        {
            _currentResult.AverageCallDuration = TimeSpan.FromMilliseconds(
                completedCalls.Average(c => c.Duration!.Value.TotalMilliseconds));
            _currentResult.MinCallDuration = completedCalls.Min(c => c.Duration!.Value);
            _currentResult.MaxCallDuration = completedCalls.Max(c => c.Duration!.Value);
        }
        
        var setupTimes = _allCalls
            .Where(c => c.ConnectTime.HasValue)
            .Select(c => (c.ConnectTime!.Value - c.StartTime).TotalMilliseconds)
            .ToList();
        
        if (setupTimes.Any())
        {
            _currentResult.AverageCallSetupTime = setupTimes.Average();
            _currentResult.MinCallSetupTime = setupTimes.Min();
            _currentResult.MaxCallSetupTime = setupTimes.Max();
        }
        
        // Track peak concurrent calls/recordings
        var peakConcurrent = Math.Max(_activeAgents.Count, _activeRecordingSessions.Count);
        _currentResult.PeakConcurrentCalls = peakConcurrent;
        
        if (_currentResult.Duration.TotalSeconds > 0)
        {
            _currentResult.CallsPerSecond = _currentResult.TotalCallsAttempted / _currentResult.Duration.TotalSeconds;
        }
    }
    
    private IPlatformAdapter? CreatePlatformAdapter(PlatformType platformType)
    {
        return platformType switch
        {
            PlatformType.CiscoCUCM => _serviceProvider.GetService(typeof(Cisco.CiscoCUCMAdapter)) as IPlatformAdapter,
            PlatformType.Asterisk => _serviceProvider.GetService(typeof(Asterisk.AsteriskAdapter)) as IPlatformAdapter,
            PlatformType.BTITS => _serviceProvider.GetService(typeof(BT.BTITSAdapter)) as IPlatformAdapter,
            PlatformType.BTIPC => _serviceProvider.GetService(typeof(BT.BTIPCAdapter)) as IPlatformAdapter,
            PlatformType.Speakerbus => _serviceProvider.GetService(typeof(BT.SpeakerbusAdapter)) as IPlatformAdapter,
            _ => null
        };
    }
    
    private IRecordingProvider? CreateRecordingProvider(RecordingProvider providerType)
    {
        return providerType switch
        {
            RecordingProvider.Verint => _serviceProvider.GetService(typeof(Recording.VerintRecordingProvider)) as IRecordingProvider,
            RecordingProvider.NICE => _serviceProvider.GetService(typeof(Recording.NICERecordingProvider)) as IRecordingProvider,
            RecordingProvider.RedBox => _serviceProvider.GetService(typeof(Recording.RedBoxRecordingProvider)) as IRecordingProvider,
            _ => null
        };
    }
    
    private async Task CleanupAsync()
    {
        if (_recordingProvider != null)
        {
            await _recordingProvider.ShutdownAsync();
        }
        
        if (_platformAdapter != null)
        {
            await _platformAdapter.ShutdownAsync();
        }
    }
    
    public async Task StopTestAsync(CancellationToken cancellationToken = default)
    {
        if (!_isRunning)
        {
            return;
        }
        
        _logger.LogInformation("Stopping load test...");
        _cancellationTokenSource?.Cancel();
        
        await WaitForCallsToCompleteAsync(TimeSpan.FromSeconds(30), cancellationToken);
        FinalizeResults();
        
        _isRunning = false;
    }
    
    public Task<LoadTestResult?> GetCurrentResultAsync(CancellationToken cancellationToken = default)
    {
        return Task.FromResult(_currentResult);
    }
}

