using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts extension status string to background color
/// </summary>
public class ExtensionStatusToBackgroundConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is string status)
        {
            return status switch
            {
                "Registered" => new SolidColorBrush(Color.FromRgb(5, 46, 22)),
                "Not Registered" => new SolidColorBrush(Color.FromRgb(69, 10, 10)),
                _ => new SolidColorBrush(Color.FromRgb(15, 23, 42))
            };
        }
        return new SolidColorBrush(Color.FromRgb(15, 23, 42));
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

