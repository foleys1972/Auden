'use client'

import { FormEvent, useState } from 'react'
import { API_URL, apiError, apiFetch } from '@/lib/http'

const field = 'w-full rounded-md border border-[var(--auden-border)] px-3 py-2 text-sm'
const label = 'mb-1 block text-xs font-medium text-[var(--auden-secondary)]'

export default function PasswordPage() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setDone(false)
    if (next !== confirm) {
      setError('The two new passwords are not the same')
      return
    }
    setBusy(true)
    try {
      const res = await apiFetch(`${API_URL}/auth/password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: current, new_password: next }),
      })
      if (!res.ok) throw new Error(await apiError(res, 'Could not change the password'))
      setCurrent('')
      setNext('')
      setConfirm('')
      setDone(true)
    } catch (err: any) {
      setError(err?.message || 'Could not change the password')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-md">
      <h1 className="text-2xl font-semibold">Change password</h1>
      <p className="mt-1 text-sm text-[var(--auden-muted)]">
        Changing it signs you out everywhere else you are signed in.
      </p>
      <form onSubmit={submit} className="mt-6 space-y-4 rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-6">
        <div>
          <label className={label} htmlFor="current">Current password</label>
          <input id="current" type="password" className={field} value={current} required autoComplete="current-password"
            onChange={(e) => setCurrent(e.target.value)} />
        </div>
        <div>
          <label className={label} htmlFor="next">New password</label>
          <input id="next" type="password" className={field} value={next} required minLength={12} autoComplete="new-password"
            onChange={(e) => setNext(e.target.value)} />
        </div>
        <div>
          <label className={label} htmlFor="confirm">New password again</label>
          <input id="confirm" type="password" className={field} value={confirm} required autoComplete="new-password"
            onChange={(e) => setConfirm(e.target.value)} />
        </div>
        {error && (
          <div role="alert" className="rounded-md bg-[var(--auden-danger-bg)] px-3 py-2 text-sm text-[var(--auden-danger)]">{error}</div>
        )}
        {done && <div role="status" className="text-sm text-[var(--auden-secondary)]">Password changed.</div>}
        <button type="submit" disabled={busy}
          className="rounded-md bg-[var(--auden-icon)] px-3 py-2 text-sm font-medium text-white disabled:opacity-60">
          Change password
        </button>
      </form>
    </div>
  )
}
