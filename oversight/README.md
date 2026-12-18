# Auden Oversight

Auden Oversight is the place a customer reviews voice and text. When they also have Auden Capture, Oversight joins that console with one approval and does two jobs there:

- **Transcription.** It takes each call's sides from Capture after the speech check, transcribes them with the selected provider (WhisperX by default) and posts the lines back, so Capture's archive, search and exports carry the transcript. In Capture, set Settings → Archiving & speech → Transcription to Auden Oversight.
- **Review.** It reads the calls and chats from Capture (the metadata, the transcript, and the audio in the archive, which stays there), reviews them and raises alerts.

Oversight can also take calls from an upload or a watched folder when Capture is not part of the estate.

## Core Features

- **Speaker Diarization**: Identifies who spoke when (broker vs. client)
- **Near-verbatim Transcription**: Word-level timestamps using WhisperX
- **Real-time/Batch Prosody & Emotion Analysis**: Detects raised voice, anger, stress
- **Compliance Risk Detection**:
  - Raised voice / anger / stress
  - Talking over client / excessive dominance
  - Scripted / robotic delivery
  - Sudden speech rate changes
  - Possible deepfake or voice spoofing
  - Unusual accent or pronunciation patterns
  - Compliance keyword + sentiment spotting
- **Web Dashboard**: Call search, flags, timelines, and export

## Tech Stack

- **Diarization**: pyannote.audio 3.x or NVIDIA NeMo MSTurnTaking
- **Transcription**: OpenAI Whisper large-v3-turbo via WhisperX
- **Prosody & Voice Quality**: openSMILE + Praat/parselmouth or COVAREP
- **Emotion/Arousal**: wav2vec 2.0 or HuBERT + lightweight classifier
- **Deepfake Detection**: ASVspoof 2021 baseline or RawNet3/AAC-based models
- **Backend**: Python FastAPI + PostgreSQL + MinIO/S3
- **Frontend**: React + Tailwind or Next.js

## Project Structure

```
.
├── backend/              # FastAPI backend
│   ├── api/             # API endpoints
│   ├── models/          # Database models
│   ├── services/        # Core analysis services
│   │   ├── diarization/
│   │   ├── transcription/
│   │   ├── prosody/
│   │   ├── emotion/
│   │   ├── deepfake/
│   │   └── compliance/
│   └── utils/
├── frontend/            # React/Next.js dashboard
├── s2t/                 # Copied from s2t workspace (source code)
├── tests/               # Test suite
├── docker/              # Docker configurations
└── requirements.txt     # Python dependencies
```

## Development Timeline

- **Weeks 1-2**: WhisperX + pyannote diarization pipeline
- **Weeks 3-4**: openSMILE prosody + basic emotion rules + overlap detection
- **Weeks 5-6**: Deepfake detector integration + keyword spotting
- **Weeks 7-10**: Dashboard, alerts, user roles, call upload/search
- **Weeks 11-12**: Testing on real trade-call datasets, tuning thresholds

## Setup

### Prerequisites

- Python 3.10+
- PostgreSQL 14+
- FFmpeg (for audio processing)
- CUDA-capable GPU (recommended for faster processing)

### Database Setup

1. **Install PostgreSQL** and create a database:
   ```bash
   # On Linux/Mac
   sudo -u postgres psql
   CREATE DATABASE voice_compliance;
   CREATE USER voice_user WITH PASSWORD 'voice_password';
   GRANT ALL PRIVILEGES ON DATABASE voice_compliance TO voice_user;
   ```

2. **Configure environment variables**:
   ```bash
   cp .env.example .env
   # Edit .env with your PostgreSQL credentials
   ```

3. **Install Python dependencies**:
   ```bash
   pip install -r requirements.txt
   ```

4. **Initialize the database**:
   ```sql
   CREATE DATABASE voice_compliance;
   CREATE USER voice_user WITH PASSWORD 'voice_password';
   GRANT ALL PRIVILEGES ON DATABASE voice_compliance TO voice_user;
   ```
   
   **Note**: The app builds and upgrades its tables from the migrations when it starts. There is no separate step to run.

### Running the Application

1. **Start the FastAPI backend**:
   ```bash
   uvicorn backend.main:app --reload --host 0.0.0.0 --port 8000
   ```

2. **Access the API**:
   - API: http://localhost:8000
   - API Docs: http://localhost:8000/docs
   - Health Check: http://localhost:8000/health

### Signing in

Every endpoint except `/health` and sign-in itself needs a session. On a new installation the sign-in page asks for the first administrator account; after that, an administrator adds people under **Accounts**.

| Role | May |
|---|---|
| Reviewer | Review calls and alerts, work cases, listen to audio |
| Supervisor | As a reviewer, and export (CSV, transcripts, reports) and read the audit trail |
| Auditor | Read everything, including the audit trail; change nothing |
| Administrator | Everything, including settings, lexicons, accounts, and deleting or purging alerts |

The rules are in `backend/services/auth.py`. Routers are guarded where they are included in `backend/main.py`, so a new endpoint is closed by default; `tests/test_auth.py` fails if any endpoint answers without a session.

Settings (environment or `.env`): `SESSION_HOURS`, `SESSION_IDLE_MINUTES`, `SESSION_COOKIE_SECURE`, `LOGIN_MAX_FAILURES`, `LOGIN_LOCK_MINUTES`, `PASSWORD_MIN_LENGTH`, `CORS_ORIGINS`. By default the cookie is secure on HTTPS and remains usable for local HTTP. For a non-loopback deployment, use HTTPS and set `SESSION_COOKIE_SECURE=true`; configure your trusted proxy correctly. Local disk storage remains supported; it is not immutable or tamper-proof.

### Database Tables

The schema lives in Alembic migrations under `alembic/versions`. When the app starts it applies every migration the database has not had yet (`backend/db/migrate.py`), so a new installation and an upgrade follow the same path. A database made before migrations existed is adopted on its first start: its data is kept and any missing tables are added.

To change the schema, change the model and add a migration with it:

```bash
python scripts/create_migration.py "what changed"
```

Read the generated file before committing it. `tests/test_migrations.py` fails when the models and the migrations disagree.

## Repository Contents

This repository contains the application source code only. The following are intentionally excluded (see `.gitignore`) and are not part of the repository:

- `.env` — local environment variables / secrets (copy `.env.example` if present, or see `SETUP_ENV.md`)
- `venv/`, `node_modules/` — Python/Node dependency environments (install via `requirements.txt` / `package.json`)
- `build/`, `dist/`, `desktop/dist/`, `desktop/release/`, `frontend/.next/`, `frontend/out/` — generated build output
- `ffmpeg/ffmpeg.exe`, `ffmpeg/ffprobe.exe` — bundled third-party binaries (~95MB/94MB); download from [ffmpeg.org](https://ffmpeg.org) and place in `ffmpeg/`
- `desktop/assets/backend/backend.exe` — a compiled PyInstaller build of the backend (~76MB); rebuild locally using `backend.spec`
- `__pycache__/`, `*.pyc` — Python bytecode cache
- `uploads/`, `temp/` — runtime data and scratch files
- `*.db`, `*.sqlite*` — local database files
- Model weight files (`*.pt`, `*.pth`, `*.ckpt`, `*.h5`, `*.onnx`, `models/`) — download separately per the diarization/emotion/deepfake service docs
- Log files (`*.log`, `logs/`)

## License

See [LICENSE](LICENSE). Free for personal, educational, and non-commercial use, provided "as is" with no warranty and no liability to the author. Commercial use requires a separate paid license from the author.

## Accuracy Expectations

- Diarization DER: < 8%
- Transcription WER: 6-10%
- Anger/stress detection: 85-92% balanced accuracy
- Scripted-speech flag: ~90% precision
- Deepfake detection: 95%+ AUC
- Overlap/dominance metrics: near-perfect with WhisperX timings

