using System;
using System.Globalization;
using Avalonia.Data.Converters;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts null to false, non-null to true (for visibility)
/// </summary>
public class NullToBoolConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        return value != null;
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

