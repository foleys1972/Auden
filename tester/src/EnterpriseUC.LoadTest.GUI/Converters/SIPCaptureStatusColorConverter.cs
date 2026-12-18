using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts SIP capture status string to color
/// </summary>
public class SIPCaptureStatusColorConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is string status)
        {
            return status switch
            {
                "Green" => new SolidColorBrush(Color.FromRgb(16, 185, 129)), // #10B981
                _ => new SolidColorBrush(Color.FromRgb(156, 163, 175)) // #9CA3AF - Gray
            };
        }
        return new SolidColorBrush(Color.FromRgb(156, 163, 175));
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

