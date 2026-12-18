using System;
using System.Globalization;
using Avalonia.Data.Converters;

namespace EnterpriseUC.LoadTest.GUI.Converters;

public class IntEqualsConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is int current && parameter != null && int.TryParse(parameter.ToString(), out var expected))
            return current == expected;
        return false;
    }

    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotSupportedException();
    }
}
