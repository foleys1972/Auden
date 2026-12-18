using System;
using System.Globalization;
using Avalonia.Data.Converters;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts count to visibility (visible if count is 0)
/// </summary>
public class CountToVisibilityConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is int count)
        {
            return count == 0;
        }
        return true; // Show message if count is unknown
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

