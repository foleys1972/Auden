using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Linq;
using System.Runtime.CompilerServices;
using EnterpriseUC.LoadTest.Core.Models;

namespace EnterpriseUC.LoadTest.GUI.ViewModels;

public class TestScheduleDialogViewModel : INotifyPropertyChanged
{
    private string _scheduleName = string.Empty;
    private ScheduleType _scheduleType = ScheduleType.Recurring;
    private DateTime? _executeAtDate;
    private int _executeAtHour = 9;
    private int _executeAtMinute = 0;
    private RecurrenceType _recurrenceType = RecurrenceType.Daily;
    private int _interval = 1;
    private int _timeOfDayHour = 9;
    private int _timeOfDayMinute = 0;
    private bool _monday = true;
    private bool _tuesday = true;
    private bool _wednesday = true;
    private bool _thursday = true;
    private bool _friday = true;
    private bool _saturday = false;
    private bool _sunday = false;
    private int? _dayOfMonth = 1;
    private DateTime _startDate = DateTime.Today;
    private DateTime? _endDate;
    
    public string ScheduleName
    {
        get => _scheduleName;
        set => SetProperty(ref _scheduleName, value);
    }
    
    public ScheduleType ScheduleType
    {
        get => _scheduleType;
        set
        {
            if (SetProperty(ref _scheduleType, value))
            {
                OnPropertyChanged(nameof(IsOneTimeSchedule));
                OnPropertyChanged(nameof(IsRecurringSchedule));
            }
        }
    }
    
    public bool IsOneTimeSchedule => _scheduleType == ScheduleType.OneTime;
    public bool IsRecurringSchedule => _scheduleType == ScheduleType.Recurring;
    
    public DateTime? ExecuteAtDate
    {
        get => _executeAtDate;
        set => SetProperty(ref _executeAtDate, value);
    }
    
    public int ExecuteAtHour
    {
        get => _executeAtHour;
        set => SetProperty(ref _executeAtHour, value);
    }
    
    public int ExecuteAtMinute
    {
        get => _executeAtMinute;
        set => SetProperty(ref _executeAtMinute, value);
    }
    
    public RecurrenceType RecurrenceType
    {
        get => _recurrenceType;
        set
        {
            if (SetProperty(ref _recurrenceType, value))
            {
                OnPropertyChanged(nameof(ShowInterval));
                OnPropertyChanged(nameof(ShowTimeOfDay));
                OnPropertyChanged(nameof(ShowDaysOfWeek));
                OnPropertyChanged(nameof(ShowDayOfMonth));
            }
        }
    }
    
    public int Interval
    {
        get => _interval;
        set => SetProperty(ref _interval, value);
    }
    
    public bool ShowInterval => true;
    public bool ShowTimeOfDay => _recurrenceType == RecurrenceType.Daily || 
                                  _recurrenceType == RecurrenceType.Weekly || 
                                  _recurrenceType == RecurrenceType.Monthly;
    public bool ShowDaysOfWeek => _recurrenceType == RecurrenceType.Weekly;
    public bool ShowDayOfMonth => _recurrenceType == RecurrenceType.Monthly;
    
    public int TimeOfDayHour
    {
        get => _timeOfDayHour;
        set => SetProperty(ref _timeOfDayHour, value);
    }
    
    public int TimeOfDayMinute
    {
        get => _timeOfDayMinute;
        set => SetProperty(ref _timeOfDayMinute, value);
    }
    
    private TimeSpan TimeOfDay => TimeSpan.FromHours(_timeOfDayHour).Add(TimeSpan.FromMinutes(_timeOfDayMinute));
    
    public bool Monday { get => _monday; set => SetProperty(ref _monday, value); }
    public bool Tuesday { get => _tuesday; set => SetProperty(ref _tuesday, value); }
    public bool Wednesday { get => _wednesday; set => SetProperty(ref _wednesday, value); }
    public bool Thursday { get => _thursday; set => SetProperty(ref _thursday, value); }
    public bool Friday { get => _friday; set => SetProperty(ref _friday, value); }
    public bool Saturday { get => _saturday; set => SetProperty(ref _saturday, value); }
    public bool Sunday { get => _sunday; set => SetProperty(ref _sunday, value); }
    
    public int? DayOfMonth
    {
        get => _dayOfMonth;
        set => SetProperty(ref _dayOfMonth, value);
    }
    
    public DateTime StartDate
    {
        get => _startDate;
        set => SetProperty(ref _startDate, value);
    }
    
    public DateTime? EndDate
    {
        get => _endDate;
        set => SetProperty(ref _endDate, value);
    }
    
    public void LoadFromSchedule(TestSchedule schedule)
    {
        ScheduleName = schedule.ScheduleName;
        ScheduleType = schedule.ScheduleType;
        ExecuteAtDate = schedule.ExecuteAt?.Date;
        if (schedule.ExecuteAt.HasValue)
        {
            ExecuteAtHour = schedule.ExecuteAt.Value.Hour;
            ExecuteAtMinute = schedule.ExecuteAt.Value.Minute;
        }
        
        if (schedule.RecurrencePattern != null)
        {
            var pattern = schedule.RecurrencePattern;
            RecurrenceType = pattern.Type;
            Interval = pattern.Interval;
            TimeOfDayHour = pattern.TimeOfDay.Hours;
            TimeOfDayMinute = pattern.TimeOfDay.Minutes;
            StartDate = pattern.StartDate;
            EndDate = pattern.EndDate;
            DayOfMonth = pattern.DayOfMonth;
            
            if (pattern.DaysOfWeek != null)
            {
                Monday = pattern.DaysOfWeek.Contains(DayOfWeek.Monday);
                Tuesday = pattern.DaysOfWeek.Contains(DayOfWeek.Tuesday);
                Wednesday = pattern.DaysOfWeek.Contains(DayOfWeek.Wednesday);
                Thursday = pattern.DaysOfWeek.Contains(DayOfWeek.Thursday);
                Friday = pattern.DaysOfWeek.Contains(DayOfWeek.Friday);
                Saturday = pattern.DaysOfWeek.Contains(DayOfWeek.Saturday);
                Sunday = pattern.DaysOfWeek.Contains(DayOfWeek.Sunday);
            }
        }
    }
    
    public TestSchedule CreateSchedule()
    {
        var schedule = new TestSchedule
        {
            ScheduleName = ScheduleName,
            ScheduleType = ScheduleType,
            IsEnabled = true
        };
        
        if (ScheduleType == ScheduleType.OneTime && ExecuteAtDate.HasValue)
        {
            schedule.ExecuteAt = ExecuteAtDate.Value.Date.AddHours(ExecuteAtHour).AddMinutes(ExecuteAtMinute);
        }
        else if (ScheduleType == ScheduleType.Recurring)
        {
            var daysOfWeek = new List<DayOfWeek>();
            if (Monday) daysOfWeek.Add(DayOfWeek.Monday);
            if (Tuesday) daysOfWeek.Add(DayOfWeek.Tuesday);
            if (Wednesday) daysOfWeek.Add(DayOfWeek.Wednesday);
            if (Thursday) daysOfWeek.Add(DayOfWeek.Thursday);
            if (Friday) daysOfWeek.Add(DayOfWeek.Friday);
            if (Saturday) daysOfWeek.Add(DayOfWeek.Saturday);
            if (Sunday) daysOfWeek.Add(DayOfWeek.Sunday);
            
            schedule.RecurrencePattern = new RecurrencePattern
            {
                Type = RecurrenceType,
                Interval = Interval,
                TimeOfDay = TimeOfDay,
                DaysOfWeek = daysOfWeek,
                DayOfMonth = DayOfMonth,
                StartDate = StartDate,
                EndDate = EndDate
            };
        }
        
        return schedule;
    }
    
    public event PropertyChangedEventHandler? PropertyChanged;
    
    protected void OnPropertyChanged([CallerMemberName] string? propertyName = null)
    {
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName));
    }
    
    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
    {
        if (Equals(field, value)) return false;
        field = value;
        OnPropertyChanged(propertyName);
        return true;
    }
}

