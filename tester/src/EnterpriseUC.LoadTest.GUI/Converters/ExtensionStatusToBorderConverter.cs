using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts extension status string to border color
/// </summary>
public class ExtensionStatusToBorderConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is string status)
        {
            return status switch
            {
                "Registered" => new SolidColorBrush(Color.FromRgb(16, 185, 129)), // #10B981 - Green
                "Not Registered" => new SolidColorBrush(Color.FromRgb(239, 68, 68)), // #EF4444 - Red
                _ => new SolidColorBrush(Color.FromRgb(229, 231, 235)) // #E5E7EB - Gray
            };
        }
        return new SolidColorBrush(Color.FromRgb(229, 231, 235));
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

