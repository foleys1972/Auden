'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type RagStatus = 'red' | 'amber' | 'green'

type ReportCallRow = {
  recording_id: string
  original_filename: string
  uploaded_at: string
  status: string
  lexicon_rag: RagStatus
  llm_rag: RagStatus
  overall_rag: RagStatus
  lexicon_hit_count: number
  keyword_risk: string
  keyword_rag: RagStatus
  llm_overall_risk?: string | null
  llm_summary?: string | null
}

function RagDot({ rag, title }: { rag: RagStatus; title?: string }) {
  const cls =
    rag === 'red'
      ? 'bg-red-500'
      : rag === 'amber'
      ? 'bg-yellow-400'
      : 'bg-green-500'

  return <span title={title} className={`inline-block h-3 w-3 rounded-full ${cls}`} />
}

export default function ReportsPage() {
  const [items, setItems] = useState<ReportCallRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [statusFilter, setStatusFilter] = useState('')
  const [overallRagFilter, setOverallRagFilter] = useState('')
  const [filenameContains, setFilenameContains] = useState('')
  const [uploadedAfter, setUploadedAfter] = useState('')
  const [uploadedBefore, setUploadedBefore] = useState('')

  const queryString = useMemo(() => {
    const qs = new URLSearchParams()
    if (statusFilter.trim()) qs.set('status', statusFilter.trim())
    if (overallRagFilter.trim()) qs.set('overall_rag', overallRagFilter.trim())
    if (filenameContains.trim()) qs.set('filename_contains', filenameContains.trim())
    if (uploadedAfter.trim()) qs.set('uploaded_after', uploadedAfter.trim())
    if (uploadedBefore.trim()) qs.set('uploaded_before', uploadedBefore.trim())
    qs.set('limit', '1000')
    const s = qs.toString()
    return s ? `?${s}` : ''
  }, [filenameContains, overallRagFilter, statusFilter, uploadedAfter, uploadedBefore])

  async function download(url: string, filename: string) {
    const res = await apiFetch(url)
    if (!res.ok) throw new Error(`Export failed (${res.status})`)
    const blob = await res.blob()
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(href)
  }

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      try {
        const res = await apiFetch(`${apiBase}/reports/calls${queryString}`, { cache: 'no-store' })
        if (!res.ok) throw new Error(`Failed to load reports (${res.status})`)
        const data = (await res.json()) as ReportCallRow[]
        if (!cancelled) setItems(data)
      } catch (e: any) {
        if (!cancelled) {
          setError(e?.message || 'Failed to load reports')
          setItems([])
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [queryString])

  return (
    <main>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-100">Reports</h1>
        <p className="mt-1 text-sm text-slate-400">
          Monitored calls with overall RAG derived from the maximum of Lexicon, Keyword risk, and LLM summary.
        </p>
      </div>

      {error && <div className="mb-4 text-sm text-red-300">{error}</div>}

      <div className="mb-4 rounded-lg border border-slate-800 bg-slate-900/40 p-4">
        <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Status</label>
            <input
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              placeholder="ready / processing"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Overall RAG</label>
            <select
              value={overallRagFilter}
              onChange={(e) => setOverallRagFilter(e.target.value)}
              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
            >
              <option value="">All</option>
              <option value="red">Red</option>
              <option value="amber">Amber</option>
              <option value="green">Green</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Filename contains</label>
            <input
              value={filenameContains}
              onChange={(e) => setFilenameContains(e.target.value)}
              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              placeholder=".wav / agent name"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Uploaded after</label>
            <input
              value={uploadedAfter}
              onChange={(e) => setUploadedAfter(e.target.value)}
              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              placeholder="2026-01-01T00:00:00"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Uploaded before</label>
            <input
              value={uploadedBefore}
              onChange={(e) => setUploadedBefore(e.target.value)}
              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              placeholder="2026-01-31T23:59:59"
            />
          </div>
        </div>

        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
            onClick={() => {
              setStatusFilter('')
              setOverallRagFilter('')
              setFilenameContains('')
              setUploadedAfter('')
              setUploadedBefore('')
            }}
          >
            Clear
          </button>
          <button
            className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
            onClick={async () => {
              try {
                await download(`${apiBase}/reports/calls.csv${queryString}`, 'reports_calls.csv')
              } catch (e: any) {
                setError(e?.message || 'Export failed')
              }
            }}
          >
            Export CSV
          </button>
          <button
            className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
            onClick={async () => {
              try {
                // Excel can open CSV directly; we provide an .xlsx filename for convenience.
                await download(`${apiBase}/reports/calls.csv${queryString}`, 'reports_calls.xlsx')
              } catch (e: any) {
                setError(e?.message || 'Export failed')
              }
            }}
          >
            Export Excel
          </button>
        </div>
      </div>

      <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
        {loading ? (
          <div className="text-sm text-slate-300">Loading…</div>
        ) : items.length === 0 ? (
          <div className="text-sm text-slate-300">No monitored calls yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-slate-400 border-b border-slate-800">
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">File</th>
                  <th className="py-2 pr-4">Uploaded</th>
                  <th className="py-2 pr-4">Lexicons</th>
                  <th className="py-2 pr-4">Keyword risk</th>
                  <th className="py-2 pr-4">LLM</th>
                  <th className="py-2 pr-4">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => (
                  <tr key={it.recording_id} className="border-b border-slate-800/60">
                    <td className="py-3 pr-4">
                      <div className="flex items-center gap-2">
                        <RagDot rag={it.overall_rag} title={`Overall: ${it.overall_rag}`} />
                        <span className="text-xs text-slate-300">overall</span>
                      </div>
                    </td>
                    <td className="py-3 pr-4 text-slate-100">
                      <div className="font-medium">{it.original_filename}</div>
                      <div className="text-xs text-slate-500">{it.status}</div>
                    </td>
                    <td className="py-3 pr-4 text-slate-300">{it.uploaded_at}</td>
                    <td className="py-3 pr-4">
                      <div className="flex items-center gap-2">
                        <RagDot rag={it.lexicon_rag} title={`Lexicons: ${it.lexicon_rag}`} />
                        <span className="text-xs text-slate-300">{it.lexicon_hit_count} hit(s)</span>
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <div className="flex items-center gap-2">
                        <RagDot rag={it.keyword_rag} title={`Keyword risk: ${it.keyword_rag} (${it.keyword_risk})`} />
                        <span className="text-xs text-slate-300">{String(it.keyword_risk || 'low').toUpperCase()}</span>
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <div className="flex items-center gap-2">
                        <RagDot
                          rag={it.llm_rag}
                          title={`LLM: ${it.llm_rag}${it.llm_overall_risk ? ` (${it.llm_overall_risk})` : ''}`}
                        />
                        <span className="text-xs text-slate-300">
                          {it.llm_overall_risk ? it.llm_overall_risk : 'n/a'}
                        </span>
                      </div>
                      {it.llm_summary ? (
                        <div className="text-xs text-slate-400 mt-1 line-clamp-2">{it.llm_summary}</div>
                      ) : null}
                    </td>
                    <td className="py-3 pr-4">
                      <Link
                        href={`/call?id=${encodeURIComponent(it.recording_id)}`}
                        className="text-primary-400 hover:text-primary-300 text-xs font-medium"
                      >
                        Open Call
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </main>
  )
}
