using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.SIP.RTP;

/// <summary>
/// Handles RTP media streaming for audio playback
/// </summary>
public class RTPMediaHandler : IDisposable
{
    private readonly ILogger? _logger;
    private UdpClient? _rtpClient;
    private bool _disposed = false;
    private ushort _sequenceNumber = 0;
    private uint _ssrc = 0;
    private uint _timestamp = 0;

    private ushort _dtmfSequenceNumber = 0;
    private uint _dtmfTimestamp = 0;
    private uint _dtmfSsrc = 0;
    private int _samplesPerPacket = 160; // 20ms at 8kHz (PCMU/PCMA)
    private int _sampleRate = 8000;
    private RTPPayloadType _payloadType = RTPPayloadType.PCMU;
    
    public RTPMediaHandler(ILogger? logger = null)
    {
        _logger = logger;
        _ssrc = (uint)Random.Shared.Next(1, int.MaxValue);
    }
    
    /// <summary>
    /// Parse SDP to extract RTP endpoint and codec information
    /// </summary>
    public SDPInfo ParseSDP(string sdp, string localIP)
    {
        var info = new SDPInfo();
        
        // Extract remote RTP address and port
        var connectionMatch = Regex.Match(sdp, @"c=IN IP4 ([^\r\n]+)", RegexOptions.IgnoreCase);
        if (connectionMatch.Success)
        {
            info.RemoteIP = connectionMatch.Groups[1].Value.Trim();
            _logger?.LogDebug("Extracted remote IP from SDP: {RemoteIP}", info.RemoteIP);
        }
        else
        {
            _logger?.LogWarning("Could not extract remote IP from SDP. SDP content: {SDP}", sdp.Substring(0, Math.Min(200, sdp.Length)));
        }
        
        // Extract media line (m=audio port ...)
        // The format is: m=audio <port> RTP/AVP <payload_types>
        // Example: m=audio 12345 RTP/AVP 0 8 18
        _logger?.LogInformation("Parsing SDP for media line. SDP length: {Length} chars", sdp.Length);
        _logger?.LogDebug("SDP content:\n{SDP}", sdp);
        
        string? codecs = null;
        bool portExtracted = false;
        
        // Try multiple patterns to handle different SDP formats
        var mediaMatch = Regex.Match(sdp, @"m=audio\s+(\d+)\s+([^\r\n]+)", RegexOptions.IgnoreCase);
        if (mediaMatch.Success)
        {
            info.RemoteRTPPort = int.Parse(mediaMatch.Groups[1].Value.Trim());
            codecs = mediaMatch.Groups[2].Value.Trim();
            portExtracted = true;
            _logger?.LogInformation("Extracted media line (method 1): port={Port}, codecs={Codecs}", info.RemoteRTPPort, codecs);
        }
        
        if (!portExtracted)
        {
            // Try with single space or tab: m=audio 12345 RTP/AVP 0 8
            mediaMatch = Regex.Match(sdp, @"m=audio[\s\t]+(\d+)[\s\t]+([^\r\n]+)", RegexOptions.IgnoreCase);
            if (mediaMatch.Success)
            {
                info.RemoteRTPPort = int.Parse(mediaMatch.Groups[1].Value.Trim());
                codecs = mediaMatch.Groups[2].Value.Trim();
                portExtracted = true;
                _logger?.LogInformation("Extracted media line (method 2): port={Port}, codecs={Codecs}", info.RemoteRTPPort, codecs);
            }
        }
        
        if (!portExtracted)
        {
            // Try without spaces between m=audio and port: m=audio12345RTP/AVP
            mediaMatch = Regex.Match(sdp, @"m=audio(\d+)([^\r\n]+)", RegexOptions.IgnoreCase);
            if (mediaMatch.Success)
            {
                info.RemoteRTPPort = int.Parse(mediaMatch.Groups[1].Value.Trim());
                codecs = mediaMatch.Groups[2].Value.Trim();
                portExtracted = true;
                _logger?.LogInformation("Extracted media line (method 3): port={Port}, codecs={Codecs}", info.RemoteRTPPort, codecs);
            }
        }
        
        if (!portExtracted)
        {
            // Try with RTP/AVP explicitly: m=audio 12345 RTP/AVP 0 8
            mediaMatch = Regex.Match(sdp, @"m=audio\s*(\d+)\s*RTP/AVP\s*([^\r\n]*)", RegexOptions.IgnoreCase);
            if (mediaMatch.Success)
            {
                info.RemoteRTPPort = int.Parse(mediaMatch.Groups[1].Value.Trim());
                codecs = mediaMatch.Groups.Count > 2 ? mediaMatch.Groups[2].Value.Trim() : "";
                portExtracted = true;
                _logger?.LogInformation("Extracted media line (method 4): port={Port}, codecs={Codecs}", info.RemoteRTPPort, codecs);
            }
        }
        
        if (!portExtracted)
        {
            // Try to find any m=audio line and extract port manually
            var audioLineMatch = Regex.Match(sdp, @"m=audio[^\r\n]+", RegexOptions.IgnoreCase);
            if (audioLineMatch.Success)
            {
                var audioLine = audioLineMatch.Value;
                _logger?.LogWarning("Found m=audio line but regex failed: {AudioLine}. Attempting manual extraction.", audioLine);
                
                // Try to extract port manually - look for first 4-5 digit number after "m=audio"
                var portMatch = Regex.Match(audioLine, @"m=audio\s*(\d{4,5})\b", RegexOptions.IgnoreCase);
                if (!portMatch.Success)
                {
                    // Try any 4-5 digit number in the line
                    portMatch = Regex.Match(audioLine, @"\b(\d{4,5})\b");
                }
                
                if (portMatch.Success)
                {
                    var portStr = portMatch.Groups[1].Value;
                    if (int.TryParse(portStr, out var port) && port >= 1000 && port <= 65535)
                    {
                        info.RemoteRTPPort = port;
                        codecs = audioLine;
                        portExtracted = true;
                        _logger?.LogInformation("Manually extracted RTP port {Port} from m=audio line: {AudioLine}", port, audioLine);
                    }
                }
            }
        }
        
        if (!portExtracted)
        {
            // Last resort: search for any 4-5 digit number in the entire SDP that could be an RTP port
            // FreePBX typically uses ports in the 10000-20000 range
            _logger?.LogWarning("Could not extract RTP port from m=audio line. Searching entire SDP for port numbers.");
            var allPortMatches = Regex.Matches(sdp, @"\b(\d{4,5})\b");
            foreach (Match match in allPortMatches)
            {
                if (int.TryParse(match.Groups[1].Value, out var candidatePort))
                {
                    // Prefer ports in the typical RTP range (10000-20000 for FreePBX)
                    if (candidatePort >= 10000 && candidatePort <= 20000)
                    {
                        info.RemoteRTPPort = candidatePort;
                        portExtracted = true;
                        _logger?.LogWarning("Found RTP port {Port} by searching entire SDP (not from m=audio line)", candidatePort);
                        break;
                    }
                    // Also accept ports in wider range (1000-65535) if no better match found
                    else if (candidatePort >= 1000 && candidatePort <= 65535 && !portExtracted)
                    {
                        info.RemoteRTPPort = candidatePort;
                        portExtracted = true;
                        _logger?.LogWarning("Found RTP port {Port} by searching entire SDP (wider range, may be incorrect)", candidatePort);
                    }
                }
            }
        }
        
        if (!portExtracted)
        {
            _logger?.LogError("Could not extract RTP port from SDP. SDP content:\n{SDP}", sdp);
            info.RemoteRTPPort = 8000; // Default (likely wrong)
            _logger?.LogError("Using default RTP port 8000 (likely incorrect - this will cause RTP streaming to fail)");
        }
        
        if (portExtracted && !string.IsNullOrEmpty(codecs))
        {
            // Extract codec payload types (e.g., "RTP/AVP 0 8 18")
            // The codecs string might be "RTP/AVP 0 8 18" or just "0 8 18" or the full m=audio line
            string codecsToParse = codecs;
            if (codecs.Contains("RTP/AVP"))
            {
                var codecMatch = Regex.Match(codecs, @"RTP/AVP\s+(.+)", RegexOptions.IgnoreCase);
                if (codecMatch.Success)
                {
                    codecsToParse = codecMatch.Groups[1].Value.Trim();
                }
            }
            
            var payloadTypes = codecsToParse.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries)
                .Where(p => int.TryParse(p, out _)) // Only numeric payload types
                .ToArray();
            
            if (payloadTypes.Length > 0)
            {
                _logger?.LogInformation("Extracted payload types: {PayloadTypes}", string.Join(", ", payloadTypes));
                
                // Prefer PCMU (0), then PCMA (8), then G.722 (18)
                if (payloadTypes.Contains("0"))
                {
                    info.PayloadType = RTPPayloadType.PCMU;
                    _sampleRate = 8000;
                    _samplesPerPacket = 160; // 20ms
                    _logger?.LogInformation("Selected codec: PCMU (0)");
                }
                else if (payloadTypes.Contains("8"))
                {
                    info.PayloadType = RTPPayloadType.PCMA;
                    _sampleRate = 8000;
                    _samplesPerPacket = 160; // 20ms
                    _logger?.LogInformation("Selected codec: PCMA (8)");
                }
                else if (payloadTypes.Contains("18"))
                {
                    info.PayloadType = RTPPayloadType.G722;
                    _sampleRate = 8000;
                    _samplesPerPacket = 160; // 20ms
                    _logger?.LogInformation("Selected codec: G.722 (18)");
                }
                else
                {
                    _logger?.LogWarning("No supported codec found in SDP. Available: {PayloadTypes}. Defaulting to PCMU", string.Join(", ", payloadTypes));
                    info.PayloadType = RTPPayloadType.PCMU; // Default
                }
            }
            else
            {
                _logger?.LogWarning("Could not extract codec information from media line: {Codecs}. Defaulting to PCMU", codecs);
                info.PayloadType = RTPPayloadType.PCMU; // Default
            }
        }
        else if (portExtracted)
        {
            // Port extracted but no codec info - default to PCMU
            _logger?.LogWarning("RTP port extracted but no codec information found. Defaulting to PCMU");
            info.PayloadType = RTPPayloadType.PCMU; // Default
        }
        else
        {
            info.PayloadType = RTPPayloadType.PCMU; // Default
        }
        
        // If remote IP wasn't found, try to extract from Contact header or use default
        if (string.IsNullOrEmpty(info.RemoteIP))
        {
            _logger?.LogWarning("Remote IP not found in SDP, this may cause RTP streaming issues");
        }
        
        // Generate local RTP port
        info.LocalRTPPort = 10000 + Random.Shared.Next(0, 50000);
        info.LocalIP = localIP;
        
        _payloadType = info.PayloadType;
        
        _logger?.LogInformation("Parsed SDP: Remote={RemoteIP}:{RemotePort}, Local={LocalIP}:{LocalPort}, Codec={PayloadType}", 
            info.RemoteIP, info.RemoteRTPPort, info.LocalIP, info.LocalRTPPort, info.PayloadType);

        // Extract RFC2833 telephone-event payload type if present
        // Example: a=rtpmap:101 telephone-event/8000
        var telEventMatch = Regex.Match(sdp, @"a=rtpmap:(\d+)\s+telephone-event/(\d+)", RegexOptions.IgnoreCase);
        if (telEventMatch.Success && int.TryParse(telEventMatch.Groups[1].Value, out var telEventPt))
        {
            info.TelephoneEventPayloadType = telEventPt;
            _logger?.LogInformation("SDP includes telephone-event payload type: {PayloadType}", telEventPt);
        }
        
        return info;
    }

    public async Task<bool> SendRfc2833DtmfAsync(
        IPEndPoint remoteEndpoint,
        int telephoneEventPayloadType,
        int eventId,
        int durationMs = 160,
        CancellationToken cancellationToken = default)
    {
        if (_rtpClient == null)
            return false;

        // RFC2833: typically 20ms packets @ 8kHz => 160 samples per packet
        var samplesPerPacket = 160;
        var packets = Math.Max(3, (int)Math.Ceiling(durationMs / 20.0));
        var durationSamples = 0;

        for (var i = 0; i < packets; i++)
        {
            cancellationToken.ThrowIfCancellationRequested();

            durationSamples += samplesPerPacket;
            var isEnd = (i == packets - 1);

            // Payload is 4 bytes: event, E/R/volume, duration (16-bit)
            // Volume is 0-63, smaller = louder. We'll use 10.
            byte volume = 10;
            byte eRVol = (byte)((isEnd ? 0x80 : 0x00) | (volume & 0x3F));

            var payload = new byte[4];
            payload[0] = (byte)eventId;
            payload[1] = eRVol;
            payload[2] = (byte)((durationSamples >> 8) & 0xFF);
            payload[3] = (byte)(durationSamples & 0xFF);

            var rtpPacket = CreateRtpPacketForDtmf(payload, (byte)telephoneEventPayloadType);

            await _rtpClient.SendAsync(rtpPacket, rtpPacket.Length, remoteEndpoint);

            _dtmfSequenceNumber++;
            _dtmfTimestamp += (uint)samplesPerPacket;

            // Pace at 20ms
            if (!isEnd)
            {
                await Task.Delay(20, cancellationToken);
            }
        }

        return true;
    }

    private byte[] CreateRtpPacketForDtmf(byte[] payload, byte payloadType)
    {
        var packet = new byte[12 + payload.Length];

        // RTP header
        packet[0] = 0x80; // V=2, P=0, X=0, CC=0
        packet[1] = (byte)(payloadType & 0x7F); // M=0, PT

        packet[2] = (byte)((_dtmfSequenceNumber >> 8) & 0xFF);
        packet[3] = (byte)(_dtmfSequenceNumber & 0xFF);

        packet[4] = (byte)((_dtmfTimestamp >> 24) & 0xFF);
        packet[5] = (byte)((_dtmfTimestamp >> 16) & 0xFF);
        packet[6] = (byte)((_dtmfTimestamp >> 8) & 0xFF);
        packet[7] = (byte)(_dtmfTimestamp & 0xFF);

        packet[8] = (byte)((_dtmfSsrc >> 24) & 0xFF);
        packet[9] = (byte)((_dtmfSsrc >> 16) & 0xFF);
        packet[10] = (byte)((_dtmfSsrc >> 8) & 0xFF);
        packet[11] = (byte)(_dtmfSsrc & 0xFF);

        Buffer.BlockCopy(payload, 0, packet, 12, payload.Length);
        return packet;
    }
    
    /// <summary>
    /// Initialize RTP socket
    /// </summary>
    public void InitializeRTP(string localIP, int localPort)
    {
        if (_rtpClient != null)
        {
            _rtpClient.Dispose();
        }
        
        _rtpClient = new UdpClient(new IPEndPoint(IPAddress.Parse(localIP), localPort));
        _sequenceNumber = (ushort)Random.Shared.Next(1, ushort.MaxValue);
        _timestamp = (uint)Random.Shared.Next(1, int.MaxValue);
        
        _dtmfSequenceNumber = (ushort)Random.Shared.Next(1, ushort.MaxValue);
        _dtmfTimestamp = (uint)Random.Shared.Next(1, int.MaxValue);
        _dtmfSsrc = (uint)Random.Shared.Next(1, int.MaxValue);
        
        _logger?.LogInformation("Initialized RTP socket on {LocalIP}:{LocalPort}", localIP, localPort);
    }
    
    /// <summary>
    /// Stream audio from WAV file in real-time, simulating natural speech
    /// Supports looping for IVR messages and continuous playback
    /// </summary>
    public async Task StreamWavFileAsync(string wavFilePath, IPEndPoint remoteEndpoint, CancellationToken cancellationToken = default)
    {
        await StreamWavFileAsync(wavFilePath, remoteEndpoint, 1, false, cancellationToken);
    }
    
    /// <summary>
    /// Stream audio from WAV file with looping support (for IVR messages)
    /// </summary>
    /// <param name="wavFilePath">Path to WAV file</param>
    /// <param name="remoteEndpoint">RTP remote endpoint</param>
    /// <param name="loopCount">Number of times to play (0 = infinite until cancelled)</param>
    /// <param name="loopUntilDisconnect">If true, loop until cancellation token is triggered</param>
    /// <param name="cancellationToken">Cancellation token</param>
    public async Task StreamWavFileAsync(string wavFilePath, IPEndPoint remoteEndpoint, int loopCount, bool loopUntilDisconnect, CancellationToken cancellationToken = default)
    {
        if (_rtpClient == null)
        {
            throw new InvalidOperationException("RTP not initialized. Call InitializeRTP first.");
        }
        
        if (!File.Exists(wavFilePath))
        {
            _logger?.LogError("WAV file not found: {FilePath}", wavFilePath);
            throw new FileNotFoundException($"WAV file not found: {wavFilePath}");
        }
        
            var loopDescription = loopUntilDisconnect ? "until disconnect" : (loopCount > 1 ? $"{loopCount} times" : "once");
            _logger?.LogInformation("Starting IVR message streaming: {FilePath} to {RemoteEndpoint}, Looping: {LoopDescription}", 
                wavFilePath, remoteEndpoint, loopDescription);
        
        try
        {
            // Read WAV file and extract PCM data (do this once, reuse for loops)
            var wavData = await File.ReadAllBytesAsync(wavFilePath, cancellationToken);
            var pcmData = WavFileReader.ExtractPCMData(wavData, _logger);
            
            if (pcmData == null || pcmData.Length == 0)
            {
                _logger?.LogError("Failed to extract PCM data from WAV file: {FilePath}", wavFilePath);
                return;
            }
            
            // Verify the extracted PCM data buffer immediately after extraction
            var pcmNonSilence = pcmData.Count(b => b != 128);
            var pcmAvgAmplitude = pcmNonSilence > 0 
                ? pcmData.Where(b => b != 128).Select(b => Math.Abs((int)b - 128)).Sum() / pcmNonSilence 
                : 0;
            _logger?.LogInformation("IVR message PCM data: {NonSilence}/{Total} non-silence samples, avg amplitude: {Amplitude}, duration: ~{Duration}s", 
                pcmNonSilence, pcmData.Length, pcmAvgAmplitude, (pcmData.Length / 160.0 / 50.0).ToString("F1"));
            
            // Stream PCM data in real-time chunks (20ms packets) - perfect for IVR messages
            var packetInterval = 20; // 20ms per packet (standard VoIP timing)
            var bytesPerPacket = _samplesPerPacket; // 160 bytes for 20ms at 8kHz (8-bit samples)
            
            var startTime = DateTime.Now;
            var totalPacketCount = 0;
            var totalBytesSent = 0;
            var currentLoop = 0;
            
            // Loop the IVR message as configured
            while (!cancellationToken.IsCancellationRequested)
            {
                // Check if we should continue looping
                if (!loopUntilDisconnect && loopCount > 0 && currentLoop >= loopCount)
                {
                    _logger?.LogInformation("Completed {LoopCount} loops of IVR message", loopCount);
                    break;
                }
                
                currentLoop++;
                if (currentLoop > 1)
                {
                    _logger?.LogInformation("Starting loop {CurrentLoop} of IVR message", currentLoop);
                }
                
                var offset = 0;
                var loopStartTime = DateTime.Now;
                var loopPacketCount = 0;
                
                // Stream one complete playthrough of the IVR message
                while (offset < pcmData.Length && !cancellationToken.IsCancellationRequested)
            {
                var packetSize = Math.Min(bytesPerPacket, pcmData.Length - offset);
                var packetData = new byte[packetSize];
                Array.Copy(pcmData, offset, packetData, 0, packetSize);
                
                // Log first packet's PCM data before encoding
                if (loopPacketCount == 0)
                {
                    var nonSilenceInPacket = packetData.Count(b => b != 128);
                    var avgAmplitudeInPacket = nonSilenceInPacket > 0 
                        ? packetData.Where(b => b != 128).Select(b => Math.Abs((int)b - 128)).Sum() / nonSilenceInPacket 
                        : 0;
                    _logger?.LogInformation("First packet PCM data before encoding: offset={Offset}, size={Size}, {NonSilence}/{Total} non-silence, avg amplitude: {Amplitude}, first 20 bytes: {First20}", 
                        offset, packetSize, nonSilenceInPacket, packetData.Length, avgAmplitudeInPacket,
                        string.Join(" ", packetData.Take(20).Select(b => b.ToString())));
                    
                    // Also log what's in the source buffer at this offset
                    if (offset < pcmData.Length)
                    {
                        var sourceBytes = Math.Min(20, pcmData.Length - offset);
                        _logger?.LogInformation("Source PCM buffer at offset {Offset}: first {Count} bytes: {Bytes}", 
                            offset, sourceBytes,
                            string.Join(" ", pcmData.Skip(offset).Take(sourceBytes).Select(b => b.ToString())));
                    }
                }
                
                // Encode to codec format (PCMU/PCMA)
                var encodedData = EncodeAudio(packetData, _payloadType);
                
                // Create RTP packet
                var rtpPacket = CreateRTPPacket(encodedData, _payloadType);
                
                // Send RTP packet
                try
                {
                    await _rtpClient.SendAsync(rtpPacket, rtpPacket.Length, remoteEndpoint);
                    loopPacketCount++;
                    totalPacketCount++;
                    totalBytesSent += rtpPacket.Length;
                    
                    if (totalPacketCount == 1)
                    {
                        _logger?.LogInformation("Sent first RTP packet (IVR message): {PacketSize} bytes, Sequence={Seq}, Timestamp={Ts}, SSRC={Ssrc}, PayloadType={PT} to {RemoteEndpoint}", 
                            rtpPacket.Length, _sequenceNumber, _timestamp, _ssrc, _payloadType, remoteEndpoint);
                    }
                    
                    if (totalPacketCount % 50 == 0) // Log every 50 packets (1 second)
                    {
                        var elapsedSeconds = (DateTime.Now - startTime).TotalSeconds;
                        var expectedSeconds = (totalPacketCount * packetInterval) / 1000.0;
                        _logger?.LogInformation("IVR message streaming progress: {TotalPackets} packets sent ({TotalBytes} bytes, {Elapsed}s elapsed, loop {CurrentLoop}) to {RemoteEndpoint}", 
                            totalPacketCount, totalBytesSent, elapsedSeconds.ToString("F2"), currentLoop, remoteEndpoint);
                    }
                }
                catch (Exception ex)
                {
                    _logger?.LogError(ex, "Error sending RTP packet {PacketCount} (IVR message) to {RemoteEndpoint}: {Error}", 
                        loopPacketCount, remoteEndpoint, ex.Message);
                    throw;
                }
                
                offset += packetSize;
                _sequenceNumber++;
                _timestamp += (uint)_samplesPerPacket;
                
                // Maintain real-time timing: wait for next packet interval
                // This ensures IVR message plays at natural speech rate
                var elapsedMs = (DateTime.Now - loopStartTime).TotalMilliseconds;
                var expectedMs = loopPacketCount * packetInterval;
                var delay = (int)(expectedMs - elapsedMs);
                
                if (delay > 0)
                {
                    await Task.Delay(delay, cancellationToken);
                }
                else if (delay < -10) // If we're more than 10ms behind, log a warning
                {
                    _logger?.LogWarning("IVR message streaming falling behind: {Delay}ms behind schedule. This may affect audio quality.", -delay);
                }
                }
                
                // Log completion of this loop
                var loopElapsed = (DateTime.Now - loopStartTime).TotalSeconds;
                _logger?.LogInformation("Completed loop {CurrentLoop} of IVR message: {Packets} packets in {Elapsed}s", 
                    currentLoop, loopPacketCount, loopElapsed.ToString("F2"));
                
                // If looping, add a small gap between loops (100ms silence) for clarity
                if ((loopUntilDisconnect || (loopCount > 0 && currentLoop < loopCount)) && !cancellationToken.IsCancellationRequested)
                {
                    // Send 5 silence packets (100ms) between loops
                    await SendSilencePacketsAsync(remoteEndpoint, 5, cancellationToken);
                }
            }
            
            var totalElapsed = (DateTime.Now - startTime).TotalSeconds;
            _logger?.LogInformation("Finished streaming IVR message: {Loops} loops, {TotalPackets} RTP packets ({TotalBytes} bytes total) to {RemoteEndpoint} in {Elapsed}s", 
                currentLoop, totalPacketCount, totalBytesSent, remoteEndpoint, totalElapsed.ToString("F2"));
        }
        catch (OperationCanceledException)
        {
            _logger?.LogInformation("WAV file streaming cancelled (call ended)");
            throw;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error streaming WAV file {FilePath} (speech simulation): {Error}", wavFilePath, ex.Message);
            throw;
        }
    }
    
    /// <summary>
    /// Generate and stream a tone
    /// </summary>
    public async Task StreamToneAsync(int frequencyHz, int durationMs, IPEndPoint remoteEndpoint, CancellationToken cancellationToken = default)
    {
        if (_rtpClient == null)
        {
            throw new InvalidOperationException("RTP not initialized. Call InitializeRTP first.");
        }
        
        _logger?.LogInformation("Generating and streaming tone: {Frequency}Hz for {Duration}ms to {RemoteEndpoint}", 
            frequencyHz, durationMs, remoteEndpoint);
        
        // Generate PCM samples for the tone
        var samples = GenerateToneSamples(frequencyHz, durationMs, _sampleRate);
        
        // Stream the tone
        await StreamPCMDataAsync(samples, remoteEndpoint, cancellationToken);
    }
    
    /// <summary>
    /// Send a few RTP silence packets immediately to keep the remote end happy
    /// This prevents FreePBX from sending BYE immediately after ACK
    /// </summary>
    public async Task SendSilencePacketsAsync(IPEndPoint remoteEndpoint, int packetCount = 5, CancellationToken cancellationToken = default)
    {
        if (_rtpClient == null)
        {
            throw new InvalidOperationException("RTP not initialized.");
        }
        
        _logger?.LogInformation("Sending {Count} RTP silence packets to {RemoteEndpoint} to keep connection alive", packetCount, remoteEndpoint);
        
        var bytesPerPacket = _samplesPerPacket; // 160 bytes for 20ms of silence (PCMU/PCMA)
        var silenceData = new byte[bytesPerPacket]; // All zeros = silence for PCMU/PCMA
        
        for (int i = 0; i < packetCount && !cancellationToken.IsCancellationRequested; i++)
        {
            // Encode silence (zeros) to codec format
            var encodedData = EncodeAudio(silenceData, _payloadType);
            
            // Create RTP packet
            var rtpPacket = CreateRTPPacket(encodedData, _payloadType);
            
            // Send RTP packet
            try
            {
                await _rtpClient.SendAsync(rtpPacket, rtpPacket.Length, remoteEndpoint);
                
                if (i == 0)
                {
                    _logger?.LogInformation("Sent first RTP silence packet: {PacketSize} bytes, Sequence={Seq}, Timestamp={Ts}, SSRC={Ssrc}, PayloadType={PT} to {RemoteEndpoint}", 
                        rtpPacket.Length, _sequenceNumber, _timestamp, _ssrc, _payloadType, remoteEndpoint);
                }
                
                _sequenceNumber++;
                _timestamp += (uint)_samplesPerPacket;
                
                // Small delay between packets (20ms for VoIP)
                if (i < packetCount - 1) // Don't delay after last packet
                {
                    await Task.Delay(20, cancellationToken);
                }
            }
            catch (Exception ex)
            {
                _logger?.LogError(ex, "Error sending RTP silence packet {PacketNumber} to {RemoteEndpoint}: {Error}", 
                    i + 1, remoteEndpoint, ex.Message);
                // Continue sending other packets even if one fails
            }
        }
        
        _logger?.LogInformation("Sent {Count} RTP silence packets to {RemoteEndpoint}", packetCount, remoteEndpoint);
    }
    
    /// <summary>
    /// Continuously send RTP silence packets to keep the call active
    /// Used after IVR message completes to maintain RTP flow for recording tests
    /// </summary>
    public async Task KeepRTPFlowingAsync(IPEndPoint remoteEndpoint, CancellationToken cancellationToken = default)
    {
        if (_rtpClient == null)
        {
            throw new InvalidOperationException("RTP not initialized.");
        }
        
        _logger?.LogInformation("Starting continuous RTP silence streaming to keep call active: {RemoteEndpoint}", remoteEndpoint);
        
        var bytesPerPacket = _samplesPerPacket;
        var silenceData = new byte[bytesPerPacket]; // All zeros = silence
        
        try
        {
            var packetCount = 0;
            while (!cancellationToken.IsCancellationRequested)
            {
                // Encode silence to codec format
                var encodedData = EncodeAudio(silenceData, _payloadType);
                
                // Create RTP packet
                var rtpPacket = CreateRTPPacket(encodedData, _payloadType);
                
                // Send RTP packet
                try
                {
                    await _rtpClient.SendAsync(rtpPacket, rtpPacket.Length, remoteEndpoint);
                    packetCount++;
                    
                    if (packetCount == 1)
                    {
                        _logger?.LogInformation("Started continuous RTP silence streaming: Sequence={Seq}, Timestamp={Ts}, SSRC={Ssrc} to {RemoteEndpoint}", 
                            _sequenceNumber, _timestamp, _ssrc, remoteEndpoint);
                    }
                    
                    _sequenceNumber++;
                    _timestamp += (uint)_samplesPerPacket;
                    
                    // Wait 20ms before next packet (standard VoIP timing)
                    await Task.Delay(20, cancellationToken);
                }
                catch (OperationCanceledException)
                {
                    _logger?.LogInformation("Continuous RTP silence streaming cancelled (call ended)");
                    break;
                }
                catch (Exception ex)
                {
                    _logger?.LogError(ex, "Error sending continuous RTP silence packet {PacketNumber} to {RemoteEndpoint}: {Error}", 
                        packetCount, remoteEndpoint, ex.Message);
                    // Continue trying to send packets
                    await Task.Delay(20, cancellationToken);
                }
            }
            
            _logger?.LogInformation("Stopped continuous RTP silence streaming: sent {Count} packets to {RemoteEndpoint}", packetCount, remoteEndpoint);
        }
        catch (OperationCanceledException)
        {
            _logger?.LogInformation("Continuous RTP silence streaming cancelled");
        }
    }
    
    /// <summary>
    /// Stream PCM audio data as RTP packets
    /// </summary>
    private async Task StreamPCMDataAsync(byte[] pcmData, IPEndPoint remoteEndpoint, CancellationToken cancellationToken = default)
    {
        if (_rtpClient == null)
        {
            throw new InvalidOperationException("RTP not initialized.");
        }
        
        var packetInterval = 20; // 20ms per packet (standard for VoIP)
        var bytesPerSample = 1; // 8-bit samples for PCMU/PCMA
        var bytesPerPacket = _samplesPerPacket * bytesPerSample;
        
        _logger?.LogInformation("Starting RTP streaming: {Bytes} bytes of PCM data, {PacketSize} bytes per packet, {Interval}ms interval, to {RemoteEndpoint}, Codec={Codec}",
            pcmData.Length, bytesPerPacket, packetInterval, remoteEndpoint, _payloadType);

        var offset = 0;
        var startTime = DateTime.Now;
        var packetCount = 0;
        var totalBytesSent = 0;
        
        while (offset < pcmData.Length && !cancellationToken.IsCancellationRequested)
        {
            var packetSize = Math.Min(bytesPerPacket, pcmData.Length - offset);
            var packetData = new byte[packetSize];
            Array.Copy(pcmData, offset, packetData, 0, packetSize);
            
            // Encode to codec format
            var encodedData = EncodeAudio(packetData, _payloadType);
            
            // Create RTP packet
            var rtpPacket = CreateRTPPacket(encodedData, _payloadType);
            
            // Send RTP packet
            try
            {
                var bytesSent = await _rtpClient.SendAsync(rtpPacket, rtpPacket.Length, remoteEndpoint);
                packetCount++;
                totalBytesSent += rtpPacket.Length;
                
                if (packetCount == 1)
                {
                    _logger?.LogInformation("Sent first RTP packet: {PacketSize} bytes, Sequence={Seq}, Timestamp={Ts}, SSRC={Ssrc}, PayloadType={PT} to {RemoteEndpoint}", 
                        rtpPacket.Length, _sequenceNumber, _timestamp, _ssrc, _payloadType, remoteEndpoint);
                }
                
                if (packetCount % 50 == 0) // Log every 50 packets (1 second at 20ms intervals)
                {
                    _logger?.LogInformation("RTP streaming progress: {PacketCount} packets sent ({TotalBytes} bytes, {Percent}% complete) to {RemoteEndpoint}", 
                        packetCount, totalBytesSent, (offset * 100 / pcmData.Length), remoteEndpoint);
                }
            }
            catch (Exception ex)
            {
                _logger?.LogError(ex, "Error sending RTP packet {PacketCount} to {RemoteEndpoint}: {Error}", 
                    packetCount, remoteEndpoint, ex.Message);
                throw;
            }
            
            offset += packetSize;
            _sequenceNumber++;
            _timestamp += (uint)_samplesPerPacket;
            
            // Wait for next packet interval (20ms)
            var elapsed = (DateTime.Now - startTime).TotalMilliseconds;
            var expectedElapsed = (offset / bytesPerPacket) * packetInterval;
            var delay = (int)(expectedElapsed - elapsed);
            
            if (delay > 0)
            {
                await Task.Delay(delay, cancellationToken);
            }
        }
        
        _logger?.LogInformation("Finished streaming {Bytes} bytes of PCM data in {PacketCount} RTP packets ({TotalBytes} bytes total) to {RemoteEndpoint} in {Duration}ms", 
            pcmData.Length, packetCount, totalBytesSent, remoteEndpoint, (DateTime.Now - startTime).TotalMilliseconds);
    }
    
    /// <summary>
    /// Create RTP packet (RFC 3550)
    /// </summary>
    private byte[] CreateRTPPacket(byte[] payload, RTPPayloadType payloadType)
    {
        var packet = new byte[12 + payload.Length]; // 12-byte RTP header + payload
        
        // RTP Header (12 bytes)
        packet[0] = 0x80; // V=2, P=0, X=0, CC=0
        packet[1] = (byte)payloadType; // M=0, PT=payload type
        packet[2] = (byte)(_sequenceNumber >> 8); // Sequence number (high byte)
        packet[3] = (byte)(_sequenceNumber & 0xFF); // Sequence number (low byte)
        packet[4] = (byte)(_timestamp >> 24); // Timestamp (byte 0)
        packet[5] = (byte)((_timestamp >> 16) & 0xFF); // Timestamp (byte 1)
        packet[6] = (byte)((_timestamp >> 8) & 0xFF); // Timestamp (byte 2)
        packet[7] = (byte)(_timestamp & 0xFF); // Timestamp (byte 3)
        packet[8] = (byte)(_ssrc >> 24); // SSRC (byte 0)
        packet[9] = (byte)((_ssrc >> 16) & 0xFF); // SSRC (byte 1)
        packet[10] = (byte)((_ssrc >> 8) & 0xFF); // SSRC (byte 2)
        packet[11] = (byte)(_ssrc & 0xFF); // SSRC (byte 3)
        
        // Copy payload
        Array.Copy(payload, 0, packet, 12, payload.Length);
        
        return packet;
    }
    
    /// <summary>
    /// Encode PCM audio to codec format
    /// </summary>
    private byte[] EncodeAudio(byte[] pcmData, RTPPayloadType payloadType)
    {
        switch (payloadType)
        {
            case RTPPayloadType.PCMU:
                // Encode to μ-law (G.711)
                _logger?.LogDebug("Encoding {Bytes} bytes of PCM to PCMU (μ-law/G.711)", pcmData.Length);
                var encoded = EncodePCMU(pcmData);
                // Log first few encoded bytes for debugging
                if (encoded.Length >= 10)
                {
                    _logger?.LogDebug("Encoded PCMU: first 10 bytes - {Bytes}", 
                        string.Join(" ", encoded.Take(10).Select(b => $"0x{b:X2}")));
                }
                return encoded;
            case RTPPayloadType.PCMA:
                // Encode to A-law (G.711)
                _logger?.LogDebug("Encoding {Bytes} bytes of PCM to PCMA (A-law/G.711)", pcmData.Length);
                var encodedA = EncodePCMA(pcmData);
                _logger?.LogDebug("Encoded PCMA: first 10 bytes - {Bytes}", 
                    string.Join(" ", encodedA.Take(10).Select(b => $"0x{b:X2}")));
                return encodedA;
            case RTPPayloadType.G722:
                // G.722 requires different encoding - for now pass through (may not work correctly)
                _logger?.LogWarning("G.722 encoding not fully implemented, passing through PCM data");
                return pcmData;
            default:
                _logger?.LogWarning("Unknown payload type {PayloadType}, passing through PCM data", payloadType);
                return pcmData;
        }
    }
    
    /// <summary>
    /// Encode PCM to μ-law (PCMU/G.711)
    /// Uses proper ITU-T G.711 μ-law encoding algorithm
    /// </summary>
    private byte[] EncodePCMU(byte[] pcmData)
    {
        var encoded = new byte[pcmData.Length];
        var nonZeroCount = 0;
        var sampleSum = 0;
        
        // Log input PCM data statistics
        var inputNonSilence = pcmData.Count(b => b != 128);
        var inputAvgAmplitude = inputNonSilence > 0 
            ? pcmData.Where(b => b != 128).Select(b => Math.Abs((int)b - 128)).Sum() / inputNonSilence 
            : 0;
        var inputMin = pcmData.Length > 0 ? pcmData.Min() : 0;
        var inputMax = pcmData.Length > 0 ? pcmData.Max() : 0;
        _logger?.LogInformation("EncodePCMU input: {NonSilence}/{Total} non-silence samples, avg amplitude: {Amplitude}, range: {Min}-{Max}, first 20: {First20}", 
            inputNonSilence, pcmData.Length, inputAvgAmplitude, inputMin, inputMax,
            string.Join(" ", pcmData.Take(20).Select(b => b.ToString())));
        
        // Calculate additional gain for low-amplitude signals
        // If average amplitude is very low (< 10), apply additional gain to boost signal
        // This helps preserve low-amplitude audio that would otherwise be lost in μ-law encoding
        double additionalGain = 1.0;
        if (inputNonSilence > 0 && inputAvgAmplitude > 0 && inputAvgAmplitude < 10)
        {
            // Apply gain to boost low-amplitude signals to at least amplitude 20
            // This ensures they're above the μ-law encoding threshold
            additionalGain = Math.Min(20.0 / inputAvgAmplitude, 4.0); // Max 4x gain to avoid clipping
            _logger?.LogInformation("Applying additional gain in EncodePCMU: avg amplitude={Amplitude}, gain factor={Gain:F2}x", 
                inputAvgAmplitude, additionalGain);
        }
        
        for (int i = 0; i < pcmData.Length; i++)
        {
            // Convert unsigned 8-bit PCM (0-255, 128=zero) to signed 16-bit linear PCM
            // Apply additional gain for low-amplitude signals before encoding to μ-law
            var unsignedSample = pcmData[i];
            
            if (unsignedSample == 128)
            {
                // Silence - encode directly
                encoded[i] = LinearToMuLaw(0);
            }
            else
            {
                // Non-silence - apply gain and convert
                // Convert 8-bit unsigned (0-255, 128=zero) to signed amplitude (-128 to 127)
                var amplitude = (int)unsignedSample - 128; // -128 to 127
                
                // Apply gain to boost low-amplitude signals
                var amplifiedAmplitude = amplitude * additionalGain;
                
                // Scale to 16-bit signed PCM range (-32768 to 32767)
                // Multiply by 256 to map -128..127 to -32768..32512, but allow full range
                var linearSample = (short)Math.Clamp(Math.Round(amplifiedAmplitude * 256), -32768, 32767);
                encoded[i] = LinearToMuLaw(linearSample);
                
                // Track statistics for debugging
                nonZeroCount++;
                sampleSum += Math.Abs(amplitude);
            }
        }
        
        // Log encoding statistics
        if (nonZeroCount > 0)
        {
            var avgAmplitude = sampleSum / nonZeroCount;
            var silenceCount = encoded.Count(b => b == 0xFF || b == 0x7F); // μ-law silence values
            _logger?.LogInformation("PCMU encoding: {NonZero}/{Total} non-silence PCM samples, avg amplitude: {Amplitude}, {SilenceCount}/{Total} encoded samples are silence, gain: {Gain:F2}x, first 10 encoded: {Encoded}", 
                nonZeroCount, pcmData.Length, avgAmplitude, silenceCount, encoded.Length, additionalGain,
                string.Join(" ", encoded.Take(10).Select(b => $"0x{b:X2}")));
            
            if (silenceCount == encoded.Length)
            {
                _logger?.LogError("PCMU encoding ERROR: All encoded samples are silence (0xFF/0x7F)! This indicates an encoding problem.");
            }
        }
        else
        {
            _logger?.LogWarning("PCMU encoding: All PCM samples are silence (128) - no audio content in source!");
        }
        
        return encoded;
    }
    
    /// <summary>
    /// Encode PCM to A-law (PCMA/G.711)
    /// Simplified implementation - for production use proper G.711 encoder
    /// </summary>
    private byte[] EncodePCMA(byte[] pcmData)
    {
        var encoded = new byte[pcmData.Length];
        for (int i = 0; i < pcmData.Length; i++)
        {
            // Convert unsigned 8-bit PCM to signed 16-bit, then to A-law
            var sample = (short)((pcmData[i] - 128) * 256);
            encoded[i] = LinearToALaw(sample);
        }
        return encoded;
    }
    
    /// <summary>
    /// Convert linear PCM sample to μ-law (ITU-T G.711)
    /// Uses lookup table for accurate encoding
    /// </summary>
    private static readonly byte[] MuLawTable = GenerateMuLawTable();
    
    private static byte[] GenerateMuLawTable()
    {
        var table = new byte[65536];
        for (int i = 0; i < 65536; i++)
        {
            short sample = (short)(i - 32768); // Convert to signed
            table[i] = LinearToMuLawAlgorithm(sample);
        }
        return table;
    }
    
    private static byte LinearToMuLawAlgorithm(short sample)
    {
        const int BIAS = 0x84;
        const int MAX = 32635;
        
        // Get sign bit
        int sign = (sample < 0) ? 0x80 : 0;
        
        // Get absolute value - handle short.MinValue (-32768) edge case
        int absSample;
        if (sample == short.MinValue)
        {
            // Can't negate short.MinValue, so use MAX instead
            absSample = MAX;
        }
        else
        {
            absSample = Math.Abs(sample);
        }
        
        // Clamp to maximum
        if (absSample > MAX)
            absSample = MAX;
        
        // Add bias
        absSample += BIAS;
        
        // Find exponent (0-7) by finding the highest set bit
        int exponent = 7;
        int exp = 0x4000;
        for (int i = 0; i < 8; i++)
        {
            if ((absSample & exp) != 0)
                break;
            exponent--;
            exp >>= 1;
        }
        
        // Extract mantissa (4 bits)
        int mantissa = (absSample >> (exponent + 3)) & 0x0F;
        
        // Combine: sign (1 bit) + exponent (3 bits) + mantissa (4 bits)
        byte result = (byte)(sign | (exponent << 4) | mantissa);
        return (byte)(result ^ 0xFF); // Invert all bits for μ-law
    }
    
    private byte LinearToMuLaw(short sample)
    {
        // Use lookup table for fast and accurate encoding
        // Convert signed short (-32768 to 32767) to unsigned index (0 to 65535)
        // where -32768 maps to 0, 0 maps to 32768, and 32767 maps to 65535
        int index = (ushort)(sample + 32768);
        return MuLawTable[index];
    }
    
    /// <summary>
    /// G.711 μ-law codec helper class for encoding and decoding
    /// </summary>
    public static class G711MuLawCodec
    {
        /// <summary>
        /// Standard G.711 μ-law decoding table (256 entries)
        /// Maps each 8-bit μ-law encoded value (0-255) to its 16-bit linear PCM equivalent
        /// </summary>
        private static readonly short[] MuLawToLinearTable = GenerateMuLawToLinearTable();
        
        private static short[] GenerateMuLawToLinearTable()
        {
            var table = new short[256];
            for (int i = 0; i < 256; i++)
            {
                table[i] = MuLawToLinearAlgorithm((byte)i);
            }
            return table;
        }
        
        private static short MuLawToLinearAlgorithm(byte muLawByte)
        {
            // Invert all bits (μ-law encoding inverts bits)
            byte inverted = (byte)(muLawByte ^ 0xFF);
            
            // Extract sign bit (bit 7) - 0 means positive, 1 means negative
            int sign = (inverted & 0x80) == 0 ? 1 : -1;
            
            // Extract exponent (bits 4-6)
            int exponent = (inverted >> 4) & 0x07;
            
            // Extract mantissa (bits 0-3)
            int mantissa = inverted & 0x0F;
            
            // Reconstruct linear value using ITU-T G.711 μ-law decoding formula
            // Formula: sign * (((mantissa << 3) + 0x84) << exponent) - 0x84
            int sample = ((mantissa << 3) + 0x84) << exponent;
            sample -= 0x84;
            sample *= sign;
            
            // Clamp to 16-bit signed range
            return (short)Math.Clamp(sample, -32768, 32767);
        }
        
        /// <summary>
        /// Decodes an 8-bit μ-law sample to its 16-bit linear PCM equivalent
        /// </summary>
        /// <param name="muLawByte">The 8-bit μ-law encoded sample (0-255)</param>
        /// <returns>The 16-bit linear PCM sample (-32768 to 32767)</returns>
        public static short MuLawToLinear(byte muLawByte)
        {
            return MuLawToLinearTable[muLawByte];
        }
    }
    
    /// <summary>
    /// Convert linear PCM sample to A-law (ITU-T G.711)
    /// Proper implementation using the standard algorithm
    /// </summary>
    private byte LinearToALaw(short sample)
    {
        const int ALAW_MAX = 0x7FFF; // Maximum value for 16-bit signed
        
        // Get sign bit
        int sign = (sample >> 8) & 0x80;
        
        // Get absolute value
        if (sign != 0)
            sample = (short)-sample;
        
        // Clamp to maximum
        if (sample > ALAW_MAX)
            sample = (short)ALAW_MAX;
        
        // A-law uses different encoding for small values
        if (sample >= 256)
        {
            // Find exponent (0-7)
            int exponent = 7;
            int exp = 0x4000;
            for (int i = 0; i < 8; i++)
            {
                if ((sample & exp) != 0)
                    break;
                exponent--;
                exp >>= 1;
            }
            
            // Extract mantissa (4 bits)
            int mantissa = (sample >> (exponent + 4)) & 0x0F;
            
            // Combine: sign (1 bit) + exponent (3 bits) + mantissa (4 bits)
            // A-law inverts even bits
            return (byte)(sign | (exponent << 4) | mantissa ^ 0x55);
        }
        else
        {
            // Small values: direct encoding
            int mantissa = sample >> 4;
            return (byte)(sign | mantissa ^ 0x55);
        }
    }
    
    /// <summary>
    /// Generate PCM samples for a tone
    /// </summary>
    private byte[] GenerateToneSamples(int frequencyHz, int durationMs, int sampleRate)
    {
        var numSamples = (sampleRate * durationMs) / 1000;
        var samples = new byte[numSamples];
        var amplitude = 0.5; // 50% amplitude for better audio quality
        
        _logger?.LogInformation("Generating tone: {Frequency}Hz, {Duration}ms, {Samples} samples at {SampleRate}Hz", 
            frequencyHz, durationMs, numSamples, sampleRate);
        
        var maxSample = 0;
        var minSample = 255;
        
        for (int i = 0; i < numSamples; i++)
        {
            var time = (double)i / sampleRate;
            var sample = Math.Sin(2.0 * Math.PI * frequencyHz * time) * amplitude;
            // Convert to 8-bit unsigned PCM (0-255, with 128 as zero)
            var unsignedSample = (byte)(128 + (int)(sample * 127));
            samples[i] = unsignedSample;
            
            if (unsignedSample > maxSample) maxSample = unsignedSample;
            if (unsignedSample < minSample) minSample = unsignedSample;
        }
        
        _logger?.LogInformation("Tone generated: {Samples} samples, range {Min}-{Max} (128=zero), first 10: {First10}", 
            numSamples, minSample, maxSample,
            string.Join(" ", samples.Take(10).Select(b => b.ToString())));
        
        return samples;
    }
    
    public void Dispose()
    {
        if (!_disposed)
        {
            _rtpClient?.Dispose();
            _rtpClient = null;
            _disposed = true;
        }
    }
}

/// <summary>
/// RTP payload types (RFC 3551)
/// </summary>
public enum RTPPayloadType : byte
{
    PCMU = 0,  // G.711 μ-law
    PCMA = 8,  // G.711 A-law
    G722 = 18  // G.722
}

/// <summary>
/// SDP information extracted from SDP offer
/// </summary>
public class SDPInfo
{
    public string RemoteIP { get; set; } = string.Empty;
    public int RemoteRTPPort { get; set; }
    public string LocalIP { get; set; } = string.Empty;
    public int LocalRTPPort { get; set; }
    public RTPPayloadType PayloadType { get; set; } = RTPPayloadType.PCMU;
    public int? TelephoneEventPayloadType { get; set; }
}

