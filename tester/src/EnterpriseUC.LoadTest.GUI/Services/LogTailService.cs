using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Service for tailing log files with real-time updates
/// </summary>
public class LogTailService : IDisposable
{
    private readonly string _logFilePath;
    private readonly ILogger<LogTailService>? _logger;
    private FileSystemWatcher? _fileWatcher;
    private long _lastPosition = 0;
    private bool _disposed = false;
    private readonly object _lockObject = new object();

    public event EventHandler<string>? LogLineAdded;
    public event EventHandler<List<string>>? LogLinesAdded;

    public LogTailService(string logFilePath, ILogger<LogTailService>? logger = null)
    {
        _logFilePath = logFilePath;
        _logger = logger;
        
        // Ensure log directory exists
        var logDir = Path.GetDirectoryName(logFilePath);
        if (!string.IsNullOrEmpty(logDir) && !Directory.Exists(logDir))
        {
            Directory.CreateDirectory(logDir);
        }
    }

    /// <summary>
    /// Start tailing the log file
    /// </summary>
    public void StartTailing()
    {
        if (_disposed)
            return;

        try
        {
            // Read existing content
            if (File.Exists(_logFilePath))
            {
                _lastPosition = new FileInfo(_logFilePath).Length;
                var existingLines = ReadNewLines();
                if (existingLines.Any())
                {
                    LogLinesAdded?.Invoke(this, existingLines);
                }
            }

            // Set up file watcher
            var logDir = Path.GetDirectoryName(_logFilePath);
            var logFileName = Path.GetFileName(_logFilePath);

            if (!string.IsNullOrEmpty(logDir) && !string.IsNullOrEmpty(logFileName))
            {
                _fileWatcher = new FileSystemWatcher(logDir, logFileName)
                {
                    NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size,
                    EnableRaisingEvents = true
                };

                _fileWatcher.Changed += OnFileChanged;
            }

            _logger?.LogInformation("Started tailing log file: {LogFile}", _logFilePath);
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Failed to start tailing log file: {LogFile}", _logFilePath);
        }
    }

    /// <summary>
    /// Stop tailing the log file
    /// </summary>
    public void StopTailing()
    {
        _fileWatcher?.Dispose();
        _fileWatcher = null;
        _logger?.LogInformation("Stopped tailing log file: {LogFile}", _logFilePath);
    }

    /// <summary>
    /// Get today's log file path
    /// </summary>
    public static string GetTodayLogFilePath()
    {
        var logDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "SIPUrge",
            "Logs");
        var today = DateTime.Now.ToString("yyyy-MM-dd");
        return Path.Combine(logDir, $"error-{today}.log");
    }

    /// <summary>
    /// Read all lines from the log file
    /// </summary>
    public List<string> ReadAllLines()
    {
        lock (_lockObject)
        {
            if (!File.Exists(_logFilePath))
                return new List<string>();

            try
            {
                return File.ReadAllLines(_logFilePath).ToList();
            }
            catch (Exception ex)
            {
                _logger?.LogError(ex, "Failed to read log file: {LogFile}", _logFilePath);
                return new List<string>();
            }
        }
    }

    /// <summary>
    /// Read new lines since last read
    /// </summary>
    private List<string> ReadNewLines()
    {
        lock (_lockObject)
        {
            if (!File.Exists(_logFilePath))
                return new List<string>();

            try
            {
                using var fileStream = new FileStream(_logFilePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var reader = new StreamReader(fileStream);

                // Seek to last position
                if (_lastPosition > 0 && _lastPosition < fileStream.Length)
                {
                    fileStream.Seek(_lastPosition, SeekOrigin.Begin);
                }

                var newLines = new List<string>();
                string? line;
                while ((line = reader.ReadLine()) != null)
                {
                    newLines.Add(line);
                }

                _lastPosition = fileStream.Position;
                return newLines;
            }
            catch (Exception ex)
            {
                _logger?.LogError(ex, "Failed to read new lines from log file: {LogFile}", _logFilePath);
                return new List<string>();
            }
        }
    }

    private void OnFileChanged(object sender, FileSystemEventArgs e)
    {
        try
        {
            // Small delay to ensure file write is complete
            Task.Delay(100).ContinueWith(_ =>
            {
                var newLines = ReadNewLines();
                if (newLines.Any())
                {
                    foreach (var line in newLines)
                    {
                        LogLineAdded?.Invoke(this, line);
                    }
                    LogLinesAdded?.Invoke(this, newLines);
                }
            });
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error handling file change event: {Error}", ex.Message);
        }
    }

    public void Dispose()
    {
        if (_disposed)
            return;

        StopTailing();
        _disposed = true;
    }
}

