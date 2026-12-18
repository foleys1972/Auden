using System;
using System.Diagnostics;
using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;

namespace EnterpriseUC.LoadTest.Asterisk;

/// <summary>
/// Asterisk PBX platform adapter for extension testing
/// Supports standard SIP extensions, registration, and call handling
/// </summary>
public class AsteriskAdapter : IPlatformAdapter
{
    private readonly ILogger<AsteriskAdapter> _logger;
    private readonly PJSIPManager _pjsipManager;
    private LoadTestConfiguration? _configuration;
    private SIPExtensionPoolManager? _extensionPool;
    
    public PlatformType PlatformType => PlatformType.Asterisk;
    
    public AsteriskAdapter(ILogger<AsteriskAdapter> logger, PJSIPManager pjsipManager)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
    }
    
    private int? _trunkAccountId;
    
    public async Task<bool> InitializeAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken = default)
    {
        _configuration = configuration;
        
        Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] AsteriskAdapter.InitializeAsync called");
        System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] AsteriskAdapter.InitializeAsync called");
        _logger.LogInformation("Initializing Asterisk PBX adapter...");
        
        // Determine host/port - use trunk settings if trunk is configured, otherwise use SIP proxy
        string host;
        int port;
        string transport;
        bool useSrtp;
        
        if (configuration.TrunkConfiguration != null && configuration.TrunkConfiguration.EnableTrunking)
        {
            _logger.LogInformation("Trunk configuration detected - using trunk host/port");
            host = configuration.TrunkConfiguration.TrunkHost;
            port = configuration.TrunkConfiguration.TrunkPort;
            transport = configuration.TrunkConfiguration.TrunkTransport;
            useSrtp = configuration.TrunkConfiguration.UseSrtp;
        }
        else
        {
            host = configuration.SipProxyHost;
            port = configuration.SipProxyPort;
            transport = configuration.SipTransport;
            useSrtp = configuration.UseSrtp;
        }
        
        var initialized = await _pjsipManager.InitializeAsync(
            host,
            port,
            transport,
            useSrtp,
            cancellationToken);
        
        if (!initialized)
        {
            _logger.LogError("Failed to initialize PJSIP for Asterisk");
            return false;
        }
        
        // Register trunk if configured
        if (configuration.TrunkConfiguration != null && configuration.TrunkConfiguration.EnableTrunking)
        {
            if (configuration.TrunkConfiguration.RegisterTrunk)
            {
                _logger.LogInformation("Registering SIP trunk: {TrunkName} to {TrunkHost}:{TrunkPort}", 
                    configuration.TrunkConfiguration.TrunkName,
                    configuration.TrunkConfiguration.TrunkHost,
                    configuration.TrunkConfiguration.TrunkPort);
                
                try
                {
                    // Build trunk URI - for FreePBX, format is typically sip:TrunkName@Host
                    var trunkUri = $"sip:{configuration.TrunkConfiguration.TrunkUsername}@{host}";
                    var registrarUri = $"sip:{host}:{port}";
                    
                    // Use realm if provided, otherwise use host
                    var realm = !string.IsNullOrEmpty(configuration.TrunkConfiguration.TrunkRealm) 
                        ? configuration.TrunkConfiguration.TrunkRealm 
                        : host;
                    
                    Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] Calling CreateAccountWithAuthAsync with:");
                    Console.WriteLine($"  trunkUri: {trunkUri}");
                    Console.WriteLine($"  registrarUri: {registrarUri}");
                    Console.WriteLine($"  username: {configuration.TrunkConfiguration.TrunkUsername}");
                    Console.WriteLine($"  realm: {realm}");
                    System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] Calling CreateAccountWithAuthAsync");
                    
                    _trunkAccountId = await _pjsipManager.CreateAccountWithAuthAsync(
                        trunkUri,
                        registrarUri,
                        configuration.TrunkConfiguration.TrunkUsername,
                        configuration.TrunkConfiguration.TrunkPassword,
                        realm,
                        null, // No extension pool for trunks
                        configuration.TrunkConfiguration.UserAgent, // Pass User-Agent
                        cancellationToken);
                    
                    Console.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] CreateAccountWithAuthAsync returned: {_trunkAccountId}");
                    System.Diagnostics.Debug.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] CreateAccountWithAuthAsync returned: {_trunkAccountId}");
                    
                    if (_trunkAccountId.HasValue && _trunkAccountId.Value > 0)
                    {
                        _logger.LogInformation("Trunk registered successfully: {TrunkName} (Account ID: {AccountId})", 
                            configuration.TrunkConfiguration.TrunkName, _trunkAccountId.Value);
                    }
                    else
                    {
                        _logger.LogWarning("Trunk registration returned invalid account ID");
                        throw new InvalidOperationException("Trunk registration failed - invalid account ID");
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Failed to register trunk: {TrunkName}", configuration.TrunkConfiguration.TrunkName);
                    return false;
                }
            }
            else
            {
                _logger.LogInformation("Trunk registration disabled - using unauthenticated trunk");
            }
        }
        
        _logger.LogInformation("Asterisk PBX adapter initialized successfully");
        
        // Asterisk-specific initialization:
        // - Standard SIP registration (no proprietary protocols)
        // - Extension pool management
        // - Codec negotiation
        // - Call routing
        
        return true;
    }
    
    public async Task<ICallAgent> CreateCallAgentAsync(string agentId, string fromUri, CancellationToken cancellationToken = default)
    {
        if (_configuration == null)
        {
            throw new InvalidOperationException("Asterisk adapter not initialized");
        }
        
        _logger.LogInformation("Creating Asterisk call agent {AgentId} with URI {FromUri}", agentId, fromUri);
        
        // Create standard SIP call agent for Asterisk
        var loggerFactory = Microsoft.Extensions.Logging.LoggerFactory.Create(builder => builder.AddConsole());
        var agent = new SIPCallAgent(
            _pjsipManager,
            agentId,
            fromUri,
            loggerFactory.CreateLogger<SIPCallAgent>());
        
        // Set trunk credentials if trunk configuration is present and registration is enabled
        if (_configuration.TrunkConfiguration != null && 
            _configuration.TrunkConfiguration.EnableTrunking && 
            _configuration.TrunkConfiguration.RegisterTrunk &&
            !string.IsNullOrEmpty(_configuration.TrunkConfiguration.TrunkUsername) &&
            !string.IsNullOrEmpty(_configuration.TrunkConfiguration.TrunkPassword))
        {
            var trunkConfig = _configuration.TrunkConfiguration;
            var registrarUri = trunkConfig.TrunkHost.Contains(':') 
                ? $"sip:{trunkConfig.TrunkHost}" 
                : $"sip:{trunkConfig.TrunkHost}:{trunkConfig.TrunkPort}";
            var realm = !string.IsNullOrEmpty(trunkConfig.TrunkRealm) 
                ? trunkConfig.TrunkRealm 
                : trunkConfig.TrunkHost;
            
            _logger.LogInformation("Setting trunk credentials for agent {AgentId}: Username={Username}, Realm={Realm}, Registrar={RegistrarUri}", 
                agentId, trunkConfig.TrunkUsername, realm, registrarUri);
            
            agent.SetTrunkCredentials(
                trunkConfig.TrunkUsername,
                trunkConfig.TrunkPassword,
                realm,
                registrarUri);
        }
        
        await agent.InitializeAsync(cancellationToken);
        
        return agent;
    }
    
    public async Task<bool> ShutdownAsync(CancellationToken cancellationToken = default)
    {
        _logger.LogInformation("Shutting down Asterisk adapter...");
        
        // Cleanup extension pool if it exists
        if (_extensionPool != null)
        {
            _extensionPool.Dispose();
            _extensionPool = null;
        }
        
        await Task.CompletedTask;
        return true;
    }
}

