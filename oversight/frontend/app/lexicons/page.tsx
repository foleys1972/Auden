'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type SeverityLevel = 'low' | 'medium' | 'high' | 'info'

type Lexicon = {
  id: string
  name: string
  phrase: string
  category?: string | null
  severity?: SeverityLevel | string | null
  description?: string | null
}

type CategorySetting = {
  id: string
  category_name: string
  result_on_match: 'PASS' | 'FAIL'
  description?: string | null
  active: boolean
  created_at: string
  updated_at: string
}

async function fetchLexicons(query: string): Promise<Lexicon[]> {
  const qs = new URLSearchParams()
  if (query.trim()) qs.set('query', query.trim())
  const res = await apiFetch(`${apiBase}/lexicons?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load lexicons (${res.status})`)
  return res.json()
}

async function fetchCategories(): Promise<CategorySetting[]> {
  const res = await apiFetch(`${apiBase}/category-settings`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load categories (${res.status})`)
  return res.json()
}

async function createLexicon(payload: {
  name: string
  phrase: string
  category?: string | null
  severity?: string | null
  description?: string | null
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/lexicons`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create lexicon (${res.status})`)
}

async function updateLexicon(id: string, payload: {
  name?: string
  phrase?: string
  category?: string | null
  severity?: string | null
  description?: string | null
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/lexicons/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update lexicon (${res.status})`)
}

async function deleteLexicon(id: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/lexicons/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete lexicon (${res.status})`)
}

async function createCategory(payload: {
  category_name: string
  result_on_match: 'PASS' | 'FAIL'
  description?: string | null
  active: boolean
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/category-settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create category (${res.status})`)
}

async function updateCategory(id: string, payload: {
  category_name?: string
  result_on_match?: 'PASS' | 'FAIL'
  description?: string | null
  active?: boolean
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/category-settings/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update category (${res.status})`)
}

async function deleteCategory(id: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/category-settings/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete category (${res.status})`)
}

export default function LexiconsPage() {
  const [tab, setTab] = useState<'lexicons' | 'categories'>('lexicons')

  const [lexiconQuery, setLexiconQuery] = useState('')
  const [lexicons, setLexicons] = useState<Lexicon[]>([])
  const [loadingLexicons, setLoadingLexicons] = useState(false)
  const [lexiconError, setLexiconError] = useState<string | null>(null)

  const [lexiconDialogOpen, setLexiconDialogOpen] = useState(false)
  const [editingLexicon, setEditingLexicon] = useState<Lexicon | null>(null)
  const [lexiconSaving, setLexiconSaving] = useState(false)
  const [lexiconForm, setLexiconForm] = useState({
    name: '',
    phrase: '',
    category: '',
    severity: '' as string,
    description: '',
  })

  const [categories, setCategories] = useState<CategorySetting[]>([])
  const [loadingCategories, setLoadingCategories] = useState(false)
  const [categoryError, setCategoryError] = useState<string | null>(null)

  const [categoryDialogOpen, setCategoryDialogOpen] = useState(false)
  const [editingCategory, setEditingCategory] = useState<CategorySetting | null>(null)
  const [categorySaving, setCategorySaving] = useState(false)
  const [categoryForm, setCategoryForm] = useState({
    category_name: '',
    result_on_match: 'FAIL' as 'PASS' | 'FAIL',
    description: '',
    active: true,
  })

  const activeCategories = useMemo(() => categories.filter((c) => c.active), [categories])

  async function reloadLexicons() {
    setLoadingLexicons(true)
    setLexiconError(null)
    try {
      const data = await fetchLexicons(lexiconQuery)
      setLexicons(data)
    } catch (e: any) {
      setLexiconError(e?.message || 'Failed to load lexicons')
      setLexicons([])
    } finally {
      setLoadingLexicons(false)
    }
  }

  async function reloadCategories() {
    setLoadingCategories(true)
    setCategoryError(null)
    try {
      const data = await fetchCategories()
      setCategories(data)
    } catch (e: any) {
      setCategoryError(e?.message || 'Failed to load categories')
      setCategories([])
    } finally {
      setLoadingCategories(false)
    }
  }

  useEffect(() => {
    reloadCategories()
  }, [])

  useEffect(() => {
    reloadLexicons()
  }, [lexiconQuery])

  function openCreateLexicon() {
    setEditingLexicon(null)
    setLexiconForm({ name: '', phrase: '', category: '', severity: '', description: '' })
    setLexiconDialogOpen(true)
  }

  function openEditLexicon(l: Lexicon) {
    setEditingLexicon(l)
    setLexiconForm({
      name: l.name || '',
      phrase: l.phrase || '',
      category: (l.category as string) || '',
      severity: (l.severity as string) || '',
      description: (l.description as string) || '',
    })
    setLexiconDialogOpen(true)
  }

  async function submitLexicon() {
    if (!lexiconForm.name.trim() || !lexiconForm.phrase.trim()) {
      setLexiconError('Name and phrase are required')
      return
    }

    setLexiconSaving(true)
    setLexiconError(null)
    try {
      const payload = {
        name: lexiconForm.name.trim(),
        phrase: lexiconForm.phrase.trim(),
        category: lexiconForm.category.trim() ? lexiconForm.category.trim() : null,
        severity: lexiconForm.severity.trim() ? lexiconForm.severity.trim() : null,
        description: lexiconForm.description.trim() ? lexiconForm.description.trim() : null,
      }

      if (editingLexicon) {
        await updateLexicon(editingLexicon.id, payload)
      } else {
        await createLexicon(payload)
      }

      setLexiconDialogOpen(false)
      await reloadLexicons()
    } catch (e: any) {
      setLexiconError(e?.message || 'Failed to save lexicon')
    } finally {
      setLexiconSaving(false)
    }
  }

  async function handleDeleteLexicon(l: Lexicon) {
    const ok = window.confirm(`Delete lexicon "${l.name}"?`)
    if (!ok) return
    setLexiconError(null)
    try {
      await deleteLexicon(l.id)
      await reloadLexicons()
    } catch (e: any) {
      setLexiconError(e?.message || 'Failed to delete lexicon')
    }
  }

  function openCreateCategory() {
    setEditingCategory(null)
    setCategoryForm({ category_name: '', result_on_match: 'FAIL', description: '', active: true })
    setCategoryDialogOpen(true)
  }

  function openEditCategory(c: CategorySetting) {
    setEditingCategory(c)
    setCategoryForm({
      category_name: c.category_name || '',
      result_on_match: c.result_on_match,
      description: (c.description as string) || '',
      active: Boolean(c.active),
    })
    setCategoryDialogOpen(true)
  }

  async function submitCategory() {
    if (!categoryForm.category_name.trim()) {
      setCategoryError('Category name is required')
      return
    }

    setCategorySaving(true)
    setCategoryError(null)
    try {
      const payload = {
        category_name: categoryForm.category_name.trim(),
        result_on_match: categoryForm.result_on_match,
        description: categoryForm.description.trim() ? categoryForm.description.trim() : null,
        active: categoryForm.active,
      }

      if (editingCategory) {
        await updateCategory(editingCategory.id, payload)
      } else {
        await createCategory(payload)
      }

      setCategoryDialogOpen(false)
      await reloadCategories()
    } catch (e: any) {
      setCategoryError(e?.message || 'Failed to save category')
    } finally {
      setCategorySaving(false)
    }
  }

  async function handleDeleteCategory(c: CategorySetting) {
    const ok = window.confirm(`Delete category "${c.category_name}"?`)
    if (!ok) return
    setCategoryError(null)
    try {
      await deleteCategory(c.id)
      await reloadCategories()
    } catch (e: any) {
      setCategoryError(e?.message || 'Failed to delete category')
    }
  }

  return (
    <main>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-100">Lexicons</h1>
        <p className="mt-1 text-sm text-slate-400">Manage lexicon terms and category matching behavior.</p>
      </div>

      <div className="mb-4 flex gap-2">
        <button
          className={
            tab === 'lexicons'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('lexicons')}
        >
          Lexicons
        </button>
        <button
          className={
            tab === 'categories'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('categories')}
        >
          Categories
        </button>
      </div>

      {tab === 'lexicons' ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 mb-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">Lexicons</h2>
              <p className="text-sm text-slate-400">Create, edit, and manage lexicon terms.</p>
            </div>
            <div className="w-full md:w-[520px] flex gap-2">
              <input
                value={lexiconQuery}
                onChange={(e) => setLexiconQuery(e.target.value)}
                placeholder="Search lexicons..."
                className="flex-1 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
              />
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => openCreateLexicon()}
              >
                Add
              </button>
            </div>
          </div>

          {lexiconError && (
            <div className="rounded-md bg-red-50 p-4 mb-4">
              <p className="text-sm text-red-700">{lexiconError}</p>
            </div>
          )}

          {loadingLexicons ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : lexicons.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No lexicons found.</div>
          ) : (
            <div className="space-y-2">
              {lexicons.map((l) => (
                <div key={l.id} className="p-4 border border-slate-800 rounded-lg bg-slate-950/30">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-100">{l.name}</div>
                      <div className="text-sm text-slate-300 mt-1">Phrase: <span className="font-mono">{l.phrase}</span></div>
                      <div className="text-xs text-slate-400 mt-1">
                        Category: {l.category || '-'} • Severity: {l.severity || '-'}
                      </div>
                      {l.description && <div className="text-xs text-slate-400 mt-1">{l.description}</div>}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                        onClick={() => openEditLexicon(l)}
                      >
                        Edit
                      </button>
                      <button
                        className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() => handleDeleteLexicon(l)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {lexiconDialogOpen && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
              <div className="w-full max-w-xl rounded-lg border border-slate-800 bg-slate-950 p-5">
                <div className="flex items-start justify-between gap-4 mb-4">
                  <div>
                    <div className="text-lg font-semibold text-slate-100">
                      {editingLexicon ? 'Edit Lexicon' : 'Add Lexicon'}
                    </div>
                    <div className="text-sm text-slate-400">Define phrases to match against transcriptions.</div>
                  </div>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setLexiconDialogOpen(false)}
                    disabled={lexiconSaving}
                  >
                    Close
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                    <input
                      value={lexiconForm.name}
                      onChange={(e) => setLexiconForm((v) => ({ ...v, name: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Phrase</label>
                    <input
                      value={lexiconForm.phrase}
                      onChange={(e) => setLexiconForm((v) => ({ ...v, phrase: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Category</label>
                    <input
                      value={lexiconForm.category}
                      onChange={(e) => setLexiconForm((v) => ({ ...v, category: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Severity</label>
                    <select
                      value={lexiconForm.severity}
                      onChange={(e) => setLexiconForm((v) => ({ ...v, severity: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    >
                      <option value="">(none)</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="info">info</option>
                    </select>
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Description</label>
                    <textarea
                      value={lexiconForm.description}
                      onChange={(e) => setLexiconForm((v) => ({ ...v, description: e.target.value }))}
                      rows={3}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                </div>

                {lexiconError && (
                  <div className="rounded-md bg-red-50 p-3 mt-4">
                    <p className="text-sm text-red-700">{lexiconError}</p>
                  </div>
                )}

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setLexiconDialogOpen(false)}
                    disabled={lexiconSaving}
                  >
                    Cancel
                  </button>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                    onClick={() => submitLexicon()}
                    disabled={lexiconSaving}
                  >
                    {lexiconSaving ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">Category Settings</h2>
              <p className="text-sm text-slate-400">Active categories: {activeCategories.length}</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => reloadCategories()}
              >
                Refresh
              </button>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => openCreateCategory()}
              >
                Add
              </button>
            </div>
          </div>

          {categoryError && (
            <div className="rounded-md bg-red-50 p-4 mb-4">
              <p className="text-sm text-red-700">{categoryError}</p>
            </div>
          )}

          {loadingCategories ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : categories.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No categories configured.</div>
          ) : (
            <div className="space-y-2">
              {categories.map((c) => (
                <div key={c.id} className="p-4 border border-slate-800 rounded-lg bg-slate-950/30">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-100">{c.category_name}</div>
                      <div className="text-xs text-slate-400 mt-1">Result on match: {c.result_on_match} • Active: {String(c.active)}</div>
                      {c.description && <div className="text-xs text-slate-400 mt-1">{c.description}</div>}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                        onClick={() => openEditCategory(c)}
                      >
                        Edit
                      </button>
                      <button
                        className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() => handleDeleteCategory(c)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {categoryDialogOpen && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
              <div className="w-full max-w-xl rounded-lg border border-slate-800 bg-slate-950 p-5">
                <div className="flex items-start justify-between gap-4 mb-4">
                  <div>
                    <div className="text-lg font-semibold text-slate-100">
                      {editingCategory ? 'Edit Category' : 'Add Category'}
                    </div>
                    <div className="text-sm text-slate-400">Configure how categories affect pass/fail decisions.</div>
                  </div>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setCategoryDialogOpen(false)}
                    disabled={categorySaving}
                  >
                    Close
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Category name</label>
                    <input
                      value={categoryForm.category_name}
                      onChange={(e) => setCategoryForm((v) => ({ ...v, category_name: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Result on match</label>
                    <select
                      value={categoryForm.result_on_match}
                      onChange={(e) => setCategoryForm((v) => ({ ...v, result_on_match: e.target.value as 'PASS' | 'FAIL' }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    >
                      <option value="FAIL">FAIL</option>
                      <option value="PASS">PASS</option>
                    </select>
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Description</label>
                    <textarea
                      value={categoryForm.description}
                      onChange={(e) => setCategoryForm((v) => ({ ...v, description: e.target.value }))}
                      rows={3}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div className="md:col-span-2 flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={categoryForm.active}
                      onChange={(e) => setCategoryForm((v) => ({ ...v, active: e.target.checked }))}
                      className="h-4 w-4"
                    />
                    <span className="text-sm text-slate-300">Active</span>
                  </div>
                </div>

                {categoryError && (
                  <div className="rounded-md bg-red-50 p-3 mt-4">
                    <p className="text-sm text-red-700">{categoryError}</p>
                  </div>
                )}

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setCategoryDialogOpen(false)}
                    disabled={categorySaving}
                  >
                    Cancel
                  </button>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                    onClick={() => submitCategory()}
                    disabled={categorySaving}
                  >
                    {categorySaving ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </main>
  )
}
