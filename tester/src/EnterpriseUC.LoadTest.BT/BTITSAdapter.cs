using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;

namespace EnterpriseUC.LoadTest.BT;

/// <summary>
/// BT ITS (Integrated Trading System) trading turret adapter
/// </summary>
public class BTITSAdapter : IPlatformAdapter
{
    private readonly ILogger<BTITSAdapter> _logger;
    private readonly PJSIPManager _pjsipManager;
    private LoadTestConfiguration? _configuration;
    
    public PlatformType PlatformType => PlatformType.BTITS;
    
    public BTITSAdapter(ILogger<BTITSAdapter> logger, PJSIPManager pjsipManager)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
    }
    
    public async Task<bool> InitializeAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken = default)
    {
        _configuration = configuration;
        
        _logger.LogInformation("Initializing BT ITS trading turret adapter...");
        
        // BT ITS uses SIP but with specific trading turret protocols
        var initialized = await _pjsipManager.InitializeAsync(
            configuration.SipProxyHost,
            configuration.SipProxyPort,
            configuration.SipTransport,
            configuration.UseSrtp,
            cancellationToken);
        
        if (initialized)
        {
            _logger.LogInformation("BT ITS adapter initialized successfully");
            
            // BT ITS-specific initialization:
            // - Trading turret protocol setup
            // - Hotkey/button emulation
            // - Multi-line support
            // - Speaker/mic control
        }
        
        return initialized;
    }
    
    public async Task<ICallAgent> CreateCallAgentAsync(string agentId, string fromUri, CancellationToken cancellationToken = default)
    {
        if (_configuration == null)
        {
            throw new InvalidOperationException("Adapter not initialized");
        }
        
        _logger.LogInformation("Creating BT ITS call agent {AgentId} with URI {FromUri}", agentId, fromUri);
        
        // BT ITS agents may have multiple lines, hotkeys, etc.
        var loggerFactory = Microsoft.Extensions.Logging.LoggerFactory.Create(builder => builder.AddConsole());
        var agent = new SIPCallAgent(
            _pjsipManager,
            agentId,
            fromUri,
            loggerFactory.CreateLogger<SIPCallAgent>());
        
        await agent.InitializeAsync(cancellationToken);
        
        return agent;
    }
    
    public async Task<bool> ShutdownAsync(CancellationToken cancellationToken = default)
    {
        _logger.LogInformation("Shutting down BT ITS adapter...");
        await Task.CompletedTask;
        return true;
    }
}

