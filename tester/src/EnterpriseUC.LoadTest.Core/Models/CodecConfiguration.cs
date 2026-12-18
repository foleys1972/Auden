namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Configuration for codec testing
/// </summary>
public class CodecConfiguration
{
    /// <summary>
    /// List of codecs to test (in priority order)
    /// </summary>
    public List<SipCodec> PreferredCodecs { get; set; } = new();
    
    /// <summary>
    /// Whether to test codec negotiation
    /// </summary>
    public bool TestCodecNegotiation { get; set; } = true;
    
    /// <summary>
    /// Whether to test codec fallback
    /// </summary>
    public bool TestCodecFallback { get; set; } = true;
    
    /// <summary>
    /// Whether to measure audio quality metrics
    /// </summary>
    public bool MeasureAudioQuality { get; set; } = true;
    
    /// <summary>
    /// Minimum acceptable MOS score
    /// </summary>
    public double MinMosScore { get; set; } = 3.5;
    
    /// <summary>
    /// Minimum acceptable R-Factor
    /// </summary>
    public double MinRFactor { get; set; } = 70.0;
}

/// <summary>
/// Supported SIP codecs
/// </summary>
public enum SipCodec
{
    /// <summary>
    /// G.711 A-law (PCMA)
    /// </summary>
    PCMA,
    
    /// <summary>
    /// G.711 μ-law (PCMU)
    /// </summary>
    PCMU,
    
    /// <summary>
    /// G.722 wideband
    /// </summary>
    G722,
    
    /// <summary>
    /// G.722.1
    /// </summary>
    G7221,
    
    /// <summary>
    /// G.722.2 (AMR-WB)
    /// </summary>
    G7222,
    
    /// <summary>
    /// G.729
    /// </summary>
    G729,
    
    /// <summary>
    /// G.729a
    /// </summary>
    G729a,
    
    /// <summary>
    /// G.729b
    /// </summary>
    G729b,
    
    /// <summary>
    /// Opus
    /// </summary>
    Opus,
    
    /// <summary>
    /// AMR
    /// </summary>
    AMR,
    
    /// <summary>
    /// AMR-WB
    /// </summary>
    AMRWB
}

