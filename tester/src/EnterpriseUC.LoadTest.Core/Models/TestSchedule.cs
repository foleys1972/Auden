using System;

namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a scheduled test execution
/// </summary>
public class TestSchedule
{
    /// <summary>
    /// Unique identifier for this schedule
    /// </summary>
    public string ScheduleId { get; set; } = Guid.NewGuid().ToString();
    
    /// <summary>
    /// Name of the schedule
    /// </summary>
    public string ScheduleName { get; set; } = string.Empty;
    
    /// <summary>
    /// Test configuration to run
    /// </summary>
    public LoadTestConfiguration TestConfiguration { get; set; } = new();
    
    /// <summary>
    /// Schedule type
    /// </summary>
    public ScheduleType ScheduleType { get; set; } = ScheduleType.OneTime;
    
    /// <summary>
    /// One-time execution time (for OneTime schedule)
    /// </summary>
    public DateTime? ExecuteAt { get; set; }
    
    /// <summary>
    /// Cron expression (for Recurring schedule)
    /// </summary>
    public string? CronExpression { get; set; }
    
    /// <summary>
    /// Recurrence pattern (for Recurring schedule)
    /// </summary>
    public RecurrencePattern? RecurrencePattern { get; set; }
    
    /// <summary>
    /// Whether the schedule is enabled
    /// </summary>
    public bool IsEnabled { get; set; } = true;
    
    /// <summary>
    /// Last execution time
    /// </summary>
    public DateTime? LastExecutionTime { get; set; }
    
    /// <summary>
    /// Next execution time
    /// </summary>
    public DateTime? NextExecutionTime { get; set; }
    
    /// <summary>
    /// Number of times executed
    /// </summary>
    public int ExecutionCount { get; set; } = 0;
    
    /// <summary>
    /// Created date
    /// </summary>
    public DateTime CreatedDate { get; set; } = DateTime.UtcNow;
    
    /// <summary>
    /// Modified date
    /// </summary>
    public DateTime ModifiedDate { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// Type of schedule
/// </summary>
public enum ScheduleType
{
    /// <summary>
    /// Run once at a specific time
    /// </summary>
    OneTime,
    
    /// <summary>
    /// Run on a recurring schedule
    /// </summary>
    Recurring,
    
    /// <summary>
    /// Run immediately (manual trigger)
    /// </summary>
    Immediate
}

/// <summary>
/// Recurrence pattern for scheduled tests
/// </summary>
public class RecurrencePattern
{
    /// <summary>
    /// Recurrence type
    /// </summary>
    public RecurrenceType Type { get; set; } = RecurrenceType.Daily;
    
    /// <summary>
    /// Interval (e.g., every 2 days, every 3 hours)
    /// </summary>
    public int Interval { get; set; } = 1;
    
    /// <summary>
    /// Days of week (for Weekly recurrence)
    /// </summary>
    public List<DayOfWeek> DaysOfWeek { get; set; } = new();
    
    /// <summary>
    /// Day of month (for Monthly recurrence)
    /// </summary>
    public int? DayOfMonth { get; set; }
    
    /// <summary>
    /// Time of day to execute
    /// </summary>
    public TimeSpan TimeOfDay { get; set; } = TimeSpan.FromHours(9); // 9:00 AM
    
    /// <summary>
    /// Start date for recurrence
    /// </summary>
    public DateTime StartDate { get; set; } = DateTime.Today;
    
    /// <summary>
    /// End date for recurrence (null = no end)
    /// </summary>
    public DateTime? EndDate { get; set; }
}

/// <summary>
/// Type of recurrence
/// </summary>
public enum RecurrenceType
{
    /// <summary>
    /// Every X minutes
    /// </summary>
    Minutes,
    
    /// <summary>
    /// Every X hours
    /// </summary>
    Hours,
    
    /// <summary>
    /// Every X days
    /// </summary>
    Daily,
    
    /// <summary>
    /// Weekly on specific days
    /// </summary>
    Weekly,
    
    /// <summary>
    /// Monthly on specific day
    /// </summary>
    Monthly
}

