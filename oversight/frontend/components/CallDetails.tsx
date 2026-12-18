'use client'

import { formatDistanceToNow } from 'date-fns'

interface CallDetailsProps {
  call: CallTranscription
}

type CallTranscription = {
  recording_id: string
  original_filename: string
  uploaded_at?: string | null
  language?: string | null
  duration_seconds?: number | null
  segments: Array<{ id: string }>
  lexicon_hits: Array<{ id: string }>
  overall_risk_level?: string | null
  llm_overall_risk?: string | null
  risk_analysis?: {
    risk_level?: string | null
    overall_risk_score?: number | null
  } | null
}

export default function CallDetails({ call }: CallDetailsProps) {
  const riskLevel = call.overall_risk_level || call.risk_analysis?.risk_level || 'low'
  const riskScore = call.risk_analysis?.overall_risk_score || 0

  const getRiskColor = (level: string) => {
    switch (level) {
      case 'critical':
        return 'bg-red-600 text-white'
      case 'high':
        return 'bg-red-500 text-white'
      case 'medium':
        return 'bg-yellow-500 text-white'
      default:
        return 'bg-green-500 text-white'
    }
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
      <div className="flex justify-between items-start mb-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-100">
            {call.original_filename}
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Recording ID: {call.recording_id}
          </p>
        </div>
        <div className="text-right">
          <span
            className={`inline-flex items-center px-3 py-1 rounded-full text-sm font-medium ${getRiskColor(
              riskLevel
            )}`}
          >
            {riskLevel.toUpperCase()} RISK
          </span>
          <p className="text-xs text-slate-400 mt-1">
            Score: {(riskScore * 100).toFixed(0)}%
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-6">
        <div>
          <p className="text-sm font-medium text-slate-400">Duration</p>
          <p className="text-lg font-semibold text-slate-100">
            {call.duration_seconds
              ? `${Math.floor(call.duration_seconds / 60)}:${(call.duration_seconds % 60)
                  .toString()
                  .padStart(2, '0')}`
              : '-'}
          </p>
        </div>
        <div>
          <p className="text-sm font-medium text-slate-400">Language</p>
          <p className="text-lg font-semibold text-slate-100">
            {call.language?.toUpperCase() || 'Auto'}
          </p>
        </div>
        <div>
          <p className="text-sm font-medium text-slate-400">Segments</p>
          <p className="text-lg font-semibold text-slate-100">
            {call.segments.length}
          </p>
        </div>
        <div>
          <p className="text-sm font-medium text-slate-400">Lexicon Hits</p>
          <p className="text-lg font-semibold text-slate-100">
            {call.lexicon_hits.length}
          </p>
        </div>
      </div>
    </div>
  )
}

