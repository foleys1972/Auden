# Extension Configuration Process

## Overview
SIPUrge has two places where extensions are configured, each serving a different purpose:

1. **Connections Tab → Extensions Section**: Create and connect new extension pools
2. **Extensions Tab**: View and manage existing extension pools

## Process Flow

### Step 1: Create Extension Pool (Connections Tab)

1. Navigate to **Connections** tab
2. Expand the **Extensions** section
3. Fill in the configuration:
   - **Pool Name**: A unique name for this extension pool (e.g., "Pool-01")
   - **Base Extension**: Starting extension number (e.g., "1000")
   - **Extension Count**: Number of extensions (1-1000)
   - **Domain**: SIP domain (e.g., "cucm.example.com" or "192.168.1.100")
   - **Username**: Authentication username (if required)
   - **Password**: Authentication password (if required)
   - **Auto Register**: Check to automatically register all extensions
   - **Registration Interval**: How often to refresh registrations (seconds)

4. Click **"Connect Extension Pool"**
   - The pool will be created and extensions will be registered (if Auto Register is enabled)
   - Status will appear in the "Connected Extension Pools" list below
   - Status will also appear in the Dashboard

### Step 2: View/Manage Extension Pool (Extensions Tab)

1. Navigate to **Extensions** tab
2. Select a pool from the dropdown (pools created in Connections tab will appear here)
3. View the extension list:
   - See all extensions in the pool
   - View their registration status
   - Search/filter extensions
4. Actions available:
   - **Edit**: Modify pool configuration
   - **Import**: Import extensions from CSV
   - **Export**: Export extensions to CSV
   - **Register**: Manually register extensions
   - **Stop**: Stop registration

## Key Differences

| Feature | Connections Tab | Extensions Tab |
|---------|----------------|---------------|
| Purpose | Create new pools | View/manage existing pools |
| Connection | Yes - connects to SIP server | No - just displays |
| Registration | Can auto-register on connect | Manual registration only |
| Pool Creation | Yes | No (uses existing pools) |
| Extension Viewing | No | Yes - detailed list |

## Recommended Workflow

1. **First Time Setup**:
   - Go to **Connections** tab → **Extensions** section
   - Create and connect your extension pool
   - Verify connection status in Dashboard

2. **Daily Use**:
   - Go to **Extensions** tab to view/manage pools
   - Use for monitoring, editing, or importing/exporting

3. **Testing**:
   - Extension pools from Connections tab are available for all test types
   - Select the pool when configuring tests in the Testing tab

## Extension Limits

- **Minimum**: 1 extension
- **Maximum**: 1000 extensions
- **Recommended**: Start with 10-50 for testing, then scale up

## Troubleshooting

- **Extensions not appearing**: Check that the pool was created in Connections tab first
- **Registration failing**: Verify domain, username, and password are correct
- **Can't see pool in Extensions tab**: Ensure the pool was successfully connected in Connections tab

