'use client'

import { FormEvent, useCallback, useEffect, useState } from 'react'
import { API_URL, apiError, apiFetch } from '@/lib/http'
import { useAuth } from '@/components/AuthGate'

type Account = {
  id: string
  username: string
  display_name?: string | null
  email?: string | null
  role: string
  auth_source: string
  active: boolean
  locked: boolean
  last_login_at?: string | null
}

const ROLES: { role: string; label: string; does: string }[] = [
  { role: 'reviewer', label: 'Reviewer', does: 'Reviews calls and alerts, works cases, listens to audio.' },
  { role: 'supervisor', label: 'Supervisor', does: 'As a reviewer, and can export and read the audit trail.' },
  { role: 'auditor', label: 'Auditor', does: 'Reads everything, including the audit trail. Changes nothing.' },
  { role: 'admin', label: 'Administrator', does: 'Everything, including settings, lexicons and accounts.' },
]

const field = 'w-full rounded-md border border-[var(--auden-border)] px-3 py-2 text-sm'
const label = 'mb-1 block text-xs font-medium text-[var(--auden-secondary)]'
const quiet = 'rounded-md border border-[var(--auden-border)] px-2 py-1 text-xs text-[var(--auden-secondary)] hover:bg-[var(--auden-hover)] disabled:opacity-50'

export default function AccountsPage() {
  const { me, can } = useAuth()
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [role, setRole] = useState('reviewer')
  const [password, setPassword] = useState('')
  const [resetFor, setResetFor] = useState<string | null>(null)
  const [resetPassword, setResetPassword] = useState('')

  const reload = useCallback(async () => {
    const res = await apiFetch(`${API_URL}/users`, { cache: 'no-store' })
    if (!res.ok) throw new Error(await apiError(res, `Could not list accounts (${res.status})`))
    setAccounts(await res.json())
  }, [])

  useEffect(() => {
    if (!can('users.manage')) {
      setLoading(false)
      return
    }
    reload()
      .catch((err: any) => setError(err?.message || 'Could not list accounts'))
      .finally(() => setLoading(false))
  }, [reload, can])

  async function send(path: string, method: string, body: unknown, failure: string): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      const res = await apiFetch(`${API_URL}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error(await apiError(res, failure))
      await reload()
      return true
    } catch (err: any) {
      setError(err?.message || failure)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    const made = await send(
      '/users', 'POST',
      { username: username.trim(), display_name: displayName.trim() || undefined, role, password },
      'Could not create the account',
    )
    if (made) {
      setUsername('')
      setDisplayName('')
      setPassword('')
      setRole('reviewer')
    }
  }

  if (!can('users.manage')) {
    return <div className="text-sm text-[var(--auden-muted)]">Only an administrator can manage accounts.</div>
  }

  return (
    <div className="max-w-5xl">
      <h1 className="text-2xl font-semibold">Accounts</h1>
      <p className="mt-1 text-sm text-[var(--auden-muted)]">
        The people who sign in to Auden Oversight, and what each may do. Monitored users are under User Settings.
      </p>

      {error && (
        <div role="alert" className="mt-4 rounded-md bg-[var(--auden-danger-bg)] px-3 py-2 text-sm text-[var(--auden-danger)]">
          {error}
        </div>
      )}

      <form onSubmit={create} className="mt-6 rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-6">
        <div className="text-sm font-medium">Add an account</div>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-4">
          <div>
            <label className={label} htmlFor="new-username">Username</label>
            <input id="new-username" className={field} value={username} required autoComplete="off"
              onChange={(e) => setUsername(e.target.value)} />
          </div>
          <div>
            <label className={label} htmlFor="new-name">Name</label>
            <input id="new-name" className={field} value={displayName} autoComplete="off"
              onChange={(e) => setDisplayName(e.target.value)} />
          </div>
          <div>
            <label className={label} htmlFor="new-role">Role</label>
            <select id="new-role" className={field} value={role} onChange={(e) => setRole(e.target.value)}>
              {ROLES.map((r) => <option key={r.role} value={r.role}>{r.label}</option>)}
            </select>
          </div>
          <div>
            <label className={label} htmlFor="new-password">First password</label>
            <input id="new-password" type="password" className={field} value={password} required minLength={12}
              autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} />
          </div>
        </div>
        <p className="mt-2 text-xs text-[var(--auden-muted)]">{ROLES.find((r) => r.role === role)?.does}</p>
        <div className="mt-4 flex justify-end">
          <button type="submit" disabled={busy}
            className="rounded-md bg-[var(--auden-icon)] px-3 py-2 text-sm font-medium text-white disabled:opacity-60">
            Add account
          </button>
        </div>
      </form>

      <div className="mt-6 overflow-x-auto rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)]">
        {loading ? (
          <div className="py-8 text-center text-sm text-[var(--auden-muted)]">Loading…</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--auden-border)] text-left text-xs text-[var(--auden-muted)]">
                <th className="px-4 py-2 font-medium">Account</th>
                <th className="px-4 py-2 font-medium">Role</th>
                <th className="px-4 py-2 font-medium">State</th>
                <th className="px-4 py-2 font-medium">Last sign-in</th>
                <th className="px-4 py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => {
                const self = account.id === me?.id
                return (
                  <tr key={account.id} className="border-b border-[var(--auden-border)] last:border-0 align-top">
                    <td className="px-4 py-3">
                      <div className="font-medium">{account.username}{self ? ' (you)' : ''}</div>
                      {account.display_name && <div className="text-xs text-[var(--auden-muted)]">{account.display_name}</div>}
                    </td>
                    <td className="px-4 py-3">
                      <select
                        aria-label={`Role for ${account.username}`}
                        className="rounded-md border border-[var(--auden-border)] px-2 py-1 text-sm"
                        value={account.role} disabled={busy}
                        onChange={(e) => send(`/users/${account.id}`, 'PATCH', { role: e.target.value }, 'Could not change the role')}
                      >
                        {ROLES.map((r) => <option key={r.role} value={r.role}>{r.label}</option>)}
                      </select>
                    </td>
                    <td className="px-4 py-3">
                      {!account.active ? 'Deactivated' : account.locked ? 'Locked' : 'Active'}
                    </td>
                    <td className="px-4 py-3 text-[var(--auden-muted)]">
                      {account.last_login_at ? new Date(account.last_login_at).toLocaleString() : 'Never'}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap justify-end gap-2">
                        {account.locked && (
                          <button type="button" className={quiet} disabled={busy}
                            onClick={() => send(`/users/${account.id}`, 'PATCH', { unlock: true }, 'Could not unlock the account')}>
                            Unlock
                          </button>
                        )}
                        {account.auth_source === 'local' && (
                          <button type="button" className={quiet} disabled={busy}
                            onClick={() => { setResetFor(resetFor === account.id ? null : account.id); setResetPassword('') }}>
                            Set password
                          </button>
                        )}
                        <button type="button" className={quiet} disabled={busy || self}
                          onClick={() => send(`/users/${account.id}`, 'PATCH', { active: !account.active },
                            account.active ? 'Could not deactivate the account' : 'Could not reactivate the account')}>
                          {account.active ? 'Deactivate' : 'Reactivate'}
                        </button>
                      </div>
                      {resetFor === account.id && (
                        <form
                          className="mt-2 flex justify-end gap-2"
                          onSubmit={async (event) => {
                            event.preventDefault()
                            const done = await send(`/users/${account.id}`, 'PATCH', { password: resetPassword }, 'Could not set the password')
                            if (done) { setResetFor(null); setResetPassword('') }
                          }}
                        >
                          <input type="password" aria-label={`New password for ${account.username}`} placeholder="New password"
                            className="rounded-md border border-[var(--auden-border)] px-2 py-1 text-xs" minLength={12} required
                            autoComplete="new-password" value={resetPassword} onChange={(e) => setResetPassword(e.target.value)} />
                          <button type="submit" className={quiet} disabled={busy}>Save</button>
                        </form>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      <p className="mt-3 text-xs text-[var(--auden-muted)]">
        Accounts are deactivated, not deleted, so the audit trail keeps naming who did what.
      </p>
    </div>
  )
}
