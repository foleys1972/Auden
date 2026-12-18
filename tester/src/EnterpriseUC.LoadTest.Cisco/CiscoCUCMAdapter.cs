using Microsoft.Extensions.Logging;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.SIP;
using EnterpriseUC.LoadTest.SIP.PJSIP;
using System.Collections.Generic;

namespace EnterpriseUC.LoadTest.Cisco;

/// <summary>
/// Cisco CUCM platform adapter with JTAPI/BIB recording support
/// Supports 300+ SIP extensions, JTAPI call control, and Verint BIB recording
/// </summary>
public class CiscoCUCMAdapter : IPlatformAdapter
{
    private readonly ILogger<CiscoCUCMAdapter> _logger;
    private readonly ILoggerFactory _loggerFactory;
    private readonly PJSIPManager _pjsipManager;
    private LoadTestConfiguration? _configuration;
    private JTAPIConnection? _jtapiConnection;
    private SIPExtensionPoolManager? _extensionPool;
    private List<JTAPIConnection>? _clusterNodes; // For multiple CUCM nodes
    
    public PlatformType PlatformType => PlatformType.CiscoCUCM;
    
    public CiscoCUCMAdapter(ILogger<CiscoCUCMAdapter> logger, ILoggerFactory loggerFactory, PJSIPManager pjsipManager)
    {
        _logger = logger;
        _loggerFactory = loggerFactory;
        _pjsipManager = pjsipManager;
    }
    
    public async Task<bool> InitializeAsync(LoadTestConfiguration configuration, CancellationToken cancellationToken = default)
    {
        _configuration = configuration;
        
        _logger.LogInformation("Initializing Cisco CUCM adapter with JTAPI and BIB support...");
        
        // Initialize PJSIP with CUCM-specific settings
        var useSrtp = configuration.UseSrtp;
        var transport = configuration.SipTransport;
        
        var initialized = await _pjsipManager.InitializeAsync(
            configuration.SipProxyHost,
            configuration.SipProxyPort,
            transport,
            useSrtp,
            cancellationToken);
        
        if (!initialized)
        {
            _logger.LogError("Failed to initialize PJSIP");
            return false;
        }
        
        // Initialize JTAPI connection(s) - support single or multiple CUCM nodes
        if (configuration.PlatformSettings.ContainsKey("JTAPI"))
        {
            var jtapiConfig = configuration.PlatformSettings["JTAPI"] as JTAPIConfiguration;
            if (jtapiConfig != null)
            {
                // Check if multiple CUCM nodes are configured
                var clusterMode = configuration.RecordingSettings.GetValueOrDefault("CucmClusterMode", "Single");
                var nodeCount = int.Parse(configuration.RecordingSettings.GetValueOrDefault("CucmNodeCount", "1"));
                
                if (clusterMode == "Multiple" && nodeCount > 1)
                {
                    _logger.LogInformation("Initializing {NodeCount} CUCM cluster nodes", nodeCount);
                    _clusterNodes = new List<JTAPIConnection>();
                    
                    // Create multiple JTAPI connections for cluster
                    for (int i = 1; i <= nodeCount; i++)
                    {
                        var nodeConfig = new JTAPIConfiguration
                        {
                            CUCMHost = jtapiConfig.CUCMHost,
                            CUCMPort = jtapiConfig.CUCMPort,
                            Username = jtapiConfig.Username,
                            Password = jtapiConfig.Password,
                            ApplicationName = $"{jtapiConfig.ApplicationName}_Node{i}"
                        };
                        
                        var nodeConnection = new JTAPIConnection(
                            _loggerFactory.CreateLogger<JTAPIConnection>(),
                            nodeConfig);
                        
                        var nodeConnected = await nodeConnection.ConnectAsync(cancellationToken);
                        if (nodeConnected)
                        {
                            _clusterNodes.Add(nodeConnection);
                            _logger.LogInformation("CUCM cluster node {NodeId} connected", i);
                            
                            // Hook up BIB recording trigger for each node
                            nodeConnection.CallEventReceived += async (sender, callEvent) =>
                            {
                                if (callEvent.State == CallState.Connected && 
                                    configuration.EnableRecording &&
                                    configuration.RecordingProvider != RecordingProvider.None)
                                {
                                    // Trigger BIB recording via JTAPI - RIS returns endpoint from pool
                                    var recordingEndpoint = await nodeConnection.TriggerBIBRecordingAsync(
                                        callEvent.CallId,
                                        callEvent.FromUri,
                                        callEvent.ToUri,
                                        cancellationToken);
                                    
                                    if (recordingEndpoint != null)
                                    {
                                        _logger.LogInformation("RIS pool allocated endpoint {Endpoint} for call {CallId} on node {NodeId}", 
                                            recordingEndpoint, callEvent.CallId, i);
                                    }
                                    
                                    // Send call metadata
                                    await nodeConnection.SendCallMetadataAsync(
                                        callEvent.CallId,
                                        callEvent.FromUri,
                                        callEvent.ToUri,
                                        callEvent.State,
                                        new Dictionary<string, string> { { "CucmNode", i.ToString() } },
                                        cancellationToken);
                                }
                            };
                        }
                        else
                        {
                            _logger.LogWarning("Failed to connect CUCM cluster node {NodeId}", i);
                        }
                    }
                    
                    // Use first node as primary connection
                    if (_clusterNodes.Count > 0)
                    {
                        _jtapiConnection = _clusterNodes[0];
                        _logger.LogInformation("CUCM cluster initialized: {ConnectedNodes}/{TotalNodes} nodes connected", 
                            _clusterNodes.Count, nodeCount);
                    }
                }
                else
                {
                    // Single CUCM node
                    _logger.LogInformation("Initializing single CUCM node");
                    _jtapiConnection = new JTAPIConnection(
                        _loggerFactory.CreateLogger<JTAPIConnection>(),
                        jtapiConfig);
                    
                    var jtapiConnected = await _jtapiConnection.ConnectAsync(cancellationToken);
                    if (jtapiConnected)
                    {
                        _logger.LogInformation("JTAPI connection established");
                        
                       // Hook up BIB recording trigger
                       _jtapiConnection.CallEventReceived += async (sender, callEvent) =>
                       {
                           if (callEvent.State == CallState.Connected && 
                               configuration.EnableRecording &&
                               configuration.RecordingProvider != RecordingProvider.None)
                           {
                               // Trigger BIB recording via JTAPI - RIS returns endpoint from pool
                               var recordingEndpoint = await _jtapiConnection.TriggerBIBRecordingAsync(
                                   callEvent.CallId,
                                   callEvent.FromUri,
                                   callEvent.ToUri,
                                   cancellationToken);
                               
                               if (recordingEndpoint != null)
                               {
                                   _logger.LogInformation("RIS pool allocated endpoint {Endpoint} for call {CallId}", 
                                       recordingEndpoint, callEvent.CallId);
                               }
                               
                               // Send call metadata
                               await _jtapiConnection.SendCallMetadataAsync(
                                   callEvent.CallId,
                                   callEvent.FromUri,
                                   callEvent.ToUri,
                                   callEvent.State,
                                   cancellationToken: cancellationToken);
                           }
                       };
                    }
                }
            }
        }
        
        // Initialize SIP extension pool if configured
        if (configuration.PlatformSettings.ContainsKey("SIPExtensionPool"))
        {
            var pool = configuration.PlatformSettings["SIPExtensionPool"] as SIPExtensionPool;
            if (pool != null)
            {
                _extensionPool = new SIPExtensionPoolManager(
                    _loggerFactory.CreateLogger<SIPExtensionPoolManager>(),
                    _pjsipManager,
                    pool);
                
                var registered = await _extensionPool.RegisterAllExtensionsAsync(cancellationToken);
                _logger.LogInformation("SIP extension pool: {Registered}/{Total} extensions registered", 
                    _extensionPool.RegisteredCount, pool.ExtensionCount);
            }
        }
        
        _logger.LogInformation("Cisco CUCM adapter initialized successfully");
        return true;
    }
    
    public async Task<ICallAgent> CreateCallAgentAsync(string agentId, string fromUri, CancellationToken cancellationToken = default)
    {
        if (_configuration == null)
        {
            throw new InvalidOperationException("Adapter not initialized");
        }
        
        // Check if Jabber Client Mode is enabled
        var enableJabberMode = _configuration.PlatformSettings.GetValueOrDefault("EnableJabberClientMode", false) as bool? ?? false;
        
        // Try to get agent from extension pool first
        if (_extensionPool != null)
        {
            var poolAgent = _extensionPool.GetExtension(fromUri);
            if (poolAgent != null)
            {
                _logger.LogInformation("Using extension from pool: {FromUri}", fromUri);
                
                // If Jabber mode is enabled and agent is not already a JabberCallAgent, wrap it
                if (enableJabberMode && poolAgent is not JabberCallAgent && _jtapiConnection != null)
                {
                    var sipAgent = poolAgent as SIPCallAgent;
                    if (sipAgent != null)
                    {
                        var jabberAgent = new JabberCallAgent(
                            sipAgent,
                            agentId,
                            fromUri,
                            _loggerFactory.CreateLogger<JabberCallAgent>(),
                            _jtapiConnection);
                        await jabberAgent.InitializeAsync(cancellationToken);
                        return jabberAgent;
                    }
                }
                
                return poolAgent;
            }
            
            // Get random extension from pool
            var randomAgent = _extensionPool.GetRandomExtension();
            if (randomAgent != null)
            {
                _logger.LogInformation("Using random extension from pool for agent {AgentId}", agentId);
                
                // If Jabber mode is enabled and agent is not already a JabberCallAgent, wrap it
                if (enableJabberMode && randomAgent is not JabberCallAgent && _jtapiConnection != null)
                {
                    var sipAgent = randomAgent as SIPCallAgent;
                    if (sipAgent != null)
                    {
                        var jabberAgent = new JabberCallAgent(
                            sipAgent,
                            agentId,
                            fromUri,
                            _loggerFactory.CreateLogger<JabberCallAgent>(),
                            _jtapiConnection);
                        await jabberAgent.InitializeAsync(cancellationToken);
                        return jabberAgent;
                    }
                }
                
                return randomAgent;
            }
        }
        
        // Fallback: create new agent
        _logger.LogInformation("Creating new Cisco CUCM call agent {AgentId} with URI {FromUri}", agentId, fromUri);
        
        var baseAgent = new SIPCallAgent(
            _pjsipManager,
            agentId,
            fromUri,
            _loggerFactory.CreateLogger<SIPCallAgent>());
        
        await baseAgent.InitializeAsync(cancellationToken);
        
        // If Jabber Client Mode is enabled, wrap with JabberCallAgent
        if (enableJabberMode && _jtapiConnection != null)
        {
            _logger.LogInformation("Wrapping agent {AgentId} with JabberCallAgent for BiB recording", agentId);
            var jabberAgent = new JabberCallAgent(
                baseAgent,
                agentId,
                fromUri,
                _loggerFactory.CreateLogger<JabberCallAgent>(),
                _jtapiConnection);
            await jabberAgent.InitializeAsync(cancellationToken);
            return jabberAgent;
        }
        
        return baseAgent;
    }
    
    public async Task<bool> ShutdownAsync(CancellationToken cancellationToken = default)
    {
        _logger.LogInformation("Shutting down Cisco CUCM adapter...");
        
        // Unregister extension pool
        if (_extensionPool != null)
        {
            await _extensionPool.UnregisterAllExtensionsAsync(cancellationToken);
            _extensionPool.Dispose();
        }
        
        // Disconnect JTAPI (single or cluster)
        if (_clusterNodes != null)
        {
            foreach (var node in _clusterNodes)
            {
                await node.DisconnectAsync(cancellationToken);
                node.Dispose();
            }
            _clusterNodes.Clear();
        }
        else if (_jtapiConnection != null)
        {
            await _jtapiConnection.DisconnectAsync(cancellationToken);
            _jtapiConnection.Dispose();
        }
        
        return true;
    }
    
    public SIPExtensionPoolManager? ExtensionPool => _extensionPool;
    public JTAPIConnection? JTAPIConnection => _jtapiConnection;
}
