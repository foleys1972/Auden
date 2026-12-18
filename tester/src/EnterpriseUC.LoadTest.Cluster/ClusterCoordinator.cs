using Microsoft.Extensions.Logging;
using StackExchange.Redis;
using EnterpriseUC.LoadTest.Core.Interfaces;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.Cluster;

/// <summary>
/// Coordinates load testing across multiple nodes using Redis and gRPC
/// </summary>
public class ClusterCoordinator
{
    private readonly ILogger<ClusterCoordinator> _logger;
    private readonly IConnectionMultiplexer? _redis;
    private readonly string _nodeId;
    private bool _isCoordinator = false;
    
    public ClusterCoordinator(ILogger<ClusterCoordinator> logger, string? redisConnectionString = null)
    {
        _logger = logger;
        _nodeId = Environment.MachineName + "_" + Guid.NewGuid().ToString("N")[..8];
        
        if (!string.IsNullOrEmpty(redisConnectionString))
        {
            try
            {
                _redis = ConnectionMultiplexer.Connect(redisConnectionString);
                _logger.LogInformation("Connected to Redis cluster coordinator");
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to connect to Redis, running in standalone mode");
            }
        }
    }
    
    public string NodeId => _nodeId;
    public bool IsCoordinator => _isCoordinator;
    public bool IsConnected => _redis?.IsConnected ?? false;
    
    public async Task<bool> RegisterNodeAsync(CancellationToken cancellationToken = default)
    {
        if (_redis == null || !_redis.IsConnected)
        {
            _isCoordinator = true; // First/only node becomes coordinator
            return true;
        }
        
        try
        {
            var db = _redis.GetDatabase();
            await db.StringSetAsync($"node:{_nodeId}:status", "active", TimeSpan.FromMinutes(5));
            await db.StringSetAsync($"node:{_nodeId}:timestamp", DateTime.UtcNow.ToString("O"));
            
            // Try to become coordinator
            var coordinatorKey = "cluster:coordinator";
            var setResult = await db.StringSetAsync(coordinatorKey, _nodeId, TimeSpan.FromMinutes(1), When.NotExists);
            _isCoordinator = setResult;
            
            if (_isCoordinator)
            {
                _logger.LogInformation("Node {NodeId} is now the cluster coordinator", _nodeId);
            }
            else
            {
                _logger.LogInformation("Node {NodeId} registered as cluster member", _nodeId);
            }
            
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to register node");
            return false;
        }
    }
    
    public async Task<List<string>> GetActiveNodesAsync(CancellationToken cancellationToken = default)
    {
        if (_redis == null || !_redis.IsConnected)
        {
            return new List<string> { _nodeId };
        }
        
        try
        {
            var server = _redis.GetServer(_redis.GetEndPoints().First());
            var keys = server.Keys(pattern: "node:*:status");
            var nodes = new List<string>();
            
            foreach (var key in keys)
            {
                var nodeId = key.ToString().Split(':')[1];
                nodes.Add(nodeId);
            }
            
            return nodes;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to get active nodes");
            return new List<string> { _nodeId };
        }
    }
    
    public async Task PublishTestStatusAsync(string testId, string status, CancellationToken cancellationToken = default)
    {
        if (_redis == null || !_redis.IsConnected)
        {
            return;
        }
        
        try
        {
            var db = _redis.GetDatabase();
            await db.StringSetAsync($"test:{testId}:status", status);
            await db.StringSetAsync($"test:{testId}:node", _nodeId);
            await db.StringSetAsync($"test:{testId}:timestamp", DateTime.UtcNow.ToString("O"));
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to publish test status");
        }
    }
    
    public void Dispose()
    {
        _redis?.Dispose();
    }
}

