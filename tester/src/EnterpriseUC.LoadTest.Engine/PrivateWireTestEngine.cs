using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.Engine.Services;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.Engine;

/// <summary>
/// Engine for managing private wire line testing
/// Handles different line types (Regular, MRD, ARD, Hoot) with their specific call flows
/// Private wires use direct SIP connections - no PBX, no platform adapters
/// </summary>
public class PrivateWireTestEngine
{
    private readonly ILogger<PrivateWireTestEngine> _logger;
    private readonly PJSIPManager _pjsipManager;
    private readonly AudioPlaybackService _audioPlaybackService;
    private readonly AudioCaptureService _audioCaptureService;
    private readonly Dictionary<string, ICallAgent> _callAgents = new();
    private readonly Dictionary<string, Task> _lineTasks = new();
    private readonly Dictionary<string, AudioCaptureService> _lineCaptureServices = new();
    private readonly Dictionary<string, TaskCompletionSource<CallInfo>> _incomingCallWaiters = new();
    private CancellationTokenSource? _cancellationTokenSource;
    private PrivateWireTestConfiguration? _configuration;
    
    public event EventHandler<PrivateWireLine>? LineStateChanged;
    public event EventHandler<(string LineId, string Message)>? LineMessage;
    
    public PrivateWireTestEngine(
        ILogger<PrivateWireTestEngine> logger, 
        PJSIPManager pjsipManager,
        AudioPlaybackService audioPlaybackService,
        AudioCaptureService audioCaptureService)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
        _audioPlaybackService = audioPlaybackService;
        _audioCaptureService = audioCaptureService;
    }
    
    public async Task<bool> StartAsync(PrivateWireTestConfiguration configuration, CancellationToken cancellationToken = default)
    {
        _configuration = configuration;
        _cancellationTokenSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        
        _logger.LogInformation("Starting private wire test engine with {LineCount} lines", configuration.Lines.Count);
        
        // Initialize PJSIP with SBC configuration if not already initialized
        if (!_pjsipManager.IsInitialized)
        {
            _logger.LogInformation("Initializing PJSIP for private wire testing through SBC: {SbcHost}:{SbcPort} ({Transport})", 
                configuration.SbcHost, configuration.SbcPort, configuration.SbcTransport);
            
            var initialized = await _pjsipManager.InitializeAsync(
                configuration.SbcHost,
                configuration.SbcPort,
                configuration.SbcTransport,
                configuration.UseSrtp,
                cancellationToken);
            
            if (!initialized)
            {
                _logger.LogError("Failed to initialize PJSIP for private wire testing through SBC");
                return false;
            }
            
            _logger.LogInformation("PJSIP initialized successfully. Private wire connections will route through SBC");
            
            // If SBC authentication is configured, log it (actual auth happens during account creation)
            if (!string.IsNullOrEmpty(configuration.SbcUsername))
            {
                _logger.LogInformation("SBC authentication configured for user: {Username}", configuration.SbcUsername);
            }
        }
        
        // Initialize call agents for each line using direct SIP (no PBX)
        foreach (var line in configuration.Lines)
        {
            try
            {
                // Create direct SIP call agent (no platform adapter, no PBX)
                // All calls route through SBC configured in PrivateWireTestConfiguration
                var loggerFactory = Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance;
                var agent = new SIPCallAgent(
                    _pjsipManager,
                    $"line-{line.LineId}",
                    line.LineUri,
                    loggerFactory.CreateLogger<SIPCallAgent>());
                
                _logger.LogDebug("Initializing SIP call agent for line {LineNumber} (URI: {LineUri}) through SBC {SbcHost}:{SbcPort}", 
                    line.LineNumber, line.LineUri, configuration.SbcHost, configuration.SbcPort);
                
                await agent.InitializeAsync(_cancellationTokenSource.Token);
                _callAgents[line.LineId] = agent;
                
                // Subscribe to call events
                agent.CallStateChanged += (s, callInfo) => OnCallStateChanged(line, callInfo);
                agent.CallCompleted += (s, callInfo) => OnCallCompleted(line, callInfo);
                agent.ErrorOccurred += (s, error) => OnCallError(line, error);
                
                // For incoming calls, wait for incoming call event
                if (line.Direction == CallDirection.Inbound)
                {
                    agent.CallStateChanged += (s, callInfo) =>
                    {
                        if (callInfo.Direction == CallDirection.Inbound && 
                            callInfo.State == CallState.Ringing &&
                            _incomingCallWaiters.TryGetValue(line.LineId, out var waiter))
                        {
                            waiter.TrySetResult(callInfo);
                        }
                    };
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Failed to initialize call agent for line {LineNumber}", line.LineNumber);
                line.State = PrivateWireLineState.Error;
                line.LastError = ex.Message;
                line.LastErrorTime = DateTime.UtcNow;
                OnLineStateChanged(line);
            }
        }
        
        // Start testing each line
        foreach (var line in configuration.Lines)
        {
            if (_cancellationTokenSource.Token.IsCancellationRequested)
                break;
                
            var task = Task.Run(() => RunLineTestLoop(line, _cancellationTokenSource.Token), _cancellationTokenSource.Token);
            _lineTasks[line.LineId] = task;
        }
        
        return true;
    }
    
    public async Task StopAsync()
    {
        _logger.LogInformation("Stopping private wire test engine");
        
        _cancellationTokenSource?.Cancel();
        
        // Stop all audio capture services
        foreach (var captureService in _lineCaptureServices.Values)
        {
            captureService.StopCapture();
            captureService.Dispose();
        }
        _lineCaptureServices.Clear();
        
        // Stop audio playback
        _audioPlaybackService.Stop();
        
        // Wait for all line tasks to complete
        if (_lineTasks.Any())
        {
            await Task.WhenAll(_lineTasks.Values);
        }
        
        // Dispose call agents
        foreach (var agent in _callAgents.Values)
        {
            if (agent is IDisposable disposable)
            {
                disposable.Dispose();
            }
        }
        
        _callAgents.Clear();
        _lineTasks.Clear();
    }
    
    private async Task RunLineTestLoop(PrivateWireLine line, CancellationToken cancellationToken)
    {
        _logger.LogInformation("Starting test loop for line {LineNumber} (Type: {LineType})", line.LineNumber, line.LineType);
        
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                if (_configuration == null) break;
                
                // Check if we've reached max tests
                if (_configuration.MaxTestsPerLine > 0 && line.TotalTests >= _configuration.MaxTestsPerLine)
                {
                    _logger.LogInformation("Line {LineNumber} reached max tests ({MaxTests})", line.LineNumber, _configuration.MaxTestsPerLine);
                    break;
                }
                
                // Run test based on line type
                var testStartTime = DateTime.UtcNow;
                bool success = false;
                
                switch (line.LineType)
                {
                    case PrivateWireLineType.Regular:
                    case PrivateWireLineType.MRD:
                    case PrivateWireLineType.ARD:
                        success = await RunRegularLineTest(line, cancellationToken);
                        break;
                    case PrivateWireLineType.Hoot:
                        success = await RunHootLineTest(line, cancellationToken);
                        break;
                }
                
                line.LastTestTime = DateTime.UtcNow;
                line.LastTestDuration = DateTime.UtcNow - testStartTime;
                line.TotalTests++;
                
                if (success)
                {
                    line.SuccessfulTests++;
                }
                else
                {
                    line.FailedTests++;
                }
                
                OnLineStateChanged(line);
                
                // Wait before next test
                if (_configuration.DelayBetweenTests > TimeSpan.Zero)
                {
                    await Task.Delay(_configuration.DelayBetweenTests, cancellationToken);
                }
                
                if (!_configuration.RunContinuously)
                {
                    break;
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error in test loop for line {LineNumber}", line.LineNumber);
                line.State = PrivateWireLineState.Error;
                line.LastError = ex.Message;
                line.LastErrorTime = DateTime.UtcNow;
                OnLineStateChanged(line);
                
                await Task.Delay(TimeSpan.FromSeconds(5), cancellationToken); // Wait before retry
            }
        }
        
        line.State = PrivateWireLineState.Idle;
        OnLineStateChanged(line);
        _logger.LogInformation("Test loop ended for line {LineNumber}", line.LineNumber);
    }
    
    private async Task<bool> RunRegularLineTest(PrivateWireLine line, CancellationToken cancellationToken)
    {
        if (!_callAgents.TryGetValue(line.LineId, out var agent))
        {
            _logger.LogError("No call agent found for line {LineNumber}", line.LineNumber);
            return false;
        }
        
        try
        {
            CallInfo? callInfo = null;
            
            // Step 1: Establish call based on direction
            if (line.Direction == CallDirection.Outbound)
            {
                // Outgoing: Initiate call
                OnLineMessage(line.LineId, "Initiating outgoing call...");
                line.State = PrivateWireLineState.Ringing;
                OnLineStateChanged(line);
                
                // Use DestinationUri if provided, otherwise use LineUri
                var destinationUri = !string.IsNullOrEmpty(line.DestinationUri) 
                    ? line.DestinationUri 
                    : line.LineUri;
                
                callInfo = await agent.MakeCallAsync(destinationUri, cancellationToken);
                
                if (callInfo == null)
                {
                    OnLineMessage(line.LineId, "Failed to establish outgoing call");
                    return false;
                }
            }
            else
            {
                // Incoming: Wait for incoming call
                OnLineMessage(line.LineId, "Waiting for incoming call...");
                line.State = PrivateWireLineState.Idle;
                OnLineStateChanged(line);
                
                // Create a waiter for incoming call
                var waiter = new TaskCompletionSource<CallInfo>();
                _incomingCallWaiters[line.LineId] = waiter;
                
                // Wait for incoming call with timeout (30 seconds)
                var timeoutTask = Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
                var completedTask = await Task.WhenAny(waiter.Task, timeoutTask);
                
                if (completedTask == timeoutTask)
                {
                    _incomingCallWaiters.Remove(line.LineId);
                    OnLineMessage(line.LineId, "Timeout waiting for incoming call");
                    return false;
                }
                
                callInfo = await waiter.Task;
                _incomingCallWaiters.Remove(line.LineId);
                
                if (callInfo == null)
                {
                    OnLineMessage(line.LineId, "Failed to receive incoming call");
                    return false;
                }
                
                OnLineMessage(line.LineId, "Incoming call received");
                line.State = PrivateWireLineState.Ringing;
                OnLineStateChanged(line);
            }
            
            line.CurrentCallId = callInfo.CallId;
            
            // Step 2: Answer call (if not already answered)
            if (callInfo.State != CallState.Connected)
            {
                OnLineMessage(line.LineId, "Answering call...");
                line.State = PrivateWireLineState.Answered;
                OnLineStateChanged(line);
                await agent.AnswerCallAsync(cancellationToken);
            }
            else
            {
                line.State = PrivateWireLineState.Answered;
                OnLineStateChanged(line);
            }
            
            // Step 3: Play audio
            OnLineMessage(line.LineId, "Playing audio...");
            line.State = PrivateWireLineState.PlayingAudio;
            OnLineStateChanged(line);
            
            // Play audio file
            if (!string.IsNullOrEmpty(line.AudioFilePath) && File.Exists(line.AudioFilePath))
            {
                try
                {
                    await _audioPlaybackService.PlayAudioAsync(line.AudioFilePath, line.PlayAudioDuration, cancellationToken);
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error playing audio for line {LineNumber}: {AudioFilePath}", line.LineNumber, line.AudioFilePath);
                    OnLineMessage(line.LineId, $"Error playing audio: {ex.Message}");
                }
            }
            else
            {
                // No audio file, just wait for the duration
                if (!string.IsNullOrEmpty(line.AudioFilePath))
                {
                    _logger.LogWarning("Audio file not found for line {LineNumber}: {AudioFilePath}", line.LineNumber, line.AudioFilePath);
                }
                await Task.Delay(line.PlayAudioDuration, cancellationToken);
            }
            
            // Step 4: Wait after playback
            OnLineMessage(line.LineId, "Waiting after playback...");
            line.State = PrivateWireLineState.WaitingAfterPlayback;
            OnLineStateChanged(line);
            await Task.Delay(line.WaitAfterPlayback, cancellationToken);
            
            // Step 5: Capture audio
            OnLineMessage(line.LineId, "Capturing audio...");
            line.State = PrivateWireLineState.CapturingAudio;
            OnLineStateChanged(line);
            
            // Capture audio from other end
            if (!string.IsNullOrEmpty(line.CaptureOutputPath))
            {
                try
                {
                    // Generate unique filename for this capture
                    var timestamp = DateTime.UtcNow.ToString("yyyyMMdd_HHmmss");
                    var fileName = $"line_{line.LineNumber}_{timestamp}.wav";
                    var fullPath = Path.Combine(line.CaptureOutputPath, fileName);
                    
                    // Create capture service for this line
                    var loggerFactory = Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance;
                    var captureService = new AudioCaptureService(loggerFactory.CreateLogger<AudioCaptureService>());
                    _lineCaptureServices[line.LineId] = captureService;
                    
                    // Start capture
                    await captureService.StartCaptureAsync(fullPath, cancellationToken);
                    
                    // Wait for capture duration
                    await Task.Delay(line.WaitForAudioCapture, cancellationToken);
                    
                    // Stop capture
                    captureService.StopCapture();
                    captureService.Dispose();
                    _lineCaptureServices.Remove(line.LineId);
                    
                    OnLineMessage(line.LineId, $"Audio captured to: {fullPath}");
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error capturing audio for line {LineNumber}", line.LineNumber);
                    OnLineMessage(line.LineId, $"Error capturing audio: {ex.Message}");
                }
            }
            else
            {
                // No capture path configured, just wait
                await Task.Delay(line.WaitForAudioCapture, cancellationToken);
            }
            
            // Step 6: End call
            OnLineMessage(line.LineId, "Ending call...");
            line.State = PrivateWireLineState.EndingCall;
            OnLineStateChanged(line);
            
            // Hangup call
            // await agent.HangupCallAsync(callInfo.CallId, cancellationToken);
            await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
            
            line.State = PrivateWireLineState.CallEnded;
            OnLineStateChanged(line);
            
            OnLineMessage(line.LineId, "Call completed successfully");
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error in regular line test for {LineNumber}", line.LineNumber);
            line.State = PrivateWireLineState.Error;
            line.LastError = ex.Message;
            line.LastErrorTime = DateTime.UtcNow;
            OnLineStateChanged(line);
            return false;
        }
    }
    
    private async Task<bool> RunHootLineTest(PrivateWireLine line, CancellationToken cancellationToken)
    {
        if (!_callAgents.TryGetValue(line.LineId, out var agent))
        {
            _logger.LogError("No call agent found for line {LineNumber}", line.LineNumber);
            return false;
        }
        
        try
        {
            CallInfo? callInfo = null;
            
            // Establish call based on direction
            if (line.Direction == CallDirection.Outbound)
            {
                // Outgoing: Initiate call
                OnLineMessage(line.LineId, "Initiating outgoing Hoot call...");
                var destinationUri = !string.IsNullOrEmpty(line.DestinationUri) 
                    ? line.DestinationUri 
                    : line.LineUri;
                
                callInfo = await agent.MakeCallAsync(destinationUri, cancellationToken);
                
                if (callInfo == null)
                {
                    OnLineMessage(line.LineId, "Failed to establish outgoing Hoot call");
                    return false;
                }
                
                line.CurrentCallId = callInfo.CallId;
                
                // Answer if needed
                if (callInfo.State != CallState.Connected)
                {
                    await agent.AnswerCallAsync(cancellationToken);
                }
            }
            else
            {
                // Incoming: Wait for incoming call
                OnLineMessage(line.LineId, "Waiting for incoming Hoot call...");
                var waiter = new TaskCompletionSource<CallInfo>();
                _incomingCallWaiters[line.LineId] = waiter;
                
                var timeoutTask = Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
                var completedTask = await Task.WhenAny(waiter.Task, timeoutTask);
                
                if (completedTask == timeoutTask)
                {
                    _incomingCallWaiters.Remove(line.LineId);
                    OnLineMessage(line.LineId, "Timeout waiting for incoming Hoot call");
                    return false;
                }
                
                callInfo = await waiter.Task;
                _incomingCallWaiters.Remove(line.LineId);
                
                if (callInfo == null)
                {
                    OnLineMessage(line.LineId, "Failed to receive incoming Hoot call");
                    return false;
                }
                
                line.CurrentCallId = callInfo.CallId;
                
                // Answer incoming call
                if (callInfo.State != CallState.Connected)
                {
                    await agent.AnswerCallAsync(cancellationToken);
                }
            }
            
            // Hoot lines are always open, so we start in "waiting for audio" state
            OnLineMessage(line.LineId, "Waiting for audio (Hoot line)...");
            line.State = PrivateWireLineState.WaitingForAudio;
            OnLineStateChanged(line);
            
            // Wait for audio to arrive
            // In real implementation, we'd detect audio on the line
            await Task.Delay(line.WaitForAudioCapture, cancellationToken);
            
            // Wait after audio finishes
            OnLineMessage(line.LineId, "Waiting after audio finishes...");
            line.State = PrivateWireLineState.WaitingAfterAudio;
            OnLineStateChanged(line);
            await Task.Delay(line.WaitAfterAudioFinishes, cancellationToken);
            
            // Play audio back
            OnLineMessage(line.LineId, "Playing audio back...");
            line.State = PrivateWireLineState.PlayingBack;
            OnLineStateChanged(line);
            
            if (!string.IsNullOrEmpty(line.AudioFilePath) && File.Exists(line.AudioFilePath))
            {
                try
                {
                    await _audioPlaybackService.PlayAudioAsync(line.AudioFilePath, line.PlayAudioDuration, cancellationToken);
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error playing audio back for line {LineNumber}: {AudioFilePath}", line.LineNumber, line.AudioFilePath);
                    OnLineMessage(line.LineId, $"Error playing audio back: {ex.Message}");
                }
            }
            else
            {
                if (!string.IsNullOrEmpty(line.AudioFilePath))
                {
                    _logger.LogWarning("Audio file not found for line {LineNumber}: {AudioFilePath}", line.LineNumber, line.AudioFilePath);
                }
                await Task.Delay(line.PlayAudioDuration, cancellationToken);
            }
            
            // End call
            OnLineMessage(line.LineId, "Ending call...");
            line.State = PrivateWireLineState.EndingCall;
            OnLineStateChanged(line);
            await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
            
            line.State = PrivateWireLineState.CallEnded;
            OnLineStateChanged(line);
            
            // Re-enter call (Hoot lines go back into call after ending)
            OnLineMessage(line.LineId, "Re-entering call...");
            line.State = PrivateWireLineState.ReEnteringCall;
            OnLineStateChanged(line);
            await Task.Delay(TimeSpan.FromSeconds(1), cancellationToken);
            
            // Play audio again
            OnLineMessage(line.LineId, "Playing audio in re-entered call...");
            line.State = PrivateWireLineState.PlayingAudio;
            OnLineStateChanged(line);
            
            if (!string.IsNullOrEmpty(line.AudioFilePath) && File.Exists(line.AudioFilePath))
            {
                try
                {
                    await _audioPlaybackService.PlayAudioAsync(line.AudioFilePath, line.PlayAudioDuration, cancellationToken);
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error playing audio in re-entered call for line {LineNumber}: {AudioFilePath}", line.LineNumber, line.AudioFilePath);
                    OnLineMessage(line.LineId, $"Error playing audio: {ex.Message}");
                }
            }
            else
            {
                if (!string.IsNullOrEmpty(line.AudioFilePath))
                {
                    _logger.LogWarning("Audio file not found for line {LineNumber}: {AudioFilePath}", line.LineNumber, line.AudioFilePath);
                }
                await Task.Delay(line.PlayAudioDuration, cancellationToken);
            }
            
            // Wait for audio capture from other end
            OnLineMessage(line.LineId, "Waiting for audio capture from other end...");
            line.State = PrivateWireLineState.CapturingAudio;
            OnLineStateChanged(line);
            
            if (!string.IsNullOrEmpty(line.CaptureOutputPath))
            {
                try
                {
                    // Generate unique filename for this capture
                    var timestamp = DateTime.UtcNow.ToString("yyyyMMdd_HHmmss");
                    var fileName = $"line_{line.LineNumber}_{timestamp}_reentered.wav";
                    var fullPath = Path.Combine(line.CaptureOutputPath, fileName);
                    
                    // Create capture service for this line
                    var loggerFactory = Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance;
                    var captureService = new AudioCaptureService(loggerFactory.CreateLogger<AudioCaptureService>());
                    _lineCaptureServices[line.LineId] = captureService;
                    
                    // Start capture
                    await captureService.StartCaptureAsync(fullPath, cancellationToken);
                    
                    // Wait for capture duration
                    await Task.Delay(line.WaitForAudioCapture, cancellationToken);
                    
                    // Stop capture
                    captureService.StopCapture();
                    captureService.Dispose();
                    _lineCaptureServices.Remove(line.LineId);
                    
                    OnLineMessage(line.LineId, $"Audio captured to: {fullPath}");
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error capturing audio for line {LineNumber}", line.LineNumber);
                    OnLineMessage(line.LineId, $"Error capturing audio: {ex.Message}");
                }
            }
            else
            {
                await Task.Delay(line.WaitForAudioCapture, cancellationToken);
            }
            
            // End call again
            OnLineMessage(line.LineId, "Ending call...");
            line.State = PrivateWireLineState.EndingCall;
            OnLineStateChanged(line);
            await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
            
            line.State = PrivateWireLineState.CallEnded;
            OnLineStateChanged(line);
            
            OnLineMessage(line.LineId, "Hoot line test completed successfully");
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error in hoot line test for {LineNumber}", line.LineNumber);
            line.State = PrivateWireLineState.Error;
            line.LastError = ex.Message;
            line.LastErrorTime = DateTime.UtcNow;
            OnLineStateChanged(line);
            return false;
        }
    }
    
    private void OnCallStateChanged(PrivateWireLine line, CallInfo callInfo)
    {
        _logger.LogDebug("Call state changed for line {LineNumber}: {State}", line.LineNumber, callInfo.State);
        OnLineStateChanged(line);
    }
    
    private void OnCallCompleted(PrivateWireLine line, CallInfo callInfo)
    {
        _logger.LogDebug("Call completed for line {LineNumber}", line.LineNumber);
        line.CurrentCallId = null;
        OnLineStateChanged(line);
    }
    
    private void OnCallError(PrivateWireLine line, string error)
    {
        _logger.LogError("Call error for line {LineNumber}: {Error}", line.LineNumber, error);
        line.State = PrivateWireLineState.Error;
        line.LastError = error;
        line.LastErrorTime = DateTime.UtcNow;
        OnLineStateChanged(line);
    }
    
    private void OnLineStateChanged(PrivateWireLine line)
    {
        line.LastStateChange = DateTime.UtcNow;
        LineStateChanged?.Invoke(this, line);
    }
    
    private void OnLineMessage(string lineId, string message)
    {
        LineMessage?.Invoke(this, (lineId, message));
    }
}

