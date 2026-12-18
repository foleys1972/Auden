using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.Core.Interfaces;

/// <summary>
/// Interface for recording providers (Verint, NICE, Red Box, etc.)
/// </summary>
public interface IRecordingProvider
{
    RecordingProvider ProviderType { get; }
    
    Task<bool> InitializeAsync(Dictionary<string, string> settings, CancellationToken cancellationToken = default);
    Task<bool> StartRecordingAsync(string callId, string fromUri, string toUri, CancellationToken cancellationToken = default);
    Task<bool> StopRecordingAsync(string callId, CancellationToken cancellationToken = default);
    Task<bool> ShutdownAsync(CancellationToken cancellationToken = default);
}

