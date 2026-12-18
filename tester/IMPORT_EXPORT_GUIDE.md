# Import/Export & Template Guide

## Overview

The EnterpriseUC Load Test Platform now supports comprehensive import/export functionality for configurations and extensions, making it easy to:
- Share test configurations across teams
- Bulk import/export extensions with credentials
- Use templates for quick setup
- Backup and restore configurations

---

## Template Management

### Download Template

1. Click **📥 Download Template** in the header
2. Choose a location to save the template file
3. The template contains a default configuration with all fields pre-filled
4. File format: `loadtest-template.json`

**Use Case**: Create a starting point for new test configurations

### Upload Template

1. Click **📤 Upload Template** in the header
2. Select a JSON template file
3. The configuration will be loaded into the form
4. Modify as needed and save

**Use Case**: Load a pre-configured template and customize it

---

## Configuration Import/Export

### Export Configuration

1. Configure your test settings in the **Test Configuration** tab
2. Click **📥 Export Config** at the bottom
3. Choose a location and filename
4. File format: `{TestName}-config.json`

**Exports**:
- Test name and description
- SIP configuration (host, port, transport, SRTP)
- Load parameters (concurrent calls, calls per second, durations)
- Platform selection
- All test settings

### Import Configuration

1. Click **📤 Import Config** in the Test Configuration tab
2. Select a JSON configuration file
3. All fields will be populated from the imported file
4. Review and adjust as needed

**Use Case**: 
- Restore previous configurations
- Share configurations with team members
- Clone and modify existing tests

---

## Extension CSV Import/Export

### Export Extensions to CSV

1. Navigate to the **Extensions** tab
2. Select an Extension Pool
3. Click **📤 Export CSV**
4. Choose a location and filename
5. File format: `extensions-{PoolName}.csv`

**CSV Format**:
```csv
ExtensionNumber,SIPURI,Domain,Username,Password,Status,Index
1000,sip:1000@cucm.example.com,cucm.example.com,user1,pass1,Not Registered,0
1001,sip:1001@cucm.example.com,cucm.example.com,user1,pass1,Not Registered,1
...
```

**Columns**:
- `ExtensionNumber`: The extension number (e.g., "1000")
- `SIPURI`: Full SIP URI (e.g., "sip:1000@domain.com")
- `Domain`: SIP domain
- `Username`: Authentication username
- `Password`: Authentication password
- `Status`: Registration status
- `Index`: Extension index in pool

### Import Extensions from CSV

1. Click **📥 Import CSV** in the Extensions tab
2. Select a CSV file
3. Extensions will be imported and grouped by domain into pools
4. New pools will be created automatically

**Required Columns**:
- `ExtensionNumber` (required)
- `SIPURI` (required)
- `Domain` (required)
- `Username` (optional)
- `Password` (optional)
- `Status` (optional)

**Import Behavior**:
- Extensions are grouped by domain
- Each domain becomes a separate Extension Pool
- Pools are automatically named: "Imported Pool - {domain}"
- Credentials are applied to all extensions in the pool

**Use Case**:
- Bulk import extensions from external systems
- Migrate extensions between environments
- Import extensions with different credentials per domain

---

## File Formats

### JSON Configuration Format

```json
{
  "testName": "My Load Test",
  "description": "Test description",
  "sipProxyHost": "cucm.example.com",
  "sipProxyPort": 5060,
  "sipTransport": "UDP",
  "useSrtp": true,
  "concurrentCalls": 100,
  "callsPerSecond": 10,
  "testDuration": "00:05:00",
  "callDuration": "00:02:00",
  "platform": "CiscoCUCM"
}
```

### CSV Extension Format

```csv
ExtensionNumber,SIPURI,Domain,Username,Password,Status,Index
1000,sip:1000@cucm.example.com,cucm.example.com,testuser,testpass,Not Registered,0
1001,sip:1001@cucm.example.com,cucm.example.com,testuser,testpass,Not Registered,1
```

---

## Best Practices

### Templates
- Create templates for common test scenarios
- Use descriptive names for template files
- Version control your templates
- Document template purpose in the description field

### Configurations
- Export before making major changes
- Use descriptive filenames with dates
- Keep backups of working configurations
- Share configurations via version control

### Extensions
- Export before bulk modifications
- Use consistent CSV format across imports
- Validate CSV format before importing
- Keep credentials secure (don't commit to version control)

---

## Error Handling

### Import Errors
- **Invalid JSON**: Check file format and syntax
- **Missing Fields**: Use template to see required fields
- **CSV Parse Errors**: Verify column headers match expected format
- **Extension Errors**: Check that required columns are present

### Common Issues
1. **File not found**: Ensure file path is accessible
2. **Permission denied**: Check file/folder permissions
3. **Invalid format**: Verify file extension and content
4. **Import fails**: Check error message for specific issue

---

## Security Notes

⚠️ **Important**: 
- Configuration files may contain sensitive information
- Extension CSV files contain credentials
- Store files securely
- Don't commit credentials to version control
- Use secure file sharing methods for sensitive data

---

## Examples

### Example 1: Creating a Template
1. Configure a test with your standard settings
2. Export as template
3. Share with team members
4. They can upload and customize

### Example 2: Bulk Extension Import
1. Export current extensions to CSV
2. Edit in Excel/Google Sheets
3. Add new extensions with credentials
4. Import updated CSV
5. New extensions are automatically added

### Example 3: Configuration Backup
1. Before major changes, export configuration
2. Make changes
3. If issues occur, import backup
4. Restore previous working state

---

## Troubleshooting

**Q: Template won't load**
- Check JSON syntax is valid
- Ensure all required fields are present
- Try downloading a fresh template and comparing

**Q: CSV import fails**
- Verify column headers match exactly
- Check for special characters in data
- Ensure required columns are present
- Check file encoding (should be UTF-8)

**Q: Extensions not showing after import**
- Verify import was successful (check message)
- Select the imported pool from dropdown
- Check that extensions were grouped correctly

---

## Summary

✅ **Templates**: Quick setup with default configurations  
✅ **Import/Export Config**: Share and backup test configurations  
✅ **CSV Extensions**: Bulk manage extensions with credentials  
✅ **Professional UI**: Enhanced styling and user experience  

All import/export operations use standard file dialogs and provide clear success/error messages.

