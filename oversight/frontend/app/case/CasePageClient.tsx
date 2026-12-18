'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type CaseRecording = {
  id: string
  original_filename: string
  storage_uri: string
  uploaded_at: string
}

type CaseAnnotation = {
  id: string
  case_id: string
  body: string
  created_by?: string | null
  created_at: string
}

type CaseCall = {
  id: string
  captureId: string
  title: string
  preserved: boolean
}

type CaseDetail = {
  id: string
  title: string
  description?: string | null
  status: string
  legal_hold: boolean
  created_at: string
  updated_at: string
  recordings: CaseRecording[]
  annotations: CaseAnnotation[]
}

async function fetchCase(caseId: string): Promise<CaseDetail> {
  const res = await apiFetch(`${apiBase}/cases/${encodeURIComponent(caseId)}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load case (${res.status})`)
  return res.json()
}

async function addRecording(caseId: string, recordingId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/cases/${encodeURIComponent(caseId)}/recordings/${encodeURIComponent(recordingId)}`, {
    method: 'POST',
  })
  if (!res.ok) throw new Error(`Failed to link recording (${res.status})`)
}

async function removeRecording(caseId: string, recordingId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/cases/${encodeURIComponent(caseId)}/recordings/${encodeURIComponent(recordingId)}`, {
    method: 'DELETE',
  })
  if (!res.ok) throw new Error(`Failed to unlink recording (${res.status})`)
}

async function createAnnotation(caseId: string, payload: { body: string; created_by?: string }): Promise<void> {
  const res = await apiFetch(`${apiBase}/cases/${encodeURIComponent(caseId)}/annotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create annotation (${res.status})`)
}

export default function CasePageClient() {
  const sp = useSearchParams()
  const caseId = useMemo(() => String(sp?.get('id') || '').trim(), [sp])

  const [data, setData] = useState<CaseDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [recordingId, setRecordingId] = useState('')
  const [linking, setLinking] = useState(false)

  const [noteBody, setNoteBody] = useState('')
  const [noteBy, setNoteBy] = useState('')
  const [savingNote, setSavingNote] = useState(false)
  const [calls, setCalls] = useState<CaseCall[]>([])
  const [keeping, setKeeping] = useState(false)
  const [keptNote, setKeptNote] = useState<string | null>(null)

  async function reload() {
    if (!caseId) return
    setLoading(true)
    setError(null)
    try {
      const d = await fetchCase(caseId)
      setData(d)
      await loadCalls(caseId)
    } catch (e: any) {
      setError(e?.message || 'Failed to load case')
      setData(null)
    } finally {
      setLoading(false)
    }
  }

  async function loadCalls(id: string) {
    const res = await apiFetch(`${apiBase}/alerts?case_id=${encodeURIComponent(id)}&limit=200`, { cache: 'no-store' })
    if (!res.ok) return
    const alerts = await res.json()
    const mine = (Array.isArray(alerts) ? alerts : []).filter((a) => a?.source_type === 'capture_recording' && a?.source_id)
    const ids = mine.map((a) => a.source_id).join(',')
    const held = new Set<number>()
    if (ids) {
      const heldRes = await apiFetch(`${apiBase}/capture/preserved?ids=${encodeURIComponent(ids)}`, { cache: 'no-store' })
      if (heldRes.ok) {
        const body = await heldRes.json()
        ;(body.preserved || []).forEach((n: number) => held.add(Number(n)))
      }
    }
    setCalls(mine.map((a) => ({
      id: String(a.id),
      captureId: String(a.source_id),
      title: a.filename || `Call ${a.source_id}`,
      preserved: held.has(Number(a.source_id)),
    })))
  }

  async function keepCalls() {
    const ids = calls.map((c) => Number(c.captureId)).filter((n) => Number.isInteger(n) && n > 0)
    if (!ids.length || !data) return
    setKeeping(true)
    setError(null)
    setKeptNote(null)
    try {
      const res = await apiFetch(`${apiBase}/capture/preserve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordingIds: ids, caseRef: `review:${caseId}`, name: data.title }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.detail || 'Could not keep these calls')
      if (Array.isArray(body.purged) && body.purged.length) {
        setKeptNote('Some calls were already deleted from the archive and cannot be kept.')
      } else {
        setKeptNote('Kept in the Auden Capture archive. Retention will not delete them.')
      }
      await loadCalls(caseId)
    } catch (e: any) {
      setError(e?.message || 'Could not keep these calls')
    } finally {
      setKeeping(false)
    }
  }

  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caseId])

  if (!caseId) {
    return (
      <main>
        <div className="max-w-4xl">
          <h1 className="text-2xl font-semibold text-slate-100">Case</h1>
          <div className="mt-2 text-sm text-slate-300">Missing query param: <code>id</code></div>
        </div>
      </main>
    )
  }

  return (
    <main>
      <div className="max-w-5xl">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold text-slate-100">{data?.title || 'Case'}</h1>
            <div className="mt-1 text-sm text-slate-400">ID: {caseId}</div>
            {data && (
              <div className="mt-1 text-sm text-slate-400">
                Status: {data.status} • Legal hold: {String(data.legal_hold)}
              </div>
            )}
          </div>
          <button
            className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
            onClick={reload}
            disabled={loading || linking || savingNote}
          >
            Refresh
          </button>
        </div>

        {error && <div className="mb-4 text-sm text-red-400">{error}</div>}

        <section className="mb-4 rounded-lg border p-5" style={{ background: 'var(--auden-surface)', borderColor: 'var(--auden-border)' }}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold" style={{ color: 'var(--auden-text)' }}>Calls in this case</h2>
              <p className="mt-1 text-xs" style={{ color: 'var(--auden-muted)' }}>
                Keeping a call places it on hold in Auden Capture, so retention does not delete it.
              </p>
            </div>
            <button
              type="button"
              className="h-9 shrink-0 rounded-md px-3 text-sm font-medium text-white disabled:opacity-50"
              style={{ background: '#4c6ef5' }}
              disabled={keeping || loading || calls.length === 0 || calls.every((c) => c.preserved)}
              onClick={keepCalls}
            >
              {keeping ? 'Keeping…' : 'Keep in the archive'}
            </button>
          </div>
          {keptNote && <p className="mt-3 text-sm" style={{ color: 'var(--auden-secondary)' }}>{keptNote}</p>}
          {calls.length === 0 ? (
            <p className="mt-3 text-sm" style={{ color: 'var(--auden-muted)' }}>No Auden Capture calls are in this case yet. Add an alert to the case from Surveillance.</p>
          ) : (
            <ul className="mt-3 divide-y" style={{ borderColor: 'var(--auden-border)' }}>
              {calls.map((call) => (
                <li key={call.id} className="flex items-center justify-between gap-3 py-2">
                  <a className="min-w-0 truncate text-sm" style={{ color: 'var(--auden-text)' }} href={`/capture/call?id=${encodeURIComponent(call.captureId)}`}>{call.title}</a>
                  <span className="shrink-0 text-xs" style={{ color: call.preserved ? '#12b886' : 'var(--auden-muted)' }}>
                    {call.preserved ? 'Kept in the archive' : 'Not kept yet'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <div className="text-sm font-medium text-slate-200">Recordings</div>
            <div className="text-xs text-slate-400 mt-1">Link recordings to this case by Recording ID.</div>

            <div className="mt-3 grid grid-cols-1 gap-2">
              <input
                value={recordingId}
                onChange={(e) => setRecordingId(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                placeholder="Recording ID"
                disabled={linking}
              />
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={async () => {
                  const rid = String(recordingId || '').trim()
                  if (!rid) return
                  setLinking(true)
                  setError(null)
                  try {
                    await addRecording(caseId, rid)
                    setRecordingId('')
                    await reload()
                  } catch (e: any) {
                    setError(e?.message || 'Failed to link recording')
                  } finally {
                    setLinking(false)
                  }
                }}
                disabled={linking || loading}
              >
                {linking ? 'Linking…' : 'Link Recording'}
              </button>
            </div>

            <div className="mt-4">
              {loading ? (
                <div className="text-center py-6 text-slate-400">Loading…</div>
              ) : !data || data.recordings.length === 0 ? (
                <div className="text-sm text-slate-400">No recordings linked.</div>
              ) : (
                <div className="space-y-2">
                  {data.recordings.map((r) => (
                    <div key={r.id} className="p-3 border border-slate-800 rounded-lg bg-slate-950/30">
                      <div className="text-sm text-slate-100 font-medium">{r.original_filename}</div>
                      <div className="text-xs text-slate-400 mt-1">{r.id}</div>
                      <div className="mt-2 flex items-center justify-end">
                        <button
                          className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                          onClick={async () => {
                            setLinking(true)
                            setError(null)
                            try {
                              await removeRecording(caseId, r.id)
                              await reload()
                            } catch (e: any) {
                              setError(e?.message || 'Failed to unlink recording')
                            } finally {
                              setLinking(false)
                            }
                          }}
                          disabled={linking || loading}
                        >
                          Unlink
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <div className="text-sm font-medium text-slate-200">Annotations</div>
            <div className="text-xs text-slate-400 mt-1">Add notes to the case timeline.</div>

            <div className="mt-3 grid grid-cols-1 gap-2">
              <input
                value={noteBy}
                onChange={(e) => setNoteBy(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                placeholder="Created by (optional)"
                disabled={savingNote}
              />
              <textarea
                value={noteBody}
                onChange={(e) => setNoteBody(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                placeholder="Write an annotation…"
                disabled={savingNote}
                rows={4}
              />
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={async () => {
                  const text = String(noteBody || '').trim()
                  if (!text) return
                  setSavingNote(true)
                  setError(null)
                  try {
                    await createAnnotation(caseId, { body: text, created_by: String(noteBy || '').trim() || undefined })
                    setNoteBody('')
                    await reload()
                  } catch (e: any) {
                    setError(e?.message || 'Failed to create annotation')
                  } finally {
                    setSavingNote(false)
                  }
                }}
                disabled={savingNote || loading}
              >
                {savingNote ? 'Saving…' : 'Add Annotation'}
              </button>
            </div>

            <div className="mt-4">
              {loading ? (
                <div className="text-center py-6 text-slate-400">Loading…</div>
              ) : !data || data.annotations.length === 0 ? (
                <div className="text-sm text-slate-400">No annotations yet.</div>
              ) : (
                <div className="space-y-2">
                  {data.annotations.map((a) => (
                    <div key={a.id} className="p-3 border border-slate-800 rounded-lg bg-slate-950/30">
                      <div className="text-xs text-slate-400">
                        {a.created_at}
                        {a.created_by ? ` • ${a.created_by}` : ''}
                      </div>
                      <div className="mt-2 text-sm text-slate-100 whitespace-pre-wrap">{a.body}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
