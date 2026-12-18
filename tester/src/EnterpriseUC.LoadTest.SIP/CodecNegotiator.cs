using System;
using System.Collections.Generic;
using System.Linq;
using EnterpriseUC.LoadTest.Core.Models;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.SIP;

/// <summary>
/// Handles codec negotiation for SIP calls
/// </summary>
public class CodecNegotiator
{
    private readonly ILogger<CodecNegotiator>? _logger;
    private readonly Dictionary<SipCodec, CodecInfo> _codecRegistry;
    
    public CodecNegotiator(ILogger<CodecNegotiator>? logger = null)
    {
        _logger = logger;
        _codecRegistry = InitializeCodecRegistry();
    }
    
    /// <summary>
    /// Negotiate codec between local and remote SDP offers
    /// </summary>
    public SipCodec? NegotiateCodec(
        List<SipCodec> localPreferredCodecs,
        List<SipCodec> remoteOfferedCodecs)
    {
        if (localPreferredCodecs == null || localPreferredCodecs.Count == 0)
        {
            _logger?.LogWarning("No local codecs provided for negotiation");
            return null;
        }
        
        if (remoteOfferedCodecs == null || remoteOfferedCodecs.Count == 0)
        {
            _logger?.LogWarning("No remote codecs provided for negotiation");
            return null;
        }
        
        // Find first codec that both sides support (priority order)
        foreach (var localCodec in localPreferredCodecs)
        {
            if (remoteOfferedCodecs.Contains(localCodec))
            {
                _logger?.LogInformation("Negotiated codec: {Codec}", localCodec);
                return localCodec;
            }
        }
        
        _logger?.LogWarning("No common codec found between local and remote offers");
        return null;
    }
    
    /// <summary>
    /// Get codec information
    /// </summary>
    public CodecInfo? GetCodecInfo(SipCodec codec)
    {
        return _codecRegistry.TryGetValue(codec, out var info) ? info : null;
    }
    
    /// <summary>
    /// Convert codec enum to SDP format string
    /// </summary>
    public string CodecToSdpName(SipCodec codec)
    {
        return codec switch
        {
            SipCodec.PCMA => "PCMA",
            SipCodec.PCMU => "PCMU",
            SipCodec.G722 => "G722",
            SipCodec.G7221 => "G7221",
            SipCodec.G7222 => "G7222",
            SipCodec.G729 => "G729",
            SipCodec.G729a => "G729a",
            SipCodec.G729b => "G729b",
            SipCodec.Opus => "opus",
            SipCodec.AMR => "AMR",
            SipCodec.AMRWB => "AMR-WB",
            _ => codec.ToString()
        };
    }
    
    /// <summary>
    /// Parse SDP codec name to enum
    /// </summary>
    public SipCodec? SdpNameToCodec(string sdpName)
    {
        if (string.IsNullOrWhiteSpace(sdpName))
            return null;
            
        var normalized = sdpName.Trim().ToUpperInvariant();
        
        return normalized switch
        {
            "PCMA" => SipCodec.PCMA,
            "PCMU" => SipCodec.PCMU,
            "G722" => SipCodec.G722,
            "G7221" => SipCodec.G7221,
            "G7222" => SipCodec.G7222,
            "G729" => SipCodec.G729,
            "G729A" => SipCodec.G729a,
            "G729B" => SipCodec.G729b,
            "OPUS" => SipCodec.Opus,
            "AMR" => SipCodec.AMR,
            "AMR-WB" or "AMRWB" => SipCodec.AMRWB,
            _ => null
        };
    }
    
    /// <summary>
    /// Build SDP offer with preferred codecs
    /// </summary>
    public string BuildSdpOffer(List<SipCodec> preferredCodecs, int rtpPort)
    {
        var sdp = new System.Text.StringBuilder();
        sdp.AppendLine("v=0");
        sdp.AppendLine($"o=- {DateTimeOffset.UtcNow.ToUnixTimeSeconds()} {DateTimeOffset.UtcNow.ToUnixTimeSeconds()} IN IP4 0.0.0.0");
        sdp.AppendLine("s=-");
        sdp.AppendLine($"c=IN IP4 0.0.0.0");
        sdp.AppendLine($"m=audio {rtpPort} RTP/AVP");
        
        // Add codec payload types (standard mappings)
        foreach (var codec in preferredCodecs)
        {
            var payloadType = GetCodecPayloadType(codec);
            if (payloadType.HasValue)
            {
                sdp.AppendLine($"a=rtpmap:{payloadType} {CodecToSdpName(codec)}/{GetCodecSampleRate(codec)}");
            }
        }
        
        return sdp.ToString();
    }
    
    /// <summary>
    /// Parse SDP answer to extract negotiated codec
    /// </summary>
    public SipCodec? ParseSdpAnswer(string sdpAnswer, List<SipCodec> localPreferredCodecs)
    {
        if (string.IsNullOrWhiteSpace(sdpAnswer))
            return null;
        
        var lines = sdpAnswer.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        var offeredCodecs = new List<SipCodec>();
        
        // Parse m= line for media description
        bool inAudioMedia = false;
        foreach (var line in lines)
        {
            var trimmed = line.Trim();
            if (trimmed.StartsWith("m=audio"))
            {
                inAudioMedia = true;
                // Parse payload types from m= line
                var parts = trimmed.Split(' ');
                if (parts.Length > 3)
                {
                    for (int i = 3; i < parts.Length; i++)
                    {
                        if (int.TryParse(parts[i], out var payloadType))
                        {
                            // Find codec by payload type
                            var codec = GetCodecByPayloadType(payloadType);
                            if (codec.HasValue)
                            {
                                offeredCodecs.Add(codec.Value);
                            }
                        }
                    }
                }
            }
            else if (trimmed.StartsWith("m="))
            {
                inAudioMedia = false;
            }
            else if (inAudioMedia && trimmed.StartsWith("a=rtpmap:"))
            {
                // Parse rtpmap attribute
                var rtpmap = trimmed.Substring("a=rtpmap:".Length);
                var parts = rtpmap.Split(' ');
                if (parts.Length >= 2)
                {
                    var codecName = parts[1].Split('/')[0];
                    var codec = SdpNameToCodec(codecName);
                    if (codec.HasValue && !offeredCodecs.Contains(codec.Value))
                    {
                        offeredCodecs.Add(codec.Value);
                    }
                }
            }
        }
        
        return NegotiateCodec(localPreferredCodecs, offeredCodecs);
    }
    
    private Dictionary<SipCodec, CodecInfo> InitializeCodecRegistry()
    {
        return new Dictionary<SipCodec, CodecInfo>
        {
            { SipCodec.PCMA, new CodecInfo { Name = "PCMA", SampleRate = 8000, Bitrate = 64, Type = CodecType.Narrowband } },
            { SipCodec.PCMU, new CodecInfo { Name = "PCMU", SampleRate = 8000, Bitrate = 64, Type = CodecType.Narrowband } },
            { SipCodec.G722, new CodecInfo { Name = "G722", SampleRate = 16000, Bitrate = 64, Type = CodecType.Wideband } },
            { SipCodec.G7221, new CodecInfo { Name = "G7221", SampleRate = 16000, Bitrate = 24, Type = CodecType.Wideband } },
            { SipCodec.G7222, new CodecInfo { Name = "G7222", SampleRate = 16000, Bitrate = 24, Type = CodecType.Wideband } },
            { SipCodec.G729, new CodecInfo { Name = "G729", SampleRate = 8000, Bitrate = 8, Type = CodecType.Narrowband } },
            { SipCodec.G729a, new CodecInfo { Name = "G729a", SampleRate = 8000, Bitrate = 8, Type = CodecType.Narrowband } },
            { SipCodec.G729b, new CodecInfo { Name = "G729b", SampleRate = 8000, Bitrate = 8, Type = CodecType.Narrowband } },
            { SipCodec.Opus, new CodecInfo { Name = "Opus", SampleRate = 48000, Bitrate = 32, Type = CodecType.SuperWideband } },
            { SipCodec.AMR, new CodecInfo { Name = "AMR", SampleRate = 8000, Bitrate = 12, Type = CodecType.Narrowband } },
            { SipCodec.AMRWB, new CodecInfo { Name = "AMR-WB", SampleRate = 16000, Bitrate = 24, Type = CodecType.Wideband } }
        };
    }
    
    private int? GetCodecPayloadType(SipCodec codec)
    {
        // Standard RTP payload type mappings (RFC 3551)
        return codec switch
        {
            SipCodec.PCMA => 8,
            SipCodec.PCMU => 0,
            SipCodec.G722 => 9,
            SipCodec.G729 => 18,
            _ => null // Dynamic payload types (96-127) would be assigned during negotiation
        };
    }
    
    private int GetCodecSampleRate(SipCodec codec)
    {
        return _codecRegistry.TryGetValue(codec, out var info) ? info.SampleRate : 8000;
    }
    
    private SipCodec? GetCodecByPayloadType(int payloadType)
    {
        // Standard payload types
        return payloadType switch
        {
            0 => SipCodec.PCMU,
            8 => SipCodec.PCMA,
            9 => SipCodec.G722,
            18 => SipCodec.G729,
            _ => null // Dynamic payload types require SDP parsing
        };
    }
}

/// <summary>
/// Codec information
/// </summary>
public class CodecInfo
{
    public string Name { get; set; } = string.Empty;
    public int SampleRate { get; set; }
    public int Bitrate { get; set; }
    public CodecType Type { get; set; }
}

/// <summary>
/// Codec type classification
/// </summary>
public enum CodecType
{
    Narrowband,      // 8 kHz
    Wideband,        // 16 kHz
    SuperWideband,   // 32+ kHz
    Fullband         // 48 kHz
}

