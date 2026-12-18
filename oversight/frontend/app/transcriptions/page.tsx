'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState, useRef } from 'react'
import { formatDistanceToNow } from 'date-fns'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

interface Segment {
  id: string
  start: number
  end: number
  speaker_label: string | null
  text: string
  confidence: number | null
  words: any
}

interface Recording {
  id: string | null
  filename: string | null
  storage_uri: string | null
  duration_seconds: number | null
  mime_type: string | null
}

interface Transcript {
  id: string
  recording_id: string | null
  recording: Recording | null
  text: string
  summary: string | null
  language: string | null
  word_count: number | null
  created_at: string
  segments: Segment[]
}

const speakerColors = [
  'text-blue-300',
  'text-purple-300',
  'text-green-300',
  'text-yellow-300',
  'text-pink-300',
  'text-indigo-300',
]

function getSpeakerColor(label: string | null, index: number = 0): string {
  return speakerColors[index % speakerColors.length]
}

function formatTime(seconds: number): string {
  const hrs = Math.floor(seconds / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  const secs = Math.floor(seconds % 60)
  return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
}

function getConfidenceBg(confidence: number | null): string {
  if (confidence === null || confidence === undefined) return 'bg-slate-700'
  if (confidence >= 0.9) return 'bg-green-700'
  if (confidence >= 0.75) return 'bg-blue-700'
  if (confidence >= 0.6) return 'bg-yellow-700'
  return 'bg-red-700'
}

export default function TranscriptionsPage() {
  const [transcripts, setTranscripts] = useState<Transcript[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [expandedTranscript, setExpandedTranscript] = useState<string | null>(null)
  const [searchText, setSearchText] = useState('')
  const [audioError, setAudioError] = useState<string | null>(null)

  useEffect(() => {
    fetchTranscripts()
  }, [])

  async function fetchTranscripts() {
    try {
      setLoading(true)
      setError(null)
      const res = await apiFetch(`${apiBase}/transcripts/`, { cache: 'no-store' })
      if (!res.ok) throw new Error(`Failed to load transcripts (${res.status})`)
      const data = await res.json()
      setTranscripts(data || [])
    } catch (e: any) {
      setError(e?.message || 'Failed to load transcripts')
    } finally {
      setLoading(false)
    }
  }

  const filteredTranscripts = transcripts.filter(t =>
    t.text.toLowerCase().includes(searchText.toLowerCase()) ||
    (t.summary && t.summary.toLowerCase().includes(searchText.toLowerCase()))
  )

  return (
    <main>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-100">Transcriptions</h1>
        <p className="mt-1 text-sm text-slate-400">
          All recordings with diarized transcriptions, confidence levels, and audio playback
        </p>
      </div>

      {/* Search Bar */}
      <div className="mb-4">
        <input
          type="text"
          placeholder="Search transcriptions..."
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          className="w-full px-4 py-2 rounded-lg border border-slate-700 bg-slate-950 text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-600"
        />
      </div>

      {loading && (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6 text-center text-slate-400">
          Loading transcriptions...
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 p-4 text-sm text-red-200 mb-4">
          {error}
        </div>
      )}

      {!loading && filteredTranscripts.length === 0 && (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6 text-center text-slate-400">
          {searchText ? 'No transcriptions match your search' : 'No transcriptions yet'}
        </div>
      )}

      {/* Transcripts List */}
      <div className="space-y-4">
        {filteredTranscripts.map((transcript) => (
          <div key={transcript.id} className="rounded-lg border border-slate-800 bg-slate-900/40 overflow-hidden">
            {/* Header */}
            <button
              onClick={() => setExpandedTranscript(expandedTranscript === transcript.id ? null : transcript.id)}
              className="w-full text-left p-4 hover:bg-slate-800/50 transition-colors"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1">
                  <div className="text-sm text-slate-300 mb-2">
                    <span className="font-mono text-xs text-slate-500">{transcript.id.slice(0, 8)}</span>
                    {transcript.recording && (
                      <span className="ml-2 text-xs text-slate-400">📁 {transcript.recording.filename}</span>
                    )}
                  </div>
                  <p className="text-slate-200 line-clamp-2">
                    {transcript.text}
                  </p>
                  <div className="mt-2 flex items-center gap-3 text-xs text-slate-400">
                    <span>📅 {transcript.created_at ? formatDistanceToNow(new Date(transcript.created_at), { addSuffix: true }) : 'Unknown'}</span>
                    <span>📝 {transcript.word_count || 0} words</span>
                    <span>🔤 {transcript.language || 'unknown'}</span>
                    <span>💬 {transcript.segments.length} segments</span>
                  </div>
                </div>
                <div className="text-2xl text-slate-400">
                  {expandedTranscript === transcript.id ? '▼' : '▶'}
                </div>
              </div>
            </button>

            {/* Expanded Content */}
            {expandedTranscript === transcript.id && (
              <div className="border-t border-slate-800 bg-slate-950/40 p-4 space-y-4">
                {/* Audio Player */}
                {transcript.recording?.storage_uri ? (
                  <div className="rounded-lg border border-slate-700 bg-slate-800/30 p-4">
                    <div className="text-sm font-semibold text-slate-300 mb-3">🎧 Audio Playback</div>
                    <audio
                      controls
                      className="w-full rounded"
                      src={transcript.recording.storage_uri}
                      onError={() => setAudioError('Unable to load audio file')}
                    >
                      Your browser does not support the audio element.
                    </audio>
                    {audioError && (
                      <div className="text-xs text-red-400 mt-2">{audioError}</div>
                    )}
                    {transcript.recording.duration_seconds && (
                      <div className="text-xs text-slate-400 mt-2">
                        Duration: {formatTime(transcript.recording.duration_seconds)}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="rounded-lg border border-slate-700 bg-slate-800/30 p-4 text-xs text-slate-400">
                    📁 No audio file available
                  </div>
                )}

                {/* Summary */}
                {transcript.summary && (
                  <div className="rounded-lg border border-slate-700 bg-slate-800/30 p-4">
                    <div className="text-sm font-semibold text-slate-300 mb-2">📋 Summary</div>
                    <p className="text-sm text-slate-300 leading-relaxed">{transcript.summary}</p>
                  </div>
                )}

                {/* Diarized Transcription */}
                <div className="rounded-lg border border-slate-700 bg-slate-800/30 p-4">
                  <div className="text-sm font-semibold text-slate-300 mb-3">🎙️ Diarized Transcription</div>

                  {/* Confidence Legend */}
                  <div className="mb-4 p-3 rounded bg-slate-900/50 border border-slate-700">
                    <div className="text-xs text-slate-400 mb-2">Confidence Levels:</div>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                      <div><span className="inline-block w-2 h-2 rounded-full bg-green-600 mr-1"></span>≥90% (Excellent)</div>
                      <div><span className="inline-block w-2 h-2 rounded-full bg-blue-600 mr-1"></span>75-90% (Good)</div>
                      <div><span className="inline-block w-2 h-2 rounded-full bg-yellow-600 mr-1"></span>60-75% (Fair)</div>
                      <div><span className="inline-block w-2 h-2 rounded-full bg-red-600 mr-1"></span>&lt;60% (Poor)</div>
                    </div>
                  </div>

                  {/* Transcription Text */}
                  <div className="font-mono text-sm bg-slate-950/50 rounded p-4 max-h-96 overflow-y-auto border border-slate-700">
                    {transcript.segments.length === 0 ? (
                      <div className="text-slate-500">No segments available</div>
                    ) : (
                      <div className="space-y-2">
                        {transcript.segments.map((segment, idx) => (
                          <div key={segment.id} className="text-slate-300 leading-relaxed">
                            <div className="flex gap-2 mb-1">
                              <span className={`px-2 py-0.5 rounded text-xs font-bold ${getSpeakerColor(segment.speaker_label, idx)}`}>
                                {segment.speaker_label || `SPEAKER ${idx}`}
                              </span>
                              <span className="text-xs text-slate-500">{formatTime(segment.start)}</span>
                              <span className={`text-xs font-bold px-2 py-0.5 rounded text-white ${getConfidenceBg(segment.confidence)}`}>
                                {segment.confidence !== null ? `${(segment.confidence * 100).toFixed(0)}%` : 'N/A'}
                              </span>
                            </div>
                            <div className="ml-2 text-slate-100">{segment.text}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Stats Footer */}
      {filteredTranscripts.length > 0 && (
        <div className="mt-6 rounded-lg border border-slate-800 bg-slate-900/40 p-4">
          <div className="text-sm text-slate-300">
            <strong>{filteredTranscripts.length}</strong> transcription(s) • <strong>{filteredTranscripts.reduce((sum, t) => sum + (t.segments?.length || 0), 0)}</strong> total segments
          </div>
        </div>
      )}
    </main>
  )
}
