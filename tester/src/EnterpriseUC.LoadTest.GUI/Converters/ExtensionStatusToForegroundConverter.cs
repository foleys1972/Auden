using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts extension status string to text foreground color
/// </summary>
public class ExtensionStatusToForegroundConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is string status)
        {
            return status switch
            {
                "Registered" => new SolidColorBrush(Color.FromRgb(5, 95, 70)), // #065F46 - Dark green
                "Not Registered" => new SolidColorBrush(Color.FromRgb(153, 27, 27)), // #991B1B - Dark red
                _ => new SolidColorBrush(Color.FromRgb(75, 85, 99)) // #4B5563 - Gray
            };
        }
        return new SolidColorBrush(Color.FromRgb(75, 85, 99));
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

