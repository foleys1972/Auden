using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using EnterpriseUC.LoadTest.Core.Models;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.GUI.Services;

/// <summary>
/// Service for managing and executing scheduled tests
/// </summary>
public class TestSchedulingService : IDisposable
{
    private readonly ILogger<TestSchedulingService>? _logger;
    private readonly Dictionary<string, Timer> _scheduleTimers = new();
    private readonly Dictionary<string, CancellationTokenSource> _scheduleCancellationTokens = new();
    private bool _disposed = false;
    
    public event EventHandler<TestSchedule>? ScheduleExecuting;
    public event EventHandler<(TestSchedule Schedule, LoadTestResult? Result)>? ScheduleCompleted;
    public event EventHandler<(TestSchedule Schedule, Exception Error)>? ScheduleError;
    
    public TestSchedulingService(ILogger<TestSchedulingService>? logger = null)
    {
        _logger = logger;
    }
    
    /// <summary>
    /// Start monitoring and executing schedules
    /// </summary>
    public void StartMonitoring(List<TestSchedule> schedules)
    {
        foreach (var schedule in schedules.Where(s => s.IsEnabled))
        {
            StartSchedule(schedule);
        }
    }
    
    /// <summary>
    /// Start a specific schedule
    /// </summary>
    public void StartSchedule(TestSchedule schedule)
    {
        if (!schedule.IsEnabled)
        {
            _logger?.LogDebug("Schedule {ScheduleName} is disabled, skipping", schedule.ScheduleName);
            return;
        }
        
        if (_scheduleTimers.ContainsKey(schedule.ScheduleId))
        {
            _logger?.LogWarning("Schedule {ScheduleName} is already running", schedule.ScheduleName);
            return;
        }
        
        try
        {
            DateTime? nextExecution = CalculateNextExecution(schedule);
            if (nextExecution == null)
            {
                _logger?.LogWarning("Could not calculate next execution for schedule {ScheduleName}", schedule.ScheduleName);
                return;
            }
            
            schedule.NextExecutionTime = nextExecution;
            var delay = nextExecution.Value - DateTime.UtcNow;
            
            if (delay <= TimeSpan.Zero)
            {
                // Execute immediately
                _ = ExecuteScheduleAsync(schedule);
            }
            else
            {
                _logger?.LogInformation("Scheduling {ScheduleName} to run at {NextExecution}", 
                    schedule.ScheduleName, nextExecution);
                
                var timer = new Timer(async _ =>
                {
                    await ExecuteScheduleAsync(schedule);
                }, null, delay, Timeout.InfiniteTimeSpan);
                
                _scheduleTimers[schedule.ScheduleId] = timer;
            }
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error starting schedule {ScheduleName}", schedule.ScheduleName);
        }
    }
    
    /// <summary>
    /// Stop a specific schedule
    /// </summary>
    public void StopSchedule(TestSchedule schedule)
    {
        if (_scheduleTimers.TryGetValue(schedule.ScheduleId, out var timer))
        {
            timer.Dispose();
            _scheduleTimers.Remove(schedule.ScheduleId);
        }
        
        if (_scheduleCancellationTokens.TryGetValue(schedule.ScheduleId, out var cts))
        {
            cts.Cancel();
            _scheduleCancellationTokens.Remove(schedule.ScheduleId);
        }
    }
    
    /// <summary>
    /// Stop all schedules
    /// </summary>
    public void StopAll()
    {
        foreach (var timer in _scheduleTimers.Values)
        {
            timer.Dispose();
        }
        _scheduleTimers.Clear();
        
        foreach (var cts in _scheduleCancellationTokens.Values)
        {
            cts.Cancel();
        }
        _scheduleCancellationTokens.Clear();
    }
    
    /// <summary>
    /// Calculate next execution time for a schedule
    /// </summary>
    private DateTime? CalculateNextExecution(TestSchedule schedule)
    {
        switch (schedule.ScheduleType)
        {
            case ScheduleType.OneTime:
                return schedule.ExecuteAt;
                
            case ScheduleType.Immediate:
                return DateTime.UtcNow;
                
            case ScheduleType.Recurring:
                if (schedule.RecurrencePattern == null)
                    return null;
                
                return CalculateRecurrenceNextExecution(schedule.RecurrencePattern);
                
            default:
                return null;
        }
    }
    
    /// <summary>
    /// Calculate next execution for recurring schedule
    /// </summary>
    private DateTime CalculateRecurrenceNextExecution(RecurrencePattern pattern)
    {
        var now = DateTime.UtcNow;
        var next = pattern.StartDate.Date.Add(pattern.TimeOfDay);
        
        // If start date is in the future, use it
        if (next > now)
            return next;
        
        switch (pattern.Type)
        {
            case RecurrenceType.Minutes:
                while (next <= now)
                {
                    next = next.AddMinutes(pattern.Interval);
                }
                break;
                
            case RecurrenceType.Hours:
                while (next <= now)
                {
                    next = next.AddHours(pattern.Interval);
                }
                break;
                
            case RecurrenceType.Daily:
                while (next <= now)
                {
                    next = next.AddDays(pattern.Interval);
                }
                break;
                
            case RecurrenceType.Weekly:
                while (next <= now || !pattern.DaysOfWeek.Contains(next.DayOfWeek))
                {
                    next = next.AddDays(1);
                    if (next.DayOfWeek == DayOfWeek.Monday && !pattern.DaysOfWeek.Contains(DayOfWeek.Monday))
                    {
                        // Skip to next week if Monday not in pattern
                        next = next.AddDays(7 * (pattern.Interval - 1));
                    }
                }
                break;
                
            case RecurrenceType.Monthly:
                while (next <= now)
                {
                    next = next.AddMonths(pattern.Interval);
                    if (pattern.DayOfMonth.HasValue)
                    {
                        // Adjust to specific day of month
                        var targetDay = Math.Min(pattern.DayOfMonth.Value, DateTime.DaysInMonth(next.Year, next.Month));
                        next = new DateTime(next.Year, next.Month, targetDay).Add(pattern.TimeOfDay);
                    }
                }
                break;
        }
        
        // Check end date
        if (pattern.EndDate.HasValue && next > pattern.EndDate.Value)
        {
            return DateTime.MaxValue; // No more executions
        }
        
        return next;
    }
    
    /// <summary>
    /// Execute a scheduled test
    /// </summary>
    private async Task ExecuteScheduleAsync(TestSchedule schedule)
    {
        try
        {
            _logger?.LogInformation("Executing scheduled test: {ScheduleName}", schedule.ScheduleName);
            
            ScheduleExecuting?.Invoke(this, schedule);
            
            // Create cancellation token for this execution
            var cts = new CancellationTokenSource();
            _scheduleCancellationTokens[schedule.ScheduleId] = cts;
            
            // Note: Actual test execution would be handled by the test engine
            // This is a placeholder - the actual execution should be delegated to the test engine
            // For now, we'll just update the schedule and notify
            
            schedule.LastExecutionTime = DateTime.UtcNow;
            schedule.ExecutionCount++;
            schedule.ModifiedDate = DateTime.UtcNow;
            
            // Calculate next execution if recurring
            if (schedule.ScheduleType == ScheduleType.Recurring && schedule.IsEnabled)
            {
                var nextExecution = CalculateNextExecution(schedule);
                if (nextExecution.HasValue && nextExecution.Value < DateTime.MaxValue)
                {
                    schedule.NextExecutionTime = nextExecution;
                    
                    // Reschedule
                    var delay = nextExecution.Value - DateTime.UtcNow;
                    if (delay > TimeSpan.Zero)
                    {
                        var timer = new Timer(async _ =>
                        {
                            await ExecuteScheduleAsync(schedule);
                        }, null, delay, Timeout.InfiniteTimeSpan);
                        
                        _scheduleTimers[schedule.ScheduleId] = timer;
                    }
                }
            }
            else
            {
                // One-time schedule - remove timer
                if (_scheduleTimers.TryGetValue(schedule.ScheduleId, out var timer))
                {
                    timer.Dispose();
                    _scheduleTimers.Remove(schedule.ScheduleId);
                }
            }
            
            // Notify completion (with null result for now - actual execution would provide this)
            ScheduleCompleted?.Invoke(this, (schedule, null));
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error executing schedule {ScheduleName}", schedule.ScheduleName);
            ScheduleError?.Invoke(this, (schedule, ex));
        }
        finally
        {
            _scheduleCancellationTokens.Remove(schedule.ScheduleId);
        }
    }
    
    public void Dispose()
    {
        if (_disposed)
            return;
        
        StopAll();
        _disposed = true;
    }
}

