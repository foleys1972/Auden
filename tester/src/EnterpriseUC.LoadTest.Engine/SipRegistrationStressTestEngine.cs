using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.Engine;

/// <summary>
/// Engine for SIP Registration Stress Testing
/// </summary>
public class SipRegistrationStressTestEngine
{
    private readonly ILogger<SipRegistrationStressTestEngine> _logger;
    private readonly PJSIPManager _pjsipManager;
    private readonly ConcurrentDictionary<string, SIPCallAgent> _registeredAgents = new();
    private readonly ConcurrentDictionary<string, RegistrationResult> _registrationResults = new();
    private CancellationTokenSource? _cancellationTokenSource;
    private bool _isRunning = false;
    
    public event EventHandler<RegistrationProgressEventArgs>? RegistrationProgress;
    public event EventHandler<RegistrationResult>? RegistrationCompleted;
    public event EventHandler<string>? ErrorOccurred;
    
    public bool IsRunning => _isRunning;
    public int RegisteredCount => _registeredAgents.Count;
    public int TotalAttempted { get; private set; }
    public int TotalSuccessful { get; private set; }
    public int TotalFailed { get; private set; }
    
    public SipRegistrationStressTestEngine(
        ILogger<SipRegistrationStressTestEngine> logger,
        PJSIPManager pjsipManager)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
    }
    
    /// <summary>
    /// Run registration stress test
    /// </summary>
    public async Task<RegistrationStressTestResult> RunTestAsync(
        SipRegistrationStressConfiguration config,
        CancellationToken cancellationToken = default)
    {
        if (_isRunning)
        {
            throw new InvalidOperationException("Test is already running");
        }
        
        _isRunning = true;
        _cancellationTokenSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var ct = _cancellationTokenSource.Token;
        
        var startTime = DateTime.UtcNow;
        TotalAttempted = 0;
        TotalSuccessful = 0;
        TotalFailed = 0;
        _registeredAgents.Clear();
        _registrationResults.Clear();
        
        try
        {
            // Initialize PJSIP if needed
            if (!_pjsipManager.IsInitialized)
            {
                await _pjsipManager.InitializeAsync(
                    config.RegistrarHost,
                    config.RegistrarPort,
                    config.Transport,
                    false, // SRTP not needed for registration
                    ct);
            }
            
            _logger.LogInformation("Starting SIP Registration Stress Test: {Count} extensions, {Rate} reg/sec",
                config.ExtensionCount, config.RegistrationsPerSecond);
            
            // Run registration cycles
            for (int cycle = 0; cycle < config.RegistrationCycles; cycle++)
            {
                if (ct.IsCancellationRequested) break;
                
                _logger.LogInformation("Starting registration cycle {Cycle}/{Total}",
                    cycle + 1, config.RegistrationCycles);
                
                await RunRegistrationCycleAsync(config, cycle, ct);
                
                if (cycle < config.RegistrationCycles - 1 && config.CycleDelay > TimeSpan.Zero)
                {
                    await Task.Delay(config.CycleDelay, ct);
                }
            }
            
            // Maintain registrations with refresh
            if (config.RegistrationRefreshInterval > TimeSpan.Zero)
            {
                await MaintainRegistrationsAsync(config, ct);
            }
            
            // Unregister if requested
            if (config.UnregisterAtEnd)
            {
                await UnregisterAllAsync(ct);
            }
            
            var endTime = DateTime.UtcNow;
            var duration = endTime - startTime;
            
            return new RegistrationStressTestResult
            {
                StartTime = startTime,
                EndTime = endTime,
                Duration = duration,
                TotalAttempted = TotalAttempted,
                TotalSuccessful = TotalSuccessful,
                TotalFailed = TotalFailed,
                RegistrationResults = _registrationResults.Values.ToList(),
                SuccessRate = TotalAttempted > 0 ? (double)TotalSuccessful / TotalAttempted * 100.0 : 0.0
            };
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error during registration stress test");
            ErrorOccurred?.Invoke(this, ex.Message);
            throw;
        }
        finally
        {
            _isRunning = false;
        }
    }
    
    private async Task RunRegistrationCycleAsync(
        SipRegistrationStressConfiguration config,
        int cycle,
        CancellationToken ct)
    {
        var delayBetweenRegistrations = TimeSpan.FromMilliseconds(1000.0 / config.RegistrationsPerSecond);
        var tasks = new List<Task>();
        
        for (int i = 0; i < config.ExtensionCount; i++)
        {
            if (ct.IsCancellationRequested) break;
            
            var extensionNumber = $"{config.ExtensionPrefix}{i:D4}";
            var uri = $"sip:{extensionNumber}@{config.Domain}";
            
            var task = RegisterExtensionAsync(uri, extensionNumber, config, ct);
            tasks.Add(task);
            
            TotalAttempted++;
            RegistrationProgress?.Invoke(this, new RegistrationProgressEventArgs
            {
                Cycle = cycle + 1,
                ExtensionNumber = extensionNumber,
                TotalAttempted = TotalAttempted,
                TotalSuccessful = TotalSuccessful,
                TotalFailed = TotalFailed
            });
            
            if (i < config.ExtensionCount - 1)
            {
                await Task.Delay(delayBetweenRegistrations, ct);
            }
        }
        
        await Task.WhenAll(tasks);
    }
    
    private async Task RegisterExtensionAsync(
        string uri,
        string extensionNumber,
        SipRegistrationStressConfiguration config,
        CancellationToken ct)
    {
        try
        {
            var startTime = DateTime.UtcNow;
            
            // Create account and register
            var accountId = await _pjsipManager.CreateAccountAsync(
                uri,
                $"sip:{config.RegistrarHost}:{config.RegistrarPort}",
                ct);
            
            if (accountId > 0)
            {
                var loggerFactory = Microsoft.Extensions.Logging.LoggerFactory.Create(builder =>
                    builder.AddConsole().SetMinimumLevel(Microsoft.Extensions.Logging.LogLevel.Warning));
                var agent = new SIPCallAgent(
                    _pjsipManager,
                    extensionNumber,
                    uri,
                    loggerFactory.CreateLogger<SIPCallAgent>());
                
                if (await agent.InitializeAsync(ct))
                {
                    _registeredAgents.TryAdd(uri, agent);
                    TotalSuccessful++;
                    
                    var result = new RegistrationResult
                    {
                        ExtensionNumber = extensionNumber,
                        Uri = uri,
                        Success = true,
                        RegistrationTime = DateTime.UtcNow - startTime,
                        Timestamp = DateTime.UtcNow
                    };
                    
                    _registrationResults.TryAdd(uri, result);
                    RegistrationCompleted?.Invoke(this, result);
                }
                else
                {
                    TotalFailed++;
                    var result = new RegistrationResult
                    {
                        ExtensionNumber = extensionNumber,
                        Uri = uri,
                        Success = false,
                        ErrorMessage = "Failed to initialize agent",
                        RegistrationTime = DateTime.UtcNow - startTime,
                        Timestamp = DateTime.UtcNow
                    };
                    _registrationResults.TryAdd(uri, result);
                }
            }
            else
            {
                TotalFailed++;
                var result = new RegistrationResult
                {
                    ExtensionNumber = extensionNumber,
                    Uri = uri,
                    Success = false,
                    ErrorMessage = "Failed to create account",
                    RegistrationTime = DateTime.UtcNow - startTime,
                    Timestamp = DateTime.UtcNow
                };
                _registrationResults.TryAdd(uri, result);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to register extension {URI}", uri);
            TotalFailed++;
            var result = new RegistrationResult
            {
                ExtensionNumber = extensionNumber,
                Uri = uri,
                Success = false,
                ErrorMessage = ex.Message,
                RegistrationTime = TimeSpan.Zero,
                Timestamp = DateTime.UtcNow
            };
            _registrationResults.TryAdd(uri, result);
        }
    }
    
    private async Task MaintainRegistrationsAsync(
        SipRegistrationStressConfiguration config,
        CancellationToken ct)
    {
        var endTime = DateTime.UtcNow.Add(config.TestDuration);
        
        while (DateTime.UtcNow < endTime && !ct.IsCancellationRequested)
        {
            await Task.Delay(config.RegistrationRefreshInterval, ct);
            
            // Refresh registrations (re-register)
            var refreshTasks = _registeredAgents.Values.Select(agent =>
                RefreshRegistrationAsync(agent, ct));
            
            await Task.WhenAll(refreshTasks);
        }
    }
    
    private async Task RefreshRegistrationAsync(SIPCallAgent agent, CancellationToken ct)
    {
        try
        {
            // Re-initialize to refresh registration
            await agent.InitializeAsync(ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to refresh registration for {URI}", agent.FromUri);
        }
    }
    
    private async Task UnregisterAllAsync(CancellationToken ct)
    {
        _logger.LogInformation("Unregistering {Count} extensions", _registeredAgents.Count);
        
        var unregisterTasks = _registeredAgents.Values.Select(agent =>
            UnregisterExtensionAsync(agent, ct));
        
        await Task.WhenAll(unregisterTasks);
        _registeredAgents.Clear();
    }
    
    private async Task UnregisterExtensionAsync(SIPCallAgent agent, CancellationToken ct)
    {
        try
        {
            // Dispose agent to unregister
            agent.Dispose();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Error unregistering {URI}", agent.FromUri);
        }
    }
    
    public void Stop()
    {
        _cancellationTokenSource?.Cancel();
    }
}

/// <summary>
/// Result of a single registration attempt
/// </summary>
public class RegistrationResult
{
    public string ExtensionNumber { get; set; } = string.Empty;
    public string Uri { get; set; } = string.Empty;
    public bool Success { get; set; }
    public string? ErrorMessage { get; set; }
    public TimeSpan RegistrationTime { get; set; }
    public DateTime Timestamp { get; set; }
}

/// <summary>
/// Overall result of registration stress test
/// </summary>
public class RegistrationStressTestResult
{
    public DateTime StartTime { get; set; }
    public DateTime EndTime { get; set; }
    public TimeSpan Duration { get; set; }
    public int TotalAttempted { get; set; }
    public int TotalSuccessful { get; set; }
    public int TotalFailed { get; set; }
    public double SuccessRate { get; set; }
    public List<RegistrationResult> RegistrationResults { get; set; } = new();
}

/// <summary>
/// Event args for registration progress
/// </summary>
public class RegistrationProgressEventArgs : EventArgs
{
    public int Cycle { get; set; }
    public string ExtensionNumber { get; set; } = string.Empty;
    public int TotalAttempted { get; set; }
    public int TotalSuccessful { get; set; }
    public int TotalFailed { get; set; }
}

