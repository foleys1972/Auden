using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;
using NAudio.Wave;

namespace EnterpriseUC.LoadTest.Engine.Services;

/// <summary>
/// Service for playing audio files (WAV, MP3, etc.) during private wire tests
/// </summary>
public class AudioPlaybackService : IDisposable
{
    private readonly ILogger<AudioPlaybackService> _logger;
    private WaveOutEvent? _waveOut;
    private AudioFileReader? _audioFile;
    private bool _disposed = false;
    
    public AudioPlaybackService(ILogger<AudioPlaybackService> logger)
    {
        _logger = logger;
    }
    
    /// <summary>
    /// Play an audio file for a specified duration
    /// </summary>
    /// <param name="audioFilePath">Path to the audio file (WAV, MP3, etc.)</param>
    /// <param name="duration">How long to play the audio. If null, plays entire file.</param>
    /// <param name="cancellationToken">Cancellation token</param>
    /// <returns>Task that completes when playback finishes or is cancelled</returns>
    public async Task PlayAudioAsync(string audioFilePath, TimeSpan? duration = null, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(audioFilePath))
        {
            _logger.LogWarning("Audio file path is empty, skipping playback");
            return;
        }
        
        if (!File.Exists(audioFilePath))
        {
            _logger.LogError("Audio file not found: {AudioFilePath}", audioFilePath);
            throw new FileNotFoundException($"Audio file not found: {audioFilePath}");
        }
        
        try
        {
            _logger.LogInformation("Starting audio playback: {AudioFilePath} (Duration: {Duration})", 
                audioFilePath, duration?.ToString() ?? "Full file");
            
            // Stop any existing playback
            Stop();
            
            // Create audio file reader
            _audioFile = new AudioFileReader(audioFilePath);
            
            // Create wave out device
            _waveOut = new WaveOutEvent();
            _waveOut.Init(_audioFile);
            
            // Start playback
            _waveOut.Play();
            
            // Wait for specified duration or until file ends
            if (duration.HasValue)
            {
                await Task.Delay(duration.Value, cancellationToken);
            }
            else
            {
                // Wait until playback completes
                while (_waveOut.PlaybackState == PlaybackState.Playing && !cancellationToken.IsCancellationRequested)
                {
                    await Task.Delay(100, cancellationToken);
                }
            }
            
            // Stop playback
            Stop();
            
            _logger.LogInformation("Audio playback completed: {AudioFilePath}", audioFilePath);
        }
        catch (OperationCanceledException)
        {
            _logger.LogInformation("Audio playback cancelled: {AudioFilePath}", audioFilePath);
            Stop();
            throw;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error during audio playback: {AudioFilePath}", audioFilePath);
            Stop();
            throw;
        }
    }
    
    /// <summary>
    /// Stop current audio playback
    /// </summary>
    public void Stop()
    {
        try
        {
            _waveOut?.Stop();
            _waveOut?.Dispose();
            _waveOut = null;
            
            _audioFile?.Dispose();
            _audioFile = null;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Error stopping audio playback");
        }
    }
    
    /// <summary>
    /// Check if audio is currently playing
    /// </summary>
    public bool IsPlaying => _waveOut?.PlaybackState == PlaybackState.Playing;
    
    public void Dispose()
    {
        if (_disposed) return;
        
        Stop();
        
        _disposed = true;
    }
}

