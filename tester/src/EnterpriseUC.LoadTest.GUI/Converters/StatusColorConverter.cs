using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Converters;

/// <summary>
/// Converts ConnectionStatus to color
/// </summary>
public class StatusColorConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is ConnectionStatus status)
        {
            return status switch
            {
                ConnectionStatus.Connected => Color.FromRgb(16, 185, 129), // Green
                ConnectionStatus.Connecting => Color.FromRgb(251, 191, 36), // Yellow/Amber
                ConnectionStatus.Error => Color.FromRgb(239, 68, 68), // Red
                ConnectionStatus.Disconnecting => Color.FromRgb(251, 191, 36), // Yellow/Amber
                _ => Color.FromRgb(156, 163, 175) // Gray for NotConnected
            };
        }
        return Color.FromRgb(156, 163, 175);
    }
    
    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

