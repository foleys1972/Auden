using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;
using NAudio.Wave;

namespace EnterpriseUC.LoadTest.Engine.Services;

/// <summary>
/// Service for capturing audio from the call/line during private wire tests
/// </summary>
public class AudioCaptureService : IDisposable
{
    private readonly ILogger<AudioCaptureService> _logger;
    private WaveFileWriter? _waveWriter;
    private WaveInEvent? _waveIn;
    private bool _disposed = false;
    private bool _isCapturing = false;
    
    public AudioCaptureService(ILogger<AudioCaptureService> logger)
    {
        _logger = logger;
    }
    
    /// <summary>
    /// Start capturing audio to a WAV file
    /// </summary>
    /// <param name="outputFilePath">Path where the captured audio will be saved</param>
    /// <param name="cancellationToken">Cancellation token</param>
    /// <returns>Task that completes when capture starts</returns>
    public async Task StartCaptureAsync(string outputFilePath, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(outputFilePath))
        {
            _logger.LogWarning("Output file path is empty, cannot start capture");
            return;
        }
        
        if (_isCapturing)
        {
            _logger.LogWarning("Audio capture already in progress");
            return;
        }
        
        try
        {
            _logger.LogInformation("Starting audio capture to: {OutputFilePath}", outputFilePath);
            
            // Ensure output directory exists
            var outputDir = Path.GetDirectoryName(outputFilePath);
            if (!string.IsNullOrEmpty(outputDir) && !Directory.Exists(outputDir))
            {
                Directory.CreateDirectory(outputDir);
            }
            
            // Create wave file writer
            _waveWriter = new WaveFileWriter(outputFilePath, new WaveFormat(8000, 16, 1)); // 8kHz, 16-bit, mono
            
            // Create wave in device (capture from default recording device)
            _waveIn = new WaveInEvent();
            _waveIn.WaveFormat = new WaveFormat(8000, 16, 1); // 8kHz, 16-bit, mono
            _waveIn.DataAvailable += (sender, e) =>
            {
                if (_waveWriter != null && e.BytesRecorded > 0)
                {
                    _waveWriter.Write(e.Buffer, 0, e.BytesRecorded);
                }
            };
            
            _waveIn.RecordingStopped += (sender, e) =>
            {
                _logger.LogInformation("Audio capture stopped");
                StopCapture();
            };
            
            // Start recording
            _waveIn.StartRecording();
            _isCapturing = true;
            
            _logger.LogInformation("Audio capture started: {OutputFilePath}", outputFilePath);
            
            await Task.CompletedTask;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error starting audio capture: {OutputFilePath}", outputFilePath);
            StopCapture();
            throw;
        }
    }
    
    /// <summary>
    /// Stop capturing audio
    /// </summary>
    public void StopCapture()
    {
        if (!_isCapturing)
        {
            return;
        }
        
        try
        {
            _logger.LogInformation("Stopping audio capture");
            
            _waveIn?.StopRecording();
            _waveIn?.Dispose();
            _waveIn = null;
            
            _waveWriter?.Flush();
            _waveWriter?.Dispose();
            _waveWriter = null;
            
            _isCapturing = false;
            
            _logger.LogInformation("Audio capture stopped");
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Error stopping audio capture");
        }
    }
    
    /// <summary>
    /// Check if audio is currently being captured
    /// </summary>
    public bool IsCapturing => _isCapturing;
    
    public void Dispose()
    {
        if (_disposed) return;
        
        StopCapture();
        
        _disposed = true;
    }
}

