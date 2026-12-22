'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import Link from 'next/link'
import { ArrowPathIcon, ArrowTopRightOnSquareIcon, PauseIcon, PlayIcon } from '@heroicons/react/24/outline'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type AlertItem = {
  id: string
  alert_type: string
  severity: string
  job_type?: string | null
  monitoring_job_id?: string | null
  monitoring_job_name?: string | null
  filename?: string | null
  source_uri?: string | null
  source_type?: string | null
  source_id?: string | null
  acknowledged: boolean
  acknowledged_at?: string | null
  acknowledged_by?: string | null
  notes?: string | null
  case_id?: string | null
  created_at: string
  speech_percentage?: number | null
  snr_dB?: number | null
  sti_intelligibility?: number | null
}

type CaseItem = {
  id: string
  title: string
  status: string
  legal_hold: boolean
  created_at: string
}

type RagStatus = 'red' | 'amber' | 'green'
type Risk = 'high' | 'medium' | 'low'
type Queue = 'open' | 'high' | 'medium' | 'low' | 'done'

function _asRag(a: AlertItem): RagStatus {
  const v = String(a?.severity || '').toLowerCase()
  if (v === 'red' || v === 'amber' || v === 'green') return v as RagStatus
  if (v === 'critical' || v === 'high') return 'red'
  if (v === 'medium') return 'amber'
  return 'green'
}

function _ragMeaning(a: AlertItem): string {
  const isQa = a?.job_type === 'QA' || a?.source_type === 'qa_report' || a?.alert_type === 'qa_fail'
  const rag = _asRag(a)
  if (!isQa) return rag === 'red' ? 'Needs review' : rag === 'green' ? 'Low risk' : 'Review recommended'
  if (rag === 'green') return 'Speech detected'
  if (rag === 'red') return 'No speech detected'
  return 'Not sure'
}

function riskOf(a: AlertItem): Risk {
  const rag = _asRag(a)
  return rag === 'red' ? 'high' : rag === 'amber' ? 'medium' : 'low'
}

function findingOf(a: AlertItem): string {
  const notes = String(a.notes || '').trim()
  if (notes && !notes.startsWith('{')) return notes
  return _ragMeaning(a)
}

function when(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

/** A call held in Auden Capture: a review alert, or a review that failed (its source_id is still the Capture recording). */
function isCaptureCall(a: AlertItem): boolean {
  return a.source_type === 'capture_recording' || a.source_type === 'capture_review_error'
}

function callHref(a: AlertItem): string | null {
  if (!a.source_id) return null
  const id = encodeURIComponent(a.source_id)
  return isCaptureCall(a) ? `/capture/call?id=${id}` : `/call?id=${id}`
}

type Line = {
  start_ms: number
  end_ms: number
  text: string
  stream_label?: string | null
  speaker?: string | null
}

type ChatLine = {
  sender?: string | null
  at?: string | null
  text: string
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function sideOf(line: Line): { role: 'tx' | 'rx' | 'other'; color: string } {
  const stream = String(line.stream_label || '')
  const speaker = String(line.speaker || '').trim()
  const tx = stream === '1' || /^(local|tx|trader)$/i.test(speaker) || /^SPEAKER_0+$/i.test(speaker)
  if (tx) return { role: 'tx', color: '#4c6ef5' }
  if (stream === '2' || /^(remote|rx|counterparty)$/i.test(speaker) || /^SPEAKER_0*1$/i.test(speaker) || stream) {
    return { role: 'rx', color: '#12b886' }
  }
  return { role: 'other', color: 'var(--auden-secondary)' }
}

function audioPath(a: AlertItem): string {
  if (isCaptureCall(a) && a.source_id) {
    return `${apiBase}/capture/recordings/${encodeURIComponent(a.source_id)}/audio`
  }
  return `${apiBase}/alerts/${encodeURIComponent(a.id)}/audio`
}

const RISK_STYLE: Record<Risk, { label: string; color: string; bg: string }> = {
  high: { label: 'High', color: '#ff8787', bg: 'rgba(250, 82, 82, 0.16)' },
  medium: { label: 'Medium', color: '#ffd43b', bg: 'rgba(250, 176, 5, 0.16)' },
  low: { label: 'Low', color: '#8ce99a', bg: 'rgba(64, 192, 87, 0.16)' },
}

function RiskMark({ risk }: { risk: Risk }) {
  const s = RISK_STYLE[risk]
  return (
    <span className="inline-flex h-6 min-w-[4.5rem] items-center justify-center rounded px-2 text-xs font-semibold" style={{ color: s.color, background: s.bg }}>
      {s.label}
    </span>
  )
}

async function fetchAlerts(): Promise<AlertItem[]> {
  const res = await apiFetch(`${apiBase}/alerts?job_type=Surveillance`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load alerts (${res.status})`)
  return res.json()
}

async function fetchCases(): Promise<CaseItem[]> {
  const res = await apiFetch(`${apiBase}/cases`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load cases (${res.status})`)
  return res.json()
}

async function acknowledgeAlert(alertId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}/acknowledge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (!res.ok) throw new Error(`Failed to acknowledge (${res.status})`)
}

async function unacknowledgeAlert(alertId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}/unacknowledge`, { method: 'POST' })
  if (!res.ok) throw new Error(`Failed to unacknowledge (${res.status})`)
}

async function createCaseFromAlert(alertId: string): Promise<{ case_id?: string | null }> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}/assign-case`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'new' }),
  })
  if (!res.ok) throw new Error(`Failed to create case (${res.status})`)
  return res.json()
}

async function assignAlertToExistingCase(alertId: string, caseId: string): Promise<{ case_id?: string | null }> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}/assign-case`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'existing', case_id: caseId }),
  })
  if (!res.ok) throw new Error(`Failed to assign to case (${res.status})`)
  return res.json()
}

async function deleteAlert(alertId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete alert (${res.status})`)
}

type Player = { seek: (seconds: number) => void }

function ReviewAudio({ alert, audioRef, onTime, trader, other }: {
  alert: AlertItem
  audioRef: MutableRefObject<Player | null>
  onTime: (seconds: number) => void
  trader: string
  other: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const wave = useRef<import('wavesurfer.js').default | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [total, setTotal] = useState(0)
  const [channels, setChannels] = useState(2)

  useEffect(() => {
    const el = box.current
    if (!el) return
    let stop = false
    let objectUrl = ''
    let instance: import('wavesurfer.js').default | null = null
    setReady(false)
    setError(null)
    setPlaying(false)
    setTime(0)
    setTotal(0)
    ;(async () => {
      try {
        const { default: WaveSurfer } = await import('wavesurfer.js')
        if (stop) return
        const res = await apiFetch(audioPath(alert))
        if (!res.ok) throw new Error(res.status === 404 ? 'No audio on this alert' : `Could not play this recording (${res.status})`)
        const blob = await res.blob()
        objectUrl = URL.createObjectURL(blob)
        if (stop) {
          URL.revokeObjectURL(objectUrl)
          return
        }
        instance = WaveSurfer.create({
          container: el,
          height: 48,
          normalize: true,
          cursorColor: '#fa5252',
          cursorWidth: 1,
          splitChannels: [
            { waveColor: '#748ffc', progressColor: '#364fc7' },
            { waveColor: '#63e6be', progressColor: '#087f5b' },
          ],
        })
        if (stop) {
          instance.destroy()
          URL.revokeObjectURL(objectUrl)
          return
        }
        const player = instance
        wave.current = player
        audioRef.current = {
          seek: (seconds: number) => {
            player.setTime(Math.max(0, seconds))
            player.play().catch(() => { /* the play button still works */ })
          },
        }
        player.on('ready', (duration) => {
          setTotal(duration)
          setChannels(player.getDecodedData()?.numberOfChannels || 1)
          setReady(true)
        })
        player.on('timeupdate', (t) => { setTime(t); onTime(t) })
        player.on('play', () => setPlaying(true))
        player.on('pause', () => setPlaying(false))
        player.on('finish', () => setPlaying(false))
        player.on('error', (e) => { if (!stop) setError(String(e || 'Could not play this recording')) })
        await player.load(objectUrl)
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Could not play this recording')
      }
    })()
    return () => {
      stop = true
      wave.current = null
      audioRef.current = null
      instance?.destroy()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [alert.id])

  return (
    <div>
      {error && <p className="text-sm" style={{ color: 'var(--auden-danger)' }}>{error}</p>}
      <div ref={box} className="w-full" style={{ minHeight: ready ? undefined : 96 }} />
      {!ready && !error && <p className="mt-1 text-sm" style={{ color: 'var(--auden-muted)' }}>Loading audio…</p>}
      <div className="mt-2 flex items-center gap-3">
        <button
          type="button"
          className="inline-flex h-8 w-8 items-center justify-center rounded-full text-white disabled:opacity-40"
          style={{ background: '#4c6ef5' }}
          disabled={!ready}
          aria-label={playing ? 'Pause' : 'Play'}
          onClick={() => wave.current?.playPause()}
        >
          {playing ? <PauseIcon className="h-4 w-4" /> : <PlayIcon className="h-4 w-4" />}
        </button>
        <span className="font-mono text-xs" style={{ color: 'var(--auden-muted)' }}>{clock(time * 1000)} / {clock(total * 1000)}</span>
      </div>
      {ready && (
        <p className="mt-1 text-xs" style={{ color: 'var(--auden-muted)' }}>
          {channels < 2 ? (
            'Both sides mixed'
          ) : (
            <>
              <span style={{ color: '#748ffc' }}>■</span> {trader}
              <span className="mx-2">·</span>
              <span style={{ color: '#63e6be' }}>■</span> {other}
            </>
          )}
        </p>
      )}
    </div>
  )
}

const fieldStyle = {
  background: 'var(--auden-input)',
  borderColor: 'var(--auden-border)',
  color: 'var(--auden-text)',
}

export default function SurveillanceDashboardPage() {
  const [q, setQ] = useState('')
  const [queue, setQueue] = useState<Queue>('open')
  const [items, setItems] = useState<AlertItem[]>([])
  const [cases, setCases] = useState<CaseItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [closing, setClosing] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const allBox = useRef<HTMLInputElement>(null)

  async function reload() {
    setLoading(true)
    setError(null)
    try {
      const [alerts, caseRows] = await Promise.all([fetchAlerts(), fetchCases()])
      const surveillance = (alerts || []).filter((x) => String(x?.job_type || '').trim().toUpperCase() === 'SURVEILLANCE')
      surveillance.sort((a, b) => {
        const rank = { high: 0, medium: 1, low: 2 }
        const byRisk = rank[riskOf(a)] - rank[riskOf(b)]
        if (byRisk !== 0) return byRisk
        return String(b.created_at).localeCompare(String(a.created_at))
      })
      setItems(surveillance)
      setCases(caseRows)
    } catch (e: any) {
      setError(e?.message || 'Failed to load the surveillance queue')
      setItems([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    reload()
  }, [])

  function tell(message: string) {
    setNotice(message)
    window.setTimeout(() => setNotice((cur) => (cur === message ? null : cur)), 2500)
  }

  function settle(id: string, patch: Partial<AlertItem> | null) {
    const index = visible.findIndex((a) => a.id === id)
    const neighbor = visible[index + 1] || visible[index - 1] || null
    const leaves = patch === null
      || (patch.acknowledged === true && queue !== 'done')
      || (patch.acknowledged === false && queue === 'done')
    const top = listRef.current?.scrollTop ?? 0
    if (patch === null) setItems((cur) => cur.filter((a) => a.id !== id))
    else setItems((cur) => cur.map((a) => (a.id === id ? { ...a, ...patch } : a)))
    if (patch === null || leaves) {
      setPicked((cur) => {
        if (!cur.has(id)) return cur
        const next = new Set(cur)
        next.delete(id)
        return next
      })
    }
    if (leaves) setSelectedId(neighbor?.id ?? null)
    requestAnimationFrame(() => {
      if (listRef.current) listRef.current.scrollTop = top
    })
  }

  async function refreshCases() {
    try {
      setCases(await fetchCases())
    } catch {
      // The queue stays as it is. The new case appears on the next refresh.
    }
  }

  const counts = useMemo(() => {
    const open = items.filter((a) => !a.acknowledged)
    return {
      open: open.length,
      high: open.filter((a) => riskOf(a) === 'high').length,
      medium: open.filter((a) => riskOf(a) === 'medium').length,
      low: open.filter((a) => riskOf(a) === 'low').length,
      done: items.filter((a) => a.acknowledged).length,
    }
  }, [items])

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return items.filter((a) => {
      if (queue === 'done' ? !a.acknowledged : a.acknowledged) return false
      if (queue === 'high' || queue === 'medium' || queue === 'low') {
        if (riskOf(a) !== queue) return false
      }
      if (!needle) return true
      const hay = `${a.filename || ''} ${findingOf(a)} ${a.monitoring_job_name || ''}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [items, q, queue])

  const selected = visible.find((a) => a.id === selectedId) || visible[0] || null
  const pickedIds = visible.filter((a) => picked.has(a.id)).map((a) => a.id)
  const allPicked = visible.length > 0 && pickedIds.length === visible.length

  useEffect(() => {
    if (allBox.current) allBox.current.indeterminate = pickedIds.length > 0 && !allPicked
  }, [pickedIds.length, allPicked])

  function togglePick(id: string) {
    setPicked((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function closePicked() {
    const ids = pickedIds
    if (!ids.length || closing) return
    const reopen = queue === 'done'
    const done = new Set<string>()
    setClosing(true)
    const results = await Promise.allSettled(ids.map(async (id) => {
      if (reopen) await unacknowledgeAlert(id)
      else await acknowledgeAlert(id)
      done.add(id)
    }))
    const top = listRef.current?.scrollTop ?? 0
    setItems((cur) => cur.map((a) => (done.has(a.id) ? { ...a, acknowledged: !reopen } : a)))
    setPicked((cur) => {
      const next = new Set(cur)
      done.forEach((id) => next.delete(id))
      return next
    })
    if (selectedId && done.has(selectedId)) {
      const index = visible.findIndex((a) => a.id === selectedId)
      const neighbor = visible.slice(index + 1).find((a) => !done.has(a.id))
        || [...visible.slice(0, index)].reverse().find((a) => !done.has(a.id))
      setSelectedId(neighbor?.id ?? null)
    }
    const failed = results.filter((r) => r.status === 'rejected').length
    tell(failed
      ? `${reopen ? 'Reopened' : 'Acknowledged'} ${done.size}. ${failed} could not be updated.`
      : `${reopen ? 'Reopened' : 'Acknowledged'} ${done.size}`)
    setClosing(false)
    requestAnimationFrame(() => {
      if (listRef.current) listRef.current.scrollTop = top
    })
  }

  const chips: { id: Queue; label: string; count: number }[] = [
    { id: 'open', label: 'Open', count: counts.open },
    { id: 'high', label: 'High', count: counts.high },
    { id: 'medium', label: 'Medium', count: counts.medium },
    { id: 'low', label: 'Low', count: counts.low },
    { id: 'done', label: 'Closed', count: counts.done },
  ]

  return (
    <main className="-m-6 flex h-screen min-w-0">
      <section className="flex h-full w-[28rem] shrink-0 flex-col overflow-hidden border-r" style={{ background: 'var(--auden-surface)', borderColor: 'var(--auden-border)' }}>
        <div className="flex items-center justify-between gap-3 border-b px-3 py-3" style={{ borderColor: 'var(--auden-border)' }}>
          <h1 className="text-base font-semibold" style={{ color: 'var(--auden-text)' }}>Surveillance</h1>
          <button
            type="button"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-xs"
            style={fieldStyle}
            onClick={reload}
            disabled={loading}
          >
            <ArrowPathIcon className="h-3.5 w-3.5" />
            {loading ? 'Loading' : 'Refresh'}
          </button>
        </div>
        <div className="grid grid-cols-5 gap-1 border-b px-2 py-2" style={{ borderColor: 'var(--auden-border)' }}>
          {chips.map((chip) => {
            const on = queue === chip.id
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => { setQueue(chip.id); setPicked(new Set()) }}
                className="rounded px-1 py-1.5 text-center"
                style={{
                  background: on ? 'var(--auden-active)' : 'transparent',
                  color: on ? 'var(--auden-active-text)' : 'var(--auden-muted)',
                }}
              >
                <span className="block text-[10px] font-semibold uppercase tracking-wide">{chip.label}</span>
                <span className="block text-sm font-semibold leading-tight" style={{ color: 'var(--auden-text)' }}>{loading ? '…' : chip.count}</span>
              </button>
            )
          })}
        </div>
        <div className="border-b px-2 py-2" style={{ borderColor: 'var(--auden-border)' }}>
          <label className="sr-only" htmlFor="surveillance-search">Search the queue</label>
          <input
            id="surveillance-search"
            className="h-8 w-full rounded-md border px-2 text-sm"
            style={fieldStyle}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search person, finding or source"
          />
        </div>
        {error && <p className="px-3 py-2 text-xs" style={{ color: 'var(--auden-danger)' }}>{error}</p>}
        {notice && <p className="px-3 py-2 text-xs" style={{ color: 'var(--auden-secondary)' }}>{notice}</p>}
        {pickedIds.length > 0 && (
          <div className="flex items-center justify-between gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--auden-border)', background: 'var(--auden-active)' }}>
            <span className="text-xs font-medium" style={{ color: 'var(--auden-active-text)' }}>{pickedIds.length} selected</span>
            <span className="flex items-center gap-2">
              <button
                type="button"
                className="h-7 rounded-md px-2 text-xs font-medium text-white disabled:opacity-50"
                style={{ background: '#4c6ef5' }}
                disabled={closing}
                onClick={closePicked}
              >
                {closing ? 'Saving…' : queue === 'done' ? `Reopen ${pickedIds.length}` : `Acknowledge ${pickedIds.length}`}
              </button>
              <button
                type="button"
                className="h-7 text-xs"
                style={{ color: 'var(--auden-secondary)' }}
                onClick={() => setPicked(new Set())}
              >
                Clear
              </button>
            </span>
          </div>
        )}
        <div className="grid grid-cols-[1.25rem_4.5rem_minmax(0,1fr)_5.25rem] items-center gap-2 border-b px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide" style={{ borderColor: 'var(--auden-border)', color: 'var(--auden-muted)' }}>
          <input
            ref={allBox}
            type="checkbox"
            className="h-3.5 w-3.5"
            style={{ accentColor: '#4c6ef5' }}
            checked={allPicked}
            disabled={visible.length === 0}
            aria-label="Select all alerts in this queue"
            onChange={() => setPicked(allPicked ? new Set() : new Set(visible.map((a) => a.id)))}
          />
          <span>Risk</span>
          <span>Alert</span>
          <span className="text-right">When</span>
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
          {visible.length === 0 && !loading ? (
            <p className="px-3 py-8 text-sm" style={{ color: 'var(--auden-muted)' }}>Nothing in this queue.</p>
          ) : (
            <ul>
              {visible.map((a) => {
                const on = selected?.id === a.id
                return (
                  <li
                    key={a.id}
                    className="grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-2 border-b px-3 py-2"
                    style={{
                      borderColor: 'var(--auden-border)',
                      background: on ? 'var(--auden-active)' : 'transparent',
                    }}
                  >
                    <input
                      type="checkbox"
                      className="mt-1 h-3.5 w-3.5"
                      style={{ accentColor: '#4c6ef5' }}
                      checked={picked.has(a.id)}
                      aria-label={`Select ${a.filename || 'alert'}`}
                      onChange={() => togglePick(a.id)}
                    />
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.id)}
                      className="grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)_5.25rem] items-start gap-2 text-left"
                    >
                      <RiskMark risk={riskOf(a)} />
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium" style={{ color: 'var(--auden-text)' }}>{a.filename || 'Untitled alert'}</span>
                        <span className="mt-0.5 block truncate text-xs" style={{ color: 'var(--auden-muted)' }}>{findingOf(a)}</span>
                      </span>
                      <span className="text-right text-xs" style={{ color: 'var(--auden-muted)' }}>{when(a.created_at)}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </section>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--auden-body)' }}>
        {!selected ? (
          <p className="p-6 text-sm" style={{ color: 'var(--auden-muted)' }}>Select an alert to review it.</p>
        ) : (
          <ReviewPane
            alert={selected}
            cases={cases}
            onTell={tell}
            onSettle={settle}
            onCases={refreshCases}
          />
        )}
      </section>
    </main>
  )
}

function ReviewPane({ alert, cases, onTell, onSettle, onCases }: {
  alert: AlertItem
  cases: CaseItem[]
  onTell: (message: string) => void
  onSettle: (id: string, patch: Partial<AlertItem> | null) => void
  onCases: () => Promise<void>
}) {
  const href = callHref(alert)
  const audioRef = useRef<Player | null>(null)
  const [now, setNow] = useState(0)
  const [lines, setLines] = useState<Line[]>([])
  const [parties, setParties] = useState({ trader: 'Trader', other: 'Other party' })
  const [messages, setMessages] = useState<ChatLine[]>([])
  const [transcriptError, setTranscriptError] = useState<string | null>(null)
  const [transcriptLoading, setTranscriptLoading] = useState(false)

  useEffect(() => {
    let stop = false
    setNow(0)
    setLines([])
    setParties({ trader: alert.filename || 'Trader', other: 'Other party' })
    setMessages([])
    setTranscriptError(null)
    if (!alert.source_id) {
      setTranscriptLoading(false)
      return
    }
    setTranscriptLoading(true)
    ;(async () => {
      try {
        if (isCaptureCall(alert)) {
          const res = await apiFetch(`${apiBase}/capture/recordings/${encodeURIComponent(alert.source_id || '')}`, { cache: 'no-store' })
          const body = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(typeof body?.detail === 'string' ? body.detail : 'Could not load the transcript')
          if (stop) return
          setLines(Array.isArray(body.transcript) ? body.transcript : [])
          setParties({
            trader: String(body.trader_name || body.local_party || alert.filename || 'Trader').trim() || 'Trader',
            other: 'Other party',
          })
          setMessages(Array.isArray(body.messages) ? body.messages.map((m: { sender_name?: string | null; sent_at?: string | null; body?: string | null; event?: string | null }) => ({
            sender: m.sender_name,
            at: m.sent_at,
            text: m.body || m.event || '',
          })) : [])
        } else {
          const res = await apiFetch(`${apiBase}/calls/${encodeURIComponent(alert.source_id || '')}`, { cache: 'no-store' })
          if (!res.ok) throw new Error('Could not load the transcript')
          const body = await res.json()
          if (stop) return
          const segments = Array.isArray(body.segments) ? body.segments : []
          setLines(segments.map((s: { start?: number; end?: number; text?: string; speaker_label?: string | null }) => ({
            start_ms: Math.round(Number(s.start || 0) * 1000),
            end_ms: Math.round(Number(s.end || 0) * 1000),
            text: String(s.text || ''),
            speaker: s.speaker_label || null,
          })))
        }
      } catch (err: any) {
        if (!stop) setTranscriptError(err?.message || 'Could not load the transcript')
      } finally {
        if (!stop) setTranscriptLoading(false)
      }
    })()
    return () => { stop = true }
  }, [alert.id, alert.source_id, alert.source_type])

  const act = async (work: () => Promise<Partial<AlertItem> | null>, ok: string, refreshCases = false) => {
    try {
      const patch = await work()
      onTell(ok)
      onSettle(alert.id, patch)
      if (refreshCases) await onCases()
    } catch (err: any) {
      onTell(err?.message || 'That did not work')
    }
  }

  const seek = (ms: number) => {
    audioRef.current?.seek(ms / 1000)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b px-5 py-3" style={{ borderColor: 'var(--auden-border)' }}>
        <div className="flex items-start justify-between gap-3">
          <h2 className="min-w-0 truncate text-base font-semibold" style={{ color: 'var(--auden-text)' }}>{alert.filename || 'Untitled alert'}</h2>
          <RiskMark risk={riskOf(alert)} />
        </div>
        <p className="mt-1 text-xs" style={{ color: 'var(--auden-muted)' }}>
          {when(alert.created_at)}
          {alert.acknowledged ? ` · Closed${alert.acknowledged_by ? ` by ${alert.acknowledged_by}` : ''}` : ' · Open'}
          {alert.case_id ? ' · In a case' : ''}
        </p>
        <p className="mt-2 text-sm leading-6" style={{ color: 'var(--auden-secondary)' }}>{findingOf(alert)}</p>
        <div className="mt-3">
          <ReviewAudio alert={alert} audioRef={audioRef} onTime={setNow} trader={parties.trader} other={parties.other} />
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 border-b px-5 py-2" style={{ borderColor: 'var(--auden-border)' }}>
        <p className="min-w-0 truncate text-xs" style={{ color: 'var(--auden-muted)' }}>
          <span className="font-semibold" style={{ color: '#4c6ef5' }}>{parties.trader}</span>
          <span className="mx-2">·</span>
          <span className="font-semibold" style={{ color: '#12b886' }}>{parties.other}</span>
        </p>
        {href && (
          <Link href={href} className="inline-flex items-center gap-1 text-xs font-medium" style={{ color: 'var(--auden-icon)' }}>
            Open the call
            <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" />
          </Link>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {transcriptLoading && <p className="px-2 py-3 text-sm" style={{ color: 'var(--auden-muted)' }}>Loading transcript…</p>}
        {transcriptError && <p className="px-2 py-3 text-sm" style={{ color: 'var(--auden-danger)' }}>{transcriptError}</p>}
        {!transcriptLoading && !transcriptError && messages.length > 0 && lines.length === 0 && (
          <ul>
            {messages.map((message, index) => (
              <li key={index} className="grid grid-cols-[9rem_minmax(0,1fr)] gap-3 px-2 py-1.5">
                <span className="truncate text-sm font-semibold" style={{ color: 'var(--auden-secondary)' }}>{message.sender || 'Unknown'}</span>
                <span className="text-sm leading-6" style={{ color: 'var(--auden-text)' }}>{message.text}</span>
              </li>
            ))}
          </ul>
        )}
        {!transcriptLoading && !transcriptError && lines.length === 0 && messages.length === 0 && (
          <p className="px-2 py-3 text-sm" style={{ color: 'var(--auden-muted)' }}>No transcript on this call yet.</p>
        )}
        {lines.length > 0 && (
          <ul>
            {lines.map((line, index) => {
              const side = sideOf(line)
              const active = now * 1000 >= line.start_ms && now * 1000 < line.end_ms
              return (
                <li key={index}>
                  <button
                    type="button"
                    onClick={() => seek(line.start_ms)}
                    className="grid w-full grid-cols-[3.25rem_11rem_minmax(0,1fr)] items-start gap-3 rounded px-2 py-1.5 text-left"
                    style={{ background: active ? 'var(--auden-active)' : 'transparent' }}
                  >
                    <span className="font-mono text-xs leading-6" style={{ color: 'var(--auden-muted)' }}>{clock(line.start_ms)}</span>
                    <span className="truncate text-sm font-semibold leading-6" style={{ color: side.color }} title={side.role === 'tx' ? parties.trader : side.role === 'rx' ? parties.other : (line.speaker || '')}>
                      {side.role === 'tx' ? parties.trader : side.role === 'rx' ? parties.other : (line.speaker || '—')}
                    </span>
                    <span className="text-sm leading-6" style={{ color: 'var(--auden-text)' }}>{line.text}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--auden-border)', background: 'var(--auden-surface)' }}>
        <button
          type="button"
          className="h-9 rounded-md border px-3 text-sm"
          style={fieldStyle}
          onClick={() => act(
            async () => {
              if (alert.acknowledged) await unacknowledgeAlert(alert.id)
              else await acknowledgeAlert(alert.id)
              return { acknowledged: !alert.acknowledged }
            },
            alert.acknowledged ? 'Returned to the open queue' : 'Closed',
          )}
        >
          {alert.acknowledged ? 'Reopen' : 'Close'}
        </button>
        <button
          type="button"
          className="h-9 rounded-md border px-3 text-sm"
          style={fieldStyle}
          onClick={() => act(async () => {
            const saved = await createCaseFromAlert(alert.id)
            return { case_id: saved.case_id || alert.case_id }
          }, 'Case opened', true)}
        >
          Open a case
        </button>
        {alert.case_id && alert.source_type === 'capture_recording' && alert.source_id && (
          <button
            type="button"
            className="h-9 rounded-md border px-3 text-sm"
            style={fieldStyle}
            onClick={() => act(async () => {
              const res = await apiFetch(`${apiBase}/capture/preserve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  recordingIds: [Number(alert.source_id)],
                  caseRef: `review:${alert.case_id}`,
                  name: alert.filename || 'Auden Oversight case',
                }),
              })
              const body = await res.json().catch(() => ({}))
              if (!res.ok) throw new Error(typeof body?.detail === 'string' ? body.detail : 'Could not keep this call')
              if (Array.isArray(body.purged) && body.purged.length) throw new Error('This call was already deleted from the archive')
              if (!Array.isArray(body.preserved) || body.preserved.length === 0) throw new Error('Auden Capture did not keep this call')
              return {}
            }, 'Kept in the archive')}
          >
            Keep in the archive
          </button>
        )}
        <select
          className="h-9 rounded-md border px-2 text-sm"
          style={fieldStyle}
          value=""
          aria-label="Add to an existing case"
          onChange={(e) => {
            const id = e.target.value
            if (!id) return
            act(async () => {
              const saved = await assignAlertToExistingCase(alert.id, id)
              return { case_id: saved.case_id || id }
            }, 'Added to the case')
          }}
        >
          <option value="">Add to an existing case</option>
          {cases.map((c) => (
            <option key={c.id} value={c.id}>{c.title}</option>
          ))}
        </select>
        <button
          type="button"
          className="h-9 text-sm"
          style={{ color: 'var(--auden-danger)' }}
          onClick={() => {
            if (!window.confirm('Remove this alert from the queue? The recording stays in the archive.')) return
            act(async () => { await deleteAlert(alert.id); return null }, 'Alert removed')
          }}
        >
          Remove alert
        </button>
      </div>
    </div>
  )
}
