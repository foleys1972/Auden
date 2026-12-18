# Private Wire Test Walkthrough

## Overview
Private Wire testing allows you to test direct SIP private wire lines with different protocols: ARD (Answer Record Disconnect), MRD (Monitor Record Disconnect), Hoot (Hoot and Holler), and Regular lines. This is used for testing dedicated point-to-point SIP connections, often used in trading floors and financial institutions.

## Configuration

### Step 1: Navigate to Private Wires Tab
1. Click on the **"Private Wires"** tab in the main window
2. You'll see the Private Wire Line Testing interface with:
   - Template download/upload buttons
   - Add Line button
   - Start All / Stop All buttons
   - List of configured lines

### Step 2: Add Private Wire Lines
You can add lines in three ways:

#### Option A: Add Individual Line
1. Click **"➕ Add Line"** button
2. A new line will be added with default settings:
   - Line Number: "Line {count}"
   - Line URI: `sip:line{count}@example.com`
   - Line Type: Regular
   - Default timing values
3. Click **"⚙️ Configure"** button for that line to open configuration dialog:
   - **Line Number**: Identifier for the line (e.g., "Line 1", "ARD-001")
   - **Line URI**: SIP URI for the line (e.g., `sip:line1@example.com`)
   - **Line Type**: Select from:
     - **Regular**: Standard line - Ring → Answer → Play Audio → Wait → Capture → End
     - **MRD** (Monitor Record Disconnect): Ring → Answer → Play Audio → Wait → Capture → End
     - **ARD** (Answer Record Disconnect): Ring → Answer → Play Audio → Wait → Capture → End
     - **Hoot** (Hoot and Holler): Open line → Wait for audio → Wait after audio → Play back → End → Re-enter call → Play → Wait for capture → End
   - **Audio File**: WAV file to play during test (optional)
   - **Play Audio Duration**: How long to play audio (default: 5 seconds)
   - **Wait After Playback**: Wait time after playing audio (default: 2 seconds)
   - **Wait For Audio Capture**: How long to capture audio from other end (default: 10 seconds)
   - **Wait After Audio Finishes**: Wait time after audio finishes (for Hoot lines, default: 2 seconds)
   - **Capture Output Path**: Directory where to save captured audio files

#### Option B: Upload CSV Template
1. Click **"📥 Template"** to download a CSV template file
2. Fill in the template with your line information:
   ```
   URI,SignallingType,LineNumber
   sip:line1@example.com,ARD,Line 1
   sip:line2@example.com,MRD,Line 2
   sip:line3@example.com,Hoot,Line 3
   sip:line4@example.com,Regular,Line 4
   ```
3. Click **"📤 Upload"** to import the lines from the CSV file

#### Option C: Import CSV File (Alternative)
1. Click **"📤 Upload"** button
2. Select your CSV file with line definitions
3. Lines will be automatically added to the list

### Step 3: Configure Test Settings (Optional)
In the **"Test Configuration"** tab, under **"Private Wire Testing"** expander:
- **Enable Private Wire Testing**: Check to enable private wire testing mode
- **Wire Type**: Select ARD, MRD, or Hoot (global default if not specified per line)
- **Wire Host**: Hostname/IP of the private wire server (SIP proxy)
- **Wire Port**: Port number (default: 5060)
- **Destination URI**: SIP URI of the destination endpoint (e.g., `sip:destination@example.com`)

**Note**: These settings in the Test Configuration tab are global defaults. Individual lines can have their own configuration when you click the Configure button.

## Testing Process

### Starting a Test

#### Start Individual Line
1. Find the line in the list
2. Click **"▶ Start"** button for that line
3. The line will begin testing according to its type

#### Start All Lines
1. Click **"▶ Start All"** button
2. All configured lines will start testing simultaneously

### Test Flow by Line Type

#### Regular/MRD/ARD Lines
1. **Idle** → Line is ready
2. **Ringing** → Initiating call to destination
3. **Answered** → Call answered
4. **PlayingAudio** → Playing configured WAV file
5. **WaitingAfterPlayback** → Waiting after audio finishes
6. **CapturingAudio** → Capturing audio from destination
7. **EndingCall** → Terminating the call
8. **CallEnded** → Test complete, returns to Idle

#### Hoot Lines (Hoot and Holler)
1. **Idle** → Line is ready
2. **Answered** → Opens line (no ringing)
3. **WaitingForAudio** → Waiting for audio to arrive from other end
4. **WaitingAfterAudio** → Waiting after audio finishes
5. **PlayingBack** → Playing audio back to sender
6. **ReEnteringCall** → Re-entering call after playback
7. **PlayingAudio** → Playing configured audio
8. **CapturingAudio** → Capturing response
9. **EndingCall** → Terminating the call
10. **CallEnded** → Test complete, returns to Idle

### Monitoring Test Progress
- **Status Column**: Shows current state with color coding
  - Gray: Idle/CallEnded
  - Orange: Ringing/Waiting
  - Blue: Answered/ReEnteringCall
  - Green: PlayingAudio/PlayingBack
  - Purple: Waiting states
  - Pink: CapturingAudio
  - Red: EndingCall/Error
- **Tests Column**: Total number of tests run
- **Success Column**: Number of successful tests (green)
- **Failed Column**: Number of failed tests (red)

### Stopping a Test

#### Stop Individual Line
1. Find the line in the list
2. Click **"⏹ Stop"** button for that line
3. The line will stop and return to Idle state

#### Stop All Lines
1. Click **"⏹ Stop All"** button
2. All running lines will stop

## Test Outcomes

### Success Criteria
- Call successfully established
- Audio played successfully
- Audio captured successfully
- Call terminated cleanly

### Failure Indicators
- **Error State**: Line enters Error state
- **Failed Tests Counter**: Increments on failure
- **Last Error**: Shows error message in line details

### Statistics
Each line tracks:
- **Total Tests**: Total number of test cycles completed
- **Successful Tests**: Number of successful test cycles
- **Failed Tests**: Number of failed test cycles
- **Last Test Time**: Timestamp of last test
- **Last Test Duration**: Duration of last test

## Configuration Summary
The bottom panel shows:
- **Default Play Duration**: Default audio playback duration
- **Default Wait After Playback**: Default wait time after playback
- **Default Capture Duration**: Default audio capture duration
- **Total Lines**: Number of configured lines

## CSV Template Format
```
URI,SignallingType,LineNumber
sip:line1@example.com,ARD,Line 1
sip:line2@example.com,MRD,Line 2
sip:line3@example.com,Hoot,Line 3
sip:line4@example.com,Regular,Line 4
```

**Fields:**
- **URI**: SIP URI for the line (required)
- **SignallingType**: ARD, MRD, Hoot, or Regular (required)
- **LineNumber**: Optional identifier for the line

## Notes
- Lines can run continuously in a loop (configurable)
- Each line can have individual timing settings
- Audio files must be in WAV format
- Captured audio is saved to the specified output path
- Multiple lines can run simultaneously for load testing
- Lines can be configured, started, stopped, and removed individually

