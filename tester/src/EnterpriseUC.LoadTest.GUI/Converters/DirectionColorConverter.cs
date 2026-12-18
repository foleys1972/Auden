using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;

namespace EnterpriseUC.LoadTest.GUI.Converters;

public class DirectionColorConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is string direction)
        {
            return direction switch
            {
                "→" => Brushes.LightGreen, // Outbound
                "←" => Brushes.LightBlue,  // Inbound
                _ => Brushes.White
            };
        }
        return Brushes.White;
    }

    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

