using System;
using Avalonia.Controls;
using Avalonia.Interactivity;
using EnterpriseUC.LoadTest.GUI.ViewModels;

namespace EnterpriseUC.LoadTest.GUI.Dialogs;

public partial class DealerboardDialog : Window
{
    public DealerboardViewModel ViewModel => (DealerboardViewModel)(DataContext ?? throw new InvalidOperationException());
    
    public DealerboardDialog()
    {
        InitializeComponent();
    }
    
    public DealerboardDialog(DealerboardViewModel viewModel) : this()
    {
        DataContext = viewModel;
    }
    
    private void OnCloseClick(object? sender, RoutedEventArgs e)
    {
        Close();
    }
    
    private void OnLineRingClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is DealerboardLineButtonViewModel lineButton)
        {
            ViewModel.RingLine(lineButton.LineId);
        }
    }
    
    private void OnLineEndCallClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is DealerboardLineButtonViewModel lineButton)
        {
            ViewModel.EndCall(lineButton.LineId);
        }
    }
    
    private void OnLineMonitorClick(object? sender, RoutedEventArgs e)
    {
        if (sender is Button button && button.Tag is DealerboardLineButtonViewModel lineButton)
        {
            ViewModel.ToggleMonitor(lineButton.LineId);
        }
    }
    
    private void OnSignalAllClick(object? sender, RoutedEventArgs e)
    {
        ViewModel.SignalAllLines();
    }
    
    private void OnEndAllCallsClick(object? sender, RoutedEventArgs e)
    {
        ViewModel.EndAllCalls();
    }
}

