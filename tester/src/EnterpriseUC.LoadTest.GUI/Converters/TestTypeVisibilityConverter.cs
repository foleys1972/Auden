using System;
using System.Globalization;
using Avalonia.Data.Converters;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Converters;

public class TestTypeVisibilityConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is TestType selectedType && parameter is string testTypeStr)
        {
            if (Enum.TryParse<TestType>(testTypeStr, out var paramTestType))
            {
                return selectedType == paramTestType;
            }
        }
        return false;
    }

    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

