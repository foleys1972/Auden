using System;
using System.Collections.Generic;
using System.Linq;
using NAudio.Wave;
using NAudio.CoreAudioApi;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Service for enumerating and managing audio devices
/// </summary>
public class AudioDeviceService
{
    /// <summary>
    /// Get list of available microphone/recording devices
    /// </summary>
    public static List<string> GetMicrophones()
    {
        var microphones = new List<string>();
        
        try
        {
            for (int i = 0; i < WaveInEvent.DeviceCount; i++)
            {
                var deviceInfo = WaveInEvent.GetCapabilities(i);
                microphones.Add($"{i}: {deviceInfo.ProductName}");
            }
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error enumerating microphones: {ex.Message}");
        }
        
        if (microphones.Count == 0)
        {
            microphones.Add("Default Microphone");
        }
        
        return microphones;
    }
    
    /// <summary>
    /// Get list of available speaker/playback devices
    /// </summary>
    public static List<string> GetSpeakers()
    {
        var speakers = new List<string>();
        
        try
        {
            // Use WASAPI for Windows output device enumeration (most reliable)
            var enumerator = new MMDeviceEnumerator();
            var devices = enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active);
            int index = 0;
            foreach (var device in devices)
            {
                speakers.Add($"{index}: {device.FriendlyName}");
                index++;
            }
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine($"Error enumerating speakers: {ex.Message}");
        }
        
        if (speakers.Count == 0)
        {
            speakers.Add("Default Speaker");
        }
        
        return speakers;
    }
    
    /// <summary>
    /// Get microphone device index from device name
    /// </summary>
    public static int? GetMicrophoneIndex(string deviceName)
    {
        if (string.IsNullOrEmpty(deviceName))
            return null;
        
        try
        {
            // Extract index from format "X: Device Name"
            if (deviceName.Contains(":"))
            {
                var indexStr = deviceName.Split(':')[0].Trim();
                if (int.TryParse(indexStr, out int index))
                {
                    return index;
                }
            }
        }
        catch
        {
            // Ignore errors
        }
        
        return null;
    }
    
    /// <summary>
    /// Get speaker device index from device name
    /// </summary>
    public static int? GetSpeakerIndex(string deviceName)
    {
        if (string.IsNullOrEmpty(deviceName))
            return null;
        
        try
        {
            // Extract index from format "X: Device Name"
            if (deviceName.Contains(":"))
            {
                var indexStr = deviceName.Split(':')[0].Trim();
                if (int.TryParse(indexStr, out int index))
                {
                    return index;
                }
            }
        }
        catch
        {
            // Ignore errors
        }
        
        return null;
    }
}

