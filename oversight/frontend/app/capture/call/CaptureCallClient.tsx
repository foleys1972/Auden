'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type Detail = {
  id: number
  media_type: string
  subject?: string | null
  trader_name?: string | null
  local_party?: string | null
  remote_party?: string | null
  counterparty?: string | null
  start_time: string
  archive_key?: string
  transcript: { speaker?: string | null; start_ms: number; end_ms: number; text: string }[]
  messages: { sent_at?: string; sender_name?: string | null; body?: string | null; event?: string | null }[]
  review?: { status: string; overall_risk?: string | null; summary?: string | null; error?: string | null } | null
}

export function CaptureCallView({ id }: { id: string }) {
  const [call, setCall] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [audioError, setAudioError] = useState<string | null>(null)

  useEffect(() => {
    if (!id) {
      setError('This call has no id')
      return
    }
    let stop = false
    ;(async () => {
      try {
        const res = await apiFetch(`${apiBase}/capture/recordings/${id}`, { cache: 'no-store' })
        const body = await res.json()
        if (!res.ok) throw new Error(body.detail || 'Could not open this call')
        if (!stop) setCall(body)
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Could not open this call')
      }
    })()
    return () => { stop = true }
  }, [id])

  useEffect(() => {
    if (!call || call.media_type === 'chat') return
    let stop = false
    let url = ''
    ;(async () => {
      try {
        const res = await apiFetch(`${apiBase}/capture/recordings/${call.id}/audio`)
        if (!res.ok) {
          let message = 'Could not play this recording'
          try {
            const body = await res.json()
            if (typeof body?.detail === 'string') message = body.detail
          } catch { /* the body is not JSON */ }
          throw new Error(message)
        }
        const blob = await res.blob()
        url = URL.createObjectURL(blob)
        if (stop) {
          URL.revokeObjectURL(url)
          return
        }
        setAudioUrl(url)
      } catch (err: any) {
        if (!stop) setAudioError(err?.message || 'Could not play this recording')
      }
    })()
    return () => {
      stop = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [call])

  if (error) return <p className="text-sm text-red-300">{error}</p>
  if (!call) return <p className="text-sm text-slate-400">Loading…</p>

  const title = call.media_type === 'chat'
    ? (call.subject || 'Chat')
    : (call.trader_name || call.local_party || 'Call')

  return (
    <main className="max-w-3xl">
      <Link href="/search" className="text-sm text-[#4c6ef5]">Back</Link>
      <h1 className="mt-3 text-2xl font-semibold text-slate-100">{title}</h1>
      {call.review?.status === 'reviewed' && (
        <div className="mt-4 rounded-md border border-slate-800 px-3 py-3">
          <div className="text-xs uppercase text-slate-400">Review · {call.review.overall_risk || 'unrated'}</div>
          {call.review.summary && <p className="mt-1 text-sm text-slate-100">{call.review.summary}</p>}
        </div>
      )}
      {call.review?.status === 'error' && (
        <p className="mt-4 text-sm text-red-300">{call.review.error || 'The review failed'}</p>
      )}
      <p className="mt-1 text-sm text-slate-400">
        {new Date(call.start_time).toLocaleString()}
        {call.counterparty || call.remote_party ? ` · ${call.counterparty || call.remote_party}` : ''}
        {call.archive_key ? ` · ${call.archive_key}` : ''}
      </p>
      {call.media_type !== 'chat' && (
        audioError
          ? <p className="mt-4 text-sm text-red-300">{audioError}</p>
          : audioUrl
            ? <audio className="mt-4 w-full" controls src={audioUrl} />
            : <p className="mt-4 text-sm text-slate-400">Loading audio…</p>
      )}
      {call.media_type === 'chat' ? (
        <div className="mt-6 space-y-3">
          {call.messages.map((message, index) => (
            <div key={index} className="rounded-md border border-slate-800 px-3 py-2">
              <div className="text-xs text-slate-400">{message.sender_name || 'Unknown'}{message.sent_at ? ` · ${new Date(message.sent_at).toLocaleString()}` : ''}</div>
              <div className="text-sm text-slate-100 mt-1">{message.body || message.event || ''}</div>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-6 space-y-2">
          {call.transcript.length === 0 ? (
            <p className="text-sm text-slate-400">No transcript on this call yet.</p>
          ) : call.transcript.map((line, index) => (
            <p key={index} className="text-sm text-slate-100">
              <span className="text-slate-400">{line.speaker || 'Speaker'}: </span>
              {line.text}
            </p>
          ))}
        </div>
      )}
    </main>
  )
}

export default function CaptureCallClient() {
  const id = useSearchParams().get('id') || ''
  return <CaptureCallView id={id} />
}
