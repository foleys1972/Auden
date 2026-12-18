'use client'

import { apiFetch } from '@/lib/http'

import { useState } from 'react'
import { ArrowUpTrayIcon, CheckCircleIcon, XCircleIcon } from '@heroicons/react/24/outline'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

interface CallUploadProps {
  onUploadSuccess?: () => void
}

export default function CallUpload({ onUploadSuccess }: CallUploadProps) {
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)
  const [modelSize, setModelSize] = useState('base')
  const [language, setLanguage] = useState('auto')
  const [translateToEnglish, setTranslateToEnglish] = useState(false)

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0])
      setError(null)
      setSuccess(false)
    }
  }

  const handleUpload = async () => {
    if (!file) return

    setUploading(true)
    setError(null)
    setSuccess(false)

    try {
      const form = new FormData()
      form.append('file', file)
      form.append('model_size', modelSize)
      if (language !== 'auto') form.append('language', language)
      if (translateToEnglish) form.append('translate', 'true')

      const res = await apiFetch(`${apiBase}/calls/upload`, {
        method: 'POST',
        body: form,
      })
      if (!res.ok) {
        let detail = `Upload failed (${res.status})`
        try {
          const data = await res.json()
          detail = data?.detail || data?.message || detail
        } catch {}
        throw new Error(detail)
      }

      await res.json()
      setSuccess(true)
      setFile(null)
      if (onUploadSuccess) {
        onUploadSuccess()
      }
    } catch (err: any) {
      console.error('Upload error:', err)
      const errorMessage = err.message || 'Upload failed'
      setError(errorMessage)
      console.error('Error message:', errorMessage)
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
      <h2 className="text-xl font-semibold text-slate-100 mb-4">
        Upload Call Recording
      </h2>

      <div className="space-y-4">
        <div>
          <label className="block text-sm font-medium text-slate-300 mb-2">
            Model Size
          </label>
          <select
            value={modelSize}
            onChange={(e) => setModelSize(e.target.value)}
            className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-600 focus:border-primary-600"
          >
            <option value="tiny">Tiny (fastest)</option>
            <option value="base">Base (balanced)</option>
            <option value="small">Small</option>
            <option value="medium">Medium</option>
            <option value="large">Large (most accurate)</option>
            <option value="large-v3">Large v3</option>
          </select>
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-300 mb-2">
            Language
          </label>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-600 focus:border-primary-600"
          >
            <option value="auto">Auto-detect</option>
            <option value="en">English</option>
            <option value="fr">French</option>
            <option value="de">German</option>
            <option value="es">Spanish</option>
            <option value="ja">Japanese</option>
            <option value="zh">Chinese (Mandarin)</option>
            <option value="yue">Chinese (Cantonese)</option>
          </select>
        </div>

        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input
            type="checkbox"
            checked={translateToEnglish}
            onChange={(e) => setTranslateToEnglish(e.target.checked)}
            className="h-4 w-4 rounded border-slate-700 bg-slate-950"
          />
          Translate transcript to English
        </label>

        <div>
          <label className="block text-sm font-medium text-slate-300 mb-2">
            Audio File
          </label>
          <div className="mt-1 flex justify-center px-6 pt-5 pb-6 border-2 border-slate-700 border-dashed rounded-md bg-slate-950/30 hover:border-primary-500 transition-colors">
            <div className="space-y-1 text-center">
              <ArrowUpTrayIcon className="mx-auto h-12 w-12 text-gray-400" />
              <div className="flex text-sm text-slate-300">
                <label
                  htmlFor="file-upload"
                  className="relative cursor-pointer rounded-md font-medium text-primary-400 hover:text-primary-300 focus-within:outline-none focus-within:ring-2 focus-within:ring-offset-2 focus-within:ring-primary-500"
                >
                  <span>Upload a file</span>
                  <input
                    id="file-upload"
                    name="file-upload"
                    type="file"
                    accept="audio/*,.wav,.mp3,.m4a,.flac"
                    className="sr-only"
                    onChange={handleFileChange}
                  />
                </label>
                <p className="pl-1">or drag and drop</p>
              </div>
              <p className="text-xs text-slate-500">
                WAV, MP3, M4A, FLAC up to 100MB
              </p>
              {file && (
                <p className="text-sm text-slate-100 mt-2">{file.name}</p>
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-md border border-red-900/40 bg-red-950/40 p-4">
            <div className="flex">
              <XCircleIcon className="h-5 w-5 text-red-400" />
              <div className="ml-3">
                <h3 className="text-sm font-medium text-red-200">Error</h3>
                <p className="text-sm text-red-200/90 mt-1">{error}</p>
              </div>
            </div>
          </div>
        )}

        {success && (
          <div className="rounded-md border border-green-900/40 bg-green-950/40 p-4">
            <div className="flex">
              <CheckCircleIcon className="h-5 w-5 text-green-400" />
              <div className="ml-3">
                <h3 className="text-sm font-medium text-green-200">Success</h3>
                <p className="text-sm text-green-200/90 mt-1">
                  Call uploaded and analysis started
                </p>
              </div>
            </div>
          </div>
        )}

        <button
          onClick={handleUpload}
          disabled={!file || uploading}
          className="w-full flex justify-center items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary-500 disabled:bg-slate-700 disabled:cursor-not-allowed"
        >
          {uploading ? 'Uploading...' : 'Upload & Analyze'}
        </button>
      </div>
    </div>
  )
}

