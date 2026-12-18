#!/usr/bin/env python3
"""
Test the upload endpoint with a simple request.
"""
import requests
import sys
from pathlib import Path

# Create a dummy audio file for testing
test_file = Path("test_audio.wav")
if not test_file.exists():
    # Create a minimal WAV file header (just for testing)
    print("Creating test audio file...")
    with open(test_file, "wb") as f:
        # Minimal WAV header (44 bytes)
        f.write(b'RIFF')
        f.write((36).to_bytes(4, 'little'))  # File size - 8
        f.write(b'WAVE')
        f.write(b'fmt ')
        f.write((16).to_bytes(4, 'little'))  # fmt chunk size
        f.write((1).to_bytes(2, 'little'))   # Audio format (PCM)
        f.write((1).to_bytes(2, 'little'))   # Number of channels
        f.write((44100).to_bytes(4, 'little'))  # Sample rate
        f.write((88200).to_bytes(4, 'little'))  # Byte rate
        f.write((2).to_bytes(2, 'little'))   # Block align
        f.write((16).to_bytes(2, 'little'))  # Bits per sample
        f.write(b'data')
        f.write((0).to_bytes(4, 'little'))  # Data size
    print(f"Created {test_file}")

# Test upload
print("Testing upload endpoint...")
url = "http://localhost:8000/calls/upload"

try:
    with open(test_file, "rb") as f:
        files = {"file": (test_file.name, f, "audio/wav")}
        data = {
            "model_size": "tiny",  # Use tiny for fast testing
        }
        
        print(f"Uploading to {url}...")
        response = requests.post(url, files=files, data=data, timeout=30)
        
        print(f"Status code: {response.status_code}")
        if response.status_code == 201:
            print("✅ Upload successful!")
            print(f"Response: {response.json()}")
        else:
            print(f"❌ Upload failed!")
            print(f"Response: {response.text}")
            print(f"Headers: {response.headers}")
            
except requests.exceptions.ConnectionError:
    print("❌ Cannot connect to server. Is the backend running?")
    print("   Start it with: python -m uvicorn backend.main:app --reload")
except requests.exceptions.Timeout:
    print("❌ Request timed out. The upload might be taking too long.")
except Exception as e:
    print(f"❌ Error: {e}")
    import traceback
    traceback.print_exc()

