using System;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Service for playing comfort tones (ringing, busy, etc.)
/// </summary>
public class ComfortToneService : IDisposable
{
    private readonly ILogger<ComfortToneService>? _logger;
    private bool _disposed = false;
    
    /// <summary>Console.Beep sounds on the PC itself, so tones are off unless the SIPSURGE_TONES=1 environment variable is set.</summary>
    public static bool Enabled { get; set; } = Environment.GetEnvironmentVariable("SIPSURGE_TONES") == "1";

    public ComfortToneService(ILogger<ComfortToneService>? logger = null)
    {
        _logger = logger;
    }
    
    /// <summary>
    /// Play ringing comfort tone
    /// </summary>
    public void PlayRingingTone(int durationMs = 2000)
    {
        if (!Enabled) return;
        try
        {
            var remaining = Math.Max(100, durationMs);
            while (remaining > 0)
            {
                var on1 = Math.Min(400, remaining);
                Console.Beep(400, on1);
                remaining -= on1;
                if (remaining <= 0) break;

                var off1 = Math.Min(200, remaining);
                Thread.Sleep(off1);
                remaining -= off1;
                if (remaining <= 0) break;

                var on2 = Math.Min(400, remaining);
                Console.Beep(400, on2);
                remaining -= on2;
                if (remaining <= 0) break;

                var off2 = Math.Min(2000, remaining);
                Thread.Sleep(off2);
                remaining -= off2;
            }
            _logger?.LogDebug("Playing ringing comfort tone");
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error playing ringing tone");
        }
    }
    
    /// <summary>
    /// Play busy tone
    /// </summary>
    public void PlayBusyTone(int durationMs = 1000)
    {
        if (!Enabled) return;
        try
        {
            var remaining = Math.Max(100, durationMs);
            while (remaining > 0)
            {
                var on = Math.Min(375, remaining);
                Console.Beep(400, on);
                remaining -= on;
                if (remaining <= 0) break;

                var off = Math.Min(375, remaining);
                Thread.Sleep(off);
                remaining -= off;
            }
            _logger?.LogDebug("Playing busy tone");
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error playing busy tone");
        }
    }

    public void PlayDialTone(int durationMs = 1500)
    {
        if (!Enabled) return;
        try
        {
            var remaining = Math.Max(100, durationMs);
            while (remaining > 0)
            {
                var slice = Math.Min(20, remaining);
                Console.Beep(350, slice);
                Console.Beep(450, slice);
                remaining -= slice * 2;
            }
            _logger?.LogDebug("Playing dial tone");
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error playing dial tone");
        }
    }
    
    public void Dispose()
    {
        if (_disposed)
            return;
        
        _disposed = true;
    }
}

