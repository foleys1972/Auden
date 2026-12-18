using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.Core.Interfaces;

/// <summary>
/// Interface for a call agent that can initiate and handle calls
/// </summary>
public interface ICallAgent : IDisposable
{
    string AgentId { get; }
    string FromUri { get; }
    CallState State { get; }
    CallInfo? CurrentCall { get; }
    
    event EventHandler<CallInfo>? CallStateChanged;
    event EventHandler<CallInfo>? CallCompleted;
    event EventHandler<string>? ErrorOccurred;
    
    Task<bool> InitializeAsync(CancellationToken cancellationToken = default);
    Task<CallInfo> MakeCallAsync(string toUri, CancellationToken cancellationToken = default);
    Task AnswerCallAsync(CancellationToken cancellationToken = default);
    Task HangupAsync(CancellationToken cancellationToken = default);
    Task HoldAsync(CancellationToken cancellationToken = default);
    Task UnholdAsync(CancellationToken cancellationToken = default);
    Task TransferAsync(string targetUri, CancellationToken cancellationToken = default);
}

