using System;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Linq;
using System.Runtime.CompilerServices;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

public class PrivateWireViewModel : INotifyPropertyChanged
{
    private bool _isRunning = false;
    private PrivateWireTestConfiguration _configuration = new();
    
    public ObservableCollection<PrivateWireLineViewModel> Lines { get; } = new();
    
    public bool IsRunning
    {
        get => _isRunning;
        set => SetProperty(ref _isRunning, value);
    }
    
    public PrivateWireTestConfiguration Configuration
    {
        get => _configuration;
        set => SetProperty(ref _configuration, value);
    }
    
    public void AddLine()
    {
        var line = new PrivateWireLine
        {
            LineNumber = $"Line {Lines.Count + 1}",
            LineUri = $"sip:line{Lines.Count + 1}@example.com",
            LineType = PrivateWireLineType.Regular,
            Direction = CallDirection.Outbound,
            DestinationUri = null,
            PlayAudioDuration = TimeSpan.FromSeconds(5),
            WaitAfterPlayback = TimeSpan.FromSeconds(2),
            WaitForAudioCapture = TimeSpan.FromSeconds(10),
            WaitAfterAudioFinishes = TimeSpan.FromSeconds(2)
        };
        
        var viewModel = new PrivateWireLineViewModel(line);
        Lines.Add(viewModel);
        
        Configuration.Lines.Add(line);
    }
    
    public void RemoveLine(PrivateWireLineViewModel line)
    {
        Lines.Remove(line);
        Configuration.Lines.Remove(line.Line);
    }
    
    public void UpdateLineState(PrivateWireLine line)
    {
        var viewModel = Lines.FirstOrDefault(l => l.Line.LineId == line.LineId);
        if (viewModel != null)
        {
            viewModel.UpdateFromLine(line);
        }
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected virtual void OnPropertyChanged([CallerMemberName] string? propertyName = null)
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

public class PrivateWireLineViewModel : INotifyPropertyChanged
{
    private PrivateWireLine _line;
    
    public PrivateWireLine Line => _line;
    
    public string LineNumber
    {
        get => _line.LineNumber;
        set
        {
            if (_line.LineNumber != value)
            {
                _line.LineNumber = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string LineUri
    {
        get => _line.LineUri;
        set
        {
            if (_line.LineUri != value)
            {
                _line.LineUri = value;
                OnPropertyChanged();
            }
        }
    }
    
    public PrivateWireLineType LineType
    {
        get => _line.LineType;
        set
        {
            if (_line.LineType != value)
            {
                _line.LineType = value;
                OnPropertyChanged();
            }
        }
    }
    
    public CallDirection Direction
    {
        get => _line.Direction;
        set
        {
            if (_line.Direction != value)
            {
                _line.Direction = value;
                OnPropertyChanged();
                OnPropertyChanged(nameof(ShowDestinationUri));
            }
        }
    }
    
    public bool ShowDestinationUri => _line.Direction == CallDirection.Outbound;
    
    public string? DestinationUri
    {
        get => _line.DestinationUri;
        set
        {
            if (_line.DestinationUri != value)
            {
                _line.DestinationUri = value;
                OnPropertyChanged();
            }
        }
    }
    
    public PrivateWireLineState State
    {
        get => _line.State;
        set
        {
            if (_line.State != value)
            {
                _line.State = value;
                OnPropertyChanged();
                OnPropertyChanged(nameof(StateDisplay));
                OnPropertyChanged(nameof(StateColor));
            }
        }
    }
    
    public string StateDisplay => State.ToString();
    
    public string StateColor
    {
        get
        {
            return State switch
            {
                PrivateWireLineState.Idle => "#6B7280",
                PrivateWireLineState.Ringing => "#F59E0B",
                PrivateWireLineState.Answered => "#3B82F6",
                PrivateWireLineState.PlayingAudio => "#10B981",
                PrivateWireLineState.WaitingAfterPlayback => "#8B5CF6",
                PrivateWireLineState.CapturingAudio => "#EC4899",
                PrivateWireLineState.WaitingForAudio => "#F59E0B",
                PrivateWireLineState.WaitingAfterAudio => "#8B5CF6",
                PrivateWireLineState.PlayingBack => "#10B981",
                PrivateWireLineState.ReEnteringCall => "#3B82F6",
                PrivateWireLineState.EndingCall => "#EF4444",
                PrivateWireLineState.CallEnded => "#6B7280",
                PrivateWireLineState.Error => "#DC2626",
                _ => "#6B7280"
            };
        }
    }
    
    public int TotalTests => _line.TotalTests;
    public int SuccessfulTests => _line.SuccessfulTests;
    public int FailedTests => _line.FailedTests;
    public string? LastError => _line.LastError;
    
    public TimeSpan PlayAudioDuration
    {
        get => _line.PlayAudioDuration;
        set
        {
            if (_line.PlayAudioDuration != value)
            {
                _line.PlayAudioDuration = value;
                OnPropertyChanged();
            }
        }
    }
    
    public TimeSpan WaitAfterPlayback
    {
        get => _line.WaitAfterPlayback;
        set
        {
            if (_line.WaitAfterPlayback != value)
            {
                _line.WaitAfterPlayback = value;
                OnPropertyChanged();
            }
        }
    }
    
    public TimeSpan WaitForAudioCapture
    {
        get => _line.WaitForAudioCapture;
        set
        {
            if (_line.WaitForAudioCapture != value)
            {
                _line.WaitForAudioCapture = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string? AudioFilePath
    {
        get => _line.AudioFilePath;
        set
        {
            if (_line.AudioFilePath != value)
            {
                _line.AudioFilePath = value;
                OnPropertyChanged();
            }
        }
    }
    
    public string? CaptureOutputPath
    {
        get => _line.CaptureOutputPath;
        set
        {
            if (_line.CaptureOutputPath != value)
            {
                _line.CaptureOutputPath = value;
                OnPropertyChanged();
            }
        }
    }
    
    public PrivateWireLineViewModel(PrivateWireLine line)
    {
        _line = line;
    }
    
    public void UpdateFromLine(PrivateWireLine line)
    {
        _line = line;
        OnPropertyChanged(nameof(State));
        OnPropertyChanged(nameof(StateDisplay));
        OnPropertyChanged(nameof(StateColor));
        OnPropertyChanged(nameof(TotalTests));
        OnPropertyChanged(nameof(SuccessfulTests));
        OnPropertyChanged(nameof(FailedTests));
        OnPropertyChanged(nameof(LastError));
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected virtual void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
}

