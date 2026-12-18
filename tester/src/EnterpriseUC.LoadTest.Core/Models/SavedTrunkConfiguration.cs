namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Saved trunk configuration with a name for easy retrieval
/// </summary>
public class SavedTrunkConfiguration
{
    public string SaveName { get; set; } = string.Empty;
    public DateTime SavedAt { get; set; } = DateTime.Now;
    public SIPTrunkConfiguration Configuration { get; set; } = new();
}

