# Frontend Setup - Auden Oversight

## ✅ Frontend is Ready!

The frontend UI has been set up and dependencies installed. 

## 🚀 Starting the Frontend

### Option 1: Already Running (Background)
If you see the frontend starting in the background, it should be available at:
- **Frontend**: http://localhost:3000
- **Backend API**: http://localhost:8000

### Option 2: Manual Start
If you need to start it manually:

```powershell
cd frontend
npm run dev
```

## 📋 What You'll See

Once the frontend is running at http://localhost:3000, you'll have:

1. **Upload Interface** - Drag & drop or click to upload audio files
2. **Dashboard Stats** - API health, total calls, risk metrics
3. **Call List** - Recent calls with risk levels
4. **Call Details** - Full analysis, transcript, compliance flags

## 🎯 Upload Audio Files

1. Open http://localhost:3000 in your browser
2. You'll see the "Upload Call Recording" section
3. Click "Upload a file" or drag & drop an audio file
4. Select model size (tiny to large-v3)
5. Click "Upload & Analyze"

## ⚙️ Configuration

The frontend is configured to connect to:
- **API URL**: http://localhost:8000 (default)
- Can be changed in `frontend/.env.local`:
  ```
  NEXT_PUBLIC_API_URL=http://localhost:8000
  ```

## 📁 Supported Audio Formats

- WAV
- MP3
- M4A
- FLAC

## 🔧 Troubleshooting

### Frontend won't start
```powershell
cd frontend
npm install  # Reinstall dependencies
npm run dev
```

### Can't connect to backend
- Ensure backend is running: `python -m uvicorn backend.main:app --reload`
- Check backend health: http://localhost:8000/health
- Verify API URL in `frontend/.env.local`

### CORS errors
- Backend CORS is configured to allow all origins
- If issues persist, check backend `main.py` CORS settings

## ✅ Status

- ✅ Next.js frontend created
- ✅ Upload component implemented
- ✅ Dependencies installed
- ✅ Tailwind CSS configured
- ✅ API integration ready
- ✅ All components built

## 🎨 Features

- **Modern UI** with Tailwind CSS
- **Drag & drop** file upload
- **Real-time** upload status
- **Responsive** design
- **Error handling** and validation
- **Success notifications**

Enjoy uploading and analyzing your voice recordings! 🎤

