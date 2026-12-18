'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useState } from 'react'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type StatusValue = 'online' | 'offline' | 'checking'

type SystemStatus = {
  api_ok: boolean
  database: { ok: boolean; detail?: string | null }
  folders: Array<{ job_id: string; name: string; monitor_path_ok: boolean; processed_ok: boolean }>
  llm: { provider: string; mode: string; ready: boolean; detail?: string | null }
}

interface DashboardStatsProps {
  refreshTrigger: number
}

export default function DashboardStats({ refreshTrigger }: DashboardStatsProps) {
  const [apiStatus, setApiStatus] = useState<StatusValue>('checking')
  const [dbStatus, setDbStatus] = useState<StatusValue>('checking')
  const [folderStatus, setFolderStatus] = useState<StatusValue>('checking')
  const [llmStatus, setLlmStatus] = useState<StatusValue>('checking')
  const [llmLabel, setLlmLabel] = useState<string>('')

  useEffect(() => {
    const checkHealth = async () => {
      try {
        const res = await apiFetch(`${apiBase}/status`, { cache: 'no-store' })
        if (!res.ok) throw new Error(`status ${res.status}`)
        const data = (await res.json()) as SystemStatus

        setApiStatus('online')

        setDbStatus(data.database?.ok ? 'online' : 'offline')

        const foldersOk = (data.folders || []).every((f) => f.monitor_path_ok && f.processed_ok)
        setFolderStatus(foldersOk ? 'online' : 'offline')

        setLlmStatus(data.llm?.ready ? 'online' : 'offline')
        setLlmLabel(data.llm?.detail || `${data.llm?.provider || ''} (${data.llm?.mode || ''})`)
      } catch {
        setApiStatus('offline')
        setDbStatus('offline')
        setFolderStatus('offline')
        setLlmStatus('offline')
      }
    }
    checkHealth()
  }, [refreshTrigger])

  function dot(status: StatusValue) {
    return status === 'online' ? 'bg-green-400' : status === 'offline' ? 'bg-red-400' : 'bg-yellow-400'
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
      <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
        <div className="flex items-center">
          <div className="flex-shrink-0">
            <div
              className={`h-3 w-3 rounded-full ${
                dot(apiStatus)
              }`}
            />
          </div>
          <div className="ml-4">
            <p className="text-sm font-medium text-slate-400">API Status</p>
            <p className="text-lg font-semibold text-slate-100 capitalize">
              {apiStatus}
            </p>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
        <div className="flex items-center">
          <div className="flex-shrink-0">
            <div className={`h-3 w-3 rounded-full ${dot(dbStatus)}`} />
          </div>
          <div className="ml-4">
            <p className="text-sm font-medium text-slate-400">Database</p>
            <p className="text-lg font-semibold text-slate-100 capitalize">{dbStatus}</p>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
        <div className="flex items-center">
          <div className="flex-shrink-0">
            <div className={`h-3 w-3 rounded-full ${dot(folderStatus)}`} />
          </div>
          <div className="ml-4">
            <p className="text-sm font-medium text-slate-400">Folders</p>
            <p className="text-lg font-semibold text-slate-100 capitalize">{folderStatus}</p>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
        <div className="flex items-center">
          <div className="flex-shrink-0">
            <div className={`h-3 w-3 rounded-full ${dot(llmStatus)}`} />
          </div>
          <div className="ml-4">
            <p className="text-sm font-medium text-slate-400">LLM</p>
            <p className="text-lg font-semibold text-slate-100 capitalize">{llmStatus}</p>
            {llmLabel && <p className="text-xs text-slate-500 mt-1">{llmLabel}</p>}
          </div>
        </div>
      </div>
    </div>
  )
}

