'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type AuditItem = {
  id: string
  method: string
  path: string
  status_code: number
  client_host?: string | null
  user_agent?: string | null
  query_params?: any
  duration_ms?: number | null
  error?: string | null
  created_at: string
}

type AuditResponse = { items: AuditItem[] }

async function fetchAudit(params: {
  q?: string
  method?: string
  status_code?: string
  path_prefix?: string
  limit?: number
}): Promise<AuditItem[]> {
  const qs = new URLSearchParams()
  if (params.q) qs.set('q', params.q)
  if (params.method) qs.set('method', params.method)
  if (params.status_code) qs.set('status_code', params.status_code)
  if (params.path_prefix) qs.set('path_prefix', params.path_prefix)
  qs.set('limit', String(params.limit ?? 200))

  const res = await apiFetch(`${apiBase}/audit?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load audit (${res.status})`)
  const data = (await res.json()) as AuditResponse
  return data.items || []
}

export default function AuditPage() {
  const [q, setQ] = useState('')
  const [method, setMethod] = useState('')
  const [statusCode, setStatusCode] = useState('')
  const [pathPrefix, setPathPrefix] = useState('')
  const [limit, setLimit] = useState(200)

  const [items, setItems] = useState<AuditItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const query = useMemo(
    () => ({ q: q.trim() || undefined, method: method || undefined, status_code: statusCode || undefined, path_prefix: pathPrefix.trim() || undefined, limit }),
    [q, method, statusCode, pathPrefix, limit]
  )

  async function reload() {
    setLoading(true)
    setError(null)
    try {
      const rows = await fetchAudit(query)
      setItems(rows)
    } catch (e: any) {
      setError(e?.message || 'Failed to load audit')
      setItems([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <main>
      <div className="max-w-7xl">
        <div className="mb-8">
          <h1 className="text-3xl font-semibold text-slate-100">Audit</h1>
          <p className="mt-2 text-sm text-slate-400">Search and review system interactions</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-4">
          <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
            <input
              className="w-full rounded-md border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              placeholder="Search (path, user-agent, host, error)"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />

            <select
              className="w-full rounded-md border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            >
              <option value="">All methods</option>
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
              <option value="PATCH">PATCH</option>
              <option value="DELETE">DELETE</option>
            </select>

            <input
              className="w-full rounded-md border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              placeholder="Status code (e.g. 200)"
              value={statusCode}
              onChange={(e) => setStatusCode(e.target.value)}
            />

            <input
              className="w-full rounded-md border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              placeholder="Path prefix (e.g. /qa-monitoring)"
              value={pathPrefix}
              onChange={(e) => setPathPrefix(e.target.value)}
            />

            <div className="flex gap-2">
              <button
                onClick={reload}
                className="rounded-md bg-slate-100 px-3 py-2 text-sm font-medium text-slate-950"
                disabled={loading}
              >
                {loading ? 'Loading…' : 'Search'}
              </button>
              <button
                onClick={() => {
                  setQ('')
                  setMethod('')
                  setStatusCode('')
                  setPathPrefix('')
                  setLimit(200)
                  setTimeout(() => reload(), 0)
                }}
                className="rounded-md border border-slate-700 px-3 py-2 text-sm font-medium text-slate-100"
                disabled={loading}
              >
                Clear
              </button>
            </div>
          </div>

          <div className="mt-4 text-xs text-slate-500">
            Showing {items.length} rows (limit {limit})
          </div>
        </div>

        {error && <div className="mt-4 text-sm text-red-400">{error}</div>}

        <div className="mt-6 overflow-x-auto rounded-lg border border-slate-800">
          <table className="min-w-full divide-y divide-slate-800">
            <thead className="bg-slate-950/50">
              <tr>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Time</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Method</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Path</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Status</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Duration</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Client</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-slate-400">Error</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800 bg-slate-950/20">
              {items.map((it) => (
                <tr key={it.id}>
                  <td className="px-3 py-2 text-xs text-slate-300 whitespace-nowrap">{it.created_at}</td>
                  <td className="px-3 py-2 text-xs text-slate-200 whitespace-nowrap">{it.method}</td>
                  <td className="px-3 py-2 text-xs text-slate-200">{it.path}</td>
                  <td className="px-3 py-2 text-xs text-slate-200 whitespace-nowrap">{it.status_code}</td>
                  <td className="px-3 py-2 text-xs text-slate-200 whitespace-nowrap">{it.duration_ms ?? '-'}</td>
                  <td className="px-3 py-2 text-xs text-slate-200">{it.client_host ?? '-'}</td>
                  <td className="px-3 py-2 text-xs text-red-300">{it.error ?? ''}</td>
                </tr>
              ))}

              {!loading && items.length === 0 && (
                <tr>
                  <td className="px-3 py-4 text-sm text-slate-400" colSpan={7}>
                    No audit entries found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </main>
  )
}
