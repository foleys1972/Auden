using System;

namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Represents a software license for SIPUrge
/// </summary>
public class License
{
    /// <summary>
    /// Serial number of the machine this license is for
    /// </summary>
    public string SerialNumber { get; set; } = string.Empty;
    
    /// <summary>
    /// Company name the license is issued to
    /// </summary>
    public string CompanyName { get; set; } = string.Empty;
    
    /// <summary>
    /// License type (Demo, Full)
    /// </summary>
    public LicenseType Type { get; set; } = LicenseType.Demo;
    
    /// <summary>
    /// Maximum concurrent calls allowed (null = unlimited for Enterprise)
    /// </summary>
    public int? MaxConcurrentCalls { get; set; } = 10;
    
    /// <summary>
    /// License issue date
    /// </summary>
    public DateTime IssueDate { get; set; } = DateTime.UtcNow;
    
    /// <summary>
    /// License expiration date
    /// </summary>
    public DateTime ExpirationDate { get; set; }
    
    /// <summary>
    /// License key (encrypted/signed)
    /// </summary>
    public string LicenseKey { get; set; } = string.Empty;
    
    /// <summary>
    /// Check if license is currently valid
    /// </summary>
    public bool IsValid => DateTime.UtcNow <= ExpirationDate;
    
    /// <summary>
    /// Days remaining until expiration
    /// </summary>
    public int DaysRemaining => IsValid ? (ExpirationDate - DateTime.UtcNow).Days : 0;
    
    /// <summary>
    /// Check if license allows the specified number of concurrent calls
    /// </summary>
    public bool AllowsConcurrentCalls(int concurrentCalls)
    {
        if (Type == LicenseType.Enterprise)
            return true; // Enterprise has no limit
        
        return MaxConcurrentCalls.HasValue && concurrentCalls <= MaxConcurrentCalls.Value;
    }
}

/// <summary>
/// License type enumeration
/// </summary>
public enum LicenseType
{
    /// <summary>
    /// Demo license: 10 concurrent calls, 2 months duration
    /// </summary>
    Demo,
    
    /// <summary>
    /// Full license with 20 concurrent calls
    /// </summary>
    Full20,
    
    /// <summary>
    /// Full license with 50 concurrent calls
    /// </summary>
    Full50,
    
    /// <summary>
    /// Full license with 100 concurrent calls
    /// </summary>
    Full100,
    
    /// <summary>
    /// Full license with 200 concurrent calls
    /// </summary>
    Full200,
    
    /// <summary>
    /// Enterprise license: unlimited concurrent calls
    /// </summary>
    Enterprise
}



