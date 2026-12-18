# Environment Setup Instructions

## Create .env File

Since `.env` files are protected, please create it manually:

1. **Create a file named `.env` in the project root** (`C:\Projects\Voice Deck Oversight\.env`)

2. **Copy and paste this content**, then update with your actual database credentials:

```env
# Database Configuration - PostgreSQL
# ⚠️ UPDATE THESE WITH YOUR ACTUAL CREDENTIALS
DATABASE_HOST=localhost
DATABASE_PORT=5432
DATABASE_NAME=voice_compliance
DATABASE_USER=your_username_here
DATABASE_PASSWORD=your_password_here

# Alternative: Use full connection string instead
# DATABASE_URL=postgresql://your_username:your_password@localhost:5432/voice_compliance

# Voice Recording Storage Path
VR_STORAGE_PATH=E:\VR_Storage

# WhisperX Configuration
WHISPER_MODEL=large-v3
WHISPER_DEVICE=cuda
WHISPER_BATCH_SIZE=16

# Pyannote.audio (Speaker Diarization) - Optional
# Get token from: https://huggingface.co/settings/tokens
PYANNOTE_AUTH_TOKEN=

# Processing Limits
MAX_AUDIO_DURATION=3600
SUPPORTED_AUDIO_FORMATS=.wav,.mp3,.flac,.m4a

# Analysis Thresholds
ANGER_THRESHOLD=0.7
STRESS_THRESHOLD=0.6
DOMINANCE_OVERLAP_THRESHOLD=0.3
SCRIPTED_SPEECH_THRESHOLD=0.85
DEEPFAKE_THRESHOLD=0.5

# File Cleanup
CLEANUP_SOURCE_FILES=true
CLEANUP_WAV_FILES=false
UPLOAD_RETENTION_HOURS=0

# Logging
LOG_LEVEL=INFO

# Application
DEBUG=false
```

3. **Replace these values**:
   - `your_username_here` → Your PostgreSQL username
   - `your_password_here` → Your PostgreSQL password
   - Update `DATABASE_NAME` if you used a different name
   - Update `DATABASE_HOST` and `DATABASE_PORT` if different

4. **Save the file**

## Test Database Connection

After creating the `.env` file, run:

```powershell
python scripts/test_db_connection.py
```

This will verify:
- ✅ Database connection works
- ✅ Credentials are correct
- ✅ Tables are ready to be created

## Next Steps

Once the connection test passes:

1. **Start the FastAPI server**:
   ```powershell
   uvicorn backend.main:app --reload
   ```

2. **Tables will be created automatically** on first startup

3. **Test the API**:
   - Health check: http://localhost:8000/health
   - API docs: http://localhost:8000/docs

