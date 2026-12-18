using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Concentus;
using Concentus.Enums;
using Microsoft.Extensions.Logging;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;

namespace EnterpriseUC.LoadTest.Engine.RecordingClient;

// Recording-system test client. It plays the part of the device that sends calls to a recorder:
//   - SIPREC (RFC 7866): one INVITE with multipart SDP + rs-metadata, two sendonly G.711 streams (as an SBC does)
//   - Cisco CUCM Built-in-Bridge: two plain SIP calls per recorded call (near end + far end), one sendonly
//     stream each. The far leg's x-refci is the near leg's x-farendrefci, as CUCM sends them.
// The destination is the Recording Router (or a logger directly). Real SIP + RTP, so the recorder under test
// sees exactly what it sees in production.

public enum RecordingCallType { Siprec, CiscoBib, BtIpTradeSiprec }

/// <summary>One recording destination: the Recording Router or a logger.</summary>
public sealed record RecordingTarget(string Host, int Port, string Transport)
{
    /// <summary>Parses "host:port[:UDP|TCP];host:port[:proto]…".</summary>
    public static List<RecordingTarget> ParsePool(string? pool)
    {
        var list = new List<RecordingTarget>();
        if (string.IsNullOrWhiteSpace(pool)) return list;
        foreach (var raw in pool.Split(new[] { ';', ',', '\n' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var parts = raw.Split(':');
            var proto = "UDP";
            var n = parts.Length;
            if (n >= 3 && Regex.IsMatch(parts[n - 1], "^(udp|tcp|tls)$", RegexOptions.IgnoreCase)) { proto = parts[n - 1].ToUpperInvariant(); n--; }
            var port = 5060;
            if (n >= 2 && int.TryParse(parts[n - 1], out var p)) { port = p; n--; }
            var host = string.Join(":", parts.Take(n)).Trim();
            if (host.Length > 0) list.Add(new RecordingTarget(host, port, proto));
        }
        return list;
    }

    public override string ToString() => $"{Host}:{Port}/{Transport}";
}

public sealed class RecordingSessionOptions
{
    public RecordingCallType Type { get; init; } = RecordingCallType.Siprec;
    public required RecordingTarget Target { get; init; }
    /// <summary>Local address to send from (the recorder allow-lists the source address). Empty = chosen by routing.</summary>
    public string? LocalIp { get; init; }
    /// <summary>WAV (or other NAudio-readable) file; empty = test tones.</summary>
    public string? AudioFile { get; init; }
    public TimeSpan Duration { get; init; } = TimeSpan.FromSeconds(30);
    public required string CallId { get; init; }
    /// <summary>The recorded party (SIPREC participant 1 / Cisco near end).</summary>
    public required string FromUri { get; init; }
    /// <summary>The other party (SIPREC participant 2 / Cisco far end).</summary>
    public required string ToUri { get; init; }
    /// <summary>PCMU, PCMA, or OPUS.</summary>
    public string Codec { get; init; } = "PCMU";
    public string ClusterId { get; init; } = "StandAloneCluster";
    public string Domain { get; init; } = "recording.test";
    public string? BtUserId { get; init; }
    public string? BtTurretId { get; init; }
    public bool BtMixedMode { get; init; }
}

// ===================================================================== SIP message

internal sealed class SipMessage
{
    private static readonly Dictionary<string, string> Compact = new()
    {
        ["i"] = "call-id", ["l"] = "content-length", ["v"] = "via", ["f"] = "from", ["t"] = "to", ["m"] = "contact", ["c"] = "content-type", ["k"] = "supported",
    };

    public bool IsRequest;
    public string Method = "";
    public string Uri = "";
    public int Status;
    public string Reason = "";
    public readonly List<KeyValuePair<string, string>> Headers = new();
    public string Body = "";

    public string? Header(string name) => Headers.FirstOrDefault(h => h.Key == name).Value;
    public IEnumerable<string> All(string name) => Headers.Where(h => h.Key == name).Select(h => h.Value);

    public static SipMessage Parse(string text)
    {
        var split = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
        var head = split >= 0 ? text[..split] : text;
        var msg = new SipMessage { Body = split >= 0 ? text[(split + 4)..] : "" };
        var lines = head.Split("\r\n");
        var resp = Regex.Match(lines[0], @"^SIP/2\.0\s+(\d{3})\s*(.*)$");
        if (resp.Success)
        {
            msg.Status = int.Parse(resp.Groups[1].Value);
            msg.Reason = resp.Groups[2].Value;
        }
        else
        {
            var req = Regex.Match(lines[0], @"^([A-Z]+)\s+(\S+)\s+SIP/2\.0$");
            if (!req.Success) throw new FormatException($"bad SIP start line: {lines[0]}");
            msg.IsRequest = true;
            msg.Method = req.Groups[1].Value;
            msg.Uri = req.Groups[2].Value;
        }
        for (var i = 1; i < lines.Length; i++)
        {
            var line = lines[i];
            if ((line.StartsWith(' ') || line.StartsWith('\t')) && msg.Headers.Count > 0)
            {
                var last = msg.Headers[^1];
                msg.Headers[^1] = new(last.Key, last.Value + " " + line.Trim());
                continue;
            }
            var colon = line.IndexOf(':');
            if (colon <= 0) continue;
            var name = line[..colon].Trim().ToLowerInvariant();
            if (Compact.TryGetValue(name, out var full)) name = full;
            var value = line[(colon + 1)..].Trim();
            if (name == "via")
            {
                foreach (var v in value.Split(',')) msg.Headers.Add(new(name, v.Trim()));
            }
            else msg.Headers.Add(new(name, value));
        }
        return msg;
    }

    public static string Build(string startLine, IEnumerable<(string Name, string Value)> headers, string body = "")
    {
        var sb = new StringBuilder(startLine).Append("\r\n");
        foreach (var (n, v) in headers) sb.Append(n).Append(": ").Append(v).Append("\r\n");
        sb.Append("Content-Length: ").Append(Encoding.UTF8.GetByteCount(body)).Append("\r\n\r\n").Append(body);
        return sb.ToString();
    }

    public static string? TagOf(string? v) { var m = Regex.Match(v ?? "", @";tag=([^;\s>]+)", RegexOptions.IgnoreCase); return m.Success ? m.Groups[1].Value : null; }
    public static string? BranchOf(string? v) { var m = Regex.Match(v ?? "", @";branch=([^;\s]+)", RegexOptions.IgnoreCase); return m.Success ? m.Groups[1].Value : null; }
    public static string UriOf(string v) { var m = Regex.Match(v, "<([^>]+)>"); return m.Success ? m.Groups[1].Value : v.Split(';')[0].Trim(); }
    public (int Seq, string Method) CSeq()
    {
        var m = Regex.Match(Header("cseq") ?? "", @"^(\d+)\s+([A-Z]+)");
        return m.Success ? (int.Parse(m.Groups[1].Value), m.Groups[2].Value) : (0, "");
    }

    public static string Rand(int bytes = 6) => Convert.ToHexString(RandomNumberGenerator.GetBytes(bytes)).ToLowerInvariant();
}

// ===================================================================== SIP transport (one per dialog)

internal sealed class SipTransport : IDisposable
{
    private readonly RecordingTarget _target;
    private readonly ILogger _log;
    private Socket? _udp;
    private TcpClient? _tcp;
    private NetworkStream? _stream;
    private readonly object _writeLock = new();
    private readonly CancellationTokenSource _cts = new();
    private IPEndPoint _remote = null!;

    public bool IsTcp { get; }
    public IPAddress LocalIp { get; private set; } = IPAddress.Loopback;
    public int LocalPort { get; private set; }
    public string Proto => IsTcp ? "TCP" : "UDP";
    public event Action<SipMessage>? Message;

    public SipTransport(RecordingTarget target, ILogger log)
    {
        _target = target;
        _log = log;
        IsTcp = target.Transport.Equals("TCP", StringComparison.OrdinalIgnoreCase);
        if (target.Transport.Equals("TLS", StringComparison.OrdinalIgnoreCase))
            throw new NotSupportedException("TLS is not supported by the recording test client; use UDP or TCP");
    }

    public async Task StartAsync(string? localIp, CancellationToken ct)
    {
        var addr = IPAddress.TryParse(_target.Host, out var a) ? a
            : (await Dns.GetHostAddressesAsync(_target.Host, ct)).First(x => x.AddressFamily == AddressFamily.InterNetwork);
        _remote = new IPEndPoint(addr, _target.Port);
        LocalIp = string.IsNullOrWhiteSpace(localIp) ? RouteTo(addr) : IPAddress.Parse(localIp.Trim());
        if (IsTcp)
        {
            _tcp = new TcpClient(new IPEndPoint(LocalIp, 0)) { NoDelay = true };
            await _tcp.ConnectAsync(_remote, ct);
            _stream = _tcp.GetStream();
            LocalPort = ((IPEndPoint)_tcp.Client.LocalEndPoint!).Port;
            _ = Task.Run(TcpLoop);
        }
        else
        {
            _udp = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            _udp.Bind(new IPEndPoint(LocalIp, 0));
            LocalPort = ((IPEndPoint)_udp.LocalEndPoint!).Port;
            _ = Task.Run(UdpLoop);
        }
    }

    /// <summary>The local address the OS would use to reach the target.</summary>
    internal static IPAddress RouteTo(IPAddress remote)
    {
        using var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        s.Connect(remote, 9);
        return ((IPEndPoint)s.LocalEndPoint!).Address;
    }

    /// <summary>Every request goes to the configured next hop (the router relays in-dialog requests by Call-ID).</summary>
    public void Send(string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        try
        {
            if (IsTcp) { lock (_writeLock) _stream?.Write(bytes); }
            else _udp?.SendTo(bytes, _remote);
        }
        catch (Exception ex) when (ex is IOException or SocketException or ObjectDisposedException)
        {
            _log.LogDebug("SIP send failed: {Error}", ex.Message);
        }
    }

    private void Deliver(string text)
    {
        SipMessage msg;
        try { msg = SipMessage.Parse(text); }
        catch (Exception ex) { _log.LogDebug("Unparseable SIP message ignored: {Error}", ex.Message); return; }
        try { Message?.Invoke(msg); }
        catch (Exception ex) { _log.LogWarning(ex, "Error handling SIP message"); }
    }

    private async Task UdpLoop()
    {
        var buf = new byte[65535];
        EndPoint any = new IPEndPoint(IPAddress.Any, 0);
        while (!_cts.IsCancellationRequested)
        {
            try
            {
                var r = await _udp!.ReceiveFromAsync(buf, SocketFlags.None, any, _cts.Token);
                if (r.ReceivedBytes > 4) Deliver(Encoding.UTF8.GetString(buf, 0, r.ReceivedBytes));
            }
            catch (OperationCanceledException) { return; }
            catch (ObjectDisposedException) { return; }
            catch (SocketException) { /* ICMP port unreachable etc. — keep listening */ }
        }
    }

    private async Task TcpLoop()
    {
        var buf = new byte[16384];
        var acc = new List<byte>();
        try
        {
            while (!_cts.IsCancellationRequested)
            {
                var n = await _stream!.ReadAsync(buf, _cts.Token);
                if (n == 0) return;
                acc.AddRange(buf.AsSpan(0, n).ToArray());
                for (;;)
                {
                    while (acc.Count >= 2 && acc[0] == '\r' && acc[1] == '\n') acc.RemoveRange(0, 2); // keepalive CRLFs
                    var arr = acc.ToArray();
                    var end = IndexOf(arr, "\r\n\r\n"u8);
                    if (end < 0) break;
                    var head = Encoding.UTF8.GetString(arr, 0, end);
                    var cl = Regex.Match(head, @"^(?:content-length|l)\s*:\s*(\d+)", RegexOptions.IgnoreCase | RegexOptions.Multiline);
                    var total = end + 4 + (cl.Success ? int.Parse(cl.Groups[1].Value) : 0);
                    if (arr.Length < total) break;
                    Deliver(Encoding.UTF8.GetString(arr, 0, total));
                    acc.RemoveRange(0, total);
                }
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException) { }
    }

    private static int IndexOf(byte[] hay, ReadOnlySpan<byte> needle) => hay.AsSpan().IndexOf(needle);

    public void Dispose()
    {
        _cts.Cancel();
        try { _udp?.Dispose(); } catch { }
        try { _stream?.Dispose(); _tcp?.Dispose(); } catch { }
    }
}

// ===================================================================== audio + RTP

internal static class G711
{
    public static byte LinearToMuLaw(short pcm)
    {
        const int BIAS = 0x84, CLIP = 32635;
        int sample = pcm;
        var sign = (sample >> 8) & 0x80;
        if (sign != 0) sample = -sample;
        if (sample > CLIP) sample = CLIP;
        sample += BIAS;
        int exponent = 7;
        for (int mask = 0x4000; (sample & mask) == 0 && exponent > 0; mask >>= 1) exponent--;
        var mantissa = (sample >> (exponent + 3)) & 0x0F;
        return (byte)~(sign | (exponent << 4) | mantissa);
    }

    public static byte LinearToALaw(short pcm)
    {
        int sample = pcm;
        int sign = (~sample >> 8) & 0x80;
        if (sign == 0) sample = -sample;
        if (sample > 32635) sample = 32635;
        byte compressed;
        if (sample >= 256)
        {
            int exponent = 7;
            for (int mask = 0x4000; (sample & mask) == 0 && exponent > 1; mask >>= 1) exponent--;
            int mantissa = (sample >> (exponent + 3)) & 0x0F;
            compressed = (byte)((exponent << 4) | mantissa);
        }
        else compressed = (byte)(sample >> 4);
        return (byte)(compressed ^ (sign ^ 0x55));
    }
}

/// <summary>Decoded 8 kHz mono audio, loaded once per file.</summary>
internal static class AudioLibrary
{
    private static readonly ConcurrentDictionary<string, short[]> Cache = new(StringComparer.OrdinalIgnoreCase);

    public static short[] Load(string? path, int toneHz)
    {
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) return Cache.GetOrAdd($"tone:{toneHz}", _ => Tone(toneHz));
        return Cache.GetOrAdd(path, Decode);
    }

    private static short[] Decode(string path)
    {
        using var reader = new AudioFileReader(path);
        ISampleProvider sp = reader;
        if (sp.WaveFormat.Channels == 2) sp = sp.ToMono();
        else if (sp.WaveFormat.Channels > 2) throw new NotSupportedException($"{Path.GetFileName(path)}: {sp.WaveFormat.Channels} channels — use a mono or stereo file");
        if (sp.WaveFormat.SampleRate != 8000) sp = new WdlResamplingSampleProvider(sp, 8000);
        var output = new List<short>(8000 * 60);
        var buf = new float[8000];
        int n;
        while ((n = sp.Read(buf, 0, buf.Length)) > 0)
            for (var i = 0; i < n; i++) output.Add((short)Math.Clamp(buf[i] * 32767f, -32768f, 32767f));
        if (output.Count < 160) throw new InvalidDataException($"{Path.GetFileName(path)} contains no audio");
        return output.ToArray();
    }

    /// <summary>10 s of tone: 1 s on, 0.5 s off, so the recording shows speech-like gaps.</summary>
    private static short[] Tone(int hz)
    {
        var s = new short[8000 * 10];
        for (var i = 0; i < s.Length; i++)
            s[i] = (i % 12000) < 8000 ? (short)(Math.Sin(2 * Math.PI * hz * i / 8000.0) * 8000) : (short)0;
        return s;
    }
}

/// <summary>One sendonly RTP stream. G.711 is a 20 ms frame; Opus is a 20 ms frame at the 48 kHz RTP clock.</summary>
internal sealed class RtpStream : IDisposable
{
    private const int G711Samples = 160;
    private static readonly ConditionalWeakTable<short[], byte[][]> OpusFrames = new();

    private readonly Socket _sock;
    private readonly short[] _audio;
    private readonly bool _alaw;
    private readonly bool _opus;
    private readonly byte[][]? _opusFrames;
    private readonly byte _pt;
    private readonly int _tsStep;
    private readonly uint _ssrc = (uint)Random.Shared.NextInt64(1, uint.MaxValue);
    private ushort _seq = (ushort)Random.Shared.Next(0, 65535);
    private uint _ts = (uint)Random.Shared.NextInt64(0, uint.MaxValue);
    private int _pos;
    private int _frame;
    private long _nextDue;
    private volatile bool _sending;
    private bool _marker = true;
    private readonly byte[] _packet = new byte[12 + 1500];

    public string Label { get; }
    public int LocalPort { get; }
    public IPEndPoint? Remote { get; set; }
    public long PacketsSent { get; private set; }

    public RtpStream(string label, IPAddress localIp, short[] audio, int startOffset, string codec)
    {
        Label = label;
        _audio = audio;
        _opus = codec.Equals("OPUS", StringComparison.OrdinalIgnoreCase);
        _alaw = !_opus && codec.Equals("PCMA", StringComparison.OrdinalIgnoreCase);
        if (_opus)
        {
            _pt = 111;
            _tsStep = 960;
            _opusFrames = OpusFrames.GetValue(audio, EncodeOpus);
            _frame = _opusFrames.Length > 0 ? (startOffset / G711Samples) % _opusFrames.Length : 0;
        }
        else
        {
            _pt = (byte)(_alaw ? 8 : 0);
            _tsStep = G711Samples;
            _pos = audio.Length > 0 ? startOffset % audio.Length : 0;
        }
        _sock = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        _sock.Bind(new IPEndPoint(localIp, 0));
        LocalPort = ((IPEndPoint)_sock.LocalEndPoint!).Port;
    }

    public byte PayloadType => _pt;
    public string RtpMap => _opus ? "opus/48000/2" : _alaw ? "PCMA/8000" : "PCMU/8000";
    public string? Fmtp => _opus ? "minptime=20;useinbandfec=1;stereo=0;sprop-stereo=0" : null;
    public int TelephoneEventRate => _opus ? 48000 : 8000;

    /// <summary>Encodes the 8 kHz loop as 20 ms mono Opus packets. Shared by every stream playing this buffer.</summary>
    private static byte[][] EncodeOpus(short[] audio)
    {
        OpusCodecFactory.AttemptToUseNativeLibrary = false;
        var encoder = OpusCodecFactory.CreateEncoder(48000, 1, OpusApplication.OPUS_APPLICATION_VOIP);
        encoder.Bitrate = 24000;
        encoder.UseVBR = false;
        encoder.ForceChannels = 1;
        encoder.Complexity = 5;
        var frames = Math.Max(1, audio.Length / G711Samples);
        var list = new byte[frames][];
        var pcm = new short[960];
        var buf = new byte[1275];
        var pos = 0;
        for (var f = 0; f < frames; f++)
        {
            for (var i = 0; i < G711Samples; i++)
            {
                var s0 = audio[pos];
                var s1 = audio[(pos + 1) % audio.Length];
                pos = (pos + 1) % audio.Length;
                var delta = s1 - s0;
                for (var k = 0; k < 6; k++) pcm[i * 6 + k] = (short)(s0 + delta * k / 6);
            }
            var n = encoder.Encode(pcm, 960, buf, buf.Length);
            if (n <= 0) throw new InvalidOperationException("Opus encoder produced an empty packet");
            list[f] = buf[..n];
        }
        return list;
    }

    public void Start()
    {
        if (Remote == null) return;
        _nextDue = RtpPacer.Now;
        _sending = true;
        RtpPacer.Add(this);
    }

    public void Stop()
    {
        _sending = false;
        RtpPacer.Remove(this);
    }

    /// <summary>Called by the pacer: sends every frame that is due (catching up after a late wake-up).</summary>
    public void Tick(long now)
    {
        var sent = 0;
        while (_sending && now >= _nextDue && sent < 50)
        {
            SendFrame();
            _nextDue += RtpPacer.FrameTicks;
            sent++;
        }
        if (now - _nextDue > RtpPacer.FrameTicks * 50) _nextDue = now; // stalled for > 1 s: resynchronise rather than burst
    }

    private void SendFrame()
    {
        var remote = Remote;
        if (remote == null) return;
        var p = _packet;
        p[0] = 0x80;
        p[1] = (byte)(_pt | (_marker ? 0x80 : 0));
        _marker = false;
        p[2] = (byte)(_seq >> 8); p[3] = (byte)_seq;
        p[4] = (byte)(_ts >> 24); p[5] = (byte)(_ts >> 16); p[6] = (byte)(_ts >> 8); p[7] = (byte)_ts;
        p[8] = (byte)(_ssrc >> 24); p[9] = (byte)(_ssrc >> 16); p[10] = (byte)(_ssrc >> 8); p[11] = (byte)_ssrc;
        int payloadLen;
        if (_opusFrames != null)
        {
            var payload = _opusFrames[_frame];
            _frame = (_frame + 1) % _opusFrames.Length;
            Buffer.BlockCopy(payload, 0, p, 12, payload.Length);
            payloadLen = payload.Length;
        }
        else
        {
            for (var i = 0; i < G711Samples; i++)
            {
                var s = _audio[_pos];
                _pos = (_pos + 1) % _audio.Length;
                p[12 + i] = _alaw ? G711.LinearToALaw(s) : G711.LinearToMuLaw(s);
            }
            payloadLen = G711Samples;
        }
        try { _sock.SendTo(p, 12 + payloadLen, SocketFlags.None, remote); PacketsSent++; }
        catch (Exception ex) when (ex is SocketException or ObjectDisposedException) { }
        _seq++;
        _ts += (uint)_tsStep;
    }

    public void Dispose()
    {
        Stop();
        try { _sock.Dispose(); } catch { }
    }
}

/// <summary>One thread paces every RTP stream in the process (deadline based, so timer granularity doesn't change the rate).</summary>
internal static class RtpPacer
{
    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static readonly List<RtpStream> Streams = new();
    private static RtpStream[] _snapshot = Array.Empty<RtpStream>();
    private static Thread? _thread;
    public static readonly long FrameTicks = Stopwatch.Frequency / 50;
    public static long Now => Clock.ElapsedTicks;

    public static void Add(RtpStream s)
    {
        lock (Streams)
        {
            if (!Streams.Contains(s)) Streams.Add(s);
            _snapshot = Streams.ToArray();
            if (_thread == null)
            {
                _thread = new Thread(Run) { IsBackground = true, Name = "rtp-pacer", Priority = ThreadPriority.AboveNormal };
                _thread.Start();
            }
        }
    }

    public static void Remove(RtpStream s)
    {
        lock (Streams) { if (Streams.Remove(s)) _snapshot = Streams.ToArray(); }
    }

    private static void Run()
    {
        for (;;)
        {
            var now = Now;
            foreach (var s in _snapshot) s.Tick(now);
            Thread.Sleep(2);
        }
    }
}

// ===================================================================== one SIP dialog (a SIPREC session, or one Cisco BiB leg)

internal sealed class RecordingDialog : IDisposable
{
    private const int T1 = 500, T2 = 4000, TxTimeoutMs = 32000;

    private sealed class PendingTx
    {
        public required string Method;
        public required int Seq;
        public required string Branch;
        public required string Uri;
        public required string Text;
        public volatile bool Provisional;
        public readonly TaskCompletionSource<SipMessage> Done = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly SipTransport _t;
    private readonly ILogger _log;
    private readonly string _name;
    private readonly ConcurrentDictionary<string, PendingTx> _tx = new();
    private readonly string _fromTag = SipMessage.Rand(5);
    private readonly string _requestUri;
    private readonly long _sdpSession = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    private int _sdpVersion;
    private string? _toTag;
    private string _remoteTarget;
    private int _cseq;
    private (int Seq, string Text)? _lastAck;
    private int _stopped;

    public string CallId { get; }
    public List<RtpStream> Streams { get; }
    public required string FromHeaderUri { get; init; }   // "<sip:…>" without tag
    public required string ToHeaderUri { get; init; }
    public required Func<RecordingDialog, (string Body, string? ContentType)> BuildOffer { get; init; }
    public required List<(string, string)> InviteHeaders { get; init; }
    public string? Error { get; private set; }
    public bool RemoteBye { get; private set; }
    public readonly TaskCompletionSource Ended = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public RecordingDialog(string name, SipTransport transport, RecordingTarget target, string callId, List<RtpStream> streams, ILogger log)
    {
        _name = name;
        _t = transport;
        _log = log;
        CallId = callId;
        Streams = streams;
        _requestUri = $"sip:recorder@{target.Host}:{target.Port}{(transport.IsTcp ? ";transport=tcp" : "")}";
        _remoteTarget = _requestUri;
        _t.Message += OnMessage;
    }

    public string LocalIp => _t.LocalIp.ToString();
    public string Contact(string user) => $"<sip:{user}@{_t.LocalIp}:{_t.LocalPort}{(_t.IsTcp ? ";transport=tcp" : "")}>";

    public string BuildSdp(string user, string sessionName = "SIPREC")
    {
        _sdpVersion++;
        var sb = new StringBuilder();
        sb.Append("v=0\r\n")
          .Append($"o={user} {_sdpSession} {_sdpVersion} IN IP4 {LocalIp}\r\n")
          .Append($"s={sessionName}\r\n")
          .Append($"c=IN IP4 {LocalIp}\r\n")
          .Append("t=0 0\r\n");
        foreach (var s in Streams)
        {
            sb.Append($"m=audio {s.LocalPort} RTP/AVP {s.PayloadType} 101\r\n")
              .Append($"a=rtpmap:{s.PayloadType} {s.RtpMap}\r\n");
            if (s.Fmtp != null) sb.Append($"a=fmtp:{s.PayloadType} {s.Fmtp}\r\n");
            sb.Append($"a=rtpmap:101 telephone-event/{s.TelephoneEventRate}\r\n")
              .Append("a=fmtp:101 0-15\r\n")
              .Append("a=ptime:20\r\n")
              .Append($"a=label:{s.Label}\r\n")
              .Append("a=sendonly\r\n");
        }
        return sb.ToString();
    }

    private string Via(string branch) => $"SIP/2.0/{_t.Proto} {_t.LocalIp}:{_t.LocalPort};branch={branch};rport";

    private List<(string, string)> DialogHeaders(string method, int seq, string branch) => new()
    {
        ("Via", Via(branch)),
        ("Max-Forwards", "70"),
        ("From", $"{FromHeaderUri};tag={_fromTag}"),
        ("To", _toTag == null ? ToHeaderUri : $"{ToHeaderUri};tag={_toTag}"),
        ("Call-ID", CallId),
        ("CSeq", $"{seq} {method}"),
    };

    private async Task<SipMessage> RequestAsync(string method, string body = "", string? contentType = null, IEnumerable<(string, string)>? extra = null)
    {
        var seq = Interlocked.Increment(ref _cseq);
        var branch = "z9hG4bK" + SipMessage.Rand(8);
        var uri = method == "INVITE" && _toTag == null ? _requestUri : _remoteTarget;
        var hdrs = DialogHeaders(method, seq, branch);
        if (extra != null) hdrs.AddRange(extra);
        if (contentType != null) hdrs.Add(("Content-Type", contentType));
        var tx = new PendingTx { Method = method, Seq = seq, Branch = branch, Uri = uri, Text = SipMessage.Build($"{method} {uri} SIP/2.0", hdrs, body) };
        _tx[branch] = tx;
        _t.Send(tx.Text);
        if (!_t.IsTcp)
        {
            _ = Task.Run(async () =>
            {
                var interval = T1;
                while (true)
                {
                    await Task.Delay(interval);
                    if (tx.Done.Task.IsCompleted || (method == "INVITE" && tx.Provisional)) return;
                    _t.Send(tx.Text);
                    interval = method == "INVITE" ? interval * 2 : Math.Min(interval * 2, T2);
                }
            });
        }
        var finished = await Task.WhenAny(tx.Done.Task, Task.Delay(TxTimeoutMs));
        _tx.TryRemove(branch, out _);
        if (finished != tx.Done.Task) throw new TimeoutException($"{method} timed out (no final response in {TxTimeoutMs / 1000}s)");
        return await tx.Done.Task;
    }

    private void SendAck(PendingTx tx, SipMessage res)
    {
        var ok = res.Status < 300;
        var branch = ok ? "z9hG4bK" + SipMessage.Rand(8) : tx.Branch;
        var hdrs = DialogHeaders("ACK", tx.Seq, branch);
        if (!ok) hdrs[3] = ("To", res.Header("to") ?? ToHeaderUri);
        var text = SipMessage.Build($"ACK {(ok ? _remoteTarget : tx.Uri)} SIP/2.0", hdrs);
        if (ok) _lastAck = (tx.Seq, text);
        _t.Send(text);
    }

    private void OnMessage(SipMessage m)
    {
        if (m.IsRequest) { if (m.Header("call-id") == CallId) HandleRequest(m); return; }
        if (m.Header("call-id") != CallId) return;
        var branch = SipMessage.BranchOf(m.All("via").FirstOrDefault());
        if (branch == null || !_tx.TryGetValue(branch, out var tx))
        {
            // retransmitted 2xx for an INVITE we have already ACKed
            var cs = m.CSeq();
            if (cs.Method == "INVITE" && m.Status is >= 200 and < 300 && _lastAck is { } a && a.Seq == cs.Seq) _t.Send(a.Text);
            return;
        }
        if (m.Status < 200) { tx.Provisional = true; return; }
        _tx.TryRemove(branch, out _);
        if (tx.Method == "INVITE")
        {
            if (m.Status < 300)
            {
                _toTag = SipMessage.TagOf(m.Header("to")) ?? _toTag;
                var contact = m.Header("contact");
                if (!string.IsNullOrEmpty(contact)) _remoteTarget = SipMessage.UriOf(contact);
            }
            SendAck(tx, m);
        }
        tx.Done.TrySetResult(m);
    }

    private void Reply(SipMessage req, int status, string reason, string body = "", string? contentType = null, string? contact = null)
    {
        var to = req.Header("to") ?? "";
        if (SipMessage.TagOf(to) == null) to += $";tag={_fromTag}";
        var hdrs = req.All("via").Select(v => ("Via", v)).ToList();
        hdrs.Add(("From", req.Header("from") ?? ""));
        hdrs.Add(("To", to));
        hdrs.Add(("Call-ID", req.Header("call-id") ?? ""));
        hdrs.Add(("CSeq", req.Header("cseq") ?? ""));
        if (contact != null) hdrs.Add(("Contact", contact));
        if (contentType != null) hdrs.Add(("Content-Type", contentType));
        _t.Send(SipMessage.Build($"SIP/2.0 {status} {reason}", hdrs, body));
    }

    private void HandleRequest(SipMessage req)
    {
        switch (req.Method)
        {
            case "ACK":
                return;
            case "BYE":
                Reply(req, 200, "OK");
                _log.LogInformation("[{Name}] recorder sent BYE", _name);
                RemoteBye = true;
                foreach (var s in Streams) s.Stop();
                Ended.TrySetResult();
                return;
            case "INVITE":
            case "UPDATE":
                // recorder-initiated refresh or takeover: accept and follow any new media address
                if (!string.IsNullOrEmpty(req.Body)) ApplyAnswer(req);
                // a re-INVITE / UPDATE is a target refresh (RFC 3261 12.2.2): later requests, the BYE included, go to its Contact
                var newTarget = req.Header("contact");
                if (!string.IsNullOrEmpty(newTarget)) _remoteTarget = SipMessage.UriOf(newTarget);
                Reply(req, 200, "OK", BuildSdp("tester"), "application/sdp", Contact("tester"));
                return;
            default:
                Reply(req, 200, "OK");
                return;
        }
    }

    /// <summary>Reads the recorder's SDP (single or multipart) and points each stream at it (by a=label, else by order).</summary>
    private void ApplyAnswer(SipMessage msg)
    {
        var sdp = msg.Body;
        var ct = msg.Header("content-type") ?? "";
        var b = Regex.Match(ct, "boundary=\"?([^\";]+)\"?", RegexOptions.IgnoreCase);
        if (b.Success)
        {
            sdp = "";
            foreach (var part in msg.Body.Split("--" + b.Groups[1].Value))
            {
                var sep = part.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                if (sep < 0) continue;
                if (Regex.IsMatch(part[..sep], @"content-type:\s*application/sdp", RegexOptions.IgnoreCase)) { sdp = part[(sep + 4)..]; break; }
            }
        }
        if (string.IsNullOrWhiteSpace(sdp)) throw new InvalidDataException("recorder answer has no SDP");

        string? sessionIp = null;
        var media = new List<(int Port, string? Ip, string? Label)>();
        foreach (var raw in sdp.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (line.StartsWith("m="))
            {
                var f = line[2..].Split(' ');
                media.Add((f[0] == "audio" && f.Length > 1 && int.TryParse(f[1], out var port) ? port : -1, null, null));
            }
            else if (line.StartsWith("c=IN IP4 "))
            {
                var ip = line[9..].Split('/')[0].Trim();
                if (media.Count == 0) sessionIp = ip; else media[^1] = (media[^1].Port, ip, media[^1].Label);
            }
            else if (line.StartsWith("a=label:") && media.Count > 0) media[^1] = (media[^1].Port, media[^1].Ip, line[8..].Trim());
        }
        var audio = media.Where(x => x.Port >= 0).ToList();
        for (var i = 0; i < Streams.Count; i++)
        {
            var s = Streams[i];
            var m = audio.FirstOrDefault(x => x.Label == s.Label);
            if (m == default && i < audio.Count) m = audio[i];
            var ip = m.Ip ?? sessionIp;
            s.Remote = m.Port > 0 && ip != null && IPAddress.TryParse(ip, out var addr) ? new IPEndPoint(addr, m.Port) : null;
        }
    }

    public async Task StartAsync()
    {
        var (body, contentType) = BuildOffer(this);
        var res = await RequestAsync("INVITE", body, contentType, InviteHeaders);
        if (res.Status >= 300) throw new InvalidOperationException($"INVITE rejected: {res.Status} {res.Reason}");
        ApplyAnswer(res);
        foreach (var s in Streams)
        {
            if (s.Remote == null) _log.LogWarning("[{Name}] stream {Label} rejected by recorder (port 0)", _name, s.Label);
            else s.Start();
        }
        _log.LogInformation("[{Name}] {Status} — RTP → {Streams}", _name, res.Status,
            string.Join(" ", Streams.Select(s => $"{s.Label}:{s.Remote?.ToString() ?? "none"}")));
    }

    public async Task StopAsync(string body = "", string? contentType = null)
    {
        if (Interlocked.Exchange(ref _stopped, 1) == 1) return;
        foreach (var s in Streams) s.Stop();
        if (_toTag != null && !RemoteBye)
        {
            try
            {
                var res = await RequestAsync("BYE", body, contentType);
                if (res.Status >= 300) Error ??= $"BYE: {res.Status} {res.Reason}";
            }
            catch (Exception ex) { Error ??= $"BYE: {ex.Message}"; }
        }
        Ended.TrySetResult();
    }

    public Task<SipMessage> UpdateAsync(string body, string contentType) =>
        RequestAsync("UPDATE", body, contentType, new[] { ("Contact", Contact("siprec-tester")) });

    public void Dispose()
    {
        _t.Message -= OnMessage;
        foreach (var s in Streams) s.Dispose();
    }
}
