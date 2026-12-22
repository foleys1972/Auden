'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { ChevronLeftIcon, ChevronRightIcon, MagnifyingGlassIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useCaptureLink } from './useCaptureLink'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type Person = {
  id: number
  display_name: string
  login?: string | null
  extension?: string | null
  active?: boolean
  org_unit_name?: string | null
  last_recorded_at?: string | null
  matched_identity?: string | null
}

type Review = { status?: string | null; overall_risk?: string | null; summary?: string | null } | null

type Interaction = {
  id: number
  media_type: string
  channel?: string | null
  subject?: string | null
  start_time: string
  end_time?: string | null
  duration_ms?: number | null
  direction?: string | null
  local_party?: string | null
  remote_party?: string | null
  counterparty?: string | null
  cli?: string | null
  dialled?: string | null
  trader_name?: string | null
  line_name?: string | null
  line_type?: string | null
  quality_flag?: string | null
  transcript?: string | null
  message_count?: number
  review?: Review
}

type Summary = {
  total: number
  calls: number
  meetings: number
  chats: number
  messages: number
  talkMs: number
  first: string | null
  last: string | null
  counterparties: number
  topCounterparties: { name: string; count: number }[]
  transcribed: number
  flagged: number
}

type DayData = { interactions: Interaction[]; truncated: boolean; summary: Summary }

const MEDIA_COLOR: Record<string, string> = { voice: '#4c6ef5', chat: '#12b886', video: '#fab005' }
const MEDIA_LABEL: Record<string, string> = { voice: 'Call', chat: 'Chat', video: 'Meeting' }
const RISK_COLOR: Record<string, string> = { critical: '#fa5252', high: '#fa5252', medium: '#fd7e14', low: '#40c057' }
const DIRECTION_LABEL: Record<string, string> = { inbound: 'In', outbound: 'Out', internal: 'Internal' }

const field = 'w-full rounded-md border border-[var(--auden-border)] bg-[var(--auden-input)] px-3 py-2 text-sm text-[var(--auden-text)]'

/* ------------------------------------------------------------------ helpers */

function localDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function parseLocalDate(value: string) {
  const [y, m, d] = value.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1)
}

function shiftDate(value: string, days: number) {
  const d = parseLocalDate(value)
  d.setDate(d.getDate() + days)
  return localDate(d)
}

function clock(value?: string | null) {
  return value ? new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—'
}

function talk(ms?: number | null) {
  if (!ms || ms <= 0) return ''
  const s = Math.round(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h) return `${h} h ${m} min`
  if (m) return `${m}:${String(s % 60).padStart(2, '0')}`
  return `${s} s`
}

function gap(ms: number) {
  const m = Math.round(ms / 60000)
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`
}

function other(i: Interaction) {
  if (i.media_type === 'chat') return i.subject || 'Chat'
  return i.counterparty || i.remote_party || i.dialled || i.cli || 'Unknown party'
}

function endOf(i: Interaction) {
  const start = new Date(i.start_time).getTime()
  const end = i.end_time ? new Date(i.end_time).getTime() : start + (i.duration_ms || 0)
  return Math.max(end, start + 1000)
}

function riskOf(i: Interaction) {
  const r = i.review?.overall_risk
  return r && r !== 'low' ? r : null
}

/* ------------------------------------------------------------------ person picker */

function PersonPicker({ onPick }: { onPick: (p: { person?: Person; text?: string }) => void }) {
  const [q, setQ] = useState('')
  const [people, setPeople] = useState<Person[]>([])
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const text = q.trim()
    if (text.length < 2) { setPeople([]); return }
    let stop = false
    setLoading(true)
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch(`${apiBase}/capture/people?q=${encodeURIComponent(text)}`, { cache: 'no-store' })
        if (!res.ok) throw new Error(`Could not search people (${res.status})`)
        const body = await res.json()
        if (!stop) { setPeople(body.people || []); setError(null) }
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Could not search people')
      } finally {
        if (!stop) setLoading(false)
      }
    }, 250)
    return () => { stop = true; clearTimeout(timer) }
  }, [q])

  useEffect(() => {
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [])

  const pick = (p: { person?: Person; text?: string }) => { setOpen(false); setQ(''); onPick(p) }

  return (
    <div ref={box} className="relative w-full max-w-xl">
      <div className="relative">
        <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-2.5 h-5 w-5 text-[var(--auden-muted)]" />
        <input
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true) }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && q.trim().length >= 2) pick(people[0] ? { person: people[0] } : { text: q.trim() })
            if (e.key === 'Escape') setOpen(false)
          }}
          placeholder="Find a person: name, login, extension, phone number or e-mail"
          aria-label="Find a person"
          className={`${field} pl-10`}
        />
      </div>
      {open && q.trim().length >= 2 && (
        <div className="absolute z-20 mt-1 w-full overflow-hidden rounded-md border border-[var(--auden-border)] bg-[var(--auden-surface)] shadow-lg" role="listbox">
          {loading && people.length === 0 && <div className="px-3 py-2 text-sm text-[var(--auden-muted)]">Searching…</div>}
          {error && <div className="px-3 py-2 text-sm text-[var(--auden-danger)]">{error}</div>}
          {people.map((p) => (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => pick({ person: p })}
              className="block w-full border-b border-[var(--auden-border)] px-3 py-2 text-left hover:bg-[var(--auden-hover)]"
            >
              <div className="text-sm font-medium">
                {p.display_name}
                {p.active === false && <span className="ml-2 text-xs text-[var(--auden-muted)]">(left)</span>}
              </div>
              <div className="text-xs text-[var(--auden-muted)]">
                {[p.login, p.extension ? `ext ${p.extension}` : '', p.org_unit_name, p.matched_identity ? `matches ${p.matched_identity}` : '',
                  p.last_recorded_at ? `last recorded ${new Date(p.last_recorded_at).toLocaleDateString()}` : 'no recordings yet'].filter(Boolean).join(' · ')}
              </div>
            </button>
          ))}
          <button
            type="button"
            onClick={() => pick({ text: q.trim() })}
            className="block w-full px-3 py-2 text-left text-sm text-[var(--auden-secondary)] hover:bg-[var(--auden-hover)]"
          >
            Everyone whose calls or chats mention “{q.trim()}” as a party, number or name
          </button>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ summary */

function Tile({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) {
  return (
    <div className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-3">
      <div className="text-xs text-[var(--auden-muted)]">{label}</div>
      <div className="mt-1 text-xl font-semibold" style={color ? { color } : undefined}>{value}</div>
      {sub && <div className="mt-0.5 truncate text-xs text-[var(--auden-muted)]">{sub}</div>}
    </div>
  )
}

function SummaryTiles({ s }: { s: Summary }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <Tile label="Interactions" value={s.total} sub={[s.calls && `${s.calls} calls`, s.meetings && `${s.meetings} meetings`, s.chats && `${s.chats} chats`].filter(Boolean).join(' · ') || 'none'} />
      <Tile label="Time on calls" value={talk(s.talkMs) || '0 s'} sub={`${s.transcribed} transcribed`} />
      <Tile label="Chat messages" value={s.messages} sub={`${s.chats} conversation${s.chats === 1 ? '' : 's'}`} />
      <Tile label="Counterparties" value={s.counterparties} sub={s.topCounterparties.slice(0, 3).map((c) => `${c.name} (${c.count})`).join(', ') || '—'} />
      <Tile label="Active" value={s.first ? `${clock(s.first)} – ${clock(s.last)}` : '—'} sub={s.first && s.last ? `over ${gap(new Date(s.last).getTime() - new Date(s.first).getTime())}` : undefined} />
      <Tile label="Flagged by review" value={s.flagged} color={s.flagged ? RISK_COLOR.high : undefined} sub="medium risk or above" />
    </div>
  )
}

/* ------------------------------------------------------------------ timeline */

function DayStrip({ items, day }: { items: Interaction[]; day: string }) {
  const dayStart = parseLocalDate(day).getTime()
  const minOf = (t: number) => (t - dayStart) / 60000
  // working hours by default; widen to cover anything earlier or later
  const firstMin = Math.min(...items.map((i) => minOf(new Date(i.start_time).getTime())))
  const lastMin = Math.max(...items.map((i) => minOf(endOf(i))))
  const startH = Math.max(0, Math.min(7, Math.floor(firstMin / 60)))
  const endH = Math.min(24, Math.max(19, Math.ceil(lastMin / 60)))
  const span = (endH - startH) * 60
  const laid = items.map((i) => {
    const s = Math.max(minOf(new Date(i.start_time).getTime()), startH * 60)
    const e = Math.min(Math.max(minOf(endOf(i)), s + 1), endH * 60)
    return { i, s, e, lane: 0 }
  })
  const laneEnds: number[] = []
  const minWidthMin = span * 0.006 // keep short calls clickable
  laid.forEach((x) => {
    const lane = laneEnds.findIndex((end) => end <= x.s)
    x.lane = lane < 0 ? laneEnds.length : lane
    laneEnds[x.lane] = Math.max(x.e, x.s + minWidthMin)
  })
  const lanes = Math.max(1, laneEnds.length)
  const hours = Array.from({ length: endH - startH + 1 }, (_, k) => startH + k)
  return (
    <div className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-4">
      <div className="mb-3 flex flex-wrap gap-4 text-xs text-[var(--auden-muted)]">
        {Object.entries(MEDIA_LABEL).map(([k, v]) => <span key={k}><span style={{ color: MEDIA_COLOR[k] }}>■</span> {v}</span>)}
        <span><span className="inline-block h-2.5 w-2.5 rounded-sm border-2" style={{ borderColor: RISK_COLOR.high }} /> Flagged by review</span>
      </div>
      <div className="relative" style={{ height: lanes * 30 + 22 }}>
        {hours.map((h) => (
          <div key={h} className="absolute top-0 bottom-5 border-l border-[var(--auden-border)]" style={{ left: `${((h - startH) * 60 / span) * 100}%` }}>
            <span className="absolute -left-2.5 -bottom-5 text-[10px] text-[var(--auden-muted)]">{String(h).padStart(2, '0')}</span>
          </div>
        ))}
        {laid.map(({ i, s, e, lane }) => {
          const risk = riskOf(i)
          return (
            <Link
              key={i.id}
              href={`/capture/call?id=${i.id}`}
              title={`${clock(i.start_time)} ${MEDIA_LABEL[i.media_type] || i.media_type} · ${other(i)}${i.duration_ms ? ` · ${talk(i.duration_ms)}` : ''}${risk ? ` · ${risk} risk` : ''}`}
              className="absolute flex items-center overflow-hidden rounded px-1 text-[10px] font-medium text-white hover:brightness-110"
              style={{
                left: `${((s - startH * 60) / span) * 100}%`,
                width: `max(6px, ${((e - s) / span) * 100}%)`,
                top: lane * 30,
                height: 24,
                background: MEDIA_COLOR[i.media_type] || MEDIA_COLOR.voice,
                boxShadow: risk ? `0 0 0 2px ${RISK_COLOR[risk]}` : undefined,
              }}
            >
              <span className="truncate">{other(i)}</span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}

function TimelineList({ items }: { items: Interaction[] }) {
  return (
    <ol className="relative mt-4 border-l border-[var(--auden-border)] pl-6">
      {items.map((i, k) => {
        const prev = k > 0 ? items[k - 1] : null
        const quiet = prev ? new Date(i.start_time).getTime() - endOf(prev) : 0
        const risk = riskOf(i)
        const facts = [
          MEDIA_LABEL[i.media_type] || i.media_type,
          i.direction ? DIRECTION_LABEL[i.direction] : '',
          i.media_type === 'chat' ? `${i.message_count || 0} messages` : talk(i.duration_ms),
          i.line_name ? `${i.line_name}${i.line_type ? ` (${i.line_type.toUpperCase()})` : ''}` : '',
          i.cli ? `CLI ${i.cli}` : '',
          i.dialled ? `Dialled ${i.dialled}` : '',
          i.channel || '',
        ].filter(Boolean)
        return (
          <li key={i.id} className="mb-3">
            {quiet >= 60 * 60000 && (
              <div className="-ml-6 mb-3 pl-6 text-xs italic text-[var(--auden-muted)]">Quiet for {gap(quiet)}</div>
            )}
            <span
              className="absolute -left-[7px] mt-1.5 h-3.5 w-3.5 rounded-full border-2 border-[var(--auden-surface)]"
              style={{ background: MEDIA_COLOR[i.media_type] || MEDIA_COLOR.voice }}
              aria-hidden
            />
            <Link
              href={`/capture/call?id=${i.id}`}
              className="block rounded-lg border bg-[var(--auden-surface)] px-4 py-3 hover:bg-[var(--auden-hover)]"
              style={{ borderColor: risk ? RISK_COLOR[risk] : 'var(--auden-border)' }}
            >
              <div className="flex items-baseline justify-between gap-4">
                <div className="text-sm font-medium">
                  <span className="mr-2 tabular-nums text-[var(--auden-muted)]">{clock(i.start_time)}</span>
                  {other(i)}
                </div>
                {risk ? (
                  <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white" style={{ background: RISK_COLOR[risk] }}>{risk} risk</span>
                ) : i.review?.status === 'reviewed' ? (
                  <span className="shrink-0 text-[10px] uppercase text-[var(--auden-muted)]">reviewed</span>
                ) : null}
              </div>
              <div className="mt-1 text-xs text-[var(--auden-muted)]">{facts.join(' · ')}</div>
              {i.review?.summary && <div className="mt-2 text-xs text-[var(--auden-secondary)]">{i.review.summary}</div>}
              {i.transcript && <div className="mt-2 line-clamp-2 text-xs text-[var(--auden-secondary)]">{i.transcript}</div>}
            </Link>
          </li>
        )
      })}
    </ol>
  )
}

/* ------------------------------------------------------------------ table */

type SortKey = 'time' | 'type' | 'other' | 'duration' | 'risk'
const RISK_RANK: Record<string, number> = { critical: 3, high: 2, medium: 1, low: 0 }

function ResultsTable({ items }: { items: Interaction[] }) {
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: 'time', asc: true })
  const rows = useMemo(() => {
    const val = (i: Interaction): string | number => {
      switch (sort.key) {
        case 'type': return i.media_type
        case 'other': return other(i).toLowerCase()
        case 'duration': return i.media_type === 'chat' ? i.message_count || 0 : i.duration_ms || 0
        case 'risk': return RISK_RANK[i.review?.overall_risk || ''] ?? -1
        default: return new Date(i.start_time).getTime()
      }
    }
    return [...items].sort((a, b) => {
      const x = val(a), y = val(b)
      const c = x < y ? -1 : x > y ? 1 : 0
      return sort.asc ? c : -c
    })
  }, [items, sort])
  const th = (key: SortKey | null, label: string) => (
    <th className="whitespace-nowrap px-3 py-2 text-left text-xs font-medium text-[var(--auden-muted)]" aria-sort={key && sort.key === key ? (sort.asc ? 'ascending' : 'descending') : undefined}>
      {key ? (
        <button type="button" onClick={() => setSort((s) => ({ key, asc: s.key === key ? !s.asc : true }))} className="hover:text-[var(--auden-text)]">
          {label}{sort.key === key ? (sort.asc ? ' ▲' : ' ▼') : ''}
        </button>
      ) : label}
    </th>
  )
  return (
    <div className="overflow-x-auto rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)]">
      <table className="w-full text-sm">
        <thead className="border-b border-[var(--auden-border)]">
          <tr>
            {th('time', 'Time')}
            {th('type', 'Type')}
            {th(null, 'Direction')}
            {th('other', 'Counterparty / chat')}
            {th(null, 'Line')}
            {th(null, 'CLI')}
            {th(null, 'Dialled')}
            {th('duration', 'Length')}
            {th('risk', 'Review')}
            {th(null, 'Transcript')}
          </tr>
        </thead>
        <tbody>
          {rows.map((i) => {
            const risk = riskOf(i)
            return (
              <tr key={i.id} className="border-b border-[var(--auden-border)] last:border-b-0 hover:bg-[var(--auden-hover)]">
                <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                  <Link href={`/capture/call?id=${i.id}`} className="text-[var(--auden-active-text)] hover:underline">{clock(i.start_time)}</Link>
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  <span className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ background: MEDIA_COLOR[i.media_type] || MEDIA_COLOR.voice }} />
                  {MEDIA_LABEL[i.media_type] || i.media_type}
                </td>
                <td className="px-3 py-2 text-[var(--auden-secondary)]">{i.direction ? DIRECTION_LABEL[i.direction] || '—' : '—'}</td>
                <td className="max-w-[16rem] truncate px-3 py-2" title={other(i)}>{other(i)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-[var(--auden-secondary)]">{i.line_name || '—'}</td>
                <td className="whitespace-nowrap px-3 py-2 text-[var(--auden-secondary)]">{i.cli || '—'}</td>
                <td className="whitespace-nowrap px-3 py-2 text-[var(--auden-secondary)]">{i.dialled || '—'}</td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums">{i.media_type === 'chat' ? `${i.message_count || 0} msg` : talk(i.duration_ms) || '—'}</td>
                <td className="whitespace-nowrap px-3 py-2">
                  {risk ? <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white" style={{ background: RISK_COLOR[risk] }}>{risk}</span>
                    : <span className="text-xs text-[var(--auden-muted)]">{i.review?.status === 'reviewed' ? 'low' : i.review?.status || '—'}</span>}
                </td>
                <td className="max-w-[28rem] px-3 py-2 text-xs text-[var(--auden-secondary)]"><span className="line-clamp-1">{i.transcript || ''}</span></td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ------------------------------------------------------------------ page */

export default function PersonDay() {
  const { status } = useCaptureLink()
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const traderId = params.get('trader')
  const text = params.get('user') || ''
  const name = params.get('name') || (traderId ? `Person ${traderId}` : text)
  const day = params.get('date') || localDate(new Date())
  const view = params.get('view') === 'table' ? 'table' : 'timeline'
  const [data, setData] = useState<DayData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const chosen = !!traderId || text.length >= 2

  const update = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(params.toString())
    Object.entries(next).forEach(([k, v]) => (v === null || v === '' ? p.delete(k) : p.set(k, v)))
    router.replace(`${pathname}?${p.toString()}`, { scroll: false })
  }

  useEffect(() => {
    if (!chosen || !status?.connected) return
    let stop = false
    setLoading(true)
    setError(null)
    const from = parseLocalDate(day)
    const to = new Date(from)
    to.setDate(to.getDate() + 1)
    to.setMilliseconds(to.getMilliseconds() - 1)
    const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() })
    if (traderId) q.set('traderId', traderId)
    else q.set('user', text)
    ;(async () => {
      try {
        const res = await apiFetch(`${apiBase}/capture/person-day?${q}`, { cache: 'no-store' })
        const body = await res.json()
        if (!res.ok) throw new Error(body.detail || `Could not load the day (${res.status})`)
        if (!stop) setData(body)
      } catch (err: any) {
        if (!stop) { setError(err?.message || 'Could not load the day'); setData(null) }
      } finally {
        if (!stop) setLoading(false)
      }
    })()
    return () => { stop = true }
  }, [chosen, traderId, text, day, status?.connected])

  if (status && !status.connected) {
    return <p className="text-sm text-[var(--auden-muted)]">Connect to Auden Capture under System Settings to look people up.</p>
  }

  const today = localDate(new Date())
  const dayLabel = parseLocalDate(day).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })

  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        {chosen ? (
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--auden-active)] text-sm font-semibold text-[var(--auden-active-text)]">
              {name.slice(0, 1).toUpperCase()}
            </div>
            <div>
              <div className="text-lg font-semibold">{name}</div>
              <div className="text-xs text-[var(--auden-muted)]">{traderId ? 'Recorded person in Auden Capture' : 'Calls and chats naming this party or number'}</div>
            </div>
            <button type="button" onClick={() => update({ trader: null, user: null, name: null })} className="ml-2 rounded p-1 text-[var(--auden-muted)] hover:bg-[var(--auden-hover)]" aria-label="Choose another person">
              <XMarkIcon className="h-5 w-5" />
            </button>
          </div>
        ) : (
          <PersonPicker onPick={({ person, text: t }) => update(person ? { trader: String(person.id), name: person.display_name, user: null } : { user: t || '', name: t || '', trader: null })} />
        )}
        {chosen && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => update({ date: shiftDate(day, -1) })} className="rounded-md border border-[var(--auden-border)] p-2 hover:bg-[var(--auden-hover)]" aria-label="Previous day">
              <ChevronLeftIcon className="h-4 w-4" />
            </button>
            <input type="date" value={day} max={today} onChange={(e) => e.target.value && update({ date: e.target.value })} className={`${field} w-auto`} aria-label="Day" />
            <button type="button" onClick={() => update({ date: shiftDate(day, 1) })} disabled={day >= today} className="rounded-md border border-[var(--auden-border)] p-2 hover:bg-[var(--auden-hover)] disabled:opacity-40" aria-label="Next day">
              <ChevronRightIcon className="h-4 w-4" />
            </button>
            {day !== today && <button type="button" onClick={() => update({ date: null })} className="rounded-md px-2 py-1 text-sm text-[var(--auden-icon)] hover:underline">Today</button>}
            <div className="ml-2 flex rounded-md border border-[var(--auden-border)] p-0.5">
              {(['timeline', 'table'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => update({ view: mode === 'timeline' ? null : mode })}
                  className="rounded px-3 py-1 text-xs font-medium"
                  aria-pressed={view === mode}
                  style={{ background: view === mode ? 'var(--auden-active)' : 'transparent', color: view === mode ? 'var(--auden-active-text)' : 'var(--auden-muted)' }}
                >
                  {mode === 'timeline' ? 'Timeline' : 'Table'}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {!chosen && (
        <p className="text-sm text-[var(--auden-muted)]">
          Choose a person to see every call, meeting and chat of their day, as a timeline or a table. Look-ups are recorded in the audit log.
        </p>
      )}

      {chosen && (
        <>
          <h2 className="text-base font-semibold">{dayLabel}</h2>
          {error && <p className="text-sm text-[var(--auden-danger)]">{error}</p>}
          {loading && !data && <p className="text-sm text-[var(--auden-muted)]">Loading the day…</p>}
          {data && (
            <div className={loading ? 'opacity-60 transition-opacity' : undefined}>
              <SummaryTiles s={data.summary} />
              {data.truncated && (
                <p className="mt-3 text-sm text-[var(--auden-danger)]">Showing the first {data.interactions.length.toLocaleString()} interactions of this day.</p>
              )}
              {data.interactions.length === 0 ? (
                <p className="mt-4 text-sm text-[var(--auden-muted)]">No calls, meetings or chats recorded for {name} on this day.</p>
              ) : view === 'timeline' ? (
                <div className="mt-4">
                  <DayStrip items={data.interactions} day={day} />
                  <TimelineList items={data.interactions} />
                </div>
              ) : (
                <div className="mt-4"><ResultsTable items={data.interactions} /></div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}
