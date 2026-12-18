'use client'

import { useState } from 'react'

interface TranscriptViewerProps {
  segments: Segment[]
  lexiconHits: LexiconHit[]
  onSeek?: (seconds: number) => void
  overallConfidence?: number | null
  lowConfidenceThreshold?: number
}

type Segment = {
  id: string
  start: number
  end: number
  text: string
  confidence?: number | null
  speaker_label?: string | null
  words?: Word[] | null
}

type Word = {
  word: string
  start: number
  end: number
  confidence: number
}

type LexiconHit = {
  id: string
  transcript_segment_id?: string | null
  lexicon_name: string
  category?: string | null
  severity?: string | null
}

export default function TranscriptViewer({
  segments,
  lexiconHits,
  onSeek,
  overallConfidence = 0.9,
  lowConfidenceThreshold = 0.7,
}: TranscriptViewerProps) {
  const [selectedSegment, setSelectedSegment] = useState<Segment | null>(null)
  const [viewMode, setViewMode] = useState<'sections' | 'timeline' | 'full'>('sections')
  const [expandedWordDetails, setExpandedWordDetails] = useState<string | null>(null)

  const confidenceColor = (confidence: number) => {
    if (confidence >= 0.9) return 'text-green-400'
    if (confidence >= 0.8) return 'text-blue-400'
    if (confidence >= lowConfidenceThreshold) return 'text-yellow-400'
    return 'text-red-500'
  }

  const confidenceBadgeColor = (confidence: number) => {
    if (confidence >= 0.9) return 'bg-green-950 text-green-200 border-green-800'
    if (confidence >= 0.8) return 'bg-blue-950 text-blue-200 border-blue-800'
    if (confidence >= lowConfidenceThreshold) return 'bg-yellow-950 text-yellow-200 border-yellow-800'
    return 'bg-red-950 text-red-200 border-red-800'
  }

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  const getHitsForSegment = (segmentId: string) => {
    return lexiconHits.filter((hit) => hit.transcript_segment_id === segmentId)
  }

  const fullText = segments
    .map((s) => (s.text || '').trim())
    .filter(Boolean)
    .join(' ')

  const sections = (() => {
    const out: Array<{ start: number; end: number; speaker?: string | null; text: string; segmentIds: string[] }> = []
    for (const seg of segments) {
      const speaker = seg.speaker_label || null
      const prev = out[out.length - 1]
      const gap = prev ? Math.max(0, seg.start - prev.end) : 0
      const shouldMerge =
        prev &&
        prev.speaker === speaker &&
        gap <= 5 &&
        prev.text.length < 4000

      if (shouldMerge) {
        prev.end = seg.end
        prev.text = `${prev.text} ${(seg.text || '').trim()}`.trim()
        prev.segmentIds.push(seg.id)
      } else {
        out.push({
          start: seg.start,
          end: seg.end,
          speaker,
          text: (seg.text || '').trim(),
          segmentIds: [seg.id],
        })
      }
    }
    return out
  })()

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
      <div className="flex items-start justify-between gap-4 mb-4">
        <div className="flex-1">
          <h2 className="text-xl font-semibold text-slate-100">Transcript</h2>
          {overallConfidence !== undefined && overallConfidence !== null && (
            <div className="mt-2 flex items-center gap-2">
              <span className={`text-sm px-2 py-1 rounded border font-semibold ${confidenceBadgeColor(overallConfidence)}`}>
                Confidence: {(overallConfidence * 100).toFixed(1)}%
              </span>
              {overallConfidence < lowConfidenceThreshold && (
                <span className="text-xs text-yellow-200 bg-yellow-950 px-2 py-1 rounded">
                  ⚠️ Low confidence detected
                </span>
              )}
            </div>
          )}
        </div>
        <div className="inline-flex rounded-md border border-slate-800 bg-slate-950/30 p-1">
          <button
            type="button"
            onClick={() => setViewMode('sections')}
            className={`px-3 py-1 text-xs font-medium rounded ${
              viewMode === 'sections'
                ? 'bg-primary-600 text-white'
                : 'text-slate-300 hover:text-slate-100'
            }`}
          >
            Sections
          </button>
          <button
            type="button"
            onClick={() => setViewMode('timeline')}
            className={`px-3 py-1 text-xs font-medium rounded ${
              viewMode === 'timeline'
                ? 'bg-primary-600 text-white'
                : 'text-slate-300 hover:text-slate-100'
            }`}
          >
            Timeline
          </button>
          <button
            type="button"
            onClick={() => setViewMode('full')}
            className={`px-3 py-1 text-xs font-medium rounded ${
              viewMode === 'full'
                ? 'bg-primary-600 text-white'
                : 'text-slate-300 hover:text-slate-100'
            }`}
          >
            Full Text
          </button>
        </div>
      </div>
      
      {viewMode === 'full' ? (
        <div className="max-h-96 overflow-y-auto">
          <pre className="whitespace-pre-wrap text-sm text-slate-100 leading-6">
            {fullText || 'No transcript text available'}
          </pre>
        </div>
      ) : viewMode === 'timeline' ? (
        <div className="space-y-2 max-h-96 overflow-y-auto">
          {segments.map((seg) => {
            const segHits = getHitsForSegment(seg.id)
            return (
              <div key={seg.id} className="p-3 rounded-lg border border-slate-800 bg-slate-950/30">
                <div className="flex items-start justify-between gap-3 mb-1">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onSeek?.(seg.start)}
                      className="text-xs font-mono text-slate-300 hover:text-white underline-offset-2 hover:underline"
                      title="Seek playback to this segment"
                    >
                      {formatTime(seg.start)} - {formatTime(seg.end)}
                    </button>
                    {seg.speaker_label ? (
                      <span className="text-xs px-2 py-0.5 bg-blue-950/40 text-blue-200 rounded border border-blue-900/40">
                        {seg.speaker_label}
                      </span>
                    ) : null}
                    {seg.confidence !== undefined && seg.confidence !== null && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedWordDetails(expandedWordDetails === seg.id ? null : seg.id)
                        }
                        className={`text-xs px-2 py-0.5 rounded border ${confidenceBadgeColor(seg.confidence)} cursor-pointer hover:opacity-80`}
                        title="Click to see word-level confidence"
                      >
                        {(seg.confidence * 100).toFixed(0)}%
                      </button>
                    )}
                  </div>

                  {segHits.length > 0 ? (
                    <span className="text-xs text-yellow-200/90">
                      {segHits.length} hit{segHits.length === 1 ? '' : 's'}
                    </span>
                  ) : null}
                </div>

                <p className="text-sm text-slate-100">{(seg.text || '').trim()}</p>

                {/* Word-Level Confidence (Expanded) */}
                {expandedWordDetails === seg.id && seg.words && seg.words.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-slate-700">
                    <div className="text-xs text-slate-400 mb-2">Word-level confidence:</div>
                    <div className="flex flex-wrap gap-1">
                      {seg.words.map((word, wordIdx) => (
                        <span
                          key={wordIdx}
                          className={`text-xs px-1.5 py-0.5 rounded ${confidenceBadgeColor(word.confidence)}`}
                          title={`Confidence: ${(word.confidence * 100).toFixed(1)}%`}
                        >
                          {word.word}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="space-y-3 max-h-96 overflow-y-auto">
          {sections.map((section, idx) => {
            const sectionHits = lexiconHits.filter((h) => section.segmentIds.includes(String(h.transcript_segment_id || '')))
            return (
              <div key={idx} className="p-3 rounded-lg border border-slate-800 bg-slate-950/30">
                <div className="flex items-start justify-between mb-1">
                  <div className="flex items-center space-x-2">
                    <button
                      type="button"
                      onClick={() => onSeek?.(section.start)}
                      className="text-xs font-mono text-slate-300 hover:text-white underline-offset-2 hover:underline"
                      title="Seek playback to this time"
                    >
                      {formatTime(section.start)} - {formatTime(section.end)}
                    </button>
                    {section.speaker && (
                      <span className="text-xs px-2 py-0.5 bg-blue-950/40 text-blue-200 rounded border border-blue-900/40">
                        {section.speaker}
                      </span>
                    )}
                  </div>
                  {sectionHits.length > 0 && (
                    <span className="text-xs text-yellow-200/90">
                      {sectionHits.length} hit{sectionHits.length === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                <p className="text-sm text-slate-100">{section.text}</p>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

