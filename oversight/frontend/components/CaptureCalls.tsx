'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useCaptureLink } from './useCaptureLink'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type CaptureCall = {
  id: number
  media_type: string
  subject?: string | null
  start_time: string
  end_time?: string | null
  duration_ms?: number | null
  trader_name?: string | null
  local_party?: string | null
  remote_party?: string | null
  counterparty?: string | null
  line_name?: string | null
  cli?: string | null
  dialled?: string | null
  transcript?: string | null
  message_count?: number
}

type Filters = {
  q: string
  user: string
  line: string
  from: string
  to: string
  cli: string
  dialled: string
  media: string
}

const EMPTY: Filters = { q: '', user: '', line: '', from: '', to: '', cli: '', dialled: '', media: '' }

const MEDIA_COLOR: Record<string, string> = {
  voice: '#4c6ef5',
  chat: '#12b886',
  video: '#fab005',
}

const field = 'w-full rounded-md border border-[var(--auden-border)] bg-[var(--auden-input)] px-3 py-2 text-sm text-[var(--auden-text)]'

function endOfDay(value: string) {
  return value.length === 10 ? `${value}T23:59:59` : value
}

function formatDuration(ms?: number | null) {
  if (!ms || ms < 0) return ''
  const total = Math.round(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function callTitle(call: CaptureCall) {
  if (call.media_type === 'chat') return call.subject || 'Chat'
  return call.trader_name || call.local_party || 'Call'
}

function callOther(call: CaptureCall) {
  if (call.media_type === 'chat') return ''
  return call.counterparty || call.remote_party || ''
}

function dayKey(value: string) {
  const date = new Date(value)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function minutesOf(date: Date) {
  return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60
}

function layoutDay(calls: CaptureCall[]) {
  const items = calls.map((call) => {
    const start = new Date(call.start_time)
    const endAt = call.end_time ? new Date(call.end_time).getTime() : start.getTime() + (call.duration_ms || 0)
    const end = new Date(Math.max(endAt, start.getTime() + 1000))
    const startMin = minutesOf(start)
    const endMin = end.toDateString() === start.toDateString() ? Math.max(minutesOf(end), startMin + 1) : 24 * 60
    return { call, startMin, endMin, lane: 0 }
  }).sort((a, b) => a.startMin - b.startMin)
  const laneEnds: number[] = []
  items.forEach((item) => {
    const lane = laneEnds.findIndex((end) => end <= item.startMin)
    if (lane < 0) {
      item.lane = laneEnds.length
      laneEnds.push(item.endMin)
    } else {
      item.lane = lane
      laneEnds[lane] = item.endMin
    }
  })
  return { items, lanes: Math.max(1, laneEnds.length) }
}

function ResultsTimeline({ calls }: { calls: CaptureCall[] }) {
  const days = new Map<string, CaptureCall[]>()
  calls.forEach((call) => {
    const key = dayKey(call.start_time)
    const list = days.get(key) || []
    list.push(call)
    days.set(key, list)
  })
  const ordered = [...days.entries()].sort((a, b) => new Date(b[1][0].start_time).getTime() - new Date(a[1][0].start_time).getTime())
  return (
    <div className="space-y-5">
      <div className="flex gap-4 text-xs text-[var(--auden-muted)]">
        <span><span style={{ color: MEDIA_COLOR.voice }}>■</span> Voice</span>
        <span><span style={{ color: MEDIA_COLOR.chat }}>■</span> Chat</span>
        <span><span style={{ color: MEDIA_COLOR.video }}>■</span> Video</span>
      </div>
      {ordered.map(([key, dayCalls]) => {
        const { items, lanes } = layoutDay(dayCalls)
        const label = new Date(dayCalls[0].start_time).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
        return (
          <div key={key}>
            <div className="mb-2 text-sm font-medium">{label}</div>
            <div className="relative" style={{ height: lanes * 32 + 18 }}>
              {[0, 6, 12, 18].map((hour) => (
                <div key={hour} className="absolute top-0 bottom-4 border-l border-[var(--auden-border)]" style={{ left: `${(hour / 24) * 100}%` }}>
                  <span className="absolute -left-3 bottom-0 text-[10px] text-[var(--auden-muted)]">{String(hour).padStart(2, '0')}</span>
                </div>
              ))}
              {items.map((item) => {
                const title = callTitle(item.call)
                const other = callOther(item.call)
                const detail = [
                  title,
                  other,
                  item.call.line_name,
                  item.call.cli ? `CLI ${item.call.cli}` : '',
                  item.call.dialled ? `Dialled ${item.call.dialled}` : '',
                  new Date(item.call.start_time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
                ].filter(Boolean).join(' · ')
                return (
                  <Link
                    key={item.call.id}
                    href={`/capture/call?id=${item.call.id}`}
                    title={detail}
                    className="absolute flex items-center overflow-hidden rounded px-1.5 text-[11px] font-medium text-white"
                    style={{
                      left: `${(item.startMin / 1440) * 100}%`,
                      width: `max(8px, ${((item.endMin - item.startMin) / 1440) * 100}%)`,
                      top: item.lane * 32,
                      height: 26,
                      background: MEDIA_COLOR[item.call.media_type] || '#4c6ef5',
                    }}
                  >
                    <span className="truncate">{title}{other ? ` · ${other}` : ''}</span>
                  </Link>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function CaptureLinkSettings() {
  const { status, error, saving, connect } = useCaptureLink()
  const [url, setUrl] = useState('')
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    if (status?.console_url) setUrl(status.console_url)
  }, [status?.console_url])

  const showForm = editing || !status?.connected

  return (
    <section className="mb-6 rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-5">
      <h2 className="text-lg font-semibold">Auden Capture</h2>
      <p className="mt-1 text-sm text-[var(--auden-muted)]">
        {status?.connected
          ? 'Review is reading calls and chats from this console. Audio stays in the Capture archive.'
          : 'Enter the Auden Capture address. An administrator approves Review under Integrations.'}
      </p>
      {status?.message && <p className="mt-3 text-sm">{status.message}</p>}
      {error && <p className="mt-2 text-sm text-[var(--auden-danger)]">{error}</p>}
      {showForm ? (
        <div className="mt-4 flex flex-col gap-2 md:flex-row">
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="http://console:3040"
            className={field}
          />
          <button
            className="rounded-md bg-[#4c6ef5] px-3 py-2 text-sm text-white hover:bg-[#4263eb] disabled:opacity-60"
            onClick={() => connect(url).then(() => setEditing(false))}
            disabled={saving || !url.trim()}
          >
            {saving ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      ) : (
        <button
          className="mt-4 text-sm text-[var(--auden-icon)]"
          onClick={() => setEditing(true)}
        >
          Change console address
        </button>
      )}
    </section>
  )
}

export default function CaptureCalls() {
  const { status, error: linkError, saving, connect } = useCaptureLink()
  const [url, setUrl] = useState('')
  const [draft, setDraft] = useState<Filters>(EMPTY)
  const [applied, setApplied] = useState<Filters>(EMPTY)
  const [view, setView] = useState<'list' | 'timeline'>('list')
  const [calls, setCalls] = useState<CaptureCall[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (status?.console_url) setUrl(status.console_url)
  }, [status?.console_url])

  useEffect(() => {
    if (!status?.connected) return
    let stop = false
    setLoading(true)
    setError(null)
    const params = new URLSearchParams({ limit: '200' })
    if (applied.q.trim()) params.set('q', applied.q.trim())
    if (applied.user.trim()) params.set('user', applied.user.trim())
    if (applied.line.trim()) params.set('line', applied.line.trim())
    if (applied.cli.trim()) params.set('cli', applied.cli.trim())
    if (applied.dialled.trim()) params.set('dialled', applied.dialled.trim())
    if (applied.from) params.set('from', applied.from)
    if (applied.to) params.set('to', endOfDay(applied.to))
    if (applied.media) params.set('mediaType', applied.media)
    ;(async () => {
      try {
        const res = await apiFetch(`${apiBase}/capture/recordings?${params}`, { cache: 'no-store' })
        const body = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(body.detail || `Could not read calls (${res.status})`)
        if (!stop) setCalls(body.recordings || [])
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Could not read calls')
      } finally {
        if (!stop) setLoading(false)
      }
    })()
    return () => { stop = true }
  }, [status?.connected, applied])

  if (!status) {
    return <p className="text-sm text-[var(--auden-muted)]">Loading calls…</p>
  }

  if (!status.connected) {
    return (
      <section className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-6">
        <h2 className="text-lg font-semibold">Connect Auden Capture</h2>
        <p className="mt-1 text-sm text-[var(--auden-muted)]">
          Enter the Auden Capture address. An administrator approves Review under Integrations, and the calls appear here.
        </p>
        <div className="mt-4 flex flex-col gap-2 md:flex-row">
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://console:3040" className={field} />
          <button
            className="rounded-md bg-[#4c6ef5] px-3 py-2 text-sm text-white hover:bg-[#4263eb] disabled:opacity-60"
            onClick={() => connect(url)}
            disabled={saving || !url.trim()}
          >
            {saving ? 'Connecting…' : 'Connect'}
          </button>
        </div>
        {(status.message || linkError) && <p className="mt-3 text-sm">{linkError || status.message}</p>}
      </section>
    )
  }

  const ranged = Boolean(
    applied.q.trim() || applied.user.trim() || applied.line.trim() || applied.cli.trim()
    || applied.dialled.trim() || applied.from || applied.to || applied.media,
  )
  const rangeLabel = ranged ? `${calls.length} result${calls.length === 1 ? '' : 's'}` : 'Last 24 hours'

  return (
    <section>
      <form
        className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-4"
        onSubmit={(e) => {
          e.preventDefault()
          setApplied(draft)
        }}
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-6">
          <label className="text-xs font-medium text-[var(--auden-muted)] md:col-span-6">
            Words
            <input value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} placeholder="price AND (discount OR rebate)" className={`${field} mt-1`} />
            <span className="mt-1 block font-normal">AND needs every word. OR needs any of them. Quotes keep a phrase together. Two words with no operator mean AND.</span>
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)] md:col-span-2">
            User
            <input value={draft.user} onChange={(e) => setDraft({ ...draft, user: e.target.value })} placeholder="Trader or other party" className={`${field} mt-1`} />
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)] md:col-span-2">
            Line
            <input value={draft.line} onChange={(e) => setDraft({ ...draft, line: e.target.value })} placeholder="Line name" className={`${field} mt-1`} />
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)]">
            From
            <input type="datetime-local" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} className={`${field} mt-1`} />
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)]">
            To
            <input type="datetime-local" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} className={`${field} mt-1`} />
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)]">
            CLI
            <input value={draft.cli} onChange={(e) => setDraft({ ...draft, cli: e.target.value })} placeholder="Calling number" className={`${field} mt-1`} />
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)]">
            Number dialled
            <input value={draft.dialled} onChange={(e) => setDraft({ ...draft, dialled: e.target.value })} placeholder="Number dialled" className={`${field} mt-1`} />
          </label>
          <label className="text-xs font-medium text-[var(--auden-muted)]">
            Type
            <select value={draft.media} onChange={(e) => setDraft({ ...draft, media: e.target.value })} className={`${field} mt-1`}>
              <option value="">Calls and chats</option>
              <option value="voice">Voice</option>
              <option value="video">Video</option>
              <option value="chat">Chat</option>
            </select>
          </label>
          <div className="flex items-end">
            <button className="h-10 w-full rounded-md bg-[#4c6ef5] px-3 text-sm text-white hover:bg-[#4263eb]" type="submit">
              Search
            </button>
          </div>
        </div>
      </form>

      <div className="mt-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">{rangeLabel}</h2>
          <div className="flex rounded-md border border-[var(--auden-border)] p-0.5">
            {(['list', 'timeline'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setView(mode)}
                className="rounded px-3 py-1 text-xs font-medium"
                style={{
                  background: view === mode ? 'var(--auden-active)' : 'transparent',
                  color: view === mode ? 'var(--auden-active-text)' : 'var(--auden-muted)',
                }}
              >
                {mode === 'list' ? 'List' : 'Timeline'}
              </button>
            ))}
          </div>
        </div>
        {error && <p className="mt-3 text-sm text-[var(--auden-danger)]">{error}</p>}
        {loading ? (
          <p className="mt-3 text-sm text-[var(--auden-muted)]">Loading calls…</p>
        ) : calls.length === 0 ? (
          <p className="mt-3 text-sm text-[var(--auden-muted)]">
            {ranged ? 'Nothing matched.' : 'No calls in the last 24 hours. Search words, a user, a line, or a wider time range.'}
          </p>
        ) : view === 'timeline' ? (
          <div className="mt-3 rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-4">
            <ResultsTimeline calls={calls} />
          </div>
        ) : (
          <div className="mt-3 overflow-hidden rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)]">
            {calls.map((call) => {
              const title = callTitle(call)
              const other = callOther(call)
              const duration = formatDuration(call.duration_ms)
              const facts = [
                call.media_type === 'chat' ? `${call.message_count || 0} messages` : call.media_type,
                duration,
                call.line_name,
                call.cli ? `CLI ${call.cli}` : '',
                call.dialled ? `Dialled ${call.dialled}` : '',
              ].filter(Boolean)
              return (
                <Link
                  key={call.id}
                  href={`/capture/call?id=${call.id}`}
                  className="block border-b border-[var(--auden-border)] px-4 py-3 last:border-b-0 hover:bg-[var(--auden-hover)]"
                >
                  <div className="flex items-baseline justify-between gap-4">
                    <div className="text-sm font-medium">
                      {title}
                      {other && <span className="text-[var(--auden-muted)]"> · {other}</span>}
                    </div>
                    <div className="shrink-0 text-xs text-[var(--auden-muted)]">
                      {new Date(call.start_time).toLocaleString()}
                    </div>
                  </div>
                  <div className="mt-1 text-xs text-[var(--auden-muted)]">{facts.join(' · ')}</div>
                  {call.transcript && <div className="mt-2 line-clamp-2 text-xs text-[var(--auden-secondary)]">{call.transcript}</div>}
                </Link>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
