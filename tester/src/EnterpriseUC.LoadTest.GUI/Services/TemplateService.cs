using System;
using System.Text.Json;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Services;

public class TemplateService
{
    /// <summary>
    /// Export current configuration to JSON template
    /// </summary>
    public string ExportConfiguration(LoadTestConfiguration config)
    {
        var options = new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase
        };
        
        return JsonSerializer.Serialize(config, options);
    }

    /// <summary>
    /// Import configuration from JSON template
    /// </summary>
    public LoadTestConfiguration? ImportConfiguration(string jsonContent)
    {
        try
        {
            var options = new JsonSerializerOptions
            {
                PropertyNameCaseInsensitive = true,
                PropertyNamingPolicy = JsonNamingPolicy.CamelCase
            };
            
            return JsonSerializer.Deserialize<LoadTestConfiguration>(jsonContent, options);
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Create a template configuration with default values
    /// </summary>
    public LoadTestConfiguration CreateTemplate()
    {
        return new LoadTestConfiguration
        {
            TestName = "Template Test Configuration",
            Description = "Template configuration - modify as needed",
            SipProxyHost = "cucm.example.com",
            SipProxyPort = 5060,
            SipTransport = "UDP",
            UseSrtp = true,
            ConcurrentCalls = 100,
            CallsPerSecond = 10,
            TestDuration = TimeSpan.FromMinutes(5),
            CallDuration = TimeSpan.FromMinutes(2),
            Platform = PlatformType.CiscoCUCM,
            EnableRecording = false,
            RecordingProvider = RecordingProvider.None,
            EnableAudio = true,
            GenerateTone = false,
            ToneFrequency = 1000
        };
    }
}

