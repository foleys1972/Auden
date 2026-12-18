using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.SIP;

/// <summary>
/// SIP-based call agent implementation using PJSIP
/// </summary>
public class SIPCallAgent : ICallAgent
{
    private readonly PJSIP.PJSIPManager _pjsipManager;
    private readonly ILogger<SIPCallAgent> _logger;
    private readonly CodecNegotiator _codecNegotiator;
    private readonly string _agentId;
    private readonly string _fromUri;
    private List<SipCodec> _preferredCodecs = new();
    private CodecConfiguration? _codecConfiguration;
    private int _accountId;
    private int? _currentCallId;
    private CallInfo? _currentCall;
    private CallState _state = CallState.Idle;
    
    // Audio configuration for outbound calls
    private string? _audioFile;
    private bool _generateTone = false;
    private int _toneFrequency = 1000;
    // IVR message looping settings
    private int _playbackLoops = 1;
    private bool _loopUntilDisconnect = false;
    
    // Trunk authentication credentials (optional)
    private string? _trunkUsername;
    private string? _trunkPassword;
    private string? _trunkRealm;
    private string? _registrarUri;
    
    public string AgentId => _agentId;
    public string FromUri => _fromUri;
    public CallState State => _state;
    public CallInfo? CurrentCall => _currentCall;
    
    public event EventHandler<CallInfo>? CallStateChanged;
    public event EventHandler<CallInfo>? CallCompleted;
    public event EventHandler<string>? ErrorOccurred;
    
    public SIPCallAgent(
        PJSIP.PJSIPManager pjsipManager,
        string agentId,
        string fromUri,
        ILogger<SIPCallAgent> logger)
    {
        _pjsipManager = pjsipManager;
        _agentId = agentId;
        _fromUri = fromUri;
        _logger = logger;
        
        // Create logger for CodecNegotiator - pass null since it's optional
        _codecNegotiator = new CodecNegotiator(null);
        
        // Default codec preference
        _preferredCodecs = new List<SipCodec> 
        { 
            SipCodec.PCMA, 
            SipCodec.PCMU, 
            SipCodec.G722, 
            SipCodec.G729 
        };
    }
    
    /// <summary>
    /// Set trunk authentication credentials for registration
    /// </summary>
    public void SetTrunkCredentials(string username, string password, string realm, string registrarUri)
    {
        _trunkUsername = username;
        _trunkPassword = password;
        _trunkRealm = realm;
        _registrarUri = registrarUri;
        _logger.LogInformation("Set trunk credentials for agent {AgentId}: Username={Username}, Realm={Realm}, Registrar={RegistrarUri}", 
            _agentId, username, realm, registrarUri);
    }
    
    /// <summary>
    /// Set preferred codecs for this agent
    /// </summary>
    public void SetPreferredCodecs(List<SipCodec> codecs, CodecConfiguration? config = null)
    {
        _preferredCodecs = codecs ?? new List<SipCodec>();
        _codecConfiguration = config;
        _logger.LogInformation("Set preferred codecs for agent {AgentId}: {Codecs}", 
            _agentId, string.Join(", ", _preferredCodecs));
    }
    
    /// <summary>
    /// Set audio configuration for outbound calls
    /// </summary>
    public void SetAudioConfiguration(string? audioFile, bool generateTone = false, int toneFrequency = 1000)
    {
        SetAudioConfiguration(audioFile, generateTone, toneFrequency, 1, false);
    }
    
    /// <summary>
    /// Set audio configuration for outbound calls with IVR message looping
    /// </summary>
    public void SetAudioConfiguration(string? audioFile, bool generateTone, int toneFrequency, int playbackLoops, bool loopUntilDisconnect)
    {
        _audioFile = audioFile;
        _generateTone = generateTone;
        _toneFrequency = toneFrequency;
        _playbackLoops = playbackLoops;
        _loopUntilDisconnect = loopUntilDisconnect;
        _logger.LogInformation("Set audio configuration for agent {AgentId}: AudioFile={AudioFile}, GenerateTone={GenerateTone}, ToneFrequency={ToneFrequency}, Loops={Loops}, LoopUntilDisconnect={LoopUntilDisconnect}", 
            _agentId, audioFile ?? "none", generateTone, toneFrequency, playbackLoops, loopUntilDisconnect);
    }
    
    public async Task<bool> InitializeAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            _logger.LogInformation("Initializing SIP call agent {AgentId} with URI {FromUri}", _agentId, _fromUri);
            
            // Use authenticated registration if trunk credentials are provided
            if (!string.IsNullOrEmpty(_trunkUsername) && !string.IsNullOrEmpty(_trunkPassword) && !string.IsNullOrEmpty(_registrarUri))
            {
                _logger.LogInformation("Using authenticated registration for trunk: Username={Username}, Realm={Realm}, Registrar={RegistrarUri}", 
                    _trunkUsername, _trunkRealm ?? "default", _registrarUri);
                _accountId = await _pjsipManager.CreateAccountWithAuthAsync(
                    _fromUri,
                    _registrarUri,
                    _trunkUsername,
                    _trunkPassword,
                    _trunkRealm,
                    null, // extensionPool - not used for trunks
                    null, // userAgent - will use default
                    cancellationToken);
            }
            else
            {
                // Use unauthenticated registration (for extensions that don't need auth, or if credentials not provided)
                _accountId = await _pjsipManager.CreateAccountAsync(_fromUri, _fromUri, cancellationToken);
            }
            
            return _accountId > 0;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to initialize SIP call agent");
            ErrorOccurred?.Invoke(this, ex.Message);
            return false;
        }
    }
    
    /// <summary>
    /// Makes a SIP call (RFC 3261 compliant)
    /// Creates an INVITE request with proper From, To, and Contact headers
    /// </summary>
    public async Task<CallInfo> MakeCallAsync(string toUri, CancellationToken cancellationToken = default)
    {
        return await MakeCallAsync(toUri, null, null, cancellationToken);
    }
    
    /// <summary>
    /// Makes a SIP call with display names and contact URI (RFC 3261 compliant)
    /// </summary>
    /// <param name="toUri">To header URI (RFC 3261)</param>
    /// <param name="toDisplayName">To header display name (optional)</param>
    /// <param name="contactUri">Contact header URI (optional, defaults to FromUri)</param>
    public async Task<CallInfo> MakeCallAsync(string toUri, string? toDisplayName, string? contactUri, CancellationToken cancellationToken = default)
    {
        if (_state != CallState.Idle)
        {
            throw new InvalidOperationException($"Cannot make call in state {_state}");
        }
        
        try
        {
            _state = CallState.Initiating;
            
            // RFC 3261: Generate unique Call-ID for this call
            var callId = Guid.NewGuid().ToString();
            
            _currentCall = new CallInfo
            {
                CallId = callId,
                FromUri = _fromUri,
                ToUri = toUri,
                ToDisplayName = toDisplayName ?? string.Empty,
                ContactUri = contactUri, // RFC 3261: Contact header (defaults to FromUri if null)
                Direction = CallDirection.Outbound,
                State = CallState.Initiating,
                StartTime = DateTime.UtcNow
            };
            
            CallStateChanged?.Invoke(this, _currentCall);
            
            // RFC 3261: Log SIP call details
            _logger.LogInformation("RFC 3261 INVITE: From={FromHeader}, To={ToHeader}, Contact={ContactHeader}", 
                _currentCall.FormatFromHeader(), 
                _currentCall.FormatToHeader(),
                _currentCall.GetContactUri());
            
            // Build SDP offer with preferred codecs
            if (_preferredCodecs.Count > 0)
            {
                var rtpPort = 10000 + Random.Shared.Next(0, 50000); // Random RTP port
                var sdpOffer = _codecNegotiator.BuildSdpOffer(_preferredCodecs, rtpPort);
                _logger.LogInformation("SDP Offer with codecs: {Codecs}", string.Join(", ", _preferredCodecs));
                _currentCall.Metadata["SdpOffer"] = sdpOffer;
            }
            
            // Send INVITE with audio configuration (including IVR message looping)
            _currentCallId = await _pjsipManager.MakeCallAsync(
                _accountId, 
                toUri, 
                _audioFile, 
                _generateTone, 
                _toneFrequency,
                _playbackLoops,
                _loopUntilDisconnect,
                0,
                cancellationToken);
            
            _state = CallState.Ringing;
            _currentCall.State = CallState.Ringing;
            CallStateChanged?.Invoke(this, _currentCall);
            
            // Simulate call progression
            await Task.Delay(1000, cancellationToken);
            
            _state = CallState.Connected;
            _currentCall.State = CallState.Connected;
            _currentCall.ConnectTime = DateTime.UtcNow;
            
            // Simulate codec negotiation (in real implementation, this would come from SDP answer)
            if (_preferredCodecs.Count > 0)
            {
                // Simulate remote offering same codecs (in real scenario, parse from SDP answer)
                var negotiatedCodec = _codecNegotiator.NegotiateCodec(_preferredCodecs, _preferredCodecs);
                if (negotiatedCodec.HasValue)
                {
                    _currentCall.NegotiatedCodec = negotiatedCodec.Value;
                    _logger.LogInformation("Negotiated codec: {Codec}", negotiatedCodec.Value);
                    
                    // If codec quality measurement is enabled, start measuring
                    if (_codecConfiguration?.MeasureAudioQuality == true)
                    {
                        _ = Task.Run(async () => await MeasureCodecQualityAsync(_currentCall, cancellationToken));
                    }
                }
            }
            
            CallStateChanged?.Invoke(this, _currentCall);
            
            return _currentCall;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to make call");
            _state = CallState.Failed;
            if (_currentCall != null)
            {
                _currentCall.State = CallState.Failed;
                _currentCall.ErrorMessage = ex.Message;
                _currentCall.EndTime = DateTime.UtcNow;
            }
            ErrorOccurred?.Invoke(this, ex.Message);
            throw;
        }
    }
    
    public async Task AnswerCallAsync(CancellationToken cancellationToken = default)
    {
        if (_state != CallState.Ringing)
        {
            throw new InvalidOperationException($"Cannot answer call in state {_state}");
        }
        
        if (_currentCallId == null)
        {
            throw new InvalidOperationException("No active call to answer");
        }
        
        try
        {
            _logger.LogInformation("Answering call {CallId}", _currentCallId);
            await _pjsipManager.AnswerCallAsync(_currentCallId.Value, cancellationToken);
            
            _state = CallState.Connected;
            if (_currentCall != null)
            {
                _currentCall.State = CallState.Connected;
                _currentCall.ConnectTime = DateTime.UtcNow;
                CallStateChanged?.Invoke(this, _currentCall);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to answer call");
            ErrorOccurred?.Invoke(this, ex.Message);
            throw;
        }
    }
    
    public async Task HangupAsync(CancellationToken cancellationToken = default)
    {
        if (_currentCallId == null)
        {
            return;
        }
        
        try
        {
            _logger.LogInformation("Hanging up call {CallId}", _currentCallId);
            await _pjsipManager.HangupCallAsync(_currentCallId.Value, cancellationToken);
            
            _state = CallState.Terminated;
            if (_currentCall != null)
            {
                _currentCall.State = CallState.Terminated;
                _currentCall.EndTime = DateTime.UtcNow;
                CallStateChanged?.Invoke(this, _currentCall);
                CallCompleted?.Invoke(this, _currentCall);
            }
            
            _currentCallId = null;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to hangup call");
            ErrorOccurred?.Invoke(this, ex.Message);
        }
    }
    
    public Task HoldAsync(CancellationToken cancellationToken = default)
    {
        if (_state != CallState.Connected)
        {
            throw new InvalidOperationException($"Cannot hold call in state {_state}");
        }
        
        _state = CallState.OnHold;
        if (_currentCall != null)
        {
            _currentCall.State = CallState.OnHold;
            CallStateChanged?.Invoke(this, _currentCall);
        }
        
        return Task.CompletedTask;
    }
    
    public Task UnholdAsync(CancellationToken cancellationToken = default)
    {
        if (_state != CallState.OnHold)
        {
            throw new InvalidOperationException($"Cannot unhold call in state {_state}");
        }
        
        _state = CallState.Connected;
        if (_currentCall != null)
        {
            _currentCall.State = CallState.Connected;
            CallStateChanged?.Invoke(this, _currentCall);
        }
        
        return Task.CompletedTask;
    }
    
    public Task TransferAsync(string targetUri, CancellationToken cancellationToken = default)
    {
        if (_state != CallState.Connected)
        {
            throw new InvalidOperationException($"Cannot transfer call in state {_state}");
        }
        
        _state = CallState.Transferring;
        if (_currentCall != null)
        {
            _currentCall.State = CallState.Transferring;
            CallStateChanged?.Invoke(this, _currentCall);
        }
        
        _logger.LogInformation("Transferring call to {TargetUri}", targetUri);
        return Task.CompletedTask;
    }
    
    /// <summary>
    /// Measure codec quality metrics (MOS, R-Factor, packet loss, jitter)
    /// </summary>
    private async Task MeasureCodecQualityAsync(CallInfo callInfo, CancellationToken cancellationToken)
    {
        try
        {
            // Simulate quality measurement over time
            var startTime = DateTime.UtcNow;
            var measurementInterval = TimeSpan.FromSeconds(5);
            
            while (!cancellationToken.IsCancellationRequested && 
                   callInfo.State == CallState.Connected && 
                   (DateTime.UtcNow - startTime) < TimeSpan.FromMinutes(10))
            {
                await Task.Delay(measurementInterval, cancellationToken);
                
                if (callInfo.State != CallState.Connected)
                    break;
                
                // Simulate quality metrics (in real implementation, these would come from RTP statistics)
                var codecInfo = _codecNegotiator.GetCodecInfo(callInfo.NegotiatedCodec ?? SipCodec.PCMA);
                if (codecInfo != null)
                {
                    // Simulate MOS score based on codec type and network conditions
                    var baseMos = codecInfo.Type switch
                    {
                        CodecType.Narrowband => 3.5,
                        CodecType.Wideband => 4.0,
                        CodecType.SuperWideband => 4.2,
                        _ => 3.8
                    };
                    
                    // Add some variation
                    var random = Random.Shared.NextDouble() * 0.3 - 0.15; // ±0.15 variation
                    callInfo.MosScore = Math.Max(1.0, Math.Min(5.0, baseMos + random));
                    
                    // Calculate R-Factor from MOS (approximate conversion)
                    callInfo.RFactor = callInfo.MosScore * 20.0 - 10.0;
                    
                    // Simulate packet loss and jitter
                    callInfo.PacketLoss = Random.Shared.Next(0, 2); // 0-1% packet loss
                    callInfo.Jitter = Random.Shared.Next(0, 30); // 0-30ms jitter
                    
                    // Check against quality thresholds
                    if (_codecConfiguration != null)
                    {
                        if (callInfo.MosScore < _codecConfiguration.MinMosScore ||
                            callInfo.RFactor < _codecConfiguration.MinRFactor)
                        {
                            _logger.LogWarning("Codec quality below threshold: MOS={Mos}, R-Factor={RFactor}", 
                                callInfo.MosScore, callInfo.RFactor);
                        }
                    }
                    
                    CallStateChanged?.Invoke(this, callInfo);
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Expected when call ends
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error measuring codec quality");
        }
    }
    
    /// <summary>
    /// Parse SDP answer and update negotiated codec
    /// </summary>
    public void ProcessSdpAnswer(string sdpAnswer)
    {
        if (_currentCall == null)
            return;
        
        var negotiatedCodec = _codecNegotiator.ParseSdpAnswer(sdpAnswer, _preferredCodecs);
        if (negotiatedCodec.HasValue)
        {
            _currentCall.NegotiatedCodec = negotiatedCodec.Value;
            _logger.LogInformation("Codec negotiated from SDP answer: {Codec}", negotiatedCodec.Value);
            CallStateChanged?.Invoke(this, _currentCall);
        }
    }
    
    public void Dispose()
    {
        if (_currentCallId != null)
        {
            HangupAsync().GetAwaiter().GetResult();
        }
    }
}

