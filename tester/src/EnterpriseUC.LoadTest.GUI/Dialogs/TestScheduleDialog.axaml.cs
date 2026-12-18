using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Markup.Xaml;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.GUI.ViewModels;

namespace EnterpriseUC.LoadTest.GUI.Dialogs;

public partial class TestScheduleDialog : Window
{
    public TestSchedule? Result { get; private set; }
    
    public TestScheduleDialog()
    {
        AvaloniaXamlLoader.Load(this);
    }
    
    public TestScheduleDialog(TestSchedule? existingSchedule) : this()
    {
        if (DataContext is TestScheduleDialogViewModel viewModel && existingSchedule != null)
        {
            viewModel.LoadFromSchedule(existingSchedule);
        }
    }
    
    private void OnSaveClick(object? sender, RoutedEventArgs e)
    {
        if (DataContext is TestScheduleDialogViewModel viewModel)
        {
            Result = viewModel.CreateSchedule();
            Close(Result);
        }
    }
    
    private void OnCancelClick(object? sender, RoutedEventArgs e)
    {
        Close();
    }
}

