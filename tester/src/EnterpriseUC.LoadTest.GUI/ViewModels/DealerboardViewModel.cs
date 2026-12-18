using System;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

/// <summary>
/// ViewModel for dealerboard-style testing interface
/// </summary>
public class DealerboardViewModel : INotifyPropertyChanged
{
    private readonly ObservableCollection<DealerboardLineButtonViewModel> _lineButtons = new();
    private readonly ManualPrivateWireViewModel _manualPrivateWireViewModel;
    private readonly Services.ManualPrivateWireService? _manualPrivateWireService;
    private readonly Services.ComfortToneService? _comfortToneService;
    
    public ObservableCollection<DealerboardLineButtonViewModel> LineButtons => _lineButtons;
    
    public int SelectedLinesCount => _lineButtons.Count;
    
    public DealerboardViewModel(ManualPrivateWireViewModel manualPrivateWireViewModel, 
                                Services.ManualPrivateWireService? manualPrivateWireService = null,
                                Services.ComfortToneService? comfortToneService = null)
    {
        _manualPrivateWireViewModel = manualPrivateWireViewModel;
        _manualPrivateWireService = manualPrivateWireService;
        _comfortToneService = comfortToneService;
        
        // Initialize line buttons from selected lines
        InitializeLineButtons();
    }
    
    private void InitializeLineButtons()
    {
        _lineButtons.Clear();
        
        foreach (var line in _manualPrivateWireViewModel.Lines)
        {
            var button = new DealerboardLineButtonViewModel
            {
                LineId = line.LineId,
                LineLabel = line.LineNumber,
                StatusText = GetStatusText(line.State),
                StatusColor = GetStatusColor(line.State),
                IsRinging = line.State == ManualPrivateWireLineState.Ringing,
                CanRing = line.CanRing,
                CanEndCall = line.CanEndCall,
                IsMonitored = line.IsMonitored
            };
            
            // Subscribe to state changes
            line.PropertyChanged += (s, e) =>
            {
                if (e.PropertyName == nameof(ManualPrivateWireLineViewModel.State))
                {
                    button.StatusText = GetStatusText(line.State);
                    button.StatusColor = GetStatusColor(line.State);
                    button.IsRinging = line.State == ManualPrivateWireLineState.Ringing;
                    button.CanRing = line.CanRing;
                    button.CanEndCall = line.CanEndCall;
                }
                else if (e.PropertyName == nameof(ManualPrivateWireLineViewModel.IsMonitored))
                {
                    button.IsMonitored = line.IsMonitored;
                }
            };
            
            button.IsMonitored = line.IsMonitored;
            
            _lineButtons.Add(button);
        }
        
        OnPropertyChanged(nameof(SelectedLinesCount));
    }
    
    public void RingLine(string lineId)
    {
        var line = _manualPrivateWireViewModel.Lines.FirstOrDefault(l => l.LineId == lineId);
        if (line != null && _manualPrivateWireService != null)
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    // Play comfort tone
                    PlayComfortTone();
                    
                    // Ring the line
                    if (!string.IsNullOrEmpty(line.FarEndUri))
                    {
                        await _manualPrivateWireService.MakeCallAsync(
                            lineId, 
                            line.FarEndUri, 
                            line.FarEndDisplayName, 
                            line.ContactUri);
                    }
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine($"Error ringing line {lineId}: {ex.Message}");
                }
            });
        }
    }
    
    public void EndCall(string lineId)
    {
        var line = _manualPrivateWireViewModel.Lines.FirstOrDefault(l => l.LineId == lineId);
        if (line != null && _manualPrivateWireService != null)
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    await _manualPrivateWireService.HangupCallAsync(lineId);
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine($"Error ending call on line {lineId}: {ex.Message}");
                }
            });
        }
    }
    
    public void SignalAllLines()
    {
        // Play comfort tone
        PlayComfortTone();
        
        // Ring all lines that can be rung
        foreach (var button in _lineButtons.Where(b => b.CanRing))
        {
            RingLine(button.LineId);
        }
    }
    
    public void EndAllCalls()
    {
        // End all active calls
        foreach (var button in _lineButtons.Where(b => b.CanEndCall))
        {
            EndCall(button.LineId);
        }
    }
    
    public void ToggleMonitor(string lineId)
    {
        var line = _manualPrivateWireViewModel.Lines.FirstOrDefault(l => l.LineId == lineId);
        if (line != null)
        {
            line.IsMonitored = !line.IsMonitored;
            
            var button = _lineButtons.FirstOrDefault(b => b.LineId == lineId);
            if (button != null)
            {
                button.IsMonitored = line.IsMonitored;
            }
            
            // If monitoring, ensure speaker is enabled and line stays open on speaker
            if (line.IsMonitored)
            {
                // Enable speaker for monitoring
                _manualPrivateWireViewModel.SpeakerEnabled = true;
                
                // Enable speaker for this specific line
                _ = Task.Run(async () =>
                {
                    try
                    {
                        if (_manualPrivateWireService != null)
                        {
                            // Ensure speaker is enabled for this line
                            await _manualPrivateWireService.ToggleSpeakerAsync(lineId, true);
                        }
                    }
                    catch (Exception ex)
                    {
                        System.Diagnostics.Debug.WriteLine($"Error enabling monitor for line {lineId}: {ex.Message}");
                    }
                });
                
                System.Diagnostics.Debug.WriteLine($"Line {line.LineNumber} is now being monitored on speaker");
            }
            else
            {
                // Disable speaker when not monitoring
                _ = Task.Run(async () =>
                {
                    try
                    {
                        if (_manualPrivateWireService != null)
                        {
                            await _manualPrivateWireService.ToggleSpeakerAsync(lineId, false);
                        }
                    }
                    catch (Exception ex)
                    {
                        System.Diagnostics.Debug.WriteLine($"Error disabling monitor for line {lineId}: {ex.Message}");
                    }
                });
            }
        }
    }
    
    private void PlayComfortTone()
    {
        try
        {
            _comfortToneService?.PlayRingingTone(2000);
            System.Diagnostics.Debug.WriteLine("Playing comfort tone...");
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error playing comfort tone: {ex.Message}");
        }
    }
    
    private string GetStatusText(ManualPrivateWireLineState state)
    {
        return state switch
        {
            ManualPrivateWireLineState.Idle => "Idle",
            ManualPrivateWireLineState.Registering => "Registering",
            ManualPrivateWireLineState.Registered => "Ready",
            ManualPrivateWireLineState.Ringing => "Ringing",
            ManualPrivateWireLineState.Connected => "Connected",
            ManualPrivateWireLineState.InCall => "In Call",
            ManualPrivateWireLineState.Error => "Error",
            _ => "Unknown"
        };
    }
    
    private string GetStatusColor(ManualPrivateWireLineState state)
    {
        return state switch
        {
            ManualPrivateWireLineState.Idle => "#6B7280",
            ManualPrivateWireLineState.Registering => "#F59E0B",
            ManualPrivateWireLineState.Registered => "#10B981",
            ManualPrivateWireLineState.Ringing => "#F59E0B",
            ManualPrivateWireLineState.Connected => "#3B82F6",
            ManualPrivateWireLineState.InCall => "#10B981",
            ManualPrivateWireLineState.Error => "#DC2626",
            _ => "#6B7280"
        };
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
}

/// <summary>
/// ViewModel for individual line button in dealerboard
/// </summary>
public class DealerboardLineButtonViewModel : INotifyPropertyChanged
{
    private string _lineId = string.Empty;
    private string _lineLabel = string.Empty;
    private string _statusText = "Idle";
    private string _statusColor = "#6B7280";
    private bool _isRinging = false;
    private bool _canRing = true;
    private bool _canEndCall = false;
    
    public string LineId
    {
        get => _lineId;
        set => SetProperty(ref _lineId, value);
    }
    
    public string LineLabel
    {
        get => _lineLabel;
        set => SetProperty(ref _lineLabel, value);
    }
    
    public string StatusText
    {
        get => _statusText;
        set => SetProperty(ref _statusText, value);
    }
    
    public string StatusColor
    {
        get => _statusColor;
        set => SetProperty(ref _statusColor, value);
    }
    
    public bool IsRinging
    {
        get => _isRinging;
        set => SetProperty(ref _isRinging, value);
    }
    
    public bool CanRing
    {
        get => _canRing;
        set => SetProperty(ref _canRing, value);
    }
    
    public bool CanEndCall
    {
        get => _canEndCall;
        set => SetProperty(ref _canEndCall, value);
    }
    
    private bool _isMonitored = false;
    
    public bool IsMonitored
    {
        get => _isMonitored;
        set => SetProperty(ref _isMonitored, value);
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
    
    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
    {
        if (Equals(field, value)) return false;
        field = value;
        OnPropertyChanged(propertyName);
        return true;
    }
}

