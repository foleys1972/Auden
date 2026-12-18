'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

interface ComplianceAnalysisProps {
  recordingId?: string
  analysis?: ComplianceAnalysisType
  tags?: string[]
}

type ComplianceAnalysisType = {
  prosody?: {
    pitch_mean?: number | null
    speech_rate?: number | null
    jitter?: number | null
    voice_quality_score?: number | null
    anomalies?: string[] | null
  } | null
  emotion?: {
    anger_score?: number | null
    stress_score?: number | null
    calm_score?: number | null
    excitement_score?: number | null
    dominant_emotion?: string | null
  } | null
  deepfake?: {
    is_deepfake?: boolean | null
    confidence?: number | null
    indicators?: string[] | null
  } | null
  compliance_flags?: string[] | null
  recommendations?: string[] | null
}

type LLMAnalyzeResponse = {
  provider: string
  model: string
  raw: string
  parsed: any | null
}

export default function ComplianceAnalysis({ recordingId, analysis, tags }: ComplianceAnalysisProps) {
  const [llm, setLlm] = useState<LLMAnalyzeResponse | null>(null)
  const [llmLoading, setLlmLoading] = useState(false)
  const [llmError, setLlmError] = useState<string | null>(null)

  const llmSummary = useMemo(() => {
    const parsed = llm?.parsed
    if (!parsed || typeof parsed !== 'object') return null
    return {
      summary: parsed.summary as string | undefined,
      overallRisk: parsed.overall_risk as string | undefined,
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      regulatoryContext: Array.isArray((parsed as any).regulatory_context)
        ? ((parsed as any).regulatory_context as any[])
        : [],
    }
  }, [llm])

  useEffect(() => {
    setLlm(null)
    setLlmError(null)
  }, [recordingId])

  const loadLatestLlm = async () => {
    if (!recordingId || llmLoading) return
    setLlmLoading(true)
    setLlmError(null)
    try {
      const res = await apiFetch(`${apiBase}/llm/latest/${recordingId}`, {
        method: 'GET',
      })
      if (!res.ok) {
        if (res.status === 404) {
          setLlm(null)
          return
        }
        let detail = `Failed to load saved analysis (${res.status})`
        try {
          const data = await res.json()
          detail = data?.detail || data?.message || detail
        } catch {}
        throw new Error(detail)
      }

      const data = (await res.json()) as LLMAnalyzeResponse
      setLlm(data)
    } catch (e: any) {
      setLlmError(e?.message || 'Failed to load saved analysis')
    } finally {
      setLlmLoading(false)
    }
  }

  const runLlm = async () => {
    if (!recordingId || llmLoading) return
    setLlmLoading(true)
    setLlmError(null)
    try {
      const res = await apiFetch(`${apiBase}/llm/analyze/${recordingId}`, {
        method: 'POST',
      })
      if (!res.ok) {
        let detail = `LLM analysis failed (${res.status})`
        try {
          const data = await res.json()
          detail = data?.detail || data?.message || detail
        } catch {}
        throw new Error(detail)
      }

      const data = (await res.json()) as LLMAnalyzeResponse
      setLlm(data)
    } catch (e: any) {
      setLlmError(e?.message || 'LLM analysis failed')
    } finally {
      setLlmLoading(false)
    }
  }

  useEffect(() => {
    if (!recordingId) return
    void loadLatestLlm()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordingId])

  const emotionData = analysis?.emotion
    ? [
        { name: 'Anger', value: (analysis.emotion.anger_score || 0) * 100 },
        { name: 'Stress', value: (analysis.emotion.stress_score || 0) * 100 },
        { name: 'Calm', value: (analysis.emotion.calm_score || 0) * 100 },
        { name: 'Excitement', value: (analysis.emotion.excitement_score || 0) * 100 },
      ]
    : []

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
      <h2 className="text-xl font-semibold text-slate-100 mb-4">
        Compliance Analysis
      </h2>

      <div className="space-y-6">
        <div>
          <div className="flex items-center justify-between gap-4">
            <h3 className="text-sm font-medium text-slate-300">Llama Summary</h3>
            <button
              type="button"
              onClick={runLlm}
              disabled={!recordingId || llmLoading}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-slate-800 bg-slate-950/30 text-slate-200 hover:bg-slate-950/50 disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {llmLoading ? 'Analyzing…' : 'Regenerate'}
            </button>
          </div>

          {!recordingId && (
            <p className="text-xs text-slate-500 mt-2">Recording ID not available.</p>
          )}

          {llmError && (
            <p className="text-sm text-red-300 mt-2">{llmError}</p>
          )}

          {llm && (
            <div className="mt-3 rounded-md border border-slate-800 bg-slate-950/30 p-3">
              {(() => {
                const issues = llmSummary?.issues ?? []
                const overallRisk = llmSummary?.overallRisk
                const summary = llmSummary?.summary
                return (
                  <>
              <p className="text-xs text-slate-400">
                Provider: <span className="text-slate-200">{llm.provider}</span> · Model:{' '}
                <span className="text-slate-200">{llm.model}</span>
              </p>

              {overallRisk && (
                <p className="text-sm text-slate-200 mt-2">
                  Overall risk: <span className="font-semibold">{String(overallRisk).toUpperCase()}</span>
                </p>
              )}

              {summary ? (
                <p className="text-sm text-slate-200 mt-2">{summary}</p>
              ) : (
                <pre className="whitespace-pre-wrap text-sm text-slate-200 mt-2">{llm.raw}</pre>
              )}

              {issues.length > 0 && (
                <div className="mt-3 space-y-2">
                  {issues.slice(0, 6).map((issue: any, idx: number) => (
                    <div key={idx} className="rounded border border-slate-800 bg-slate-900/20 p-2">
                      <p className="text-xs text-slate-300">
                        <span className="font-semibold">{issue?.category || 'Issue'}</span>
                        {issue?.risk_level ? (
                          <span className="text-slate-400"> · {String(issue.risk_level).toUpperCase()}</span>
                        ) : null}
                      </p>
                      {issue?.rationale ? (
                        <p className="text-xs text-slate-200 mt-1">{issue.rationale}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
                  </>
                )
              })()}
            </div>
          )}
        </div>

        {llmSummary?.issues && llmSummary.issues.length > 0 && (
          <div>
            <h3 className="text-sm font-medium text-slate-300">Voice Surveillance</h3>
            <div className="mt-2 space-y-3">
              {llmSummary.issues.slice(0, 10).map((issue: any, idx: number) => (
                <div key={idx} className="rounded-md border border-slate-800 bg-slate-950/30 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="text-sm text-slate-100 font-medium">{issue?.category || 'Issue'}</div>
                    {issue?.risk_level ? (
                      <div className="text-xs text-slate-300">{String(issue.risk_level).toUpperCase()}</div>
                    ) : null}
                  </div>

                  {issue?.rationale ? (
                    <div className="mt-2 text-sm text-slate-200">{issue.rationale}</div>
                  ) : null}

                  {Array.isArray(issue?.evidence_quotes) && issue.evidence_quotes.length > 0 ? (
                    <div className="mt-2">
                      <div className="text-xs text-slate-400">Evidence</div>
                      <ul className="mt-1 list-disc list-inside text-xs text-slate-200 space-y-1">
                        {issue.evidence_quotes.slice(0, 6).map((q: any, i: number) => (
                          <li key={i}>{String(q)}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {Array.isArray(issue?.recommended_actions) && issue.recommended_actions.length > 0 ? (
                    <div className="mt-2">
                      <div className="text-xs text-slate-400">Recommended actions</div>
                      <ul className="mt-1 list-disc list-inside text-xs text-slate-200 space-y-1">
                        {issue.recommended_actions.slice(0, 6).map((a: any, i: number) => (
                          <li key={i}>{String(a)}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        )}

        {tags && tags.length > 0 && (
          <div>
            <h3 className="text-sm font-medium text-slate-300">Tags</h3>
            <div className="mt-2 flex flex-wrap gap-2">
              {tags.slice(0, 30).map((t) => (
                <span
                  key={t}
                  className="inline-flex items-center rounded-full border border-slate-800 bg-slate-950/30 px-2.5 py-1 text-xs text-slate-200"
                >
                  {t}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Prosody Metrics */}
        {analysis?.prosody && (
          <div>
            <h3 className="text-sm font-medium text-slate-300 mb-2">Prosody</h3>
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <p className="text-slate-400">Pitch Mean</p>
                <p className="font-semibold text-slate-100">
                  {analysis?.prosody?.pitch_mean?.toFixed(1) || '-'} Hz
                </p>
              </div>
              <div>
                <p className="text-slate-400">Speech Rate</p>
                <p className="font-semibold text-slate-100">
                  {analysis?.prosody?.speech_rate?.toFixed(2) || '-'} wps
                </p>
              </div>
              <div>
                <p className="text-slate-400">Jitter</p>
                <p className="font-semibold text-slate-100">
                  {analysis?.prosody?.jitter
                    ? (analysis.prosody.jitter * 100).toFixed(2) + '%'
                    : '-'}
                </p>
              </div>
              <div>
                <p className="text-slate-400">Voice Quality</p>
                <p className="font-semibold text-slate-100">
                  {analysis?.prosody?.voice_quality_score
                    ? (analysis.prosody.voice_quality_score * 100).toFixed(0) + '%'
                    : '-'}
                </p>
              </div>
            </div>
            {analysis?.prosody?.anomalies && analysis.prosody.anomalies.length > 0 && (
              <div className="mt-2">
                {analysis.prosody.anomalies.map((anomaly, idx) => (
                  <span
                    key={idx}
                    className="inline-block bg-yellow-950/40 text-yellow-200 text-xs px-2 py-1 rounded mr-1 mb-1 border border-yellow-900/40"
                  >
                    {anomaly}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Emotion Analysis */}
        {emotionData.length > 0 && (
          <div>
            <h3 className="text-sm font-medium text-slate-300 mb-2">Emotion</h3>
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={emotionData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                <XAxis dataKey="name" stroke="#94a3b8" />
                <YAxis stroke="#94a3b8" />
                <Tooltip />
                <Bar dataKey="value" fill="#3b82f6" />
              </BarChart>
            </ResponsiveContainer>
            {analysis?.emotion?.dominant_emotion && (
              <p className="text-sm text-slate-300 mt-2">
                Dominant: <span className="font-semibold">{analysis.emotion.dominant_emotion}</span>
              </p>
            )}
          </div>
        )}

        {/* Deepfake Detection */}
        {analysis?.deepfake && (
          <div>
            <h3 className="text-sm font-medium text-slate-300 mb-2">Deepfake Detection</h3>
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-slate-300">
                  {analysis.deepfake.is_deepfake ? 'Synthetic Voice Detected' : 'No Deepfake Detected'}
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  Confidence: {(analysis.deepfake.confidence || 0) * 100}%
                </p>
              </div>
              <span
                className={`px-3 py-1 rounded-full text-xs font-medium ${
                  analysis.deepfake.is_deepfake
                    ? 'bg-red-100 text-red-800'
                    : 'bg-green-100 text-green-800'
                }`}
              >
                {analysis.deepfake.is_deepfake ? 'HIGH RISK' : 'SAFE'}
              </span>
            </div>
            {analysis?.deepfake?.indicators && analysis.deepfake.indicators.length > 0 && (
              <div className="mt-2">
                {analysis.deepfake.indicators.map((indicator, idx) => (
                  <span
                    key={idx}
                    className="inline-block bg-orange-950/40 text-orange-200 text-xs px-2 py-1 rounded mr-1 mb-1 border border-orange-900/40"
                  >
                    {indicator}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Compliance Flags */}
        {analysis?.compliance_flags && analysis.compliance_flags.length > 0 && (
          <div>
            <h3 className="text-sm font-medium text-slate-300 mb-2">Compliance Flags</h3>
            <div className="flex flex-wrap gap-2">
              {analysis.compliance_flags.map((flag, idx) => (
                <span
                  key={idx}
                  className="inline-block bg-red-950/40 text-red-200 text-xs px-2 py-1 rounded border border-red-900/40"
                >
                  {flag}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Recommendations */}
        {analysis?.recommendations && analysis.recommendations.length > 0 && (
          <div>
            <h3 className="text-sm font-medium text-slate-300 mb-2">Recommendations</h3>
            <ul className="list-disc list-inside text-sm text-slate-300 space-y-1">
              {analysis.recommendations.map((rec, idx) => (
                <li key={idx}>{rec}</li>
              ))}
            </ul>
          </div>
        )}

        {!analysis && (
          <div className="text-xs text-slate-500">
            Audio-derived compliance metrics are not available for this call.
          </div>
        )}
      </div>
    </div>
  )
}

