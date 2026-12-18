using System.ComponentModel;
using System.Runtime.CompilerServices;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

/// <summary>
/// ViewModel for a single SIPREC recording server endpoint
/// </summary>
public class SiprecRecordingServerViewModel : INotifyPropertyChanged
{
    private string _host = string.Empty;
    private int _port = 5060;
    private string _name = string.Empty;
    private string _protocol = "UDP"; // UDP, TCP, TLS for SIPREC
    
    public string Name
    {
        get => _name;
        set => SetProperty(ref _name, value);
    }
    
    public string Host
    {
        get => _host;
        set => SetProperty(ref _host, value);
    }
    
    public int Port
    {
        get => _port;
        set => SetProperty(ref _port, value);
    }
    
    public string Protocol
    {
        get => _protocol;
        set => SetProperty(ref _protocol, value);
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

