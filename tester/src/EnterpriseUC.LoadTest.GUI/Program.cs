using Avalonia;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.ReactiveUI;
using System;
using System.Diagnostics;
using System.IO;

namespace EnterpriseUC.LoadTest.GUI;

class Program
{
    private static string GetLogDirectory()
    {
        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "SIPUrge",
            "Logs");
    }

    private static string GetLogFilePath()
    {
        var logDir = GetLogDirectory();
        var today = DateTime.Now.ToString("yyyy-MM-dd");
        return Path.Combine(logDir, $"error-{today}.log");
    }

    private static string LogFilePath => GetLogFilePath();

    private static void WriteToLog(string message)
    {
        try
        {
            var logFilePath = GetLogFilePath();
            var logDir = Path.GetDirectoryName(logFilePath);
            if (!string.IsNullOrEmpty(logDir) && !Directory.Exists(logDir))
            {
                Directory.CreateDirectory(logDir);
            }

            var timestamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff");
            File.AppendAllText(logFilePath, $"[{timestamp}] {message}\r\n");
        }
        catch
        {
            // If we can't write to log file, at least try console
            Console.Error.WriteLine(message);
        }
    }

    // Initialization code. Don't use any Avalonia, third-party APIs or any
    // SynchronizationContext-reliant code before AppMain is called: things aren't initialized
    // yet and stuff might break.
    [STAThread]
    public static void Main(string[] args)
    {
        WriteToLog("=== Application Starting ===");
        WriteToLog($"Log file location: {LogFilePath}");

        // Add global exception handlers
        AppDomain.CurrentDomain.UnhandledException += (sender, e) =>
        {
            var errorMsg = $"Unhandled exception: {e.ExceptionObject}";
            Debug.WriteLine(errorMsg);
            WriteToLog(errorMsg);
            
            if (e.ExceptionObject is Exception ex)
            {
                var details = $"Exception message: {ex.Message}\r\nStack trace: {ex.StackTrace}";
                Debug.WriteLine(details);
                WriteToLog(details);
                
                if (ex.InnerException != null)
                {
                    var inner = $"Inner exception: {ex.InnerException.Message}\r\nInner stack trace: {ex.InnerException.StackTrace}";
                    Debug.WriteLine(inner);
                    WriteToLog(inner);
                }
            }
        };

        try
        {
            BuildAvaloniaApp()
                .StartWithClassicDesktopLifetime(args);
        }
        catch (Exception ex)
        {
            var errorMsg = $"Fatal error starting application: {ex.Message}";
            var stackTrace = $"Stack trace: {ex.StackTrace}";
            
            Debug.WriteLine(errorMsg);
            Debug.WriteLine(stackTrace);
            WriteToLog(errorMsg);
            WriteToLog(stackTrace);
            
            if (ex.InnerException != null)
            {
                var inner = $"Inner exception: {ex.InnerException.Message}\r\nInner stack trace: {ex.InnerException.StackTrace}";
                Debug.WriteLine(inner);
                WriteToLog(inner);
            }
            
            // Write to console if available
            Console.Error.WriteLine($"Failed to start application: {ex.Message}");
            Console.Error.WriteLine($"Stack trace: {ex.StackTrace}");
            Console.Error.WriteLine($"\nError log saved to: {LogFilePath}");
            
            // Show error location
            Console.Error.WriteLine($"\nError log saved to: {LogFilePath}");
            Console.Error.WriteLine("Please check the log file for details.");
            
            Environment.Exit(1);
        }
    }

    // Avalonia configuration, don't remove; also used by visual designer.
    public static AppBuilder BuildAvaloniaApp()
        => AppBuilder.Configure<App>()
            .UsePlatformDetect()
            .WithInterFont()
            .LogToTrace()
            .UseReactiveUI();
}

