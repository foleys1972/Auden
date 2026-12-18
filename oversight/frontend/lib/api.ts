import axios from 'axios'
import { toLogin } from './http'

// An empty value means the page's own address; see next.config.js.
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

const api = axios.create({
  baseURL: API_URL,
  // Send the session cookie, as apiFetch in ./http does.
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
})

api.interceptors.response.use(undefined, (error) => {
  if (error?.response?.status === 401) toLogin()
  return Promise.reject(error)
})

export interface Segment {
  id: string
  start: number
  end: number
  text: string
  confidence?: number
  speaker_label?: string
}

export interface LexiconHit {
  id: string
  lexicon_id: string
  recording_id: string
  transcript_segment_id?: string
  matched_text: string
  excerpt?: string
  start?: number
  end?: number
  confidence?: number
  lexicon_name: string
  category?: string
  severity?: string
}

export interface RiskAnalysis {
  overall_risk_score: number
  risk_level: string
  total_risks: number
  high_severity_count: number
  medium_severity_count: number
  low_severity_count: number
  events: any[]
}

export interface ComplianceAnalysis {
  prosody?: {
    pitch_mean?: number
    pitch_std?: number
    jitter?: number
    shimmer?: number
    hnr?: number
    speech_rate?: number
    voice_quality_score?: number
    anomalies?: string[]
  }
  emotion?: {
    anger_score?: number
    stress_score?: number
    calm_score?: number
    excitement_score?: number
    dominant_emotion?: string
    arousal_level?: string
    flags?: string[]
  }
  overlap?: {
    overlap_events?: any[]
    dominance_metrics?: {
      dominance_ratio?: number
      interruption_count?: number
      dominance_flag?: boolean
    }
    flags?: string[]
  }
  deepfake?: {
    is_deepfake?: boolean
    confidence?: number
    spoof_score?: number
    indicators?: string[]
    recommendation?: string
  }
  compliance_flags?: string[]
  overall_risk_score?: number
  recommendations?: string[]
}

export interface CallTranscription {
  recording_id: string
  original_filename: string
  transcript_text: string
  language?: string
  duration_seconds?: number
  segments: Segment[]
  lexicon_hits: LexiconHit[]
  risk_analysis?: RiskAnalysis
  compliance_analysis?: ComplianceAnalysis
}

export const uploadCall = async (
  file: File,
  options: {
    model_size?: string
    language?: string
    translate?: boolean
    lexicon_ids?: string
  } = {}
): Promise<CallTranscription> => {
  const formData = new FormData()
  formData.append('file', file)
  formData.append('model_size', options.model_size || 'base')
  if (options.language) {
    formData.append('language', options.language)
  }
  formData.append('translate', String(options.translate || false))
  if (options.lexicon_ids) {
    formData.append('lexicon_ids', options.lexicon_ids)
  }

  const response = await api.post<CallTranscription>('/calls/upload', formData, {
    headers: {
      'Content-Type': 'multipart/form-data',
    },
  })

  return response.data
}

export const getCall = async (recordingId: string): Promise<CallTranscription> => {
  const response = await api.get<CallTranscription>(`/calls/${recordingId}`)
  return response.data
}

export interface CallListItem {
  recording_id: string
  original_filename: string
  uploaded_at: string
  status: string
  duration_seconds?: number
  transcript_available: boolean
  call_id?: string | null
}

export interface CallSearchItem {
  recording_id: string
  original_filename: string
  uploaded_at: string
  call_id?: string | null
  excerpt: string
}

export const listCalls = async (limit: number = 50): Promise<CallListItem[]> => {
  const response = await api.get<CallListItem[]>('/calls', { params: { limit } })
  return response.data
}

export const searchCalls = async (q: string, limit: number = 50): Promise<CallSearchItem[]> => {
  const response = await api.get<CallSearchItem[]>('/calls/search', { params: { q, limit } })
  return response.data
}

export const getAudioUrl = (recordingId: string) => `${API_URL}/calls/${recordingId}/audio`
export const getTranscriptDownloadUrl = (recordingId: string) => `${API_URL}/calls/${recordingId}/transcript.txt`

export const healthCheck = async (): Promise<{ status: string }> => {
  const response = await api.get('/health')
  return response.data
}

