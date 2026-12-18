'use client'

import { apiFetch } from '@/lib/http'

import { useCallback, useEffect, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

export type CaptureStatus = {
  console_url?: string
  connected?: boolean
  pending?: boolean
  message?: string
}

export function useCaptureLink() {
  const [status, setStatus] = useState<CaptureStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const refresh = useCallback(async () => {
    const res = await apiFetch(`${apiBase}/capture/status`, { cache: 'no-store' })
    if (!res.ok) throw new Error(`Could not read the Capture connection (${res.status})`)
    const body = (await res.json()) as CaptureStatus
    setStatus(body)
    return body
  }, [])

  useEffect(() => {
    let stop = false
    ;(async () => {
      try {
        await refresh()
      } catch (err: any) {
        if (!stop) setError(err?.message || 'Auden Capture is not available')
      }
    })()
    return () => { stop = true }
  }, [refresh])

  useEffect(() => {
    if (!status?.pending) return
    const timer = setInterval(() => {
      refresh().catch(() => {})
    }, 4000)
    return () => clearInterval(timer)
  }, [status?.pending, refresh])

  async function connect(url: string) {
    setSaving(true)
    setError(null)
    try {
      const res = await apiFetch(`${apiBase}/capture/console`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.detail || 'Could not ask Auden Capture')
      setStatus(body)
    } catch (err: any) {
      setError(err?.message || 'Could not connect')
    } finally {
      setSaving(false)
    }
  }

  return { status, error, saving, refresh, connect, connected: !!status?.connected }
}
