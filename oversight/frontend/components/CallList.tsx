'use client'

import { apiFetch } from '@/lib/http'

import { useState, useEffect } from 'react'
import { formatDistanceToNow } from 'date-fns'
import Link from 'next/link'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type CallListItem = {
  recording_id: string
  original_filename: string
  uploaded_at: string
  status: string
  duration_seconds?: number | null
  transcript_available: boolean
  call_id?: string | null
}

async function fetchSettings(): Promise<Record<string, any>> {
  const res = await apiFetch(`${apiBase}/settings`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load settings (${res.status})`)
  const data = await res.json()
  const map: Record<string, any> = {}
  for (const item of data.settings || []) map[item.key] = item.value
  return map
}

async function fetchCalls(limit?: number): Promise<CallListItem[]> {
  const qs = new URLSearchParams()
  if (typeof limit === 'number' && Number.isFinite(limit)) qs.set('limit', String(limit))
  const url = qs.toString() ? `${apiBase}/calls?${qs.toString()}` : `${apiBase}/calls`
  const res = await apiFetch(url, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load calls (${res.status})`)
  return res.json()
}

interface CallListProps {
  refreshTrigger: number
}

export default function CallList({ refreshTrigger }: CallListProps) {
  const [calls, setCalls] = useState<CallListItem[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    ;(async () => {
      try {
        const settings = await fetchSettings()
        const raw = Number(settings['dashboard.calls_limit'] ?? 50)
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.max(1, raw)) : 50
        const data = await fetchCalls(limit)
        if (!cancelled) setCalls(data || [])
      } catch (e) {
        if (!cancelled) setCalls([])
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [refreshTrigger])

  if (loading) {
    return (
      <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
        <h2 className="text-xl font-semibold text-slate-100 mb-4">
          Recent Calls
        </h2>
        <div className="text-center py-8 text-slate-400">Loading...</div>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
      <h2 className="text-xl font-semibold text-slate-100 mb-4">
        Recent Calls
      </h2>
      {calls.length === 0 ? (
        <div className="text-center py-8 text-slate-400">
          No calls uploaded yet. Upload a call to get started.
        </div>
      ) : (
        <div className="space-y-2">
          {calls.map((call) => (
            <Link
              key={call.recording_id}
              href={`/call?id=${encodeURIComponent(call.recording_id)}`}
              className="block p-4 border border-slate-800 rounded-lg bg-slate-950/30 hover:bg-slate-950/50 transition-colors"
            >
              <div className="flex justify-between items-start">
                <div>
                  <h3 className="font-medium text-slate-100">{call.original_filename}</h3>
                  <p className="text-sm text-slate-400 mt-1">
                    {formatDistanceToNow(new Date(call.uploaded_at), {
                      addSuffix: true,
                    })}
                  </p>
                  <p className="text-xs text-slate-500 mt-1">
                    {call.call_id ? `callId: ${call.call_id}` : `status: ${call.status}`}
                    {call.transcript_available ? ' • transcript' : ''}
                  </p>
                </div>
                <div className="text-right">
                  <span
                    className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                      call.transcript_available ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-700'
                    }`}
                  >
                    {call.transcript_available ? 'transcribed' : 'pending'}
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}

