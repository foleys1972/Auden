'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import CallDetails from '@/components/CallDetails'
import ComplianceAnalysis from '@/components/ComplianceAnalysis'
import TranscriptViewer from '@/components/TranscriptViewer'
import AudioPlayer from '@/components/AudioPlayer'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type Segment = {
  id: string
  start: number
  end: number
  text: string
  confidence?: number | null
  speaker_label?: string | null
}

type LexiconHit = {
  id: string
  lexicon_id: string
  recording_id: string
  transcript_segment_id?: string | null
  matched_text: string
  excerpt?: string | null
  start?: number | null
  end?: number | null
  confidence?: number | null
  lexicon_name: string
  category?: string | null
  severity?: string | null
}

type RiskAnalysis = {
  overall_risk_score: number
  risk_level: string
  total_risks: number
  high_severity_count: number
  medium_severity_count: number
  low_severity_count: number
  events: any[]
}

type CallTranscription = {
  recording_id: string
  original_filename: string
  transcript_text: string
  language?: string | null
  duration_seconds?: number | null
  segments: Segment[]
  lexicon_hits: LexiconHit[]
  risk_analysis?: RiskAnalysis | null
  compliance_analysis?: any
  tags?: string[]
}

async function fetchCallById(recordingId: string): Promise<CallTranscription> {
  const res = await apiFetch(`${apiBase}/calls/${recordingId}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load call (${res.status})`)
  return res.json()
}

export default function CallPageClient() {
  const searchParams = useSearchParams()
  const id = String(searchParams.get('id') || '').trim()

  const [call, setCall] = useState<CallTranscription | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [seekToSeconds, setSeekToSeconds] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    const loadCall = async () => {
      if (!id) {
        setLoading(false)
        setCall(null)
        setError('Missing call id')
        return
      }

      try {
        setLoading(true)
        setError(null)
        const data = await fetchCallById(id)
        if (!cancelled) setCall(data)
      } catch (err: any) {
        if (!cancelled) setError(err?.message || 'Failed to load call')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    loadCall()
    return () => {
      cancelled = true
    }
  }, [id])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-600 mx-auto"></div>
          <p className="mt-4 text-slate-300">Loading call details...</p>
        </div>
      </div>
    )
  }

  if (error || !call) {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="text-center">
          <p className="text-red-600">{error || 'Call not found'}</p>
        </div>
      </div>
    )
  }

  return (
    <main>
      <div className="max-w-7xl">
        <div className="mb-6">
          <a href="/" className="text-primary-400 hover:text-primary-300 text-sm font-medium">
            ← Back to Home
          </a>
        </div>

        <CallDetails call={call} />

        <div className="mt-6">
          <AudioPlayer recordingId={call.recording_id} seekToSeconds={seekToSeconds} onSeeked={() => setSeekToSeconds(null)} />
        </div>

        <div className="mt-8 grid grid-cols-1 lg:grid-cols-2 gap-8">
          <ComplianceAnalysis recordingId={call.recording_id} analysis={call.compliance_analysis} tags={call.tags} />
          <TranscriptViewer segments={call.segments} lexiconHits={call.lexicon_hits} onSeek={(s) => setSeekToSeconds(s)} />
        </div>
      </div>
    </main>
  )
}
