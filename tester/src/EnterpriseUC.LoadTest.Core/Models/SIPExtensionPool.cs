namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Manages a pool of SIP extensions for load testing
/// Supports 300+ extensions with registration and call handling
/// </summary>
public class SIPExtensionPool
{
    public string PoolName { get; set; } = string.Empty;
    public string BaseExtension { get; set; } = string.Empty; // e.g., "1000"
    public int ExtensionCount { get; set; } = 300;
    public string Domain { get; set; } = string.Empty; // e.g., "cucm.example.com"
    
    // Legacy single credentials (for backward compatibility)
    [Obsolete("Use GetExtensionCredentials instead. This will be removed in a future version.")]
    public string AuthUsername { get; set; } = string.Empty;
    [Obsolete("Use GetExtensionCredentials instead. This will be removed in a future version.")]
    public string AuthPassword { get; set; } = string.Empty;
    
    // Per-extension credential configuration
    /// <summary>
    /// Credential generation mode: "Pattern" (use pattern with {extension} placeholder) or "Individual" (use ExtensionCredentials dictionary)
    /// </summary>
    public string CredentialMode { get; set; } = "Pattern"; // "Pattern" or "Individual"
    
    /// <summary>
    /// Username pattern (e.g., "{extension}" or "ext{extension}"). Use {extension} placeholder for extension number.
    /// </summary>
    public string UsernamePattern { get; set; } = "{extension}";
    
    /// <summary>
    /// Password pattern (e.g., "password{extension}" or "pwd{index}"). Use {extension} or {index} placeholders.
    /// </summary>
    public string PasswordPattern { get; set; } = string.Empty;
    
    /// <summary>
    /// Individual extension credentials (extension number -> (username, password))
    /// Used when CredentialMode is "Individual"
    /// </summary>
    public Dictionary<string, ExtensionCredentials> ExtensionCredentials { get; set; } = new();
    
    public bool AutoRegister { get; set; } = true;
    public int RegistrationInterval { get; set; } = 3600; // seconds
    
    // Auto-answer configuration
    public bool AutoAnswer { get; set; } = false;
    public string? AutoAnswerAudioFile { get; set; } // Path to WAV file to play as virtual mic
    public bool AutoAnswerPlayTone { get; set; } = false;
    public int AutoAnswerToneFrequency { get; set; } = 1000; // Hz
    
    // Audio source: where to play audio from (Trunk or Extension)
    // If Trunk: Audio plays from trunk end (outbound calls), extension doesn't play audio
    // If Extension: Audio plays from extension end (auto-answer), trunk doesn't play audio
    public AudioSource PlayAudioFrom { get; set; } = AudioSource.Extension;
    
    // URI normalization configuration
    /// <summary>
    /// If true, normalizes incoming INVITE To headers by removing port numbers and IP addresses
    /// to match the stored extension URI format (sip:user@domain). Default is true.
    /// Set to false if your PBX sends INVITEs with exact matching URIs.
    /// </summary>
    public bool NormalizeIncomingURIs { get; set; } = true;
    
    // User-Agent configuration
    /// <summary>
    /// User-Agent mode: "Fixed" (all extensions use same), "Random" (random softphone per extension), or "RoundRobin" (cycle through list)
    /// </summary>
    public string UserAgentMode { get; set; } = "Random"; // "Fixed", "Random", or "RoundRobin"
    
    /// <summary>
    /// Fixed User-Agent string (used when UserAgentMode is "Fixed")
    /// </summary>
    public string FixedUserAgent { get; set; } = "SIPUrge/1.0";
    
    /// <summary>
    /// List of common softphone User-Agent strings for realistic simulation
    /// </summary>
    public static readonly string[] CommonSoftphoneUserAgents = new[]
    {
        "X-Lite release 5.9.0 stamp 97479",
        "Zoiper rev.12345",
        "MicroSIP/3.20.3",
        "Bria 5 release 5.2.0 stamp 84208",
        "Linphone/4.5.0",
        "Jitsi 2.10.5550",
        "Ekiga/4.0.1",
        "Twinkle/1.10.2",
        "Yate/6.0.0",
        "SIPp v3.6.1",
        "Grandstream GXP2135 1.0.4.5",
        "Cisco/SPA504G-7.5.7",
        "PolycomSoundPointIP-SPIP_335-UA/5.0.0",
        "Yealink SIP-T46G 66.84.0.5",
        "Panasonic KX-TPA65 1.00"
    };
    
    /// <summary>
    /// Get User-Agent string for a specific extension index
    /// </summary>
    public string GetUserAgentForExtension(int index)
    {
        return UserAgentMode switch
        {
            "Fixed" => FixedUserAgent,
            "Random" => CommonSoftphoneUserAgents[index % CommonSoftphoneUserAgents.Length],
            "RoundRobin" => CommonSoftphoneUserAgents[index % CommonSoftphoneUserAgents.Length],
            _ => FixedUserAgent
        };
    }
    
    /// <summary>
    /// Returns masked password for display purposes
    /// </summary>
    public string MaskedPassword => string.IsNullOrEmpty(AuthPassword) ? "(not set)" : new string('•', Math.Min(AuthPassword.Length, 8));
    
    /// <summary>
    /// Generate list of extension URIs (sip:1000@domain, sip:1001@domain, etc.)
    /// </summary>
    public List<string> GenerateExtensionURIs()
    {
        var uris = new List<string>();
        var baseNum = int.Parse(BaseExtension);
        
        for (int i = 0; i < ExtensionCount; i++)
        {
            var ext = (baseNum + i).ToString();
            uris.Add($"sip:{ext}@{Domain}");
        }
        
        return uris;
    }
    
    /// <summary>
    /// Get extension URI by index
    /// </summary>
    public string GetExtensionURI(int index)
    {
        if (index < 0 || index >= ExtensionCount)
            throw new ArgumentOutOfRangeException(nameof(index));
            
        var baseNum = int.Parse(BaseExtension);
        var ext = (baseNum + index).ToString();
        return $"sip:{ext}@{Domain}";
    }
    
    /// <summary>
    /// Get extension number by index
    /// </summary>
    public string GetExtensionNumber(int index)
    {
        if (index < 0 || index >= ExtensionCount)
            throw new ArgumentOutOfRangeException(nameof(index));
            
        var baseNum = int.Parse(BaseExtension);
        return (baseNum + index).ToString();
    }
    
    /// <summary>
    /// Get credentials for a specific extension by index
    /// </summary>
    public ExtensionCredentials GetExtensionCredentials(int index)
    {
        var extensionNumber = GetExtensionNumber(index);
        
        if (CredentialMode == "Individual" && ExtensionCredentials.TryGetValue(extensionNumber, out var creds))
        {
            return creds;
        }
        
        // Use pattern-based credentials
        var username = UsernamePattern.Replace("{extension}", extensionNumber)
                                      .Replace("{index}", index.ToString());
        
        var password = string.IsNullOrWhiteSpace(PasswordPattern) 
            ? string.Empty 
            : PasswordPattern.Replace("{extension}", extensionNumber)
                            .Replace("{index}", index.ToString());
        
        return new ExtensionCredentials
        {
            Username = username,
            Password = password
        };
    }
    
    /// <summary>
    /// Get credentials for a specific extension by extension number
    /// </summary>
    public ExtensionCredentials GetExtensionCredentials(string extensionNumber)
    {
        if (CredentialMode == "Individual" && ExtensionCredentials.TryGetValue(extensionNumber, out var creds))
        {
            return creds;
        }
        
        // Use pattern-based credentials
        var username = UsernamePattern.Replace("{extension}", extensionNumber);
        var password = string.IsNullOrWhiteSpace(PasswordPattern) 
            ? string.Empty 
            : PasswordPattern.Replace("{extension}", extensionNumber);
        
        return new ExtensionCredentials
        {
            Username = username,
            Password = password
        };
    }
}

/// <summary>
/// Credentials for a single SIP extension
/// </summary>
public class ExtensionCredentials
{
    public string Username { get; set; } = string.Empty;
    public string Password { get; set; } = string.Empty;
    
    /// <summary>
    /// Returns masked password for display purposes
    /// </summary>
    public string MaskedPassword => string.IsNullOrEmpty(Password) ? "(not set)" : new string('•', Math.Min(Password.Length, 8));
}

