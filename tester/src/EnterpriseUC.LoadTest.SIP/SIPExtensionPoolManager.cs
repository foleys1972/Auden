using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP.PJSIP;

namespace EnterpriseUC.LoadTest.SIP;

/// <summary>
/// Manages a pool of 300+ SIP extensions for load testing
/// Handles registration, call routing, and extension lifecycle
/// </summary>
public class SIPExtensionPoolManager : IDisposable
{
    private readonly ILogger<SIPExtensionPoolManager> _logger;
    private readonly PJSIPManager _pjsipManager;
    private readonly SIPExtensionPool _pool;
    private readonly ConcurrentDictionary<string, SIPCallAgent> _registeredExtensions = new();
    private readonly ConcurrentDictionary<int, int> _accountIds = new(); // extension index -> account ID
    private bool _disposed = false;
    private CancellationTokenSource? _registrationCts;
    
    public SIPExtensionPool Pool => _pool;
    public int RegisteredCount => _registeredExtensions.Count;
    public bool IsRegistered => RegisteredCount > 0;
    
    public event EventHandler<string>? ExtensionRegistered;
    public event EventHandler<string>? ExtensionUnregistered;
    public event EventHandler<int>? RegistrationProgress;

    public bool TryGetAccountId(string extensionUri, out int accountId)
    {
        accountId = 0;
        if (string.IsNullOrWhiteSpace(extensionUri))
        {
            return false;
        }

        // Find index by URI (fast path)
        foreach (var kvp in _accountIds)
        {
            var idx = kvp.Key;
            var uri = _pool.GetExtensionURI(idx);
            if (string.Equals(uri, extensionUri, StringComparison.OrdinalIgnoreCase))
            {
                accountId = kvp.Value;
                return true;
            }
        }

        // Try match by extension number
        var number = extensionUri.Replace("sip:", "", StringComparison.OrdinalIgnoreCase).Split('@')[0];
        if (int.TryParse(number, out var extNum) && int.TryParse(_pool.BaseExtension, out var baseExt))
        {
            var index = extNum - baseExt;
            if (index >= 0 && index < _pool.ExtensionCount && _accountIds.TryGetValue(index, out var id))
            {
                accountId = id;
                return true;
            }
        }

        return false;
    }
    
    /// <summary>
    /// Get all registered extensions (for subscribing to call events)
    /// </summary>
    public ConcurrentDictionary<string, SIPCallAgent> GetRegisteredExtensions() => _registeredExtensions;
    
    public SIPExtensionPoolManager(
        ILogger<SIPExtensionPoolManager> logger,
        PJSIPManager pjsipManager,
        SIPExtensionPool pool)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
        _pool = pool;
    }
    
    /// <summary>
    /// Register all extensions in the pool
    /// </summary>
    public async Task<bool> RegisterAllExtensionsAsync(CancellationToken cancellationToken = default)
    {
        if (!_pjsipManager.IsInitialized)
        {
            _logger.LogError("PJSIP not initialized. Cannot register extensions.");
            return false;
        }
        
        _logger.LogInformation("Registering {Count} SIP extensions from pool {PoolName}", 
            _pool.ExtensionCount, _pool.PoolName);
        
        _registrationCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var ct = _registrationCts.Token;
        
        var tasks = new List<Task>();
        var registered = 0;
        var lockObj = new object();
        
        // Register extensions in batches to avoid overwhelming the system
        const int batchSize = 10;
        var batches = Enumerable.Range(0, _pool.ExtensionCount)
            .Select((x, i) => new { Index = i, Value = x })
            .GroupBy(x => x.Index / batchSize)
            .Select(g => g.Select(x => x.Value).ToList());
        
        foreach (var batch in batches)
        {
            var batchTasks = batch.Select(async index =>
            {
                try
                {
                    var uri = _pool.GetExtensionURI(index);
                    var credentials = _pool.GetExtensionCredentials(index);
                    
                    _logger.LogInformation("Attempting to register extension {Index}: {URI} with username '{Username}'", 
                        index, uri, credentials.Username);
                    
                    // Use authenticated account creation for FreePBX extensions
                    // Construct registrar URI with port (default 5060 if not specified)
                    var registrarUri = _pool.Domain.Contains(':') 
                        ? $"sip:{_pool.Domain}" 
                        : $"sip:{_pool.Domain}:5060";
                    
                    _logger.LogDebug("Registering extension {Index} with registrar URI: {RegistrarUri}", index, registrarUri);
                    
                    // Get User-Agent for this extension
                    var extensionNumber = _pool.GetExtensionNumber(index);
                    if (int.TryParse(extensionNumber, out var extNum) && int.TryParse(_pool.BaseExtension, out var baseExt))
                    {
                        var extIndex = extNum - baseExt;
                        var userAgent = _pool.GetUserAgentForExtension(extIndex);
                        _logger.LogDebug("Using User-Agent for extension {Index} ({URI}): {UserAgent}", index, uri, userAgent);
                    }
                    
                    var accountId = await _pjsipManager.CreateAccountWithAuthAsync(
                        uri,
                        registrarUri,
                        credentials.Username,
                        credentials.Password,
                        _pool.Domain, // Use domain as realm
                        _pool, // Pass pool configuration for auto-answer
                        null, // userAgent - will be determined from extensionPool
                        ct);
                    
                    _logger.LogInformation("CreateAccountWithAuthAsync returned accountId={AccountId} for extension {Index} ({URI})", 
                        accountId, index, uri);
                    
                    if (accountId > 0)
                    {
                        // Create a placeholder agent for call handling (registration is already done via CreateAccountWithAuthAsync)
                        // Use a simple logger factory for SIPCallAgent (it doesn't need file logging)
                        // The main logging happens in PJSIPManager which uses the file logger
                        var loggerFactory = Microsoft.Extensions.Logging.LoggerFactory.Create(builder => 
                            builder.AddConsole().SetMinimumLevel(Microsoft.Extensions.Logging.LogLevel.Warning));
                        var agent = new SIPCallAgent(
                            _pjsipManager,
                            $"ext_{index}",
                            uri,
                            loggerFactory.CreateLogger<SIPCallAgent>());
                        
                        // Registration is already complete via CreateAccountWithAuthAsync
                        // We just need to store the agent for potential call handling
                        // Note: SIPCallAgent.InitializeAsync would try to register again, which we don't need
                        _accountIds[index] = accountId;
                        _registeredExtensions.TryAdd(uri, agent);
                        
                        lock (lockObj)
                        {
                            registered++;
                            RegistrationProgress?.Invoke(this, registered);
                        }
                        
                        ExtensionRegistered?.Invoke(this, uri);
                        _logger.LogInformation("Successfully registered extension {URI} (account {AccountId}, index {Index}) - REGISTER sent via CreateAccountWithAuthAsync", 
                            uri, accountId, index);
                    }
                    else
                    {
                        _logger.LogError("Failed to create account for extension {Index} ({URI}) - accountId={AccountId}. " +
                            "Check: 1) Credentials (username='{Username}', password length={PasswordLength}), " +
                            "2) Domain='{Domain}', 3) Network connectivity to {Domain}, 4) FreePBX extension configuration", 
                            index, uri, accountId, credentials.Username, credentials.Password?.Length ?? 0, _pool.Domain, _pool.Domain);
                    }
                }
                catch (Exception ex)
                {
                    var uri = _pool.GetExtensionURI(index);
                    var credentials = _pool.GetExtensionCredentials(index);
                    _logger.LogError(ex, "Exception registering extension at index {Index} ({URI}): {Message}. " +
                        "Credentials: username='{Username}', password length={PasswordLength}, domain='{Domain}'", 
                        index, uri, ex.Message, credentials.Username, credentials.Password?.Length ?? 0, _pool.Domain);
                }
            });
            
            tasks.AddRange(batchTasks);
            await Task.WhenAll(batchTasks);
            
            // Small delay between batches
            await Task.Delay(100, ct);
        }
        
        _logger.LogInformation("Registration complete: {Registered}/{Total} extensions registered", 
            registered, _pool.ExtensionCount);
        
        return registered > 0;
    }
    
    /// <summary>
    /// Unregister all extensions
    /// </summary>
    public Task UnregisterAllExtensionsAsync(CancellationToken cancellationToken = default)
    {
        _logger.LogInformation("Unregistering {Count} SIP extensions", _registeredExtensions.Count);
        
        _registrationCts?.Cancel();
        
        foreach (var agent in _registeredExtensions.Values)
        {
            try
            {
                agent.Dispose();
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error disposing extension agent");
            }
        }
        
        _registeredExtensions.Clear();
        _accountIds.Clear();
        
        _logger.LogInformation("All extensions unregistered");
        return Task.CompletedTask;
    }
    
    /// <summary>
    /// Get a random registered extension for making calls
    /// </summary>
    public ICallAgent? GetRandomExtension()
    {
        if (_registeredExtensions.IsEmpty)
            return null;
            
        var random = new Random();
        var extensions = _registeredExtensions.Values.ToList();
        return extensions[random.Next(extensions.Count)];
    }
    
    /// <summary>
    /// Get extension by URI
    /// </summary>
    public ICallAgent? GetExtension(string uri)
    {
        _registeredExtensions.TryGetValue(uri, out var agent);
        return agent;
    }
    
    /// <summary>
    /// Get extension by index
    /// </summary>
    public ICallAgent? GetExtension(int index)
    {
        var uri = _pool.GetExtensionURI(index);
        return GetExtension(uri);
    }
    
    /// <summary>
    /// Get all registered extensions
    /// </summary>
    public IEnumerable<ICallAgent> GetAllExtensions()
    {
        return _registeredExtensions.Values;
    }
    
    public void Dispose()
    {
        if (_disposed) return;
        
        UnregisterAllExtensionsAsync().GetAwaiter().GetResult();
        _registrationCts?.Dispose();
        _disposed = true;
    }
}

