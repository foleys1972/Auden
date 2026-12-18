using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.Core.Interfaces;

/// <summary>
/// Interface for the load testing engine
/// </summary>
public interface ILoadTestEngine
{
    bool IsRunning { get; }
    LoadTestConfiguration? CurrentConfiguration { get; }
    LoadTestResult? CurrentResult { get; }
    
    event EventHandler<LoadTestResult>? TestCompleted;
    event EventHandler<CallInfo>? CallStarted;
    event EventHandler<CallInfo>? CallCompleted;
    event EventHandler<string>? StatusChanged;
    
    Task<LoadTestResult> RunTestAsync(
        LoadTestConfiguration configuration, 
        CancellationToken cancellationToken = default);
    
    Task StopTestAsync(CancellationToken cancellationToken = default);
    
    Task<LoadTestResult?> GetCurrentResultAsync(CancellationToken cancellationToken = default);
}

