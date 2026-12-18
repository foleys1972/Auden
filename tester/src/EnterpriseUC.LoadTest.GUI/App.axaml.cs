using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Layout;
using Avalonia.Markup.Xaml;
using Avalonia.Media;
using System;
using System.Diagnostics;
using System.IO;

namespace EnterpriseUC.LoadTest.GUI;

public partial class App : Application
{
    private static string LogFilePath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "SIPUrge",
        "error.log");

    private static void WriteToLog(string message)
    {
        try
        {
            var logDir = Path.GetDirectoryName(LogFilePath);
            if (!string.IsNullOrEmpty(logDir) && !Directory.Exists(logDir))
            {
                Directory.CreateDirectory(logDir);
            }

            var timestamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
            File.AppendAllText(LogFilePath, $"[{timestamp}] {message}\r\n");
        }
        catch
        {
            // If we can't write to log file, at least try debug
            Debug.WriteLine(message);
        }
    }

    public override void Initialize()
    {
        try
        {
            WriteToLog("Loading XAML...");
            AvaloniaXamlLoader.Load(this);
            WriteToLog("XAML loaded successfully");
        }
        catch (Exception ex)
        {
            var errorMsg = $"Error loading XAML: {ex.Message}";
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
            
            throw;
        }
    }

    public override void OnFrameworkInitializationCompleted()
    {
        try
        {
            if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime desktop)
            {
                desktop.MainWindow = new MainWindow();
            }

            base.OnFrameworkInitializationCompleted();
        }
        catch (Exception ex)
        {
            var errorMsg = $"Error during framework initialization: {ex.Message}";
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
            
            // Try to show error message
            try
            {
                if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime desktop)
                {
                    var errorWindow = new Window
                    {
                        Title = "Application Error",
                        Width = 700,
                        Height = 500,
                        WindowStartupLocation = WindowStartupLocation.CenterScreen
                    };
                    var stackPanel = new StackPanel { Margin = new Thickness(20), Spacing = 15 };
                    stackPanel.Children.Add(new TextBlock 
                    { 
                        Text = "Failed to start application", 
                        FontSize = 18, 
                        FontWeight = FontWeight.Bold 
                    });
                    stackPanel.Children.Add(new TextBlock 
                    { 
                        Text = ex.Message, 
                        TextWrapping = TextWrapping.Wrap,
                        Margin = new Thickness(0, 10, 0, 0)
                    });
                    stackPanel.Children.Add(new TextBlock 
                    { 
                        Text = $"Error log saved to:\n{LogFilePath}", 
                        FontSize = 11,
                        TextWrapping = TextWrapping.Wrap,
                        Margin = new Thickness(0, 10, 0, 0),
                        Foreground = Brushes.Gray
                    });
                    if (!string.IsNullOrEmpty(ex.StackTrace))
                    {
                        var scrollViewer = new ScrollViewer
                        {
                            MaxHeight = 200,
                            Margin = new Thickness(0, 10, 0, 0)
                        };
                        var stackTraceBlock = new TextBlock 
                        { 
                            Text = ex.StackTrace, 
                            FontSize = 9,
                            TextWrapping = TextWrapping.Wrap,
                            Foreground = Brushes.Gray
                        };
                        scrollViewer.Content = stackTraceBlock;
                        stackPanel.Children.Add(scrollViewer);
                    }
                    var okButton = new Button { Content = "OK", Width = 100, HorizontalAlignment = HorizontalAlignment.Center };
                    okButton.Click += (s, e) => errorWindow.Close();
                    stackPanel.Children.Add(okButton);
                    errorWindow.Content = stackPanel;
                    errorWindow.Show();
                }
            }
            catch
            {
                // If we can't show error window, at least log it
                Debug.WriteLine($"Critical error: {ex}");
                WriteToLog($"Critical error: {ex}");
            }
            throw;
        }
    }
}

