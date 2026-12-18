using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;

namespace EnterpriseUC.LoadTest.BT;

/// <summary>
/// Speakerbus trading turret adapter
/// </summary>
public class SpeakerbusAdapter : IPlatformAdapter
{
    private readonly ILogger<SpeakerbusAdapter> _logger;
    private readonly PJSIPManager _pjsipManager;
    private LoadTestConfiguration? _configuration;
    
    public PlatformType PlatformType => PlatformType.Speakerbus;
    
    public SpeakerbusAdapter(ILogger<SpeakerbusAdapter> logger, PJSIPManager pjsipManager)
    {
        _logger = logger;
        _pjsipManager = pjsipManager;
    }
    
    public async Task<bool> InitializeAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken = default)
    {
        _configuration = configuration;
        
        _logger.LogInformation("Initializing Speakerbus trading turret adapter...");
        
        var initialized = await _pjsipManager.InitializeAsync(
            configuration.SipProxyHost,
            configuration.SipProxyPort,
            configuration.SipTransport,
            configuration.UseSrtp,
            cancellationToken);
        
        if (initialized)
        {
            _logger.LogInformation("Speakerbus adapter initialized successfully");
        }
        
        return initialized;
    }
    
    public async Task<ICallAgent> CreateCallAgentAsync(string agentId, string fromUri, CancellationToken cancellationToken = default)
    {
        if (_configuration == null)
        {
            throw new InvalidOperationException("Adapter not initialized");
        }
        
        _logger.LogInformation("Creating Speakerbus call agent {AgentId} with URI {FromUri}", agentId, fromUri);
        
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
        _logger.LogInformation("Shutting down Speakerbus adapter...");
        await Task.CompletedTask;
        return true;
    }
}

