using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using System.Net.Sockets;
using System.Net;

namespace EnterpriseUC.LoadTest.Cisco;

/// <summary>
/// Jabber Client Call Agent that implements Built-in Bridge (BiB) recording
/// 
/// Flow:
/// 1. Makes normal SIP call through CUCM (via SIPCallAgent)
/// 2. CUCM detects call via JTAPI CallObserver
/// 3. CUCM requests recording endpoint from VR system via JTAPI
/// 4. VR system provides IP:port from pool
/// 5. CUCM provides recording endpoint to Jabber client (via SIP INFO or similar)
/// 6. Jabber client bridges audio to both call destination AND recording server
/// 
/// The Jabber client does the bridging, not CUCM.
/// </summary>
public class JabberCallAgent : ICallAgent
{
    private readonly SIPCallAgent _sipCallAgent;
    private readonly ILogger<JabberCallAgent> _logger;
    private readonly JTAPIConnection? _jtapiConnection;
    private readonly string _agentId;
    private readonly string _fromUri;
    private CallInfo? _currentCall;
    private CallState _state = CallState.Idle;
    private TcpClient? _recordingClient;
    private NetworkStream? _recordingStream;
    private Task? _recordingTask;
    private CancellationTokenSource? _recordingCts;
    
    public string AgentId => _agentId;
    public string FromUri => _fromUri;
    public CallState State => _state;
    public CallInfo? CurrentCall => _currentCall;
    
    public event EventHandler<CallInfo>? CallStateChanged;
    public event EventHandler<CallInfo>? CallCompleted;
    public event EventHandler<string>? ErrorOccurred;
    
    public JabberCallAgent(
        SIPCallAgent sipCallAgent,
        string agentId,
        string fromUri,
        ILogger<JabberCallAgent> logger,
        JTAPIConnection? jtapiConnection = null)
    {
        _sipCallAgent = sipCallAgent;
        _agentId = agentId;
        _fromUri = fromUri;
        _logger = logger;
        _jtapiConnection = jtapiConnection;
        
        // Forward events from SIP call agent
        _sipCallAgent.CallStateChanged += (sender, callInfo) =>
        {
            _currentCall = callInfo;
            _state = callInfo.State;
            CallStateChanged?.Invoke(this, callInfo);
        };
        
        _sipCallAgent.CallCompleted += (sender, callInfo) =>
        {
            CallCompleted?.Invoke(this, callInfo);
        };
        
        _sipCallAgent.ErrorOccurred += (sender, error) =>
        {
            ErrorOccurred?.Invoke(this, error);
        };
    }
    
    public async Task<bool> InitializeAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            _logger.LogInformation("Initializing Jabber call agent {AgentId} with URI {FromUri}", _agentId, _fromUri);
            
            // Initialize underlying SIP call agent
            var initialized = await _sipCallAgent.InitializeAsync(cancellationToken);
            if (!initialized)
            {
                return false;
            }
            
            _logger.LogInformation("Jabber call agent {AgentId} initialized successfully", _agentId);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to initialize Jabber call agent");
            ErrorOccurred?.Invoke(this, ex.Message);
            return false;
        }
    }
    
    public async Task<CallInfo> MakeCallAsync(string toUri, CancellationToken cancellationToken = default)
    {
        if (_state != CallState.Idle)
        {
            throw new InvalidOperationException($"Cannot make call in state {_state}");
        }
        
        try
        {
            _state = CallState.Initiating;
            _currentCall = new CallInfo
            {
                CallId = Guid.NewGuid().ToString(),
                FromUri = _fromUri,
                ToUri = toUri,
                Direction = CallDirection.Outbound,
                State = CallState.Initiating,
                StartTime = DateTime.UtcNow
            };
            
            CallStateChanged?.Invoke(this, _currentCall);
            
            _logger.LogInformation("Jabber client making call from {FromUri} to {ToUri}", _fromUri, toUri);
            
            // Make normal SIP call through CUCM
            var callInfo = await _sipCallAgent.MakeCallAsync(toUri, cancellationToken);
            _currentCall = callInfo;
            _state = callInfo.State;
            
            // When call is connected, CUCM should detect it via JTAPI and provide recording endpoint
            if (callInfo.State == CallState.Connected)
            {
                _logger.LogInformation("Call connected, waiting for CUCM to provide recording endpoint via JTAPI");
                
                // In real implementation, CUCM would send recording endpoint via SIP INFO or similar
                // For now, we'll simulate getting it from JTAPI
                await SetupRecordingBridgeAsync(callInfo, cancellationToken);
            }
            
            return _currentCall;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to make call");
            _state = CallState.Failed;
            if (_currentCall != null)
            {
                _currentCall.State = CallState.Failed;
                _currentCall.EndTime = DateTime.UtcNow;
            }
            ErrorOccurred?.Invoke(this, ex.Message);
            throw;
        }
    }
    
    /// <summary>
    /// Setup recording bridge: Get recording endpoint from CUCM via JTAPI and connect to recording server
    /// </summary>
    private async Task SetupRecordingBridgeAsync(CallInfo callInfo, CancellationToken cancellationToken)
    {
        try
        {
            if (_jtapiConnection == null || !_jtapiConnection.IsConnected)
            {
                _logger.LogWarning("JTAPI connection not available, skipping recording bridge setup");
                return;
            }
            
            _logger.LogInformation("Requesting recording endpoint from CUCM via JTAPI for call {CallId}", callInfo.CallId);
            
            // CUCM via JTAPI requests recording endpoint from VR system
            // VR system provides IP:port from pool
            var recordingEndpoint = await _jtapiConnection.TriggerBIBRecordingAsync(
                callInfo.CallId,
                callInfo.FromUri,
                callInfo.ToUri,
                cancellationToken);
            
            if (recordingEndpoint == null)
            {
                _logger.LogWarning("No recording endpoint provided by CUCM for call {CallId}", callInfo.CallId);
                return;
            }
            
            _logger.LogInformation("CUCM provided recording endpoint {Endpoint} for call {CallId}. Jabber client connecting to recording server...", 
                recordingEndpoint, callInfo.CallId);
            
            // Jabber client connects to recording server
            await ConnectToRecordingServerAsync(recordingEndpoint, cancellationToken);
            
            // Start streaming audio to recording server (in addition to the call)
            await StartRecordingStreamAsync(cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to setup recording bridge");
            // Don't fail the call if recording setup fails
        }
    }
    
    /// <summary>
    /// Connect Jabber client to recording server
    /// </summary>
    private async Task ConnectToRecordingServerAsync(RecordingEndpoint endpoint, CancellationToken cancellationToken)
    {
        try
        {
            _recordingClient = new TcpClient();
            await _recordingClient.ConnectAsync(endpoint.Host, endpoint.Port);
            _recordingStream = _recordingClient.GetStream();
            
            _logger.LogInformation("Jabber client connected to recording server {Host}:{Port}", endpoint.Host, endpoint.Port);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to connect to recording server {Host}:{Port}", endpoint.Host, endpoint.Port);
            throw;
        }
    }
    
    /// <summary>
    /// Start streaming audio to recording server (Jabber client bridges audio)
    /// </summary>
    private async Task StartRecordingStreamAsync(CancellationToken cancellationToken)
    {
        if (_recordingStream == null)
        {
            return;
        }
        
        _recordingCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        
        _recordingTask = Task.Run(async () =>
        {
            try
            {
                _logger.LogInformation("Jabber client starting audio stream to recording server");
                
                // In real implementation, this would:
                // 1. Capture audio from the call (RTP stream)
                // 2. Stream the same audio to recording server
                // 3. Continue until call ends
                
                // For now, simulate streaming
                var buffer = new byte[1024];
                while (!_recordingCts.Token.IsCancellationRequested && _state == CallState.Connected)
                {
                    // Simulate audio streaming
                    await Task.Delay(20, _recordingCts.Token); // ~50ms chunks
                    
                    // In real implementation, read from RTP stream and write to recording server
                    // await _recordingStream.WriteAsync(buffer, 0, bytesRead, _recordingCts.Token);
                }
                
                _logger.LogInformation("Jabber client stopped audio stream to recording server");
            }
            catch (OperationCanceledException)
            {
                // Expected when call ends
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error streaming audio to recording server");
            }
        }, _recordingCts.Token);
    }
    
    public async Task AnswerCallAsync(CancellationToken cancellationToken = default)
    {
        // Delegate to underlying SIP call agent
        await _sipCallAgent.AnswerCallAsync(cancellationToken);
        
        // Update state from SIP agent
        _state = _sipCallAgent.State;
        if (_currentCall != null)
        {
            _currentCall.State = _state;
        }
    }
    
    public async Task HangupAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            _logger.LogInformation("Jabber client hanging up call");
            
            // Stop recording stream
            _recordingCts?.Cancel();
            if (_recordingTask != null)
            {
                await _recordingTask;
            }
            
            // Close recording connection
            _recordingStream?.Close();
            _recordingClient?.Close();
            
            // Hangup SIP call
            await _sipCallAgent.HangupAsync(cancellationToken);
            
            _state = CallState.Terminated;
            if (_currentCall != null)
            {
                _currentCall.State = CallState.Terminated;
                _currentCall.EndTime = DateTime.UtcNow;
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error hanging up call");
            throw;
        }
    }
    
    public Task HoldAsync(CancellationToken cancellationToken = default)
    {
        // Delegate to underlying SIP call agent
        return _sipCallAgent.HoldAsync(cancellationToken);
    }
    
    public Task UnholdAsync(CancellationToken cancellationToken = default)
    {
        // Delegate to underlying SIP call agent
        return _sipCallAgent.UnholdAsync(cancellationToken);
    }
    
    public Task TransferAsync(string targetUri, CancellationToken cancellationToken = default)
    {
        // Delegate to underlying SIP call agent
        return _sipCallAgent.TransferAsync(targetUri, cancellationToken);
    }
    
    public void Dispose()
    {
        _recordingCts?.Cancel();
        _recordingTask?.Dispose();
        _recordingStream?.Dispose();
        _recordingClient?.Dispose();
        _sipCallAgent?.Dispose();
    }
}

