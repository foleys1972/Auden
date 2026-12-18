using System;
using System.IO;
using System.Text;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.GUI.Logging;

/// <summary>
/// File logger provider that writes log messages to a file
/// </summary>
public class FileLoggerProvider : ILoggerProvider
{
    private readonly string _logFilePath;
    private readonly LogLevel _minimumLevel;
    private readonly object _lock = new object();

    public FileLoggerProvider(string logFilePath, LogLevel minimumLevel = LogLevel.Information)
    {
        _logFilePath = logFilePath;
        _minimumLevel = minimumLevel;
        
        // Ensure log directory exists
        var logDir = Path.GetDirectoryName(logFilePath);
        if (!string.IsNullOrEmpty(logDir) && !Directory.Exists(logDir))
        {
            Directory.CreateDirectory(logDir);
        }
    }

    public ILogger CreateLogger(string categoryName)
    {
        return new FileLogger(categoryName, _logFilePath, _minimumLevel);
    }

    public void Dispose()
    {
        // Nothing to dispose
    }

    private class FileLogger : ILogger
    {
        private readonly string _categoryName;
        private readonly string _logFilePath;
        private readonly LogLevel _minimumLevel;
        private readonly object _lock = new object();

        public FileLogger(string categoryName, string logFilePath, LogLevel minimumLevel)
        {
            _categoryName = categoryName;
            _logFilePath = logFilePath;
            _minimumLevel = minimumLevel;
        }

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel)
        {
            // Always enable all log levels if minimum is Debug or lower
            if (_minimumLevel <= LogLevel.Debug)
                return true;
            return logLevel >= _minimumLevel;
        }

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel))
                return;

            try
            {
                lock (_lock)
                {
                    var timestamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff");
                    var level = logLevel.ToString().ToUpper().PadRight(5);
                    var message = formatter(state, exception);
                    var category = string.IsNullOrEmpty(_categoryName) ? "" : $"[{_categoryName}] ";
                    
                    var logEntry = $"[{timestamp}] {level} {category}{message}";
                    
                    if (exception != null)
                    {
                        logEntry += $"\r\nException: {exception.Message}\r\nStack Trace: {exception.StackTrace}";
                        if (exception.InnerException != null)
                        {
                            logEntry += $"\r\nInner Exception: {exception.InnerException.Message}\r\nInner Stack Trace: {exception.InnerException.StackTrace}";
                        }
                    }
                    
                    // Use FileStream with FileShare.ReadWrite to allow concurrent access
                    using (var fileStream = new FileStream(_logFilePath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
                    using (var writer = new StreamWriter(fileStream, Encoding.UTF8))
                    {
                        writer.WriteLine(logEntry);
                        writer.Flush(); // Ensure immediate write
                    }
                }
            }
            catch (Exception ex)
            {
                // Log to debug output if file logging fails
                System.Diagnostics.Debug.WriteLine($"FileLogger error: {ex.Message}");
                System.Diagnostics.Debug.WriteLine($"Failed to write to: {_logFilePath}");
                // Don't crash the app, but at least log to debug
            }
        }
    }
}

