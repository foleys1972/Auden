'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type CaseItem = {
  id: string
  title: string
  description?: string | null
  status: string
  legal_hold: boolean
  created_at: string
}

async function fetchCases(): Promise<CaseItem[]> {
  const res = await apiFetch(`${apiBase}/cases`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load cases (${res.status})`)
  return res.json()
}

async function createCase(payload: { title: string; description?: string }): Promise<void> {
  const res = await apiFetch(`${apiBase}/cases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create case (${res.status})`)
}

export default function CaseManagementPage() {
  const [items, setItems] = useState<CaseItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)

  async function reload() {
    setLoading(true)
    setError(null)
    try {
      const data = await fetchCases()
      setItems(data)
    } catch (e: any) {
      setError(e?.message || 'Failed to load cases')
      setItems([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    reload()
  }, [])

  return (
    <main>
      <div className="max-w-7xl">
        <div className="mb-6">
          <h1 className="text-2xl font-semibold text-slate-100">Case Management</h1>
          <p className="mt-1 text-sm text-slate-400">Create cases and attach alerts for review.</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="text-sm font-medium text-slate-200">Create Case</div>
          <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Title</label>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Description</label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              />
            </div>
          </div>

          <div className="mt-4 flex justify-end gap-2">
            <button
              className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
              onClick={reload}
              disabled={loading || saving}
            >
              Refresh
            </button>
            <button
              className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
              onClick={async () => {
                if (!title.trim()) return
                setSaving(true)
                try {
                  await createCase({ title: title.trim(), description: description.trim() || undefined })
                  setTitle('')
                  setDescription('')
                  await reload()
                } catch (e: any) {
                  setError(e?.message || 'Failed to create case')
                } finally {
                  setSaving(false)
                }
              }}
              disabled={loading || saving}
            >
              {saving ? 'Creating…' : 'Create'}
            </button>
          </div>
        </div>

        {error && <div className="mt-4 text-sm text-red-400">{error}</div>}

        <div className="mt-6 rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="text-sm font-medium text-slate-200">Cases</div>

          {loading ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : items.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No cases yet.</div>
          ) : (
            <div className="mt-4 space-y-2">
              {items.map((c) => (
                <div key={c.id} className="rounded-md border border-slate-800 bg-slate-950/30 px-4 py-3">
                  <a className="text-sm font-medium text-slate-100 underline" href={`/case?id=${encodeURIComponent(c.id)}`}>
                    {c.title}
                  </a>
                  <div className="text-xs text-slate-400 mt-1">Status: {c.status} • Legal hold: {String(c.legal_hold)}</div>
                  <div className="text-xs text-slate-500 mt-1">Created: {c.created_at}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  )
}
