using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using EnterpriseUC.LoadTest.Core.Models;
using Microsoft.Extensions.Logging;

namespace EnterpriseUC.LoadTest.Licensing;

/// <summary>
/// Manages license generation, validation, and storage
/// </summary>
public class LicenseManager
{
    private readonly ILogger<LicenseManager>? _logger;
    private readonly string _licenseFilePath;
    private readonly string _serialNumberFilePath;
    // The signing secret is never stored in source. Set SIPURGE_LICENSE_SECRET to validate licence keys;
    // without it every key is rejected and the app runs on the built-in demo licence.
    private readonly string _secretKey = Environment.GetEnvironmentVariable("SIPURGE_LICENSE_SECRET")
        ?? Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
    
    public LicenseManager(ILogger<LicenseManager>? logger = null)
    {
        _logger = logger;
        
        var appDataPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "SIPUrge");
        
        if (!Directory.Exists(appDataPath))
        {
            Directory.CreateDirectory(appDataPath);
        }
        
        _licenseFilePath = Path.Combine(appDataPath, "license.json");
        _serialNumberFilePath = Path.Combine(appDataPath, "serial.txt");
    }
    
    /// <summary>
    /// Gets or generates a unique serial number for this machine
    /// </summary>
    public string GetOrCreateSerialNumber()
    {
        try
        {
            // Try to read existing serial number
            if (File.Exists(_serialNumberFilePath))
            {
                var existingSerial = File.ReadAllText(_serialNumberFilePath).Trim();
                if (!string.IsNullOrEmpty(existingSerial))
                {
                    _logger?.LogInformation("Using existing serial number: {SerialNumber}", existingSerial);
                    return existingSerial;
                }
            }
            
            // Generate new serial number
            var serialNumber = GenerateSerialNumber();
            
            // Save serial number
            File.WriteAllText(_serialNumberFilePath, serialNumber);
            _logger?.LogInformation("Generated new serial number: {SerialNumber}", serialNumber);
            
            return serialNumber;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error getting/creating serial number");
            // Fallback to a generated serial
            return GenerateSerialNumber();
        }
    }
    
    /// <summary>
    /// Generates a unique serial number based on machine characteristics
    /// </summary>
    private string GenerateSerialNumber()
    {
        try
        {
            // Use machine name, user name, and timestamp to create a unique ID
            var machineName = Environment.MachineName;
            var userName = Environment.UserName;
            var osVersion = Environment.OSVersion.ToString();
            var processorCount = Environment.ProcessorCount;
            
            // Create a hash-based serial number
            var input = $"{machineName}-{userName}-{osVersion}-{processorCount}";
            using var sha256 = SHA256.Create();
            var hash = sha256.ComputeHash(Encoding.UTF8.GetBytes(input));
            
            // Convert to hex string and take first 16 characters, format as XXXX-XXXX-XXXX-XXXX
            var hex = BitConverter.ToString(hash).Replace("-", "");
            var serial = $"{hex.Substring(0, 4)}-{hex.Substring(4, 4)}-{hex.Substring(8, 4)}-{hex.Substring(12, 4)}";
            
            return serial.ToUpper();
        }
        catch
        {
            // Fallback: use GUID-based serial
            return Guid.NewGuid().ToString("N").Substring(0, 16).ToUpper();
        }
    }
    
    /// <summary>
    /// Loads the current license from disk
    /// </summary>
    public License? LoadLicense()
    {
        try
        {
            if (!File.Exists(_licenseFilePath))
            {
                _logger?.LogInformation("No license file found");
                return null;
            }
            
            var json = File.ReadAllText(_licenseFilePath);
            var license = JsonSerializer.Deserialize<License>(json);
            
            if (license != null)
            {
                _logger?.LogInformation("License loaded: Type={Type}, Expires={ExpirationDate}, MaxCalls={MaxCalls}",
                    license.Type, license.ExpirationDate, license.MaxConcurrentCalls);
            }
            
            return license;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error loading license");
            return null;
        }
    }
    
    /// <summary>
    /// Saves a license to disk
    /// </summary>
    public bool SaveLicense(License license)
    {
        try
        {
            var json = JsonSerializer.Serialize(license, new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(_licenseFilePath, json);
            
            _logger?.LogInformation("License saved successfully");
            return true;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error saving license");
            return false;
        }
    }
    
    /// <summary>
    /// Validates a license key and returns the license if valid
    /// </summary>
    public License? ValidateLicenseKey(string licenseKey, string serialNumber)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(licenseKey))
            {
                _logger?.LogWarning("License key is empty");
                return null;
            }
            
            // Decode and verify license key
            var license = DecodeLicenseKey(licenseKey);
            
            if (license == null)
            {
                _logger?.LogWarning("Invalid license key format - failed to decode");
                return null;
            }
            
            // Normalize and verify serial number matches
            var normalizedExpected = NormalizeSerialNumber(serialNumber);
            var normalizedLicense = NormalizeSerialNumber(license.SerialNumber);
            
            if (normalizedLicense != normalizedExpected)
            {
                _logger?.LogWarning("License serial number mismatch. Expected: {Expected}, Got: {Got}",
                    serialNumber, license.SerialNumber);
                return null;
            }
            
            // Verify license is not expired
            if (!license.IsValid)
            {
                _logger?.LogWarning("License expired on {ExpirationDate}", license.ExpirationDate);
                return null;
            }
            
            _logger?.LogInformation("License validated successfully");
            return license;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error validating license key: {Message}", ex.Message);
            return null;
        }
    }
    
    /// <summary>
    /// Validates a license key and returns detailed error information
    /// </summary>
    public (bool IsValid, License? License, string? ErrorMessage) ValidateLicenseKeyWithDetails(string licenseKey, string serialNumber)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(licenseKey))
            {
                return (false, null, "License key is empty");
            }
            
            // Try to decode
            License? license;
            try
            {
                license = DecodeLicenseKey(licenseKey);
            }
            catch (Exception ex)
            {
                return (false, null, $"Failed to decode license key: {ex.Message}");
            }
            
            if (license == null)
            {
                return (false, null, "Invalid license key format - failed to decode");
            }
            
            // Normalize and verify serial number matches
            var normalizedExpected = NormalizeSerialNumber(serialNumber);
            var normalizedLicense = NormalizeSerialNumber(license.SerialNumber);
            
            if (normalizedLicense != normalizedExpected)
            {
                return (false, null, $"Serial number mismatch. Expected: {serialNumber}, Got: {license.SerialNumber}");
            }
            
            // Verify license is not expired
            if (!license.IsValid)
            {
                return (false, null, $"License expired on {license.ExpirationDate:yyyy-MM-dd}");
            }
            
            return (true, license, null);
        }
        catch (Exception ex)
        {
            return (false, null, $"Error validating license key: {ex.Message}");
        }
    }
    
    /// <summary>
    /// Normalizes a serial number by removing dashes and converting to uppercase
    /// </summary>
    private string NormalizeSerialNumber(string serialNumber)
    {
        if (string.IsNullOrEmpty(serialNumber))
            return string.Empty;
        
        // Remove dashes and spaces, convert to uppercase
        return serialNumber.Replace("-", "").Replace(" ", "").ToUpper();
    }
    
    /// <summary>
    /// Generates a license key for the given license information
    /// </summary>
    public string GenerateLicenseKey(License license)
    {
        try
        {
            // Normalize serial number (remove dashes for consistency)
            var normalizedSerial = NormalizeSerialNumber(license.SerialNumber);
            
            // Create a JSON representation of the license (without the key itself)
            var licenseData = new
            {
                SerialNumber = normalizedSerial, // Use normalized serial number
                license.CompanyName,
                license.Type,
                license.MaxConcurrentCalls,
                license.IssueDate,
                license.ExpirationDate
            };
            
            var json = JsonSerializer.Serialize(licenseData);
            
            // Encrypt and encode the license data
            var encrypted = Encrypt(json, _secretKey);
            var encoded = Convert.ToBase64String(encrypted);
            
            // Format as XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX
            var formatted = FormatLicenseKey(encoded);
            
            return formatted;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error generating license key");
            throw;
        }
    }
    
    /// <summary>
    /// Decodes a license key back to a License object
    /// </summary>
    private License? DecodeLicenseKey(string licenseKey)
    {
        try
        {
            // Remove formatting (dashes and spaces)
            var cleaned = licenseKey.Replace("-", "").Replace(" ", "");
            
            if (string.IsNullOrEmpty(cleaned))
            {
                throw new ArgumentException("License key is empty after cleaning");
            }
            
            // Validate base64 characters (base64 can contain A-Z, a-z, 0-9, +, /, and = for padding)
            var invalidChars = cleaned.Where(c => !char.IsLetterOrDigit(c) && c != '+' && c != '/' && c != '=').ToList();
            if (invalidChars.Any())
            {
                throw new FormatException($"License key contains invalid characters: {string.Join(", ", invalidChars.Distinct())}");
            }
            
            // Base64 strings may need padding
            var remainder = cleaned.Length % 4;
            if (remainder > 0)
            {
                cleaned += new string('=', 4 - remainder);
            }
            
            // Decode from base64
            byte[] encrypted;
            try
            {
                encrypted = Convert.FromBase64String(cleaned);
                if (encrypted == null || encrypted.Length == 0)
                {
                    throw new FormatException("Base64 decode resulted in empty data");
                }
            }
            catch (FormatException ex)
            {
                throw new FormatException($"Invalid base64 format: {ex.Message}. The license key may be corrupted or truncated.", ex);
            }
            
            // Decrypt
            string json;
            try
            {
                json = Decrypt(encrypted, _secretKey);
            }
            catch (Exception ex)
            {
                throw new CryptographicException($"Decryption failed: {ex.Message}. This may indicate the license key was generated with a different secret key.", ex);
            }
            
            if (string.IsNullOrEmpty(json))
            {
                throw new InvalidOperationException("Decryption returned empty result");
            }
            
            // Deserialize
            JsonElement licenseData;
            try
            {
                licenseData = JsonSerializer.Deserialize<JsonElement>(json);
            }
            catch (JsonException ex)
            {
                throw new JsonException($"Failed to parse license data: {ex.Message}", ex);
            }
            
            // Parse Type - handle both string and number (enum) formats
            LicenseType licenseType;
            var typeProperty = licenseData.GetProperty("Type");
            if (typeProperty.ValueKind == JsonValueKind.String)
            {
                var typeString = typeProperty.GetString() ?? "Demo";
                licenseType = Enum.Parse<LicenseType>(typeString);
            }
            else if (typeProperty.ValueKind == JsonValueKind.Number)
            {
                var typeNumber = typeProperty.GetInt32();
                licenseType = (LicenseType)typeNumber;
            }
            else
            {
                licenseType = LicenseType.Demo; // Default fallback
            }
            
            // Parse MaxConcurrentCalls - handle null for Enterprise
            int? maxConcurrentCalls = null;
            if (licenseData.TryGetProperty("MaxConcurrentCalls", out var maxCallsProperty))
            {
                if (maxCallsProperty.ValueKind == JsonValueKind.Number)
                {
                    maxConcurrentCalls = maxCallsProperty.GetInt32();
                }
                else if (maxCallsProperty.ValueKind == JsonValueKind.Null)
                {
                    maxConcurrentCalls = null; // Enterprise license
                }
            }
            
            var license = new License
            {
                SerialNumber = licenseData.GetProperty("SerialNumber").GetString() ?? "",
                CompanyName = licenseData.GetProperty("CompanyName").GetString() ?? "",
                Type = licenseType,
                MaxConcurrentCalls = maxConcurrentCalls,
                IssueDate = licenseData.GetProperty("IssueDate").GetDateTime(),
                ExpirationDate = licenseData.GetProperty("ExpirationDate").GetDateTime(),
                LicenseKey = licenseKey
            };
            
            return license;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "Error decoding license key: {Message}", ex.Message);
            throw; // Re-throw to get detailed error in ValidateLicenseKeyWithDetails
        }
    }
    
    /// <summary>
    /// Formats a license key string with dashes
    /// NOTE: Base64 is case-sensitive, so we must NOT convert to uppercase!
    /// </summary>
    private string FormatLicenseKey(string key)
    {
        // Format as XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX
        // IMPORTANT: Base64 uses both uppercase and lowercase letters, so we preserve case
        var cleaned = key.Replace("-", "").Replace(" ", "");
        var formatted = new StringBuilder();
        
        for (int i = 0; i < cleaned.Length; i += 4)
        {
            if (i > 0) formatted.Append("-");
            var length = Math.Min(4, cleaned.Length - i);
            formatted.Append(cleaned.Substring(i, length));
        }
        
        // DO NOT convert to uppercase - base64 is case-sensitive!
        return formatted.ToString();
    }
    
    /// <summary>
    /// Simple encryption using AES (for demo purposes - use proper key management in production)
    /// </summary>
    private byte[] Encrypt(string plainText, string key)
    {
        using var aes = Aes.Create();
        aes.Mode = CipherMode.CBC;
        aes.Padding = PaddingMode.PKCS7;
        aes.Key = SHA256.HashData(Encoding.UTF8.GetBytes(key));
        aes.IV = new byte[16]; // Simple IV - in production use proper IV
        
        using var encryptor = aes.CreateEncryptor();
        using var ms = new MemoryStream();
        using (var cs = new CryptoStream(ms, encryptor, CryptoStreamMode.Write))
        {
            var bytes = Encoding.UTF8.GetBytes(plainText);
            cs.Write(bytes, 0, bytes.Length);
            cs.FlushFinalBlock(); // Ensure padding is written
        }
        
        return ms.ToArray();
    }
    
    /// <summary>
    /// Simple decryption using AES
    /// </summary>
    private string Decrypt(byte[] cipherText, string key)
    {
        if (cipherText == null || cipherText.Length == 0)
        {
            throw new ArgumentException("Cipher text is empty or null");
        }
        
        using var aes = Aes.Create();
        aes.Mode = CipherMode.CBC;
        aes.Padding = PaddingMode.PKCS7;
        aes.Key = SHA256.HashData(Encoding.UTF8.GetBytes(key));
        aes.IV = new byte[16]; // Simple IV - in production use proper IV
        
        using var decryptor = aes.CreateDecryptor();
        using var ms = new MemoryStream(cipherText);
        using var cs = new CryptoStream(ms, decryptor, CryptoStreamMode.Read);
        using var reader = new StreamReader(cs);
        
        var result = reader.ReadToEnd();
        
        if (string.IsNullOrEmpty(result))
        {
            throw new CryptographicException("Decryption resulted in empty string");
        }
        
        return result;
    }
    
    /// <summary>
    /// Gets the current license or creates a demo license
    /// </summary>
    public License GetCurrentLicense()
    {
        var license = LoadLicense();
        
        if (license != null && license.IsValid)
        {
            return license;
        }
        
        // Return demo license
        var serialNumber = GetOrCreateSerialNumber();
        return new License
        {
            SerialNumber = serialNumber,
            CompanyName = "Demo",
            Type = LicenseType.Demo,
            MaxConcurrentCalls = 10,
            IssueDate = DateTime.UtcNow,
            ExpirationDate = DateTime.UtcNow.AddMonths(2),
            LicenseKey = "DEMO"
        };
    }
    
    /// <summary>
    /// Checks if the license allows the specified number of concurrent calls
    /// </summary>
    public bool CheckConcurrentCallLimit(int concurrentCalls)
    {
        var license = GetCurrentLicense();
        return license.AllowsConcurrentCalls(concurrentCalls);
    }
}
