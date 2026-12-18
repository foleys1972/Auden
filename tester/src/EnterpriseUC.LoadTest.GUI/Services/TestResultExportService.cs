using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Service for exporting test results to various formats
/// </summary>
public class TestResultExportService
{
    /// <summary>
    /// Export test result to JSON format
    /// </summary>
    public string ExportToJson(LoadTestResult result)
    {
        var options = new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase
        };
        
        return JsonSerializer.Serialize(result, options);
    }
    
    /// <summary>
    /// Export test result to CSV format
    /// </summary>
    public string ExportToCsv(LoadTestResult result)
    {
        var sb = new StringBuilder();
        
        // Header
        sb.AppendLine("Test Result Summary");
        sb.AppendLine($"Test Name,{result.TestName}");
        sb.AppendLine($"Test ID,{result.TestId}");
        sb.AppendLine($"Start Time,{result.StartTime:yyyy-MM-dd HH:mm:ss}");
        sb.AppendLine($"End Time,{result.EndTime:yyyy-MM-dd HH:mm:ss}");
        sb.AppendLine($"Duration,{result.Duration:hh\\:mm\\:ss}");
        sb.AppendLine();
        
        // Statistics
        sb.AppendLine("Statistics");
        sb.AppendLine($"Total Calls Attempted,{result.TotalCallsAttempted}");
        sb.AppendLine($"Total Calls Connected,{result.TotalCallsConnected}");
        sb.AppendLine($"Total Calls Failed,{result.TotalCallsFailed}");
        sb.AppendLine($"Success Rate,{result.SuccessRate:F2}%");
        sb.AppendLine();
        
        // Call Duration Metrics
        sb.AppendLine("Call Duration Metrics");
        sb.AppendLine($"Average Call Duration,{result.AverageCallDuration:hh\\:mm\\:ss}");
        sb.AppendLine($"Min Call Duration,{result.MinCallDuration:hh\\:mm\\:ss}");
        sb.AppendLine($"Max Call Duration,{result.MaxCallDuration:hh\\:mm\\:ss}");
        sb.AppendLine();
        
        // Call Setup Metrics
        sb.AppendLine("Call Setup Metrics (ms)");
        sb.AppendLine($"Average Setup Time,{result.AverageCallSetupTime:F2}");
        sb.AppendLine($"Min Setup Time,{result.MinCallSetupTime:F2}");
        sb.AppendLine($"Max Setup Time,{result.MaxCallSetupTime:F2}");
        sb.AppendLine();
        
        // Performance Metrics
        sb.AppendLine("Performance Metrics");
        sb.AppendLine($"Calls Per Second,{result.CallsPerSecond:F2}");
        sb.AppendLine($"Peak Concurrent Calls,{result.PeakConcurrentCalls}");
        sb.AppendLine($"Average Concurrent Calls,{result.AverageConcurrentCalls:F2}");
        sb.AppendLine();
        
        // Resource Usage
        sb.AppendLine("Resource Usage");
        sb.AppendLine($"Average CPU Usage,{result.AverageCpuUsage:F2}%");
        sb.AppendLine($"Average Memory Usage,{result.AverageMemoryUsage:F2} MB");
        sb.AppendLine($"Peak Memory Usage,{result.PeakMemoryUsage:F2} MB");
        sb.AppendLine();
        
        // Error Counts
        if (result.ErrorCounts.Any())
        {
            sb.AppendLine("Error Counts");
            sb.AppendLine("Error Type,Count");
            foreach (var error in result.ErrorCounts.OrderByDescending(e => e.Value))
            {
                sb.AppendLine($"{error.Key},{error.Value}");
            }
            sb.AppendLine();
        }
        
        // Failed Calls
        if (result.FailedCalls.Any())
        {
            sb.AppendLine("Failed Calls");
            sb.AppendLine("Call ID,From URI,To URI,State,Error Message,Start Time");
            foreach (var call in result.FailedCalls)
            {
                sb.AppendLine($"{call.CallId},{call.FromUri},{call.ToUri},{call.State},{call.ErrorMessage ?? "N/A"},{call.StartTime:yyyy-MM-dd HH:mm:ss}");
            }
        }
        
        return sb.ToString();
    }
    
    /// <summary>
    /// Export private wire test results to CSV
    /// </summary>
    public string ExportPrivateWireResultsToCsv(List<PrivateWireLine> lines)
    {
        var sb = new StringBuilder();
        
        // Header
        sb.AppendLine("Private Wire Test Results");
        sb.AppendLine($"Export Date,{DateTime.Now:yyyy-MM-dd HH:mm:ss}");
        sb.AppendLine();
        
        // Column headers
        sb.AppendLine("Line Number,Line URI,Line Type,Direction,State,Total Tests,Successful Tests,Failed Tests,Success Rate,Last Test Time,Last Error");
        
        // Data rows
        foreach (var line in lines)
        {
            var successRate = line.TotalTests > 0 
                ? (double)line.SuccessfulTests / line.TotalTests * 100.0 
                : 0.0;
            
            var lastTestTime = line.LastTestTime?.ToString("yyyy-MM-dd HH:mm:ss") ?? "N/A";
            var lastError = line.LastError ?? "N/A";
            
            sb.AppendLine($"{line.LineNumber},{line.LineUri},{line.LineType},{line.Direction},{line.State},{line.TotalTests},{line.SuccessfulTests},{line.FailedTests},{successRate:F2}%,{lastTestTime},{lastError}");
        }
        
        return sb.ToString();
    }
    
    /// <summary>
    /// Export SIP events to CSV
    /// </summary>
    public string ExportSipEventsToCsv(List<SipEvent> events)
    {
        var sb = new StringBuilder();
        
        // Header
        sb.AppendLine("SIP/RTP Event Log");
        sb.AppendLine($"Export Date,{DateTime.Now:yyyy-MM-dd HH:mm:ss}");
        sb.AppendLine();
        
        // Column headers
        sb.AppendLine("Timestamp,Line ID,Line Number,Event Type,Direction,Message,Details");
        
        // Data rows
        foreach (var evt in events)
        {
            var details = evt.Details?.Replace(",", ";") ?? string.Empty;
            sb.AppendLine($"{evt.Timestamp:yyyy-MM-dd HH:mm:ss.fff},{evt.LineId},{evt.LineNumber},{evt.EventType},{evt.Direction},{evt.Message},{details}");
        }
        
        return sb.ToString();
    }
}

