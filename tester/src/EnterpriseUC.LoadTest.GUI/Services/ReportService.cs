using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.Services;

public class ReportService
{
    /// <summary>
    /// Generate HTML report from signalling test results
    /// </summary>
    public string GenerateHtmlReport(SignallingTestResult result)
    {
        var html = new StringBuilder();
        html.AppendLine("<!DOCTYPE html>");
        html.AppendLine("<html><head>");
        html.AppendLine("<meta charset='UTF-8'>");
        html.AppendLine("<title>Signalling Test Report</title>");
        html.AppendLine("<style>");
        html.AppendLine("body { font-family: Arial, sans-serif; margin: 20px; background: #f5f5f5; }");
        html.AppendLine(".container { background: white; padding: 20px; border-radius: 8px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }");
        html.AppendLine("h1 { color: #1E3A5F; }");
        html.AppendLine("h2 { color: #333; border-bottom: 2px solid #0066CC; padding-bottom: 5px; }");
        html.AppendLine("table { width: 100%; border-collapse: collapse; margin: 15px 0; }");
        html.AppendLine("th, td { padding: 10px; text-align: left; border-bottom: 1px solid #ddd; }");
        html.AppendLine("th { background: #0066CC; color: white; }");
        html.AppendLine("tr:hover { background: #f5f5f5; }");
        html.AppendLine(".success { color: #28A745; }");
        html.AppendLine(".error { color: #DC3545; }");
        html.AppendLine(".stat-box { display: inline-block; padding: 15px; margin: 10px; background: #F0F7FF; border-radius: 4px; min-width: 150px; }");
        html.AppendLine("</style></head><body>");
        
        html.AppendLine("<div class='container'>");
        html.AppendLine($"<h1>Signalling Test Report</h1>");
        html.AppendLine($"<p><strong>Test ID:</strong> {result.TestId}</p>");
        html.AppendLine($"<p><strong>Start Time:</strong> {result.StartTime:yyyy-MM-dd HH:mm:ss}</p>");
        html.AppendLine($"<p><strong>End Time:</strong> {result.EndTime:yyyy-MM-dd HH:mm:ss}</p>");
        html.AppendLine($"<p><strong>Duration:</strong> {result.Duration.TotalSeconds:F2} seconds</p>");
        
        // Statistics
        html.AppendLine("<h2>Statistics</h2>");
        html.AppendLine("<div>");
        html.AppendLine($"<div class='stat-box'><strong>Total Sent:</strong><br>{result.TotalMessagesSent}</div>");
        html.AppendLine($"<div class='stat-box'><strong>Total Received:</strong><br>{result.TotalMessagesReceived}</div>");
        html.AppendLine($"<div class='stat-box'><strong>Successful:</strong><br><span class='success'>{result.SuccessfulMessages}</span></div>");
        html.AppendLine($"<div class='stat-box'><strong>Failed:</strong><br><span class='error'>{result.FailedMessages}</span></div>");
        html.AppendLine($"<div class='stat-box'><strong>Timeouts:</strong><br>{result.TimeoutMessages}</div>");
        html.AppendLine("</div>");
        
        // Response Times
        html.AppendLine("<h2>Response Times</h2>");
        html.AppendLine("<table>");
        html.AppendLine("<tr><th>Metric</th><th>Value</th></tr>");
        html.AppendLine($"<tr><td>Average</td><td>{result.AverageResponseTime.TotalMilliseconds:F2} ms</td></tr>");
        html.AppendLine($"<tr><td>Minimum</td><td>{result.MinResponseTime.TotalMilliseconds:F2} ms</td></tr>");
        html.AppendLine($"<tr><td>Maximum</td><td>{result.MaxResponseTime.TotalMilliseconds:F2} ms</td></tr>");
        html.AppendLine("</table>");
        
        // Messages by Type
        if (result.MessagesByType.Any())
        {
            html.AppendLine("<h2>Messages by Type</h2>");
            html.AppendLine("<table>");
            html.AppendLine("<tr><th>Message Type</th><th>Count</th></tr>");
            foreach (var kvp in result.MessagesByType.OrderByDescending(x => x.Value))
            {
                html.AppendLine($"<tr><td>{kvp.Key}</td><td>{kvp.Value}</td></tr>");
            }
            html.AppendLine("</table>");
        }
        
        // Response Codes
        if (result.ResponsesByCode.Any())
        {
            html.AppendLine("<h2>Response Codes</h2>");
            html.AppendLine("<table>");
            html.AppendLine("<tr><th>Code</th><th>Count</th></tr>");
            foreach (var kvp in result.ResponsesByCode.OrderBy(x => x.Key))
            {
                var className = kvp.Key >= 200 && kvp.Key < 300 ? "success" : "error";
                html.AppendLine($"<tr><td class='{className}'>{kvp.Key}</td><td>{kvp.Value}</td></tr>");
            }
            html.AppendLine("</table>");
        }
        
        // Captured Messages
        if (result.CapturedMessages.Any())
        {
            html.AppendLine("<h2>Captured Messages</h2>");
            html.AppendLine("<table>");
            html.AppendLine("<tr><th>Timestamp</th><th>Type</th><th>From</th><th>To</th><th>Call-ID</th><th>Response Time</th></tr>");
            foreach (var msg in result.CapturedMessages.Take(1000)) // Limit to 1000 for performance
            {
                html.AppendLine($"<tr>");
                html.AppendLine($"<td>{msg.Timestamp:HH:mm:ss.fff}</td>");
                html.AppendLine($"<td>{msg.MessageType}</td>");
                html.AppendLine($"<td>{msg.FromUri}</td>");
                html.AppendLine($"<td>{msg.ToUri}</td>");
                html.AppendLine($"<td>{msg.CallId}</td>");
                html.AppendLine($"<td>{(msg.ResponseTime.HasValue ? $"{msg.ResponseTime.Value.TotalMilliseconds:F2} ms" : "-")}</td>");
                html.AppendLine("</tr>");
            }
            html.AppendLine("</table>");
            if (result.CapturedMessages.Count > 1000)
            {
                html.AppendLine($"<p><em>Showing first 1000 of {result.CapturedMessages.Count} messages</em></p>");
            }
        }
        
        // Errors
        if (result.Errors.Any())
        {
            html.AppendLine("<h2>Errors</h2>");
            html.AppendLine("<ul>");
            foreach (var error in result.Errors)
            {
                html.AppendLine($"<li class='error'>{error}</li>");
            }
            html.AppendLine("</ul>");
        }
        
        html.AppendLine("</div></body></html>");
        return html.ToString();
    }
    
    /// <summary>
    /// Generate CSV report
    /// </summary>
    public string GenerateCsvReport(SignallingTestResult result)
    {
        var csv = new StringBuilder();
        csv.AppendLine("Timestamp,MessageType,Method,FromUri,ToUri,CallId,CSeq,Direction,ResponseCode,ResponseTime(ms)");
        
        foreach (var msg in result.CapturedMessages)
        {
            csv.AppendLine($"{msg.Timestamp:yyyy-MM-dd HH:mm:ss.fff}," +
                          $"{msg.MessageType}," +
                          $"{msg.Method}," +
                          $"{msg.FromUri}," +
                          $"{msg.ToUri}," +
                          $"{msg.CallId}," +
                          $"{msg.CSeq}," +
                          $"{msg.Direction}," +
                          $"{msg.ResponseCode}," +
                          $"{(msg.ResponseTime.HasValue ? msg.ResponseTime.Value.TotalMilliseconds.ToString("F2") : "")}");
        }
        
        return csv.ToString();
    }
    
    /// <summary>
    /// Generate JSON report
    /// </summary>
    public string GenerateJsonReport(SignallingTestResult result)
    {
        var options = new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase
        };
        
        return JsonSerializer.Serialize(result, options);
    }
}

