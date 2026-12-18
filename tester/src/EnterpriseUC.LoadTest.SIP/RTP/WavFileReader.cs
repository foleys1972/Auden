using Microsoft.Extensions.Logging;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;
using NAudio.Codecs;

namespace EnterpriseUC.LoadTest.SIP.RTP;

/// <summary>
/// Reads WAV files and extracts PCM audio data using NAudio
/// This is much simpler and more robust than custom WAV parsing
/// </summary>
public static class WavFileReader
{
    /// <summary>
    /// Extract PCM audio data from WAV file bytes
    /// Uses NAudio to handle all WAV formats, resampling, and conversion automatically
    /// </summary>
    public static byte[]? ExtractPCMData(byte[] wavData, ILogger? logger = null)
    {
        try
        {
            using var memoryStream = new MemoryStream(wavData);
            using var waveReader = new WaveFileReader(memoryStream);
            
            var sourceFormat = waveReader.WaveFormat;
            logger?.LogInformation("WAV file info: Format={Format}, Channels={Channels}, SampleRate={SampleRate}, BitsPerSample={BitsPerSample}, Encoding={Encoding}",
                sourceFormat.Encoding, sourceFormat.Channels, sourceFormat.SampleRate, sourceFormat.BitsPerSample, sourceFormat.Encoding);
            
            // Convert to sample provider (floating point samples)
            // Handle MuLaw and ALaw encoding specially as ToSampleProvider() doesn't support them directly
            ISampleProvider sampleProvider;
            if (sourceFormat.Encoding == WaveFormatEncoding.MuLaw)
            {
                // MuLaw (G.711 μ-law) - decode manually using MuLawDecoder
                logger?.LogInformation("Detected MuLaw encoding, decoding to PCM");
                
                // Read all MuLaw data
                var muLawData = new List<byte>();
                var muLawBuffer = new byte[sourceFormat.AverageBytesPerSecond];
                int muLawBytesRead;
                while ((muLawBytesRead = waveReader.Read(muLawBuffer, 0, muLawBuffer.Length)) > 0)
                {
                    muLawData.AddRange(muLawBuffer.Take(muLawBytesRead));
                }
                
                // Decode MuLaw to 16-bit PCM
                var pcm16Data = new byte[muLawData.Count * 2];
                for (int i = 0; i < muLawData.Count; i++)
                {
                    short pcmSample = MuLawDecoder.MuLawToLinearSample(muLawData[i]);
                    BitConverter.GetBytes(pcmSample).CopyTo(pcm16Data, i * 2);
                }
                
                // Create WaveFormat for 16-bit PCM
                var pcmFormat = new WaveFormat(sourceFormat.SampleRate, 16, sourceFormat.Channels);
                var pcmStream = new RawSourceWaveStream(new MemoryStream(pcm16Data), pcmFormat);
                sampleProvider = pcmStream.ToSampleProvider();
            }
            else if (sourceFormat.Encoding == WaveFormatEncoding.ALaw)
            {
                // ALaw (G.711 A-law) - decode manually using ALawDecoder
                logger?.LogInformation("Detected ALaw encoding, decoding to PCM");
                
                // Read all ALaw data
                var aLawData = new List<byte>();
                var aLawBuffer = new byte[sourceFormat.AverageBytesPerSecond];
                int aLawBytesRead;
                while ((aLawBytesRead = waveReader.Read(aLawBuffer, 0, aLawBuffer.Length)) > 0)
                {
                    aLawData.AddRange(aLawBuffer.Take(aLawBytesRead));
                }
                
                // Decode ALaw to 16-bit PCM
                var pcm16Data = new byte[aLawData.Count * 2];
                for (int i = 0; i < aLawData.Count; i++)
                {
                    short pcmSample = ALawDecoder.ALawToLinearSample(aLawData[i]);
                    BitConverter.GetBytes(pcmSample).CopyTo(pcm16Data, i * 2);
                }
                
                // Create WaveFormat for 16-bit PCM
                var pcmFormat = new WaveFormat(sourceFormat.SampleRate, 16, sourceFormat.Channels);
                var pcmStream = new RawSourceWaveStream(new MemoryStream(pcm16Data), pcmFormat);
                sampleProvider = pcmStream.ToSampleProvider();
            }
            else
            {
                // Standard PCM or other formats - use standard conversion
                sampleProvider = waveReader.ToSampleProvider();
            }
            
            // Convert to mono if needed
            if (sourceFormat.Channels > 1)
            {
                sampleProvider = sampleProvider.ToMono();
                logger?.LogInformation("Converting {Channels}-channel audio to mono", sourceFormat.Channels);
            }
            
            // Resample to 8kHz if needed (cross-platform WDL resampler)
            if (sourceFormat.SampleRate != 8000)
            {
                sampleProvider = new WdlResamplingSampleProvider(sampleProvider, 8000);
                logger?.LogInformation("Resampling from {SourceRate}Hz to 8000Hz", sourceFormat.SampleRate);
            }
            
            // Convert to 8-bit unsigned PCM (128 = silence)
            // First convert to 16-bit PCM, then scale to 8-bit
            var wave16 = sampleProvider.ToWaveProvider16();
            
            // Read all 16-bit samples
            var buffer16 = new List<byte>();
            var tempBuffer = new byte[wave16.WaveFormat.AverageBytesPerSecond];
            
            int bytesRead;
            while ((bytesRead = wave16.Read(tempBuffer, 0, tempBuffer.Length)) > 0)
            {
                buffer16.AddRange(tempBuffer.Take(bytesRead));
            }
            
            // Analyze 16-bit samples before conversion to detect quiet audio
            var buffer16Array = buffer16.ToArray();
            var sample16Count = buffer16Array.Length / 2;
            var nonZero16Count = 0;
            var max16Sample = short.MinValue;
            var min16Sample = short.MaxValue;
            var sample16Sum = 0L;
            var peak16Amplitude = 0;
            
            // Analyze all samples to find peak amplitude (for AGC)
            for (int i = 0; i < sample16Count; i++)
            {
                var sample16 = BitConverter.ToInt16(buffer16Array, i * 2);
                var absSample = Math.Abs(sample16);
                if (absSample > peak16Amplitude) peak16Amplitude = absSample;
                
                if (i < 1000) // Also analyze first 1000 for logging
                {
                    if (sample16 != 0)
                    {
                        nonZero16Count++;
                        sample16Sum += absSample;
                    }
                    if (sample16 > max16Sample) max16Sample = sample16;
                    if (sample16 < min16Sample) min16Sample = sample16;
                }
            }
            
            var avg16Amplitude = nonZero16Count > 0 ? sample16Sum / nonZero16Count : 0;
            logger?.LogInformation("16-bit PCM analysis (first 1000 samples): {NonZero}/{Total} non-zero samples, range: [{Min}, {Max}], avg amplitude: {Amplitude}, peak amplitude: {Peak}", 
                nonZero16Count, Math.Min(sample16Count, 1000), min16Sample, max16Sample, avg16Amplitude, peak16Amplitude);
            
            // Apply Automatic Gain Control (AGC) if audio is very quiet
            // Target: normalize to ~50% of full scale to preserve dynamic range while ensuring audibility
            double gainFactor = 1.0;
            const int targetPeak = 16384; // 50% of 32767 (full scale)
            
            if (peak16Amplitude > 0 && peak16Amplitude < targetPeak)
            {
                gainFactor = (double)targetPeak / peak16Amplitude;
                // Limit gain to 20x to prevent excessive amplification of noise
                gainFactor = Math.Min(gainFactor, 20.0);
                logger?.LogInformation("Applying AGC: peak amplitude {Peak} is below target {Target}, applying gain factor {Gain:F2}x", 
                    peak16Amplitude, targetPeak, gainFactor);
            }
            else if (peak16Amplitude == 0)
            {
                logger?.LogWarning("WARNING: All 16-bit samples are zero (silence). No audio content detected.");
            }
            
            // Convert 16-bit signed PCM to 8-bit unsigned PCM (128 = silence)
            // Apply AGC gain before conversion to prevent quiet audio from being quantized to silence
            var pcmData = new byte[buffer16.Count / 2];
            for (int i = 0; i < pcmData.Length; i++)
            {
                var sample16 = BitConverter.ToInt16(buffer16Array, i * 2);
                
                // Apply AGC gain
                var amplifiedSample = (int)Math.Round(sample16 * gainFactor);
                // Clamp to 16-bit range to prevent overflow
                amplifiedSample = Math.Clamp(amplifiedSample, -32768, 32767);
                
                // Scale from 16-bit signed [-32768, 32767] to 8-bit unsigned [0, 255]
                // where 0 (16-bit silence) maps to 128 (8-bit silence)
                // Formula: (sample + 32768) / 256.0 maps [-32768, 32767] to [0, 255.98]
                var scaled = (int)Math.Round((amplifiedSample + 32768) / 256.0);
                pcmData[i] = (byte)Math.Clamp(scaled, 0, 255);
            }
            
            logger?.LogInformation("Converted {SourceSize} bytes to {TargetSize} bytes of 8-bit mono PCM at 8kHz", 
                wavData.Length, pcmData.Length);
            
            // Verify we have data
            if (pcmData.Length == 0)
            {
                logger?.LogError("No PCM data extracted from WAV file");
                return null;
            }
            
            // Log statistics
            var nonSilence = pcmData.Count(b => b != 128);
            var avgAmplitude = nonSilence > 0 
                ? pcmData.Where(b => b != 128).Select(b => Math.Abs((int)b - 128)).Sum() / nonSilence 
                : 0;
            logger?.LogInformation("Extracted {Size} bytes of PCM data: {NonSilence}/{Total} non-silence samples, avg amplitude: {Amplitude}, first 20: {First20}", 
                pcmData.Length, nonSilence, pcmData.Length, avgAmplitude,
                string.Join(" ", pcmData.Take(20).Select(b => b.ToString())));
            
            // Warn if all samples are silence - this indicates the WAV file may be empty or corrupted
            if (nonSilence == 0)
            {
                logger?.LogWarning("WARNING: All PCM samples are silence (128). The WAV file may contain no audio content, or the audio format may not be supported. " +
                    "Please verify the WAV file contains actual audio data and is in a supported format (PCM, 8kHz or higher sample rate).");
            }
            else if (nonSilence < pcmData.Length * 0.01) // Less than 1% non-silence
            {
                logger?.LogWarning("WARNING: Very few non-silence samples ({NonSilence}/{Total}, {Percent:F1}%). The WAV file may contain mostly silence or very quiet audio.", 
                    nonSilence, pcmData.Length, (nonSilence * 100.0 / pcmData.Length));
            }
            
            return pcmData;
        }
        catch (Exception ex)
        {
            logger?.LogError(ex, "Error reading WAV file: {Error}", ex.Message);
            return null;
        }
    }
}
