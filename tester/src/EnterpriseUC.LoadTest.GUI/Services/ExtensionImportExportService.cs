using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using EnterpriseUC.LoadTest.Core.Models;
using EnterpriseUC.LoadTest.GUI.ViewModels;

namespace EnterpriseUC.LoadTest.GUI.Services;

public class ExtensionImportExportService
{
    /// <summary>
    /// Export extensions to CSV format with credentials
    /// </summary>
    public string ExportExtensionsToCsv(SIPExtensionPool pool, List<ExtensionViewModel> extensions)
    {
        var csv = new StringBuilder();
        
        // Header
        csv.AppendLine("ExtensionNumber,SIPURI,Domain,Username,Password,Status,Index");
        
        // Data rows
        foreach (var ext in extensions)
        {
            csv.AppendLine($"{ext.ExtensionNumber},{ext.Uri},{pool.Domain},{pool.AuthUsername},{pool.AuthPassword},{ext.Status},{ext.Index}");
        }
        
        return csv.ToString();
    }

    /// <summary>
    /// Import extensions from CSV format
    /// </summary>
    public ImportResult ImportExtensionsFromCsv(string csvContent)
    {
        var result = new ImportResult();
        var lines = csvContent.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        
        if (lines.Length < 2)
        {
            result.ErrorMessage = "CSV file must contain at least a header and one data row";
            return result;
        }

        // Parse header
        var header = lines[0].Split(',');
        var headerMap = new Dictionary<string, int>();
        for (int i = 0; i < header.Length; i++)
        {
            headerMap[header[i].Trim().ToLowerInvariant()] = i;
        }

        // Required columns
        var requiredColumns = new[] { "extensionnumber", "sipuri", "domain" };
        foreach (var col in requiredColumns)
        {
            if (!headerMap.ContainsKey(col))
            {
                result.ErrorMessage = $"Missing required column: {col}";
                return result;
            }
        }

        // Parse data rows
        var pools = new Dictionary<string, SIPExtensionPool>();
        var extensions = new List<ExtensionViewModel>();

        for (int i = 1; i < lines.Length; i++)
        {
            var values = ParseCsvLine(lines[i]);
            
            if (values.Count < 3) continue;

            try
            {
                var extNumber = values[headerMap["extensionnumber"]].Trim();
                var uri = values[headerMap["sipuri"]].Trim();
                var domain = values[headerMap["domain"]].Trim();
                
                var username = headerMap.ContainsKey("username") 
                    ? values[headerMap["username"]].Trim() 
                    : string.Empty;
                var password = headerMap.ContainsKey("password") 
                    ? values[headerMap["password"]].Trim() 
                    : string.Empty;
                var status = headerMap.ContainsKey("status") 
                    ? values[headerMap["status"]].Trim() 
                    : "Not Registered";

                // Create or get pool for this domain
                if (!pools.ContainsKey(domain))
                {
                    pools[domain] = new SIPExtensionPool
                    {
                        PoolName = $"Imported Pool - {domain}",
                        Domain = domain,
                        AuthUsername = username,
                        AuthPassword = password,
                        BaseExtension = extNumber,
                        ExtensionCount = 0,
                        AutoRegister = true
                    };
                }

                var pool = pools[domain];
                pool.ExtensionCount++;

                // Create extension view model
                var extension = new ExtensionViewModel
                {
                    ExtensionNumber = extNumber,
                    Uri = uri,
                    Status = status,
                    Index = extensions.Count
                };

                extensions.Add(extension);
                result.ImportedCount++;
            }
            catch (Exception ex)
            {
                result.Errors.Add($"Row {i + 1}: {ex.Message}");
            }
        }

        result.Pools = pools.Values.ToList();
        result.Extensions = extensions;
        result.Success = result.ImportedCount > 0;

        return result;
    }

    private List<string> ParseCsvLine(string line)
    {
        var result = new List<string>();
        var current = new StringBuilder();
        bool inQuotes = false;

        foreach (char c in line)
        {
            if (c == '"')
            {
                inQuotes = !inQuotes;
            }
            else if (c == ',' && !inQuotes)
            {
                result.Add(current.ToString());
                current.Clear();
            }
            else
            {
                current.Append(c);
            }
        }
        result.Add(current.ToString());

        return result;
    }
}

public class ImportResult
{
    public bool Success { get; set; }
    public int ImportedCount { get; set; }
    public string? ErrorMessage { get; set; }
    public List<string> Errors { get; set; } = new();
    public List<SIPExtensionPool> Pools { get; set; } = new();
    public List<ExtensionViewModel> Extensions { get; set; } = new();
}

