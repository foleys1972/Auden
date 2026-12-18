using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Converters;

public class EventTypeBackgroundConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is SipEventType eventType)
        {
            return eventType switch
            {
                // Success - Green background
                SipEventType.Response200 or SipEventType.InviteOk or SipEventType.RegisterOk 
                or SipEventType.CallConnected or SipEventType.CallAnswered => Brushes.DarkGreen,
                
                // Informational - Blue background
                SipEventType.Response100 or SipEventType.Response180 or SipEventType.InviteRinging 
                or SipEventType.CallRinging => Brushes.DarkBlue,
                
                // Requests - Orange background
                SipEventType.Invite or SipEventType.Register or SipEventType.Bye or SipEventType.Ack 
                or SipEventType.CallInitiated => Brushes.DarkOrange,
                
                // Errors - Red background
                SipEventType.Response401 or SipEventType.Response403 or SipEventType.Response404 
                or SipEventType.Response408 or SipEventType.Response486 or SipEventType.Response487 
                or SipEventType.Response500 or SipEventType.Response503 or SipEventType.InviteFailed 
                or SipEventType.RegisterFailed or SipEventType.CallFailed or SipEventType.Error => Brushes.DarkRed,
                
                // RTP - Purple background
                SipEventType.RtpStarted or SipEventType.RtpStopped or SipEventType.RtpAudioReceived 
                or SipEventType.RtpAudioTransmitted => Brushes.DarkMagenta,
                
                // Default - Gray background
                _ => Brushes.DarkGray
            };
        }
        return Brushes.DarkGray;
    }

    public object? ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        throw new NotImplementedException();
    }
}

