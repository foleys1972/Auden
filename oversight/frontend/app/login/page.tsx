'use client'

import { FormEvent, useEffect, useState } from 'react'
import { fetchAuthStatus, fetchMe, signIn } from '@/lib/http'

function destination(): string {
  const next = new URLSearchParams(window.location.search).get('next') || '/'
  // Only a path on this site: never somewhere a link could send the user.
  return next.startsWith('/') && !next.startsWith('//') ? next : '/'
}

export default function LoginPage() {
  const [setup, setSetup] = useState(false)
  const [minLength, setMinLength] = useState(12)
  const [ready, setReady] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let stop = false
    ;(async () => {
      try {
        const status = await fetchAuthStatus()
        if (stop) return
        setSetup(status.setup_required)
        setMinLength(status.password_min_length)
        if (!status.setup_required && (await fetchMe())) {
          window.location.replace(destination())
          return
        }
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Auden Oversight is not answering')
      }
      if (!stop) setReady(true)
    })()
    return () => {
      stop = true
    }
  }, [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    if (setup && password !== confirm) {
      setError('The two passwords are not the same')
      return
    }
    setBusy(true)
    try {
      await signIn(username.trim(), password, setup)
      window.location.replace(destination())
    } catch (err: any) {
      setError(err?.message || 'Could not sign in')
      setBusy(false)
    }
  }

  const field = 'w-full rounded-md border border-[var(--auden-border)] px-3 py-2 text-sm'
  const label = 'mb-1 block text-xs font-medium text-[var(--auden-secondary)]'

  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-6"
      >
        <div className="flex items-center gap-3 text-lg font-semibold">
          <img src="/auden-icon.svg" alt="" width={32} height={32} />
          Auden Oversight
        </div>
        <p className="mt-2 text-sm text-[var(--auden-muted)]">
          {setup
            ? 'No one has signed in yet. Create the administrator account.'
            : 'Sign in to review calls and chats.'}
        </p>

        <div className="mt-5 space-y-4">
          <div>
            <label className={label} htmlFor="username">Username</label>
            <input
              id="username" className={field} value={username} autoComplete="username" autoFocus required
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>
          <div>
            <label className={label} htmlFor="password">Password</label>
            <input
              id="password" type="password" className={field} value={password} required
              autoComplete={setup ? 'new-password' : 'current-password'}
              minLength={setup ? minLength : undefined}
              onChange={(e) => setPassword(e.target.value)}
            />
            {setup && (
              <p className="mt-1 text-xs text-[var(--auden-muted)]">At least {minLength} characters.</p>
            )}
          </div>
          {setup && (
            <div>
              <label className={label} htmlFor="confirm">Password again</label>
              <input
                id="confirm" type="password" className={field} value={confirm} required autoComplete="new-password"
                onChange={(e) => setConfirm(e.target.value)}
              />
            </div>
          )}
        </div>

        {error && (
          <div role="alert" className="mt-4 rounded-md bg-[var(--auden-danger-bg)] px-3 py-2 text-sm text-[var(--auden-danger)]">
            {error}
          </div>
        )}

        <button
          type="submit" disabled={busy || !ready}
          className="mt-5 w-full rounded-md bg-[var(--auden-icon)] px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? 'Signing in…' : setup ? 'Create administrator' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}
