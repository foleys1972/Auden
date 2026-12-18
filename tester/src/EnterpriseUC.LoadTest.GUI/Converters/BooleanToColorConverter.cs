using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts boolean to color (for monitor button)
/// </summary>
public class BooleanToColorConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is bool isMonitored)
        {
            return isMonitored 
                ? new SolidColorBrush(Color.FromRgb(59, 130, 246)) // Blue when monitored
                : new SolidColorBrush(Color.FromRgb(100, 116, 139)); // Gray when not monitored
        }
        return new SolidColorBrush(Color.FromRgb(100, 116, 139));
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

