using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts call status string to text foreground color
/// </summary>
public class CallStatusToForegroundConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is string status)
        {
            return status switch
            {
                "Ringing" => new SolidColorBrush(Color.FromRgb(146, 64, 14)), // #92400E - Dark amber
                "In Call" or "Connected" => new SolidColorBrush(Color.FromRgb(5, 95, 70)), // #065F46 - Dark green
                "End Call" or "Completed" or "Terminated" => new SolidColorBrush(Color.FromRgb(75, 85, 99)), // #4B5563 - Gray
                "Failed" or "Error" => new SolidColorBrush(Color.FromRgb(153, 27, 27)), // #991B1B - Dark red
                _ => new SolidColorBrush(Color.FromRgb(75, 85, 99)) // #4B5563 - Gray (Idle)
            };
        }
        return new SolidColorBrush(Color.FromRgb(75, 85, 99));
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

