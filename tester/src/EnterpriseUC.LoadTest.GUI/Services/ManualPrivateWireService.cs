using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.Engine.Services;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Service for managing manual private wire testing - handles SIP connections, calls, and audio
/// </summary>
public class ManualPrivateWireService : IDisposable
{
    private readonly ILogger<ManualPrivateWireService> _logger;
    private readonly PJSIPManager _pjsipManager;
    private readonly AudioPlaybackService _audioPlaybackService;
    private readonly Dictionary<string, SIPCallAgent> _lineAgents = new();
    private readonly Dictionary<string, AudioCaptureService> _lineCaptureServices = new();
    private readonly Dictionary<string, CallInfo?> _activeCalls = new();
    private bool _disposed = false;
    private bool _isConnected = false;

    private string? _sbcHost;
    private int _sbcPort;
    
    public event EventHandler<SipEvent>? SipEventOccurred;
    public event EventHandler<(string LineId, CallInfo CallInfo)>? CallStateChanged;
    
    public bool IsConnected => _isConnected;
    
    public ManualPrivateWireService(
        ILogger<ManualPrivateWireService> logger,
        PJSIPManager pjsipManager,
        AudioPlaybackService audioPlaybackService)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
        _audioPlaybackService = audioPlaybackService;
    }
    
    /// <summary>
    /// Connect to SBC and register all lines
    /// </summary>
    public async Task<bool> ConnectToSbcAsync(
        string sbcHost,
        int sbcPort,
        string sbcTransport,
        bool useSrtp,
        string? sbcUsername = null,
        string? sbcPassword = null,
        string? sbcRealm = null,
        CancellationToken cancellationToken = default)
    {
        try
        {
            _logger.LogInformation("Connecting to SBC: {SbcHost}:{SbcPort} ({Transport})", sbcHost, sbcPort, sbcTransport);

            _sbcHost = sbcHost;
            _sbcPort = sbcPort;
            
            // Initialize PJSIP if not already initialized
            if (!_pjsipManager.IsInitialized)
            {
                var initialized = await _pjsipManager.InitializeAsync(
                    sbcHost,
                    sbcPort,
                    sbcTransport,
                    useSrtp,
                    cancellationToken);
                
                if (!initialized)
                {
                    _logger.LogError("Failed to initialize PJSIP for SBC connection");
                    return false;
                }
            }
            
            _isConnected = true;
            _logger.LogInformation("Connected to SBC successfully");
            
            // Emit connection event
            EmitSipEvent(new SipEvent
            {
                LineId = "SBC",
                LineNumber = "SBC",
                EventType = SipEventType.Register,
                Message = $"REGISTER {sbcHost}:{sbcPort}",
                Direction = "→",
                Details = $"Connected to SBC via {sbcTransport}"
            });
            
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to connect to SBC");
            _isConnected = false;
            return false;
        }
    }
    
    /// <summary>
    /// Disconnect from SBC
    /// </summary>
    public async Task DisconnectFromSbcAsync()
    {
        try
        {
            _logger.LogInformation("Disconnecting from SBC");
            
            // Hangup all active calls
            foreach (var lineId in _activeCalls.Keys.ToList())
            {
                await HangupCallAsync(lineId);
            }
            
            // Dispose all call agents
            foreach (var agent in _lineAgents.Values)
            {
                agent?.Dispose();
            }
            _lineAgents.Clear();
            _activeCalls.Clear();
            
            _isConnected = false;
            
            EmitSipEvent(new SipEvent
            {
                LineId = "SBC",
                LineNumber = "SBC",
                EventType = SipEventType.Unregister,
                Message = "UNREGISTER",
                Direction = "→",
                Details = "Disconnected from SBC"
            });
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error disconnecting from SBC");
        }
    }
    
    /// <summary>
    /// Register a line with the SBC
    /// </summary>
    public async Task<bool> RegisterLineAsync(
        string lineId,
        string applicationEndUri,
        string? username = null,
        string? password = null,
        string? realm = null,
        CancellationToken cancellationToken = default)
    {
        try
        {
            if (!_isConnected)
            {
                _logger.LogWarning("Cannot register line - not connected to SBC");
                return false;
            }

            if (string.IsNullOrWhiteSpace(applicationEndUri))
            {
                _logger.LogWarning("Cannot register line {LineId} - Application End URI is empty", lineId);
                return false;
            }

            var normalizedApplicationEndUri = applicationEndUri.Trim();
            if (!normalizedApplicationEndUri.StartsWith("sip:", StringComparison.OrdinalIgnoreCase) &&
                !normalizedApplicationEndUri.StartsWith("sips:", StringComparison.OrdinalIgnoreCase))
            {
                normalizedApplicationEndUri = $"sip:{normalizedApplicationEndUri}";
            }

            // If user part is missing, try to build a usable AoR identity from the provided username and SBC host.
            if (!normalizedApplicationEndUri.Contains('@') && !string.IsNullOrWhiteSpace(username) && !string.IsNullOrWhiteSpace(_sbcHost))
            {
                normalizedApplicationEndUri = $"sip:{username}@{_sbcHost}";
            }

            if (!normalizedApplicationEndUri.Contains('@'))
            {
                _logger.LogWarning("Cannot register line {LineId} - Application End URI must include a user and domain (e.g. sip:1001@pbx)");
                return false;
            }
            
            if (_lineAgents.ContainsKey(lineId))
            {
                _logger.LogWarning("Line {LineId} already registered", lineId);
                return true;
            }
            
            _logger.LogInformation("Registering line {LineId} with URI {ApplicationEndUri}", lineId, normalizedApplicationEndUri);
            
            // Create SIP call agent for this line
            var loggerFactory = Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance;
            var agent = new SIPCallAgent(
                _pjsipManager,
                lineId,
                normalizedApplicationEndUri,
                loggerFactory.CreateLogger<SIPCallAgent>());

            // Apply authentication + registrar so Asterisk/PBX can match this UA to the correct endpoint/AOR.
            if (!string.IsNullOrWhiteSpace(username) &&
                !string.IsNullOrWhiteSpace(password) &&
                !string.IsNullOrWhiteSpace(_sbcHost) &&
                _sbcPort > 0)
            {
                var effectiveRealm = string.IsNullOrWhiteSpace(realm) ? _sbcHost : realm;
                var registrarUri = $"sip:{_sbcHost}:{_sbcPort}";
                agent.SetTrunkCredentials(username, password, effectiveRealm!, registrarUri);
            }
            
            // Subscribe to call events
            agent.CallStateChanged += (s, callInfo) => OnCallStateChanged(lineId, callInfo);
            agent.CallCompleted += (s, callInfo) => OnCallCompleted(lineId, callInfo);
            agent.ErrorOccurred += (s, error) => OnCallError(lineId, error);
            
            // Initialize the agent (creates SIP account)
            var initialized = await agent.InitializeAsync(cancellationToken);
            if (!initialized)
            {
                _logger.LogError("Failed to initialize SIP call agent for line {LineId}", lineId);
                return false;
            }
            
            _lineAgents[lineId] = agent;
            
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.Register,
                Message = $"REGISTER {normalizedApplicationEndUri}",
                Direction = "→",
                Details = "Line registered with SBC"
            });
            
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to register line {LineId}", lineId);
            return false;
        }
    }
    
    /// <summary>
    /// Unregister a line
    /// </summary>
    public async Task UnregisterLineAsync(string lineId)
    {
        try
        {
            if (_lineAgents.TryGetValue(lineId, out var agent))
            {
                // Hangup any active call
                await HangupCallAsync(lineId);
                
                agent.Dispose();
                _lineAgents.Remove(lineId);
                _activeCalls.Remove(lineId);
                
                EmitSipEvent(new SipEvent
                {
                    LineId = lineId,
                    LineNumber = lineId,
                    EventType = SipEventType.Unregister,
                    Message = "UNREGISTER",
                    Direction = "→",
                    Details = "Line unregistered"
                });
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error unregistering line {LineId}", lineId);
        }
    }
    
    /// <summary>
    /// Initiate a call on a line
    /// </summary>
    public async Task<bool> MakeCallAsync(
        string lineId,
        string farEndUri,
        string? farEndDisplayName = null,
        string? contactUri = null,
        CancellationToken cancellationToken = default)
    {
        try
        {
            if (!_lineAgents.TryGetValue(lineId, out var agent))
            {
                _logger.LogError("Line {LineId} not registered", lineId);
                return false;
            }
            
            _logger.LogInformation("Making call from line {LineId} to {FarEndUri}", lineId, farEndUri);
            
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.Invite,
                Message = $"INVITE {farEndUri}",
                Direction = "→",
                Details = $"Initiating call to {farEndUri}"
            });
            
            // Make the call
            var callInfo = await agent.MakeCallAsync(farEndUri, farEndDisplayName, contactUri, cancellationToken);
            _activeCalls[lineId] = callInfo;
            
            // Emit events for call state changes
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.CallInitiated,
                Message = "Call Initiated",
                Direction = "→",
                Details = $"Call ID: {callInfo.CallId}"
            });
            
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to make call on line {LineId}", lineId);
            
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.Error,
                Message = "Call Failed",
                Direction = "→",
                Details = ex.Message
            });
            
            return false;
        }
    }
    
    /// <summary>
    /// Hangup a call on a line
    /// </summary>
    public async Task HangupCallAsync(string lineId)
    {
        try
        {
            if (!_lineAgents.TryGetValue(lineId, out var agent))
            {
                return;
            }
            
            _logger.LogInformation("Hanging up call on line {LineId}", lineId);
            
            // Stop audio capture if active
            if (_lineCaptureServices.TryGetValue(lineId, out var captureService))
            {
                captureService.StopCapture();
                captureService.Dispose();
                _lineCaptureServices.Remove(lineId);
            }
            
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.Bye,
                Message = "BYE",
                Direction = "→",
                Details = "Terminating call"
            });
            
            await agent.HangupAsync();
            
            _activeCalls.Remove(lineId);
            
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.CallDisconnected,
                Message = "Call Disconnected",
                Direction = "↔",
                Details = "Call terminated"
            });
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error hanging up call on line {LineId}", lineId);
        }
    }
    
    /// <summary>
    /// Start audio capture for a line
    /// </summary>
    public async Task StartAudioCaptureAsync(
        string lineId,
        string outputFilePath,
        CancellationToken cancellationToken = default)
    {
        try
        {
            if (_lineCaptureServices.ContainsKey(lineId))
            {
                _logger.LogWarning("Audio capture already active for line {LineId}", lineId);
                return;
            }
            
            var loggerFactory = Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance;
            var captureService = new AudioCaptureService(loggerFactory.CreateLogger<AudioCaptureService>());
            _lineCaptureServices[lineId] = captureService;
            
            await captureService.StartCaptureAsync(outputFilePath, cancellationToken);
            
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.AudioReceived,
                Message = "Audio Capture Started",
                Direction = "←",
                Details = $"Capturing to: {outputFilePath}"
            });
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to start audio capture for line {LineId}", lineId);
        }
    }
    
    /// <summary>
    /// Toggle speaker for a line (for monitoring)
    /// </summary>
    public async Task ToggleSpeakerAsync(string lineId, bool enable, CancellationToken cancellationToken = default)
    {
        try
        {
            // Enable/disable speaker routing for this line
            // In a full implementation, this would route audio to/from the speaker device
            _logger.LogInformation("Speaker {State} for line {LineId}", enable ? "enabled" : "disabled", lineId);
            
            // Emit event
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.AudioReceived,
                Message = enable ? "Speaker Enabled (Monitoring)" : "Speaker Disabled",
                Direction = "↔",
                Details = enable ? "Line is now being monitored on speaker" : "Monitoring disabled"
            });
            
            await Task.CompletedTask;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error toggling speaker for line {LineId}", lineId);
        }
    }
    
    /// <summary>
    /// Stop audio capture for a line
    /// </summary>
    public void StopAudioCapture(string lineId)
    {
        try
        {
            if (_lineCaptureServices.TryGetValue(lineId, out var captureService))
            {
                captureService.StopCapture();
                captureService.Dispose();
                _lineCaptureServices.Remove(lineId);
                
                EmitSipEvent(new SipEvent
                {
                    LineId = lineId,
                    LineNumber = lineId,
                    EventType = SipEventType.AudioReceived,
                    Message = "Audio Capture Stopped",
                    Direction = "←",
                    Details = "Audio capture terminated"
                });
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error stopping audio capture for line {LineId}", lineId);
        }
    }
    
    private void OnCallStateChanged(string lineId, CallInfo callInfo)
    {
        _logger.LogDebug("Call state changed for line {LineId}: {State}", lineId, callInfo.State);
        
        _activeCalls[lineId] = callInfo;
        
        // Emit SIP events based on call state
        SipEventType? eventType = callInfo.State switch
        {
            CallState.Ringing => SipEventType.Response180,
            CallState.Connected => SipEventType.CallConnected,
            CallState.Terminated => SipEventType.CallDisconnected,
            CallState.Failed => SipEventType.CallFailed,
            _ => null
        };
        
        if (eventType.HasValue)
        {
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = eventType.Value,
                Message = callInfo.State.ToString(),
                Direction = callInfo.Direction == CallDirection.Outbound ? "→" : "←",
                Details = $"Call state: {callInfo.State}"
            });
        }
        
        // Emit RTP events when call is connected
        if (callInfo.State == CallState.Connected)
        {
            EmitSipEvent(new SipEvent
            {
                LineId = lineId,
                LineNumber = lineId,
                EventType = SipEventType.RtpStarted,
                Message = "RTP Started",
                Direction = "↔",
                Details = "RTP media stream active"
            });
        }
        
        CallStateChanged?.Invoke(this, (lineId, callInfo));
    }
    
    private void OnCallCompleted(string lineId, CallInfo callInfo)
    {
        _logger.LogDebug("Call completed for line {LineId}", lineId);
        
        EmitSipEvent(new SipEvent
        {
            LineId = lineId,
            LineNumber = lineId,
            EventType = SipEventType.RtpStopped,
            Message = "RTP Stopped",
            Direction = "↔",
            Details = "RTP media stream terminated"
        });
        
        _activeCalls.Remove(lineId);
    }
    
    private void OnCallError(string lineId, string error)
    {
        _logger.LogError("Call error for line {LineId}: {Error}", lineId, error);
        
        EmitSipEvent(new SipEvent
        {
            LineId = lineId,
            LineNumber = lineId,
            EventType = SipEventType.Error,
            Message = "Call Error",
            Direction = "→",
            Details = error
        });
    }
    
    private void EmitSipEvent(SipEvent sipEvent)
    {
        SipEventOccurred?.Invoke(this, sipEvent);
    }
    
    public void Dispose()
    {
        if (_disposed) return;
        
        DisconnectFromSbcAsync().GetAwaiter().GetResult();
        
        foreach (var captureService in _lineCaptureServices.Values)
        {
            captureService?.Dispose();
        }
        _lineCaptureServices.Clear();
        
        _disposed = true;
    }
}

