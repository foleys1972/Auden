namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Results from a load test execution
/// </summary>
public class LoadTestResult
{
    public string TestId { get; set; } = Guid.NewGuid().ToString();
    public string TestName { get; set; } = string.Empty;
    public DateTime StartTime { get; set; }
    public DateTime EndTime { get; set; }
    public TimeSpan Duration => EndTime - StartTime;
    
    // Statistics
    public int TotalCallsAttempted { get; set; }
    public int TotalCallsConnected { get; set; }
    public int TotalCallsFailed { get; set; }
    public double SuccessRate => TotalCallsAttempted > 0 
        ? (double)TotalCallsConnected / TotalCallsAttempted * 100.0 
        : 0.0;
    
    public TimeSpan AverageCallDuration { get; set; }
    public TimeSpan MinCallDuration { get; set; }
    public TimeSpan MaxCallDuration { get; set; }
    
    public double AverageCallSetupTime { get; set; } // milliseconds
    public double MinCallSetupTime { get; set; }
    public double MaxCallSetupTime { get; set; }
    
    // Performance Metrics
    public double CallsPerSecond { get; set; }
    public int PeakConcurrentCalls { get; set; }
    public double AverageConcurrentCalls { get; set; }
    
    // Error Details
    public Dictionary<string, int> ErrorCounts { get; set; } = new();
    public List<CallInfo> FailedCalls { get; set; } = new();
    
    // Resource Usage
    public double AverageCpuUsage { get; set; }
    public double AverageMemoryUsage { get; set; } // MB
    public double PeakMemoryUsage { get; set; } // MB
}

