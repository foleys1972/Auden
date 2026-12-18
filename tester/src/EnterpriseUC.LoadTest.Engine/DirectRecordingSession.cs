using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.Engine.RecordingClient;

namespace EnterpriseUC.LoadTest.Engine;

/// <summary>
/// One recorded call sent straight to the recording system (the Recording Router or a logger), with no PBX in between:
///  - SIPREC: one SIP session, multipart SDP + RFC 7865 metadata, two sendonly G.711 streams (as an SBC sends it)
///  - Cisco BiB: two SIP calls (near end = the recorded phone, far end = the other party), one sendonly
///    stream each, as CUCM sends them on the recording trunk. The far leg's x-refci is the near leg's
///    x-farendrefci. Both legs go to the
///    same destination — the recorder keeps them together as one recording.
/// </summary>
public class DirectRecordingSession : IDisposable
{
    private static int _refciCounter = RandomNumberGenerator.GetInt32(10_000_000, 20_000_000);

    private readonly ILogger _logger;
    private readonly RecordingSessionOptions _o;
    private readonly List<RecordingDialog> _dialogs = new();
    private readonly List<SipTransport> _transports = new();
    private readonly CancellationTokenSource _lifetime = new();
    private RecordingDialog? _siprecDialog;
    private BtSiprecMetadata? _btMetadata;
    private Task? _btUpdateTask;
    private Task? _stopTask;
    private int _completed;
    private bool _disposed;

    public string CallId => _o.CallId;
    public string FromUri => _o.FromUri;
    public string ToUri => _o.ToUri;
    public RecordingTarget Target => _o.Target;
    public CallState State { get; private set; } = CallState.Idle;
    public DateTime StartTime { get; private set; }
    public DateTime? ConnectTime { get; private set; }
    public DateTime? EndTime { get; private set; }
    public TimeSpan? Duration => ConnectTime.HasValue ? (EndTime ?? DateTime.UtcNow) - ConnectTime : null;
    public string? ErrorMessage { get; private set; }
    public bool EndedByRecorder { get; private set; }
    public long PacketsSent => _dialogs.Sum(d => d.Streams.Sum(s => s.PacketsSent));

    public event EventHandler<DirectRecordingSession>? SessionCompleted;
    public event EventHandler<string>? ErrorOccurred;

    public DirectRecordingSession(ILogger<DirectRecordingSession> logger, RecordingSessionOptions options)
    {
        _logger = logger;
        _o = options;
    }

    /// <summary>The user part of a SIP URI / extension string ("sip:1234@cucm" → "1234").</summary>
    public static string UserOf(string uri)
    {
        var m = Regex.Match(uri ?? "", @"^(?:<)?(?:sips?:|tel:)?([^@;>]+)");
        return m.Success ? m.Groups[1].Value.Trim() : (uri ?? "").Trim();
    }

    /// <summary>Places the call, starts the audio and schedules the hang-up. Returns false if the recorder refused it.</summary>
    public async Task<bool> StartAsync(CancellationToken cancellationToken = default)
    {
        StartTime = DateTime.UtcNow;
        State = CallState.Initiating;
        try
        {
            if (_o.Type is RecordingCallType.Siprec or RecordingCallType.BtIpTradeSiprec) await BuildSiprecAsync(cancellationToken);
            else await BuildCiscoAsync(cancellationToken);

            await Task.WhenAll(_dialogs.Select(d => d.StartAsync()));

            ConnectTime = DateTime.UtcNow;
            State = CallState.Connected;
            _logger.LogInformation("Recording call {CallId} ({Type}) {From} → {To} connected via {Target}",
                CallId, _o.Type, UserOf(FromUri), UserOf(ToUri), _o.Target);
            if (_btMetadata != null && _siprecDialog != null)
                _btUpdateTask = RunBtUpdatesAsync(_siprecDialog, _btMetadata, _lifetime.Token);

            // hang up after the call duration, when the test is stopped, or when the recorder ends every leg
            var stopSignal = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _lifetime.Token);
            _ = Task.Run(async () =>
            {
                var recorderEnded = Task.WhenAll(_dialogs.Select(d => d.Ended.Task));
                try { await Task.WhenAny(Task.Delay(_o.Duration, stopSignal.Token), recorderEnded); }
                catch (OperationCanceledException) { }
                finally { stopSignal.Dispose(); }
                await StopAsync();
            });
            return true;
        }
        catch (Exception ex)
        {
            ErrorMessage = ex.Message;
            _logger.LogWarning("Recording call {CallId} to {Target} failed: {Error}", CallId, _o.Target, ex.Message);
            ErrorOccurred?.Invoke(this, ex.Message);
            await StopAsync(); // hang up any leg that did connect, then report completion
            return false;
        }
    }

    private async Task<SipTransport> NewTransportAsync(CancellationToken ct)
    {
        var t = new SipTransport(_o.Target, _logger);
        _transports.Add(t);
        await t.StartAsync(_o.LocalIp, ct);
        return t;
    }

    // ------------------------------------------------------------------ SIPREC

    private async Task BuildSiprecAsync(CancellationToken ct)
    {
        var t = await NewTransportAsync(ct);
        var near = AudioLibrary.Load(_o.AudioFile, 440);
        var far = AudioLibrary.Load(_o.AudioFile, 660);
        var bt = _o.Type == RecordingCallType.BtIpTradeSiprec;
        var mixed = bt && _o.BtMixedMode;
        var streams = new List<RtpStream>
        {
            new("1", t.LocalIp, mixed ? Mix(near, far, far.Length / 2) : near, 0, _o.Codec),
        };
        if (!mixed) streams.Add(new("2", t.LocalIp, far, far.Length / 2, _o.Codec));
        var fromUser = UserOf(FromUri);
        var toUser = UserOf(ToUri);
        var sipCallId = $"{CallId}@siprec-tester";
        var meta = bt
            ? null
            : new SiprecMetadata(sipCallId,
                new[] { ($"sip:{fromUser}@{_o.Domain}", fromUser), ($"sip:{toUser}@{_o.Domain}", toUser) });
        if (bt)
        {
            _btMetadata = new BtSiprecMetadata(
                sipCallId,
                string.IsNullOrWhiteSpace(_o.BtUserId) ? fromUser : _o.BtUserId.Trim(),
                string.IsNullOrWhiteSpace(_o.BtTurretId) ? "T-0042" : _o.BtTurretId.Trim(),
                $"sip:{fromUser}@{_o.Domain}", fromUser, $"sip:{toUser}@{_o.Domain}", toUser, mixed);
        }

        var dialog = new RecordingDialog($"{CallId} siprec", t, _o.Target, sipCallId, streams, _logger)
        {
            FromHeaderUri = $"<sip:siprec-tester@{t.LocalIp}>",
            ToHeaderUri = $"<sip:recorder@{_o.Target.Host}>",
            InviteHeaders = new()
            {
                ("Contact", $"<sip:siprec-tester@{t.LocalIp}:{t.LocalPort}{(t.IsTcp ? ";transport=tcp" : "")}>;+sip.src"),
                ("Require", "siprec"),
                ("Supported", "timer"),
                ("Allow", "INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO"),
                ("Accept", "application/sdp, application/rs-metadata+xml"),
                ("User-Agent", "SIPSurge-recording-test"),
            },
            BuildOffer = d =>
            {
                var boundary = "surge" + SipMessage.Rand(6);
                var body = string.Join("\r\n",
                    $"--{boundary}",
                    "Content-Type: application/sdp",
                    "",
                    d.BuildSdp("siprec-tester"),
                    $"--{boundary}",
                    "Content-Type: application/rs-metadata+xml",
                    "Content-Disposition: recording-session",
                    "",
                    bt ? _btMetadata!.BuildComplete() : meta!.ToXml(),
                    $"--{boundary}--",
                    "");
                return (body, $"multipart/mixed;boundary={boundary}");
            },
        };
        _dialogs.Add(dialog);
        _siprecDialog = dialog;
    }

    private static short[] Mix(short[] first, short[] second, int secondOffset)
    {
        var mixed = new short[Math.Max(first.Length, second.Length)];
        for (var i = 0; i < mixed.Length; i++)
        {
            var a = first[i % first.Length];
            var b = second[(i + secondOffset) % second.Length];
            mixed[i] = (short)Math.Clamp((a + b) / 2, short.MinValue, short.MaxValue);
        }
        return mixed;
    }

    private async Task RunBtUpdatesAsync(RecordingDialog dialog, BtSiprecMetadata metadata, CancellationToken ct)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(1), ct);
            metadata.MarkAnswered();
            await SendBtUpdateAsync(dialog, metadata, ct);
            if (metadata.Mixed)
            {
                await Task.Delay(TimeSpan.FromSeconds(1), ct);
                metadata.JoinMixedCall();
                await SendBtUpdateAsync(dialog, metadata, ct);
                await Task.Delay(TimeSpan.FromSeconds(1), ct);
                metadata.LeaveMixedCall();
                await SendBtUpdateAsync(dialog, metadata, ct);
            }
            else
            {
                await Task.Delay(TimeSpan.FromSeconds(1), ct);
                metadata.SwapDevice();
                await SendBtUpdateAsync(dialog, metadata, ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex)
        {
            ErrorMessage ??= $"BT IPTrade metadata update failed: {ex.Message}";
            _logger.LogWarning(ex, "BT IPTrade metadata update failed for recording call {CallId}", CallId);
        }
    }

    private static async Task SendBtUpdateAsync(RecordingDialog dialog, BtSiprecMetadata metadata, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var response = await dialog.UpdateAsync(metadata.BuildPartial(), "application/rs-metadata+xml");
        if (response.Status >= 300) throw new InvalidOperationException($"UPDATE rejected: {response.Status} {response.Reason}");
    }

    // ------------------------------------------------------------------ Cisco Built-in-Bridge

    private async Task BuildCiscoAsync(CancellationToken ct)
    {
        var nearAddr = UserOf(FromUri);
        var farAddr = UserOf(ToUri);
        // CUCM gives each leg its own call id. The far leg's x-refci is the near leg's x-farendrefci.
        var nearRefci = Interlocked.Increment(ref _refciCounter);
        var farRefci = Interlocked.Increment(ref _refciCounter);
        var nearDevice = DeviceName(nearAddr);
        var farDevice = DeviceName(farAddr);
        var cluster = _o.ClusterId;
        var verba = VerbaConversation.Create(CallId, nearAddr, farAddr, nearDevice, farDevice, _o.Domain, _o.Duration, _o.Codec, nearRefci, farRefci);

        foreach (var leg in new[] { "near", "far" })
        {
            var t = await NewTransportAsync(ct);
            var audio = AudioLibrary.Load(_o.AudioFile, leg == "near" ? 440 : 660);
            var stream = new RtpStream(leg == "near" ? "1" : "2", t.LocalIp, audio, leg == "near" ? 0 : audio.Length / 2, _o.Codec);
            var thisRefci = leg == "near" ? nearRefci : farRefci;
            var otherRefci = leg == "near" ? farRefci : nearRefci;
            var p = string.Join(";",
                $"x-{leg}end", $"x-refci={thisRefci}", $"x-nearendclusterid={cluster}", $"x-nearenddevice={nearDevice}",
                $"x-nearendaddr={nearAddr}", $"x-farendrefci={otherRefci}", $"x-farendclusterid={cluster}",
                $"x-farenddevice={farDevice}", $"x-farendaddr={farAddr}");
            var headers = new List<(string, string)>
            {
                ("Contact", $"<sip:cucm@{t.LocalIp}:{t.LocalPort}{(t.IsTcp ? ";transport=tcp" : "")}>"),
                ("Supported", "timer"),
                ("Allow", "INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO"),
                ("User-Agent", "Cisco-CUCM-SIPSurge"),
            };
            headers.AddRange(verba.Headers(t.LocalIp.ToString()));
            headers.AddRange(verba.IdentityHeaders());
            var dialog = new RecordingDialog($"{CallId} {leg}-end", t, _o.Target, $"{CallId}-{leg}@cucm-tester", new List<RtpStream> { stream }, _logger)
            {
                FromHeaderUri = $"<sip:{(leg == "near" ? nearAddr : farAddr)}@{_o.Domain};{p}>",
                ToHeaderUri = $"<sip:recorder@{_o.Target.Host}>",
                InviteHeaders = headers,
                BuildOffer = d => (d.BuildSdp("CiscoSystemsCCM-SIP", "SIP Call"), "application/sdp"),
            };
            _dialogs.Add(dialog);
        }
    }

    /// <summary>
    /// One Verba conversation for both Cisco BiB legs. Field values match the Cisco headers and the
    /// From-URI x-nearend / x-farend parameters, so a recorder stores the same parties and the same call id.
    /// </summary>
    internal sealed class VerbaConversation
    {
    private static readonly string[] Given = { "Alex", "Priya", "Sam", "Elena", "Jordan", "Riley" };
    private static readonly string[] Family = { "Nguyen", "Patel", "Okoye", "Berg", "Silva", "Khan" };

    private readonly List<(string, string)> _fields;

    public string CiscoGuid { get; }
    public string NativeCallId { get; }
    public string SourceCaller { get; }
    public string DestinationCaller { get; }
    public string SourceName { get; }
    public string DestinationName { get; }
    public string SourceDevice { get; }
    public string DestinationDevice { get; }
    public string Domain { get; }
    public int NearRefci { get; }
    public int FarRefci { get; }

    private VerbaConversation(
        List<(string, string)> fields, string ciscoGuid, string nativeCallId,
        string sourceCaller, string destinationCaller, string sourceName, string destinationName,
        string sourceDevice, string destinationDevice, string domain, int nearRefci, int farRefci)
    {
        _fields = fields;
        CiscoGuid = ciscoGuid;
        NativeCallId = nativeCallId;
        SourceCaller = sourceCaller;
        DestinationCaller = destinationCaller;
        SourceName = sourceName;
        DestinationName = destinationName;
        SourceDevice = sourceDevice;
        DestinationDevice = destinationDevice;
        Domain = domain;
        NearRefci = nearRefci;
        FarRefci = farRefci;
    }

    public IEnumerable<(string, string)> Headers(string sourceIp)
    {
        foreach (var field in _fields)
            yield return field.Item1 == "source_ip" ? ("source_ip", sourceIp) : field;
        yield return ("X-Verba-Metadata", MetadataXml(sourceIp));
    }

    /// <summary>Cisco headers a recorder already maps, carrying the same values as the Verba fields.</summary>
    public IEnumerable<(string, string)> IdentityHeaders()
    {
        var sourceUri = $"sip:{SourceCaller}@{Domain}";
        var destUri = $"sip:{DestinationCaller}@{Domain}";
        yield return ("Cisco-Guid", CiscoGuid);
        yield return ("Session-ID", $"{NativeCallId};remote=00000000000000000000000000000000");
        yield return ("P-Asserted-Identity", $"\"{SourceName}\" <{sourceUri}>");
        yield return ("Remote-Party-ID", $"\"{SourceName}\" <{sourceUri}>;party=calling;screen=yes;privacy=off");
        yield return ("Remote-Party-ID", $"\"{DestinationName}\" <{destUri}>;party=called;screen=yes;privacy=off");
    }

    public static VerbaConversation Create(
        string callId, string near, string far, string nearDevice, string farDevice,
        string domain, TimeSpan duration, string codec, int nearRefci, int farRefci)
    {
        domain = string.IsNullOrWhiteSpace(domain) ? "recording.test" : domain;
        var id = Guid.NewGuid().ToString();
        var guidBytes = RandomNumberGenerator.GetBytes(16);
        var native = Convert.ToHexString(guidBytes).ToLowerInvariant();
        var ciscoGuid = $"{U32(guidBytes, 0)}-{U32(guidBytes, 4)}-{U32(guidBytes, 8)}-{U32(guidBytes, 12)}";
        var platformId = Convert.ToBase64String(guidBytes);
        var start = DateTime.UtcNow;
        var end = start + duration;
        var sourceName = PersonName(near);
        var destinationName = PersonName(far);
        var recordedUid = StableId(near).ToString();
        var sourceMac = MacOf(nearDevice);
        var destinationMac = MacOf(farDevice);
        // Verba codec table: 106 Opus, 2 G.711 A-law, 4 G.711 µ-law.
        var audioCodec = codec.Contains("OPUS", StringComparison.OrdinalIgnoreCase) ? "106"
            : codec.Contains("PCMA", StringComparison.OrdinalIgnoreCase) ? "2" : "4";

        string Stamp(DateTime t) => t.ToString("yyyy.MM.dd HH:mm:ss.fff");
        var fields = new (string, string)[]
        {
            ("id", id),
            ("modality_id", "voice"),
            ("native_id", $"{native}|1|-1"),
            ("native_call_id", native),
            ("owner_eid", "12"),
            ("location_eid", "12"),
            ("cisco_guid", ciscoGuid),
            ("ms_conversation_id", platformId),
            ("location", "NY-RECORDER"),
            ("source_device", nearDevice),
            ("source_device_id", sourceMac),
            ("source_eth", sourceMac),
            ("source_ip", "0.0.0.0"),
            ("source_caller_id", near),
            ("source_name", sourceName),
            ("destination_device", farDevice),
            ("destination_device_id", destinationMac),
            ("destination_eth", destinationMac),
            ("destination_ip", FakeIp(far)),
            ("destination_caller_id", far),
            ("destination_name", destinationName),
            ("referred_by", near),
            ("refer_to", far),
            ("recorded_cid", near),
            ("recorded_uid", recordedUid),
            ("recording_id", callId),
            ("start_time", Stamp(start)),
            ("end_time", Stamp(end)),
            ("media_length", Math.Max(1, (int)duration.TotalSeconds).ToString()),
            ("audio_codec_id", audioCodec),
            ("video_codec_id", "299"),
            ("direction_id", "0"),
            ("cause_id", "0"),
            ("signaling_id", "2"),
            ("recorder_service_id", "2"),
            ("recorded_party", "0"),
            ("ondemand", "false"),
            ("conference", "false"),
            ("keep", "false"),
            ("controlled", "false"),
            ("voice_mail", "false"),
            ("manual", "0"),
            ("platform_call_id", ciscoGuid),
            ("meeting_id", id),
            ("meeting_uri", $"sip:{near}@{domain}"),
            ("source_user_id", recordedUid),
            ("destination_user_id", StableId(far).ToString()),
            ("agent_id", AgentId(sourceName)),
            ("encryption_id", "1"),
            ("signature_id", "1"),
            ("enterprise_id", "12"),
            ("cisco_id_nearend", near),
            ("cisco_id_farend", far),
            ("nearend_refci", nearRefci.ToString()),
            ("farend_refci", farRefci.ToString()),
            ("exists_related_call", "1"),
            ("silence_percent", "5"),
            ("crosstalk_percent", "2"),
            ("talkover_percent", "2"),
            ("longest_silence_length", "11"),
            ("sms", "-"),
            ("secondary", "0"),
            ("url", $"{start:yyyy}\\{start:MM}\\{start:dd}\\{id}_({start:yyyyMMddHHmmssfff}).wav"),
        };
        return new VerbaConversation(fields.ToList(), ciscoGuid, native, near, far, sourceName, destinationName, nearDevice, farDevice, domain, nearRefci, farRefci);
    }

    private string MetadataXml(string sourceIp)
    {
        var sb = new StringBuilder();
        sb.Append("<?xml version=\"1.0\" encoding=\"UTF-8\"?><conversation>");
        foreach (var field in _fields)
        {
            var value = field.Item1 == "source_ip" ? sourceIp : field.Item2;
            sb.Append('<').Append(field.Item1).Append('>').Append(Esc(value)).Append("</").Append(field.Item1).Append('>');
        }
        sb.Append("<participants>")
          .Append(Participant(SourceCaller, SourceName, SourceDevice, "calling", NearRefci))
          .Append(Participant(DestinationCaller, DestinationName, DestinationDevice, "called", FarRefci))
          .Append("</participants></conversation>");
        return sb.ToString();
    }

    private static string Participant(string caller, string name, string device, string role, int refci) =>
        $"<participant><caller_id>{Esc(caller)}</caller_id><name>{Esc(name)}</name><device>{Esc(device)}</device><role>{role}</role><refci>{refci}</refci></participant>";

    private static string Esc(string s) => s.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");

    private static uint U32(byte[] b, int o) =>
        ((uint)b[o] << 24) | ((uint)b[o + 1] << 16) | ((uint)b[o + 2] << 8) | b[o + 3];

    private static string AgentId(string name)
    {
        var parts = name.Split(' ', 2);
        var family = parts.Length > 1 ? parts[1] : parts[0];
        return $"{char.ToLowerInvariant(parts[0][0])}{family.ToLowerInvariant()}";
    }

    private static string PersonName(string ext)
    {
        var n = StableId(ext);
        return $"{Given[n % Given.Length]} {Family[(n / 7) % Family.Length]}";
    }

    private static int StableId(string ext)
    {
        var n = 1000;
        foreach (var c in ext) n = (n * 33 + c) % 900000;
        return n;
    }

    private static string MacOf(string device)
    {
        var hex = device.StartsWith("SEP", StringComparison.OrdinalIgnoreCase) ? device[3..] : device;
        hex = hex.PadRight(12, '0')[..12];
        return string.Join(":", Enumerable.Range(0, 6).Select(i => hex.Substring(i * 2, 2)));
    }

    private static string FakeIp(string ext)
    {
        var n = StableId(ext);
        return $"10.64.{(n / 250) % 250}.{(n % 250) + 1}";
    }
}

/// <summary>A stable SEP… device name per extension, like a Cisco phone's.</summary>
    private static string DeviceName(string ext)
    {
        var h = SHA1.HashData(Encoding.UTF8.GetBytes(ext));
        return "SEP" + Convert.ToHexString(h, 0, 6);
    }

    // ------------------------------------------------------------------ stop

    /// <summary>Hangs up every leg (BYE) once; later calls wait for the same hang-up.</summary>
    public Task StopAsync(CancellationToken cancellationToken = default)
    {
        lock (_dialogs) _stopTask ??= StopCoreAsync();
        return _stopTask;
    }

    private async Task StopCoreAsync()
    {
        _lifetime.Cancel();
        if (_btUpdateTask != null) await _btUpdateTask;
        var byeMetadata = _btMetadata?.StopAndBuild();
        await Task.WhenAll(_dialogs.Select(d => d.StopAsync(
            byeMetadata ?? "",
            byeMetadata == null ? null : "application/rs-metadata+xml")));
        EndTime = DateTime.UtcNow;
        EndedByRecorder = _dialogs.Count > 0 && _dialogs.Any(d => d.RemoteBye);
        ErrorMessage ??= _dialogs.Select(d => d.Error).FirstOrDefault(e => e != null);
        State = ConnectTime.HasValue && ErrorMessage == null ? CallState.Terminated : CallState.Failed;
        foreach (var d in _dialogs) d.Dispose();
        foreach (var t in _transports) t.Dispose();
        if (ConnectTime.HasValue)
            _logger.LogInformation("Recording call {CallId} ended after {Seconds:F1}s ({Packets} RTP packets{By})",
                CallId, Duration?.TotalSeconds ?? 0, PacketsSent, EndedByRecorder ? ", ended by recorder" : "");
        if (Interlocked.Exchange(ref _completed, 1) == 0) SessionCompleted?.Invoke(this, this);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _lifetime.Cancel();
        foreach (var d in _dialogs) d.Dispose();
        foreach (var t in _transports) t.Dispose();
        _lifetime.Dispose();
    }
}

/// <summary>RFC 7865 recording metadata: participant i sends stream i and receives the other.</summary>
internal sealed class SiprecMetadata
{
    private readonly string _sipCallId;
    private readonly string _sessionId = Id();
    private readonly (string Aor, string Name, string Id)[] _participants;
    private readonly (string Label, string Id)[] _streams = { ("1", Id()), ("2", Id()) };

    public SiprecMetadata(string sipCallId, (string Aor, string Name)[] participants)
    {
        _sipCallId = sipCallId;
        _participants = participants.Select(p => (p.Aor, p.Name, Id())).ToArray();
    }

    private static string Id() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(16));
    private static string Esc(string s) => s.Replace("&", "&amp;").Replace("<", "&lt;").Replace("\"", "&quot;");

    public string ToXml()
    {
        var now = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        var sb = new StringBuilder();
        sb.Append("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n")
          .Append("<recording xmlns='urn:ietf:params:xml:ns:recording:1'>\r\n")
          .Append("  <datamode>complete</datamode>\r\n")
          .Append($"  <session session_id=\"{_sessionId}\">\r\n")
          .Append($"    <sipSessionID>{Esc(_sipCallId)}</sipSessionID>\r\n")
          .Append($"    <start-time>{now}</start-time>\r\n")
          .Append("  </session>\r\n");
        foreach (var p in _participants)
            sb.Append($"  <participant participant_id=\"{p.Id}\">\r\n")
              .Append($"    <nameID aor=\"{Esc(p.Aor)}\"><name xml:lang=\"en\">{Esc(p.Name)}</name></nameID>\r\n")
              .Append("  </participant>\r\n");
        foreach (var s in _streams)
            sb.Append($"  <stream stream_id=\"{s.Id}\" session_id=\"{_sessionId}\">\r\n")
              .Append($"    <label>{s.Label}</label>\r\n")
              .Append("  </stream>\r\n");
        for (var i = 0; i < _participants.Length; i++)
            sb.Append($"  <participantsessionassoc participant_id=\"{_participants[i].Id}\" session_id=\"{_sessionId}\">\r\n")
              .Append($"    <associate-time>{now}</associate-time>\r\n")
              .Append("  </participantsessionassoc>\r\n")
              .Append($"  <participantstreamassoc participant_id=\"{_participants[i].Id}\">\r\n")
              .Append($"    <send>{_streams[i].Id}</send>\r\n")
              .Append($"    <recv>{_streams[1 - i].Id}</recv>\r\n")
              .Append("  </participantstreamassoc>\r\n");
        sb.Append("</recording>\r\n");
        return sb.ToString();
    }
}

/// <summary>IPTrade SIPREC metadata used to exercise complete, partial, mixed-channel, and BYE flows.</summary>
internal sealed class BtSiprecMetadata
{
    private const string Namespace = "http://iptrade/iptradeCallRecording";
    private readonly string _sipCallId;
    private readonly string _groupId = Id();
    private readonly string[] _participantIds = { Id(), Id() };
    private readonly string[] _streamIds;
    private readonly string _userId;
    private readonly string _turretId;
    private readonly string[] _aors;
    private readonly string[] _names;
    private readonly DateTime _start = DateTime.UtcNow;
    private readonly List<BtSession> _sessions = new();
    private int _deviceId = 5;
    private bool _answered;

    public bool Mixed { get; }

    public BtSiprecMetadata(
        string sipCallId, string userId, string turretId,
        string firstAor, string firstName, string secondAor, string secondName, bool mixed)
    {
        _sipCallId = sipCallId;
        _userId = userId;
        _turretId = turretId;
        _aors = new[] { firstAor, secondAor };
        _names = new[] { firstName, secondName };
        Mixed = mixed;
        _streamIds = mixed ? new[] { Id() } : new[] { Id(), Id() };
        _sessions.Add(new BtSession($"BT-{sipCallId}", "2147483660", 0, _start, 0));
    }

    public void MarkAnswered() => _answered = true;
    public void SwapDevice() => _deviceId = 4;

    public void JoinMixedCall()
    {
        if (!Mixed) throw new InvalidOperationException("A mixed call can only be added to mixed mode");
        if (_sessions.Count == 1) _sessions.Add(new BtSession($"BT-{_sipCallId}-2", "2147483661", 2, DateTime.UtcNow, 1, _sessions[0].CallRef));
    }

    public void LeaveMixedCall()
    {
        if (_sessions.Count > 1) _sessions[1].Stop ??= DateTime.UtcNow;
    }

    public string BuildComplete() => Build("complete");
    public string BuildPartial() => Build("partial");

    public string StopAndBuild()
    {
        var now = DateTime.UtcNow;
        foreach (var session in _sessions) session.Stop ??= now;
        return Build("partial");
    }

    private string Build(string mode)
    {
        var sb = new StringBuilder();
        var groupTime = Time(_start);
        sb.Append("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n")
          .Append("<recording xmlns=\"urn:ietf:params:xml:ns:recording:1\">\r\n")
          .Append($"  <datamode>{mode}</datamode>\r\n")
          .Append($"  <group group_id=\"{_groupId}\"><associate-time>{groupTime}</associate-time>")
          .Append(VendorFields(("UserID", _userId), ("TurretID", _turretId)))
          .Append("</group>\r\n");
        foreach (var session in _sessions)
        {
            sb.Append($"  <session session_id=\"{session.Id}\"><group-ref>{_groupId}</group-ref>");
            sb.Append(session.Stop is { } stop
                ? $"<stop-time>{Time(stop)}</stop-time>"
                : $"<start-time>{Time(session.Start)}</start-time>");
            sb.Append(VendorFields(
                ("CallID", session.CallId, (string?)null),
                ("CallType", session.CallType.ToString(), null),
                ("DeviceID", (session.CallType == 0 ? _deviceId : 10).ToString(), null),
                ("CTIOnly", "0", null),
                ("Test", "0", null),
                ("SIPCallDirection", session.Direction.ToString(), null),
                ("Slot", session.CallType == 0 ? "111101" : "111102", null),
                ("CallRef", session.CallRef, session.Added),
                ("TalkState", "1", null),
                ("Suid", _userId, null),
                ("TurretID", _turretId, null),
                ("CallState", _answered ? "1" : "0", null)))
              .Append("</session>\r\n");
        }
        for (var i = 0; i < _participantIds.Length; i++)
        {
            sb.Append($"  <participant participant_id=\"{_participantIds[i]}\"><nameID aor=\"{Xml(_aors[i])}\">")
              .Append($"<name xml:lang=\"en\">{Xml(_names[i])}</name></nameID></participant>\r\n");
        }
        for (var i = 0; i < _streamIds.Length; i++)
            sb.Append($"  <stream stream_id=\"{_streamIds[i]}\" session_id=\"{_sessions[0].Id}\"><label>{i + 1}</label></stream>\r\n");
        foreach (var session in _sessions)
        {
            var start = Time(session.Start);
            var stop = session.Stop is { } stoppedAt ? Time(stoppedAt) : null;
            sb.Append($"  <sessionrecordingassoc session_id=\"{session.Id}\">")
              .Append(stop == null ? $"<associate-time>{start}</associate-time>" : $"<disassociate-time>{stop}</disassociate-time>")
              .Append("</sessionrecordingassoc>\r\n");
            for (var i = 0; i < _participantIds.Length; i++)
            {
                sb.Append($"  <participantsessionassoc participant_id=\"{_participantIds[i]}\" session_id=\"{session.Id}\">")
                  .Append(stop == null ? $"<associate-time>{start}</associate-time>" : $"<disassociate-time>{stop}</disassociate-time>")
                  .Append(VendorFields(("isCallingParty", i == 0 ? "true" : "false")))
                  .Append("</participantsessionassoc>\r\n");
            }
        }
        for (var i = 0; i < _participantIds.Length; i++)
        {
            var send = Mixed ? _streamIds[0] : _streamIds[i];
            var receive = Mixed ? _streamIds[0] : _streamIds[1 - i];
            sb.Append($"  <participantstreamassoc participant_id=\"{_participantIds[i]}\"><send>{send}</send><recv>{receive}</recv></participantstreamassoc>\r\n");
        }
        sb.Append("</recording>\r\n");
        return sb.ToString();
    }

    private static string VendorFields(params (string Name, string Value)[] fields) =>
        VendorFields(fields.Select(field => (field.Name, field.Value, (string?)null)).ToArray());

    private static string VendorFields(params (string Name, string Value, string? Added)[] fields)
    {
        var sb = new StringBuilder($"<iptrademetadata xmlns:iptrade=\"{Namespace}\">");
        foreach (var field in fields)
        {
            var added = field.Added == null ? "" : $" added=\"{Xml(field.Added)}\"";
            sb.Append($"<iptrade:{field.Name}{added}>{Xml(field.Value)}</iptrade:{field.Name}>");
        }
        return sb.Append("</iptrademetadata>").ToString();
    }

    private static string Time(DateTime value) => value.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
    private static string Id() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(16));
    private static string Xml(string value) => value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("\"", "&quot;").Replace("'", "&apos;");

    private sealed class BtSession(string callId, string callRef, int callType, DateTime start, int direction, string? added = null)
    {
        public string Id { get; } = BtSiprecMetadata.Id();
        public string CallId { get; } = callId;
        public string CallRef { get; } = callRef;
        public string? Added { get; } = added;
        public int CallType { get; } = callType;
        public int Direction { get; } = direction;
        public DateTime Start { get; } = start;
        public DateTime? Stop { get; set; }
    }
}
