
'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'
import { format } from 'date-fns'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type RagStatus = 'red' | 'amber' | 'green'
type Priority = 'high' | 'medium' | 'low'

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

  speech_verified?: string | null
  quality_rating?: string | null
  system_quality_rating?: string | null
}

interface DailySummary {
  date: string
  total: number
  red: number
  amber: number
  green: number
}

async function fetchQaAlerts(params: { day: string; acknowledged?: string }): Promise<AlertItem[]> {
  const qs = new URLSearchParams({ job_type: 'QA' })
  if (params.acknowledged) qs.set('acknowledged', params.acknowledged)
  // Best-effort filter by day on the client (backend alerts endpoint is not day-filtered)
  const res = await apiFetch(`${apiBase}/alerts?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load QA alerts (${res.status})`)
  const items = (await res.json()) as AlertItem[]
  const dayPrefix = String(params.day || '')
  return (items || []).filter((a) => !dayPrefix || String(a.created_at || '').startsWith(dayPrefix))
}

async function acknowledgeAlert(alertId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}/acknowledge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (!res.ok) throw new Error(`Failed to acknowledge (${res.status})`)
}

async function acknowledgeQaAlert(alertId: string, params: { speech_verified?: string; quality_rating?: string }): Promise<void> {
  const res = await apiFetch(`${apiBase}/alerts/${encodeURIComponent(alertId)}/acknowledge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ speech_verified: params.speech_verified, quality_rating: params.quality_rating }),
  })
  if (!res.ok) throw new Error(`Failed to acknowledge (${res.status})`)
}

async function recomputeQaReport(reportId: string): Promise<QAReportDetail> {
  const res = await apiFetch(`${apiBase}/assurance/reports/${encodeURIComponent(reportId)}/recompute`, {
    method: 'POST',
  })
  if (!res.ok) {
    let msg = ''
    try {
      const data = await res.json()
      msg = String((data as any)?.detail || (data as any)?.message || '')
    } catch {
      // ignore JSON parse error
    }
    if (!msg) {
      try {
        msg = await res.text()
      } catch {
        // ignore text read error
      }
    }
    throw new Error((msg || '').trim() ? String(msg).trim() : `Failed to recompute QA (${res.status})`)
  }
  return (await res.json()) as QAReportDetail
}

async function purgeAlertsForQaReport(reportId: string): Promise<number> {
  const res = await apiFetch(`${apiBase}/alerts/purge-by-source`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_type: 'qa_report', source_id: reportId, job_type: 'QA' }),
  })
  if (!res.ok) {
    let msg = ''
    try {
      const ct = res.headers.get('content-type') || ''
      if (ct.includes('application/json')) {
        const j = await res.json()
        msg = j?.detail || j?.message || JSON.stringify(j)
      } else {
        msg = await res.text()
      }
    } catch {
      // ignore parse error
    }
    throw new Error((msg || '').trim() ? String(msg).trim() : `Failed to delete alert (${res.status})`)
  }
  const payload = (await res.json()) as any
  return typeof payload?.deleted === 'number' ? payload.deleted : 0
}

interface QAReportItem {
  id: string
  filename: string
  source_uri: string | null
  monitoring_job_id?: string | null
  monitoring_job_name?: string | null
  assurance_pass: boolean
  rag_status: RagStatus
  priority: Priority
  fail_reasons: string[]
  created_at: string | null
  report: Record<string, any>
}

type QAReportDetail = {
  id: string
  filename: string
  source_uri: string | null
  monitoring_job_id?: string | null
  assurance_pass: boolean
  rag_status: RagStatus
  priority: Priority
  fail_reasons: string[]
  created_at: string | null
  report: Record<string, any>
}

function MappedMetadataInline({ report }: { report: Record<string, any> }) {
  const mapped = report?.mapped_metadata
  if (!mapped || typeof mapped !== 'object') return null

  const entries = Object.entries(mapped as Record<string, any>)
    .map(([k, v]) => [String(k), String(v ?? '')] as const)
    .filter(([, v]) => v.trim().length > 0)
    .slice(0, 6)

  if (entries.length === 0) return null

  return (
    <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-2 text-xs text-slate-300">
      {entries.map(([k, v]) => (
        <div key={k} className="truncate">
          <span className="font-medium">{k}:</span> {v}
        </div>
      ))}
    </div>
  )
}

function todayUtcISO(): string {
  const now = new Date()
  const utc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  return format(utc, 'yyyy-MM-dd')
}

async function fetchDailySummary(day: string): Promise<DailySummary> {
  const res = await apiFetch(`${apiBase}/assurance/daily-summary?day=${encodeURIComponent(day)}`, {
    cache: 'no-store',
  })
  if (!res.ok) throw new Error(`Failed to load daily summary (${res.status})`)
  return res.json()
}

async function fetchReports(params: {
  day: string
  rag?: RagStatus | ''
  priority?: Priority | ''
}): Promise<QAReportItem[]> {
  const qs = new URLSearchParams({ day: params.day })
  if (params.rag) qs.set('rag', params.rag)
  if (params.priority) qs.set('priority', params.priority)

  const res = await apiFetch(`${apiBase}/assurance/reports?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load reports (${res.status})`)
  const data = await res.json()
  return (data?.items || []) as QAReportItem[]
}

async function fetchRecentAlerts(day: string, rag: RagStatus): Promise<QAReportItem[]> {
  const qs = new URLSearchParams({ day, rag })
  const res = await apiFetch(`${apiBase}/assurance/reports?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load alerts (${res.status})`)
  const data = await res.json()
  return (data?.items || []) as QAReportItem[]
}

function RagPill({ rag, reasons }: { rag: RagStatus; reasons?: string[] }) {
  const cls =
    rag === 'red'
      ? 'bg-red-100 text-red-800'
      : rag === 'amber'
      ? 'bg-yellow-100 text-yellow-800'
      : 'bg-green-100 text-green-800'

  const rs = (reasons || []).map((r) => String(r || '').trim().toLowerCase()).filter(Boolean)
  const isNoSpeech = rs.includes('low_speech')
  const label =
    rag === 'green'
      ? 'Speech'
      : rag === 'amber'
      ? 'Not Sure'
      : isNoSpeech
      ? 'No Speech'
      : 'Poor Quality Speech'

  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${cls}`}>
      {label}
    </span>
  )
}

function PriorityPill({ priority }: { priority: Priority }) {
  const cls =
    priority === 'high'
      ? 'bg-red-50 text-red-700'
      : priority === 'medium'
      ? 'bg-yellow-50 text-yellow-700'
      : 'bg-gray-100 text-gray-700'

  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${cls}`}>
      {priority}
    </span>
  )
}

export default function QADashboardPage() {
  const [day, setDay] = useState<string>(todayUtcISO())
  const [rag, setRag] = useState<RagStatus | ''>('')
  const [priority, setPriority] = useState<Priority | ''>('')

  const [summary, setSummary] = useState<DailySummary | null>(null)
  const [items, setItems] = useState<QAReportItem[]>([])
  const [alertsRed, setAlertsRed] = useState<QAReportItem[]>([])
  const [alertsAmber, setAlertsAmber] = useState<QAReportItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [qaAlertsActive, setQaAlertsActive] = useState<AlertItem[]>([])
  const [qaAlertsHistory, setQaAlertsHistory] = useState<AlertItem[]>([])
  const [qaPanel, setQaPanel] = useState<'active' | 'history'>('active')
  const [qaReview, setQaReview] = useState<Record<string, { speech_verified?: string; quality_rating?: string }>>({})

  const [selectedReportId, setSelectedReportId] = useState<string | null>(null)
  const [selectedReport, setSelectedReport] = useState<QAReportDetail | null>(null)
  const [selectedLoading, setSelectedLoading] = useState(false)
  const [selectedError, setSelectedError] = useState<string | null>(null)
  const [recomputeLoading, setRecomputeLoading] = useState(false)

  const toastText = useMemo(() => {
    if (!summary) return 'Loading daily QA summary…'
    return `Daily QA: Total ${summary.total} • Red ${summary.red} • Amber ${summary.amber} • Green ${summary.green}`
  }, [summary])

  useEffect(() => {
    let cancelled = false

    async function load() {
      setLoading(true)
      setError(null)
      try {
        const [s, r, redItems, amberItems, activeAlerts, historyAlerts] = await Promise.all([
          fetchDailySummary(day),
          fetchReports({ day, rag, priority }),
          fetchRecentAlerts(day, 'red'),
          fetchRecentAlerts(day, 'amber'),
          fetchQaAlerts({ day, acknowledged: 'false' }),
          fetchQaAlerts({ day, acknowledged: 'true' }),
        ])
        if (cancelled) return
        setSummary(s)
        setItems(r)
        setAlertsRed((redItems || []).slice(0, 5))
        setAlertsAmber((amberItems || []).slice(0, 5))
        setQaAlertsActive(activeAlerts)
        setQaAlertsHistory(historyAlerts)
      } catch (e: any) {
        if (cancelled) return
        setError(e?.message || 'Failed to load QA dashboard')
        setItems([])
        setAlertsRed([])
        setAlertsAmber([])
        setQaAlertsActive([])
        setQaAlertsHistory([])
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [day, rag, priority])

  useEffect(() => {
    let cancelled = false

    async function loadSelected() {
      if (!selectedReportId) {
        setSelectedReport(null)
        setSelectedError(null)
        setSelectedLoading(false)
        return
      }
      setSelectedLoading(true)
      setSelectedError(null)
      try {
        const res = await apiFetch(`${apiBase}/assurance/reports/${encodeURIComponent(selectedReportId)}`, { cache: 'no-store' })
        if (!res.ok) throw new Error(`Failed to load report (${res.status})`)
        const data = (await res.json()) as QAReportDetail
        if (!cancelled) setSelectedReport(data)
      } catch (e: any) {
        if (!cancelled) {
          setSelectedReport(null)
          setSelectedError(e?.message || 'Failed to load report')
        }
      } finally {
        if (!cancelled) setSelectedLoading(false)
      }
    }

    loadSelected()
    return () => {
      cancelled = true
    }
  }, [selectedReportId])

  useEffect(() => {
    let cancelled = false

    const interval = setInterval(async () => {
      try {
        const s = await fetchDailySummary(day)
        if (!cancelled) setSummary(s)
      } catch {
        // ignore toast refresh errors
      }
    }, 30_000)

    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [day])

  return (
    <main>
      <div className="fixed top-4 right-4 z-50 max-w-md">
        <div className="bg-slate-900 border border-slate-800 shadow rounded-lg px-4 py-3 text-sm text-slate-100">
          {toastText}
        </div>
      </div>

      <div className="max-w-7xl">
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-semibold text-slate-100">QA Dashboard</h1>
            <p className="mt-2 text-sm text-slate-400">Daily Red/Amber/Green assurance results</p>
          </div>
          <a href="/" className="text-primary-600 hover:text-primary-700 text-sm font-medium">
            ← Back to main dashboard
          </a>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <p className="text-sm font-medium text-slate-400">Total (day)</p>
            <p className="text-2xl font-semibold text-slate-100">{summary ? summary.total : '-'}</p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <p className="text-sm font-medium text-slate-400">Red</p>
            <p className="text-2xl font-bold text-red-600">{summary ? summary.red : '-'}</p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <p className="text-sm font-medium text-slate-400">Amber</p>
            <p className="text-2xl font-bold text-yellow-600">{summary ? summary.amber : '-'}</p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <p className="text-sm font-medium text-slate-400">Green</p>
            <p className="text-2xl font-bold text-green-600">{summary ? summary.green : '-'}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-8">
          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-slate-300">Alerts (Red)</div>
                <div className="text-xs text-slate-500 mt-1">Most recent failures for the selected day</div>
              </div>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                onClick={() => setRag('red')}
              >
                Filter Red
              </button>
            </div>

            {alertsRed.length === 0 ? (
              <div className="mt-4 text-sm text-slate-400">No red alerts.</div>
            ) : (
              <div className="mt-4 space-y-2">
                {alertsRed.map((it) => (
                  <div key={it.id} className="flex items-start justify-between gap-3 rounded-md border border-slate-800 bg-slate-950/30 px-3 py-2">
                    <div>
                      <div className="text-sm text-slate-100">{it.filename}</div>
                      {it.monitoring_job_name && <div className="text-xs text-slate-400">Folder: {it.monitoring_job_name}</div>}
                      {it.fail_reasons?.length > 0 && (
                        <div className="text-xs text-slate-300 mt-1">{it.fail_reasons.join(', ')}</div>
                      )}
                    </div>
                    <RagPill rag={it.rag_status} reasons={it.fail_reasons} />
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-slate-300">Warnings (Amber)</div>
                <div className="text-xs text-slate-500 mt-1">Most recent warnings for the selected day</div>
              </div>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                onClick={() => setRag('amber')}
              >
                Filter Amber
              </button>
            </div>

            {alertsAmber.length === 0 ? (
              <div className="mt-4 text-sm text-slate-400">No amber warnings.</div>
            ) : (
              <div className="mt-4 space-y-2">
                {alertsAmber.map((it) => (
                  <div key={it.id} className="flex items-start justify-between gap-3 rounded-md border border-slate-800 bg-slate-950/30 px-3 py-2">
                    <div>
                      <div className="text-sm text-slate-100">{it.filename}</div>
                      {it.monitoring_job_name && <div className="text-xs text-slate-400">Folder: {it.monitoring_job_name}</div>}
                      {it.fail_reasons?.length > 0 && (
                        <div className="text-xs text-slate-300 mt-1">{it.fail_reasons.join(', ')}</div>
                      )}
                    </div>
                    <RagPill rag={it.rag_status} reasons={it.fail_reasons} />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6 mb-8">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-sm font-medium text-slate-300">QA Review Queue</div>
              <div className="text-xs text-slate-500 mt-1">Play calls and acknowledge them to move into History</div>
            </div>

            <div className="flex items-center gap-2">
              <button
                className={`px-3 py-2 rounded-md text-xs border ${
                  qaPanel === 'active'
                    ? 'bg-slate-800 border-slate-700 text-slate-100'
                    : 'bg-slate-950 border-slate-800 text-slate-300'
                }`}
                onClick={() => setQaPanel('active')}
              >
                Active ({qaAlertsActive.length})
              </button>
              <button
                className={`px-3 py-2 rounded-md text-xs border ${
                  qaPanel === 'history'
                    ? 'bg-slate-800 border-slate-700 text-slate-100'
                    : 'bg-slate-950 border-slate-800 text-slate-300'
                }`}
                onClick={() => setQaPanel('history')}
              >
                History ({qaAlertsHistory.length})
              </button>
            </div>
          </div>

          {(qaPanel === 'active' ? qaAlertsActive : qaAlertsHistory).length === 0 ? (
            <div className="mt-4 text-sm text-slate-400">
              {qaPanel === 'active' ? 'No active QA alerts.' : 'No acknowledged QA alerts for this day.'}
            </div>
          ) : (
            <div className="mt-4 space-y-2">
              {(qaPanel === 'active' ? qaAlertsActive : qaAlertsHistory).map((a) => {
                const sev = String(a.severity || '').toLowerCase()
                const rag: RagStatus = sev === 'red' || sev === 'amber' || sev === 'green' ? (sev as RagStatus) : 'green'
                const reasons = String(a.notes || '')
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
                const sel = qaReview[a.id] || {}
                const canAck = Boolean(sel.speech_verified) && Boolean(sel.quality_rating)
                return (
                  <div key={a.id} className="rounded-md border border-slate-800 bg-slate-950/30 px-3 py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <div className="text-sm text-slate-100 truncate">{a.filename || '(no filename)'}</div>
                          <RagPill rag={rag} reasons={reasons} />
                        </div>
                        {a.monitoring_job_name && <div className="text-xs text-slate-400 mt-1">Folder: {a.monitoring_job_name}</div>}
                        <div className="text-xs text-slate-500 mt-1">{a.created_at}</div>

                        <div className="mt-2">
                          <audio
                            controls
                            preload="none"
                            src={`${apiBase}/alerts/${encodeURIComponent(a.id)}/audio`}
                            className="w-full"
                          />
                        </div>

                        {(a.snr_dB != null || a.sti_intelligibility != null || a.speech_percentage != null) && (
                          <div className="mt-2 grid grid-cols-2 md:grid-cols-6 gap-2 text-xs text-slate-300">
                            <div>
                              <span className="font-medium">Speech %:</span>{' '}
                              {typeof a.speech_percentage === 'number' ? a.speech_percentage.toFixed(1) : '-'}
                            </div>
                            <div>
                              <span className="font-medium">SNR:</span>{' '}
                              {typeof a.snr_dB === 'number' ? a.snr_dB.toFixed(1) : '-'}
                            </div>
                            <div>
                              <span className="font-medium">STI:</span>{' '}
                              {typeof a.sti_intelligibility === 'number' ? a.sti_intelligibility.toFixed(2) : '-'}
                            </div>
                          </div>
                        )}

                        {(a.system_quality_rating || a.quality_rating || a.speech_verified) && (
                          <div className="mt-2 text-xs text-slate-300">
                            {a.system_quality_rating ? (
                              <>
                                <span className="font-medium">System Quality:</span> {String(a.system_quality_rating)}
                              </>
                            ) : (
                              <>
                                <span className="font-medium">System Quality:</span> -
                              </>
                            )}
                            {(qaPanel === 'history' || a.quality_rating || a.speech_verified) && (
                              <>
                                {' • '}
                                <span className="font-medium">Agent Verified:</span> {a.speech_verified ? String(a.speech_verified) : '-'}
                                {' • '}
                                <span className="font-medium">Agent Quality:</span> {a.quality_rating ? String(a.quality_rating) : '-'}
                              </>
                            )}
                          </div>
                        )}

                      </div>

                      <div className="flex flex-col items-end gap-2">
                        {!a.acknowledged && (
                          <>
                            <div className="w-48">
                              <label className="block text-[11px] text-slate-400 mb-1">Speech verification</label>
                              <select
                                className="w-full px-2 py-2 rounded-md border border-slate-700 bg-slate-950 text-slate-100 text-xs"
                                value={sel.speech_verified || ''}
                                onChange={(e) => {
                                  const v = e.target.value
                                  setQaReview((cur) => ({ ...cur, [a.id]: { ...(cur[a.id] || {}), speech_verified: v || undefined } }))
                                }}
                              >
                                <option value="">Select…</option>
                                <option value="speech">Speech</option>
                                <option value="no_speech">No speech</option>
                                <option value="not_sure">Not sure</option>
                              </select>
                            </div>

                            <div className="w-48">
                              <label className="block text-[11px] text-slate-400 mb-1">Quality rating</label>
                              <select
                                className="w-full px-2 py-2 rounded-md border border-slate-700 bg-slate-950 text-slate-100 text-xs"
                                value={sel.quality_rating || ''}
                                onChange={(e) => {
                                  const v = e.target.value
                                  setQaReview((cur) => ({ ...cur, [a.id]: { ...(cur[a.id] || {}), quality_rating: v || undefined } }))
                                }}
                              >
                                <option value="">Select…</option>
                                <option value="good">Good</option>
                                <option value="fair">Fair</option>
                                <option value="poor">Poor</option>
                              </select>
                            </div>

                          <button
                            className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                            disabled={!canAck}
                            title={!canAck ? 'Select Speech verification and Quality rating first' : undefined}
                            onClick={async () => {
                              await acknowledgeQaAlert(a.id, {
                                speech_verified: sel.speech_verified,
                                quality_rating: sel.quality_rating,
                              })
                              const active = await fetchQaAlerts({ day, acknowledged: 'false' })
                              const hist = await fetchQaAlerts({ day, acknowledged: 'true' })
                              setQaAlertsActive(active)
                              setQaAlertsHistory(hist)
                              setQaPanel('history')
                            }}
                          >
                            Acknowledge
                          </button>
                          </>
                        )}
                        {a.acknowledged && <div className="text-xs text-slate-400">Acknowledged</div>}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4 mb-4">
            <div>
              <h2 className="text-xl font-semibold text-slate-100">QA Results</h2>
              <p className="text-sm text-slate-400">Filter by date, RAG, and priority</p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Day (UTC)</label>
                <input
                  type="date"
                  value={day}
                  onChange={(e) => setDay(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">RAG</label>
                <select
                  value={rag}
                  onChange={(e) => setRag(e.target.value as RagStatus | '')}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                >
                  <option value="">All</option>
                  <option value="red">Red</option>
                  <option value="amber">Amber</option>
                  <option value="green">Green</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Priority</label>
                <select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as Priority | '')}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                >
                  <option value="">All</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </div>
            </div>
          </div>

          {error && (
            <div className="rounded-md bg-red-50 p-4 mb-4">
              <p className="text-sm text-red-700">{error}</p>
            </div>
          )}

          {loading ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : items.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No QA results for this filter.</div>
          ) : (
            <div className="space-y-2">
              {items.map((it) => (
                <div key={it.id} className="p-4 border border-slate-800 rounded-lg bg-slate-950/30">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="font-medium text-slate-100">{it.filename}</h3>
                        <RagPill rag={it.rag_status} reasons={it.fail_reasons} />
                        <PriorityPill priority={it.priority} />
                      </div>
                      {it.monitoring_job_name && (
                        <p className="text-xs text-slate-400 mt-1">Folder: {it.monitoring_job_name}</p>
                      )}
                      <p className="text-xs text-slate-400 mt-1">{it.created_at || ''}</p>
                      {it.fail_reasons?.length > 0 && (
                        <p className="text-sm text-slate-200 mt-2">
                          <span className="font-medium">Reasons:</span> {it.fail_reasons.join(', ')}
                        </p>
                      )}

                      <MappedMetadataInline report={it.report} />

                      <div className="mt-2">
                        <audio
                          controls
                          preload="none"
                          src={`${apiBase}/assurance/reports/${encodeURIComponent(it.id)}/audio`}
                          className="w-full"
                        />
                      </div>
                    </div>

                    <div className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          className="px-3 py-2 rounded-md border border-slate-700 text-slate-100 text-xs"
                          onClick={() => setSelectedReportId(it.id)}
                        >
                          View Report
                        </button>
                        <a
                          className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                          href={`${apiBase}/assurance/reports/${encodeURIComponent(it.id)}/download`}
                        >
                          Download JSON
                        </a>
                      </div>
                      <p className="text-xs text-slate-400 mt-2">Speech %</p>
                      <p className="text-lg font-semibold text-slate-100">
                        {typeof it.report?.speech_percentage === 'number' ? it.report.speech_percentage : '-'}
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-2 md:grid-cols-6 gap-2 text-xs text-slate-300">
                    <div><span className="font-medium">SNR:</span> {it.report?.snr_dB ?? '-'}</div>
                    <div><span className="font-medium">Noise:</span> {it.report?.noise_floor_dBFS ?? '-'}</div>
                    <div><span className="font-medium">STI:</span> {it.report?.sti_intelligibility ?? '-'}</div>
                    <div><span className="font-medium">DC:</span> {it.report?.dc_offset_dB ?? '-'}</div>
                    <div><span className="font-medium">Clip:</span> {it.report?.clipped_samples ?? '-'}</div>
                    <div><span className="font-medium">Tamper:</span> {it.report?.tamper_score ?? '-'}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {selectedReportId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-3xl rounded-lg border border-slate-800 bg-slate-950 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-slate-100">QA Report</div>
                <div className="text-xs text-slate-400 mt-1">{selectedReportId}</div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                  disabled={!selectedReport || recomputeLoading}
                  onClick={async () => {
                    if (!selectedReport) return
                    try {
                      setRecomputeLoading(true)
                      const updated = await recomputeQaReport(selectedReport.id)
                      setSelectedReport(updated)
                      const [s, nextItems, redItems, amberItems, activeAlerts, historyAlerts] = await Promise.all([
                        fetchDailySummary(day),
                        fetchReports({ day, rag, priority }),
                        fetchRecentAlerts(day, 'red'),
                        fetchRecentAlerts(day, 'amber'),
                        fetchQaAlerts({ day, acknowledged: 'false' }),
                        fetchQaAlerts({ day, acknowledged: 'true' }),
                      ])
                      setSummary(s)
                      setItems(nextItems)
                      setAlertsRed((redItems || []).slice(0, 5))
                      setAlertsAmber((amberItems || []).slice(0, 5))
                      setQaAlertsActive(activeAlerts)
                      setQaAlertsHistory(historyAlerts)
                    } catch (e: any) {
                      setSelectedError(e?.message || 'Failed to recompute QA')
                    } finally {
                      setRecomputeLoading(false)
                    }
                  }}
                >
                  {recomputeLoading ? 'Regenerating…' : 'Regenerate rating'}
                </button>
                <button
                  className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                  onClick={() => setSelectedReportId(null)}
                >
                  Close
                </button>
              </div>
            </div>

            {selectedLoading ? (
              <div className="mt-4 text-sm text-slate-300">Loading…</div>
            ) : selectedError ? (
              <div className="mt-4">
                <div className="text-sm text-red-300">{selectedError}</div>
                {selectedError.toLowerCase().includes('audio file not found on storage') && (
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      className="px-3 py-2 rounded-md bg-red-700 text-slate-100 text-xs"
                      onClick={async () => {
                        if (!selectedReportId) return
                        const ok = window.confirm(
                          'Audio is missing on storage. Delete the associated QA alert(s) from the dashboard? This does not delete any audio files.'
                        )
                        if (!ok) return
                        try {
                          await purgeAlertsForQaReport(selectedReportId)
                          const [active, hist] = await Promise.all([
                            fetchQaAlerts({ day, acknowledged: 'false' }),
                            fetchQaAlerts({ day, acknowledged: 'true' }),
                          ])
                          setQaAlertsActive(active)
                          setQaAlertsHistory(hist)
                          setSelectedReportId(null)
                        } catch (e: any) {
                          setSelectedError(e?.message || 'Failed to delete alert')
                        }
                      }}
                    >
                      Delete alert
                    </button>
                    <div className="text-xs text-slate-400">
                      Removes orphaned QA alert(s) for this report.
                    </div>
                  </div>
                )}
              </div>
            ) : selectedReport ? (
              <div className="mt-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs text-slate-300">
                  <div>
                    <div className="text-slate-500">File</div>
                    <div className="text-slate-100 break-all">{selectedReport.filename}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">RAG</div>
                    <div className="text-slate-100">{selectedReport.rag_status.toUpperCase()}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Priority</div>
                    <div className="text-slate-100">{selectedReport.priority}</div>
                  </div>
                </div>

                {selectedReport.fail_reasons?.length > 0 && (
                  <div className="mt-3 text-xs text-slate-300">
                    <span className="text-slate-500">Reasons:</span> {selectedReport.fail_reasons.join(', ')}
                  </div>
                )}

                <div className="mt-3">
                  <audio
                    controls
                    preload="none"
                    src={`${apiBase}/assurance/reports/${encodeURIComponent(selectedReport.id)}/audio`}
                    className="w-full"
                  />
                </div>

                <MappedMetadataInline report={selectedReport.report} />

                <pre className="mt-4 max-h-96 overflow-y-auto rounded border border-slate-800 bg-slate-900/40 p-3 text-xs text-slate-200 whitespace-pre-wrap">
                  {JSON.stringify(selectedReport.report, null, 2)}
                </pre>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </main>
  )
}
