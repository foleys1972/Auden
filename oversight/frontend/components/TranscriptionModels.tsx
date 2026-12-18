'use client'

/**
 * Settings → Transcription → Models: several local and cloud transcription models. The ones in use are tried in
 * order for each Auden Capture call: the first is the default, the rest take over when a model cannot load or fails.
 * Cloud models are only used while Auden Capture allows call audio to leave (Capture's setting, not this one).
 */
import { useEffect, useMemo, useState } from 'react'
import { apiError, apiFetch } from '@/lib/http'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type Field = { key: string; label: string; type: 'text' | 'select' | 'number'; options?: string[]; default?: string; required?: boolean; placeholder?: string; help?: string }
type ProviderSpec = { label: string; location: 'local' | 'cloud'; description: string; fields: Field[]; install?: string; key?: string }
type Model = { id: string; name: string; provider: string; enabled: boolean; language: string; options: Record<string, string> }
type Config = { models: Model[]; default: string; fallbacks: string[] }
type View = Config & {
  status: Record<string, { problem: string | null; location: 'local' | 'cloud' }>
  order: string[]
  catalog: Record<string, ProviderSpec>
  capture: { cloudAllowed: boolean; engine: string | null; error: string | null; done: number; failed: number; active: number; byModel: Record<string, number> }
}
type TryResult = { seconds: number; audioSeconds: number; text: string; confidence: number | null }

const input = 'w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-sm text-slate-100 disabled:opacity-60'
const button = 'rounded border border-slate-700 px-2 py-1 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40'

function LocationBadge({ where }: { where: 'local' | 'cloud' }) {
  return where === 'cloud'
    ? <span className="rounded bg-orange-950 px-1.5 py-0.5 text-[10px] font-medium uppercase text-orange-200" title="Call audio is sent to this provider">Cloud</span>
    : <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-300" title="Runs on your own servers">Local</span>
}

export function TranscriptionModels() {
  const [view, setView] = useState<View | null>(null)
  const [cfg, setCfg] = useState<Config | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState('')
  const [trying, setTrying] = useState<string | null>(null)
  const [tried, setTried] = useState<Record<string, TryResult | { error: string }>>({})

  async function load() {
    setError(null)
    try {
      const res = await apiFetch(`${apiBase}/transcription-models`, { cache: 'no-store' })
      if (!res.ok) throw new Error(await apiError(res, 'Could not load the transcription models'))
      const v: View = await res.json()
      setView(v)
      setCfg({ models: v.models, default: v.default, fallbacks: v.fallbacks })
    } catch (e: any) {
      setError(e?.message || 'Could not load the transcription models')
    }
  }
  useEffect(() => { load() }, [])

  const dirty = useMemo(() => !!view && !!cfg && JSON.stringify({ models: view.models, default: view.default, fallbacks: view.fallbacks }) !== JSON.stringify(cfg), [view, cfg])
  if (!cfg || !view) return <div className="text-sm text-slate-400">{error || 'Loading models…'}</div>

  const used = [cfg.default, ...cfg.fallbacks].filter((id) => cfg.models.some((m) => m.id === id))
  const unused = cfg.models.filter((m) => !used.includes(m.id))
  const byId = Object.fromEntries(cfg.models.map((m) => [m.id, m]))
  const spec = (m: Model) => view.catalog[m.provider]
  const setOrder = (ids: string[]) => setCfg({ ...cfg, default: ids[0] || cfg.models[0]?.id || '', fallbacks: ids.slice(1) })
  const patch = (id: string, p: Partial<Model>) => setCfg({ ...cfg, models: cfg.models.map((m) => (m.id === id ? { ...m, ...p } : m)) })
  const move = (id: string, by: number) => {
    const ids = [...used]
    const i = ids.indexOf(id)
    const j = i + by
    if (i < 0 || j < 0 || j >= ids.length) return
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    setOrder(ids)
  }

  function add(provider: string) {
    const s = view!.catalog[provider]
    let id = provider.replace(/_/g, '-')
    for (let n = 2; cfg!.models.some((m) => m.id === id); n++) id = `${provider.replace(/_/g, '-')}-${n}`
    const options = Object.fromEntries(s.fields.map((f) => [f.key, f.default ?? '']))
    const name = `${s.label}${options.model ? ` ${options.model}` : ''}`
    setCfg({ ...cfg!, models: [...cfg!.models, { id, name, provider, enabled: true, language: s.location === 'cloud' && provider === 'azure_speech' ? 'en-GB' : 'en', options }] })
    setOpen(id)
    setAdding('')
  }

  async function save() {
    setSaving(true)
    setError(null)
    try {
      const res = await apiFetch(`${apiBase}/transcription-models`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) })
      if (!res.ok) throw new Error(await apiError(res, 'Could not save the models'))
      const v: View = await res.json()
      setView(v)
      setCfg({ models: v.models, default: v.default, fallbacks: v.fallbacks })
    } catch (e: any) {
      setError(e?.message || 'Could not save the models')
    } finally {
      setSaving(false)
    }
  }

  async function tryModel(m: Model, file: File) {
    const where = spec(m)?.location
    if (where === 'cloud' && !window.confirm(`This sends ${file.name} to ${spec(m).label}. Continue?`)) return
    setTrying(m.id)
    setTried({ ...tried, [m.id]: undefined as any })
    try {
      const body = new FormData()
      body.append('file', file)
      const res = await apiFetch(`${apiBase}/transcription-models/${encodeURIComponent(m.id)}/try`, { method: 'POST', body })
      if (!res.ok) throw new Error(await apiError(res, 'The model could not transcribe the file'))
      const r: TryResult = await res.json()
      setTried((t) => ({ ...t, [m.id]: r }))
    } catch (e: any) {
      setTried((t) => ({ ...t, [m.id]: { error: e?.message || 'Failed' } }))
    } finally {
      setTrying(null)
    }
  }

  const row = (m: Model, position: number | null) => {
    const s = spec(m)
    const problem = view.status[m.id]?.problem
    const saved = view.models.some((x) => x.id === m.id)
    const cloudBlocked = s?.location === 'cloud' && !view.capture.cloudAllowed
    const result = tried[m.id]
    return (
      <div key={m.id} className="rounded-lg border border-slate-800 bg-slate-950/40 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-20 text-xs text-slate-400">{position === null ? 'Not used' : position === 0 ? 'Default' : `Fallback ${position}`}</span>
          <span className="font-medium text-slate-100">{m.name}</span>
          <span className="text-xs text-slate-400">{s?.label}</span>
          {s && <LocationBadge where={s.location} />}
          <span className={`text-xs ${!m.enabled ? 'text-slate-500' : problem || cloudBlocked ? 'text-amber-300' : 'text-emerald-300'}`}>
            {!m.enabled ? 'Turned off' : !saved ? 'Not saved yet' : problem ? problem : cloudBlocked ? 'Waiting for Auden Capture to allow cloud models' : 'Ready'}
          </span>
          <div className="ml-auto flex items-center gap-1">
            {position !== null && <>
              <button className={button} onClick={() => move(m.id, -1)} disabled={position === 0} aria-label={`Move ${m.name} up`}>↑</button>
              <button className={button} onClick={() => move(m.id, 1)} disabled={position === used.length - 1} aria-label={`Move ${m.name} down`}>↓</button>
              <button className={button} onClick={() => setOrder(used.filter((x) => x !== m.id))} disabled={used.length === 1}>Stop using</button>
            </>}
            {position === null && <button className={button} onClick={() => setOrder([...used, m.id])}>Use as fallback</button>}
            <button className={button} onClick={() => setOpen(open === m.id ? null : m.id)}>{open === m.id ? 'Close' : 'Edit'}</button>
          </div>
        </div>

        {open === m.id && s && (
          <div className="mt-3 space-y-3 border-t border-slate-800 pt-3">
            <p className="text-xs text-slate-400">{s.description}{s.install ? ` Install: ${s.install}.` : ''}</p>
            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-slate-300">Name
                <input className={input} value={m.name} onChange={(e) => patch(m.id, { name: e.target.value })} />
              </label>
              <label className="text-xs text-slate-300">Language
                <input className={input} value={m.language} placeholder="en, en-GB, or auto" onChange={(e) => patch(m.id, { language: e.target.value })} />
              </label>
              <label className="flex items-end gap-2 text-xs text-slate-300">
                <input type="checkbox" checked={m.enabled} onChange={(e) => patch(m.id, { enabled: e.target.checked })} /> Turned on
              </label>
              {s.fields.map((f) => (
                <label key={f.key} className="text-xs text-slate-300">{f.label}{f.required ? ' *' : ''}
                  {f.type === 'select'
                    ? <select className={input} value={m.options[f.key] ?? ''} onChange={(e) => patch(m.id, { options: { ...m.options, [f.key]: e.target.value } })}>
                        {(f.options || []).map((o) => <option key={o} value={o}>{o || '(default)'}</option>)}
                      </select>
                    : <input className={input} type={f.type === 'number' ? 'number' : 'text'} value={m.options[f.key] ?? ''} placeholder={f.placeholder}
                        onChange={(e) => patch(m.id, { options: { ...m.options, [f.key]: e.target.value } })} />}
                  {f.help && <span className="mt-0.5 block text-[11px] text-slate-500">{f.help}</span>}
                </label>
              ))}
            </div>
            {s.key && <p className="text-[11px] text-slate-500">The key is read from the environment variable named above (Oversight&apos;s service environment or its .env file). It is never stored in Oversight&apos;s database.</p>}
            <div className="flex flex-wrap items-center gap-2">
              <label className={`${button} cursor-pointer ${!saved || dirty || trying ? 'pointer-events-none opacity-40' : ''}`} title={!saved || dirty ? 'Save first' : 'Transcribe a WAV file with this model'}>
                {trying === m.id ? 'Transcribing…' : 'Try with a WAV file…'}
                <input type="file" accept=".wav,audio/wav" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) tryModel(m, f) }} />
              </label>
              <button className={`${button} text-red-300`} onClick={() => { setCfg({ ...cfg, models: cfg.models.filter((x) => x.id !== m.id), fallbacks: cfg.fallbacks.filter((x) => x !== m.id), default: cfg.default === m.id ? (used.find((x) => x !== m.id) || cfg.models.find((x) => x.id !== m.id)?.id || '') : cfg.default }); setOpen(null) }}
                disabled={cfg.models.length === 1}>Remove model</button>
            </div>
            {result && ('error' in result
              ? <div className="rounded bg-red-950 p-2 text-xs text-red-200">{result.error}</div>
              : <div className="rounded border border-slate-800 bg-slate-950/30 p-2 text-xs text-slate-200">
                  <div className="mb-1 text-slate-400">{result.audioSeconds}s of audio in {result.seconds}s{result.confidence != null ? ` · confidence ${(result.confidence * 100).toFixed(0)}%` : ''}</div>
                  {result.text || <em className="text-slate-500">No speech found</em>}
                </div>)}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-slate-800 bg-slate-950/30 p-3 text-xs text-slate-300">
        <div>
          Auden Capture calls: {view.capture.cloudAllowed
            ? <span className="text-orange-200">cloud models allowed</span>
            : <span className="text-slate-100">local models only</span>}
          <span className="text-slate-500"> (set in Auden Capture → Settings → Archiving &amp; speech)</span>
        </div>
        <div className="mt-1">In use now: {view.capture.engine || <span className="text-amber-300">{view.capture.error || 'no model is ready'}</span>}</div>
        <div className="mt-1 text-slate-400">
          Transcribed {view.capture.done} · failed {view.capture.failed} · working on {view.capture.active} since Oversight started
          {Object.keys(view.capture.byModel || {}).length > 0 && ` (${Object.entries(view.capture.byModel).map(([k, v]) => `${k}: ${v}`).join(', ')})`}
        </div>
      </div>

      <p className="text-xs text-slate-400">
        Each call is transcribed with the default model. If it cannot load or fails on a call, the next model in the list takes over.
        Capture records which model transcribed each call.
      </p>

      <div className="space-y-2">
        {used.map((id, i) => row(byId[id], i))}
        {unused.map((m) => row(m, null))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select className={`${input} w-auto`} value={adding} onChange={(e) => setAdding(e.target.value)}>
          <option value="">Add a model…</option>
          <optgroup label="Local (audio stays on your servers)">
            {Object.entries(view.catalog).filter(([, s]) => s.location === 'local').map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
          </optgroup>
          <optgroup label="Cloud (audio is sent to the provider)">
            {Object.entries(view.catalog).filter(([, s]) => s.location === 'cloud').map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
          </optgroup>
        </select>
        <button className={button} disabled={!adding} onClick={() => add(adding)}>Add</button>
        <div className="ml-auto flex gap-2">
          <button className={button} disabled={!dirty || saving} onClick={() => setCfg({ models: view.models, default: view.default, fallbacks: view.fallbacks })}>Discard changes</button>
          <button className="rounded bg-blue-700 px-3 py-1 text-xs font-medium text-white hover:bg-blue-600 disabled:opacity-40" disabled={!dirty || saving} onClick={save}>
            {saving ? 'Saving…' : 'Save models'}
          </button>
        </div>
      </div>
      {error && <div className="rounded bg-red-950 p-2 text-xs text-red-200">{error}</div>}
    </div>
  )
}
