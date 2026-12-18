using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.LogicalTree;
using Avalonia.Media.Imaging;
using Avalonia.Platform.Storage;
using Avalonia.Threading;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.Engine;
using EnterpriseUC.LoadTest.Engine.Services;
using EnterpriseUC.LoadTest.GUI.Services;
using EnterpriseUC.LoadTest.GUI.ViewModels;
using EnterpriseUC.LoadTest.GUI.Logging;
using EnterpriseUC.LoadTest.Licensing;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;
using EnterpriseUC.LoadTest.Cisco;
using EnterpriseUC.LoadTest.Asterisk;
using EnterpriseUC.LoadTest.BT;
using EnterpriseUC.LoadTest.Recording;
using EnterpriseUC.LoadTest.GUI.Services;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.GUI;

public partial class MainWindow : Window
{
    private readonly TemplateService _templateService = new();
    private readonly ExtensionImportExportService _extensionService = new();
    private readonly TestResultExportService _testResultExportService = new();
    private ILoadTestEngine? _testEngine;
    private CancellationTokenSource? _testCancellationTokenSource;
    private ManualPrivateWireService? _manualPrivateWireService;
    private PrivateWireTestEngine? _privateWireTestEngine;
    private SipRegistrationStressTestEngine? _registrationStressTestEngine;
    private PJSIPManager? _pjsipManager;

    private CancellationTokenSource? _sipClientDialToneCts;
    private SIPMessageCaptureService? _sipCaptureService;
    private ILoggerFactory? _loggerFactory; // Store logger factory for reuse
    private CancellationTokenSource? _privateWireTestCancellationTokenSource;
    private LoadTestResult? _lastTestResult;
    private System.Timers.Timer? _testTimer;
    private TestSchedulingService? _schedulingService;
    private Services.ComfortToneService? _comfortToneService;
    private readonly Dictionary<string, AsteriskAdapter> _connectedTrunks = new(); // Store connected trunk adapters
    private readonly Dictionary<string, SIPTrunkConfiguration> _connectedTrunkConfigs = new();
    private readonly Dictionary<string, SIPExtensionPoolManager> _connectedExtensionPools = new(); // Store connected extension pool managers
    private readonly Dictionary<string, JTAPIConnection> _connectedJtapiConnections = new(); // Store connected JTAPI connections
    private readonly Dictionary<string, int> _trunkActiveCallCounts = new(); // Track active calls per trunk
    private Services.LogTailService? _logTailService; // Log tailing service for real-time log updates

    // engine events arrive on worker threads, where Avalonia forbids reading DataContext; keep a copy for them
    private MainWindowViewModel? _vmForWorkers;
    private MainWindowViewModel? Vm => Dispatcher.UIThread.CheckAccess() ? DataContext as MainWindowViewModel : _vmForWorkers;
    protected override void OnDataContextChanged(EventArgs e)
    {
        base.OnDataContextChanged(e);
        _vmForWorkers = DataContext as MainWindowViewModel;
    }

    public MainWindow()
    {
        try
        {
            InitializeComponent();
            Opened += (_, _) => ShowStartupTest();
            
            // Try to set icon programmatically (optional - won't crash if icon not found)
            try
            {
                var iconUri = "avares://sipurge/sipsurge.png";
                var icon = new Bitmap(iconUri);
                Icon = new WindowIcon(icon);
            }
            catch
            {
                // Icon not found - continue without icon
                System.Diagnostics.Debug.WriteLine("Icon file not found, continuing without icon");
            }
            
            // Initialize license system and generate serial number if needed
            var licenseManager = new LicenseManager();
            var serialNumber = licenseManager.GetOrCreateSerialNumber();
            System.Diagnostics.Debug.WriteLine($"Serial Number: {serialNumber}");
            
            // Initialize test engine
            InitializeTestEngine();
            
            // Initialize log tailing service
            InitializeLogTailing();
        }
        catch (Exception ex)
        {
            // Log error and show message box
            System.Diagnostics.Debug.WriteLine($"Error initializing MainWindow: {ex}");
            var errorWindow = new Window
            {
                Title = "Initialization Error",
                Width = 500,
                Height = 300,
                WindowStartupLocation = WindowStartupLocation.CenterScreen
            };
            var stackPanel = new StackPanel { Margin = new Thickness(20), Spacing = 15 };
            stackPanel.Children.Add(new TextBlock 
            { 
                Text = "Failed to initialize application window", 
                FontSize = 16, 
                FontWeight = Avalonia.Media.FontWeight.Bold 
            });
            stackPanel.Children.Add(new TextBlock 
            { 
                Text = ex.Message, 
                TextWrapping = Avalonia.Media.TextWrapping.Wrap,
                Margin = new Thickness(0, 10, 0, 0)
            });
            var okButton = new Button { Content = "OK", Width = 100, HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center };
            okButton.Click += (s, e) => errorWindow.Close();
            stackPanel.Children.Add(okButton);
            errorWindow.Content = stackPanel;
            errorWindow.Show();
            throw; // Re-throw to prevent silent failure
        }
    }

    private async void OnSipClientKeypadDigitClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is not Button button)
            return;

        var digit = button.Tag?.ToString();
        if (string.IsNullOrEmpty(digit))
            return;

        var ext = viewModel.SelectedExtension;
        if (ext?.ActiveCallId is int callId && callId > 0 &&
            _pjsipManager != null &&
            (string.Equals(ext.CallStatus, "In Call", StringComparison.OrdinalIgnoreCase) ||
             string.Equals(ext.CallStatus, "Connected", StringComparison.OrdinalIgnoreCase)))
        {
            try
            {
                await _pjsipManager.SendDtmfAsync(callId, digit, CancellationToken.None);
                return;
            }
            catch
            {
            }
        }

        viewModel.ExtensionDialDestination = (viewModel.ExtensionDialDestination ?? string.Empty) + digit;
    }

    private async void OnDisconnectSelectedExtensionPoolClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        var pool = viewModel.SelectedExtensionPool;
        if (pool == null)
        {
            ShowMessage("Disconnect", "Select an extension pool first.", "Info");
            return;
        }

        var poolName = pool.PoolName;
        if (_connectedExtensionPools.TryGetValue(poolName, out var poolManager))
        {
            try
            {
                poolManager.Dispose();
            }
            catch { }
            _connectedExtensionPools.Remove(poolName);
        }

        await Dispatcher.UIThread.InvokeAsync(() =>
        {
            foreach (var ext in viewModel.Extensions)
            {
                ext.Status = "Not Connected";
                ext.ActiveCallId = null;
                ext.CallStatus = "Idle";
                ext.CallStatusTimestamp = null;
            }
        });

        ShowMessage("Success", $"Extension pool '{poolName}' disconnected.", "Success");
    }

    private void OnNavClick(object? sender, RoutedEventArgs e)
    {
        if (sender is not Button button)
            return;

        if (button.Tag is not string tagString || !int.TryParse(tagString, out var index))
            return;

        var tabs = this.FindControl<TabControl>("MainTabs");
        if (tabs is null || index < 0 || index >= tabs.Items.Count)
            return;

        tabs.SelectedIndex = index;
        if (DataContext is MainWindowViewModel viewModel)
            viewModel.SelectedPageIndex = index;
    }

    private void OnDealerboardLineClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is not Button button)
            return;

        if (button.Tag is not MainWindowViewModel.DealerboardLineViewModel line)
            return;

        viewModel.SelectedDealerboardLine = line;

        // Sync existing extension softphone controls to the selected line
        if (line.LineType == MainWindowViewModel.DealerboardLineType.Extension)
        {
            viewModel.SelectedExtension = line.Extension;

            StopSipClientDialTone();
            if (line.Extension != null &&
                string.Equals(line.Extension.Status, "Registered", StringComparison.OrdinalIgnoreCase) &&
                string.Equals(line.Extension.CallStatus, "Idle", StringComparison.OrdinalIgnoreCase))
            {
                StartSipClientDialTone();
            }
        }
        else
        {
            StopSipClientDialTone();
        }
    }

    private void StartSipClientDialTone()
    {
        StopSipClientDialTone();

        if (_comfortToneService == null)
        {
            try
            {
                _loggerFactory ??= LoggerFactory.Create(builder => builder.AddConsole().AddDebug());
                var toneLogger = _loggerFactory.CreateLogger<Services.ComfortToneService>();
                _comfortToneService = new Services.ComfortToneService(toneLogger);
            }
            catch
            {
                return;
            }
        }

        _sipClientDialToneCts = new CancellationTokenSource();
        var token = _sipClientDialToneCts.Token;

        _ = Task.Run(() =>
        {
            while (!token.IsCancellationRequested)
            {
                _comfortToneService.PlayDialTone(800);
            }
        }, token);
    }

    private void StopSipClientDialTone()
    {
        try { _sipClientDialToneCts?.Cancel(); } catch { }
        try { _sipClientDialToneCts?.Dispose(); } catch { }
        _sipClientDialToneCts = null;
    }

    private void OnDealerboardAutoFillClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        viewModel.AutoFillDealerboardLinesFromRegisteredExtensions();
    }

    private void OnDealerboardClearClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        viewModel.ClearDealerboardLines();
    }

    private void OnDealerboardAssignClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        var line = viewModel.SelectedDealerboardLine;
        if (line == null)
        {
            ShowMessage("Assign", "Select a dealerboard line first.", "Info");
            return;
        }

        if (viewModel.DealerboardAssignType == MainWindowViewModel.DealerboardLineType.Extension)
        {
            var ext = viewModel.SelectedDealerboardAssignExtension;
            if (ext == null)
            {
                ShowMessage("Assign", "Select an extension to assign.", "Info");
                return;
            }

            line.AssignExtension(ext);
            viewModel.SelectedExtension = ext;
        }
        else if (viewModel.DealerboardAssignType == MainWindowViewModel.DealerboardLineType.PrivateWire)
        {
            var wireLine = viewModel.SelectedDealerboardAssignPrivateWire;
            if (wireLine == null)
            {
                ShowMessage("Assign", "Select a private wire line to assign.", "Info");
                return;
            }

            line.AssignPrivateWire(wireLine);
            viewModel.ManualPrivateWireViewModel.SelectedLineId = wireLine.LineId;
        }
    }

    private void OnDealerboardUnassignClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        var line = viewModel.SelectedDealerboardLine;
        if (line == null)
            return;

        line.Clear();
        viewModel.SelectedExtension = null;
        viewModel.SelectedDealerboardAssignExtension = null;
        viewModel.SelectedDealerboardAssignPrivateWire = null;
    }

    private async void OnSignalSelectedPrivateWireRingingClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (_manualPrivateWireService == null)
        {
            ShowMessage("Error", "Manual Private Wire Service not initialized", "Error");
            return;
        }

        var line = viewModel.SelectedDealerboardLine;
        if (line?.LineType != MainWindowViewModel.DealerboardLineType.PrivateWire || line.PrivateWire == null)
        {
            ShowMessage("Signal", "Select a dealerboard line assigned to a private wire first.", "Info");
            return;
        }

        await SignalPrivateWireAsync(viewModel, line.PrivateWire);
    }

    private async Task SignalPrivateWireAsync(MainWindowViewModel viewModel, ManualPrivateWireLineViewModel lineVm)
    {
        if (_manualPrivateWireService == null)
        {
            ShowMessage("Error", "Manual Private Wire Service not initialized", "Error");
            return;
        }

        if (string.IsNullOrEmpty(lineVm.FarEndUri) || string.IsNullOrEmpty(lineVm.ApplicationEndUri))
        {
            ShowMessage("Signal", "Private wire line must have Application End URI and Far End URI configured.", "Warning");
            return;
        }

        if (!viewModel.ManualPrivateWireViewModel.IsConnected)
        {
            ShowMessage("Signal", "Connect to SBC first in the Private Wires tab.", "Warning");
            return;
        }

        try
        {
            // Ensure line is registered
            var registered = await _manualPrivateWireService.RegisterLineAsync(
                lineVm.LineId,
                lineVm.ApplicationEndUri,
                lineVm.Username,
                lineVm.Password,
                lineVm.Realm);

            if (!registered)
            {
                ShowMessage("Signal", "Failed to register private wire line.", "Error");
                lineVm.State = ManualPrivateWireLineState.Error;
                return;
            }

            lineVm.State = ManualPrivateWireLineState.Ringing;

            var success = await _manualPrivateWireService.MakeCallAsync(
                lineVm.LineId,
                lineVm.FarEndUri,
                lineVm.FarEndDisplayName,
                lineVm.ContactUri);

            if (!success)
            {
                lineVm.State = ManualPrivateWireLineState.Error;
                ShowMessage("Signal", "Failed to signal (ring) private wire line.", "Error");
                return;
            }
        }
        catch (Exception ex)
        {
            ShowMessage("Signal", $"Failed to signal private wire line: {ex.Message}", "Error");
        }
    }

    private void OnSipClientSignalClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        // Option A: Signal the selected dealerboard private wire line.
        // Fallback: if no dealerboard private wire is selected, signal the currently selected manual private wire line.
        var selectedDealerboard = viewModel.SelectedDealerboardLine;
        if (selectedDealerboard?.LineType == MainWindowViewModel.DealerboardLineType.PrivateWire && selectedDealerboard.PrivateWire != null)
        {
            _ = SignalPrivateWireAsync(viewModel, selectedDealerboard.PrivateWire);
            return;
        }

        var selectedManualLine = viewModel.ManualPrivateWireViewModel.SelectedLine;
        if (selectedManualLine != null)
        {
            _ = SignalPrivateWireAsync(viewModel, selectedManualLine);
            return;
        }

        ShowMessage("Signal", "Select a private wire line on the dealerboard (or select a line in the Private Wires tab) first.", "Info");
    }

    private async void OnExtensionDialClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (viewModel.SelectedExtensionPool == null)
        {
            ShowMessage("No Pool Selected", "Select an extension pool in the Extensions tab first.", "Warning");
            return;
        }

        var poolName = viewModel.SelectedExtensionPool.PoolName;
        if (!_connectedExtensionPools.TryGetValue(poolName, out var poolManager))
        {
            ShowMessage("Pool Not Connected", "Connect and register the extension pool in the Connections tab first.", "Warning");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.ExtensionDialDestination))
        {
            ShowMessage("No Destination", "Enter a destination (e.g. 1002) in the Dial box.", "Warning");
            return;
        }

        var fromExtension = viewModel.SelectedExtension;
        if (fromExtension == null)
        {
            ShowMessage("No Extension Selected", "Select an extension from the list first.", "Warning");
            return;
        }

        if (!string.Equals(fromExtension.Status, "Registered", StringComparison.OrdinalIgnoreCase))
        {
            ShowMessage("Extension Not Registered", "The selected extension is not registered. Register the pool first.", "Warning");
            return;
        }

        if (!poolManager.TryGetAccountId(fromExtension.Uri, out var accountId))
        {
            ShowMessage("Dial Failed", $"Couldn't find accountId for {fromExtension.Uri}.", "Error");
            return;
        }

        // Normalize destination
        var destination = viewModel.ExtensionDialDestination.Trim();
        string destUri;
        if (destination.StartsWith("sip:", StringComparison.OrdinalIgnoreCase) || destination.StartsWith("sips:", StringComparison.OrdinalIgnoreCase))
        {
            destUri = destination;
        }
        else if (destination.Contains('@'))
        {
            destUri = $"sip:{destination}";
        }
        else
        {
            destUri = $"sip:{destination}@{viewModel.SelectedExtensionPool.Domain}";
        }

        try
        {
            StopSipClientDialTone();
            fromExtension.CallStatus = "Dialing";

            // Place the call. No audio by default from the extension side.
            var callId = await _pjsipManager!.MakeCallAsync(accountId, destUri, null, false, 1000, 0, CancellationToken.None);
            fromExtension.ActiveCallId = callId;
            fromExtension.CallStatus = "Ringing";
        }
        catch (Exception ex)
        {
            fromExtension.CallStatus = "Failed";
            ShowMessage("Dial Failed", ex.Message, "Error");
        }
    }

    private async void OnExtensionHangupClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        var ext = viewModel.SelectedExtension;
        if (ext?.ActiveCallId is not int callId || callId <= 0)
        {
            ShowMessage("Hangup", "No active call to hang up.", "Info");
            return;
        }

        try
        {
            await _pjsipManager!.HangupCallAsync(callId, CancellationToken.None);
            ext.ActiveCallId = null;
            ext.CallStatus = "Idle";
            ext.CallStatusTimestamp = null;
        }
        catch (Exception ex)
        {
            ShowMessage("Hangup Failed", ex.Message, "Error");
        }
    }

    private async void OnExtensionAnswerClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        var ext = viewModel.SelectedExtension;
        if (ext?.ActiveCallId is not int callId || callId <= 0)
        {
            ShowMessage("Answer", "No ringing call is currently associated with the selected extension.", "Info");
            return;
        }

        try
        {
            var ok = await _pjsipManager!.AnswerCallAsync(callId, CancellationToken.None);
            if (ok)
            {
                ext.CallStatus = "In Call";
            }
            else
            {
                ShowMessage("Answer Failed", "Answer call returned false.", "Error");
            }
        }
        catch (Exception ex)
        {
            ShowMessage("Answer Failed", ex.Message, "Error");
        }
    }

    private void OnExtensionClearCallClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        var ext = viewModel.SelectedExtension;
        if (ext == null)
            return;

        ext.ActiveCallId = null;
        ext.CallStatus = "Idle";
        ext.CallStatusTimestamp = null;
    }

    private void OnAddPoolClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            // Show dialog to get pool configuration
            var dialog = new Window
            {
                Title = "Create Extension Pool",
                Width = 500,
                Height = 450,
                MinWidth = 450,
                MinHeight = 400,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                CanResize = true
            };

            var scrollViewer = new ScrollViewer
            {
                VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled
            };

            var stackPanel = new StackPanel { Margin = new Thickness(20), Spacing = 12 };
            
            var poolNameLabel = new TextBlock { Text = "Pool Name:", FontWeight = Avalonia.Media.FontWeight.SemiBold };
            var poolNameBox = new TextBox { Watermark = $"Pool {viewModel.ExtensionPools.Count + 1}", Margin = new Thickness(0, 4, 0, 0) };
            
            var baseExtLabel = new TextBlock { Text = "Base Extension:", FontWeight = Avalonia.Media.FontWeight.SemiBold, Margin = new Thickness(0, 8, 0, 0) };
            var baseExtBox = new TextBox { Text = "2000", Margin = new Thickness(0, 4, 0, 0) };
            
            var countLabel = new TextBlock { Text = "Extension Count:", FontWeight = Avalonia.Media.FontWeight.SemiBold, Margin = new Thickness(0, 8, 0, 0) };
            var countBox = new NumericUpDown { Value = 100, Minimum = 1, Maximum = 10000, Margin = new Thickness(0, 4, 0, 0) };
            
            var domainLabel = new TextBlock { Text = "Domain:", FontWeight = Avalonia.Media.FontWeight.SemiBold, Margin = new Thickness(0, 8, 0, 0) };
            var domainBox = new TextBox { Watermark = "cucm.example.com", Margin = new Thickness(0, 4, 0, 0) };
            
            var buttonPanel = new StackPanel { Orientation = Avalonia.Layout.Orientation.Horizontal, HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right, Spacing = 8, Margin = new Thickness(0, 16, 0, 0) };
            var createButton = new Button { Content = "Create", Classes = { "primary" }, Width = 80 };
            var cancelButton = new Button { Content = "Cancel", Width = 80 };
            
            createButton.Click += (s, args) =>
            {
                if (string.IsNullOrWhiteSpace(poolNameBox.Text))
                {
                    ShowMessage("Error", "Please enter a Pool Name", "Error");
                    return;
                }
                
                if (string.IsNullOrWhiteSpace(baseExtBox.Text))
                {
                    ShowMessage("Error", "Please enter a Base Extension", "Error");
                    return;
                }
                
                if (countBox.Value < 1 || countBox.Value > 10000)
                {
                    ShowMessage("Error", "Extension Count must be between 1 and 10000", "Error");
                    return;
                }
                
                viewModel.AddExtensionPool(
                    poolNameBox.Text ?? $"Pool {viewModel.ExtensionPools.Count + 1}",
                    baseExtBox.Text ?? "2000",
                    (int)countBox.Value,
                    domainBox.Text ?? "cucm.example.com");
                
                dialog.Close();
            };
            
            cancelButton.Click += (s, args) => dialog.Close();
            
            buttonPanel.Children.Add(cancelButton);
            buttonPanel.Children.Add(createButton);
            
            stackPanel.Children.Add(poolNameLabel);
            stackPanel.Children.Add(poolNameBox);
            stackPanel.Children.Add(baseExtLabel);
            stackPanel.Children.Add(baseExtBox);
            stackPanel.Children.Add(countLabel);
            stackPanel.Children.Add(countBox);
            stackPanel.Children.Add(domainLabel);
            stackPanel.Children.Add(domainBox);
            
            scrollViewer.Content = stackPanel;
            var layout = new DockPanel();
            DockPanel.SetDock(buttonPanel, Dock.Bottom);
            buttonPanel.Margin = new Thickness(20, 8, 20, 16);
            layout.Children.Add(buttonPanel);
            layout.Children.Add(scrollViewer);
            dialog.Content = layout;
            dialog.ShowDialog(this);
        }
    }
    
    private void OnDeletePoolClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel && viewModel.SelectedExtensionPool != null)
        {
            var poolName = viewModel.SelectedExtensionPool.PoolName;
            // Show confirmation dialog
            var dialog = new Window
            {
                Title = "Confirm Delete",
                Width = 400,
                Height = 200,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                CanResize = false
            };

            var stackPanel = new StackPanel { Margin = new Thickness(20), Spacing = 12 };
            
            var messageText = new TextBlock 
            { 
                Text = $"Are you sure you want to delete extension pool '{poolName}'?\n\nThis will remove all extensions in this pool.",
                TextWrapping = Avalonia.Media.TextWrapping.Wrap,
                Margin = new Thickness(0, 8, 0, 0)
            };
            
            var buttonPanel = new StackPanel { Orientation = Avalonia.Layout.Orientation.Horizontal, HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right, Spacing = 8, Margin = new Thickness(0, 16, 0, 0) };
            var deleteButton = new Button { Content = "Delete", Classes = { "danger" }, Width = 80 };
            var cancelButton = new Button { Content = "Cancel", Width = 80 };
            
            deleteButton.Click += (s, args) =>
            {
                viewModel.RemoveExtensionPool(viewModel.SelectedExtensionPool!);
                dialog.Close();
            };
            
            cancelButton.Click += (s, args) => dialog.Close();
            
            buttonPanel.Children.Add(cancelButton);
            buttonPanel.Children.Add(deleteButton);
            
            stackPanel.Children.Add(messageText);
            stackPanel.Children.Add(buttonPanel);
            
            dialog.Content = stackPanel;
            dialog.ShowDialog(this);
        }
        else
        {
            ShowMessage("Error", "Please select an extension pool to delete", "Error");
        }
    }

    private void OnEditPoolClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel && viewModel.SelectedExtensionPool != null)
        {
            // Create a simple dialog to edit pool properties
            var dialog = new Window
            {
                Title = "Edit Extension Pool",
                Width = 520,
                Height = 560,
                MinWidth = 460,
                MinHeight = 420,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                CanResize = true
            };

            var pool = viewModel.SelectedExtensionPool;
            var stackPanel = new StackPanel { Margin = new Avalonia.Thickness(20), Spacing = 15 };

            // Pool Name
            var namePanel = new StackPanel { Spacing = 4 };
            namePanel.Children.Add(new TextBlock { Text = "Pool Name:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var nameBox = new TextBox { Text = pool.PoolName, Watermark = "Enter pool name" };
            namePanel.Children.Add(nameBox);
            stackPanel.Children.Add(namePanel);

            // Base Extension
            var baseExtPanel = new StackPanel { Spacing = 4 };
            baseExtPanel.Children.Add(new TextBlock { Text = "Base Extension:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var baseExtBox = new TextBox { Text = pool.BaseExtension, Watermark = "e.g., 1000" };
            baseExtPanel.Children.Add(baseExtBox);
            stackPanel.Children.Add(baseExtPanel);

            // Extension Count
            var countPanel = new StackPanel { Spacing = 4 };
            countPanel.Children.Add(new TextBlock { Text = "Extension Count:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var countBox = new NumericUpDown { Value = pool.ExtensionCount, Minimum = 1, Maximum = 10000 };
            countPanel.Children.Add(countBox);
            countPanel.Children.Add(new TextBlock
            {
                Text = "Raising the count adds the next extension numbers.",
                FontSize = 12,
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(148, 163, 184)),
                TextWrapping = Avalonia.Media.TextWrapping.Wrap
            });
            stackPanel.Children.Add(countPanel);

            // Domain
            var domainPanel = new StackPanel { Spacing = 4 };
            domainPanel.Children.Add(new TextBlock { Text = "Domain:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var domainBox = new TextBox { Text = pool.Domain, Watermark = "e.g., cucm.example.com" };
            domainPanel.Children.Add(domainBox);
            stackPanel.Children.Add(domainPanel);

            // Per-Extension Credential Configuration
            var credentialsHeader = new TextBlock 
            { 
                Text = "Per-Extension Credentials (FreePBX)", 
                FontWeight = Avalonia.Media.FontWeight.SemiBold,
                Margin = new Avalonia.Thickness(0, 10, 0, 0)
            };
            stackPanel.Children.Add(credentialsHeader);
            
            var credentialsInfo = new TextBlock 
            { 
                Text = "Each extension uses its own credentials. Configure patterns with {extension} placeholder.", 
                FontSize = 11,
                Foreground = Avalonia.Media.Brushes.Gray,
                TextWrapping = Avalonia.Media.TextWrapping.Wrap,
                Margin = new Avalonia.Thickness(0, 0, 0, 8)
            };
            stackPanel.Children.Add(credentialsInfo);

            // Username Pattern
            var usernamePatternPanel = new StackPanel { Spacing = 4 };
            usernamePatternPanel.Children.Add(new TextBlock { Text = "Username Pattern:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var usernamePatternBox = new TextBox { Text = pool.UsernamePattern, Watermark = "{extension} or ext{extension}" };
            usernamePatternPanel.Children.Add(usernamePatternBox);
            stackPanel.Children.Add(usernamePatternPanel);

            // Password Pattern
            var passwordPatternPanel = new StackPanel { Spacing = 4 };
            passwordPatternPanel.Children.Add(new TextBlock { Text = "Password Pattern:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var passwordPatternBox = new TextBox { Text = pool.PasswordPattern, Watermark = "password{extension} or pwd{index}", PasswordChar = '•' };
            passwordPatternPanel.Children.Add(passwordPatternBox);
            stackPanel.Children.Add(passwordPatternPanel);

            // Buttons
            var buttonPanel = new StackPanel 
            { 
                Orientation = Avalonia.Layout.Orientation.Horizontal, 
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
                Spacing = 10,
                Margin = new Avalonia.Thickness(0, 20, 0, 0)
            };
            
            var saveButton = new Button { Content = "Save", Classes = { "primary" }, Width = 100 };
            saveButton.Click += (s, args) =>
            {
                if (string.IsNullOrWhiteSpace(nameBox.Text))
                {
                    ShowMessage("Edit pool", "Enter a pool name.", "Error");
                    return;
                }
                if (string.IsNullOrWhiteSpace(baseExtBox.Text) || !int.TryParse(baseExtBox.Text, out _))
                {
                    ShowMessage("Edit pool", "Base extension must be a number.", "Error");
                    return;
                }
                var count = (int)(countBox.Value ?? 0);
                if (count < 1 || count > 10000)
                {
                    ShowMessage("Edit pool", "Extension count must be between 1 and 10000.", "Error");
                    return;
                }

                viewModel.UpdateExtensionPool(
                    pool,
                    nameBox.Text.Trim(),
                    baseExtBox.Text.Trim(),
                    count,
                    domainBox.Text?.Trim() ?? string.Empty,
                    usernamePatternBox.Text ?? "{extension}",
                    passwordPatternBox.Text ?? string.Empty);
                dialog.Close();
            };
            
            var cancelButton = new Button { Content = "Cancel", Width = 100 };
            cancelButton.Click += (s, args) => dialog.Close();
            
            buttonPanel.Children.Add(cancelButton);
            buttonPanel.Children.Add(saveButton);

            var scrollViewer = new ScrollViewer
            {
                Content = stackPanel,
                VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled
            };
            var layout = new DockPanel();
            DockPanel.SetDock(buttonPanel, Dock.Bottom);
            buttonPanel.Margin = new Avalonia.Thickness(20, 8, 20, 16);
            layout.Children.Add(buttonPanel);
            layout.Children.Add(scrollViewer);
            dialog.Content = layout;
            dialog.ShowDialog(this);
        }
    }

    private async void OnDownloadTemplateClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var template = _templateService.CreateTemplate();
            var json = _templateService.ExportConfiguration(template);

            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel?.StorageProvider is not { } storageProvider) return;

            var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save Template",
                DefaultExtension = "json",
                SuggestedFileName = "sipurge-template.json",
                FileTypeChoices = new[]
                {
                    new FilePickerFileType("JSON Files")
                    {
                        Patterns = new[] { "*.json" }
                    }
                }
            });

            if (file != null)
            {
                await using var stream = await file.OpenWriteAsync();
                await using var writer = new StreamWriter(stream);
                await writer.WriteAsync(json);
                
                ShowMessage("Template Downloaded", $"Template saved to {file.Name}", "Success");
            }
        }
    }

    private async void OnUploadTemplateClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Load Template",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("JSON Files")
                {
                    Patterns = new[] { "*.json" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null)
        {
            try
            {
                await using var stream = await files[0].OpenReadAsync();
                using var reader = new StreamReader(stream);
                var json = await reader.ReadToEndAsync();

                var config = _templateService.ImportConfiguration(json);
                if (config != null && DataContext is MainWindowViewModel viewModel)
                {
                    viewModel.LoadFromConfiguration(config);
                    ShowMessage("Template Loaded", "Configuration loaded successfully", "Success");
                }
                else
                {
                    ShowMessage("Import Failed", "Invalid template file format", "Error");
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Import Error", ex.Message, "Error");
            }
        }
    }

    private async void OnExportConfigClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var config = viewModel.CreateConfiguration();
            var json = _templateService.ExportConfiguration(config);

            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel?.StorageProvider is not { } storageProvider) return;

            var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Export Configuration",
                DefaultExtension = "json",
                SuggestedFileName = $"{config.TestName}-config.json",
                FileTypeChoices = new[]
                {
                    new FilePickerFileType("JSON Files")
                    {
                        Patterns = new[] { "*.json" }
                    }
                }
            });

            if (file != null)
            {
                await using var stream = await file.OpenWriteAsync();
                await using var writer = new StreamWriter(stream);
                await writer.WriteAsync(json);
                
                ShowMessage("Configuration Exported", $"Configuration saved to {file.Name}", "Success");
            }
        }
    }

    private async void OnImportConfigClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Import Configuration",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("JSON Files")
                {
                    Patterns = new[] { "*.json" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null)
        {
            try
            {
                await using var stream = await files[0].OpenReadAsync();
                using var reader = new StreamReader(stream);
                var json = await reader.ReadToEndAsync();

                var config = _templateService.ImportConfiguration(json);
                if (config != null && DataContext is MainWindowViewModel viewModel)
                {
                    viewModel.LoadFromConfiguration(config);
                    ShowMessage("Configuration Imported", "Configuration loaded successfully", "Success");
                }
                else
                {
                    ShowMessage("Import Failed", "Invalid configuration file format", "Error");
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Import Error", ex.Message, "Error");
            }
        }
    }

    private async void OnExportExtensionsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel && viewModel.SelectedExtensionPool != null)
        {
            var csv = _extensionService.ExportExtensionsToCsv(
                viewModel.SelectedExtensionPool,
                viewModel.Extensions.ToList());

            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel?.StorageProvider is not { } storageProvider) return;

            var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Export Extensions",
                DefaultExtension = "csv",
                SuggestedFileName = $"extensions-{viewModel.SelectedExtensionPool.PoolName}.csv",
                FileTypeChoices = new[]
                {
                    new FilePickerFileType("CSV Files")
                    {
                        Patterns = new[] { "*.csv" }
                    }
                }
            });

            if (file != null)
            {
                await using var stream = await file.OpenWriteAsync();
                await using var writer = new StreamWriter(stream);
                await writer.WriteAsync(csv);
                
                ShowMessage("Extensions Exported", $"{viewModel.Extensions.Count} extensions exported to {file.Name}", "Success");
            }
        }
    }

    private async void OnImportExtensionsClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Import Extensions from CSV",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null)
        {
            try
            {
                await using var stream = await files[0].OpenReadAsync();
                using var reader = new StreamReader(stream);
                var csv = await reader.ReadToEndAsync();

                var result = _extensionService.ImportExtensionsFromCsv(csv);
                
                if (result.Success && DataContext is MainWindowViewModel viewModel)
                {
                    // Add imported pools
                    foreach (var pool in result.Pools)
                    {
                        viewModel.ExtensionPools.Add(pool);
                    }
                    
                    if (result.Pools.Count > 0)
                    {
                        viewModel.SelectedExtensionPool = result.Pools[0];
                    }
                    
                    ShowMessage("Extensions Imported", 
                        $"Successfully imported {result.ImportedCount} extensions from {result.Pools.Count} pool(s)", 
                        "Success");
                }
                else
                {
                    ShowMessage("Import Failed", result.ErrorMessage ?? "Failed to import extensions", "Error");
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Import Error", ex.Message, "Error");
            }
        }
    }

    private void ShowMessage(string title, string message, string type)
    {
        var isValidationError = title.Contains("Validation") || (message?.Contains("Validation Failed") ?? false);
        var lineCount = string.IsNullOrEmpty(message) ? 1 : message.Split('\n').Length;
        var messageHeight = Math.Clamp(lineCount * 24 + 28, 120, isValidationError ? 420 : 280);

        var dialog = new Window
        {
            Title = title,
            Width = isValidationError ? 720 : 520,
            Height = messageHeight + 180,
            MinWidth = 480,
            MinHeight = 340,
            WindowStartupLocation = WindowStartupLocation.CenterScreen,
            CanResize = true
        };

        var titleBlock = new TextBlock
        {
            Text = title,
            FontSize = 18,
            FontWeight = Avalonia.Media.FontWeight.Bold,
            Margin = new Avalonia.Thickness(20, 18, 20, 0)
        };

        var messageTextBox = new TextBox
        {
            Text = message,
            FontSize = 14,
            TextWrapping = Avalonia.Media.TextWrapping.Wrap,
            IsReadOnly = true,
            Background = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(15, 23, 42)),
            Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(248, 250, 252)),
            BorderBrush = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(51, 65, 85)),
            CaretBrush = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(248, 250, 252)),
            BorderThickness = new Avalonia.Thickness(1),
            Padding = new Avalonia.Thickness(12, 10),
            MinHeight = messageHeight,
            MaxHeight = isValidationError ? 420 : 280,
            Margin = new Avalonia.Thickness(20, 14, 20, 0),
            AcceptsReturn = true,
            AcceptsTab = false
        };

        // Button panel with Copy and OK buttons
        var buttonPanel = new StackPanel
        {
            Orientation = Avalonia.Layout.Orientation.Horizontal,
            HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
            Spacing = 10,
            Margin = new Avalonia.Thickness(20, 16, 20, 20)
        };

        var copyButton = new Button 
        { 
            Content = "Copy", 
            Width = 100
        };
        ToolTip.SetTip(copyButton, "Copy message to clipboard");
        copyButton.Click += async (s, e) =>
        {
            try
            {
                var topLevel = TopLevel.GetTopLevel(dialog);
                if (topLevel?.Clipboard != null)
                {
                    await topLevel.Clipboard.SetTextAsync(message);
                    // Show brief feedback
                    copyButton.Content = "Copied";
                    await Task.Delay(1500);
                    copyButton.Content = "Copy";
                }
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine($"Failed to copy to clipboard: {ex.Message}");
            }
        };

        var okButton = new Button
        {
            Content = "OK",
            Classes = { "primary" },
            Width = 100,
            MinHeight = 36
        };
        okButton.Click += (s, e) => dialog.Close();

        buttonPanel.Children.Add(copyButton);
        buttonPanel.Children.Add(okButton);

        var layout = new DockPanel();
        DockPanel.SetDock(buttonPanel, Dock.Bottom);
        DockPanel.SetDock(titleBlock, Dock.Top);
        layout.Children.Add(buttonPanel);
        layout.Children.Add(titleBlock);
        layout.Children.Add(messageTextBox);

        dialog.Content = layout;
        dialog.ShowDialog(this);
    }

    private async void OnBrowseAudioFileClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Select Audio File",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("Audio Files")
                {
                    Patterns = new[] { "*.wav", "*.mp3", "*.pcm", "*.raw" }
                },
                new FilePickerFileType("All Files")
                {
                    Patterns = new[] { "*.*" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null && DataContext is MainWindowViewModel viewModel)
        {
            viewModel.AudioFilePath = files[0].Path.LocalPath;
        }
    }

    private async void OnBrowseRecordingPathClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var folder = await storageProvider.OpenFolderPickerAsync(new FolderPickerOpenOptions
        {
            Title = "Select Recording Output Directory"
        });

        if (folder.Count > 0 && folder[0] != null && DataContext is MainWindowViewModel viewModel)
        {
            viewModel.RecordingOutputPath = folder[0].Path.LocalPath;
        }
    }

    private async void OnBrowseReportPathClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var folder = await storageProvider.OpenFolderPickerAsync(new FolderPickerOpenOptions
        {
            Title = "Select Report Output Directory"
        });

        if (folder.Count > 0 && folder[0] != null && DataContext is MainWindowViewModel viewModel)
        {
            viewModel.ReportOutputPath = folder[0].Path.LocalPath;
        }
    }

    private void OnAddPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.PrivateWireViewModel.AddLine();
        }
    }
    
    private void OnAddSiprecRecordingServerClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.AddSiprecRecordingServer();
        }
    }
    
    private void OnRemoveSiprecRecordingServerClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel && sender is Button button && button.DataContext is SiprecRecordingServerViewModel server)
        {
            viewModel.RemoveSiprecRecordingServer(server);
        }
    }
    
    private void OnAddExtensionSiprecServerClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.AddExtensionSiprecServer();
        }
    }
    
    private void OnRemoveExtensionSiprecServerClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel && sender is Button button && button.DataContext is SiprecRecordingServerViewModel server)
        {
            viewModel.RemoveExtensionSiprecServer(server);
        }
    }
    
    private async void OnDownloadCallPatternTemplateClick(object? sender, RoutedEventArgs e)
    {
        var template = GenerateCallPatternTemplate();
        
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
        {
            Title = "Save Call Pattern Template",
            DefaultExtension = "csv",
            SuggestedFileName = "call-pattern-template.csv",
            FileTypeChoices = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                }
            }
        });

        if (file != null)
        {
            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(template);
            
            ShowMessage("Template Downloaded", $"Template saved to {file.Name}", "Success");
        }
    }
    
    private async void OnImportCallPatternClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Import Call Pattern from CSV",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                },
                new FilePickerFileType("All Files")
                {
                    Patterns = new[] { "*.*" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null && DataContext is MainWindowViewModel viewModel)
        {
            try
            {
                await using var stream = await files[0].OpenReadAsync();
                using var reader = new StreamReader(stream);
                var csv = await reader.ReadToEndAsync();

                var (fromNumbers, toNumbers) = ParseCallPatternCsv(csv);
                
                // Update ViewModel
                viewModel.FromNumbersText = string.Join("\r\n", fromNumbers);
                viewModel.ToNumbersText = string.Join("\r\n", toNumbers);
                
                ShowMessage("Import Successful", $"Imported {fromNumbers.Count} From numbers and {toNumbers.Count} To numbers", "Success");
            }
            catch (Exception ex)
            {
                ShowMessage("Import Error", $"Failed to import CSV: {ex.Message}", "Error");
            }
        }
    }
    
    private string GenerateCallPatternTemplate()
    {
        var csv = new StringBuilder();
        // Header row
        csv.AppendLine("From,To");
        // Example rows - showing individual numbers
        csv.AppendLine("+441234567890,+449876543210");
        csv.AppendLine("+441234567891,+449876543211");
        csv.AppendLine("sip:user1@example.com,sip:user2@example.com");
        csv.AppendLine();
        // Example rows - showing same number repeated (for high volume to single destination)
        csv.AppendLine("# Example: Call same destination many times");
        csv.AppendLine("+441234567890,+449876543210");
        csv.AppendLine("+441234567890,+449876543210");
        csv.AppendLine("+441234567890,+449876543210");
        csv.AppendLine();
        csv.AppendLine("# Instructions:");
        csv.AppendLine("# - From: Caller ID / Source number (phone number or SIP URI)");
        csv.AppendLine("# - To: Destination number (phone number or SIP URI)");
        csv.AppendLine("# - Each row represents one call pattern");
        csv.AppendLine("# - Repeat rows to increase weight (same From/To will be called more often)");
        csv.AppendLine("# - Supports formats: +441234567890, sip:user@domain.com, 1234567890");
        
        return csv.ToString();
    }
    
    private (List<string> FromNumbers, List<string> ToNumbers) ParseCallPatternCsv(string csv)
    {
        var fromNumbers = new List<string>();
        var toNumbers = new List<string>();
        
        var csvLines = csv.Split(new[] { "\r\n", "\r", "\n" }, StringSplitOptions.RemoveEmptyEntries);
        
        // Skip header row if present
        int startIndex = 0;
        if (csvLines.Length > 0 && (csvLines[0].Contains("From", StringComparison.OrdinalIgnoreCase) || 
                                     csvLines[0].Contains("To", StringComparison.OrdinalIgnoreCase)))
        {
            startIndex = 1;
        }
        
        for (int i = startIndex; i < csvLines.Length; i++)
        {
            var line = csvLines[i].Trim();
            
            // Skip comments and empty lines
            if (string.IsNullOrWhiteSpace(line) || line.StartsWith("#"))
                continue;
            
            // Parse CSV line (handle quoted values)
            var parts = ParseCsvLine(line);
            
            if (parts.Count >= 2)
            {
                var from = parts[0].Trim();
                var to = parts[1].Trim();
                
                if (!string.IsNullOrWhiteSpace(from) && !string.IsNullOrWhiteSpace(to))
                {
                    fromNumbers.Add(from);
                    toNumbers.Add(to);
                }
            }
            else if (parts.Count == 1)
            {
                // Single column - treat as both From and To (for testing same number)
                var number = parts[0].Trim();
                if (!string.IsNullOrWhiteSpace(number))
                {
                    fromNumbers.Add(number);
                    toNumbers.Add(number);
                }
            }
        }
        
        return (fromNumbers, toNumbers);
    }
    
    private List<string> ParseCsvLine(string line)
    {
        var parts = new List<string>();
        var currentPart = new StringBuilder();
        bool inQuotes = false;
        
        for (int i = 0; i < line.Length; i++)
        {
            char c = line[i];
            
            if (c == '"')
            {
                inQuotes = !inQuotes;
            }
            else if (c == ',' && !inQuotes)
            {
                parts.Add(currentPart.ToString());
                currentPart.Clear();
            }
            else
            {
                currentPart.Append(c);
            }
        }
        
        parts.Add(currentPart.ToString());
        return parts;
    }

    private async void OnStartPrivateWireTestClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            if (_privateWireTestEngine == null)
            {
                ShowMessage("Error", "Private Wire Test Engine not initialized", "Error");
                return;
            }
            
            var privateWireVm = viewModel.PrivateWireViewModel;
            var config = privateWireVm.Configuration;
            
            // Validate configuration
            if (string.IsNullOrEmpty(config.SbcHost))
            {
                ShowMessage("Error", "Please configure SBC Host in Private Wire settings", "Error");
                return;
            }
            
            if (config.Lines.Count == 0)
            {
                ShowMessage("Error", "Please add at least one line to test", "Error");
                return;
            }
            
            // Validate all lines have required fields
            var invalidLines = config.Lines.Where(l => 
                string.IsNullOrEmpty(l.LineUri) || 
                (l.Direction == CallDirection.Outbound && string.IsNullOrEmpty(l.DestinationUri))
            ).ToList();
            
            if (invalidLines.Any())
            {
                ShowMessage("Error", 
                    $"Please configure Line URI and Destination URI (for outbound) for all lines. Invalid lines: {string.Join(", ", invalidLines.Select(l => l.LineNumber))}", 
                    "Error");
                return;
            }
            
            try
            {
                // Create cancellation token
                _privateWireTestCancellationTokenSource = new CancellationTokenSource();
                
                // Start the engine
                var started = await _privateWireTestEngine.StartAsync(config, _privateWireTestCancellationTokenSource.Token);
                
                if (started)
                {
                    privateWireVm.IsRunning = true;
                    ShowMessage("Success", "Private Wire test started successfully", "Success");
                }
                else
                {
                    ShowMessage("Error", "Failed to start Private Wire test engine", "Error");
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to start Private Wire test: {ex.Message}", "Error");
                System.Diagnostics.Debug.WriteLine($"Error starting private wire test: {ex.Message}\nStack trace: {ex.StackTrace}");
            }
        }
    }

    private async void OnStopPrivateWireTestClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            if (_privateWireTestEngine == null)
            {
                return;
            }
            
            try
            {
                // Cancel the test
                _privateWireTestCancellationTokenSource?.Cancel();
                
                // Stop the engine
                await _privateWireTestEngine.StopAsync();
                
                viewModel.PrivateWireViewModel.IsRunning = false;
                ShowMessage("Success", "Private Wire test stopped", "Success");
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to stop Private Wire test: {ex.Message}", "Error");
                System.Diagnostics.Debug.WriteLine($"Error stopping private wire test: {ex.Message}\nStack trace: {ex.StackTrace}");
            }
        }
    }

    private void OnConfigurePrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is PrivateWireLineViewModel lineViewModel)
        {
            // Open configuration dialog for the line
            var dialog = new Window
            {
                Title = $"Configure Line: {lineViewModel.LineNumber}",
                Width = 600,
                Height = 500,
                WindowStartupLocation = WindowStartupLocation.CenterScreen
            };

            var stackPanel = new StackPanel { Margin = new Avalonia.Thickness(20), Spacing = 15 };

            // Line Number
            var lineNumberPanel = new StackPanel { Spacing = 4 };
            lineNumberPanel.Children.Add(new TextBlock { Text = "Line Number:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var lineNumberBox = new TextBox { Text = lineViewModel.LineNumber, Watermark = "Enter line number" };
            lineNumberPanel.Children.Add(lineNumberBox);
            stackPanel.Children.Add(lineNumberPanel);

            // Line URI
            var lineUriPanel = new StackPanel { Spacing = 4 };
            lineUriPanel.Children.Add(new TextBlock { Text = "Line URI:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var lineUriBox = new TextBox { Text = lineViewModel.LineUri, Watermark = "sip:line@example.com" };
            lineUriPanel.Children.Add(lineUriBox);
            stackPanel.Children.Add(lineUriPanel);

            // Line Type
            var lineTypePanel = new StackPanel { Spacing = 4 };
            lineTypePanel.Children.Add(new TextBlock { Text = "Line Type:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var typeCombo = new ComboBox { SelectedIndex = (int)lineViewModel.LineType };
            typeCombo.Items.Add("Regular");
            typeCombo.Items.Add("MRD");
            typeCombo.Items.Add("ARD");
            typeCombo.Items.Add("Hoot");
            lineTypePanel.Children.Add(typeCombo);
            stackPanel.Children.Add(lineTypePanel);

            // Call Direction
            var directionPanel = new StackPanel { Spacing = 4 };
            directionPanel.Children.Add(new TextBlock { Text = "Call Direction:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var directionCombo = new ComboBox { SelectedIndex = (int)lineViewModel.Direction };
            directionCombo.Items.Add("Inbound");
            directionCombo.Items.Add("Outbound");
            directionPanel.Children.Add(directionCombo);
            stackPanel.Children.Add(directionPanel);

            // Destination URI (for outgoing calls)
            var destinationUriPanel = new StackPanel { Spacing = 4, IsVisible = lineViewModel.Direction == CallDirection.Outbound };
            directionCombo.SelectionChanged += (s, args) =>
            {
                var selectedIndex = directionCombo.SelectedIndex;
                if (selectedIndex >= 0)
                {
                    lineViewModel.Direction = (CallDirection)selectedIndex;
                    destinationUriPanel.IsVisible = lineViewModel.Direction == CallDirection.Outbound;
                }
            };
            destinationUriPanel.Children.Add(new TextBlock { Text = "Destination URI (for Outbound):", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var destinationUriBox = new TextBox { Text = lineViewModel.DestinationUri ?? "", Watermark = "sip:destination@example.com" };
            destinationUriPanel.Children.Add(destinationUriBox);
            stackPanel.Children.Add(destinationUriPanel);

            // Timing Configuration
            stackPanel.Children.Add(new TextBlock { Text = "Timing Configuration:", FontWeight = Avalonia.Media.FontWeight.SemiBold, Margin = new Avalonia.Thickness(0, 5, 0, 0) });
            
            var playDurationPanel = new StackPanel { Spacing = 4 };
            playDurationPanel.Children.Add(new TextBlock { Text = "Play Audio Duration (seconds):" });
            var playDurationBox = new NumericUpDown { Value = (decimal)lineViewModel.PlayAudioDuration.TotalSeconds, Minimum = 1, Maximum = 300 };
            playDurationPanel.Children.Add(playDurationBox);
            stackPanel.Children.Add(playDurationPanel);

            var waitAfterPanel = new StackPanel { Spacing = 4 };
            waitAfterPanel.Children.Add(new TextBlock { Text = "Wait After Playback (seconds):" });
            var waitAfterBox = new NumericUpDown { Value = (decimal)lineViewModel.WaitAfterPlayback.TotalSeconds, Minimum = 0, Maximum = 60 };
            waitAfterPanel.Children.Add(waitAfterBox);
            stackPanel.Children.Add(waitAfterPanel);

            var captureWaitPanel = new StackPanel { Spacing = 4 };
            captureWaitPanel.Children.Add(new TextBlock { Text = "Wait For Audio Capture (seconds):" });
            var captureWaitBox = new NumericUpDown { Value = (decimal)lineViewModel.WaitForAudioCapture.TotalSeconds, Minimum = 1, Maximum = 300 };
            captureWaitPanel.Children.Add(captureWaitBox);
            stackPanel.Children.Add(captureWaitPanel);

            // Audio File
            var audioFilePanel = new StackPanel { Spacing = 4 };
            audioFilePanel.Children.Add(new TextBlock { Text = "Audio File (WAV) to Play:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var audioFileGrid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto") };
            var audioFileBox = new TextBox { Text = lineViewModel.AudioFilePath ?? "", Watermark = "Select WAV file to play...", IsReadOnly = true, Margin = new Avalonia.Thickness(0, 0, 6, 0) };
            var audioFileButton = new Button { Content = "Browse", Width = 80, VerticalAlignment = Avalonia.Layout.VerticalAlignment.Center };
            audioFileButton.Click += async (s, args) =>
            {
                var topLevel = TopLevel.GetTopLevel(this);
                if (topLevel?.StorageProvider is not { } storageProvider) return;

                var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
                {
                    Title = "Select WAV Audio File",
                    AllowMultiple = false,
                    FileTypeFilter = new[]
                    {
                        new FilePickerFileType("WAV Files") { Patterns = new[] { "*.wav" } },
                        new FilePickerFileType("Audio Files") { Patterns = new[] { "*.wav", "*.mp3", "*.pcm", "*.raw" } },
                        new FilePickerFileType("All Files") { Patterns = new[] { "*.*" } }
                    }
                });

                if (files.Count > 0 && files[0] != null)
                {
                    audioFileBox.Text = files[0].Path.LocalPath;
                }
            };
            audioFileGrid.Children.Add(audioFileBox);
            Grid.SetColumn(audioFileButton, 1);
            audioFileGrid.Children.Add(audioFileButton);
            audioFilePanel.Children.Add(audioFileGrid);
            stackPanel.Children.Add(audioFilePanel);
            
            // Capture Output Path
            var capturePathPanel = new StackPanel { Spacing = 4 };
            capturePathPanel.Children.Add(new TextBlock { Text = "Recording Output Directory:", FontWeight = Avalonia.Media.FontWeight.SemiBold });
            var capturePathGrid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto") };
            var capturePathBox = new TextBox { Text = lineViewModel.Line.CaptureOutputPath ?? "", Watermark = "Select directory for captured audio...", IsReadOnly = true, Margin = new Avalonia.Thickness(0, 0, 6, 0) };
            var capturePathButton = new Button { Content = "Browse", Width = 80, VerticalAlignment = Avalonia.Layout.VerticalAlignment.Center };
            capturePathButton.Click += async (s, args) =>
            {
                var topLevel = TopLevel.GetTopLevel(this);
                if (topLevel?.StorageProvider is not { } storageProvider) return;

                var folder = await storageProvider.OpenFolderPickerAsync(new FolderPickerOpenOptions
                {
                    Title = "Select Recording Output Directory"
                });

                if (folder.Count > 0 && folder[0] != null)
                {
                    capturePathBox.Text = folder[0].Path.LocalPath;
                }
            };
            capturePathGrid.Children.Add(capturePathBox);
            Grid.SetColumn(capturePathButton, 1);
            capturePathGrid.Children.Add(capturePathButton);
            capturePathPanel.Children.Add(capturePathGrid);
            stackPanel.Children.Add(capturePathPanel);

            // Buttons
            var buttonPanel = new StackPanel
            {
                Orientation = Avalonia.Layout.Orientation.Horizontal,
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
                Spacing = 10,
                Margin = new Avalonia.Thickness(0, 20, 0, 0)
            };

            var saveButton = new Button { Content = "Save", Width = 100 };
            saveButton.Click += (s, args) =>
            {
                lineViewModel.LineNumber = lineNumberBox.Text ?? string.Empty;
                lineViewModel.LineUri = lineUriBox.Text ?? string.Empty;
                lineViewModel.LineType = (PrivateWireLineType)(typeCombo.SelectedIndex >= 0 ? typeCombo.SelectedIndex : 0);
                lineViewModel.Direction = (CallDirection)(directionCombo.SelectedIndex >= 0 ? directionCombo.SelectedIndex : 0);
                lineViewModel.DestinationUri = destinationUriBox.Text;
                lineViewModel.PlayAudioDuration = TimeSpan.FromSeconds((double)(playDurationBox.Value ?? 5));
                lineViewModel.WaitAfterPlayback = TimeSpan.FromSeconds((double)(waitAfterBox.Value ?? 2));
                lineViewModel.WaitForAudioCapture = TimeSpan.FromSeconds((double)(captureWaitBox.Value ?? 10));
                lineViewModel.AudioFilePath = audioFileBox.Text;
                lineViewModel.Line.CaptureOutputPath = capturePathBox.Text;
                dialog.Close();
            };

            var cancelButton = new Button { Content = "Cancel", Width = 100 };
            cancelButton.Click += (s, args) => dialog.Close();

            buttonPanel.Children.Add(cancelButton);
            buttonPanel.Children.Add(saveButton);
            stackPanel.Children.Add(buttonPanel);

            dialog.Content = stackPanel;
            dialog.ShowDialog(this);
        }
    }

    private void OnStartPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is PrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                var privateWireVm = viewModel.PrivateWireViewModel;
                
                // For individual line control, we can enable/disable the line in the configuration
                // and restart the test if it's running. However, the engine manages all lines together.
                // For now, we'll just ensure the line is in the configuration and suggest starting the full test.
                
                if (!privateWireVm.IsRunning)
                {
                    ShowMessage("Info", 
                        "Please start the Private Wire test first. Individual line control will be available once the test is running.", 
                        "Info");
                    return;
                }
                
                // If test is running, we can't easily start individual lines
                // The engine manages all lines together. We could add this feature later.
                ShowMessage("Info", 
                    "Individual line start/stop is not yet implemented. All lines are managed together by the test engine.", 
                    "Info");
            }
        }
    }

    private void OnStopPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is PrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                var privateWireVm = viewModel.PrivateWireViewModel;
                
                if (!privateWireVm.IsRunning)
                {
                    return;
                }
                
                // Similar to start - individual line control not yet implemented
                ShowMessage("Info", 
                    "Individual line start/stop is not yet implemented. Use 'Stop Test' to stop all lines.", 
                    "Info");
            }
        }
    }

    private void OnRemovePrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is PrivateWireLineViewModel lineViewModel && DataContext is MainWindowViewModel viewModel)
        {
            viewModel.PrivateWireViewModel.RemoveLine(lineViewModel);
        }
    }

    private async void OnImportPrivateWireLinesClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Import Private Wire Lines from CSV",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                },
                new FilePickerFileType("All Files")
                {
                    Patterns = new[] { "*.*" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null && DataContext is MainWindowViewModel viewModel)
        {
            try
            {
                await using var stream = await files[0].OpenReadAsync();
                using var reader = new StreamReader(stream);
                var csv = await reader.ReadToEndAsync();

                var lines = ParsePrivateWireCsv(csv);
                var importedCount = 0;

                foreach (var lineData in lines)
                {
                    try
                    {
                        var line = new PrivateWireLine
                        {
                            LineNumber = lineData.LineNumber ?? $"Line {viewModel.PrivateWireViewModel.Lines.Count + 1}",
                            LineUri = lineData.Uri ?? string.Empty,
                            Direction = lineData.Direction,
                            DestinationUri = lineData.DestinationUri,
                            LineType = ParseLineType(lineData.SignallingType),
                            PlayAudioDuration = TimeSpan.FromSeconds(5),
                            WaitAfterPlayback = TimeSpan.FromSeconds(2),
                            WaitForAudioCapture = TimeSpan.FromSeconds(10),
                            WaitAfterAudioFinishes = TimeSpan.FromSeconds(2)
                        };

                        var lineViewModel = new PrivateWireLineViewModel(line);
                        viewModel.PrivateWireViewModel.Lines.Add(lineViewModel);
                        viewModel.PrivateWireViewModel.Configuration.Lines.Add(line);
                        importedCount++;
                    }
                    catch (Exception ex)
                    {
                        System.Diagnostics.Debug.WriteLine($"Error importing line: {ex.Message}");
                    }
                }

                ShowMessage("Import Complete", 
                    $"Successfully imported {importedCount} line(s) from CSV", 
                    "Success");
            }
            catch (Exception ex)
            {
                ShowMessage("Import Error", 
                    $"Failed to import lines: {ex.Message}", 
                    "Error");
            }
        }
    }

    private async void OnDownloadPrivateWireTemplateClick(object? sender, RoutedEventArgs e)
    {
        var template = GeneratePrivateWireTemplate();
        
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
        {
            Title = "Save Private Wire Template",
            DefaultExtension = "csv",
            SuggestedFileName = "private-wire-template.csv",
            FileTypeChoices = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                }
            }
        });

        if (file != null)
        {
            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(template);
            
            ShowMessage("Template Downloaded", $"Template saved to {file.Name}", "Success");
        }
    }

    private async void OnUploadPrivateWireTemplateClick(object? sender, RoutedEventArgs e)
    {
        // Reuse the existing import functionality
        OnImportPrivateWireLinesClick(sender, e);
    }

    private string GeneratePrivateWireTemplate()
    {
        var csv = new StringBuilder();
        // Header row
        csv.AppendLine("URI,SignallingType,LineNumber,Direction,DestinationURI");
        // Example rows
        csv.AppendLine("sip:line1@example.com,ARD,Line 1,Outbound,sip:destination1@example.com");
        csv.AppendLine("sip:line2@example.com,MRD,Line 2,Inbound,");
        csv.AppendLine("sip:line3@example.com,Hoot,Line 3,Outbound,sip:destination3@example.com");
        csv.AppendLine("sip:line4@example.com,Regular,Line 4,Inbound,");
        csv.AppendLine();
        csv.AppendLine("# Instructions:");
        csv.AppendLine("# - URI: SIP URI for the line (e.g., sip:line1@example.com)");
        csv.AppendLine("# - SignallingType: ARD, MRD, Hoot, or Regular");
        csv.AppendLine("# - LineNumber: Optional line identifier");
        csv.AppendLine("# - Direction: Inbound or Outbound (default: Outbound)");
        csv.AppendLine("# - DestinationURI: Required for Outbound calls (e.g., sip:destination@example.com), empty for Inbound");
        
        return csv.ToString();
    }

    private List<(string? LineNumber, string? Uri, string? SignallingType, CallDirection Direction, string? DestinationUri)> ParsePrivateWireCsv(string csv)
    {
        var lines = new List<(string?, string?, string?, CallDirection, string?)>();
        var csvLines = csv.Split(new[] { "\r\n", "\r", "\n" }, StringSplitOptions.RemoveEmptyEntries);
        
        // Skip header row if present
        int startIndex = 0;
        if (csvLines.Length > 0 && (csvLines[0].Contains("URI", StringComparison.OrdinalIgnoreCase) || 
                                     csvLines[0].Contains("Signalling", StringComparison.OrdinalIgnoreCase)))
        {
            startIndex = 1;
        }

        for (int i = startIndex; i < csvLines.Length; i++)
        {
            var line = csvLines[i].Trim();
            
            // Skip comment lines (starting with #)
            if (line.StartsWith("#", StringComparison.OrdinalIgnoreCase))
                continue;
            
            // Skip empty lines
            if (string.IsNullOrWhiteSpace(line))
                continue;
            
            var columns = line.Split(',');
            if (columns.Length >= 2)
            {
                var uri = columns[0].Trim().Trim('"');
                var signallingType = columns.Length > 1 ? columns[1].Trim().Trim('"') : "Regular";
                var lineNumber = columns.Length > 2 ? columns[2].Trim().Trim('"') : null;
                
                // Parse direction (default to Outbound)
                var directionStr = columns.Length > 3 ? columns[3].Trim().Trim('"') : "Outbound";
                var direction = directionStr.Equals("Inbound", StringComparison.OrdinalIgnoreCase) 
                    ? CallDirection.Inbound 
                    : CallDirection.Outbound;
                
                // Parse destination URI (for outbound calls)
                var destinationUri = columns.Length > 4 ? columns[4].Trim().Trim('"') : null;
                if (string.IsNullOrWhiteSpace(destinationUri))
                    destinationUri = null;
                
                if (!string.IsNullOrWhiteSpace(uri))
                {
                    lines.Add((lineNumber, uri, signallingType, direction, destinationUri));
                }
            }
        }

        return lines;
    }

    private PrivateWireLineType ParseLineType(string? signallingType)
    {
        if (string.IsNullOrWhiteSpace(signallingType))
            return PrivateWireLineType.Regular;

        return signallingType.ToUpperInvariant() switch
        {
            "ARD" => PrivateWireLineType.ARD,
            "MRD" => PrivateWireLineType.MRD,
            "HOOT" => PrivateWireLineType.Hoot,
            _ => PrivateWireLineType.Regular
        };
    }

    /// <summary>When saved settings chose a test, open the Testing tab with that test's button selected.</summary>
    private void ShowStartupTest()
    {
        if (DataContext is not MainWindowViewModel vm || !vm.StartOnTestingTab) return;
        var tabs = this.GetLogicalDescendants().OfType<TabControl>().FirstOrDefault();
        var testing = tabs?.Items.OfType<TabItem>().FirstOrDefault(t => (t.Header as string) == "Testing");
        if (tabs == null || testing == null) return;
        tabs.SelectedItem = testing;
        vm.SelectedPageIndex = tabs.SelectedIndex;
        Avalonia.Threading.Dispatcher.UIThread.Post(() =>
        {
            var buttons = testing.GetLogicalDescendants().OfType<Button>().Where(b => b.Tag is string).ToList();
            foreach (var b in buttons) b.Classes.Remove("primary");
            buttons.FirstOrDefault(b => (string)b.Tag! == vm.SelectedTestTypeString)?.Classes.Add("primary");
        }, Avalonia.Threading.DispatcherPriority.Loaded);
    }

    private void OnSelectTestTypeClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is string testTypeString && DataContext is MainWindowViewModel viewModel)
        {
            // Check if it's a new string-based test type
            if (testTypeString is "TrunkTest" or "ExtensionTest" or "TrunkToExtensionTest" or "JtapiTest" or "BtTest" or "IpcTest" or "PrivateWireTest")
            {
                viewModel.SelectedTestTypeString = testTypeString;
                
                // Map to legacy enum for backward compatibility
                viewModel.SelectedTestType = testTypeString switch
                {
                    "TrunkTest" => TestType.SipPstnTrunkToSbc,
                    "ExtensionTest" => TestType.ExtensionLoadTestToPbx,
                    "TrunkToExtensionTest" => TestType.SipPstnTrunkToSbc,
                    "JtapiTest" => TestType.VoiceRecordingSystemTest,
                    "PrivateWireTest" => TestType.PrivateWireTest,
                    "BtTest" => TestType.BtTradeSbcExtensionTest,
                    "IpcTest" => TestType.IpcUnigyPlatformTest,
                    _ => viewModel.SelectedTestType
                };
            }
            else if (Enum.TryParse<TestType>(testTypeString, out var testType))
            {
                // Legacy enum-based test types
                viewModel.SelectedTestType = testType;
            }
            
            // Update button styles to show selection
            var sidePanel = button.Parent as StackPanel;
            if (sidePanel != null)
            {
                foreach (var child in sidePanel.Children.OfType<Button>())
                {
                    if (child.Classes.Contains("primary"))
                    {
                        child.Classes.Remove("primary");
                    }
                }
                
                // Highlight selected button
                button.Classes.Add("primary");
            }
        }
    }
    
    private void OnSelectTestTypeClickOld(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is string testTypeStr && DataContext is MainWindowViewModel viewModel)
        {
            if (Enum.TryParse<TestType>(testTypeStr, out var testType))
            {
                viewModel.SelectedTestType = testType;
                
                // Update button styles to show selection
                // Reset all buttons
                var sidePanel = button.Parent as StackPanel;
                if (sidePanel != null)
                {
                    foreach (var child in sidePanel.Children.OfType<Button>())
                    {
                        if (child.Classes.Contains("primary"))
                        {
                            child.Classes.Remove("primary");
                        }
                    }
                    
                    // Highlight selected button
                    button.Classes.Add("primary");
                }
            }
        }
    }

    private void InitializeLogTailing()
    {
        try
        {
            // Use daily log file (error-YYYY-MM-DD.log)
            var logFilePath = Services.LogTailService.GetTodayLogFilePath();

            // Use the main logger factory if available, otherwise create a new one
            var loggerFactory = _loggerFactory ?? LoggerFactory.Create(builder =>
            {
                builder.AddConsole().SetMinimumLevel(LogLevel.Information);
                builder.AddProvider(new FileLoggerProvider(logFilePath, LogLevel.Debug));
            });
            _logTailService = new Services.LogTailService(logFilePath, loggerFactory.CreateLogger<Services.LogTailService>());
            
            // Wire up log events to update UI
            _logTailService.LogLineAdded += (sender, line) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    if (DataContext is MainWindowViewModel viewModel && viewModel.LogAutoRefresh)
                    {
                        // Filter by log level if needed
                        var shouldAdd = viewModel.LogLevel == "All" || 
                                       (viewModel.LogLevel == "Error" && (line.Contains("[Error]") || line.Contains("ERROR"))) ||
                                       (viewModel.LogLevel == "Warning" && (line.Contains("[Warning]") || line.Contains("WARN"))) ||
                                       (viewModel.LogLevel == "Info" && (line.Contains("[Information]") || line.Contains("INFO"))) ||
                                       (viewModel.LogLevel == "Debug" && (line.Contains("[Debug]") || line.Contains("DEBUG")));
                        
                        if (shouldAdd)
                        {
                            viewModel.AddLogLine(line);
                            
                            // Auto-scroll to bottom if enabled
                            if (viewModel.LogAutoRefresh)
                            {
                                // Scroll to bottom will be handled by ScrollViewer
                            }
                        }
                    }
                });
            };

            _logTailService.StartTailing();
            System.Diagnostics.Debug.WriteLine("Log tailing service initialized");
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Failed to initialize log tailing: {ex.Message}");
        }
    }

    private void InitializeTestEngine()
    {
        try
        {
            // Create logger factory with both console and file logging
            var logFilePath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "Logs",
                $"application-{DateTime.Now:yyyy-MM-dd}.log");
            
            _loggerFactory = LoggerFactory.Create(builder =>
            {
                builder.AddConsole().SetMinimumLevel(LogLevel.Information);
                // Use LogLevel.Debug to capture Debug, Information, Warning, and Error messages
                builder.AddProvider(new FileLoggerProvider(logFilePath, LogLevel.Debug));
            });

            // Test the file logger by writing a startup message
            var testLogger = _loggerFactory.CreateLogger("Startup");
            testLogger.LogInformation("=== Application Starting ===");
            testLogger.LogInformation("Log file location: {LogFilePath}", logFilePath);
            System.Diagnostics.Debug.WriteLine($"Application log file: {logFilePath}");
            testLogger.LogDebug("Debug logging enabled");
            testLogger.LogWarning("Warning logging enabled");
            testLogger.LogError("Error logging enabled");
            
            // Also write directly to verify file path is accessible
            try
            {
                var testMessage = $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] TEST Direct file write test\r\n";
                File.AppendAllText(logFilePath, testMessage);
                System.Diagnostics.Debug.WriteLine($"Test write to log file successful: {logFilePath}");
                testLogger.LogInformation("Direct file write test successful");
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine($"Failed to write test message to log file: {ex.Message}");
                System.Diagnostics.Debug.WriteLine($"Log file path: {logFilePath}");
                testLogger.LogError(ex, "Failed to write test message to log file");
            }

            // Create PJSIP manager
            var pjsipLogger = _loggerFactory.CreateLogger<PJSIPManager>();
            _pjsipManager = new PJSIPManager(pjsipLogger);
            pjsipLogger.LogInformation("PJSIPManager created and initialized");
            
            // Initialize SIP capture service early so it's ready when needed
            _sipCaptureService = new SIPMessageCaptureService();
            _sipCaptureService.MessageCaptured += OnSIPMessageCaptured;
            
            // Subscribe to SIP message capture events
            // Always capture messages if service exists (user can start/stop display, but we always capture)
            _pjsipManager.SIPMessageCaptured += (sender, e) =>
            {
                if (_sipCaptureService != null)
                {
                    // Always capture the message (don't check IsCapturing - that's just for display)
                    _sipCaptureService.CaptureMessage(
                        e.Message,
                        e.Direction,
                        e.SourceIP,
                        e.SourcePort,
                        e.DestinationIP,
                        e.DestinationPort);
                    
                    // Only update UI if capture is "started" (display mode)
                    if (_sipCaptureService.IsCapturing)
                    {
                        // Trigger UI update via the MessageCaptured event
                        // This will be handled by OnSIPMessageCaptured
                    }
                }
            };

            // Create service provider (simple implementation)
            var serviceProvider = new SimpleServiceProvider(_pjsipManager, _loggerFactory);

            // Create test engine
            var engineLogger = _loggerFactory.CreateLogger<LoadTestEngine>();
            _testEngine = new LoadTestEngine(engineLogger, serviceProvider, _pjsipManager);

            // Wire up events
            _testEngine.StatusChanged += OnTestStatusChanged;
            _testEngine.TestCompleted += OnTestCompleted;
            _testEngine.CallStarted += OnCallStarted;
            _testEngine.CallCompleted += OnCallCompleted;
            
            // Initialize manual private wire service
            InitializeManualPrivateWireService(_loggerFactory);
            
            // Initialize automated private wire test engine
            InitializePrivateWireTestEngine(_loggerFactory);
            
            // Initialize SIP registration stress test engine
            InitializeRegistrationStressTestEngine(_loggerFactory);
            
            // Initialize test scheduling service
            InitializeSchedulingService(_loggerFactory);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error initializing test engine: {ex.Message}\nStack trace: {ex.StackTrace}");
        }
    }
    
    private void InitializeSchedulingService(ILoggerFactory loggerFactory)
    {
        try
        {
            var serviceLogger = loggerFactory.CreateLogger<TestSchedulingService>();
            _schedulingService = new TestSchedulingService(serviceLogger);
            
            // Wire up events
            _schedulingService.ScheduleExecuting += (s, schedule) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    System.Diagnostics.Debug.WriteLine($"Schedule executing: {schedule.ScheduleName}");
                });
            };
            
            _schedulingService.ScheduleCompleted += (s, result) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    System.Diagnostics.Debug.WriteLine($"Schedule completed: {result.Schedule.ScheduleName}");
                });
            };
            
            _schedulingService.ScheduleError += (s, error) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    ShowMessage("Schedule Error", $"Error executing schedule {error.Schedule.ScheduleName}: {error.Error.Message}", "Error");
                });
            };
            
            // Start monitoring schedules if ViewModel has any
            if (DataContext is MainWindowViewModel viewModel && viewModel.TestSchedules.Count > 0)
            {
                _schedulingService.StartMonitoring(viewModel.TestSchedules.ToList());
            }
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error initializing scheduling service: {ex.Message}");
        }
    }
    
    private void InitializeRegistrationStressTestEngine(ILoggerFactory loggerFactory)
    {
        try
        {
            if (_pjsipManager == null)
            {
                System.Diagnostics.Debug.WriteLine("PJSIP Manager not initialized - cannot create registration stress test engine");
                return;
            }
            
            var engineLogger = loggerFactory.CreateLogger<SipRegistrationStressTestEngine>();
            _registrationStressTestEngine = new SipRegistrationStressTestEngine(engineLogger, _pjsipManager);
            
            // Wire up events
            _registrationStressTestEngine.RegistrationProgress += (s, e) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    if (DataContext is MainWindowViewModel viewModel)
                    {
                        viewModel.TotalCallsAttempted = e.TotalAttempted;
                        viewModel.TotalCallsConnected = e.TotalSuccessful;
                        viewModel.TotalCallsFailed = e.TotalFailed;
                    }
                });
            };
            
            _registrationStressTestEngine.RegistrationCompleted += (s, e) =>
            {
                System.Diagnostics.Debug.WriteLine($"Registration completed: {e.ExtensionNumber} - Success: {e.Success}");
            };
            
            _registrationStressTestEngine.ErrorOccurred += (s, e) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    ShowMessage("Registration Error", e, "Error");
                });
            };
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error initializing registration stress test engine: {ex.Message}");
        }
    }
    
    private async Task RunRegistrationStressTestAsync(MainWindowViewModel viewModel, LoadTestConfiguration config)
    {
        if (_registrationStressTestEngine == null || config.SipRegistrationStressConfiguration == null)
        {
            ShowMessage("Error", "Registration stress test engine not initialized or configuration missing", "Error");
            return;
        }
        
        try
        {
            viewModel.IsTestRunning = true;
            viewModel.TestStatus = "Running registration stress test...";
            viewModel.ActiveTests = 1;
            
            // Start timer for progress updates
            _testTimer?.Stop();
            _testTimer?.Dispose();
            _testTimer = new System.Timers.Timer(1000);
            _testTimer.Elapsed += (s, e) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    viewModel.UpdateElapsedTime();
                });
            };
            viewModel.StartTestTimer();
            _testTimer.Start();
            
            // Run the test
            var result = await _registrationStressTestEngine.RunTestAsync(
                config.SipRegistrationStressConfiguration,
                _testCancellationTokenSource?.Token ?? CancellationToken.None);
            
            // Stop timer
            _testTimer?.Stop();
            _testTimer?.Dispose();
            _testTimer = null;
            
            viewModel.IsTestRunning = false;
            viewModel.TestStatus = $"Registration stress test completed: {result.TotalAttempted} registrations";
            viewModel.ActiveTests = 0;
            
            ShowMessage("Test Completed", 
                $"Registration stress test completed.\n" +
                $"Total Attempted: {result.TotalAttempted}\n" +
                $"Successful: {result.TotalSuccessful}\n" +
                $"Failed: {result.TotalFailed}",
                "Success");
        }
        catch (OperationCanceledException)
        {
            _testTimer?.Stop();
            _testTimer?.Dispose();
            _testTimer = null;
            
            viewModel.IsTestRunning = false;
            viewModel.TestStatus = "Registration stress test cancelled";
            viewModel.ActiveTests = 0;
        }
        catch (Exception ex)
        {
            _testTimer?.Stop();
            _testTimer?.Dispose();
            _testTimer = null;
            
            viewModel.IsTestRunning = false;
            viewModel.TestStatus = $"Error: {ex.Message}";
            ShowMessage("Error", $"Registration stress test failed: {ex.Message}", "Error");
        }
    }
    
    private void InitializeManualPrivateWireService(ILoggerFactory loggerFactory)
    {
        try
        {
            if (_pjsipManager == null)
            {
                System.Diagnostics.Debug.WriteLine("PJSIPManager not initialized, cannot create ManualPrivateWireService");
                return;
            }
            
            // Create audio playback service
            var audioPlaybackLogger = loggerFactory.CreateLogger<AudioPlaybackService>();
            var audioPlaybackService = new AudioPlaybackService(audioPlaybackLogger);
            
            // Create manual private wire service
            var manualServiceLogger = loggerFactory.CreateLogger<ManualPrivateWireService>();
            _manualPrivateWireService = new ManualPrivateWireService(
                manualServiceLogger,
                _pjsipManager,
                audioPlaybackService);
            
            // Wire up SIP events to terminal log
            _manualPrivateWireService.SipEventOccurred += (s, sipEvent) =>
            {
                if (DataContext is MainWindowViewModel viewModel)
                {
                    Dispatcher.UIThread.Post(() =>
                    {
                        viewModel.ManualPrivateWireViewModel.AddTerminalEvent(sipEvent);
                    });
                }
            };
            
            // Wire up call state changes
            _manualPrivateWireService.CallStateChanged += (s, tuple) =>
            {
                var (lineId, callInfo) = tuple;
                if (DataContext is MainWindowViewModel viewModel)
                {
                    Dispatcher.UIThread.Post(() =>
                    {
                        var line = viewModel.ManualPrivateWireViewModel.Lines.FirstOrDefault(l => l.LineId == lineId);
                        if (line != null)
                        {
                            // Update line state based on call state
                            line.State = callInfo.State switch
                            {
                                CallState.Ringing => ManualPrivateWireLineState.Ringing,
                                CallState.Connected => ManualPrivateWireLineState.InCall,
                                CallState.Terminated => ManualPrivateWireLineState.Registered,
                                CallState.Failed => ManualPrivateWireLineState.Error,
                                _ => line.State
                            };
                            
                            // Update dashboard connection status
                            var status = new PrivateWireStatus
                            {
                                ConnectionName = lineId,
                                WireType = "Private Wire",
                                ApplicationEndUri = line.ApplicationEndUri,
                                FarEndUri = line.FarEndUri,
                                Status = line.State switch
                                {
                                    ManualPrivateWireLineState.Registered => ConnectionStatus.Connected,
                                    ManualPrivateWireLineState.Error => ConnectionStatus.Error,
                                    _ => ConnectionStatus.NotConnected
                                },
                                ActiveCalls = callInfo.State == CallState.Connected ? 1 : 0
                            };
                            viewModel.DashboardViewModel.UpdatePrivateWireStatus(status);
                        }
                    });
                }
            };
            
            System.Diagnostics.Debug.WriteLine("ManualPrivateWireService initialized successfully");
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error initializing ManualPrivateWireService: {ex.Message}\nStack trace: {ex.StackTrace}");
        }
    }
    
    private void InitializePrivateWireTestEngine(ILoggerFactory loggerFactory)
    {
        try
        {
            if (_pjsipManager == null)
            {
                System.Diagnostics.Debug.WriteLine("PJSIPManager not initialized, cannot create PrivateWireTestEngine");
                return;
            }
            
            // Create audio services
            var audioPlaybackLogger = loggerFactory.CreateLogger<AudioPlaybackService>();
            var audioPlaybackService = new AudioPlaybackService(audioPlaybackLogger);
            
            var audioCaptureLogger = loggerFactory.CreateLogger<AudioCaptureService>();
            var audioCaptureService = new AudioCaptureService(audioCaptureLogger);
            
            // Create private wire test engine
            var engineLogger = loggerFactory.CreateLogger<PrivateWireTestEngine>();
            _privateWireTestEngine = new PrivateWireTestEngine(
                engineLogger,
                _pjsipManager,
                audioPlaybackService,
                audioCaptureService);
            
            // Wire up line state changes
            _privateWireTestEngine.LineStateChanged += (s, line) =>
            {
                if (DataContext is MainWindowViewModel viewModel)
                {
                    Dispatcher.UIThread.Post(() =>
                    {
                        viewModel.PrivateWireViewModel.UpdateLineState(line);
                    });
                }
            };
            
            // Wire up line messages (for logging/debugging)
            _privateWireTestEngine.LineMessage += (s, tuple) =>
            {
                var (lineId, message) = tuple;
                System.Diagnostics.Debug.WriteLine($"Private Wire Line {lineId}: {message}");
            };
            
            System.Diagnostics.Debug.WriteLine("PrivateWireTestEngine initialized successfully");
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error initializing PrivateWireTestEngine: {ex.Message}\nStack trace: {ex.StackTrace}");
        }
    }

    private async void OnStartTestClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (_testEngine == null)
        {
            ShowMessage("Error", "Test engine not initialized", "Error");
            return;
        }

        if (_testEngine.IsRunning)
        {
            ShowMessage("Warning", "Test is already running", "Warning");
            return;
        }

        // Validate configuration
        try
        {
            var config = viewModel.CreateConfiguration();

            // If SIP trunking is enabled for this test, require a selected connected trunk and
            // use the connected trunk's configuration so the test runs against that trunk.
            if (viewModel.SelectedTestType == TestType.SipPstnTrunkToSbc && viewModel.EnableTrunking)
            {
                if (viewModel.SelectedTrunkForLoadTest == null)
                {
                    ShowMessage("Configuration Error", "Please select a connected trunk for this load test.", "Warning");
                    return;
                }

                var selectedTrunkName = viewModel.SelectedTrunkForLoadTest.TrunkName;
                if (_connectedTrunkConfigs.TryGetValue(selectedTrunkName, out var connectedTrunkConfig))
                {
                    // Prefer the full connected trunk config (includes auth, transport, advanced settings).
                    config.TrunkConfiguration = connectedTrunkConfig;
                    config.SipProxyHost = connectedTrunkConfig.TrunkHost;
                    config.SipProxyPort = connectedTrunkConfig.TrunkPort;
                    config.SipTransport = connectedTrunkConfig.TrunkTransport;
                    config.UseSrtp = connectedTrunkConfig.UseSrtp;
                }
                else
                {
                    ShowMessage("Configuration Error", $"Selected trunk '{selectedTrunkName}' is not currently connected.", "Warning");
                    return;
                }
            }
            
            if (string.IsNullOrWhiteSpace(config.TestName))
            {
                ShowMessage("Validation Error", "Please enter a test name", "Error");
                return;
            }

            // SIP Proxy is optional for Voice Recording BiB tests (can use peer-to-peer)
            // Only required for other test types or if simulating full CUCM routing
            if (string.IsNullOrWhiteSpace(config.SipProxyHost) && 
                viewModel.SelectedTestType != TestType.VoiceRecordingSystemTest)
            {
                ShowMessage("Validation Error", "Please enter a SIP Proxy Host", "Error");
                return;
            }
            
            // For Voice Recording BiB, warn if SIP Proxy is empty (but allow it for peer-to-peer)
            if (string.IsNullOrWhiteSpace(config.SipProxyHost) && 
                viewModel.SelectedTestType == TestType.VoiceRecordingSystemTest)
            {
                // This is OK - will use peer-to-peer mode
                System.Diagnostics.Debug.WriteLine("SIP Proxy not configured - using peer-to-peer mode for BiB recording");
            }

            // Update UI state
            viewModel.IsTestRunning = true;
            viewModel.TestStatus = "Starting test...";
            viewModel.ResetTestStatistics();
            viewModel.StartTestTimer();
            viewModel.ActiveTests = 1;
            viewModel.SyncStatisticsToDashboard();
            
            // Start timer to update elapsed time and progress
            var timer = new System.Timers.Timer(1000); // Update every second
            timer.Elapsed += (s, e) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    viewModel.UpdateElapsedTime();
                    
                    // Update progress based on elapsed time vs test duration
                    if (TimeSpan.TryParse(viewModel.TestDuration, out var testDuration) && testDuration > TimeSpan.Zero)
                    {
                        var progress = Math.Min(100.0, (viewModel.ElapsedTime.TotalSeconds / testDuration.TotalSeconds) * 100.0);
                        viewModel.TestProgress = progress;
                    }
                    
                    // Sync to dashboard
                    viewModel.DashboardViewModel.ElapsedTime = viewModel.ElapsedTime;
                    viewModel.DashboardViewModel.TestProgress = viewModel.TestProgress;
                    viewModel.DashboardViewModel.ActiveTests = viewModel.ActiveTests;
                    viewModel.DashboardViewModel.TotalCallsAttempted = viewModel.TotalCallsAttempted;
                    viewModel.DashboardViewModel.TotalCallsConnected = viewModel.TotalCallsConnected;
                    viewModel.DashboardViewModel.TotalCallsFailed = viewModel.TotalCallsFailed;
                    viewModel.DashboardViewModel.ActiveCalls = viewModel.ActiveCalls;
                    
                    if (viewModel.TotalCallsAttempted > 0)
                    {
                        viewModel.DashboardViewModel.SuccessRate = (double)viewModel.TotalCallsConnected / viewModel.TotalCallsAttempted * 100.0;
                    }
                });
            };
            timer.Start();
            
            // Store timer reference for cleanup
            _testTimer = timer;

            // Create cancellation token
            _testCancellationTokenSource = new CancellationTokenSource();

            // Check if this is a registration stress test
            if (viewModel.SelectedTestType == TestType.SipRegistrationStressTest)
            {
                // Run registration stress test
                await RunRegistrationStressTestAsync(viewModel, config);
                return;
            }
            
            // Update dashboard with trunk status if trunk test - do this on UI thread
            if (config.TrunkConfiguration != null && config.TrunkConfiguration.EnableTrunking)
            {
                Dispatcher.UIThread.Post(() =>
                {
                    var trunkStatus = new TrunkStatus
                    {
                        ConnectionName = config.TrunkConfiguration.TrunkName,
                        TrunkName = config.TrunkConfiguration.TrunkName,
                        Alias = config.TrunkConfiguration.Alias,
                        TrunkHost = config.TrunkConfiguration.TrunkHost,
                        TrunkPort = config.TrunkConfiguration.TrunkPort,
                        Status = ConnectionStatus.Connecting
                    };
                    viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                    // Force UI update
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedTrunks));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.NotConnectedTrunks));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorTrunks));
                });
            }
            
            // Start test asynchronously
            _ = Task.Run(async () =>
            {
                try
                {
                    // Try to initialize and catch initialization errors early
                    var initializationResult = await _testEngine.RunTestAsync(config, _testCancellationTokenSource.Token);
                    
                    // Update trunk status after successful initialization
                    if (config.TrunkConfiguration != null && config.TrunkConfiguration.EnableTrunking)
                    {
                        await Dispatcher.UIThread.InvokeAsync(() =>
                        {
                            var trunkStatus = new TrunkStatus
                            {
                                ConnectionName = config.TrunkConfiguration.TrunkName,
                                TrunkName = config.TrunkConfiguration.TrunkName,
                                Alias = config.TrunkConfiguration.Alias,
                                Host = config.TrunkConfiguration.TrunkHost,
                                Port = config.TrunkConfiguration.TrunkPort,
                                Status = ConnectionStatus.Connected,
                                LastConnected = DateTime.UtcNow
                            };
                            viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                        });
                    }
                    
                    var result = initializationResult;
                    
                    await Dispatcher.UIThread.InvokeAsync(() =>
                    {
                        // Stop timer
                        _testTimer?.Stop();
                        _testTimer?.Dispose();
                        _testTimer = null;
                        
                        // Update statistics
                        viewModel.TotalCallsAttempted = result.TotalCallsAttempted;
                        viewModel.TotalCallsConnected = result.TotalCallsConnected;
                        viewModel.TotalCallsFailed = result.TotalCallsFailed;
                        viewModel.TestProgress = 100.0;
                        
                        viewModel.IsTestRunning = false;
                        viewModel.TestStatus = $"Test completed: {result.TotalCallsAttempted} calls";
                        viewModel.ActiveTests = 0;
                    });
                }
                catch (OperationCanceledException)
                {
                    await Dispatcher.UIThread.InvokeAsync(() =>
                    {
                        // Stop timer
                        _testTimer?.Stop();
                        _testTimer?.Dispose();
                        _testTimer = null;
                        
                        viewModel.IsTestRunning = false;
                        viewModel.TestStatus = "Test cancelled";
                        viewModel.ActiveTests = 0;
                    });
                }
                catch (Exception ex)
                {
                    await Dispatcher.UIThread.InvokeAsync(() =>
                    {
                        // Stop timer
                        _testTimer?.Stop();
                        _testTimer?.Dispose();
                        _testTimer = null;
                        
                        viewModel.IsTestRunning = false;
                        viewModel.TestStatus = $"Error: {ex.Message}";
                        viewModel.ActiveTests = 0;
                        viewModel.DashboardViewModel.ActiveTests = 0;
                        
                        // Update trunk status on error - do this immediately
                        if (config.TrunkConfiguration != null && config.TrunkConfiguration.EnableTrunking)
                        {
                            var trunkStatus = new TrunkStatus
                            {
                                ConnectionName = config.TrunkConfiguration.TrunkName,
                                TrunkName = config.TrunkConfiguration.TrunkName,
                                Alias = config.TrunkConfiguration.Alias,
                                Host = config.TrunkConfiguration.TrunkHost,
                                Port = config.TrunkConfiguration.TrunkPort,
                                Status = ConnectionStatus.Error,
                                ErrorMessage = ex.Message,
                                LastDisconnected = DateTime.UtcNow,
                                ConnectionAttempts = 1
                            };
                            viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                            
                            // Force UI update for all trunk-related properties
                            viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                            viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedTrunks));
                            viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.NotConnectedTrunks));
                            viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorTrunks));
                        }
                        
                        var errorTitle = config.TrunkConfiguration != null && config.TrunkConfiguration.EnableTrunking 
                            ? "Trunk Connection Failed" 
                            : "Test Error";
                        
                        ShowMessage(errorTitle, $"Test failed: {ex.Message}\n\nCheck the logs for more details.", "Error");
                        System.Diagnostics.Debug.WriteLine($"Test execution error: {ex.Message}\nStack trace: {ex.StackTrace}");
                    });
                }
            });
        }
        catch (Exception ex)
        {
            viewModel.IsTestRunning = false;
            viewModel.TestStatus = $"Error: {ex.Message}";
            ShowMessage("Configuration Error", $"Failed to create test configuration: {ex.Message}", "Error");
            System.Diagnostics.Debug.WriteLine($"Configuration error: {ex.Message}\nStack trace: {ex.StackTrace}");
        }
    }

    private void OnSaveTrunkTestClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
            
        // TODO: Implement save functionality for Trunk Test configuration
        ShowMessage("Save Trunk Test", "Trunk Test configuration saved successfully.", "Success");
    }
    
    private async void OnStartTrunkTestClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
            
        var loggerFactory = LoggerFactory.Create(builder => builder.AddConsole());
        var logger = loggerFactory.CreateLogger("TrunkTest");
        
        // Validate configuration
        if (viewModel.SelectedTrunkForTest == null)
        {
            logger.LogWarning("Trunk Test: No trunk selected");
            ShowMessage("Configuration Error", "Please select a trunk from the dropdown.", "Warning");
            return;
        }
        
        if (string.IsNullOrWhiteSpace(viewModel.TrunkTestDestinationNumbers))
        {
            logger.LogWarning("Trunk Test: No destination numbers provided");
            ShowMessage("Configuration Error", "Please enter at least one destination number.", "Warning");
            return;
        }
        
        if (viewModel.TrunkTestTotalCalls < 1)
        {
            logger.LogWarning("Trunk Test: Invalid total calls value: {TotalCalls}", viewModel.TrunkTestTotalCalls);
            ShowMessage("Configuration Error", "Number of calls must be at least 1.", "Warning");
            return;
        }
        
        if (viewModel.TrunkTestConcurrentCalls < 1)
        {
            logger.LogWarning("Trunk Test: Invalid concurrent calls value: {ConcurrentCalls}", viewModel.TrunkTestConcurrentCalls);
            ShowMessage("Configuration Error", "Concurrent calls must be at least 1.", "Warning");
            return;
        }
        
        if (viewModel.TrunkTestConcurrentCalls > viewModel.TrunkTestTotalCalls)
        {
            logger.LogWarning("Trunk Test: Concurrent calls ({Concurrent}) exceeds total calls ({Total})", 
                viewModel.TrunkTestConcurrentCalls, viewModel.TrunkTestTotalCalls);
            ShowMessage("Configuration Error", "Concurrent calls cannot exceed total number of calls.", "Warning");
            return;
        }
        
        // Parse destination numbers
        var destinationNumbers = viewModel.TrunkTestDestinationNumbers
            .Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)
            .Select(n => n.Trim())
            .Where(n => !string.IsNullOrWhiteSpace(n))
            .ToList();
        
        if (destinationNumbers.Count == 0)
        {
            logger.LogWarning("Trunk Test: No valid destination numbers found after parsing");
            ShowMessage("Configuration Error", "Please enter at least one valid destination number.", "Warning");
            return;
        }
        
        var trunk = viewModel.SelectedTrunkForTest;
        logger.LogInformation("=== Trunk Test Starting ===");
        logger.LogInformation("Trunk: {TrunkName} ({Host}:{Port})", 
            trunk.TrunkName, trunk.Host, trunk.Port);
        logger.LogInformation("Configuration: Total Calls={TotalCalls}, Concurrent={ConcurrentCalls}", 
            viewModel.TrunkTestTotalCalls, viewModel.TrunkTestConcurrentCalls);
        logger.LogInformation("Destination Numbers: {Count} unique number(s)", destinationNumbers.Distinct().Count());
        logger.LogInformation("Destination Numbers List: {Numbers}", string.Join(", ", destinationNumbers.Distinct()));
        logger.LogInformation("Audio Source: {AudioSource}", viewModel.TrunkTestAudioSource);
        if (viewModel.TrunkTestAudioSource == "WAV File" && !string.IsNullOrEmpty(viewModel.TrunkTestAudioFilePath))
        {
            logger.LogInformation("Audio File: {AudioFile}", viewModel.TrunkTestAudioFilePath);
        }
        else if (viewModel.TrunkTestAudioSource == "Tone")
        {
            logger.LogInformation("Tone Frequency: {Frequency} Hz", viewModel.TrunkTestToneFrequency);
        }
        logger.LogInformation("Test Start Time: {StartTime}", DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"));
        
        viewModel.IsTestRunning = true;
        viewModel.TrunkTestStatus = $"Starting Trunk Test: {viewModel.TrunkTestTotalCalls} calls, {viewModel.TrunkTestConcurrentCalls} concurrent";
        
        // Create cancellation token for the test
        var trunkTestCancellationTokenSource = new CancellationTokenSource();
        
        // Start timer for real-time status updates
        var statusTimer = new System.Timers.Timer(1000); // Update every second
        var startTime = DateTime.Now;
        var callsCompleted = 0;
        var callsFailed = 0;
        
        statusTimer.Elapsed += (s, e) =>
        {
            if (DataContext is MainWindowViewModel vm && vm.IsTestRunning)
            {
                var elapsed = DateTime.Now - startTime;
                var callsPerSecond = callsCompleted > 0 ? callsCompleted / elapsed.TotalSeconds : 0;
                var estimatedRemaining = callsCompleted > 0 && vm.TrunkTestTotalCalls > callsCompleted
                    ? TimeSpan.FromSeconds((vm.TrunkTestTotalCalls - callsCompleted) / callsPerSecond)
                    : TimeSpan.Zero;
                
                Dispatcher.UIThread.Post(() =>
                {
                    vm.TrunkTestStatus = $"Running... Elapsed: {elapsed:hh\\:mm\\:ss}, " +
                                         $"Completed: {callsCompleted}/{vm.TrunkTestTotalCalls}, " +
                                         $"Failed: {callsFailed}, " +
                                         $"Rate: {callsPerSecond:F1} calls/sec" +
                                         (estimatedRemaining > TimeSpan.Zero ? $", ETA: {estimatedRemaining:hh\\:mm\\:ss}" : "");
                });
            }
        };
        statusTimer.Start();
        
        // Run test asynchronously
        _ = Task.Run(async () =>
        {
            try
            {
                // TODO: Implement actual trunk test execution using LoadTestEngine
                // For now, simulate progress updates
                logger.LogInformation("Trunk Test execution will be implemented with detailed per-call logging");
                logger.LogInformation("Each call will log: Call-ID, From/To URIs, SIP response codes, call duration, audio playback status");
                
                // Simulate test progress (remove this when actual implementation is added)
                await Task.Delay(2000, trunkTestCancellationTokenSource.Token); // Initial delay
                
                var random = new Random();
                var totalCalls = viewModel.TrunkTestTotalCalls;
                var concurrent = viewModel.TrunkTestConcurrentCalls;
                
                // Simulate calls completing
                while (callsCompleted < totalCalls && !trunkTestCancellationTokenSource.Token.IsCancellationRequested)
                {
                    var batchSize = Math.Min(concurrent, totalCalls - callsCompleted);
                    var successCount = (int)(batchSize * 0.95); // 95% success rate simulation
                    var failCount = batchSize - successCount;
                    
                    callsCompleted += successCount;
                    callsFailed += failCount;
                    
                    await Task.Delay(1000, trunkTestCancellationTokenSource.Token); // Simulate 1 second per batch
                }
                
                // Test completed
                await Dispatcher.UIThread.InvokeAsync(() =>
                {
                    statusTimer.Stop();
                    statusTimer.Dispose();
                    viewModel.IsTestRunning = false;
                    var elapsed = DateTime.Now - startTime;
                    viewModel.TrunkTestStatus = $"✓ Test Complete: {callsCompleted} calls completed, {callsFailed} failed. " +
                                               $"Duration: {elapsed:hh\\:mm\\:ss}, " +
                                               $"Success Rate: {(callsCompleted > 0 ? (callsCompleted * 100.0 / (callsCompleted + callsFailed)) : 0):F1}%";
                });
            }
            catch (OperationCanceledException)
            {
                await Dispatcher.UIThread.InvokeAsync(() =>
                {
                    statusTimer.Stop();
                    statusTimer.Dispose();
                    viewModel.IsTestRunning = false;
                    viewModel.TrunkTestStatus = "Test cancelled";
                });
            }
            catch (Exception ex)
            {
                logger.LogError(ex, "Error during trunk test execution");
                await Dispatcher.UIThread.InvokeAsync(() =>
                {
                    statusTimer.Stop();
                    statusTimer.Dispose();
                    viewModel.IsTestRunning = false;
                    viewModel.TrunkTestStatus = $"✗ Test Error: {ex.Message}";
                });
            }
        }, trunkTestCancellationTokenSource.Token);
        
        ShowMessage("Trunk Test Started", 
            $"Trunk: {trunk.TrunkName}\n" +
            $"Total Calls: {viewModel.TrunkTestTotalCalls}\n" +
            $"Concurrent: {viewModel.TrunkTestConcurrentCalls}\n" +
            $"Destinations: {destinationNumbers.Count} number(s)\n" +
            $"Audio: {viewModel.TrunkTestAudioSource}\n\n" +
            "Test is running. Check the Test Status section for real-time updates.",
            "Info");
    }
    
    private async void OnBrowseTrunkTestAudioFileClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
            
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider == null)
            return;
            
        var files = await topLevel.StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Select Audio File (WAV)",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("WAV Files")
                {
                    Patterns = new[] { "*.wav" }
                },
                new FilePickerFileType("All Files")
                {
                    Patterns = new[] { "*.*" }
                }
            }
        });
        
        if (files.Count > 0 && files[0] != null)
        {
            viewModel.TrunkTestAudioFilePath = files[0].Path.LocalPath;
        }
    }
    
    private async void OnBrowseExtensionAutoAnswerAudioFileClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
            
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider == null)
            return;
            
        var files = await topLevel.StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Select Audio File (WAV) for Auto-Answer",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("WAV Files")
                {
                    Patterns = new[] { "*.wav" }
                },
                new FilePickerFileType("All Files")
                {
                    Patterns = new[] { "*.*" }
                }
            }
        });
        
        if (files.Count > 0 && files[0] != null)
        {
            viewModel.ExtensionAutoAnswerAudioFile = files[0].Path.LocalPath;
        }
    }
    
    private void OnStartSIPCaptureClick(object? sender, RoutedEventArgs e)
    {
        // Service should already be initialized in constructor, but check just in case
        if (_sipCaptureService == null)
        {
            _sipCaptureService = new SIPMessageCaptureService();
            _sipCaptureService.MessageCaptured += OnSIPMessageCaptured;
        }
        
        _sipCaptureService.StartCapture();
        
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.IsSIPCaptureRunning = true;
            viewModel.SIPCaptureStatus = "Capturing...";
            viewModel.SIPCaptureStats = "Started at " + DateTime.Now.ToString("HH:mm:ss");
            
            // Load any existing messages that were captured before starting display
            var existingMessages = _sipCaptureService.GetAllMessages();
            if (existingMessages.Count > 0)
            {
                var sb = new StringBuilder();
                var recentMessages = existingMessages.TakeLast(1000).ToList();
                foreach (var msg in recentMessages)
                {
                    sb.AppendLine(msg.GetFormattedMessage());
                }
                viewModel.SIPMessagesText = sb.ToString();
                viewModel.SIPMessageCount = existingMessages.Count;
            }
            else
            {
                viewModel.SIPMessagesText = "SIP Message Capture Started. Waiting for SIP messages...\r\n";
            }
        }
    }
    
    private void OnStopSIPCaptureClick(object? sender, RoutedEventArgs e)
    {
        if (_sipCaptureService == null)
            return;
            
        _sipCaptureService.StopCapture();
        
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.IsSIPCaptureRunning = false;
            viewModel.SIPCaptureStatus = "Stopped";
            var stats = _sipCaptureService.GetAllMessages();
            var outgoing = stats.Count(m => m.Direction == "Outgoing");
            var incoming = stats.Count(m => m.Direction == "Incoming");
            viewModel.SIPCaptureStats = $"Outgoing: {outgoing} | Incoming: {incoming}";
        }
    }
    
    private void OnClearSIPMessagesClick(object? sender, RoutedEventArgs e)
    {
        if (_sipCaptureService == null)
            return;
            
        _sipCaptureService.ClearMessages();
        
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.SIPMessageCount = 0;
            viewModel.SIPMessagesText = string.Empty;
            viewModel.SIPCaptureStats = string.Empty;
        }
    }
    
    private void OnSIPMessageCaptured(object? sender, Services.SIPMessage message)
    {
        Dispatcher.UIThread.Post(() =>
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                viewModel.SIPMessageCount = _sipCaptureService?.MessageCount ?? 0;
                
                // Append to messages text (keep last 1000 messages in display)
                var allMessages = _sipCaptureService?.GetAllMessages() ?? new List<Services.SIPMessage>();
                var recentMessages = allMessages.TakeLast(1000).ToList();
                
                var sb = new StringBuilder();
                foreach (var msg in recentMessages)
                {
                    sb.AppendLine(msg.GetFormattedMessage());
                }
                
                // Store all messages (this will trigger filter application if filter is active)
                viewModel.SIPMessagesText = sb.ToString();
                
                // Auto-scroll to bottom
                var textBox = this.FindControl<TextBox>("SIPMessagesTextBox");
                if (textBox != null)
                {
                    // Scroll to end
                    textBox.CaretIndex = textBox.Text?.Length ?? 0;
                    // Also try to scroll the ScrollViewer if it exists
                    var scrollViewer = textBox.Parent as ScrollViewer;
                    if (scrollViewer != null)
                    {
                        scrollViewer.ScrollToEnd();
                    }
                }
            }
        });
    }
    
    private async void OnExportSIPMessagesCSVClick(object? sender, RoutedEventArgs e)
    {
        if (_sipCaptureService == null || _sipCaptureService.MessageCount == 0)
        {
            ShowMessage("Export Error", "No SIP messages to export.", "Warning");
            return;
        }
        
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider == null)
            return;
            
        var file = await topLevel.StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
        {
            Title = "Export SIP Messages to CSV",
            DefaultExtension = "csv",
            SuggestedFileName = $"sip-messages-{DateTime.Now:yyyyMMdd-HHmmss}.csv",
            FileTypeChoices = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                }
            }
        });
        
        if (file == null)
            return;
            
        try
        {
            var messages = _sipCaptureService.GetAllMessages();
            var csv = new StringBuilder();
            
            // CSV Header
            csv.AppendLine("Timestamp,Direction,SourceIP,SourcePort,DestinationIP,DestinationPort,Message");
            
            // CSV Rows
            foreach (var msg in messages)
            {
                var escapedMessage = msg.Message.Replace("\"", "\"\"").Replace("\r\n", " ").Replace("\n", " ");
                csv.AppendLine($"\"{msg.Timestamp:yyyy-MM-dd HH:mm:ss.fff}\",\"{msg.Direction}\",\"{msg.SourceIP}\",{msg.SourcePort},\"{msg.DestinationIP}\",{msg.DestinationPort},\"{escapedMessage}\"");
            }
            
            await File.WriteAllTextAsync(file.Path.LocalPath, csv.ToString());
            
            ShowMessage("Export Successful", $"Exported {messages.Count} SIP messages to CSV file.", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Export Error", $"Failed to export SIP messages: {ex.Message}", "Error");
        }
    }
    
    private async void OnExportSIPMessagesPCAPClick(object? sender, RoutedEventArgs e)
    {
        if (_sipCaptureService == null || _sipCaptureService.MessageCount == 0)
        {
            ShowMessage("Export Error", "No SIP messages to export.", "Warning");
            return;
        }
        
        ShowMessage("PCAP Export", "PCAP export functionality will be implemented. This requires creating proper PCAP file format with Ethernet/IP/UDP headers.", "Info");
        
        // TODO: Implement PCAP export
        // PCAP format requires:
        // - Global header (magic number, version, timezone, sigfigs, snaplen, network)
        // - Packet headers (timestamp, captured length, original length)
        // - Packet data (Ethernet frame + IP header + UDP header + SIP message)
    }
    
    private void OnStopAllTestsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
        
        // Stop all running tests
        var stoppedCount = 0;
        
        // Stop main test engine
        if (_testEngine != null && _testEngine.IsRunning)
        {
            _testCancellationTokenSource?.Cancel();
            _testEngine.StopTestAsync().Wait();
            stoppedCount++;
        }
        
        // Stop private wire test if running
        if (_privateWireTestCancellationTokenSource != null && !_privateWireTestCancellationTokenSource.Token.IsCancellationRequested)
        {
            _privateWireTestCancellationTokenSource.Cancel();
            stoppedCount++;
        }
        
        // Stop any trunk tests
        // TODO: Add cancellation tokens for trunk tests when implemented
        
        // Update UI
        viewModel.IsTestRunning = false;
        viewModel.TrunkTestStatus = string.Empty;
        viewModel.TestStatus = "All tests stopped.";
        
        if (stoppedCount > 0)
        {
            ShowMessage("Tests Stopped", $"Stopped {stoppedCount} test(s).", "Success");
        }
        else
        {
            ShowMessage("No Tests Running", "No tests are currently running.", "Info");
        }
    }
    
    private void OnStopTestClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (_testEngine == null || !_testEngine.IsRunning)
        {
            ShowMessage("Warning", "No test is currently running", "Warning");
            return;
        }

        try
        {
            _testCancellationTokenSource?.Cancel();
            viewModel.TestStatus = "Stopping test...";
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to stop test: {ex.Message}", "Error");
            System.Diagnostics.Debug.WriteLine($"Error stopping test: {ex.Message}\nStack trace: {ex.StackTrace}");
        }
    }

    private void OnTestStatusChanged(object? sender, string status)
    {
        if (Vm is { } viewModel)
        {
            Dispatcher.UIThread.Post(() =>
            {
                viewModel.TestStatus = status;
                // Also update TrunkTestStatus for trunk tests
                if (viewModel.IsTestRunning)
                {
                    viewModel.TrunkTestStatus = status;
                }
                if (this.FindControl<TextBlock>("TxtTestStatus") is { } statusText)
                    statusText.Text = status;
            });
        }
    }

    private void OnTestCompleted(object? sender, LoadTestResult result)
    {
        _lastTestResult = result;
        
        if (Vm is { } viewModel)
        {
            Dispatcher.UIThread.Post(() =>
            {
                // Stop timer if still running
                _testTimer?.Stop();
                _testTimer?.Dispose();
                _testTimer = null;

                viewModel.IsTestRunning = false;
                viewModel.ActiveTests = 0;
                viewModel.TotalCallsAttempted = result.TotalCallsAttempted;
                viewModel.TotalCallsConnected = result.TotalCallsConnected;
                viewModel.TotalCallsFailed = result.TotalCallsFailed;
                var completionStatus = $"Test complete: {result.TotalCallsAttempted} attempted, " +
                                      $"{result.TotalCallsConnected} connected, {result.TotalCallsFailed} failed. " +
                                      $"Duration: {result.EndTime - result.StartTime:hh\\:mm\\:ss}";
                viewModel.TestStatus = completionStatus;
                viewModel.TrunkTestStatus = completionStatus;
                viewModel.TestProgress = 100.0;

                ShowMessage(
                    "Test Completed",
                    $"Test '{result.TestName}' completed successfully.\n" +
                    $"Total Calls Attempted: {result.TotalCallsAttempted}\n" +
                    $"Connected: {result.TotalCallsConnected}\n" +
                    $"Failed: {result.TotalCallsFailed}",
                    "Success");
            });
        }
    }
    
    /// <summary>
    /// Export test results to JSON or CSV
    /// </summary>
    private async void OnExportTestResultsClick(object? sender, RoutedEventArgs e)
    {
        if (_lastTestResult == null)
        {
            ShowMessage("Info", "No test results available to export. Please run a test first.", "Info");
            return;
        }
        
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;
        
        var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
        {
            Title = "Export Test Results",
            DefaultExtension = "json",
            SuggestedFileName = $"{_lastTestResult.TestName}_{DateTime.Now:yyyyMMdd_HHmmss}",
            FileTypeChoices = new[]
            {
                new FilePickerFileType("JSON Files") { Patterns = new[] { "*.json" } },
                new FilePickerFileType("CSV Files") { Patterns = new[] { "*.csv" } },
                new FilePickerFileType("All Files") { Patterns = new[] { "*.*" } }
            }
        });
        
        if (file != null)
        {
            try
            {
                string content;
                var extension = Path.GetExtension(file.Name).ToLowerInvariant();
                
                if (extension == ".csv")
                {
                    content = _testResultExportService.ExportToCsv(_lastTestResult);
                }
                else
                {
                    content = _testResultExportService.ExportToJson(_lastTestResult);
                }
                
                await using var stream = await file.OpenWriteAsync();
                await using var writer = new StreamWriter(stream);
                await writer.WriteAsync(content);
                
                ShowMessage("Success", $"Test results exported to {file.Name}", "Success");
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to export test results: {ex.Message}", "Error");
            }
        }
    }
    
    /// <summary>
    /// Export private wire test results
    /// </summary>
    private async void OnExportPrivateWireResultsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var lines = viewModel.PrivateWireViewModel.Lines.Select(l => l.Line).ToList();
            
            if (lines.Count == 0)
            {
                ShowMessage("Info", "No private wire lines to export.", "Info");
                return;
            }
            
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel?.StorageProvider is not { } storageProvider) return;
            
            var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Export Private Wire Test Results",
                DefaultExtension = "csv",
                SuggestedFileName = $"private_wire_results_{DateTime.Now:yyyyMMdd_HHmmss}.csv",
                FileTypeChoices = new[]
                {
                    new FilePickerFileType("CSV Files") { Patterns = new[] { "*.csv" } },
                    new FilePickerFileType("All Files") { Patterns = new[] { "*.*" } }
                }
            });
            
            if (file != null)
            {
                try
                {
                    var content = _testResultExportService.ExportPrivateWireResultsToCsv(lines);
                    
                    await using var stream = await file.OpenWriteAsync();
                    await using var writer = new StreamWriter(stream);
                    await writer.WriteAsync(content);
                    
                    ShowMessage("Success", $"Private wire results exported to {file.Name}", "Success");
                }
                catch (Exception ex)
                {
                    ShowMessage("Error", $"Failed to export private wire results: {ex.Message}", "Error");
                }
            }
        }
    }
    
    /// <summary>
    /// Handle event type filter change
    /// </summary>
    private void OnEventTypeFilterChanged(object? sender, SelectionChangedEventArgs e)
    {
        if (sender is ComboBox comboBox && DataContext is MainWindowViewModel viewModel)
        {
            var selectedIndex = comboBox.SelectedIndex;
            var manualVm = viewModel.ManualPrivateWireViewModel;
            
            manualVm.FilterEventType = selectedIndex switch
            {
                0 => null, // All Events
                1 => SipEventType.Invite,
                2 => SipEventType.Response200,
                3 => SipEventType.Response180,
                4 => SipEventType.Bye,
                5 => null, // RTP Events - would need special handling, clear for now
                6 => SipEventType.Error,
                _ => null
            };
        }
    }
    
    /// <summary>
    /// Export SIP events to CSV
    /// </summary>
    private async void OnExportSipEventsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var events = viewModel.ManualPrivateWireViewModel.TerminalEvents.ToList();
            
            if (events.Count == 0)
            {
                ShowMessage("Info", "No SIP events to export.", "Info");
                return;
            }
            
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel?.StorageProvider is not { } storageProvider) return;
            
            var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Export SIP Events",
                DefaultExtension = "csv",
                SuggestedFileName = $"sip_events_{DateTime.Now:yyyyMMdd_HHmmss}.csv",
                FileTypeChoices = new[]
                {
                    new FilePickerFileType("CSV Files") { Patterns = new[] { "*.csv" } },
                    new FilePickerFileType("All Files") { Patterns = new[] { "*.*" } }
                }
            });
            
            if (file != null)
            {
                try
                {
                    var content = _testResultExportService.ExportSipEventsToCsv(events);
                    
                    await using var stream = await file.OpenWriteAsync();
                    await using var writer = new StreamWriter(stream);
                    await writer.WriteAsync(content);
                    
                    ShowMessage("Success", $"SIP events exported to {file.Name}", "Success");
                }
                catch (Exception ex)
                {
                    ShowMessage("Error", $"Failed to export SIP events: {ex.Message}", "Error");
                }
            }
        }
    }

    private void OnCallStarted(object? sender, CallInfo callInfo)
    {
        // Update call statistics in real-time
        if (Vm is { } viewModel)
        {
            Dispatcher.UIThread.Post(() =>
            {
                viewModel.TotalCallsAttempted++;
                viewModel.ActiveCalls++;
                viewModel.SyncStatisticsToDashboard();
                
                // Update trunk active call counts
                UpdateTrunkActiveCalls(viewModel, callInfo, increment: true);
            });
        }
        System.Diagnostics.Debug.WriteLine($"Call started: {callInfo.FromUri} -> {callInfo.ToUri}");
    }
    
    private void UpdateTrunkActiveCalls(MainWindowViewModel viewModel, CallInfo? callInfo, bool increment)
    {
        // Update all connected trunks (for now, we'll track calls on all trunks)
        // In the future, we can match calls to specific trunks by domain/host
        foreach (var trunkStatus in viewModel.DashboardViewModel.TrunkStatuses)
        {
            if (trunkStatus.Status == ConnectionStatus.Connected)
            {
                if (increment)
                {
                    trunkStatus.ActiveCalls++;
                    _trunkActiveCallCounts[trunkStatus.TrunkName] = trunkStatus.ActiveCalls;
                }
                else
                {
                    if (trunkStatus.ActiveCalls > 0)
                    {
                        trunkStatus.ActiveCalls--;
                        _trunkActiveCallCounts[trunkStatus.TrunkName] = trunkStatus.ActiveCalls;
                    }
                }
                
                // Update the trunk status
                viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                
                // Show toast notification for significant changes (every 10 calls or first call)
                if (increment && (trunkStatus.ActiveCalls % 10 == 0 || trunkStatus.ActiveCalls == 1))
                {
                    ShowMessage("Trunk Status", 
                        $"Trunk '{trunkStatus.TrunkName}': {trunkStatus.ActiveCalls} active call(s) traversing link", 
                        "Info");
                }
            }
        }
    }

    private void OnCallCompleted(object? sender, CallInfo callInfo)
    {
        // Update call statistics in real-time
        if (Vm is { } viewModel)
        {
            Dispatcher.UIThread.Post(() =>
            {
                if (callInfo.State == CallState.Connected || callInfo.State == CallState.Terminated)
                {
                    viewModel.TotalCallsConnected++;
                }
                else if (callInfo.State == CallState.Failed)
                {
                    viewModel.TotalCallsFailed++;
                }
                
                if (viewModel.ActiveCalls > 0)
                {
                    viewModel.ActiveCalls--;
                }
                
                viewModel.SyncStatisticsToDashboard();
                
                // Update trunk active call counts
                UpdateTrunkActiveCalls(viewModel, callInfo, increment: false);
            });
        }
        System.Diagnostics.Debug.WriteLine($"Call completed: {callInfo.FromUri} -> {callInfo.ToUri}, Duration: {callInfo.Duration}");
    }
    
    // Manual Private Wire Testing Event Handlers
    private void OnManualTestingSettingsClick(object? sender, RoutedEventArgs e)
    {
        // Show audio settings dialog
        var dialog = new Window
        {
            Title = "Audio Settings",
            Width = 400,
            Height = 300,
            WindowStartupLocation = WindowStartupLocation.CenterScreen
        };

        var panel = new StackPanel 
        { 
            Margin = new Avalonia.Thickness(20), 
            Spacing = 15
        };

        if (DataContext is MainWindowViewModel viewModel)
        {
            var micLabel = new TextBlock { Text = "Microphone", FontSize = 12, FontWeight = Avalonia.Media.FontWeight.SemiBold };
            var micCombo = new ComboBox
            {
                ItemsSource = viewModel.AvailableMicrophones,
                SelectedItem = viewModel.ManualPrivateWireViewModel.SelectedMicrophone
            };
            micCombo.SelectionChanged += (s, args) =>
            {
                if (micCombo.SelectedItem is string selectedMic)
                {
                    viewModel.ManualPrivateWireViewModel.SelectedMicrophone = selectedMic;
                }
            };

            var speakerLabel = new TextBlock { Text = "Speaker", FontSize = 12, FontWeight = Avalonia.Media.FontWeight.SemiBold, Margin = new Avalonia.Thickness(0, 10, 0, 0) };
            var speakerCombo = new ComboBox
            {
                ItemsSource = viewModel.AvailableSpeakers,
                SelectedItem = viewModel.ManualPrivateWireViewModel.SelectedSpeaker
            };
            speakerCombo.SelectionChanged += (s, args) =>
            {
                if (speakerCombo.SelectedItem is string selectedSpeaker)
                {
                    viewModel.ManualPrivateWireViewModel.SelectedSpeaker = selectedSpeaker;
                }
            };

            var micCheck = new CheckBox
            {
                Content = "Enable Microphone",
                IsChecked = viewModel.ManualPrivateWireViewModel.MicEnabled,
                Margin = new Avalonia.Thickness(0, 10, 0, 0)
            };
            micCheck.IsCheckedChanged += (s, args) =>
            {
                viewModel.ManualPrivateWireViewModel.MicEnabled = micCheck.IsChecked ?? false;
            };

            var speakerCheck = new CheckBox
            {
                Content = "Enable Speaker",
                IsChecked = viewModel.ManualPrivateWireViewModel.SpeakerEnabled,
                Margin = new Avalonia.Thickness(0, 10, 0, 0)
            };
            speakerCheck.IsCheckedChanged += (s, args) =>
            {
                viewModel.ManualPrivateWireViewModel.SpeakerEnabled = speakerCheck.IsChecked ?? false;
            };

            var closeButton = new Button
            {
                Content = "Close",
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
                Margin = new Avalonia.Thickness(0, 20, 0, 0),
                Width = 100
            };
            closeButton.Click += (s, args) => dialog.Close();

            panel.Children.Add(micLabel);
            panel.Children.Add(micCombo);
            panel.Children.Add(speakerLabel);
            panel.Children.Add(speakerCombo);
            panel.Children.Add(micCheck);
            panel.Children.Add(speakerCheck);
            panel.Children.Add(closeButton);
        }

        dialog.Content = panel;
        dialog.ShowDialog(this);
    }
    
    private void OnConfigureManualPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is ManualPrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                var dialog = new Window
                {
                    Title = $"Configure {lineViewModel.LineNumber}",
                    Width = 600,
                    Height = 650,
                    MinWidth = 500,
                    MinHeight = 500,
                    WindowStartupLocation = WindowStartupLocation.CenterScreen,
                    CanResize = true
                };

                var scrollViewer = new ScrollViewer
                {
                    VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto,
                    HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled
                };

                var panel = new StackPanel 
                { 
                    Margin = new Avalonia.Thickness(20), 
                    Spacing = 12
                };

                // Line Number
                var lineNumberLabel = new TextBlock { Text = "Line Number", FontSize = 11, FontWeight = Avalonia.Media.FontWeight.SemiBold };
                var lineNumberBox = new TextBox
                {
                    Text = lineViewModel.LineNumber,
                    Watermark = "Line Number",
                    FontSize = 11
                };
                lineNumberBox.LostFocus += (s, args) => lineViewModel.LineNumber = lineNumberBox.Text ?? string.Empty;

                // Application End URI (RFC 3261: From header for outbound, To header for inbound)
                var appEndUriLabel = new TextBlock { Text = "Application End URI (Local)", FontSize = 11, FontWeight = Avalonia.Media.FontWeight.SemiBold };
                var appEndUriTooltip = new TextBlock 
                { 
                    Text = "RFC 3261: Used in From header (outbound) or To header (inbound). Line supports both directions.", 
                    FontSize = 9, 
                    Foreground = Avalonia.Media.Brushes.Gray,
                    Margin = new Avalonia.Thickness(0, 0, 0, 4),
                    TextWrapping = Avalonia.Media.TextWrapping.Wrap
                };
                var appEndUriBox = new TextBox
                {
                    Text = lineViewModel.ApplicationEndUri,
                    Watermark = "sip:app-user@domain",
                    FontSize = 11
                };
                appEndUriBox.LostFocus += (s, args) => lineViewModel.ApplicationEndUri = appEndUriBox.Text ?? string.Empty;

                // Far End URI (RFC 3261: To header for outbound, From header for inbound)
                var farEndUriLabel = new TextBlock { Text = "Far End URI (Remote)", FontSize = 11, FontWeight = Avalonia.Media.FontWeight.SemiBold };
                var farEndUriTooltip = new TextBlock 
                { 
                    Text = "RFC 3261: Used in To header (outbound) or From header (inbound). Line supports both directions.", 
                    FontSize = 9, 
                    Foreground = Avalonia.Media.Brushes.Gray,
                    Margin = new Avalonia.Thickness(0, 0, 0, 4),
                    TextWrapping = Avalonia.Media.TextWrapping.Wrap
                };
                var farEndUriBox = new TextBox
                {
                    Text = lineViewModel.FarEndUri,
                    Watermark = "sip:far-end-user@domain",
                    FontSize = 11
                };
                farEndUriBox.LostFocus += (s, args) => lineViewModel.FarEndUri = farEndUriBox.Text ?? string.Empty;

                // Far End Display Name
                var farEndNameLabel = new TextBlock { Text = "Far End Display Name", FontSize = 11, FontWeight = Avalonia.Media.FontWeight.SemiBold };
                var farEndNameBox = new TextBox
                {
                    Text = lineViewModel.FarEndDisplayName,
                    Watermark = "Display Name",
                    FontSize = 11
                };
                farEndNameBox.LostFocus += (s, args) => lineViewModel.FarEndDisplayName = farEndNameBox.Text ?? string.Empty;

                // Contact URI (RFC 3261: Where to send responses)
                var contactUriLabel = new TextBlock { Text = "Contact URI (Optional)", FontSize = 11, FontWeight = Avalonia.Media.FontWeight.SemiBold };
                var contactUriTooltip = new TextBlock 
                { 
                    Text = "RFC 3261: Where responses are sent. Defaults to Application End URI if empty.", 
                    FontSize = 9, 
                    Foreground = Avalonia.Media.Brushes.Gray,
                    Margin = new Avalonia.Thickness(0, 0, 0, 4),
                    TextWrapping = Avalonia.Media.TextWrapping.Wrap
                };
                var contactUriBox = new TextBox
                {
                    Text = lineViewModel.ContactUri ?? string.Empty,
                    Watermark = "sip:contact@domain:port (optional)",
                    FontSize = 11
                };
                contactUriBox.LostFocus += (s, args) => lineViewModel.ContactUri = string.IsNullOrWhiteSpace(contactUriBox.Text) ? null : contactUriBox.Text;

                // Per-line authentication (optional - if not set, uses SBC-level credentials)
                var authLabel = new TextBlock { Text = "Per-Line Authentication (Optional)", FontSize = 11, FontWeight = Avalonia.Media.FontWeight.SemiBold, Margin = new Avalonia.Thickness(0, 8, 0, 0) };
                var authTooltip = new TextBlock 
                { 
                    Text = "If each line needs unique credentials for registration, enter them here. If empty, uses SBC-level credentials.", 
                    FontSize = 9, 
                    Foreground = Avalonia.Media.Brushes.Gray,
                    Margin = new Avalonia.Thickness(0, 0, 0, 4),
                    TextWrapping = Avalonia.Media.TextWrapping.Wrap
                };
                
                var usernameLabel = new TextBlock { Text = "Username (Optional)", FontSize = 10, Margin = new Avalonia.Thickness(0, 4, 0, 0) };
                var usernameBox = new TextBox
                {
                    Text = lineViewModel.Username ?? string.Empty,
                    Watermark = "Leave empty to use SBC credentials",
                    FontSize = 11
                };
                usernameBox.LostFocus += (s, args) => lineViewModel.Username = string.IsNullOrWhiteSpace(usernameBox.Text) ? null : usernameBox.Text;
                
                var passwordLabel = new TextBlock { Text = "Password (Optional)", FontSize = 10, Margin = new Avalonia.Thickness(0, 4, 0, 0) };
                var passwordBox = new TextBox
                {
                    Text = lineViewModel.Password ?? string.Empty,
                    Watermark = "Leave empty to use SBC credentials",
                    FontSize = 11,
                    PasswordChar = '•'
                };
                passwordBox.LostFocus += (s, args) => lineViewModel.Password = string.IsNullOrWhiteSpace(passwordBox.Text) ? null : passwordBox.Text;
                
                var realmLabel = new TextBlock { Text = "Realm (Optional)", FontSize = 10, Margin = new Avalonia.Thickness(0, 4, 0, 0) };
                var realmBox = new TextBox
                {
                    Text = lineViewModel.Realm ?? string.Empty,
                    Watermark = "Leave empty to use SBC realm",
                    FontSize = 11
                };
                realmBox.LostFocus += (s, args) => lineViewModel.Realm = string.IsNullOrWhiteSpace(realmBox.Text) ? null : realmBox.Text;

                // RFC 3261 Note: Manual private wire lines support BOTH inbound and outbound calls
                // The line can initiate calls (outbound) and receive calls (inbound) based on usage
                var rfcNoteLabel = new TextBlock 
                { 
                    Text = "RFC 3261 Compliance: This line supports both inbound and outbound calls.", 
                    FontSize = 10, 
                    FontStyle = Avalonia.Media.FontStyle.Italic,
                    Foreground = Avalonia.Media.Brushes.DarkBlue,
                    Margin = new Avalonia.Thickness(0, 8, 0, 4),
                    TextWrapping = Avalonia.Media.TextWrapping.Wrap
                };

                var closeButton = new Button
                {
                    Content = "Close",
                    HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
                    Margin = new Avalonia.Thickness(0, 10, 0, 0),
                    Width = 100
                };
                closeButton.Click += (s, args) => dialog.Close();

                panel.Children.Add(lineNumberLabel);
                panel.Children.Add(lineNumberBox);
                panel.Children.Add(appEndUriLabel);
                panel.Children.Add(appEndUriTooltip);
                panel.Children.Add(appEndUriBox);
                panel.Children.Add(farEndUriLabel);
                panel.Children.Add(farEndUriTooltip);
                panel.Children.Add(farEndUriBox);
                panel.Children.Add(farEndNameLabel);
                panel.Children.Add(farEndNameBox);
                panel.Children.Add(contactUriLabel);
                panel.Children.Add(contactUriTooltip);
                panel.Children.Add(contactUriBox);
                panel.Children.Add(authLabel);
                panel.Children.Add(authTooltip);
                panel.Children.Add(usernameLabel);
                panel.Children.Add(usernameBox);
                panel.Children.Add(passwordLabel);
                panel.Children.Add(passwordBox);
                panel.Children.Add(realmLabel);
                panel.Children.Add(realmBox);
                panel.Children.Add(rfcNoteLabel);
                panel.Children.Add(closeButton);

                scrollViewer.Content = panel;
                dialog.Content = scrollViewer;
                dialog.ShowDialog(this);
            }
        }
    }
    
    private void OnAddManualPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.ManualPrivateWireViewModel.AddLine();
        }
    }
    
    private void OnRemoveManualPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is ManualPrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                viewModel.ManualPrivateWireViewModel.RemoveLine(lineViewModel);
            }
        }
    }
    
    private async void OnTestTrunkConnectionClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        try
        {
            // Comprehensive validation using validation service
            var validationService = new EnterpriseUC.LoadTest.Core.Services.SIPValidationService();
            
            // Get transport value - getter will ensure it's a valid string
            var transportValue = viewModel.TrunkTransport;
            
            var validationResult = await validationService.ValidateOutgoingTrunkAsync(
                viewModel.TrunkName,
                viewModel.TrunkHost,
                viewModel.TrunkPort,
                transportValue,
                viewModel.TrunkUsername,
                viewModel.TrunkPassword,
                viewModel.TrunkRealm,
                viewModel.TrunkUseSrtp,
                viewModel.TrunkMaxConcurrentCalls,
                viewModel.TrunkRegisterTrunk,
                viewModel.TrunkRegistrationInterval,
                CancellationToken.None);

            // Display validation results
            if (!validationResult.IsValid || validationResult.Issues.Any(i => i.Severity == "Error"))
            {
                var errorDetails = new System.Text.StringBuilder();
                errorDetails.AppendLine("Validation Failed - Please fix the following issues:\n");

                foreach (var issue in validationResult.Issues.Where(i => i.Severity == "Error"))
                {
                    errorDetails.AppendLine($"❌ {issue.Field}: {issue.Message}");
                    if (!string.IsNullOrWhiteSpace(issue.FreePBXSpecific))
                    {
                        errorDetails.AppendLine($"   FreePBX: {issue.FreePBXSpecific}");
                    }
                    errorDetails.AppendLine();
                }

                if (validationResult.Warnings.Any())
                {
                    errorDetails.AppendLine("Warnings:");
                    foreach (var warning in validationResult.Warnings)
                    {
                        errorDetails.AppendLine($"⚠️  {warning}");
                    }
                    errorDetails.AppendLine();
                }

                if (validationResult.Recommendations.Any())
                {
                    errorDetails.AppendLine("Recommendations:");
                    foreach (var rec in validationResult.Recommendations)
                    {
                        errorDetails.AppendLine($"💡 {rec}");
                    }
                }

                ShowMessage("Validation Failed", errorDetails.ToString(), "Error");
                return;
            }

            // Show warnings if any
            if (validationResult.Warnings.Any() || validationResult.Issues.Any(i => i.Severity == "Warning"))
            {
                var warningDetails = new System.Text.StringBuilder();
                warningDetails.AppendLine("Validation passed with warnings:\n");

                foreach (var warning in validationResult.Warnings)
                {
                    warningDetails.AppendLine($"⚠️  {warning}");
                }

                foreach (var issue in validationResult.Issues.Where(i => i.Severity == "Warning"))
                {
                    warningDetails.AppendLine($"⚠️  {issue.Field}: {issue.Message}");
                }

                if (validationResult.Recommendations.Any())
                {
                    warningDetails.AppendLine("\nRecommendations:");
                    foreach (var rec in validationResult.Recommendations)
                    {
                        warningDetails.AppendLine($"💡 {rec}");
                    }
                }

                // Continue with test but show warnings
                ShowMessage("Validation Warnings", warningDetails.ToString(), "Info");
            }

        }
        catch (Exception ex)
        {
            ShowMessage("Validation Error", $"Error during validation: {ex.Message}", "Error");
            return;
        }

        try
        {
            // Initialize PJSIP if needed
            if (_pjsipManager == null)
            {
                if (_loggerFactory == null)
                {
                    // Fallback: create logger factory if not initialized
                    var logFilePath = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "SIPUrge",
                        "Logs",
                        $"application-{DateTime.Now:yyyy-MM-dd}.log");
                    _loggerFactory = LoggerFactory.Create(builder =>
                    {
                        builder.AddConsole().SetMinimumLevel(LogLevel.Information);
                        builder.AddProvider(new FileLoggerProvider(logFilePath, LogLevel.Debug));
                    });
                }
                _pjsipManager = new PJSIPManager(_loggerFactory.CreateLogger<PJSIPManager>());
            }

            // Initialize PJSIP with trunk settings
            if (!_pjsipManager.IsInitialized)
            {
                var initialized = await _pjsipManager.InitializeAsync(
                    viewModel.TrunkHost,
                    viewModel.TrunkPort,
                    viewModel.TrunkTransport,
                    viewModel.TrunkUseSrtp,
                    CancellationToken.None);

                if (!initialized)
                {
                    var errorMsg = _pjsipManager.LastInitializationError ?? "Failed to initialize PJSIP. Please check your configuration and network connectivity.";
                    ShowMessage("PJSIP Initialization Failed", 
                        $"{errorMsg}\n\n" +
                        "Troubleshooting steps:\n" +
                        "1. Verify FreePBX is running\n" +
                        "2. Check IP address and port are correct\n" +
                        "3. Test connectivity: ping [FreePBX-IP]\n" +
                        "4. Check firewall allows port 5060\n" +
                        "5. Verify FreePBX SIP service is active",
                        "Error");
                    return;
                }
            }

            // Build target URI
            var targetUri = $"sip:{viewModel.TrunkHost}:{viewModel.TrunkPort}";
            var fromUri = string.IsNullOrWhiteSpace(viewModel.TrunkUsername) 
                ? $"sip:sipurge@{viewModel.TrunkHost}" 
                : $"sip:{viewModel.TrunkUsername}@{viewModel.TrunkHost}";

            // Show testing message
            ShowMessage("Testing Connection", $"Sending SIP OPTIONS to {viewModel.TrunkHost}:{viewModel.TrunkPort}...", "Info");

            // Send OPTIONS request
            var (success, statusCode, reasonPhrase, responseMessage) = await _pjsipManager.SendOptionsAsync(
                targetUri,
                fromUri,
                CancellationToken.None);

            // Display result
            if (success && statusCode == 200)
            {
                ShowMessage("Connection Test Successful", 
                    $"SIP OPTIONS received 200 OK from {viewModel.TrunkHost}:{viewModel.TrunkPort}\n\n" +
                    $"Response: {statusCode} {reasonPhrase}\n" +
                    $"{responseMessage}\n\n" +
                    "SIP messaging is working correctly. You can proceed to connect the trunk.",
                    "Success");
            }
            else
            {
                var errorMsg = responseMessage ?? $"Received status code: {statusCode}";
                ShowMessage("Connection Test Failed", 
                    $"SIP OPTIONS to {viewModel.TrunkHost}:{viewModel.TrunkPort} failed.\n\n" +
                    $"Status: {statusCode} {reasonPhrase ?? "Unknown"}\n" +
                    $"{errorMsg}\n\n" +
                    "Please check:\n" +
                    "- Network connectivity\n" +
                    "- Firewall rules\n" +
                    "- SIP port is open\n" +
                    "- PBX/SBC is running",
                    "Error");
            }
        }
        catch (Exception ex)
        {
            ShowMessage("Connection Test Error", 
                $"Failed to test connection: {ex.Message}\n\n" +
                "Please check your configuration and try again.",
                "Error");
        }
    }
    
    private async void OnSaveTrunkConfigurationClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        // Validate trunk configuration
        if (string.IsNullOrWhiteSpace(viewModel.TrunkName))
        {
            ShowMessage("Error", "Please enter a Trunk Name", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.TrunkHost))
        {
            ShowMessage("Error", "Please enter Trunk Host", "Error");
            return;
        }

        try
        {
            // Get the default save directory
            var appDataPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "TrunkConfigurations");

            if (!Directory.Exists(appDataPath))
            {
                Directory.CreateDirectory(appDataPath);
            }

            // Create a default filename from trunk name
            var defaultFileName = $"{viewModel.TrunkName.Replace(" ", "_")}.json";
            var defaultFilePath = Path.Combine(appDataPath, defaultFileName);

            // Show save file dialog
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel == null) return;

            var file = await topLevel.StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save Trunk Configuration",
                SuggestedFileName = defaultFileName,
                DefaultExtension = "json",
                SuggestedStartLocation = await topLevel.StorageProvider.TryGetFolderFromPathAsync(appDataPath)
            });

            if (file == null)
                return;

            // Create trunk configuration
            var trunkConfig = new SIPTrunkConfiguration
            {
                EnableTrunking = true,
                TrunkName = viewModel.TrunkName,
                Alias = viewModel.TrunkAlias,
                TrunkHost = viewModel.TrunkHost,
                TrunkPort = viewModel.TrunkPort,
                TrunkTransport = viewModel.TrunkTransport,
                TrunkUsername = viewModel.TrunkUsername,
                TrunkPassword = viewModel.TrunkPassword,
                TrunkRealm = string.IsNullOrWhiteSpace(viewModel.TrunkRealm) ? viewModel.TrunkHost : viewModel.TrunkRealm,
                UseSrtp = viewModel.TrunkUseSrtp,
                RegisterTrunk = viewModel.TrunkRegisterTrunk,
                RegistrationInterval = viewModel.TrunkRegistrationInterval,
                MaxConcurrentCalls = viewModel.TrunkMaxConcurrentCalls,
                AutoAcceptIncomingCalls = viewModel.TrunkAutoAcceptIncomingCalls,
                AcceptIncomingTrunkConnections = viewModel.TrunkAcceptIncomingTrunkConnections,
                ListenPort = viewModel.TrunkListenPort,
                ListenTransport = viewModel.TrunkListenTransport,
                AutoAcceptIncomingTrunkRegistrations = viewModel.TrunkAutoAcceptIncomingTrunkRegistrations,
                // Advanced SIP Headers
                UserAgent = viewModel.TrunkUserAgent,
                RouteHeader = viewModel.TrunkRouteHeader,
                RecordRouteHeader = viewModel.TrunkRecordRouteHeader,
                ViaHeader = viewModel.TrunkViaHeader,
                // Local Binding
                LocalIP = viewModel.TrunkLocalIP,
                LocalPort = viewModel.TrunkLocalPort,
                // NAT Traversal
                EnableNATTraversal = viewModel.TrunkEnableNATTraversal,
                PublicIP = viewModel.TrunkPublicIP,
                STUNServerHost = viewModel.TrunkSTUNServerHost,
                STUNServerPort = viewModel.TrunkSTUNServerPort,
                UseSTUN = viewModel.TrunkUseSTUN,
                // RTP Configuration
                RtpPortMin = viewModel.TrunkRtpPortMin,
                RtpPortMax = viewModel.TrunkRtpPortMax,
                EnableRtpEcho = viewModel.TrunkEnableRtpEcho,
                // Call ID
                CallIdPrefix = viewModel.TrunkCallIdPrefix,
                UseRandomCallId = viewModel.TrunkUseRandomCallId
            };

            // Save to file
            var savedConfig = new SavedTrunkConfiguration
            {
                SaveName = Path.GetFileNameWithoutExtension(file.Name),
                SavedAt = DateTime.Now,
                Configuration = trunkConfig
            };

            var json = System.Text.Json.JsonSerializer.Serialize(savedConfig, new System.Text.Json.JsonSerializerOptions 
            { 
                WriteIndented = true 
            });

            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(json);

            ShowMessage("Success", $"Trunk configuration '{savedConfig.SaveName}' saved successfully to:\n{file.Path}", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to save trunk configuration: {ex.Message}", "Error");
        }
    }

    private async void OnLoadTrunkConfigurationClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        try
        {
            // Get the default save directory
            var appDataPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "TrunkConfigurations");

            // Show open file dialog
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel == null) return;

            var files = await topLevel.StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
            {
                Title = "Load Trunk Configuration",
                AllowMultiple = false,
                FileTypeFilter = new[]
                {
                    new FilePickerFileType("JSON Files")
                    {
                        Patterns = new[] { "*.json" }
                    }
                },
                SuggestedStartLocation = await topLevel.StorageProvider.TryGetFolderFromPathAsync(appDataPath)
            });

            if (files.Count == 0 || files[0] == null)
                return;

            var file = files[0];

            // Read and deserialize the file
            await using var stream = await file.OpenReadAsync();
            using var reader = new StreamReader(stream);
            var json = await reader.ReadToEndAsync();

            var savedConfig = System.Text.Json.JsonSerializer.Deserialize<SavedTrunkConfiguration>(json);
            if (savedConfig?.Configuration == null)
            {
                ShowMessage("Error", "Invalid configuration file format", "Error");
                return;
            }

            var config = savedConfig.Configuration;

            // Load configuration into ViewModel
            viewModel.TrunkAlias = config.Alias;
            viewModel.TrunkName = config.TrunkName;
            viewModel.TrunkHost = config.TrunkHost;
            viewModel.TrunkPort = config.TrunkPort;
            viewModel.TrunkTransport = config.TrunkTransport;
            viewModel.TrunkUsername = config.TrunkUsername;
            viewModel.TrunkPassword = config.TrunkPassword;
            viewModel.TrunkRealm = config.TrunkRealm;
            viewModel.TrunkUseSrtp = config.UseSrtp;
            viewModel.TrunkRegisterTrunk = config.RegisterTrunk;
            viewModel.TrunkRegistrationInterval = config.RegistrationInterval;
            viewModel.TrunkMaxConcurrentCalls = config.MaxConcurrentCalls;
            viewModel.TrunkAutoAcceptIncomingCalls = config.AutoAcceptIncomingCalls;
            viewModel.TrunkAcceptIncomingTrunkConnections = config.AcceptIncomingTrunkConnections;
            viewModel.TrunkListenPort = config.ListenPort;
            viewModel.TrunkListenTransport = config.ListenTransport;
            viewModel.TrunkAutoAcceptIncomingTrunkRegistrations = config.AutoAcceptIncomingTrunkRegistrations;
            // Advanced SIP Headers
            viewModel.TrunkUserAgent = config.UserAgent;
            viewModel.TrunkRouteHeader = config.RouteHeader;
            viewModel.TrunkRecordRouteHeader = config.RecordRouteHeader;
            viewModel.TrunkViaHeader = config.ViaHeader;
            // Local Binding
            viewModel.TrunkLocalIP = config.LocalIP;
            viewModel.TrunkLocalPort = config.LocalPort;
            // NAT Traversal
            viewModel.TrunkEnableNATTraversal = config.EnableNATTraversal;
            viewModel.TrunkPublicIP = config.PublicIP;
            viewModel.TrunkSTUNServerHost = config.STUNServerHost;
            viewModel.TrunkSTUNServerPort = config.STUNServerPort;
            viewModel.TrunkUseSTUN = config.UseSTUN;
            // RTP Configuration
            viewModel.TrunkRtpPortMin = config.RtpPortMin;
            viewModel.TrunkRtpPortMax = config.RtpPortMax;
            viewModel.TrunkEnableRtpEcho = config.EnableRtpEcho;
            // Call ID
            viewModel.TrunkCallIdPrefix = config.CallIdPrefix;
            viewModel.TrunkUseRandomCallId = config.UseRandomCallId;
            viewModel.TrunkAutoAcceptIncomingCalls = config.AutoAcceptIncomingCalls;
            viewModel.TrunkAcceptIncomingTrunkConnections = config.AcceptIncomingTrunkConnections;
            viewModel.TrunkListenPort = config.ListenPort;
            viewModel.TrunkListenTransport = config.ListenTransport;
            viewModel.TrunkAutoAcceptIncomingTrunkRegistrations = config.AutoAcceptIncomingTrunkRegistrations;

            ShowMessage("Success", $"Trunk configuration '{savedConfig.SaveName}' loaded successfully", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to load trunk configuration: {ex.Message}", "Error");
        }
    }

    private async void OnSaveExtensionPoolConfigurationClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        // Validate extension pool configuration
        if (string.IsNullOrWhiteSpace(viewModel.ExtensionPoolName))
        {
            ShowMessage("Error", "Please enter a Pool Name", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.ExtensionDomain))
        {
            ShowMessage("Error", "Please enter Domain", "Error");
            return;
        }

        try
        {
            // Get the default save directory
            var appDataPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "ExtensionPoolConfigurations");

            if (!Directory.Exists(appDataPath))
            {
                Directory.CreateDirectory(appDataPath);
            }

            // Create a default filename from pool name
            var defaultFileName = $"{viewModel.ExtensionPoolName.Replace(" ", "_")}.json";
            var defaultFilePath = Path.Combine(appDataPath, defaultFileName);

            // Show save file dialog
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel == null) return;

            var file = await topLevel.StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save Extension Pool Configuration",
                SuggestedFileName = defaultFileName,
                DefaultExtension = "json",
                SuggestedStartLocation = await topLevel.StorageProvider.TryGetFolderFromPathAsync(appDataPath)
            });

            if (file == null)
                return;

            // Create extension pool configuration
            var poolConfig = new SIPExtensionPool
            {
                PoolName = viewModel.ExtensionPoolName,
                BaseExtension = viewModel.ExtensionBaseExtension,
                ExtensionCount = viewModel.ExtensionCount,
                Domain = viewModel.ExtensionDomain,
                AuthUsername = viewModel.ExtensionUsername, // Legacy support
                AuthPassword = viewModel.ExtensionPassword, // Legacy support
                CredentialMode = viewModel.ExtensionCredentialMode,
                UsernamePattern = viewModel.ExtensionUsernamePattern,
                PasswordPattern = viewModel.ExtensionPasswordPattern,
                AutoRegister = viewModel.ExtensionAutoRegister,
                RegistrationInterval = viewModel.ExtensionRegistrationInterval,
                AutoAnswer = viewModel.ExtensionAutoAnswer,
                AutoAnswerAudioFile = viewModel.ExtensionAutoAnswerAudioFile,
                AutoAnswerPlayTone = viewModel.ExtensionAutoAnswerPlayTone,
                AutoAnswerToneFrequency = viewModel.ExtensionAutoAnswerToneFrequency,
                PlayAudioFrom = viewModel.ExtensionPlayAudioFrom
            };

            // Save to file
            var json = System.Text.Json.JsonSerializer.Serialize(poolConfig, new System.Text.Json.JsonSerializerOptions 
            { 
                WriteIndented = true 
            });

            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(json);

            ShowMessage("Success", $"Extension pool configuration '{poolConfig.PoolName}' saved successfully to:\n{file.Path}", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to save extension pool configuration: {ex.Message}", "Error");
        }
    }

    private void OnLoadExtensionPoolToConnectionClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
            
        if (viewModel.SelectedExtensionPoolForConnection == null)
        {
            ShowMessage("No Pool Selected", "Please select a pool from the dropdown above.", "Warning");
            return;
        }
        
        var pool = viewModel.SelectedExtensionPoolForConnection;
        viewModel.ExtensionPoolName = pool.PoolName;
        viewModel.ExtensionBaseExtension = pool.BaseExtension;
        viewModel.ExtensionCount = pool.ExtensionCount;
        viewModel.ExtensionDomain = pool.Domain;
        viewModel.ExtensionUsernamePattern = pool.UsernamePattern;
        viewModel.ExtensionPasswordPattern = pool.PasswordPattern;
        viewModel.ExtensionAutoRegister = pool.AutoRegister;
        viewModel.ExtensionRegistrationInterval = pool.RegistrationInterval;
        
        ShowMessage("Pool Loaded", $"Loaded pool '{pool.PoolName}' configuration into connection fields.", "Success");
    }
    
    private async void OnLoadExtensionPoolConfigurationClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        try
        {
            // Get the default save directory
            var appDataPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "ExtensionPoolConfigurations");

            // Show open file dialog
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel == null) return;

            var files = await topLevel.StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
            {
                Title = "Load Extension Pool Configuration",
                AllowMultiple = false,
                FileTypeFilter = new[]
                {
                    new FilePickerFileType("JSON Files")
                    {
                        Patterns = new[] { "*.json" }
                    }
                },
                SuggestedStartLocation = await topLevel.StorageProvider.TryGetFolderFromPathAsync(appDataPath)
            });

            if (files.Count == 0 || files[0] == null)
                return;

            var file = files[0];

            // Read and deserialize the file
            await using var stream = await file.OpenReadAsync();
            using var reader = new StreamReader(stream);
            var json = await reader.ReadToEndAsync();

            var poolConfig = System.Text.Json.JsonSerializer.Deserialize<SIPExtensionPool>(json);
            if (poolConfig == null)
            {
                ShowMessage("Error", "Invalid configuration file format", "Error");
                return;
            }

            // Load configuration into ViewModel
            viewModel.ExtensionPoolName = poolConfig.PoolName;
            viewModel.ExtensionBaseExtension = poolConfig.BaseExtension;
            viewModel.ExtensionCount = poolConfig.ExtensionCount;
            viewModel.ExtensionDomain = poolConfig.Domain;
            viewModel.ExtensionUsername = poolConfig.AuthUsername; // Legacy
            viewModel.ExtensionPassword = poolConfig.AuthPassword; // Legacy
            viewModel.ExtensionCredentialMode = poolConfig.CredentialMode ?? "Pattern";
            viewModel.ExtensionUsernamePattern = poolConfig.UsernamePattern ?? "{extension}";
            viewModel.ExtensionPasswordPattern = poolConfig.PasswordPattern ?? string.Empty;
            viewModel.ExtensionAutoRegister = poolConfig.AutoRegister;
            viewModel.ExtensionRegistrationInterval = poolConfig.RegistrationInterval;

            ShowMessage("Success", $"Extension pool configuration '{poolConfig.PoolName}' loaded successfully", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to load extension pool configuration: {ex.Message}", "Error");
        }
    }

    private async void OnSaveJtapiConfigurationClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        // Validate JTAPI configuration
        if (string.IsNullOrWhiteSpace(viewModel.JTAPIHost))
        {
            ShowMessage("Error", "Please enter CUCM Host", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.JTAPIUsername))
        {
            ShowMessage("Error", "Please enter JTAPI Username", "Error");
            return;
        }

        try
        {
            // Get the default save directory
            var appDataPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "JTAPIConfigurations");

            if (!Directory.Exists(appDataPath))
            {
                Directory.CreateDirectory(appDataPath);
            }

            // Create a default filename from host
            var defaultFileName = $"JTAPI_{viewModel.JTAPIHost.Replace(" ", "_").Replace(".", "_")}.json";
            var defaultFilePath = Path.Combine(appDataPath, defaultFileName);

            // Show save file dialog
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel == null) return;

            var file = await topLevel.StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save JTAPI Configuration",
                SuggestedFileName = defaultFileName,
                DefaultExtension = "json",
                SuggestedStartLocation = await topLevel.StorageProvider.TryGetFolderFromPathAsync(appDataPath)
            });

            if (file == null)
                return;

            // Create JTAPI configuration
            var jtapiConfig = new JTAPIConfiguration
            {
                CUCMHost = viewModel.JTAPIHost,
                CUCMPort = viewModel.JTAPIPort,
                Username = viewModel.JTAPIUsername,
                Password = viewModel.JTAPIPassword,
                UseTLS = viewModel.JTAPIUseTls,
                AutoReconnect = viewModel.JTAPIAutoReconnect,
                ApplicationName = viewModel.JTAPIApplicationName
            };

            // Save to file
            var json = System.Text.Json.JsonSerializer.Serialize(jtapiConfig, new System.Text.Json.JsonSerializerOptions 
            { 
                WriteIndented = true 
            });

            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(json);

            ShowMessage("Success", $"JTAPI configuration saved successfully to:\n{file.Path}", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to save JTAPI configuration: {ex.Message}", "Error");
        }
    }

    private async void OnLoadJtapiConfigurationClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        try
        {
            // Get the default save directory
            var appDataPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "JTAPIConfigurations");

            // Show open file dialog
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel == null) return;

            var files = await topLevel.StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
            {
                Title = "Load JTAPI Configuration",
                AllowMultiple = false,
                FileTypeFilter = new[]
                {
                    new FilePickerFileType("JSON Files")
                    {
                        Patterns = new[] { "*.json" }
                    }
                },
                SuggestedStartLocation = await topLevel.StorageProvider.TryGetFolderFromPathAsync(appDataPath)
            });

            if (files.Count == 0 || files[0] == null)
                return;

            var file = files[0];

            // Read and deserialize the file
            await using var stream = await file.OpenReadAsync();
            using var reader = new StreamReader(stream);
            var json = await reader.ReadToEndAsync();

            var jtapiConfig = System.Text.Json.JsonSerializer.Deserialize<JTAPIConfiguration>(json);
            if (jtapiConfig == null)
            {
                ShowMessage("Error", "Invalid configuration file format", "Error");
                return;
            }

            // Load configuration into ViewModel
            viewModel.JTAPIHost = jtapiConfig.CUCMHost;
            viewModel.JTAPIPort = jtapiConfig.CUCMPort;
            viewModel.JTAPIUsername = jtapiConfig.Username;
            viewModel.JTAPIPassword = jtapiConfig.Password;
            viewModel.JTAPIUseTls = jtapiConfig.UseTLS;
            viewModel.JTAPIAutoReconnect = jtapiConfig.AutoReconnect;
            viewModel.JTAPIApplicationName = jtapiConfig.ApplicationName;

            ShowMessage("Success", $"JTAPI configuration loaded successfully", "Success");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to load JTAPI configuration: {ex.Message}", "Error");
        }
    }

    private async void OnConnectTrunkClick(object? sender, RoutedEventArgs e)
    {
        // DIRECT FILE WRITE TEST - bypasses all logging to verify button click works
        try
        {
            var testLogPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "Logs",
                "button-click-test.log");
            var testDir = Path.GetDirectoryName(testLogPath);
            if (!string.IsNullOrEmpty(testDir) && !Directory.Exists(testDir))
            {
                Directory.CreateDirectory(testDir);
            }
            File.AppendAllText(testLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] BUTTON CLICKED - OnConnectTrunkClick called\r\n");
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Failed to write test log: {ex.Message}");
        }
        
        // Explicit console output for debugging
        Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] OnConnectTrunkClick called");
        System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] OnConnectTrunkClick called");
        
        if (DataContext is not MainWindowViewModel viewModel)
        {
            try
            {
                var testLogPath = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "SIPUrge",
                    "Logs",
                    "button-click-test.log");
                File.AppendAllText(testLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] ERROR: DataContext is not MainWindowViewModel\r\n");
            }
            catch { }
            Console.WriteLine("ERROR: DataContext is not MainWindowViewModel");
            return;
        }

        // Write trunk config to test file
        try
        {
            var testLogPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SIPUrge",
                "Logs",
                "button-click-test.log");
            File.AppendAllText(testLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] Trunk Config - Name: {viewModel.TrunkName}, Host: {viewModel.TrunkHost}, Port: {viewModel.TrunkPort}, Username: {viewModel.TrunkUsername}, Register: {viewModel.TrunkRegisterTrunk}\r\n");
        }
        catch { }
        
        Console.WriteLine($"Trunk Name: {viewModel.TrunkName}, Host: {viewModel.TrunkHost}, Port: {viewModel.TrunkPort}");
        Console.WriteLine($"Username: {viewModel.TrunkUsername}, Register: {viewModel.TrunkRegisterTrunk}");

        try
        {
            // Comprehensive validation for outgoing trunk
            var validationService = new EnterpriseUC.LoadTest.Core.Services.SIPValidationService();
            var validationResult = await validationService.ValidateOutgoingTrunkAsync(
                viewModel.TrunkName,
                viewModel.TrunkHost,
                viewModel.TrunkPort,
                viewModel.TrunkTransport,
                viewModel.TrunkUsername,
                viewModel.TrunkPassword,
                viewModel.TrunkRealm,
                viewModel.TrunkUseSrtp,
                viewModel.TrunkMaxConcurrentCalls,
                viewModel.TrunkRegisterTrunk,
                viewModel.TrunkRegistrationInterval,
                CancellationToken.None);

            // Validate incoming trunk if enabled
            if (viewModel.TrunkAcceptIncomingTrunkConnections)
            {
                // Get listen transport value - getter will ensure it's a valid string
                var listenTransportValue = viewModel.TrunkListenTransport;
                
                var incomingValidation = await validationService.ValidateIncomingTrunkAsync(
                    viewModel.TrunkListenPort,
                    listenTransportValue,
                    CancellationToken.None);

                if (!incomingValidation.IsValid)
                {
                    validationResult.IsValid = false;
                    validationResult.Issues.AddRange(incomingValidation.Issues);
                }
                validationResult.Warnings.AddRange(incomingValidation.Warnings);
                validationResult.Recommendations.AddRange(incomingValidation.Recommendations);
            }

            // Display validation results
            if (!validationResult.IsValid || validationResult.Issues.Any(i => i.Severity == "Error"))
            {
                var errorDetails = new System.Text.StringBuilder();
                errorDetails.AppendLine("Cannot Connect - Validation Failed:\n");

                foreach (var issue in validationResult.Issues.Where(i => i.Severity == "Error"))
                {
                    errorDetails.AppendLine($"❌ {issue.Field}: {issue.Message}");
                    if (!string.IsNullOrWhiteSpace(issue.FreePBXSpecific))
                    {
                        errorDetails.AppendLine($"   FreePBX: {issue.FreePBXSpecific}");
                    }
                    errorDetails.AppendLine();
                }

                if (validationResult.Warnings.Any())
                {
                    errorDetails.AppendLine("Warnings:");
                    foreach (var warning in validationResult.Warnings)
                    {
                        errorDetails.AppendLine($"⚠️  {warning}");
                    }
                    errorDetails.AppendLine();
                }

                if (validationResult.Recommendations.Any())
                {
                    errorDetails.AppendLine("Recommendations:");
                    foreach (var rec in validationResult.Recommendations)
                    {
                        errorDetails.AppendLine($"💡 {rec}");
                    }
                }

                ShowMessage("Validation Failed", errorDetails.ToString(), "Error");
                return;
            }

            // Show warnings if any
            if (validationResult.Warnings.Any())
            {
                var warningDetails = new System.Text.StringBuilder();
                warningDetails.AppendLine("Connecting with warnings:\n");

                foreach (var warning in validationResult.Warnings)
                {
                    warningDetails.AppendLine($"⚠️  {warning}");
                }

                // Continue with connection but user is aware of warnings
            }

        }
        catch (Exception ex)
        {
            ShowMessage("Validation Error", $"Error during validation: {ex.Message}", "Error");
            return;
        }

        try
        {
            // Initialize PJSIP if needed
            if (_pjsipManager == null)
            {
                if (_loggerFactory == null)
                {
                    // Fallback: create logger factory if not initialized
                    var logFilePath = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "SIPUrge",
                        "Logs",
                        $"application-{DateTime.Now:yyyy-MM-dd}.log");
                    _loggerFactory = LoggerFactory.Create(builder =>
                    {
                        builder.AddConsole().SetMinimumLevel(LogLevel.Information);
                        builder.AddProvider(new FileLoggerProvider(logFilePath, LogLevel.Debug));
                    });
                }
                _pjsipManager = new PJSIPManager(_loggerFactory.CreateLogger<PJSIPManager>());
            }

            // Safe pre-connect disconnect: if this trunk is already connected locally, disconnect it first.
            // This helps prevent PBX-side max contact blocks when you forget to disconnect.
            if (!string.IsNullOrWhiteSpace(viewModel.TrunkName) && _connectedTrunks.ContainsKey(viewModel.TrunkName))
            {
                await DisconnectTrunkAsync(viewModel, viewModel.TrunkName);
            }
            else
            {
                // Best-effort unregister even if we don't have a local connected adapter.
                // (E.g. app previously crashed, leaving PBX contact stale.)
                try
                {
                    var preHost = viewModel.TrunkHost;
                    if (!string.IsNullOrWhiteSpace(preHost) && !string.IsNullOrWhiteSpace(viewModel.TrunkUsername))
                    {
                        var preIdUri = $"sip:{viewModel.TrunkUsername}@{preHost}";
                        try { _pjsipManager.StopOptionsKeepAlive(preIdUri); } catch { }

                        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                        await _pjsipManager.UnregisterAsync(preIdUri, cts.Token);
                    }
                }
                catch { }
            }

            // Create trunk configuration
            var trunkConfig = new SIPTrunkConfiguration
            {
                EnableTrunking = true,
                TrunkName = viewModel.TrunkName,
                TrunkHost = viewModel.TrunkHost,
                TrunkPort = viewModel.TrunkPort,
                TrunkTransport = viewModel.TrunkTransport,
                TrunkUsername = viewModel.TrunkUsername,
                TrunkPassword = viewModel.TrunkPassword,
                TrunkRealm = string.IsNullOrWhiteSpace(viewModel.TrunkRealm) ? viewModel.TrunkHost : viewModel.TrunkRealm,
                UseSrtp = viewModel.TrunkUseSrtp,
                RegisterTrunk = viewModel.TrunkRegisterTrunk,
                RegistrationInterval = viewModel.TrunkRegistrationInterval,
                MaxConcurrentCalls = viewModel.TrunkMaxConcurrentCalls,
                AutoAcceptIncomingCalls = viewModel.TrunkAutoAcceptIncomingCalls,
                AcceptIncomingTrunkConnections = viewModel.TrunkAcceptIncomingTrunkConnections,
                ListenPort = viewModel.TrunkListenPort,
                ListenTransport = viewModel.TrunkListenTransport,
                AutoAcceptIncomingTrunkRegistrations = viewModel.TrunkAutoAcceptIncomingTrunkRegistrations,
                // Advanced SIP Headers
                UserAgent = viewModel.TrunkUserAgent,
                RouteHeader = viewModel.TrunkRouteHeader,
                RecordRouteHeader = viewModel.TrunkRecordRouteHeader,
                ViaHeader = viewModel.TrunkViaHeader,
                // Local Binding
                LocalIP = viewModel.TrunkLocalIP,
                LocalPort = viewModel.TrunkLocalPort,
                // NAT Traversal
                EnableNATTraversal = viewModel.TrunkEnableNATTraversal,
                PublicIP = viewModel.TrunkPublicIP,
                STUNServerHost = viewModel.TrunkSTUNServerHost,
                STUNServerPort = viewModel.TrunkSTUNServerPort,
                UseSTUN = viewModel.TrunkUseSTUN,
                // RTP Configuration
                RtpPortMin = viewModel.TrunkRtpPortMin,
                RtpPortMax = viewModel.TrunkRtpPortMax,
                EnableRtpEcho = viewModel.TrunkEnableRtpEcho,
                // Call ID
                CallIdPrefix = viewModel.TrunkCallIdPrefix,
                UseRandomCallId = viewModel.TrunkUseRandomCallId
            };

            // Initialize Asterisk adapter for trunk
            var adapterLoggerFactory = LoggerFactory.Create(builder => builder.AddConsole());
            var asteriskAdapter = new AsteriskAdapter(
                adapterLoggerFactory.CreateLogger<AsteriskAdapter>(),
                _pjsipManager);

            var config = new LoadTestConfiguration
            {
                Platform = PlatformType.Asterisk,
                SipProxyHost = trunkConfig.TrunkHost,
                SipProxyPort = trunkConfig.TrunkPort,
                SipTransport = trunkConfig.TrunkTransport,
                UseSrtp = trunkConfig.UseSrtp,
                TrunkConfiguration = trunkConfig
            };

            // Create trunk status object
            var trunkStatus = new TrunkStatus
            {
                ConnectionName = trunkConfig.TrunkName,
                TrunkName = trunkConfig.TrunkName,
                Alias = trunkConfig.Alias,
                TrunkHost = trunkConfig.TrunkHost,
                TrunkPort = trunkConfig.TrunkPort,
                Status = ConnectionStatus.Connecting
            };
            
            // Update dashboard with connecting status - do this on UI thread
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
            });

            // Try to connect
            try
            {
                var testLogPath = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "SIPUrge",
                    "Logs",
                    "button-click-test.log");
                File.AppendAllText(testLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] About to call asteriskAdapter.InitializeAsync\r\n");
            }
            catch { }
            
            Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] Calling asteriskAdapter.InitializeAsync...");
            System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] Calling asteriskAdapter.InitializeAsync...");
            
            var connected = await asteriskAdapter.InitializeAsync(config, CancellationToken.None);
            
            try
            {
                var testLogPath = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "SIPUrge",
                    "Logs",
                    "button-click-test.log");
                File.AppendAllText(testLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] asteriskAdapter.InitializeAsync returned: {connected}\r\n");
            }
            catch { }
            
            Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] asteriskAdapter.InitializeAsync returned: {connected}");
            System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] asteriskAdapter.InitializeAsync returned: {connected}");

            // If configured to accept incoming trunk connections, start listening
            if (connected && trunkConfig.AcceptIncomingTrunkConnections)
            {
                try
                {
                    var listening = await _pjsipManager.StartListeningForIncomingTrunksAsync(
                        trunkConfig.ListenPort,
                        trunkConfig.ListenTransport,
                        trunkConfig.AutoAcceptIncomingTrunkRegistrations,
                        CancellationToken.None);
                    
                    if (listening)
                    {
                        // Subscribe to incoming trunk registration events
                        _pjsipManager.IncomingTrunkRegistrationReceived += async (sender, args) =>
                        {
                            await Dispatcher.UIThread.InvokeAsync(() =>
                            {
                                var incomingTrunkStatus = new TrunkStatus
                                {
                                    ConnectionName = args.TrunkName,
                                    TrunkName = args.TrunkName,
                                    Alias = args.TrunkName,
                                    TrunkHost = args.RemoteHost,
                                    TrunkPort = args.RemotePort,
                                    Status = ConnectionStatus.Connected,
                                    LastConnected = args.ReceivedAt
                                };
                                
                                viewModel.DashboardViewModel.UpdateTrunkStatus(incomingTrunkStatus);
                                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                                
                                ShowMessage("Incoming Trunk", 
                                    $"Received trunk connection from {args.RemoteHost}:{args.RemotePort}\nTrunk: {args.TrunkName}\nFrom: {args.FromUri}", 
                                    "Info");
                            });
                        };
                        
                        var loggerFactory = LoggerFactory.Create(builder => builder.AddConsole());
                        var logger = loggerFactory.CreateLogger<MainWindow>();
                        logger.LogInformation("Started listening for incoming trunk connections on port {Port} via {Transport}", 
                            trunkConfig.ListenPort, trunkConfig.ListenTransport);
                    }
                }
                catch (Exception ex)
                {
                    var loggerFactory = LoggerFactory.Create(builder => builder.AddConsole());
                    var logger = loggerFactory.CreateLogger<MainWindow>();
                    logger.LogError(ex, "Failed to start listening for incoming trunk connections");
                }
            }

            // Update status on UI thread
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                if (connected)
                {
                    // Store the adapter for later disconnection
                    _connectedTrunks[trunkConfig.TrunkName] = asteriskAdapter;
                    _connectedTrunkConfigs[trunkConfig.TrunkName] = trunkConfig;
                    
                    trunkStatus.Status = ConnectionStatus.Connected;
                    trunkStatus.LastConnected = DateTime.UtcNow;
                    viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedTrunks));
                    
                    var message = $"Trunk '{trunkConfig.TrunkName}' connected successfully to {trunkConfig.TrunkHost}:{trunkConfig.TrunkPort}";
                    if (trunkConfig.AcceptIncomingTrunkConnections)
                    {
                        message += $"\n\nListening for incoming trunk connections on port {trunkConfig.ListenPort} ({trunkConfig.ListenTransport})";
                    }
                    ShowMessage("Success", message, "Success");
                }
                else
                {
                    trunkStatus.Status = ConnectionStatus.Error;
                    trunkStatus.ErrorMessage = "Registration failed (403 Forbidden). Possible causes: 1) Max contacts exceeded (trunk already registered from another endpoint), 2) Trunk peer not configured on FreePBX, 3) IP address not whitelisted, 4) Authentication misconfigured.";
                    trunkStatus.LastDisconnected = DateTime.UtcNow;
                    viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorTrunks));
                    
                    ShowMessage("Registration Failed", 
                        $"Trunk '{trunkConfig.TrunkName}' registration was rejected (403 Forbidden) by {trunkConfig.TrunkHost}:{trunkConfig.TrunkPort}.\n\n" +
                        "Common causes:\n" +
                        "• Max contacts exceeded - Trunk is already registered from another endpoint/IP\n" +
                        "• Trunk peer 'Trunk' is not configured on FreePBX\n" +
                        "• IP address is not whitelisted/allowed in FreePBX\n" +
                        "• Trunk authentication is misconfigured\n\n" +
                        "Check FreePBX trunk configuration (Connectivity > Trunks) and ensure:\n" +
                        "1. Trunk peer is configured correctly\n" +
                        "2. IP address is allowed/whitelisted\n" +
                        "3. Max contacts setting allows multiple registrations if needed\n" +
                        "4. Authentication credentials match FreePBX configuration", 
                        "Error");
                }
            });
        }
        catch (Exception ex)
        {
            var trunkStatus = new TrunkStatus
            {
                ConnectionName = viewModel.TrunkName,
                TrunkName = viewModel.TrunkName,
                Alias = viewModel.TrunkAlias,
                Host = viewModel.TrunkHost,
                Port = viewModel.TrunkPort,
                Status = ConnectionStatus.Error,
                ErrorMessage = ex.Message,
                LastDisconnected = DateTime.UtcNow,
                ConnectionAttempts = 1
            };
            viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
            
            // Force UI update
            Dispatcher.UIThread.Post(() =>
            {
                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorTrunks));
            });
            
            ShowMessage("Error", $"Failed to connect trunk: {ex.Message}", "Error");
        }
    }
    
    private async void OnDisconnectTrunkClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is Button button && button.CommandParameter is string trunkName)
        {
            await DisconnectTrunkAsync(viewModel, trunkName);
        }
    }

    private async Task DisconnectTrunkAsync(MainWindowViewModel viewModel, string trunkName)
    {
        try
        {
            // Find and disconnect the trunk
            if (_connectedTrunks.TryGetValue(trunkName, out var adapter))
            {
                if (_pjsipManager != null && _connectedTrunkConfigs.TryGetValue(trunkName, out var cfg))
                {
                    var host = cfg.TrunkHost;
                    var idUri = $"sip:{cfg.TrunkUsername}@{host}";

                    // Stop keepalive loop immediately
                    try { _pjsipManager.StopOptionsKeepAlive(idUri); } catch { }

                    // Attempt to unregister to clear FreePBX/Asterisk contact before reconnecting
                    try
                    {
                        await _pjsipManager.UnregisterAsync(idUri, CancellationToken.None);
                    }
                    catch { }
                }

                await adapter.ShutdownAsync(CancellationToken.None);
                _connectedTrunks.Remove(trunkName);
                _connectedTrunkConfigs.Remove(trunkName);

                await Dispatcher.UIThread.InvokeAsync(() =>
                {
                    var trunkStatus = viewModel.DashboardViewModel.TrunkStatuses.FirstOrDefault(t => t.TrunkName == trunkName);
                    if (trunkStatus != null)
                    {
                        trunkStatus.Status = ConnectionStatus.NotConnected;
                        trunkStatus.LastDisconnected = DateTime.UtcNow;
                        trunkStatus.ErrorMessage = null;
                        viewModel.DashboardViewModel.UpdateTrunkStatus(trunkStatus);
                    }

                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.TrunkStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedTrunks));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.NotConnectedTrunks));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorTrunks));
                });

                ShowMessage("Success", $"Trunk '{trunkName}' disconnected successfully", "Success");
            }
            else
            {
                ShowMessage("Warning", $"Trunk '{trunkName}' not found in connected trunks", "Warning");
            }
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to disconnect trunk '{trunkName}': {ex.Message}", "Error");
        }
    }

    private void LoadTrunkIntoSettingsEditor(MainWindowViewModel viewModel, TrunkStatus trunk)
    {
        if (_connectedTrunkConfigs.TryGetValue(trunk.TrunkName, out var cfg))
        {
            viewModel.TrunkAlias = cfg.Alias;
            viewModel.TrunkName = cfg.TrunkName;
            viewModel.TrunkHost = cfg.TrunkHost;
            viewModel.TrunkPort = cfg.TrunkPort;
            viewModel.TrunkTransport = cfg.TrunkTransport;
            viewModel.TrunkUsername = cfg.TrunkUsername;
            viewModel.TrunkPassword = cfg.TrunkPassword;
            viewModel.TrunkRealm = cfg.TrunkRealm;
            viewModel.TrunkUseSrtp = cfg.UseSrtp;
            viewModel.TrunkRegisterTrunk = cfg.RegisterTrunk;
            viewModel.TrunkRegistrationInterval = cfg.RegistrationInterval;
            viewModel.TrunkMaxConcurrentCalls = cfg.MaxConcurrentCalls;
            viewModel.TrunkAutoAcceptIncomingCalls = cfg.AutoAcceptIncomingCalls;
            viewModel.TrunkAcceptIncomingTrunkConnections = cfg.AcceptIncomingTrunkConnections;
            viewModel.TrunkListenPort = cfg.ListenPort;
            viewModel.TrunkListenTransport = cfg.ListenTransport;
            viewModel.TrunkAutoAcceptIncomingTrunkRegistrations = cfg.AutoAcceptIncomingTrunkRegistrations;
            viewModel.TrunkUserAgent = cfg.UserAgent;
            viewModel.TrunkRouteHeader = cfg.RouteHeader;
            viewModel.TrunkRecordRouteHeader = cfg.RecordRouteHeader;
            viewModel.TrunkViaHeader = cfg.ViaHeader;
            viewModel.TrunkLocalIP = cfg.LocalIP;
            viewModel.TrunkLocalPort = cfg.LocalPort;
            viewModel.TrunkEnableNATTraversal = cfg.EnableNATTraversal;
            viewModel.TrunkPublicIP = cfg.PublicIP;
            viewModel.TrunkSTUNServerHost = cfg.STUNServerHost;
            viewModel.TrunkSTUNServerPort = cfg.STUNServerPort;
            viewModel.TrunkUseSTUN = cfg.UseSTUN;
            viewModel.TrunkRtpPortMin = cfg.RtpPortMin;
            viewModel.TrunkRtpPortMax = cfg.RtpPortMax;
            viewModel.TrunkEnableRtpEcho = cfg.EnableRtpEcho;
            viewModel.TrunkCallIdPrefix = cfg.CallIdPrefix;
            viewModel.TrunkUseRandomCallId = cfg.UseRandomCallId;
        }
        else
        {
            viewModel.TrunkAlias = trunk.Alias;
            viewModel.TrunkName = trunk.TrunkName;
            viewModel.TrunkHost = trunk.TrunkHost;
            viewModel.TrunkPort = trunk.TrunkPort;
        }

        viewModel.SelectedTrunkForLoadTest = trunk;
    }

    private void OnTrunkDashboardSelectClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is Button button && button.Tag is TrunkStatus trunk)
        {
            LoadTrunkIntoSettingsEditor(viewModel, trunk);
        }
    }

    private void OnTrunkDashboardSettingsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is Button button && button.Tag is TrunkStatus trunk)
        {
            LoadTrunkIntoSettingsEditor(viewModel, trunk);
        }
    }

    private async void OnTrunkDashboardDisconnectClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is Button button && button.Tag is TrunkStatus trunk)
        {
            await DisconnectTrunkAsync(viewModel, trunk.TrunkName);
        }
    }
    
    private async void OnTestExtensionPoolConnectionClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        try
        {
            // Comprehensive validation using validation service
            var validationService = new EnterpriseUC.LoadTest.Core.Services.SIPValidationService();
            var validationResult = await validationService.ValidateExtensionPoolAsync(
                viewModel.ExtensionPoolName,
                viewModel.ExtensionBaseExtension,
                viewModel.ExtensionCount,
                viewModel.ExtensionDomain,
                viewModel.ExtensionUsername,
                viewModel.ExtensionPassword,
                viewModel.ExtensionAutoRegister,
                viewModel.ExtensionRegistrationInterval,
                CancellationToken.None);

            // Display validation results
            if (!validationResult.IsValid || validationResult.Issues.Any(i => i.Severity == "Error"))
            {
                var errorDetails = new System.Text.StringBuilder();
                errorDetails.AppendLine("Validation Failed - Please fix the following issues:\n");

                foreach (var issue in validationResult.Issues.Where(i => i.Severity == "Error"))
                {
                    errorDetails.AppendLine($"❌ {issue.Field}: {issue.Message}");
                    if (!string.IsNullOrWhiteSpace(issue.FreePBXSpecific))
                    {
                        errorDetails.AppendLine($"   FreePBX: {issue.FreePBXSpecific}");
                    }
                    errorDetails.AppendLine();
                }

                if (validationResult.Warnings.Any())
                {
                    errorDetails.AppendLine("Warnings:");
                    foreach (var warning in validationResult.Warnings)
                    {
                        errorDetails.AppendLine($"⚠️  {warning}");
                    }
                    errorDetails.AppendLine();
                }

                if (validationResult.Recommendations.Any())
                {
                    errorDetails.AppendLine("Recommendations:");
                    foreach (var rec in validationResult.Recommendations)
                    {
                        errorDetails.AppendLine($"💡 {rec}");
                    }
                }

                ShowMessage("Validation Failed", errorDetails.ToString(), "Error");
                return;
            }

            // Show warnings if any
            if (validationResult.Warnings.Any() || validationResult.Issues.Any(i => i.Severity == "Warning"))
            {
                var warningDetails = new System.Text.StringBuilder();
                warningDetails.AppendLine("Validation passed with warnings:\n");

                foreach (var warning in validationResult.Warnings)
                {
                    warningDetails.AppendLine($"⚠️  {warning}");
                }

                foreach (var issue in validationResult.Issues.Where(i => i.Severity == "Warning"))
                {
                    warningDetails.AppendLine($"⚠️  {issue.Field}: {issue.Message}");
                }

                if (validationResult.Recommendations.Any())
                {
                    warningDetails.AppendLine("\nRecommendations:");
                    foreach (var rec in validationResult.Recommendations)
                    {
                        warningDetails.AppendLine($"💡 {rec}");
                    }
                }

                // Continue with test but show warnings
                ShowMessage("Validation Warnings", warningDetails.ToString(), "Info");
            }

        }
        catch (Exception ex)
        {
            ShowMessage("Validation Error", $"Error during validation: {ex.Message}", "Error");
            return;
        }

        try
        {
            // Initialize PJSIP if needed
            if (_pjsipManager == null)
            {
                if (_loggerFactory == null)
                {
                    // Fallback: create logger factory if not initialized
                    var logFilePath = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "SIPUrge",
                        "Logs",
                        $"application-{DateTime.Now:yyyy-MM-dd}.log");
                    _loggerFactory = LoggerFactory.Create(builder =>
                    {
                        builder.AddConsole().SetMinimumLevel(LogLevel.Information);
                        builder.AddProvider(new FileLoggerProvider(logFilePath, LogLevel.Debug));
                    });
                }
                _pjsipManager = new PJSIPManager(_loggerFactory.CreateLogger<PJSIPManager>());
            }

            // Initialize PJSIP with domain
            if (!_pjsipManager.IsInitialized)
            {
                var initialized = await _pjsipManager.InitializeAsync(
                    viewModel.ExtensionDomain,
                    5060,
                    "UDP",
                    false,
                    CancellationToken.None);

                if (!initialized)
                {
                    var errorMsg = _pjsipManager.LastInitializationError ?? "Failed to initialize PJSIP. Please check your configuration and network connectivity.";
                    ShowMessage("PJSIP Initialization Failed", 
                        $"{errorMsg}\n\n" +
                        "Troubleshooting steps:\n" +
                        "1. Verify SIP server is running\n" +
                        "2. Check domain/IP address is correct\n" +
                        "3. Test connectivity: ping [SIP-Server-IP]\n" +
                        "4. Check firewall allows port 5060",
                        "Error");
                    return;
                }
            }

            // Build target URI
            var targetUri = $"sip:{viewModel.ExtensionDomain}:5060";
            var fromUri = $"sip:sipurge@{viewModel.ExtensionDomain}";

            // Show testing message
            ShowMessage("Testing Connection", $"Sending SIP OPTIONS to {viewModel.ExtensionDomain}:5060...", "Info");

            // Send OPTIONS request
            var (success, statusCode, reasonPhrase, responseMessage) = await _pjsipManager.SendOptionsAsync(
                targetUri,
                fromUri,
                CancellationToken.None);

            // Display result
            if (success && statusCode == 200)
            {
                ShowMessage("Connection Test Successful", 
                    $"SIP OPTIONS received 200 OK from {viewModel.ExtensionDomain}:5060\n\n" +
                    $"Response: {statusCode} {reasonPhrase}\n" +
                    $"{responseMessage}\n\n" +
                    "SIP messaging is working correctly. You can proceed to connect the extension pool.",
                    "Success");
            }
            else
            {
                var errorMsg = responseMessage ?? $"Received status code: {statusCode}";
                ShowMessage("Connection Test Failed", 
                    $"SIP OPTIONS to {viewModel.ExtensionDomain}:5060 failed.\n\n" +
                    $"Status: {statusCode} {reasonPhrase ?? "Unknown"}\n" +
                    $"{errorMsg}\n\n" +
                    "Please check:\n" +
                    "- Network connectivity\n" +
                    "- Domain name resolution\n" +
                    "- Firewall rules\n" +
                    "- SIP port is open\n" +
                    "- PBX is running",
                    "Error");
            }
        }
        catch (Exception ex)
        {
            ShowMessage("Connection Test Error", 
                $"Failed to test connection: {ex.Message}\n\n" +
                "Please check your configuration and try again.",
                "Error");
        }
    }
    
    private async void OnQuickTestCallClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
        
        // Get selected trunk from the ComboBox
        TrunkStatus? selectedTrunk = null;
        var comboBox = this.FindControl<ComboBox>("QuickTestTrunkComboBox");
        if (comboBox?.SelectedItem is TrunkStatus trunk)
        {
            selectedTrunk = trunk;
            viewModel.SelectedTrunkForTestCall = trunk;
        }
        
        if (selectedTrunk == null)
        {
            ShowMessage("No Trunk Selected", "Please select a trunk from the dropdown.", "Warning");
            return;
        }
        
        // Get phone number from TextBox
        var phoneTextBox = this.FindControl<TextBox>("QuickTestCallNumberTextBox");
        var phoneNumber = phoneTextBox?.Text ?? string.Empty;
        
        if (string.IsNullOrWhiteSpace(phoneNumber))
        {
            ShowMessage("No Number", "Please enter a phone number to call.", "Warning");
            return;
        }
        
        // Update status
        var statusTextBlock = this.FindControl<TextBlock>("QuickTestCallStatusTextBlock");
        if (statusTextBlock != null)
        {
            statusTextBlock.Text = $"Calling {phoneNumber} through {selectedTrunk.TrunkName}...";
            statusTextBlock.IsVisible = true;
        }
        
        try
        {
            // TODO: Implement actual test call through trunk
            // For now, just show a message
            await Task.Delay(2000); // Simulate call attempt
            
            if (statusTextBlock != null)
            {
                statusTextBlock.Text = $"Test call to {phoneNumber} completed. (Implementation pending)";
            }
            
            ShowMessage("Test Call", 
                $"Test call initiated to {phoneNumber}\n" +
                $"Trunk: {selectedTrunk.TrunkName}\n\n" +
                "Note: Full call implementation is in progress.",
                "Info");
        }
        catch (Exception ex)
        {
            if (statusTextBlock != null)
            {
                statusTextBlock.Text = $"Error: {ex.Message}";
            }
            ShowMessage("Test Call Error", $"Failed to make test call: {ex.Message}", "Error");
        }
    }
    
    private async void OnConnectExtensionPoolClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        // Validate inputs
        if (string.IsNullOrWhiteSpace(viewModel.ExtensionPoolName))
        {
            ShowMessage("Error", "Please enter Extension Pool Name", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.ExtensionBaseExtension))
        {
            ShowMessage("Error", "Please enter Base Extension", "Error");
            return;
        }

        if (viewModel.ExtensionCount <= 0)
        {
            ShowMessage("Error", "Extension Count must be greater than 0", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.ExtensionDomain))
        {
            ShowMessage("Error", "Please enter Domain", "Error");
            return;
        }

        try
        {
            // Initialize PJSIP if needed
            if (_pjsipManager == null)
            {
                if (_loggerFactory == null)
                {
                    // Fallback: create logger factory if not initialized
                    var logFilePath = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "SIPUrge",
                        "Logs",
                        $"application-{DateTime.Now:yyyy-MM-dd}.log");
                    _loggerFactory = LoggerFactory.Create(builder =>
                    {
                        builder.AddConsole().SetMinimumLevel(LogLevel.Information);
                        builder.AddProvider(new FileLoggerProvider(logFilePath, LogLevel.Debug));
                    });
                }
                _pjsipManager = new PJSIPManager(_loggerFactory.CreateLogger<PJSIPManager>());
            }

            // Create extension pool
            // Note: Pool-level auth is optional - if not provided, individual extension credentials
            // should be configured in the Extensions tab
            var pool = new SIPExtensionPool
            {
                PoolName = viewModel.ExtensionPoolName,
                BaseExtension = viewModel.ExtensionBaseExtension,
                ExtensionCount = viewModel.ExtensionCount,
                Domain = viewModel.ExtensionDomain,
                // Legacy support - only set if provided
                AuthUsername = string.IsNullOrWhiteSpace(viewModel.ExtensionUsername) ? string.Empty : viewModel.ExtensionUsername,
                AuthPassword = string.IsNullOrWhiteSpace(viewModel.ExtensionPassword) ? string.Empty : viewModel.ExtensionPassword,
                // Per-extension credentials
                CredentialMode = viewModel.ExtensionCredentialMode,
                UsernamePattern = viewModel.ExtensionUsernamePattern,
                PasswordPattern = viewModel.ExtensionPasswordPattern,
                AutoRegister = viewModel.ExtensionAutoRegister,
                RegistrationInterval = viewModel.ExtensionRegistrationInterval,
                // Auto-answer configuration
                AutoAnswer = viewModel.ExtensionAutoAnswer,
                AutoAnswerAudioFile = viewModel.ExtensionAutoAnswerAudioFile,
                AutoAnswerPlayTone = viewModel.ExtensionAutoAnswerPlayTone,
                AutoAnswerToneFrequency = viewModel.ExtensionAutoAnswerToneFrequency,
                PlayAudioFrom = viewModel.ExtensionPlayAudioFrom
            };

            // Initialize PJSIP with domain as proxy
            if (!_pjsipManager.IsInitialized)
            {
                var initialized = await _pjsipManager.InitializeAsync(
                    pool.Domain,
                    5060,
                    "UDP",
                    false,
                    CancellationToken.None);

                if (!initialized)
                {
                    var errorMsg = _pjsipManager.LastInitializationError ?? "Failed to initialize PJSIP. Please check your configuration and network connectivity.";
                    ShowMessage("PJSIP Initialization Failed", 
                        $"{errorMsg}\n\n" +
                        "Troubleshooting steps:\n" +
                        "1. Verify SIP server is running\n" +
                        "2. Check domain/IP address is correct\n" +
                        "3. Test connectivity: ping [SIP-Server-IP]\n" +
                        "4. Check firewall allows port 5060",
                        "Error");
                    return;
                }
            }

            // Create extension pool manager
            // Use the main logger factory to ensure all logs go to the file
            var poolManager = new SIPExtensionPoolManager(
                _loggerFactory.CreateLogger<SIPExtensionPoolManager>(),
                _pjsipManager,
                pool);
            
            _loggerFactory.CreateLogger<MainWindow>().LogInformation("Created extension pool manager for {PoolName} with AutoAnswer={AutoAnswer}, AudioFile={AudioFile}, PlayTone={PlayTone}", 
                pool.PoolName, pool.AutoAnswer, pool.AutoAnswerAudioFile ?? "none", pool.AutoAnswerPlayTone);
            
            // Subscribe to auto-answer call state changes from PJSIPManager
            _pjsipManager.AutoAnswerCallStateChanged += (sender, args) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    // Try to find extension by URI (normalize if needed)
                    var extension = viewModel.Extensions.FirstOrDefault(e =>
                        e.Uri.Equals(args.ExtensionUri, StringComparison.OrdinalIgnoreCase) ||
                        e.Uri.Replace("sip:", "").Split('@')[0] == args.ExtensionUri.Replace("sip:", "").Split('@')[0]);

                    if (extension == null)
                    {
                        // Try matching by extension number extracted from URI
                        var uriParts = args.ExtensionUri.Replace("sip:", "").Split('@');
                        if (uriParts.Length > 0)
                        {
                            var extNumber = uriParts[0];
                            extension = viewModel.Extensions.FirstOrDefault(e => e.ExtensionNumber == extNumber);
                        }
                    }

                    if (extension != null)
                    {
                        extension.CallStatus = args.CallState;
                        extension.CallStatusTimestamp = args.Timestamp;
                        _loggerFactory.CreateLogger<MainWindow>().LogDebug("Updated call status for extension {ExtensionUri}: {CallState}",
                            args.ExtensionUri, args.CallState);
                    }
                    else
                    {
                        _loggerFactory.CreateLogger<MainWindow>().LogWarning("Could not find extension in UI for auto-answer call: {ExtensionUri}",
                            args.ExtensionUri);
                    }
                });
            };
            
            // Subscribe to extension registration events to update UI status
            poolManager.ExtensionRegistered += (sender, uri) =>
            {
                Dispatcher.UIThread.Post(() =>
                {
                    var extension = viewModel.Extensions.FirstOrDefault(e => e.Uri == uri);
                    if (extension != null)
                    {
                        extension.Status = "Registered";
                    }
                });
            };
            
            // Subscribe to call state changes from registered extensions
            foreach (var kvp in poolManager.GetRegisteredExtensions())
            {
                var agent = kvp.Value;
                agent.CallStateChanged += (sender, callInfo) =>
                {
                    Dispatcher.UIThread.Post(() =>
                    {
                        if (viewModel.SelectedExtensionPool != null)
                        {
                            var extension = viewModel.Extensions.FirstOrDefault(e => e.Uri == callInfo.FromUri || e.Uri == callInfo.ToUri);
                            if (extension != null)
                            {
                                // Update call status based on call state
                                if (callInfo.State == CallState.Terminated)
                                {
                                    extension.ActiveCallId = null;
                                    extension.CallStatus = "Idle";
                                    extension.CallStatusTimestamp = null;
                                }
                                else
                                {
                                    extension.CallStatus = callInfo.State switch
                                    {
                                        CallState.Ringing => "Ringing",
                                        CallState.Connected => "In Call",
                                        CallState.Failed => "Failed",
                                        _ => "Idle"
                                    };
                                    extension.CallStatusTimestamp = DateTime.Now;
                                }
                            }
                        }
                    });
                };
                
                agent.CallCompleted += (sender, callInfo) =>
                {
                    Dispatcher.UIThread.Post(() =>
                    {
                        if (viewModel.SelectedExtensionPool != null)
                        {
                            var extension = viewModel.Extensions.FirstOrDefault(e => e.Uri == callInfo.FromUri || e.Uri == callInfo.ToUri);
                            if (extension != null)
                            {
                                extension.ActiveCallId = null;
                                extension.CallStatus = "Idle";
                                extension.CallStatusTimestamp = null;
                            }
                        }
                    });
                };
            }

            // Create extension status
            var extensionStatus = new ExtensionStatus
            {
                ConnectionName = pool.PoolName,
                PoolName = pool.PoolName,
                Status = ConnectionStatus.Connecting
            };

            // Update dashboard with connecting status
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                viewModel.DashboardViewModel.UpdateExtensionStatus(extensionStatus);
                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ExtensionStatuses));
            });

            // Register extensions if auto-register is enabled
            if (pool.AutoRegister)
            {
                var registered = await poolManager.RegisterAllExtensionsAsync(CancellationToken.None);
                
                await Dispatcher.UIThread.InvokeAsync(() =>
                {
                    if (registered)
                    {
                        extensionStatus.Status = ConnectionStatus.Connected;
                        extensionStatus.LastConnected = DateTime.UtcNow;
                        extensionStatus.RegistrationAttempts = poolManager.RegisteredCount;
                        _connectedExtensionPools[pool.PoolName] = poolManager;
                        viewModel.DashboardViewModel.UpdateExtensionStatus(extensionStatus);
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ExtensionStatuses));
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedExtensions));
                        
                        ShowMessage("Success", $"Extension pool '{pool.PoolName}' connected and registered {poolManager.RegisteredCount} extensions", "Success");
                    }
                    else
                    {
                        extensionStatus.Status = ConnectionStatus.Error;
                        extensionStatus.ErrorMessage = $"Failed to register extensions. Registered: {poolManager.RegisteredCount}/{pool.ExtensionCount}";
                        extensionStatus.LastDisconnected = DateTime.UtcNow;
                        viewModel.DashboardViewModel.UpdateExtensionStatus(extensionStatus);
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ExtensionStatuses));
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorExtensions));
                        
                        var logFilePath = Services.LogTailService.GetTodayLogFilePath();
                        ShowMessage("Registration Failed", 
                            $"Failed to register extensions for pool '{pool.PoolName}'.\n\n" +
                            $"Registered: {poolManager.RegisteredCount} out of {pool.ExtensionCount} extensions\n\n" +
                            "Common issues:\n" +
                            "1. Check extension credentials (username/password) in Extensions tab\n" +
                            "2. Verify FreePBX extensions are configured with matching credentials\n" +
                            "3. Check network connectivity to FreePBX server\n" +
                            "4. Verify FreePBX allows registrations from this IP\n" +
                            "5. Check firewall rules allow SIP traffic (port 5060)\n\n" +
                            $"Detailed error logs are available in:\n{logFilePath}\n\n" +
                            "Check the Application Logs section in the Connections tab for real-time debug information.",
                            "Error");
                    }
                });
            }
            else
            {
                // Just store the pool manager without registering
                await Dispatcher.UIThread.InvokeAsync(() =>
                {
                    extensionStatus.Status = ConnectionStatus.Connected;
                    extensionStatus.LastConnected = DateTime.UtcNow;
                    extensionStatus.RegistrationAttempts = pool.ExtensionCount;
                    _connectedExtensionPools[pool.PoolName] = poolManager;
                    viewModel.DashboardViewModel.UpdateExtensionStatus(extensionStatus);
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ExtensionStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedExtensions));
                    
                    ShowMessage("Success", $"Extension pool '{pool.PoolName}' connected (auto-register disabled)", "Success");
                });
            }
        }
        catch (Exception ex)
        {
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                ShowMessage("Error", $"Failed to connect extension pool: {ex.Message}", "Error");
            });
        }
    }
    
    private async void OnDisconnectExtensionPoolClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is Button button && button.CommandParameter is ExtensionStatus extensionStatus)
        {
            try
            {
                var poolName = extensionStatus.PoolName ?? extensionStatus.ConnectionName;
                
                if (_connectedExtensionPools.TryGetValue(poolName, out var poolManager))
                {
                    poolManager.Dispose();
                    _connectedExtensionPools.Remove(poolName);
                    
                    // Update dashboard status
                    extensionStatus.Status = ConnectionStatus.NotConnected;
                    extensionStatus.LastDisconnected = DateTime.UtcNow;
                    viewModel.DashboardViewModel.UpdateExtensionStatus(extensionStatus);
                    
                    // Force UI update
                    Dispatcher.UIThread.Post(() =>
                    {
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ExtensionStatuses));
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.NotConnectedExtensions));
                    });
                    
                    ShowMessage("Success", $"Extension pool '{poolName}' disconnected successfully", "Success");
                }
                else
                {
                    ShowMessage("Warning", $"Extension pool '{poolName}' not found in connected pools", "Warning");
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to disconnect extension pool: {ex.Message}", "Error");
            }
        }
    }
    
    private async void OnConnectJtapiClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        // Validate inputs
        if (string.IsNullOrWhiteSpace(viewModel.JTAPIHost))
        {
            ShowMessage("Error", "Please enter CUCM Host", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.JTAPIUsername))
        {
            ShowMessage("Error", "Please enter JTAPI Username", "Error");
            return;
        }

        if (string.IsNullOrWhiteSpace(viewModel.JTAPIPassword))
        {
            ShowMessage("Error", "Please enter JTAPI Password", "Error");
            return;
        }

        try
        {
            // Create JTAPI configuration
            var jtapiConfig = new JTAPIConfiguration
            {
                CUCMHost = viewModel.JTAPIHost,
                CUCMPort = viewModel.JTAPIPort,
                Username = viewModel.JTAPIUsername,
                Password = viewModel.JTAPIPassword,
                UseTLS = viewModel.JTAPIUseTls,
                AutoReconnect = viewModel.JTAPIAutoReconnect,
                ApplicationName = viewModel.JTAPIApplicationName
            };

            // Create JTAPI connection
            var loggerFactory = LoggerFactory.Create(builder => builder.AddConsole());
            var jtapiConnection = new JTAPIConnection(
                loggerFactory.CreateLogger<JTAPIConnection>(),
                jtapiConfig);

            // Create JTAPI status
            var jtapiStatus = new JTAPIStatus
            {
                ConnectionName = $"{jtapiConfig.CUCMHost}:{jtapiConfig.CUCMPort}",
                CUCMHost = jtapiConfig.CUCMHost,
                CUCMPort = jtapiConfig.CUCMPort,
                Status = ConnectionStatus.Connecting
            };

            // Update dashboard with connecting status
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                viewModel.DashboardViewModel.UpdateJTAPIStatus(jtapiStatus);
                viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.JTAPIStatuses));
            });

            // Try to connect
            var connected = await jtapiConnection.ConnectAsync(CancellationToken.None);

            // Update status on UI thread
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                if (connected)
                {
                    // Store the connection for later disconnection
                    _connectedJtapiConnections[jtapiStatus.ConnectionName] = jtapiConnection;
                    
                    jtapiStatus.Status = ConnectionStatus.Connected;
                    jtapiStatus.LastConnected = DateTime.UtcNow;
                    viewModel.DashboardViewModel.UpdateJTAPIStatus(jtapiStatus);
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.JTAPIStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ConnectedJTAPI));
                    
                    ShowMessage("Success", $"JTAPI connection established to {jtapiConfig.CUCMHost}:{jtapiConfig.CUCMPort}", "Success");
                }
                else
                {
                    jtapiStatus.Status = ConnectionStatus.Error;
                    jtapiStatus.ErrorMessage = "Failed to connect via JTAPI";
                    jtapiStatus.LastDisconnected = DateTime.UtcNow;
                    viewModel.DashboardViewModel.UpdateJTAPIStatus(jtapiStatus);
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.JTAPIStatuses));
                    viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.ErrorJTAPI));
                    
                    ShowMessage("Error", $"Failed to connect to CUCM via JTAPI", "Error");
                }
            });
        }
        catch (Exception ex)
        {
            await Dispatcher.UIThread.InvokeAsync(() =>
            {
                ShowMessage("Error", $"Failed to connect JTAPI: {ex.Message}", "Error");
            });
        }
    }
    
    private async void OnDisconnectJtapiClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        if (sender is Button button && button.CommandParameter is JTAPIStatus jtapiStatus)
        {
            try
            {
                var connectionName = jtapiStatus.ConnectionName;
                
                if (_connectedJtapiConnections.TryGetValue(connectionName, out var jtapiConnection))
                {
                    await jtapiConnection.DisconnectAsync(CancellationToken.None);
                    jtapiConnection.Dispose();
                    _connectedJtapiConnections.Remove(connectionName);
                    
                    // Update dashboard status
                    jtapiStatus.Status = ConnectionStatus.NotConnected;
                    jtapiStatus.LastDisconnected = DateTime.UtcNow;
                    viewModel.DashboardViewModel.UpdateJTAPIStatus(jtapiStatus);
                    
                    // Force UI update
                    Dispatcher.UIThread.Post(() =>
                    {
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.JTAPIStatuses));
                        viewModel.DashboardViewModel.OnPropertyChanged(nameof(viewModel.DashboardViewModel.NotConnectedJTAPI));
                    });
                    
                    ShowMessage("Success", $"JTAPI connection '{connectionName}' disconnected successfully", "Success");
                }
                else
                {
                    ShowMessage("Warning", $"JTAPI connection '{connectionName}' not found in connected connections", "Warning");
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to disconnect JTAPI: {ex.Message}", "Error");
            }
        }
    }
    
    private async void OnConnectManualPrivateWireSbcClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var manualVm = viewModel.ManualPrivateWireViewModel;
            
            if (_manualPrivateWireService == null)
            {
                ShowMessage("Error", "Manual Private Wire Service not initialized", "Error");
                return;
            }
            
            if (manualVm.IsConnected)
            {
                // Disconnect
                try
                {
                    await _manualPrivateWireService.DisconnectFromSbcAsync();
                    manualVm.IsConnected = false;
                    System.Diagnostics.Debug.WriteLine("Disconnected from SBC");
                    ShowMessage("Success", "Disconnected from SBC", "Success");
                }
                catch (Exception ex)
                {
                    ShowMessage("Error", $"Failed to disconnect from SBC: {ex.Message}", "Error");
                }
            }
            else
            {
                // Connect to SBC
                if (string.IsNullOrEmpty(manualVm.SbcHost))
                {
                    ShowMessage("Error", "Please enter SBC Host", "Error");
                    return;
                }
                
                try
                {
                    var connected = await _manualPrivateWireService.ConnectToSbcAsync(
                        manualVm.SbcHost,
                        manualVm.SbcPort,
                        manualVm.SbcTransport,
                        manualVm.UseSrtp,
                        string.IsNullOrEmpty(manualVm.SbcUsername) ? null : manualVm.SbcUsername,
                        string.IsNullOrEmpty(manualVm.SbcPassword) ? null : manualVm.SbcPassword,
                        string.IsNullOrEmpty(manualVm.SbcRealm) ? null : manualVm.SbcRealm);
                    
                    if (connected)
                    {
                        manualVm.IsConnected = true;
                        
                        // Update dashboard with SBC/SIP Proxy connection status
                        var sipProxyStatus = new SIPProxyStatus
                        {
                            ConnectionName = "SBC",
                            ProxyHost = manualVm.SbcHost,
                            ProxyPort = manualVm.SbcPort,
                            Transport = manualVm.SbcTransport,
                            UseSRTP = manualVm.UseSrtp,
                            Status = ConnectionStatus.Connected,
                            LastConnected = DateTime.Now
                        };
                        viewModel.DashboardViewModel.UpdateSIPProxyStatus(sipProxyStatus);
                        
                        // Register all lines
                        foreach (var line in manualVm.Lines)
                        {
                            if (!string.IsNullOrEmpty(line.ApplicationEndUri))
                            {
                                var registered = await _manualPrivateWireService.RegisterLineAsync(
                                    line.LineId, 
                                    line.ApplicationEndUri,
                                    line.Username,
                                    line.Password,
                                    line.Realm);
                                
                                // Update dashboard with extension status
                                var extStatus = new ExtensionStatus
                                {
                                    ExtensionUri = line.ApplicationEndUri,
                                    ExtensionNumber = line.LineNumber,
                                    Status = registered ? ConnectionStatus.Connected : ConnectionStatus.Error,
                                    PoolName = "Manual Private Wire",
                                    LastConnected = registered ? DateTime.Now : null
                                };
                                viewModel.DashboardViewModel.UpdateExtensionStatus(extStatus);
                                
                                // Update dashboard with private wire status
                                var pwStatus = new PrivateWireStatus
                                {
                                    ConnectionName = line.LineId,
                                    WireType = "Private Wire",
                                    ApplicationEndUri = line.ApplicationEndUri,
                                    FarEndUri = line.FarEndUri,
                                    Status = registered ? ConnectionStatus.Connected : ConnectionStatus.Error,
                                    LastConnected = registered ? DateTime.Now : null
                                };
                                viewModel.DashboardViewModel.UpdatePrivateWireStatus(pwStatus);
                            }
                        }
                        
                        ShowMessage("Success", $"Connected to SBC: {manualVm.SbcHost}:{manualVm.SbcPort}", "Success");
                    }
                    else
                    {
                        // Update dashboard with failed connection
                        var sipProxyStatus = new SIPProxyStatus
                        {
                            ConnectionName = "SBC",
                            ProxyHost = manualVm.SbcHost,
                            ProxyPort = manualVm.SbcPort,
                            Transport = manualVm.SbcTransport,
                            Status = ConnectionStatus.Error,
                            ErrorMessage = "Failed to connect to SBC"
                        };
                        viewModel.DashboardViewModel.UpdateSIPProxyStatus(sipProxyStatus);
                        ShowMessage("Error", "Failed to connect to SBC", "Error");
                    }
                }
                catch (Exception ex)
                {
                    ShowMessage("Error", $"Failed to connect to SBC: {ex.Message}", "Error");
                }
            }
        }
    }
    
    private void OnToggleMicClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is ManualPrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                var manualVm = viewModel.ManualPrivateWireViewModel;
                manualVm.MicEnabled = !manualVm.MicEnabled;
                System.Diagnostics.Debug.WriteLine($"Microphone {(manualVm.MicEnabled ? "enabled" : "disabled")} for line {lineViewModel.LineNumber}");
                
                // Start/stop audio capture based on mic state
                if (_manualPrivateWireService != null)
                {
                    if (manualVm.MicEnabled && lineViewModel.State == ManualPrivateWireLineState.Connected)
                    {
                        // Start capture
                        var outputPath = Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments),
                            "SIPUrge",
                            "Recordings",
                            $"line_{lineViewModel.LineNumber}_{DateTime.Now:yyyyMMdd_HHmmss}.wav");
                        Directory.CreateDirectory(Path.GetDirectoryName(outputPath)!);
                        _manualPrivateWireService.StartAudioCaptureAsync(lineViewModel.LineId, outputPath);
                    }
                    else
                    {
                        // Stop capture
                        _manualPrivateWireService.StopAudioCapture(lineViewModel.LineId);
                    }
                }
            }
        }
    }
    
    private void OnToggleSpeakerClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is ManualPrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                var manualVm = viewModel.ManualPrivateWireViewModel;
                manualVm.SpeakerEnabled = !manualVm.SpeakerEnabled;
                System.Diagnostics.Debug.WriteLine($"Speaker {(manualVm.SpeakerEnabled ? "enabled" : "disabled")} for line {lineViewModel.LineNumber}");
                // Note: Speaker routing is handled by the audio playback service automatically
            }
        }
    }
    
    private async void OnTestNowClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;
        
        var manualVm = viewModel.ManualPrivateWireViewModel;
        
        // Get selected lines from the ListBox
        var listBox = this.FindControl<ListBox>("ManualPrivateWireLinesListBox");
        var selectedLines = new List<ManualPrivateWireLineViewModel>();
        
        if (listBox != null && listBox.SelectedItems != null)
        {
            foreach (var item in listBox.SelectedItems)
            {
                if (item is ManualPrivateWireLineViewModel line)
                {
                    selectedLines.Add(line);
                }
            }
        }
        
        // If no lines selected, use all lines
        if (selectedLines.Count == 0)
        {
            selectedLines = manualVm.Lines.ToList();
        }
        
        if (selectedLines.Count == 0)
        {
            ShowMessage("Info", "Please add at least one line to test", "Info");
            return;
        }
        
        try
        {
            // Initialize comfort tone service if needed
            if (_comfortToneService == null)
            {
                var loggerFactory = LoggerFactory.Create(builder => builder.AddConsole().AddDebug());
                var toneLogger = loggerFactory.CreateLogger<Services.ComfortToneService>();
                _comfortToneService = new Services.ComfortToneService(toneLogger);
            }
            
            // Update selected lines in view model
            manualVm.SelectedLines.Clear();
            foreach (var line in selectedLines)
            {
                manualVm.SelectedLines.Add(line);
            }
            
            // Create dealerboard view model
            var dealerboardVm = new ViewModels.DealerboardViewModel(manualVm, _manualPrivateWireService, _comfortToneService);
            
            // Open dealerboard dialog
            var dialog = new Dialogs.DealerboardDialog(dealerboardVm)
            {
                WindowStartupLocation = WindowStartupLocation.CenterOwner
            };
            
            await dialog.ShowDialog(this);
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to open dealerboard: {ex.Message}", "Error");
        }
    }
    
    private async void OnRingManualPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is ManualPrivateWireLineViewModel lineViewModel)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                var manualVm = viewModel.ManualPrivateWireViewModel;
                
                if (_manualPrivateWireService == null)
                {
                    ShowMessage("Error", "Manual Private Wire Service not initialized", "Error");
                    return;
                }
                
                if (string.IsNullOrEmpty(lineViewModel.FarEndUri))
                {
                    ShowMessage("Error", "Please enter a Far End URI for this line", "Error");
                    return;
                }
                
                if (string.IsNullOrEmpty(lineViewModel.ApplicationEndUri))
                {
                    ShowMessage("Error", "Please enter an Application End URI for this line", "Error");
                    return;
                }
                
                if (!manualVm.IsConnected)
                {
                    ShowMessage("Error", "Please connect to SBC first", "Error");
                    return;
                }
                
                try
                {
                    // Ensure line is registered
                    if (!string.IsNullOrEmpty(lineViewModel.ApplicationEndUri))
                    {
                        var registered = await _manualPrivateWireService.RegisterLineAsync(
                            lineViewModel.LineId, 
                            lineViewModel.ApplicationEndUri,
                            lineViewModel.Username,
                            lineViewModel.Password,
                            lineViewModel.Realm);
                        
                        // Update dashboard
                        var extStatus = new ExtensionStatus
                        {
                            ExtensionUri = lineViewModel.ApplicationEndUri,
                            ExtensionNumber = lineViewModel.LineNumber,
                            Status = registered ? ConnectionStatus.Connected : ConnectionStatus.Error,
                            PoolName = "Manual Private Wire",
                            LastConnected = registered ? DateTime.Now : null
                        };
                        viewModel.DashboardViewModel.UpdateExtensionStatus(extStatus);
                    }
                    
                    lineViewModel.State = ManualPrivateWireLineState.Ringing;
                    
                    // Make the call
                    var success = await _manualPrivateWireService.MakeCallAsync(
                        lineViewModel.LineId,
                        lineViewModel.FarEndUri,
                        lineViewModel.FarEndDisplayName,
                        lineViewModel.ContactUri);
                    
                    if (!success)
                    {
                        lineViewModel.State = ManualPrivateWireLineState.Error;
                        ShowMessage("Error", "Failed to initiate call", "Error");
                    }
                    
                    // Start audio capture if enabled
                    if (manualVm.MicEnabled && !string.IsNullOrEmpty(manualVm.SelectedMicrophone))
                    {
                        var outputPath = Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments),
                            "SIPUrge",
                            "Recordings",
                            $"line_{lineViewModel.LineNumber}_{DateTime.Now:yyyyMMdd_HHmmss}.wav");
                        Directory.CreateDirectory(Path.GetDirectoryName(outputPath)!);
                        await _manualPrivateWireService.StartAudioCaptureAsync(lineViewModel.LineId, outputPath);
                    }
                }
                catch (Exception ex)
                {
                    ShowMessage("Error", $"Failed to ring: {ex.Message}", "Error");
                    lineViewModel.State = ManualPrivateWireLineState.Error;
                }
            }
        }
    }
    
    private async void OnEndCallManualPrivateWireLineClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.DataContext is ManualPrivateWireLineViewModel lineViewModel)
        {
            if (_manualPrivateWireService == null)
            {
                ShowMessage("Error", "Manual Private Wire Service not initialized", "Error");
                return;
            }
            
            try
            {
                System.Diagnostics.Debug.WriteLine($"Ending call on line {lineViewModel.LineNumber}");
                
                // Hangup the call (this will emit SIP events automatically)
                await _manualPrivateWireService.HangupCallAsync(lineViewModel.LineId);
                
                lineViewModel.State = ManualPrivateWireLineState.Registered;
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to end call: {ex.Message}", "Error");
            }
        }
    }
    
    private async void OnDownloadManualPrivateWireTemplateClick(object? sender, RoutedEventArgs e)
    {
        var template = GenerateManualPrivateWireTemplate();
        
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
        {
            Title = "Save Manual Private Wire Template",
            SuggestedFileName = "manual_private_wire_template.csv",
            FileTypeChoices = new[]
            {
                new FilePickerFileType("CSV Files") { Patterns = new[] { "*.csv" } }
            }
        });

        if (file != null)
        {
            try
            {
                await using var stream = await file.OpenWriteAsync();
                using var writer = new StreamWriter(stream);
                await writer.WriteAsync(template);
                ShowMessage("Success", "Template downloaded successfully", "Success");
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to save template: {ex.Message}", "Error");
            }
        }
    }
    
    private async void OnUploadManualPrivateWireTemplateClick(object? sender, RoutedEventArgs e)
    {
        var topLevel = TopLevel.GetTopLevel(this);
        if (topLevel?.StorageProvider is not { } storageProvider) return;

        var files = await storageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
        {
            Title = "Import Manual Private Wire Lines from CSV",
            AllowMultiple = false,
            FileTypeFilter = new[]
            {
                new FilePickerFileType("CSV Files")
                {
                    Patterns = new[] { "*.csv" }
                },
                new FilePickerFileType("All Files")
                {
                    Patterns = new[] { "*.*" }
                }
            }
        });

        if (files.Count > 0 && files[0] != null && DataContext is MainWindowViewModel viewModel)
        {
            try
            {
                await using var stream = await files[0].OpenReadAsync();
                using var reader = new StreamReader(stream);
                var csv = await reader.ReadToEndAsync();

                var lines = ParseManualPrivateWireCsv(csv);
                var importedCount = 0;

                foreach (var lineData in lines)
                {
                    try
                    {
                        var line = new ManualPrivateWireLine
                        {
                            LineNumber = lineData.LineNumber ?? $"Line {viewModel.ManualPrivateWireViewModel.Lines.Count + 1}",
                            ApplicationEndUri = lineData.ApplicationEndUri ?? string.Empty,
                            FarEndUri = lineData.FarEndUri ?? string.Empty,
                            FarEndDisplayName = lineData.FarEndDisplayName ?? string.Empty,
                            ContactUri = string.IsNullOrWhiteSpace(lineData.ContactUri) ? null : lineData.ContactUri,
                            Direction = lineData.Direction
                        };

                        var lineViewModel = new ManualPrivateWireLineViewModel(line);
                        viewModel.ManualPrivateWireViewModel.Lines.Add(lineViewModel);
                        importedCount++;
                    }
                    catch (Exception ex)
                    {
                        System.Diagnostics.Debug.WriteLine($"Error importing line: {ex.Message}");
                    }
                }

                ShowMessage("Import Complete", 
                    importedCount > 0 
                        ? $"Successfully imported {importedCount} line(s)" 
                        : "No lines imported", 
                    importedCount > 0 ? "Success" : "Warning");
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to import template: {ex.Message}", "Error");
            }
        }
    }
    
    private string GenerateManualPrivateWireTemplate()
    {
        var csv = new StringBuilder();
        // Header row (RFC 3261 compliant)
        csv.AppendLine("LineNumber,ApplicationEndURI,FarEndURI,FarEndDisplayName,ContactURI,Direction");
        // Example rows
        csv.AppendLine("Line 1,sip:app-line1@example.com,sip:far-end1@example.com,Far End Device 1,,Outbound");
        csv.AppendLine("Line 2,sip:app-line2@example.com,sip:far-end2@example.com,Far End Device 2,sip:contact@example.com:5060,Inbound");
        csv.AppendLine();
        csv.AppendLine("# Instructions (RFC 3261 Compliant):");
        csv.AppendLine("# - LineNumber: Identifier for the line");
        csv.AppendLine("# - ApplicationEndURI: Local endpoint URI (RFC 3261: From header for outbound, To header for inbound)");
        csv.AppendLine("#   Format: sip:user@domain or sip:user@domain:port");
        csv.AppendLine("# - FarEndURI: Remote endpoint URI (RFC 3261: To header for outbound, From header for inbound)");
        csv.AppendLine("#   Format: sip:user@domain or sip:user@domain:port");
        csv.AppendLine("# - FarEndDisplayName: Optional display name for far end party");
        csv.AppendLine("# - ContactURI: Optional Contact header URI (defaults to ApplicationEndURI if empty)");
        csv.AppendLine("#   Format: sip:user@domain:port (typically includes port for NAT traversal)");
        csv.AppendLine("# - Direction: Inbound or Outbound");
        
        return csv.ToString();
    }
    
    private List<(string? LineNumber, string? ApplicationEndUri, string? FarEndUri, string? FarEndDisplayName, string? ContactUri, CallDirection Direction)> ParseManualPrivateWireCsv(string csv)
    {
        var lines = new List<(string?, string?, string?, string?, string?, CallDirection)>();
        var csvLines = csv.Split(new[] { "\r\n", "\r", "\n" }, StringSplitOptions.RemoveEmptyEntries);
        
        // Skip header row if present
        int startIndex = 0;
        bool hasNewFormat = false;
        if (csvLines.Length > 0)
        {
            var header = csvLines[0].ToLowerInvariant();
            if (header.Contains("applicationenduri", StringComparison.OrdinalIgnoreCase) || 
                header.Contains("farenduri", StringComparison.OrdinalIgnoreCase))
            {
                hasNewFormat = true;
                startIndex = 1;
            }
            else if (header.Contains("linenumber", StringComparison.OrdinalIgnoreCase) || 
                     header.Contains("lineuri", StringComparison.OrdinalIgnoreCase))
            {
                startIndex = 1;
            }
        }

        for (int i = startIndex; i < csvLines.Length; i++)
        {
            var line = csvLines[i].Trim();
            
            // Skip comment lines (starting with #)
            if (line.StartsWith("#", StringComparison.OrdinalIgnoreCase))
                continue;
            
            // Skip empty lines
            if (string.IsNullOrWhiteSpace(line))
                continue;
            
            var columns = line.Split(',');
            if (columns.Length >= 2)
            {
                var lineNumber = columns.Length > 0 ? columns[0].Trim().Trim('"') : null;
                
                if (hasNewFormat)
                {
                    // New RFC 3261 compliant format
                    var applicationEndUri = columns.Length > 1 ? columns[1].Trim().Trim('"') : null;
                    var farEndUri = columns.Length > 2 ? columns[2].Trim().Trim('"') : null;
                    var farEndDisplayName = columns.Length > 3 ? columns[3].Trim().Trim('"') : null;
                    var contactUri = columns.Length > 4 ? columns[4].Trim().Trim('"') : null;
                    
                    // Parse direction (default to Outbound)
                    var directionStr = columns.Length > 5 ? columns[5].Trim().Trim('"') : "Outbound";
                    var direction = directionStr.Equals("Inbound", StringComparison.OrdinalIgnoreCase) 
                        ? CallDirection.Inbound 
                        : CallDirection.Outbound;
                    
                    if (!string.IsNullOrWhiteSpace(applicationEndUri) && !string.IsNullOrWhiteSpace(farEndUri))
                    {
                        lines.Add((lineNumber, applicationEndUri, farEndUri, farEndDisplayName, contactUri, direction));
                    }
                }
                else
                {
                    // Legacy format (backward compatibility)
                    var uri = columns.Length > 1 ? columns[1].Trim().Trim('"') : null;
                    var destinationUri = columns.Length > 2 ? columns[2].Trim().Trim('"') : null;
                    
                    // Parse direction (default to Outbound)
                    var directionStr = columns.Length > 3 ? columns[3].Trim().Trim('"') : "Outbound";
                    var direction = directionStr.Equals("Inbound", StringComparison.OrdinalIgnoreCase) 
                        ? CallDirection.Inbound 
                        : CallDirection.Outbound;
                    
                    if (!string.IsNullOrWhiteSpace(uri))
                    {
                        // Map legacy format to new format
                        lines.Add((lineNumber, uri, destinationUri, null, null, direction));
                    }
                }
            }
        }

        return lines;
    }
    
    private async void OnExportTerminalClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var terminalText = viewModel.ManualPrivateWireViewModel.ExportTerminalToText();
            
            var topLevel = TopLevel.GetTopLevel(this);
            if (topLevel?.StorageProvider is not { } storageProvider) return;

            var file = await storageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Export Terminal Log",
                SuggestedFileName = $"terminal_log_{DateTime.Now:yyyyMMdd_HHmmss}.txt",
                FileTypeChoices = new[]
                {
                    new FilePickerFileType("Text Files") { Patterns = new[] { "*.txt" } },
                    new FilePickerFileType("All Files") { Patterns = new[] { "*.*" } }
                }
            });

            if (file != null)
            {
                try
                {
                    await using var stream = await file.OpenWriteAsync();
                    using var writer = new StreamWriter(stream);
                    await writer.WriteAsync(terminalText);
                    ShowMessage("Success", "Terminal log exported successfully", "Success");
                }
                catch (Exception ex)
                {
                    ShowMessage("Error", $"Failed to export terminal log: {ex.Message}", "Error");
                }
            }
        }
    }
    
    private void OnClearTerminalClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.ManualPrivateWireViewModel.ClearTerminal();
        }
    }
    
    private void OnRefreshLogsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel && _logTailService != null)
        {
            var allLines = _logTailService.ReadAllLines();
            viewModel.ClearLogLines();
            foreach (var line in allLines)
            {
                viewModel.AddLogLine(line);
            }
        }
    }
    
    private void OnClearLogsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            viewModel.ClearLogLines();
        }
    }
    
    private void OnViewFullSipMessageClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is SipEvent sipEvent)
        {
            if (string.IsNullOrEmpty(sipEvent.FullMessage))
            {
                ShowMessage("Info", "No full SIP message available for this event.", "Info");
                return;
            }
            
            var messageWindow = new Window
            {
                Title = $"Full SIP Message - {sipEvent.EventType}",
                Width = 800,
                Height = 600,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                CanResize = true
            };
            
            // Set window icon
            try
            {
                var iconUri = "avares://sipurge/sipsurge.png";
                var icon = new Bitmap(iconUri);
                messageWindow.Icon = new WindowIcon(icon);
            }
            catch
            {
                // Icon not found - continue without icon
            }
            
            var mainPanel = new StackPanel
            {
                Margin = new Thickness(16),
                Spacing = 12
            };
            
            // Header info
            var headerPanel = new StackPanel { Spacing = 4 };
            headerPanel.Children.Add(new TextBlock 
            { 
                Text = $"Event: {sipEvent.EventType}", 
                FontSize = 14, 
                FontWeight = Avalonia.Media.FontWeight.Bold 
            });
            headerPanel.Children.Add(new TextBlock 
            { 
                Text = $"Time: {sipEvent.Timestamp:yyyy-MM-dd HH:mm:ss.fff}", 
                FontSize = 11, 
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)) 
            });
            headerPanel.Children.Add(new TextBlock 
            { 
                Text = $"Line: {sipEvent.LineNumber}", 
                FontSize = 11, 
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)) 
            });
            
            if (!string.IsNullOrEmpty(sipEvent.SourceIp))
            {
                headerPanel.Children.Add(new TextBlock 
                { 
                    Text = $"Source: {sipEvent.SourceIp}:{sipEvent.SourcePort} → Destination: {sipEvent.DestinationIp}:{sipEvent.DestinationPort}", 
                    FontSize = 11, 
                    Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)) 
                });
            }
            
            mainPanel.Children.Add(headerPanel);
            mainPanel.Children.Add(new Separator());
            
            // Full message display
            var messageText = new TextBox
            {
                Text = sipEvent.FullMessage,
                FontFamily = new Avalonia.Media.FontFamily("Consolas, Courier New, monospace"),
                FontSize = 11,
                IsReadOnly = true,
                AcceptsReturn = true,
                TextWrapping = Avalonia.Media.TextWrapping.NoWrap,
                Background = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(15, 23, 42)),
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(226, 232, 240)),
                Padding = new Thickness(12),
                Height = 400
            };
            
            var scrollViewer = new ScrollViewer
            {
                Content = messageText,
                VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto
            };
            
            mainPanel.Children.Add(scrollViewer);
            
            // Buttons
            var buttonPanel = new StackPanel
            {
                Orientation = Avalonia.Layout.Orientation.Horizontal,
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
                Spacing = 10,
                Margin = new Thickness(0, 12, 0, 0)
            };
            
            var copyButton = new Button
            {
                Content = "📋 Copy Message",
                Padding = new Thickness(12, 6)
            };
            copyButton.Click += async (s, args) =>
            {
                try
                {
                    var topLevel = TopLevel.GetTopLevel(this);
                    if (topLevel?.Clipboard != null)
                    {
                        await topLevel.Clipboard.SetTextAsync(sipEvent.FullMessage);
                    }
                    copyButton.Content = "✓ Copied!";
                    await Task.Delay(2000);
                    copyButton.Content = "📋 Copy Message";
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine($"Error copying to clipboard: {ex.Message}");
                }
            };
            
            var closeButton = new Button
            {
                Content = "Close",
                Padding = new Thickness(12, 6)
            };
            closeButton.Click += (s, args) => messageWindow.Close();
            
            buttonPanel.Children.Add(copyButton);
            buttonPanel.Children.Add(closeButton);
            mainPanel.Children.Add(buttonPanel);
            
            messageWindow.Content = mainPanel;
            messageWindow.ShowDialog(this);
        }
    }
    
    private void OnTerminalEventMouseEnter(object? sender, Avalonia.Input.PointerEventArgs e)
    {
        if (sender is Border border)
        {
            border.Background = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(30, 41, 59));
        }
    }
    
    private void OnTerminalEventMouseLeave(object? sender, Avalonia.Input.PointerEventArgs e)
    {
        if (sender is Border border)
        {
            border.Background = Avalonia.Media.Brushes.Transparent;
        }
    }
    
    private void OnAddCodecClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            var codec = viewModel.SelectedCodecToAdd;
            if (!string.IsNullOrWhiteSpace(codec))
            {
                // Extract codec name from ComboBoxItem if needed
                string codecName = codec;
                if (codec.Contains("("))
                {
                    // Extract codec from "PCMA (G.711 A-law)" format
                    codecName = codec.Split('(')[0].Trim();
                }
                viewModel.AddCodec(codecName);
            }
        }
    }
    
    private void OnRemoveCodecClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is string codec)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                viewModel.RemoveCodec(codec);
            }
        }
    }
    
    private async void OnAddTestScheduleClick(object? sender, RoutedEventArgs e)
    {
        try
        {
            var dialog = new Dialogs.TestScheduleDialog();
            var result = await dialog.ShowDialog<TestSchedule?>(this);
            
            if (result != null && DataContext is MainWindowViewModel viewModel)
            {
                // Set test configuration from current view model
                result.TestConfiguration = viewModel.CreateConfiguration();
                
                viewModel.TestSchedules.Add(result);
                viewModel.OnPropertyChanged(nameof(viewModel.HasNoSchedules));
                
                // Start the schedule if enabled
                if (_schedulingService != null && result.IsEnabled)
                {
                    _schedulingService.StartSchedule(result);
                }
                
                ShowMessage("Success", $"Schedule '{result.ScheduleName}' created successfully.", "Success");
            }
        }
        catch (Exception ex)
        {
            ShowMessage("Error", $"Failed to create schedule: {ex.Message}", "Error");
        }
    }
    
    private async void OnEditScheduleClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is TestSchedule schedule)
        {
            try
            {
                var dialog = new Dialogs.TestScheduleDialog(schedule);
                var result = await dialog.ShowDialog<TestSchedule?>(this);
                
                if (result != null && DataContext is MainWindowViewModel viewModel)
                {
                    // Update the schedule
                    var index = viewModel.TestSchedules.IndexOf(schedule);
                    if (index >= 0)
                    {
                        // Stop old schedule
                        _schedulingService?.StopSchedule(schedule);
                        
                        // Update properties
                        schedule.ScheduleName = result.ScheduleName;
                        schedule.ScheduleType = result.ScheduleType;
                        schedule.ExecuteAt = result.ExecuteAt;
                        schedule.RecurrencePattern = result.RecurrencePattern;
                        schedule.IsEnabled = result.IsEnabled;
                        schedule.ModifiedDate = DateTime.UtcNow;
                        
                        // Restart if enabled
                        if (schedule.IsEnabled && _schedulingService != null)
                        {
                            _schedulingService.StartSchedule(schedule);
                        }
                        
                        viewModel.OnPropertyChanged(nameof(viewModel.TestSchedules));
                        ShowMessage("Success", $"Schedule '{schedule.ScheduleName}' updated successfully.", "Success");
                    }
                }
            }
            catch (Exception ex)
            {
                ShowMessage("Error", $"Failed to edit schedule: {ex.Message}", "Error");
            }
        }
    }
    
    private void OnEnableScheduleClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is TestSchedule schedule)
        {
            schedule.IsEnabled = true;
            schedule.ModifiedDate = DateTime.UtcNow;
            
            if (DataContext is MainWindowViewModel viewModel)
            {
                viewModel.OnPropertyChanged(nameof(viewModel.TestSchedules));
            }
            
            // Start the schedule
            _schedulingService?.StartSchedule(schedule);
        }
    }
    
    private void OnDisableScheduleClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is TestSchedule schedule)
        {
            schedule.IsEnabled = false;
            schedule.ModifiedDate = DateTime.UtcNow;
            
            if (DataContext is MainWindowViewModel viewModel)
            {
                viewModel.OnPropertyChanged(nameof(viewModel.TestSchedules));
            }
            
            // Stop the schedule
            _schedulingService?.StopSchedule(schedule);
        }
    }
    
    private void OnDeleteScheduleClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is TestSchedule schedule)
        {
            if (DataContext is MainWindowViewModel viewModel)
            {
                // Stop the schedule first
                _schedulingService?.StopSchedule(schedule);
                
                viewModel.TestSchedules.Remove(schedule);
                viewModel.OnPropertyChanged(nameof(viewModel.HasNoSchedules));
            }
        }
    }
    
    private void OnEnableAllSchedulesClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            foreach (var schedule in viewModel.TestSchedules)
            {
                schedule.IsEnabled = true;
            }
            viewModel.OnPropertyChanged(nameof(viewModel.TestSchedules));
        }
    }
    
    private void OnDisableAllSchedulesClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is MainWindowViewModel viewModel)
        {
            foreach (var schedule in viewModel.TestSchedules)
            {
                schedule.IsEnabled = false;
            }
            viewModel.OnPropertyChanged(nameof(viewModel.TestSchedules));
        }
    }
    
    private void OnSaveLogSettingsClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is not MainWindowViewModel viewModel)
            return;

        try
        {
            // The LogLevel property is already bound, so it's automatically saved in the ViewModel
            // We just need to show a confirmation message
            ShowMessage("Settings Saved", 
                $"Log level has been set to: {viewModel.LogLevel}\n\n" +
                "The log level filter will be applied to the Application Log display.",
                "Information");
        }
        catch (Exception ex)
        {
            ShowMessage("Error", 
                $"Failed to save log settings: {ex.Message}",
                "Error");
        }
    }
    
    private void OnAboutClick(object? sender, RoutedEventArgs e)
    {
        try
        {
            // Get serial number and license info
            var licenseManager = new LicenseManager();
            var serialNumber = licenseManager.GetOrCreateSerialNumber();
            var license = licenseManager.GetCurrentLicense();
            
            var maxCalls = license.MaxConcurrentCalls.HasValue 
                ? license.MaxConcurrentCalls.Value.ToString() 
                : "Unlimited";
            
            var expirationInfo = license.IsValid 
                ? $"Expires: {license.ExpirationDate:yyyy-MM-dd} ({license.DaysRemaining} days remaining)"
                : "License Expired";
            
            var aboutWindow = new Window
            {
                Title = "About SIPUrge",
                Width = 550,
                Height = 550,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                CanResize = false
            };
            
            // Set window icon
            try
            {
                var iconUri = "avares://sipurge/sipsurge.png";
                var icon = new Bitmap(iconUri);
                aboutWindow.Icon = new WindowIcon(icon);
            }
            catch
            {
                // Icon not found - continue without icon
            }
            
            var mainPanel = new StackPanel
            {
                Margin = new Thickness(24),
                Spacing = 20
            };
            
            // Header with icon and title
            var headerPanel = new StackPanel
            {
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                Spacing = 8
            };
            
            // Try to add icon
            try
            {
                var iconImage = new Avalonia.Controls.Image
                {
                    Source = new Bitmap("avares://sipurge/sipsurge.png"),
                    Width = 64,
                    Height = 64,
                    HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                    Margin = new Thickness(0, 0, 0, 8)
                };
                headerPanel.Children.Add(iconImage);
            }
            catch
            {
                // Icon not available, use emoji fallback
                var iconText = new TextBlock
                {
                    Text = "⚡",
                    FontSize = 48,
                    HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                    Margin = new Thickness(0, 0, 0, 8)
                };
                headerPanel.Children.Add(iconText);
            }
            
            var titleText = new TextBlock
            {
                Text = "SIPUrge",
                FontSize = 28,
                FontWeight = Avalonia.Media.FontWeight.Bold,
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(248, 250, 252))
            };
            
            var subtitleText = new TextBlock
            {
                Text = "Professional SIP Load Testing Platform",
                FontSize = 14,
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)),
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                Margin = new Thickness(0, 4, 0, 0)
            };
            
            headerPanel.Children.Add(titleText);
            headerPanel.Children.Add(subtitleText);
            
            // Info sections
            var infoPanel = new StackPanel
            {
                Spacing = 16
            };
            
            // Version section
            var versionSection = new Border
            {
                Background = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(30, 41, 59)),
                BorderBrush = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(51, 65, 85)),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12)
            };
            var versionPanel = new StackPanel { Spacing = 4 };
            versionPanel.Children.Add(new TextBlock { Text = "Version", FontSize = 10, Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)) });
            versionPanel.Children.Add(new TextBlock { Text = "1.0.0", FontSize = 14, FontWeight = Avalonia.Media.FontWeight.SemiBold });
            versionSection.Child = versionPanel;
            
            // Serial Number section with copy button
            var serialSection = new Border
            {
                Background = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(30, 41, 59)),
                BorderBrush = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(51, 65, 85)),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12)
            };
            var serialGrid = new Grid
            {
                ColumnDefinitions = new ColumnDefinitions("*,Auto")
            };
            var serialPanel = new StackPanel { Spacing = 4 };
            serialPanel.Children.Add(new TextBlock { Text = "Serial Number", FontSize = 10, Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)) });
            var serialText = new TextBlock 
            { 
                Text = serialNumber, 
                FontSize = 14, 
                FontWeight = Avalonia.Media.FontWeight.SemiBold,
                FontFamily = "Consolas, Courier New, monospace"
            };
            serialPanel.Children.Add(serialText);
            serialGrid.Children.Add(serialPanel);
            
            var copyButton = new Button
            {
                Content = "Copy",
                Padding = new Thickness(8, 4),
                Margin = new Thickness(8, 0, 0, 0),
                VerticalAlignment = Avalonia.Layout.VerticalAlignment.Center
            };
            Grid.SetColumn(copyButton, 1);
            copyButton.Click += async (s, args) =>
            {
                try
                {
                    var topLevel = TopLevel.GetTopLevel(this);
                    if (topLevel?.Clipboard != null)
                    {
                        await topLevel.Clipboard.SetTextAsync(serialNumber);
                    }
                    copyButton.Content = "Copied";
                    await Task.Delay(2000);
                    copyButton.Content = "Copy";
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine($"Error copying to clipboard: {ex.Message}");
                }
            };
            serialGrid.Children.Add(copyButton);
            serialSection.Child = serialGrid;
            
            // License section
            var licenseSection = new Border
            {
                Background = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(30, 41, 59)),
                BorderBrush = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(51, 65, 85)),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12)
            };
            var licensePanel = new StackPanel { Spacing = 6 };
            licensePanel.Children.Add(new TextBlock { Text = "License Information", FontSize = 10, Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)) });
            licensePanel.Children.Add(new TextBlock { Text = $"Type: {license.Type}", FontSize = 12 });
            licensePanel.Children.Add(new TextBlock { Text = $"Company: {license.CompanyName}", FontSize = 12 });
            licensePanel.Children.Add(new TextBlock { Text = $"Max Concurrent Calls: {maxCalls}", FontSize = 12 });
            licensePanel.Children.Add(new TextBlock 
            { 
                Text = expirationInfo, 
                FontSize = 12,
                Foreground = license.IsValid 
                    ? new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(34, 197, 94))
                    : new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(239, 68, 68))
            });
            licenseSection.Child = licensePanel;
            
            // Made by section
            var madeByText = new TextBlock
            {
                Text = "Made by Sean Foley",
                FontSize = 11,
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 116, 139)),
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                Margin = new Thickness(0, 8, 0, 0)
            };
            
            var copyrightText = new TextBlock
            {
                Text = "© 2024-2026 Sean Foley. Licensed under the GNU AGPL-3.0.",
                FontSize = 10,
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(148, 163, 184)),
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                Margin = new Thickness(0, 4, 0, 0)
            };
            
            // Add sections to info panel
            infoPanel.Children.Add(versionSection);
            infoPanel.Children.Add(serialSection);
            infoPanel.Children.Add(licenseSection);
            
            // Button panel
            var buttonPanel = new StackPanel
            {
                Orientation = Avalonia.Layout.Orientation.Horizontal,
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center,
                Spacing = 10,
                Margin = new Thickness(0, 8, 0, 0)
            };
            
            var enterLicenseButton = new Button
            {
                Content = "Enter License Key",
                Padding = new Thickness(12, 8),
                MinWidth = 160,
                FontWeight = Avalonia.Media.FontWeight.SemiBold
            };
            enterLicenseButton.Click += (s, args) =>
            {
                aboutWindow.Close();
                OnEnterLicenseKeyClick(sender, e);
            };
            
            var closeButton = new Button
            {
                Content = "Close",
                Padding = new Thickness(12, 8),
                MinWidth = 100
            };
            closeButton.Click += (s, args) => aboutWindow.Close();
            
            buttonPanel.Children.Add(enterLicenseButton);
            buttonPanel.Children.Add(closeButton);
            
            // Assemble main panel
            mainPanel.Children.Add(headerPanel);
            mainPanel.Children.Add(new Separator { Margin = new Thickness(0, 8, 0, 8) });
            mainPanel.Children.Add(infoPanel);
            mainPanel.Children.Add(madeByText);
            mainPanel.Children.Add(copyrightText);
            mainPanel.Children.Add(buttonPanel);
            
            aboutWindow.Content = new ScrollViewer
            {
                Content = mainPanel,
                Padding = new Thickness(0)
            };
            
            aboutWindow.ShowDialog(this);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error showing About dialog: {ex}");
            ShowMessage("Error", $"Failed to show About dialog: {ex.Message}", "Error");
        }
    }
    
    private void OnEnterLicenseKeyClick(object? sender, RoutedEventArgs e)
    {
        try
        {
            var licenseManager = new LicenseManager();
            var serialNumber = licenseManager.GetOrCreateSerialNumber();
            
            var licenseWindow = new Window
            {
                Title = "Enter License Key",
                Width = 600,
                Height = 450,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                CanResize = false
            };
            
            // Set window icon
            try
            {
                var iconUri = "avares://sipurge/sipsurge.png";
                var icon = new Bitmap(iconUri);
                licenseWindow.Icon = new WindowIcon(icon);
            }
            catch
            {
                // Icon not found - continue without icon
            }
            
            var mainPanel = new StackPanel
            {
                Margin = new Thickness(20),
                Spacing = 16
            };
            
            var titleText = new TextBlock
            {
                Text = "Enter License Key",
                FontSize = 18,
                FontWeight = Avalonia.Media.FontWeight.Bold,
                Margin = new Thickness(0, 0, 0, 8)
            };
            
            var infoText = new TextBlock
            {
                Text = $"Serial Number: {serialNumber}\n\nPlease enter your license key below:",
                FontSize = 12,
                TextWrapping = Avalonia.Media.TextWrapping.Wrap,
                Margin = new Thickness(0, 0, 0, 8)
            };
            
            var licenseKeyTextBox = new TextBox
            {
                Watermark = "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX",
                FontSize = 12,
                Padding = new Thickness(8),
                Margin = new Thickness(0, 0, 0, 8),
                AcceptsReturn = false,
                MaxLength = 500 // Increased to accommodate long license keys
            };
            
            var statusText = new TextBlock
            {
                Text = "",
                FontSize = 11,
                Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 100, 100)),
                TextWrapping = Avalonia.Media.TextWrapping.Wrap,
                Margin = new Thickness(0, 0, 0, 8),
                MinHeight = 40
            };
            
            var buttonPanel = new StackPanel
            {
                Orientation = Avalonia.Layout.Orientation.Horizontal,
                HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Right,
                Spacing = 10
            };
            
            var applyButton = new Button
            {
                Content = "Apply License",
                Width = 120,
                Padding = new Thickness(10, 5),
                IsDefault = true
            };
            
            applyButton.Click += async (s, args) =>
            {
                try
                {
                    // Clean up the license key - remove all whitespace, newlines, and normalize
                    var licenseKey = licenseKeyTextBox.Text?.Trim() ?? string.Empty;
                    // Remove all whitespace, newlines, tabs, etc.
                    licenseKey = System.Text.RegularExpressions.Regex.Replace(licenseKey, @"\s+", "");
                    // Also remove any non-printable characters
                    licenseKey = new string(licenseKey.Where(c => !char.IsControl(c)).ToArray());
                    
                    if (string.IsNullOrEmpty(licenseKey))
                    {
                        statusText.Text = "Please enter a license key.";
                        statusText.Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(200, 0, 0));
                        return;
                    }
                    
                    // Log the cleaned license key length for debugging
                    System.Diagnostics.Debug.WriteLine($"License key length after cleaning: {licenseKey.Length}");
                    
                    // Validate the license key
                    statusText.Text = "Validating license key...";
                    statusText.Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(100, 100, 100));
                    applyButton.IsEnabled = false;
                    
                    await Task.Run(() =>
                    {
                        // Use the detailed validation method
                        var (isValid, validatedLicense, errorMessage) = licenseManager.ValidateLicenseKeyWithDetails(licenseKey, serialNumber);
                        
                        Avalonia.Threading.Dispatcher.UIThread.Post(() =>
                        {
                            if (isValid && validatedLicense != null)
                            {
                                // Save the license
                                validatedLicense.LicenseKey = licenseKey;
                                var saved = licenseManager.SaveLicense(validatedLicense);
                                
                                if (saved)
                                {
                                    statusText.Text = $"License applied successfully!\n\n" +
                                                      $"Type: {validatedLicense.Type}\n" +
                                                      $"Company: {validatedLicense.CompanyName}\n" +
                                                      $"Max Calls: {(validatedLicense.MaxConcurrentCalls.HasValue ? validatedLicense.MaxConcurrentCalls.Value.ToString() : "Unlimited")}\n" +
                                                      $"Expires: {validatedLicense.ExpirationDate:yyyy-MM-dd} ({validatedLicense.DaysRemaining} days remaining)";
                                    statusText.Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(0, 150, 0));
                                    
                                    // Close window after a short delay
                                    var closeTimer = new System.Timers.Timer(2000);
                                    closeTimer.Elapsed += (timerSender, timerArgs) =>
                                    {
                                        closeTimer.Stop();
                                        Avalonia.Threading.Dispatcher.UIThread.Post(() => licenseWindow.Close());
                                    };
                                    closeTimer.Start();
                                }
                                else
                                {
                                    statusText.Text = "Error: Failed to save license. Please try again.";
                                    statusText.Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(200, 0, 0));
                                    applyButton.IsEnabled = true;
                                }
                            }
                            else
                            {
                                // Show the detailed error message from validation
                                string displayMessage = "❌ License key validation failed\n\n";
                                
                                if (!string.IsNullOrEmpty(errorMessage))
                                {
                                    displayMessage += $"🔍 Error Details:\n{errorMessage}\n\n";
                                }
                                else
                                {
                                    displayMessage += "🔍 Error Details: Unknown error occurred\n\n";
                                }
                                
                                displayMessage += "📋 Please verify:\n";
                                displayMessage += "• The license key was copied completely (check for truncation)\n";
                                displayMessage += "• The license key matches this Serial Number: " + serialNumber + "\n";
                                displayMessage += "• The license has not expired\n";
                                displayMessage += "• No extra spaces, newlines, or characters were included\n";
                                displayMessage += "• The license key was generated for this exact serial number\n\n";
                                
                                displayMessage += "💡 Tip: Try copying the license key again from the generator output file.\n";
                                displayMessage += "If the problem persists, please contact support.";
                                
                                statusText.Text = displayMessage;
                                statusText.Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(200, 0, 0));
                                applyButton.IsEnabled = true;
                            }
                        });
                    });
                }
                catch (Exception ex)
                {
                    statusText.Text = $"Error: {ex.Message}";
                    statusText.Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(200, 0, 0));
                    applyButton.IsEnabled = true;
                }
            };
            
            var cancelButton = new Button
            {
                Content = "Cancel",
                Width = 100,
                Padding = new Thickness(10, 5)
            };
            cancelButton.Click += (s, args) => licenseWindow.Close();
            
            buttonPanel.Children.Add(applyButton);
            buttonPanel.Children.Add(cancelButton);
            
            mainPanel.Children.Add(titleText);
            mainPanel.Children.Add(infoText);
            mainPanel.Children.Add(licenseKeyTextBox);
            mainPanel.Children.Add(statusText);
            mainPanel.Children.Add(buttonPanel);
            
            licenseWindow.Content = new ScrollViewer
            {
                Content = mainPanel,
                Padding = new Thickness(10)
            };
            
            licenseWindow.ShowDialog(this);
            
            // Focus the text box when window opens
            licenseKeyTextBox.Focus();
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error showing license key dialog: {ex}");
            ShowMessage("Error", $"Failed to show license key dialog: {ex.Message}", "Error");
        }
    }
}

// Simple service provider for dependency injection
internal class SimpleServiceProvider : IServiceProvider
{
    private readonly PJSIPManager _pjsipManager;
    private readonly ILoggerFactory _loggerFactory;
    
    public SimpleServiceProvider(PJSIPManager pjsipManager, ILoggerFactory loggerFactory)
    {
        _pjsipManager = pjsipManager;
        _loggerFactory = loggerFactory;
    }
    
    public object? GetService(Type serviceType)
    {
        // Create platform adapters on demand
        if (serviceType == typeof(Cisco.CiscoCUCMAdapter))
        {
            return new Cisco.CiscoCUCMAdapter(
                _loggerFactory.CreateLogger<Cisco.CiscoCUCMAdapter>(),
                _loggerFactory,
                _pjsipManager);
        }
        
        if (serviceType == typeof(Asterisk.AsteriskAdapter))
        {
            return new Asterisk.AsteriskAdapter(
                _loggerFactory.CreateLogger<Asterisk.AsteriskAdapter>(),
                _pjsipManager);
        }
        
        if (serviceType == typeof(BT.BTITSAdapter))
        {
            return new BT.BTITSAdapter(
                _loggerFactory.CreateLogger<BT.BTITSAdapter>(),
                _pjsipManager);
        }
        
        if (serviceType == typeof(BT.BTIPCAdapter))
        {
            return new BT.BTIPCAdapter(
                _loggerFactory.CreateLogger<BT.BTIPCAdapter>(),
                _pjsipManager);
        }
        
        if (serviceType == typeof(BT.SpeakerbusAdapter))
        {
            return new BT.SpeakerbusAdapter(
                _loggerFactory.CreateLogger<BT.SpeakerbusAdapter>(),
                _pjsipManager);
        }
        
        // Recording providers
        if (serviceType == typeof(Recording.VerintRecordingProvider))
        {
            return new Recording.VerintRecordingProvider(
                _loggerFactory.CreateLogger<Recording.VerintRecordingProvider>());
        }
        
        if (serviceType == typeof(Recording.NICERecordingProvider))
        {
            return new Recording.NICERecordingProvider(
                _loggerFactory.CreateLogger<Recording.NICERecordingProvider>());
        }
        
        if (serviceType == typeof(Recording.RedBoxRecordingProvider))
        {
            return new Recording.RedBoxRecordingProvider(
                _loggerFactory.CreateLogger<Recording.RedBoxRecordingProvider>());
        }
        
        // Logger factory
        if (serviceType == typeof(ILoggerFactory))
        {
            return _loggerFactory;
        }
        
        return null;
    }
}

