'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import CaptureCalls from './CaptureCalls'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type OverviewAlert = {
  id: string
  severity: string
  title: string
  summary?: string | null
  capture_id?: string | null
  at?: string | null
}

type OverviewError = {
  id?: number | null
  title: string
  message: string
  at?: string | null
}

type OverviewBody = {
  connected: boolean
  message?: string
  calls_today: number
  reviewed_today: number
  pending: number
  alerts: OverviewAlert[]
  alert_count: number
  errors: OverviewError[]
  error_count: number
}

function when(value?: string | null) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
}

export default function Overview() {
  const [body, setBody] = useState<OverviewBody | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let stop = false
    async function load() {
      try {
        const res = await apiFetch(`${apiBase}/capture/overview`, { cache: 'no-store' })
        const data = await res.json()
        if (!res.ok) throw new Error(data.detail || 'Could not load the overview')
        if (!stop) {
          setBody(data)
          setError(null)
        }
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Could not load the overview')
      }
    }
    load()
    const timer = setInterval(load, 8000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [])

  return (
    <div className="max-w-7xl">
      <div className="mb-6">
        <h1 className="flex items-center gap-3 text-3xl font-semibold">
          <img src="/auden-icon.svg" alt="" width={40} height={40} />
          Auden Oversight
        </h1>
        <p className="mt-2 text-sm text-[var(--auden-muted)]">
          Alerts, errors, and calls processed today from Auden Capture.
        </p>
      </div>

      {error && <p className="mb-4 text-sm text-[var(--auden-danger)]">{error}</p>}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Link href="/search" className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-5 hover:bg-[var(--auden-hover)]">
          <div className="text-sm text-[var(--auden-muted)]">Calls processed today</div>
          <div className="mt-2 text-3xl font-semibold">{body?.reviewed_today ?? '—'}</div>
          <div className="mt-2 text-xs text-[var(--auden-muted)]">
            {body
              ? `${body.calls_today} calls from Auden Capture${body.pending ? ` · ${body.pending} still to review` : ''}`
              : 'Loading…'}
          </div>
        </Link>
        <div className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-5">
          <div className="text-sm text-[var(--auden-muted)]">Alerts</div>
          <div className="mt-2 text-3xl font-semibold">{body?.alert_count ?? '—'}</div>
          <div className="mt-2 text-xs text-[var(--auden-muted)]">Open reviews that need attention</div>
        </div>
        <div className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-5">
          <div className="text-sm text-[var(--auden-muted)]">Errors</div>
          <div className="mt-2 text-3xl font-semibold">{body?.error_count ?? '—'}</div>
          <div className="mt-2 text-xs text-[var(--auden-muted)]">Reviews that did not finish</div>
        </div>
      </div>

      {!body?.connected && (
        <div className="mt-6">
          <CaptureCalls />
        </div>
      )}

      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-5">
          <h2 className="text-lg font-semibold">Alerts</h2>
          {body && body.alerts.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--auden-muted)]">No open alerts.</p>
          ) : (
            <div className="mt-3 space-y-2">
              {(body?.alerts || []).map((alert) => (
                <Link
                  key={alert.id}
                  href={alert.capture_id ? `/capture/call?id=${alert.capture_id}` : '/surveillance'}
                  className="block rounded-md border border-[var(--auden-border)] px-3 py-3 hover:bg-[var(--auden-hover)]"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="text-sm font-medium">{alert.title}</div>
                    <div className="text-xs uppercase" style={{ color: alert.severity === 'red' ? '#fa5252' : '#fab005' }}>{alert.severity}</div>
                  </div>
                  {alert.summary && <div className="mt-1 line-clamp-2 text-xs text-[var(--auden-secondary)]">{alert.summary}</div>}
                  {alert.at && <div className="mt-1 text-xs text-[var(--auden-muted)]">{when(alert.at)}</div>}
                </Link>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-lg border border-[var(--auden-border)] bg-[var(--auden-surface)] p-5">
          <h2 className="text-lg font-semibold">Errors</h2>
          {body && body.errors.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--auden-muted)]">No errors.</p>
          ) : (
            <div className="mt-3 space-y-2">
              {(body?.errors || []).map((item, index) => {
                const row = (
                  <>
                    <div className="text-sm font-medium">{item.title}</div>
                    <div className="mt-1 text-xs text-[var(--auden-danger)]">{item.message}</div>
                    {item.at && <div className="mt-1 text-xs text-[var(--auden-muted)]">{when(item.at)}</div>}
                  </>
                )
                return item.id ? (
                  <Link key={`${item.id}-${index}`} href={`/capture/call?id=${item.id}`} className="block rounded-md border border-[var(--auden-border)] px-3 py-3 hover:bg-[var(--auden-hover)]">
                    {row}
                  </Link>
                ) : (
                  <div key={index} className="rounded-md border border-[var(--auden-border)] px-3 py-3">{row}</div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
