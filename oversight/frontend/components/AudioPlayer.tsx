'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useRef, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

interface AudioPlayerProps {
  recordingId: string
  seekToSeconds?: number | null
  onSeeked?: () => void
}

export default function AudioPlayer({ recordingId, seekToSeconds, onSeeked }: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const [duration, setDuration] = useState<number | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const audioSrc = useMemo(() => `${apiBase}/calls/${recordingId}/audio`, [recordingId])

  useEffect(() => {
    setDuration(null)
    setCurrentTime(0)
    setIsPlaying(false)
    setError(null)
  }, [recordingId])

  useEffect(() => {
    const el = audioRef.current
    if (!el) return

    const onLoadedMetadata = () => setDuration(Number.isFinite(el.duration) ? el.duration : null)
    const onTimeUpdate = () => setCurrentTime(el.currentTime || 0)
    const onPlay = () => setIsPlaying(true)
    const onPause = () => setIsPlaying(false)
    const onErr = () => setError('Failed to load audio')

    el.addEventListener('loadedmetadata', onLoadedMetadata)
    el.addEventListener('timeupdate', onTimeUpdate)
    el.addEventListener('play', onPlay)
    el.addEventListener('pause', onPause)
    el.addEventListener('error', onErr)

    return () => {
      el.removeEventListener('loadedmetadata', onLoadedMetadata)
      el.removeEventListener('timeupdate', onTimeUpdate)
      el.removeEventListener('play', onPlay)
      el.removeEventListener('pause', onPause)
      el.removeEventListener('error', onErr)
    }
  }, [recordingId])

  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    if (seekToSeconds == null) return

    const clamped = Math.max(0, seekToSeconds)
    el.currentTime = clamped
    if (onSeeked) onSeeked()
  }, [seekToSeconds, onSeeked])

  useEffect(() => {
    let didCancel = false

    async function drawWaveform() {
      const canvas = canvasRef.current
      if (!canvas) return

      try {
        setError(null)

        const res = await apiFetch(audioSrc)
        if (!res.ok) throw new Error(`Failed to fetch audio (${res.status})`)
        const buf = await res.arrayBuffer()

        const Ctx: any = (window as any).AudioContext || (window as any).webkitAudioContext
        if (!Ctx) return

        const ctx = new Ctx()
        const audioBuffer: AudioBuffer = await new Promise((resolve, reject) => {
          ctx.decodeAudioData(buf, resolve, reject)
        })
        if (didCancel) {
          try {
            ctx.close()
          } catch {}
          return
        }

        const width = canvas.clientWidth || 600
        const height = canvas.clientHeight || 64
        canvas.width = width
        canvas.height = height

        const ch = audioBuffer.getChannelData(0)
        const step = Math.max(1, Math.floor(ch.length / width))
        const amp = height / 2

        const g = canvas.getContext('2d')
        if (!g) return
        g.clearRect(0, 0, width, height)

        g.fillStyle = '#0b1220'
        g.fillRect(0, 0, width, height)

        g.strokeStyle = '#3b82f6'
        g.lineWidth = 1

        g.beginPath()
        for (let x = 0; x < width; x++) {
          const start = x * step
          let min = 1
          let max = -1
          for (let i = 0; i < step; i++) {
            const v = ch[start + i] || 0
            if (v < min) min = v
            if (v > max) max = v
          }
          g.moveTo(x, (1 + min) * amp)
          g.lineTo(x, (1 + max) * amp)
        }
        g.stroke()

        try {
          ctx.close()
        } catch {}
      } catch (e: any) {
        if (!didCancel) setError(e?.message || 'Failed to render waveform')
      }
    }

    drawWaveform()
    return () => {
      didCancel = true
    }
  }, [audioSrc])

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  const onWaveClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const el = audioRef.current
    const d = duration
    if (!el || !d) return

    const rect = (e.target as HTMLCanvasElement).getBoundingClientRect()
    const x = e.clientX - rect.left
    const ratio = Math.min(1, Math.max(0, x / rect.width))
    el.currentTime = ratio * d
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
      <div className="flex items-start justify-between gap-4 mb-3">
        <h2 className="text-xl font-semibold text-slate-100">Playback</h2>
        <div className="text-xs text-slate-400">
          {formatTime(currentTime)} / {duration != null ? formatTime(duration) : '--:--'}
        </div>
      </div>

      {error && <div className="text-sm text-red-300 mb-2">{error}</div>}

      <canvas
        ref={canvasRef}
        onClick={onWaveClick}
        className="w-full h-16 rounded border border-slate-800 bg-slate-950/30 cursor-pointer"
      />

      <div className="mt-3">
        <audio ref={audioRef} controls preload="metadata" src={audioSrc} className="w-full" />
      </div>

      <div className="mt-2 text-xs text-slate-500">
        Click the waveform to seek.
        {isPlaying ? ' Playing.' : ''}
      </div>
    </div>
  )
}
