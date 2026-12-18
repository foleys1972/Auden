using System;
using System.Globalization;
using Avalonia.Data.Converters;
using Avalonia.Media;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Converters;

public class EventTypeColorConverter : IValueConverter
{
    public object? Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is SipEventType eventType)
        {
            return eventType switch
            {
                // SIP Success responses - Green
                SipEventType.Response200 or SipEventType.InviteOk or SipEventType.RegisterOk 
                or SipEventType.CallConnected or SipEventType.CallAnswered => Brushes.LightGreen,
                
                // SIP Informational - Cyan
                SipEventType.Response100 or SipEventType.Response180 or SipEventType.InviteRinging 
                or SipEventType.CallRinging => Brushes.LightCyan,
                
                // SIP Requests - Yellow
                SipEventType.Invite or SipEventType.Register or SipEventType.Bye or SipEventType.Ack 
                or SipEventType.CallInitiated => Brushes.Yellow,
                
                // SIP Errors - Red
                SipEventType.Response401 or SipEventType.Response403 or SipEventType.Response404 
                or SipEventType.Response408 or SipEventType.Response486 or SipEventType.Response487 
                or SipEventType.Response500 or SipEventType.Response503 or SipEventType.InviteFailed 
                or SipEventType.RegisterFailed or SipEventType.CallFailed or SipEventType.Error => Brushes.LightCoral,
                
                // RTP Events - Magenta
                SipEventType.RtpStarted or SipEventType.RtpStopped or SipEventType.RtpAudioReceived 
                or SipEventType.RtpAudioTransmitted => Brushes.Magenta,
                
                // Call State - Blue
                SipEventType.CallDisconnected or SipEventType.CallHold or SipEventType.CallUnhold => Brushes.LightBlue,
                
                // Info/Warning - Orange
                SipEventType.Info => Brushes.LightYellow,
                SipEventType.Warning => Brushes.Orange,
                
                // Default - White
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

