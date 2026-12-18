using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.Core.Interfaces;

/// <summary>
/// Platform-specific adapter interface (Cisco, BT, Zoom, etc.)
/// </summary>
public interface IPlatformAdapter
{
    PlatformType PlatformType { get; }
    
    Task<bool> InitializeAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken = default);
    Task<ICallAgent> CreateCallAgentAsync(string agentId, string fromUri, CancellationToken cancellationToken = default);
    Task<bool> ShutdownAsync(CancellationToken cancellationToken = default);
}

