using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;

namespace EnterpriseUC.LoadTest.BT;

/// <summary>
/// BT IPC (IP Connect) trading turret adapter
/// </summary>
public class BTIPCAdapter : IPlatformAdapter
{
    private readonly ILogger<BTIPCAdapter> _logger;
    private readonly PJSIPManager _pjsipManager;
    private LoadTestConfiguration? _configuration;
    
    public PlatformType PlatformType => PlatformType.BTIPC;
    
    public BTIPCAdapter(ILogger<BTIPCAdapter> logger, PJSIPManager pjsipManager)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
    }
    
    public async Task<bool> InitializeAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken = default)
    {
        _configuration = configuration;
        
        _logger.LogInformation("Initializing BT IPC trading turret adapter...");
        
        var initialized = await _pjsipManager.InitializeAsync(
            configuration.SipProxyHost,
            configuration.SipProxyPort,
            configuration.SipTransport,
            configuration.UseSrtp,
            cancellationToken);
        
        if (initialized)
        {
            _logger.LogInformation("BT IPC adapter initialized successfully");
        }
        
        return initialized;
    }
    
    public async Task<ICallAgent> CreateCallAgentAsync(string agentId, string fromUri, CancellationToken cancellationToken = default)
    {
        if (_configuration == null)
        {
            throw new InvalidOperationException("Adapter not initialized");
        }
        
        _logger.LogInformation("Creating BT IPC call agent {AgentId} with URI {FromUri}", agentId, fromUri);
        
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
        _logger.LogInformation("Shutting down BT IPC adapter...");
        await Task.CompletedTask;
        return true;
    }
}

