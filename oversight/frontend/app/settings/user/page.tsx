'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type Technology = {
  id: string
  name: string
  description?: string | null
  active: boolean
  criteria?: any
  created_at: string
  updated_at: string
}

type MonitoredUser = {
  id: string
  display_name: string
  company_user_id?: string | null
  email?: string | null
  ad_user_principal_name?: string | null
  ad_sam_account_name?: string | null
  site_id?: string | null
  organisation_id?: string | null
  folder_id?: string | null
  active: boolean
  end_dated_at?: string | null
  created_at: string
  updated_at: string
}

type MonitoredUserIdentifier = {
  id: string
  monitored_user_id: string
  technology_id: string
  external_user_id: string
  created_at: string
  updated_at: string
}

type Site = {
  id: string
  name: string
}

type Organisation = {
  id: string
  site_id: string
  name: string
}

type Folder = {
  id: string
  organisation_id: string
  name: string
}

async function fetchTechnologies(): Promise<Technology[]> {
  const res = await apiFetch(`${apiBase}/technologies`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load technologies (${res.status})`)
  return res.json()
}

async function fetchMonitoredUsers(includeInactive: boolean): Promise<MonitoredUser[]> {
  const qs = new URLSearchParams({ include_inactive: includeInactive ? 'true' : 'false' })
  const res = await apiFetch(`${apiBase}/monitored-users?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load monitored users (${res.status})`)
  return res.json()
}

async function createMonitoredUser(payload: Partial<MonitoredUser>): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create monitored user (${res.status})`)
}

async function updateMonitoredUser(id: string, payload: Partial<MonitoredUser>): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update monitored user (${res.status})`)
}

async function upsertIdentifier(payload: { monitored_user_id: string; technology_id: string; external_user_id: string }, existing?: MonitoredUserIdentifier | null) {
  if (existing) {
    const next = String(payload.external_user_id || '').trim()
    if (!next) return
    if (String(existing.external_user_id || '').trim() === next) return
    await updateIdentifier(existing.id, { external_user_id: next })
    return
  }
  await createIdentifier(payload)
}

async function fetchIdentifiers(monitoredUserId: string): Promise<MonitoredUserIdentifier[]> {
  const qs = new URLSearchParams({ monitored_user_id: monitoredUserId })
  const res = await apiFetch(`${apiBase}/monitored-user-identifiers?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load identifiers (${res.status})`)
  return res.json()
}

async function createIdentifier(payload: { monitored_user_id: string; technology_id: string; external_user_id: string }): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-user-identifiers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create identifier (${res.status})`)
}

async function updateIdentifier(id: string, payload: { external_user_id: string }): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-user-identifiers/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update identifier (${res.status})`)
}

async function deleteIdentifier(id: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-user-identifiers/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete identifier (${res.status})`)
}

async function syncAdGroup(payload: {
  site_id?: string | null
  organisation_id?: string | null
  folder_id?: string | null
  members: Array<{ display_name: string; user_principal_name?: string | null; sam_account_name?: string | null; email?: string | null }>
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-users/sync/ad-group`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to sync AD group (${res.status})`)
}

async function fetchSites(): Promise<Site[]> {
  const res = await apiFetch(`${apiBase}/governance/sites`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load sites (${res.status})`)
  return res.json()
}

async function fetchOrganisations(siteId?: string | null): Promise<Organisation[]> {
  const qs = new URLSearchParams()
  if (siteId) qs.set('site_id', siteId)
  const res = await apiFetch(`${apiBase}/governance/organisations?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load organisations (${res.status})`)
  return res.json()
}

async function fetchFolders(orgId?: string | null): Promise<Folder[]> {
  const qs = new URLSearchParams()
  if (orgId) qs.set('organisation_id', orgId)
  const res = await apiFetch(`${apiBase}/governance/folders?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load folders (${res.status})`)
  return res.json()
}

export default function UserSettingsPage() {
  const [tab, setTab] = useState<'users' | 'ad_sync'>('users')

  const [technologies, setTechnologies] = useState<Technology[]>([])
  const [sites, setSites] = useState<Site[]>([])
  const [orgs, setOrgs] = useState<Organisation[]>([])
  const [folders, setFolders] = useState<Folder[]>([])
  const [users, setUsers] = useState<MonitoredUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [includeInactive, setIncludeInactive] = useState(true)
  const [query, setQuery] = useState('')

  const [userDialogOpen, setUserDialogOpen] = useState(false)
  const [editingUser, setEditingUser] = useState<MonitoredUser | null>(null)
  const [savingUser, setSavingUser] = useState(false)
  const [userForm, setUserForm] = useState({
    display_name: '',
    company_user_id: '',
    email: '',
    ad_user_principal_name: '',
    ad_sam_account_name: '',
    site_id: '',
    organisation_id: '',
    folder_id: '',
    active: true,
  })

  const [techUserIds, setTechUserIds] = useState<Record<string, string>>({})

  const [selectedUserId, setSelectedUserId] = useState<string | null>(null)
  const [identifiers, setIdentifiers] = useState<MonitoredUserIdentifier[]>([])
  const [identLoading, setIdentLoading] = useState(false)
  const [identError, setIdentError] = useState<string | null>(null)

  const [identifierForm, setIdentifierForm] = useState({ technology_id: '', external_user_id: '' })
  const [savingIdentifier, setSavingIdentifier] = useState(false)

  const [adSyncSaving, setAdSyncSaving] = useState(false)
  const [adSyncError, setAdSyncError] = useState<string | null>(null)
  const [adSyncForm, setAdSyncForm] = useState({
    site_id: '',
    organisation_id: '',
    folder_id: '',
    membersJson: '[\n  {\n    "display_name": "Jane Doe",\n    "user_principal_name": "jane.doe@company.com",\n    "sam_account_name": "jdoe",\n    "email": "jane.doe@company.com"\n  }\n]',
  })

  const filteredUsers = useMemo(() => {
    const q = String(query || '').trim().toLowerCase()
    if (!q) return users
    return (users || []).filter((u) => {
      const hay = [u.display_name, u.company_user_id, u.email, u.ad_user_principal_name, u.ad_sam_account_name]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [users, query])

  async function reloadAll() {
    setLoading(true)
    setError(null)
    try {
      const [techs, siteRows, rows] = await Promise.all([fetchTechnologies(), fetchSites(), fetchMonitoredUsers(includeInactive)])
      setTechnologies(techs)
      setSites(siteRows)
      setUsers(rows)
    } catch (e: any) {
      setError(e?.message || 'Failed to load user settings')
      setUsers([])
      setTechnologies([])
      setSites([])
    } finally {
      setLoading(false)
    }
  }

  async function reloadOrgs(siteId?: string | null) {
    try {
      const rows = await fetchOrganisations(siteId)
      setOrgs(rows)
    } catch {
      setOrgs([])
    }
  }

  async function reloadFolders(orgId?: string | null) {
    try {
      const rows = await fetchFolders(orgId)
      setFolders(rows)
    } catch {
      setFolders([])
    }
  }

  async function reloadIdentifiers(userId: string) {
    setIdentLoading(true)
    setIdentError(null)
    try {
      const rows = await fetchIdentifiers(userId)
      setIdentifiers(rows)
    } catch (e: any) {
      setIdentError(e?.message || 'Failed to load identifiers')
      setIdentifiers([])
    } finally {
      setIdentLoading(false)
    }
  }

  useEffect(() => {
    reloadAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeInactive])

  useEffect(() => {
    if (!selectedUserId) {
      setIdentifiers([])
      setIdentError(null)
      setIdentLoading(false)
      return
    }
    reloadIdentifiers(selectedUserId)
  }, [selectedUserId])

  function openCreateUser() {
    setEditingUser(null)
    setUserForm({
      display_name: '',
      company_user_id: '',
      email: '',
      ad_user_principal_name: '',
      ad_sam_account_name: '',
      site_id: '',
      organisation_id: '',
      folder_id: '',
      active: true,
    })
    setOrgs([])
    setFolders([])
    setTechUserIds({})
    setUserDialogOpen(true)
  }

  function openEditUser(u: MonitoredUser) {
    setEditingUser(u)
    setUserForm({
      display_name: u.display_name || '',
      company_user_id: u.company_user_id || '',
      email: u.email || '',
      ad_user_principal_name: u.ad_user_principal_name || '',
      ad_sam_account_name: u.ad_sam_account_name || '',
      site_id: u.site_id || '',
      organisation_id: u.organisation_id || '',
      folder_id: u.folder_id || '',
      active: Boolean(u.active),
    })
    const siteId = u.site_id || null
    const orgId = u.organisation_id || null
    void reloadOrgs(siteId)
    void reloadFolders(orgId)
    // Load existing identifiers for this user and map to technology inputs.
    setTechUserIds({})
    void (async () => {
      try {
        const rows = await fetchIdentifiers(u.id)
        const byTech: Record<string, string> = {}
        for (const it of rows || []) {
          if (it.technology_id) byTech[it.technology_id] = String(it.external_user_id || '')
        }
        setTechUserIds(byTech)
      } catch {
        setTechUserIds({})
      }
    })()
    setUserDialogOpen(true)
  }

  function setLocationFromSite(siteId: string) {
    setUserForm((s) => ({ ...s, site_id: siteId, organisation_id: '', folder_id: '' }))
    setFolders([])
    void reloadOrgs(siteId || null)
  }

  function setLocationFromOrg(orgId: string) {
    const org = (orgs || []).find((o) => o.id === orgId)
    setUserForm((s) => ({ ...s, site_id: org?.site_id || s.site_id, organisation_id: orgId, folder_id: '' }))
    void reloadFolders(orgId || null)
  }

  function setLocationFromFolder(folderId: string) {
    const f = (folders || []).find((x) => x.id === folderId)
    const org = (orgs || []).find((o) => o.id === (f?.organisation_id || ''))
    setUserForm((s) => ({
      ...s,
      site_id: org?.site_id || s.site_id,
      organisation_id: f?.organisation_id || s.organisation_id,
      folder_id: folderId,
    }))
  }

  function setAdSyncLocationFromSite(siteId: string) {
    setAdSyncForm((s) => ({ ...s, site_id: siteId, organisation_id: '', folder_id: '' }))
    setFolders([])
    void reloadOrgs(siteId || null)
  }

  function setAdSyncLocationFromOrg(orgId: string) {
    const org = (orgs || []).find((o) => o.id === orgId)
    setAdSyncForm((s) => ({ ...s, site_id: org?.site_id || s.site_id, organisation_id: orgId, folder_id: '' }))
    void reloadFolders(orgId || null)
  }

  function setAdSyncLocationFromFolder(folderId: string) {
    const f = (folders || []).find((x) => x.id === folderId)
    const org = (orgs || []).find((o) => o.id === (f?.organisation_id || ''))
    setAdSyncForm((s) => ({
      ...s,
      site_id: org?.site_id || s.site_id,
      organisation_id: f?.organisation_id || s.organisation_id,
      folder_id: folderId,
    }))
  }

  async function saveUser() {
    setSavingUser(true)
    setError(null)
    try {
      // Option A: if a technology has a user_id_field configured, treat that value as the canonical company_user_id.
      const configuredTechs = (technologies || []).filter((t) => {
        const c = (t.criteria ?? {}) as any
        const single = typeof c.user_id_field === 'string' ? String(c.user_id_field || '').trim() : ''
        const legacy = Array.isArray(c.user_id_fields) ? String(c.user_id_fields[0] || '').trim() : ''
        return Boolean(t.active) && Boolean(single || legacy)
      })

      const techValues = configuredTechs
        .map((t) => ({ techId: t.id, value: String(techUserIds[t.id] || '').trim() }))
        .filter((x) => x.value)

      const explicitCompanyId = String(userForm.company_user_id || '').trim()
      const derivedCompanyId = techValues.length > 0 ? techValues[0].value : ''

      if (explicitCompanyId && derivedCompanyId && explicitCompanyId !== derivedCompanyId) {
        throw new Error('Company user id must match the Technology User ID (per-technology mapping)')
      }

      const payload: any = {
        display_name: String(userForm.display_name || '').trim(),
        company_user_id: (explicitCompanyId || derivedCompanyId || '').trim() || null,
        email: String(userForm.email || '').trim() || null,
        ad_user_principal_name: String(userForm.ad_user_principal_name || '').trim() || null,
        ad_sam_account_name: String(userForm.ad_sam_account_name || '').trim() || null,
        site_id: String(userForm.site_id || '').trim() || null,
        organisation_id: String(userForm.organisation_id || '').trim() || null,
        folder_id: String(userForm.folder_id || '').trim() || null,
        active: Boolean(userForm.active),
      }

      if (!payload.display_name) throw new Error('Display name is required')

      let savedUserId: string
      if (editingUser) {
        await updateMonitoredUser(editingUser.id, payload)
        savedUserId = editingUser.id
      } else {
        await createMonitoredUser(payload)
        // Reload so we can find the new user id (API doesn't return it)
        const rows = await fetchMonitoredUsers(includeInactive)
        const created = (rows || []).find((u) => String(u.display_name || '').trim() === payload.display_name)
        if (!created) throw new Error('User created but could not be reloaded')
        savedUserId = created.id
      }

      // Upsert identifiers for technologies with configured user_id_field.
      if (techValues.length > 0) {
        const existing = await fetchIdentifiers(savedUserId)
        const existingByTech: Record<string, MonitoredUserIdentifier> = {}
        for (const it of existing || []) {
          if (it.technology_id) existingByTech[it.technology_id] = it
        }

        for (const tv of techValues) {
          await upsertIdentifier(
            { monitored_user_id: savedUserId, technology_id: tv.techId, external_user_id: tv.value },
            existingByTech[tv.techId] || null
          )
        }
      }

      setUserDialogOpen(false)
      await reloadAll()
    } catch (e: any) {
      setError(e?.message || 'Failed to save monitored user')
    } finally {
      setSavingUser(false)
    }
  }

  async function toggleUserActive(u: MonitoredUser) {
    setError(null)
    try {
      await updateMonitoredUser(u.id, { active: !u.active })
      await reloadAll()
    } catch (e: any) {
      setError(e?.message || 'Failed to update user')
    }
  }

  async function addIdentifier() {
    if (!selectedUserId) return
    setSavingIdentifier(true)
    setIdentError(null)
    try {
      const techId = String(identifierForm.technology_id || '').trim()
      const externalId = String(identifierForm.external_user_id || '').trim()
      if (!techId) throw new Error('Technology is required')
      if (!externalId) throw new Error('External user id is required')
      await createIdentifier({ monitored_user_id: selectedUserId, technology_id: techId, external_user_id: externalId })
      setIdentifierForm({ technology_id: '', external_user_id: '' })
      await reloadIdentifiers(selectedUserId)
    } catch (e: any) {
      setIdentError(e?.message || 'Failed to add identifier')
    } finally {
      setSavingIdentifier(false)
    }
  }

  async function editIdentifier(item: MonitoredUserIdentifier) {
    const nextVal = window.prompt('External user id', item.external_user_id)
    if (nextVal === null) return
    const v = String(nextVal || '').trim()
    if (!v) return
    setIdentError(null)
    try {
      await updateIdentifier(item.id, { external_user_id: v })
      if (selectedUserId) await reloadIdentifiers(selectedUserId)
    } catch (e: any) {
      setIdentError(e?.message || 'Failed to update identifier')
    }
  }

  async function removeIdentifier(item: MonitoredUserIdentifier) {
    const ok = window.confirm('Delete this identifier?')
    if (!ok) return
    setIdentError(null)
    try {
      await deleteIdentifier(item.id)
      if (selectedUserId) await reloadIdentifiers(selectedUserId)
    } catch (e: any) {
      setIdentError(e?.message || 'Failed to delete identifier')
    }
  }

  async function runAdSync() {
    setAdSyncSaving(true)
    setAdSyncError(null)
    try {
      let members: any = []
      try {
        members = JSON.parse(String(adSyncForm.membersJson || '').trim() || '[]')
      } catch {
        throw new Error('Members JSON must be valid JSON')
      }
      if (!Array.isArray(members)) throw new Error('Members JSON must be an array')

      const payload = {
        site_id: String(adSyncForm.site_id || '').trim() || null,
        organisation_id: String(adSyncForm.organisation_id || '').trim() || null,
        folder_id: String(adSyncForm.folder_id || '').trim() || null,
        members,
      }
      await syncAdGroup(payload)
      await reloadAll()
    } catch (e: any) {
      setAdSyncError(e?.message || 'Failed to sync AD group')
    } finally {
      setAdSyncSaving(false)
    }
  }

  return (
    <main>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-100">User Settings</h1>
        <p className="mt-1 text-sm text-slate-400">Monitored users directory and attribution identifiers.</p>
      </div>

      <div className="mb-4 flex gap-2">
        <button
          className={
            tab === 'users'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('users')}
        >
          Monitored Users
        </button>
        <button
          className={
            tab === 'ad_sync'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('ad_sync')}
        >
          AD Group Sync
        </button>
      </div>

      {(error || adSyncError || identError) && (
        <div className="rounded-md bg-red-50 p-4 mb-4">
          <p className="text-sm text-red-700">{error || adSyncError || identError}</p>
        </div>
      )}

      {tab === 'ad_sync' ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="mb-4">
            <div className="text-lg font-semibold text-slate-100">AD Group Sync (Import)</div>
            <div className="text-sm text-slate-400 mt-1">
              Paste a membership list from AD export/script. Users not present will be end-dated for the specified location.
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Site (optional)</label>
              <select
                value={adSyncForm.site_id}
                onChange={(e) => setAdSyncLocationFromSite(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={adSyncSaving}
              >
                <option value="">All sites</option>
                {(sites || []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Organisation (optional)</label>
              <select
                value={adSyncForm.organisation_id}
                onChange={(e) => setAdSyncLocationFromOrg(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={adSyncSaving || !adSyncForm.site_id}
              >
                <option value="">All organisations</option>
                {(orgs || []).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Folder (optional)</label>
              <select
                value={adSyncForm.folder_id}
                onChange={(e) => setAdSyncLocationFromFolder(e.target.value)}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={adSyncSaving || !adSyncForm.organisation_id}
              >
                <option value="">All folders</option>
                {(folders || []).map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="mt-4">
            <label className="block text-xs font-medium text-slate-300 mb-1">Members JSON</label>
            <textarea
              value={adSyncForm.membersJson}
              onChange={(e) => setAdSyncForm((s) => ({ ...s, membersJson: e.target.value }))}
              className="w-full h-64 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 font-mono text-xs"
              disabled={adSyncSaving}
            />
          </div>

          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
              onClick={() => reloadAll()}
              disabled={adSyncSaving}
            >
              Reload
            </button>
            <button
              className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
              onClick={() => runAdSync()}
              disabled={adSyncSaving}
            >
              {adSyncSaving ? 'Syncing…' : 'Sync'}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <div className="mb-4 flex items-start justify-between gap-4">
              <div>
                <div className="text-lg font-semibold text-slate-100">Monitored Users</div>
                <div className="text-sm text-slate-400 mt-1">Directory of monitored users (manual or AD synced) with lifecycle.</div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                  onClick={() => reloadAll()}
                  disabled={loading}
                >
                  Refresh
                </button>
                <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm" onClick={() => openCreateUser()}>
                  Add
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-300 mb-1">Search</label>
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  placeholder="Name, email, UPN, SAM"
                />
              </div>
              <div className="flex items-end gap-2">
                <label className="flex items-center gap-2 text-sm text-slate-300">
                  <input
                    type="checkbox"
                    checked={includeInactive}
                    onChange={(e) => setIncludeInactive(e.target.checked)}
                    className="h-4 w-4"
                  />
                  Include inactive
                </label>
              </div>
            </div>

            {loading ? (
              <div className="text-center py-8 text-slate-400">Loading…</div>
            ) : filteredUsers.length === 0 ? (
              <div className="text-center py-8 text-slate-400">No monitored users found.</div>
            ) : (
              <div className="space-y-2">
                {filteredUsers.map((u) => (
                  <div
                    key={u.id}
                    className={
                      selectedUserId === u.id
                        ? 'p-4 border border-slate-700 rounded-lg bg-slate-950/40'
                        : 'p-4 border border-slate-800 rounded-lg bg-slate-950/30'
                    }
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <div className="font-medium text-slate-100">{u.display_name}</div>
                        <div className="text-xs text-slate-400 mt-1">
                          Active: {String(Boolean(u.active))}
                          {u.end_dated_at ? ` • End-dated: ${u.end_dated_at}` : ''}
                        </div>
                        {(u.email || u.ad_user_principal_name || u.ad_sam_account_name || u.company_user_id) && (
                          <div className="text-xs text-slate-400 mt-1">
                            {u.company_user_id ? `Company ID: ${u.company_user_id}` : ''}
                            {u.email ? `Email: ${u.email}` : ''}
                            {u.ad_user_principal_name ? ` • UPN: ${u.ad_user_principal_name}` : ''}
                            {u.ad_sam_account_name ? ` • SAM: ${u.ad_sam_account_name}` : ''}
                          </div>
                        )}
                        {(u.folder_id || u.organisation_id || u.site_id) && (
                          <div className="text-xs text-slate-400 mt-1">
                            {u.folder_id ? `Folder: ${u.folder_id}` : u.organisation_id ? `Org: ${u.organisation_id}` : u.site_id ? `Site: ${u.site_id}` : ''}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                          onClick={() => {
                            setSelectedUserId(u.id)
                            setIdentifierForm((s) => ({ ...s, technology_id: '' }))
                          }}
                        >
                          Select
                        </button>
                        <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs" onClick={() => openEditUser(u)}>
                          Edit
                        </button>
                        <button
                          className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                          onClick={() => toggleUserActive(u)}
                        >
                          {u.active ? 'End-date' : 'Reactivate'}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
            <div className="mb-3">
              <div className="text-lg font-semibold text-slate-100">Identifiers</div>
              <div className="text-sm text-slate-400 mt-1">Technology-specific IDs used to attribute ingested recordings.</div>
            </div>

            {!selectedUserId ? (
              <div className="text-sm text-slate-300">Select a monitored user to manage identifiers.</div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-2">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Technology</label>
                    <select
                      value={identifierForm.technology_id}
                      onChange={(e) => setIdentifierForm((s) => ({ ...s, technology_id: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      disabled={savingIdentifier}
                    >
                      <option value="">Select…</option>
                      {(technologies || [])
                        .filter((t) => Boolean(t.active))
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">External user id</label>
                    <input
                      value={identifierForm.external_user_id}
                      onChange={(e) => setIdentifierForm((s) => ({ ...s, external_user_id: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      disabled={savingIdentifier}
                      placeholder="e.g. agent id / extension / user key"
                    />
                  </div>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                    onClick={() => addIdentifier()}
                    disabled={savingIdentifier}
                  >
                    {savingIdentifier ? 'Adding…' : 'Add Identifier'}
                  </button>
                </div>

                <div className="mt-4">
                  {identLoading ? (
                    <div className="text-center py-6 text-slate-400">Loading…</div>
                  ) : identifiers.length === 0 ? (
                    <div className="text-sm text-slate-400">No identifiers yet.</div>
                  ) : (
                    <div className="space-y-2">
                      {identifiers.map((it) => (
                        <div key={it.id} className="p-3 border border-slate-800 rounded-lg bg-slate-950/30">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <div className="text-sm text-slate-100 font-medium">{it.external_user_id}</div>
                              <div className="text-xs text-slate-400 mt-1">
                                Technology:{' '}
                                {(technologies || []).find((t) => t.id === it.technology_id)?.name || it.technology_id}
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                                onClick={() => editIdentifier(it)}
                              >
                                Edit
                              </button>
                              <button
                                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                                onClick={() => removeIdentifier(it)}
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {userDialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-2xl rounded-lg border border-slate-800 bg-slate-950 p-5">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <div className="text-lg font-semibold text-slate-100">{editingUser ? 'Edit Monitored User' : 'Add Monitored User'}</div>
                <div className="text-sm text-slate-400">Manual users or AD-mapped identities with lifecycle.</div>
              </div>
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setUserDialogOpen(false)}
                disabled={savingUser}
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Display name</label>
                <input
                  value={userForm.display_name}
                  onChange={(e) => setUserForm((s) => ({ ...s, display_name: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Company user id</label>
                <input
                  value={userForm.company_user_id}
                  onChange={(e) => setUserForm((s) => ({ ...s, company_user_id: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser}
                />
              </div>

              {(technologies || [])
                .filter((t) => {
                  const c = (t.criteria ?? {}) as any
                  const single = typeof c.user_id_field === 'string' ? String(c.user_id_field || '').trim() : ''
                  const legacy = Array.isArray(c.user_id_fields) ? String(c.user_id_fields[0] || '').trim() : ''
                  return Boolean(t.active) && Boolean(single || legacy)
                })
                .map((t) => {
                  const c = (t.criteria ?? {}) as any
                  const field = (typeof c.user_id_field === 'string' && String(c.user_id_field || '').trim())
                    ? String(c.user_id_field || '').trim()
                    : (Array.isArray(c.user_id_fields) ? String(c.user_id_fields[0] || '').trim() : '')
                  return (
                    <div key={t.id}>
                      <label className="block text-xs font-medium text-slate-300 mb-1">{t.name} {field}</label>
                      <input
                        value={String(techUserIds[t.id] || '')}
                        onChange={(e) => setTechUserIds((s) => ({ ...s, [t.id]: e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                        disabled={savingUser}
                        placeholder={field}
                      />
                    </div>
                  )
                })}
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Email</label>
                <input
                  value={userForm.email}
                  onChange={(e) => setUserForm((s) => ({ ...s, email: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">AD UPN</label>
                <input
                  value={userForm.ad_user_principal_name}
                  onChange={(e) => setUserForm((s) => ({ ...s, ad_user_principal_name: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">AD SAM</label>
                <input
                  value={userForm.ad_sam_account_name}
                  onChange={(e) => setUserForm((s) => ({ ...s, ad_sam_account_name: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Site (optional)</label>
                <select
                  value={userForm.site_id}
                  onChange={(e) => setLocationFromSite(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser}
                >
                  <option value="">None</option>
                  {(sites || []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Organisation (optional)</label>
                <select
                  value={userForm.organisation_id}
                  onChange={(e) => setLocationFromOrg(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser || !userForm.site_id}
                >
                  <option value="">None</option>
                  {(orgs || []).map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-300 mb-1">Folder (optional)</label>
                <select
                  value={userForm.folder_id}
                  onChange={(e) => setLocationFromFolder(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={savingUser || !userForm.organisation_id}
                >
                  <option value="">None</option>
                  {(folders || []).map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-2 flex items-center gap-2 mt-2">
                <input
                  type="checkbox"
                  checked={Boolean(userForm.active)}
                  onChange={(e) => setUserForm((s) => ({ ...s, active: e.target.checked }))}
                  className="h-4 w-4"
                  disabled={savingUser}
                />
                <span className="text-sm text-slate-300">Active</span>
              </div>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setUserDialogOpen(false)}
                disabled={savingUser}
              >
                Cancel
              </button>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => saveUser()}
                disabled={savingUser}
              >
                {savingUser ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  )
}
