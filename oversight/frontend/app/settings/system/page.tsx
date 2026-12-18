
'use client'

import { apiFetch } from '@/lib/http'

import { useEffect, useMemo, useState } from 'react'
import { CaptureLinkSettings } from '@/components/CaptureCalls'
import { useCaptureLink } from '@/components/useCaptureLink'
import { TranscriptionModels } from '@/components/TranscriptionModels'

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

type SettingItem = { key: string; value: any }

async function fetchLexicons(): Promise<Lexicon[]> {
  const res = await apiFetch(`${apiBase}/lexicons`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load lexicons (${res.status})`)
  return res.json()
}

async function fetchLLMCredentialsStatus(): Promise<LLMCredentialsStatus> {
  const res = await apiFetch(`${apiBase}/llm/credentials-status`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load LLM credential status (${res.status})`)
  return res.json()
}

async function fetchTranscriptionProviders(): Promise<any> {
  const res = await apiFetch(`${apiBase}/transcription-providers/`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load transcription providers (${res.status})`)
  return res.json()
}

async function selectTranscriptionProvider(provider: string): Promise<any> {
  const res = await apiFetch(`${apiBase}/transcription-providers/select`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider }),
  })
  if (!res.ok) throw new Error(`Failed to select provider (${res.status})`)
  return res.json()
}
type SettingsResponse = { settings: SettingItem[] }

type LLMReviewContext = {
  id: string
  name: string
  description?: string | null
  prompt_template: string
  active: boolean
  created_at: string
  updated_at: string
}

type QAMonitoringJob = {
  id: string
  name: string
  job_type: string
  monitor_path: string
  red_folder: string
  amber_folder: string
  green_folder: string
  retention_days: number
  active: boolean
  description?: string | null
  config?: any
  created_at: string
  updated_at: string
}

type Lexicon = {
  id: string
  name: string
  phrase: string
  category?: string | null
  severity?: string | null
}

type LLMCredentialsStatus = {
  openai: boolean
  gemini: boolean
  mistral: boolean
}

type Technology = {
  id: string
  name: string
  description?: string | null
  active: boolean
  criteria?: any
  created_at: string
  updated_at: string
}

type GovSite = {
  id: string
  name: string
  retention_days?: number | null
  created_at: string
  updated_at: string
}

type GovOrganisation = {
  id: string
  site_id: string
  name: string
  retention_days?: number | null
  created_at: string
  updated_at: string
}

type ReviewUser = {
  id: string
  display_name: string
  email?: string | null
  company_user_id?: string | null
  active: boolean
  end_dated_at?: string | null
}

async function fetchReviewUsers(organisationId: string): Promise<ReviewUser[]> {
  const qs = new URLSearchParams({ organisation_id: organisationId, include_inactive: 'true' })
  const res = await apiFetch(`${apiBase}/monitored-users?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load users to review (${res.status})`)
  return res.json()
}

async function createReviewUser(payload: {
  display_name: string
  email?: string | null
  company_user_id?: string | null
  site_id: string
  organisation_id: string
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, active: true }),
  })
  if (!res.ok) throw new Error(`Failed to add user (${res.status})`)
}

async function setReviewUserActive(userId: string, active: boolean): Promise<void> {
  const res = await apiFetch(`${apiBase}/monitored-users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ active }),
  })
  if (!res.ok) throw new Error(`Failed to update user (${res.status})`)
}

type GovFolder = {
  id: string
  organisation_id: string
  name: string
  description?: string | null
  retention_days?: number | null
  technology_id?: string | null
  technology_label?: string | null
  created_at: string
  updated_at: string
  monitoring_total: number
  monitoring_active: number
}

async function fetchGovSites(): Promise<GovSite[]> {
  const res = await apiFetch(`${apiBase}/governance/sites`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load sites (${res.status})`)
  return res.json()
}

async function createGovSite(payload: { name: string; retention_days?: number | null }): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/sites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create site (${res.status})`)
}

async function updateGovSite(siteId: string, payload: { name?: string; retention_days?: number | null }): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/sites/${encodeURIComponent(siteId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update site (${res.status})`)
}

async function deleteGovSite(siteId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/sites/${encodeURIComponent(siteId)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete site (${res.status})`)
}

async function fetchGovOrganisations(siteId?: string): Promise<GovOrganisation[]> {
  const qs = new URLSearchParams()
  if (siteId) qs.set('site_id', siteId)
  const res = await apiFetch(`${apiBase}/governance/organisations?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load organisations (${res.status})`)
  return res.json()
}

async function createGovOrganisation(payload: { site_id: string; name: string; retention_days?: number | null }): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/organisations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create organisation (${res.status})`)
}

async function deleteGovOrganisation(orgId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/organisations/${encodeURIComponent(orgId)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete organisation (${res.status})`)
}

async function updateGovOrganisation(orgId: string, payload: { site_id?: string; name?: string; retention_days?: number | null }): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/organisations/${encodeURIComponent(orgId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update organisation (${res.status})`)
}

async function fetchGovFolders(orgId?: string): Promise<GovFolder[]> {
  const qs = new URLSearchParams()
  if (orgId) qs.set('organisation_id', orgId)
  const res = await apiFetch(`${apiBase}/governance/folders?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load folders (${res.status})`)
  return res.json()
}

async function createGovFolder(payload: {
  organisation_id: string
  name: string
  description?: string | null
  retention_days?: number | null
  technology_label?: string | null
}): Promise<GovFolder> {
  const res = await apiFetch(`${apiBase}/governance/folders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create folder (${res.status})`)
  return res.json()
}

async function updateGovFolder(
  folderId: string,
  payload: {
    organisation_id?: string
    name?: string
    description?: string | null
    retention_days?: number | null
    technology_label?: string | null
  }
): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/folders/${encodeURIComponent(folderId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update folder (${res.status})`)
}

async function deleteGovFolder(folderId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete folder (${res.status})`)
}

type GovMonitoringJob = {
  id: string
  name: string
  job_type: string
  folder_id?: string | null
  active: boolean
  monitor_path: string
  config?: any
}

async function fetchGovMonitoringJobs(params?: { folder_id?: string; unlinked_only?: boolean }): Promise<GovMonitoringJob[]> {
  const qs = new URLSearchParams()
  if (params?.folder_id) qs.set('folder_id', params.folder_id)
  if (params?.unlinked_only) qs.set('unlinked_only', 'true')
  const res = await apiFetch(`${apiBase}/governance/monitoring-jobs?${qs.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load monitoring jobs (${res.status})`)
  return res.json()
}

async function linkJobToFolder(folderId: string, jobId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/folders/${encodeURIComponent(folderId)}/link-job`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ job_id: jobId }),
  })
  if (!res.ok) throw new Error(`Failed to link job (${res.status})`)
}

async function unlinkJobFromFolder(folderId: string, jobId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/governance/folders/${encodeURIComponent(folderId)}/unlink-job`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ job_id: jobId }),
  })
  if (!res.ok) throw new Error(`Failed to unlink job (${res.status})`)
}

async function fetchSettings(): Promise<Record<string, any>> {
  const res = await apiFetch(`${apiBase}/settings`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load settings (${res.status})`)
  const data = (await res.json()) as SettingsResponse
  const map: Record<string, any> = {}
  for (const item of data.settings || []) map[item.key] = item.value
  return map
}

async function putSettings(settings: Record<string, any>): Promise<void> {
  const res = await apiFetch(`${apiBase}/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings }),
  })
  if (!res.ok) throw new Error(`Failed to save settings (${res.status})`)
}

async function fetchContexts(): Promise<LLMReviewContext[]> {
  const res = await apiFetch(`${apiBase}/llm-review-contexts`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load review contexts (${res.status})`)
  return res.json()
}

async function createContext(payload: {
  name: string
  prompt_template: string
  description?: string | null
  active: boolean
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/llm-review-contexts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create context (${res.status})`)
}

async function updateContext(id: string, payload: {
  name?: string
  prompt_template?: string
  description?: string | null
  active?: boolean
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/llm-review-contexts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update context (${res.status})`)
}

async function deleteContext(id: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/llm-review-contexts/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete context (${res.status})`)
}

async function fetchMonitoringJobs(): Promise<QAMonitoringJob[]> {
  const res = await apiFetch(`${apiBase}/qa-monitoring`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load monitoring jobs (${res.status})`)
  return res.json()
}

async function createMonitoringJob(payload: {
  name: string
  monitor_path: string
  red_folder: string
  amber_folder: string
  green_folder: string
  retention_days: number
  active: boolean
  description?: string | null
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/qa-monitoring`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create monitoring job (${res.status})`)
}

async function startJob(jobId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/qa-monitoring/${encodeURIComponent(jobId)}/start`, { method: 'POST' })
  if (!res.ok) throw new Error(`Failed to start job (${res.status})`)
}

async function stopJob(jobId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/qa-monitoring/${encodeURIComponent(jobId)}/stop`, { method: 'POST' })
  if (!res.ok) throw new Error(`Failed to stop job (${res.status})`)
}

async function updateMonitoringJob(jobId: string, payload: {
  name?: string
  job_type?: string
  monitor_path?: string
  red_folder?: string
  amber_folder?: string
  green_folder?: string
  retention_days?: number
  active?: boolean
  description?: string | null
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/qa-monitoring/${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update job (${res.status})`)
}

async function deleteMonitoringJob(jobId: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/qa-monitoring/${encodeURIComponent(jobId)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete job (${res.status})`)
}

async function fetchTechnologies(): Promise<Technology[]> {
  const res = await apiFetch(`${apiBase}/technologies`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to load technologies (${res.status})`)
  return res.json()
}

async function createTechnology(payload: {
  name: string
  description?: string | null
  active: boolean
  criteria?: any
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/technologies`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to create technology (${res.status})`)
}

async function updateTechnology(id: string, payload: {
  name?: string
  description?: string | null
  active?: boolean
  criteria?: any
}): Promise<void> {
  const res = await apiFetch(`${apiBase}/technologies/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`Failed to update technology (${res.status})`)
}

async function deleteTechnology(id: string): Promise<void> {
  const res = await apiFetch(`${apiBase}/technologies/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete technology (${res.status})`)
}

type TranscriptionProvider = {
  name: string
  display_name: string
  description?: string
  available: boolean
  configured: boolean
  is_selected: boolean
}

export default function SystemSettingsPage() {
  const { connected: captureConnected } = useCaptureLink()
  const [tab, setTab] = useState<'llm' | 'monitoring' | 'technologies' | 'governance' | 'transcription'>('governance')

  const [settings, setSettings] = useState<Record<string, any>>({})
  const [loadingSettings, setLoadingSettings] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [settingsSaving, setSettingsSaving] = useState(false)

  const [contexts, setContexts] = useState<LLMReviewContext[]>([])
  const [loadingContexts, setLoadingContexts] = useState(false)
  const [contextsError, setContextsError] = useState<string | null>(null)

  const [contextDialogOpen, setContextDialogOpen] = useState(false)
  const [editingContext, setEditingContext] = useState<LLMReviewContext | null>(null)
  const [contextSaving, setContextSaving] = useState(false)
  const [contextForm, setContextForm] = useState({
    name: '',
    description: '',
    prompt_template: '',
    active: true,
  })

  const [jobs, setJobs] = useState<QAMonitoringJob[]>([])
  const [jobsLoading, setJobsLoading] = useState(false)
  const [jobsError, setJobsError] = useState<string | null>(null)

  const [lexicons, setLexicons] = useState<Lexicon[]>([])
  const [loadingLexicons, setLoadingLexicons] = useState(false)

  const [llmCreds, setLlmCreds] = useState<LLMCredentialsStatus | null>(null)

  const [transcriptionProviders, setTranscriptionProviders] = useState<TranscriptionProvider[]>([])
  const [loadingTranscriptionProviders, setLoadingTranscriptionProviders] = useState(false)
  const [transcriptionProvidersError, setTranscriptionProvidersError] = useState<string | null>(null)
  const [currentTranscriptionProvider, setCurrentTranscriptionProvider] = useState<string>('claude')
  const [lowConfidenceThreshold, setLowConfidenceThreshold] = useState<number>(0.7)

  const [jobDialogOpen, setJobDialogOpen] = useState(false)
  const [editingJob, setEditingJob] = useState<QAMonitoringJob | null>(null)
  const [jobSaving, setJobSaving] = useState(false)
  const [jobForm, setJobForm] = useState({
    name: '',
    job_type: 'QA',
    technology_id: '',
    monitor_path: '',
    retention_days: 3,
    active: false,
    description: '',
    apply_transcription: false,
    apply_qa: true,
    apply_lexicon: false,
    apply_llm: false,
    selected_lexicon_ids: [] as string[],
    selected_review_context_ids: [] as string[],
  })

  const [technologies, setTechnologies] = useState<Technology[]>([])
  const [technologiesLoading, setTechnologiesLoading] = useState(false)
  const [technologiesError, setTechnologiesError] = useState<string | null>(null)

  const [techDialogOpen, setTechDialogOpen] = useState(false)
  const [editingTech, setEditingTech] = useState<Technology | null>(null)
  const [techSaving, setTechSaving] = useState(false)
  const [techForm, setTechForm] = useState({
    name: '',
    description: '',
    active: true,
    userIdFieldsText: 'agent_id',
    fieldAliases: [] as { key: string; value: string }[],
    displayFields: [] as { key: string; source: string }[],
    showAdvanced: false,
    criteriaText: '{\n  "user_id_fields": ["agent_id"],\n  "field_aliases": {},\n  "display_fields": []\n}',
  })

  const llmProvider = String(settings['llm.provider'] ?? 'ollama')
  const llmModel = String(settings['llm.model'] ?? 'llama3.1')
  const ollamaBaseUrl = String(settings['llm.ollama.base_url'] ?? 'http://localhost:11434')
  const forceEnglishTranscription = Boolean(settings['transcription.force_english'] ?? false)
  const dashboardCallsLimit = Number(settings['dashboard.calls_limit'] ?? 50)
  const monitoringCopyRoot = String(settings['monitoring.copy_root'] ?? '')

  const [govSites, setGovSites] = useState<GovSite[]>([])
  const [govOrgs, setGovOrgs] = useState<GovOrganisation[]>([])
  const [govFolders, setGovFolders] = useState<GovFolder[]>([])
  const [reviewUsers, setReviewUsers] = useState<ReviewUser[]>([])
  const [newReviewName, setNewReviewName] = useState('')
  const [newReviewEmail, setNewReviewEmail] = useState('')
  const [newReviewCompanyId, setNewReviewCompanyId] = useState('')
  const [govUnlinkedJobs, setGovUnlinkedJobs] = useState<GovMonitoringJob[]>([])
  const [govLoading, setGovLoading] = useState(false)
  const [govError, setGovError] = useState<string | null>(null)
  const [selectedGovSiteId, setSelectedGovSiteId] = useState('')
  const [selectedGovOrgId, setSelectedGovOrgId] = useState('')

  const [newSiteName, setNewSiteName] = useState('')
  const [newOrgName, setNewOrgName] = useState('')
  const [newFolderName, setNewFolderName] = useState('')
  const [newFolderTechLabel, setNewFolderTechLabel] = useState('')
  const [newFolderRetentionDays, setNewFolderRetentionDays] = useState('')
  const [newFolderJobId, setNewFolderJobId] = useState('')

  const [newOrgRetentionDays, setNewOrgRetentionDays] = useState('')

  const [orgDialogOpen, setOrgDialogOpen] = useState(false)
  const [editingOrg, setEditingOrg] = useState<GovOrganisation | null>(null)
  const [orgForm, setOrgForm] = useState({ name: '', retention_days: '' })
  const [orgSaving, setOrgSaving] = useState(false)

  const [siteDialogOpen, setSiteDialogOpen] = useState(false)
  const [editingSite, setEditingSite] = useState<GovSite | null>(null)
  const [siteForm, setSiteForm] = useState({ name: '', retention_days: '' })
  const [siteSaving, setSiteSaving] = useState(false)

  const [folderDialogOpen, setFolderDialogOpen] = useState(false)
  const [editingFolder, setEditingFolder] = useState<GovFolder | null>(null)
  const [folderForm, setFolderForm] = useState({ name: '', technology_label: '', retention_days: '' })
  const [folderSaving, setFolderSaving] = useState(false)

  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false)
  const [confirmTitle, setConfirmTitle] = useState('')
  const [confirmMessage, setConfirmMessage] = useState('')
  const [confirmAction, setConfirmAction] = useState<null | (() => Promise<void>)>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  const retentionDefault = useMemo(() => {
    const v = settings['monitoring.retention_days_default']
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : 3
  }, [settings])

  async function reloadAll() {
    setLoadingSettings(true)
    setSettingsError(null)
    try {
      const data = await fetchSettings()
      setSettings(data)
    } catch (e: any) {
      setSettingsError(e?.message || 'Failed to load settings')
    } finally {
      setLoadingSettings(false)
    }
  }

  async function reloadTranscriptionProviders() {
    setLoadingTranscriptionProviders(true)
    setTranscriptionProvidersError(null)
    try {
      const data = await fetchTranscriptionProviders()
      setTranscriptionProviders(data.providers || [])
      setCurrentTranscriptionProvider(data.current_provider || 'claude')
      setLowConfidenceThreshold(data.low_confidence_threshold || 0.7)
    } catch (e: any) {
      setTranscriptionProvidersError(e?.message || 'Failed to load transcription providers')
    } finally {
      setLoadingTranscriptionProviders(false)
    }
  }

  async function reloadTechnologies() {
    setTechnologiesLoading(true)
    setTechnologiesError(null)
    try {
      const rows = await fetchTechnologies()
      setTechnologies(rows)
    } catch (e: any) {
      setTechnologiesError(e?.message || 'Failed to load technologies')
    } finally {
      setTechnologiesLoading(false)
    }
  }

  async function saveMonitoringSettings() {
    setSettingsSaving(true)
    setSettingsError(null)
    try {
      await putSettings({
        'monitoring.copy_root': String(settings['monitoring.copy_root'] ?? '').trim(),
      })
      await reloadAll()
    } catch (e: any) {
      setSettingsError(e?.message || 'Failed to save settings')
    } finally {
      setSettingsSaving(false)
    }
  }

  async function reloadContexts() {
    setLoadingContexts(true)
    setContextsError(null)
    try {
      const data = await fetchContexts()
      setContexts(data)
    } catch (e: any) {
      setContextsError(e?.message || 'Failed to load contexts')
      setContexts([])
    } finally {
      setLoadingContexts(false)
    }
  }

  async function reloadJobs() {
    setJobsLoading(true)
    setJobsError(null)
    try {
      const data = await fetchMonitoringJobs()
      setJobs(data)
    } catch (e: any) {
      setJobsError(e?.message || 'Failed to load monitoring jobs')
      setJobs([])
    } finally {
      setJobsLoading(false)
    }
  }

  useEffect(() => {
    reloadAll()
    reloadContexts()
    reloadJobs()
    reloadTechnologies()
    reloadTranscriptionProviders()
    ;(async () => {
      setLoadingLexicons(true)
      try {
        const data = await fetchLexicons()
        setLexicons(data)
      } catch {
        setLexicons([])
      } finally {
        setLoadingLexicons(false)
      }
    })()

    ;(async () => {
      try {
        const s = await fetchLLMCredentialsStatus()
        setLlmCreds(s)
      } catch {
        setLlmCreds(null)
      }
    })()
  }, [])

  async function reloadGovernance(siteId?: string, orgId?: string) {
    setGovLoading(true)
    setGovError(null)
    try {
      const sites = await fetchGovSites()
      setGovSites(sites)

      const effectiveSiteId = siteId ?? selectedGovSiteId
      if (effectiveSiteId) {
        const orgs = await fetchGovOrganisations(effectiveSiteId)
        setGovOrgs(orgs)
      } else {
        setGovOrgs([])
      }

      const effectiveOrgId = orgId ?? selectedGovOrgId
      if (effectiveOrgId) {
        const folders = await fetchGovFolders(effectiveOrgId)
        setGovFolders(folders)
        setReviewUsers(await fetchReviewUsers(effectiveOrgId))

        // Jobs list for linking
        try {
          const unlinked = await fetchGovMonitoringJobs({ unlinked_only: true })
          setGovUnlinkedJobs(unlinked)
        } catch {
          setGovUnlinkedJobs([])
        }
      } else {
        setGovFolders([])
        setGovUnlinkedJobs([])
        setReviewUsers([])
      }
    } catch (e: any) {
      setGovError(e?.message || 'Failed to load governance')
      setGovSites([])
      setGovOrgs([])
      setGovFolders([])
      setGovUnlinkedJobs([])
      setReviewUsers([])
    } finally {
      setGovLoading(false)
    }
  }

  function openEditSiteModal(s: GovSite) {
    setEditingSite(s)
    setSiteForm({ name: s.name || '', retention_days: String(s.retention_days ?? '') })
    setSiteDialogOpen(true)
  }

  async function saveSiteModal() {
    if (!editingSite) return
    setSiteSaving(true)
    setGovError(null)
    try {
      const name = String(siteForm.name || '').trim()
      if (!name) throw new Error('Site name is required')
      const rRaw = String(siteForm.retention_days || '').trim()
      const retention = rRaw ? Number(rRaw) : null
      if (rRaw && !Number.isFinite(retention)) throw new Error('Retention days must be a number')
      await updateGovSite(editingSite.id, { name, retention_days: retention })
      setSiteDialogOpen(false)
      await reloadGovernance(selectedGovSiteId || editingSite.id, selectedGovOrgId)
    } catch (e: any) {
      setGovError(e?.message || 'Failed to update site')
    } finally {
      setSiteSaving(false)
    }
  }

  function openEditFolderModal(f: GovFolder) {
    setEditingFolder(f)
    setFolderForm({
      name: f.name || '',
      technology_label: String(f.technology_label || ''),
      retention_days: String(f.retention_days ?? ''),
    })
    setFolderDialogOpen(true)
  }

  async function saveFolderModal() {
    if (!editingFolder) return
    setFolderSaving(true)
    setGovError(null)
    try {
      const name = String(folderForm.name || '').trim()
      if (!name) throw new Error('Folder name is required')
      const tech = String(folderForm.technology_label || '').trim()
      const rRaw = String(folderForm.retention_days || '').trim()
      const retention = rRaw ? Number(rRaw) : null
      if (rRaw && !Number.isFinite(retention)) throw new Error('Retention days must be a number')
      await updateGovFolder(editingFolder.id, { name, technology_label: tech || null, retention_days: retention })
      setFolderDialogOpen(false)
      await reloadGovernance(selectedGovSiteId, selectedGovOrgId)
    } catch (e: any) {
      setGovError(e?.message || 'Failed to update folder')
    } finally {
      setFolderSaving(false)
    }
  }

  function openEditOrgModal(o: GovOrganisation) {
    setEditingOrg(o)
    setOrgForm({ name: o.name || '', retention_days: String(o.retention_days ?? '') })
    setOrgDialogOpen(true)
  }

  async function saveOrgModal() {
    if (!editingOrg) return
    setOrgSaving(true)
    setGovError(null)
    try {
      const name = String(orgForm.name || '').trim()
      if (!name) throw new Error('Organisation name is required')
      const rRaw = String(orgForm.retention_days || '').trim()
      const retention = rRaw ? Number(rRaw) : null
      if (rRaw && !Number.isFinite(retention)) throw new Error('Retention days must be a number')
      await updateGovOrganisation(editingOrg.id, { name, retention_days: retention })
      setOrgDialogOpen(false)
      await reloadGovernance(selectedGovSiteId, selectedGovOrgId)
    } catch (e: any) {
      setGovError(e?.message || 'Failed to update organisation')
    } finally {
      setOrgSaving(false)
    }
  }

  function openConfirm(title: string, message: string, action: () => Promise<void>) {
    setConfirmTitle(title)
    setConfirmMessage(message)
    setConfirmAction(() => action)
    setConfirmDialogOpen(true)
  }

  async function runConfirm() {
    if (!confirmAction) return
    setConfirmBusy(true)
    setGovError(null)
    try {
      await confirmAction()
      setConfirmDialogOpen(false)
    } catch (e: any) {
      setGovError(e?.message || 'Operation failed')
    } finally {
      setConfirmBusy(false)
    }
  }

  useEffect(() => {
    if (tab === 'governance') {
      reloadGovernance()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  async function saveLLMSettings() {
    setSettingsSaving(true)
    setSettingsError(null)
    try {
      await putSettings({
        'llm.provider': settings['llm.provider'] ?? 'ollama',
        'llm.model': settings['llm.model'] ?? 'llama3.1',
        'llm.ollama.base_url': settings['llm.ollama.base_url'] ?? 'http://localhost:11434',
        'transcription.force_english': Boolean(settings['transcription.force_english'] ?? false),
        'dashboard.calls_limit': Number(settings['dashboard.calls_limit'] ?? 50),
      })
      await reloadAll()
    } catch (e: any) {
      setSettingsError(e?.message || 'Failed to save settings')
    } finally {
      setSettingsSaving(false)
    }
  }

  function openCreateContext() {
    setEditingContext(null)
    setContextForm({ name: '', description: '', prompt_template: '', active: true })
    setContextDialogOpen(true)
  }

  function openEditContext(ctx: LLMReviewContext) {
    setEditingContext(ctx)
    setContextForm({
      name: ctx.name || '',
      description: (ctx.description as string) || '',
      prompt_template: ctx.prompt_template || '',
      active: Boolean(ctx.active),
    })
    setContextDialogOpen(true)
  }

  async function submitContext() {
    if (!contextForm.name.trim() || !contextForm.prompt_template.trim()) {
      setContextsError('Name and prompt template are required')
      return
    }

    setContextSaving(true)
    setContextsError(null)
    try {
      const payload = {
        name: contextForm.name.trim(),
        description: contextForm.description.trim() ? contextForm.description.trim() : null,
        prompt_template: contextForm.prompt_template,
        active: contextForm.active,
      }
      if (editingContext) {
        await updateContext(editingContext.id, payload)
      } else {
        await createContext(payload)
      }
      setContextDialogOpen(false)
      await reloadContexts()
    } catch (e: any) {
      setContextsError(e?.message || 'Failed to save context')
    } finally {
      setContextSaving(false)
    }
  }

  async function handleDeleteContext(ctx: LLMReviewContext) {
    const ok = window.confirm(`Delete context "${ctx.name}"?`)
    if (!ok) return
    setContextsError(null)
    try {
      await deleteContext(ctx.id)
      await reloadContexts()
    } catch (e: any) {
      setContextsError(e?.message || 'Failed to delete context')
    }
  }

  function openCreateJob() {
    setEditingJob(null)
    setJobForm({
      name: '',
      job_type: 'QA',
      technology_id: '',
      monitor_path: '',
      retention_days: retentionDefault,
      active: false,
      description: '',
      apply_transcription: false,
      apply_qa: true,
      apply_lexicon: false,
      apply_llm: false,
      selected_lexicon_ids: [],
      selected_review_context_ids: [],
    })
    setJobDialogOpen(true)
  }

  function openEditJob(job: QAMonitoringJob) {
    const cfg = (job.config || {}) as any
    setEditingJob(job)
    setJobForm({
      name: job.name || '',
      job_type: job.job_type || 'QA',
      technology_id: String(cfg.technology_id || ''),
      monitor_path: job.monitor_path || '',
      retention_days: Number(job.retention_days) || retentionDefault,
      active: Boolean(job.active),
      description: (job.description as string) || '',
      apply_transcription: cfg.apply_transcription ?? false,
      apply_qa: cfg.apply_qa ?? true,
      apply_lexicon: cfg.apply_lexicon ?? false,
      apply_llm: cfg.apply_llm ?? false,
      selected_lexicon_ids: Array.isArray(cfg.lexicon_ids) ? cfg.lexicon_ids : [],
      selected_review_context_ids: Array.isArray(cfg.review_context_ids) ? cfg.review_context_ids : [],
    })
    setJobDialogOpen(true)
  }

  async function submitJob() {
    if (!jobForm.name.trim() || !jobForm.monitor_path.trim()) {
      setJobsError('Name and monitor path are required')
      return
    }

    const mp = jobForm.monitor_path.trim().replace(/\\+$/, '')
    const red = `${mp}\\processed\\qa\\red`
    const amber = `${mp}\\processed\\qa\\amber`
    const green = `${mp}\\processed\\qa\\green`

    setJobSaving(true)
    setJobsError(null)
    try {
      const payload = {
        name: jobForm.name.trim(),
        job_type: jobForm.job_type,
        monitor_path: mp,
        red_folder: red,
        amber_folder: amber,
        green_folder: green,
        retention_days: Number(jobForm.retention_days) || 3,
        active: Boolean(jobForm.active),
        description: jobForm.description.trim() ? jobForm.description.trim() : null,
        config: {
          apply_transcription: Boolean(jobForm.apply_transcription),
          apply_qa: Boolean(jobForm.apply_qa),
          apply_lexicon: Boolean(jobForm.apply_lexicon),
          apply_llm: Boolean(jobForm.apply_llm),
          lexicon_ids: jobForm.selected_lexicon_ids,
          review_context_ids: jobForm.selected_review_context_ids,
          technology_id: String(jobForm.technology_id || '').trim() || null,
        },
      }

      if (editingJob) {
        await updateMonitoringJob(editingJob.id, payload)
      } else {
        await createMonitoringJob(payload)
      }
      setJobDialogOpen(false)
      await reloadJobs()
    } catch (e: any) {
      setJobsError(e?.message || 'Failed to create monitoring job')
    } finally {
      setJobSaving(false)
    }
  }

  async function handleDeleteJob(job: QAMonitoringJob) {
    const ok = window.confirm(`Delete monitoring job "${job.name}"?`)
    if (!ok) return
    setJobsError(null)
    try {
      await deleteMonitoringJob(job.id)
      await reloadJobs()
    } catch (e: any) {
      setJobsError(e?.message || 'Failed to delete job')
    }
  }

  async function handleStart(jobId: string) {
    setJobsError(null)
    try {
      await startJob(jobId)
      await reloadJobs()
    } catch (e: any) {
      setJobsError(e?.message || 'Failed to start job')
    }
  }

  async function handleStop(jobId: string) {
    setJobsError(null)
    try {
      await stopJob(jobId)
      await reloadJobs()
    } catch (e: any) {
      setJobsError(e?.message || 'Failed to stop job')
    }
  }

  function openCreateTech() {
    setEditingTech(null)
    setTechForm({
      name: '',
      description: '',
      active: true,
      userIdFieldsText: 'agent_id',
      fieldAliases: [],
      displayFields: [],
      showAdvanced: false,
      criteriaText: '{\n  "user_id_field": "agent_id",\n  "field_aliases": {},\n  "display_fields": []\n}',
    })
    setTechDialogOpen(true)
  }

  function openEditTech(t: Technology) {
    setEditingTech(t)
    let txt = ''
    let userIdFieldsText = 'agent_id'
    let fieldAliases: { key: string; value: string }[] = []
    let displayFields: { key: string; source: string }[] = []
    try {
      txt = JSON.stringify(t.criteria ?? {}, null, 2)
      const c = (t.criteria ?? {}) as any
      if (typeof c.user_id_field === 'string' && String(c.user_id_field || '').trim()) {
        userIdFieldsText = String(c.user_id_field || '').trim()
      } else if (Array.isArray(c.user_id_fields) && c.user_id_fields.length > 0) {
        userIdFieldsText = String(c.user_id_fields[0] || '').trim() || userIdFieldsText
      }
      if (c.field_aliases && typeof c.field_aliases === 'object') {
        fieldAliases = Object.entries(c.field_aliases as Record<string, any>)
          .map(([k, v]) => ({ key: String(k || '').trim(), value: String(v || '').trim() }))
          .filter((it) => it.key && it.value)
      }
      if (Array.isArray(c.display_fields)) {
        displayFields = c.display_fields
          .map((it: any) => ({ key: String(it?.key || '').trim(), source: String(it?.source || '').trim() }))
          .filter((it: any) => it.key && it.source)
      }
    } catch {
      txt = ''
    }
    setTechForm({
      name: t.name || '',
      description: t.description || '',
      active: Boolean(t.active),
      userIdFieldsText,
      fieldAliases,
      displayFields,
      showAdvanced: false,
      criteriaText: txt || '{\n}',
    })
    setTechDialogOpen(true)
  }

  async function handleSaveTech() {
    setTechSaving(true)
    setTechnologiesError(null)
    try {
      const name = String(techForm.name || '').trim()
      if (!name) throw new Error('Name is required')

      let criteria: any = null
      if (techForm.showAdvanced) {
        const raw = String(techForm.criteriaText || '').trim()
        if (raw) {
          try {
            criteria = JSON.parse(raw)
          } catch {
            throw new Error('Criteria must be valid JSON')
          }
        }
      } else {
        const userIdField = String(techForm.userIdFieldsText || '').trim()
        if (!userIdField) throw new Error('User ID field is required')

        const aliases: Record<string, string> = {}
        for (const it of techForm.fieldAliases || []) {
          const k = String(it.key || '').trim()
          const v = String(it.value || '').trim()
          if (k && v) aliases[k] = v
        }

        const display = (techForm.displayFields || [])
          .map((it) => ({ key: String(it.key || '').trim(), source: String(it.source || '').trim() }))
          .filter((it) => it.key && it.source)

        criteria = {
          user_id_field: userIdField,
          field_aliases: aliases,
          display_fields: display,
        }
      }

      if (editingTech) {
        await updateTechnology(editingTech.id, {
          name,
          description: String(techForm.description || '').trim() || null,
          active: Boolean(techForm.active),
          criteria,
        })
      } else {
        await createTechnology({
          name,
          description: String(techForm.description || '').trim() || null,
          active: Boolean(techForm.active),
          criteria,
        })
      }

      setTechDialogOpen(false)
      await reloadTechnologies()
    } catch (e: any) {
      setTechnologiesError(e?.message || 'Failed to save technology')
    } finally {
      setTechSaving(false)
    }
  }

  async function handleDeleteTech(t: Technology) {
    const ok = window.confirm(`Delete technology "${t.name}"?`)
    if (!ok) return
    setTechnologiesError(null)
    try {
      await deleteTechnology(t.id)
      await reloadTechnologies()
    } catch (e: any) {
      setTechnologiesError(e?.message || 'Failed to delete technology')
    }
  }

  return (
    <main>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-100">System Settings</h1>
        <p className="mt-1 text-sm text-slate-400">
          {captureConnected
            ? 'People whose recordings should be reviewed, and the Auden Capture connection.'
            : 'Model providers, review contexts, and folder monitoring.'}
        </p>
      </div>

      <CaptureLinkSettings />

      <div className="mb-4 flex gap-2">
        <button
          className={
            tab === 'governance'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('governance')}
        >
          Governance
        </button>
        <button
          className={
            tab === 'llm'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('llm')}
        >
          LLM Integrations
        </button>
        {/* Transcription: the models used for Auden Capture's calls, so shown when linked too */}
        <button
          className={
            tab === 'transcription'
              ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
              : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
          }
          onClick={() => setTab('transcription')}
        >
          Transcription
        </button>
        {!captureConnected && (
          <>
            <button
              className={
                tab === 'monitoring'
                  ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
                  : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
              }
              onClick={() => setTab('monitoring')}
            >
              Folder Monitoring
            </button>
            <button
              className={
                tab === 'technologies'
                  ? 'px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm'
                  : 'px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm'
              }
              onClick={() => setTab('technologies')}
            >
              Technologies & Mappings
            </button>
          </>
        )}
      </div>

      {(settingsError || contextsError || jobsError || technologiesError || govError) && (
        <div className="rounded-md bg-red-50 p-4 mb-4">
          <p className="text-sm text-red-700">{settingsError || contextsError || jobsError || technologiesError || govError}</p>
        </div>
      )}

      {orgDialogOpen && editingOrg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-lg rounded-lg border border-slate-800 bg-slate-950 p-5">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <div className="text-lg font-semibold text-slate-100">Edit Organisation</div>
                <div className="text-sm text-slate-400">Update organisation name and retention period.</div>
              </div>
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setOrgDialogOpen(false)}
                disabled={orgSaving}
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                <input
                  value={orgForm.name}
                  onChange={(e) => setOrgForm((s) => ({ ...s, name: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={orgSaving}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Retention days</label>
                <input
                  value={orgForm.retention_days}
                  onChange={(e) => setOrgForm((s) => ({ ...s, retention_days: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={orgSaving}
                  placeholder="Leave blank to inherit"
                />
              </div>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setOrgDialogOpen(false)}
                disabled={orgSaving}
              >
                Cancel
              </button>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => saveOrgModal()}
                disabled={orgSaving}
              >
                {orgSaving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === 'governance' ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="mb-6">
            <h2 className="text-lg font-semibold text-slate-100">Governance</h2>
            <p className="text-sm text-slate-400">
              {captureConnected
                ? 'Under each organisation, name the people whose recordings should be reviewed. Calls and chats are read from Auden Capture.'
                : 'Sites → Organisations. Under each organisation, name the people whose recordings should be reviewed, then the folders those recordings come from. Retention inherits from the parent when left blank.'}
            </p>
          </div>

          <div className="mb-4">
            <label className="block text-xs font-medium text-slate-300 mb-1">Create Site</label>
            <div className="flex gap-2">
              <input
                value={newSiteName}
                onChange={(e) => setNewSiteName(e.target.value)}
                className="flex-1 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={govLoading}
              />
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                disabled={govLoading}
                onClick={async () => {
                  try {
                    const name = String(newSiteName || '').trim()
                    if (!name) return
                    await createGovSite({ name })
                    setNewSiteName('')
                    await reloadGovernance('', '')
                  } catch (e: any) {
                    setGovError(e?.message || 'Failed to create site')
                  }
                }}
              >
                Add
              </button>
            </div>
          </div>

          {govLoading ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : govSites.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No sites configured.</div>
          ) : (
            <div className="space-y-3">
              {govSites.map((site) => {
                const expanded = selectedGovSiteId === site.id
                return (
                  <div key={site.id} className="rounded-lg border border-slate-800 bg-slate-950/30">
                    <div className="p-4 flex items-start justify-between gap-4">
                      <button
                        className="text-left"
                        onClick={async () => {
                          if (expanded) {
                            setSelectedGovSiteId('')
                            setSelectedGovOrgId('')
                            setGovOrgs([])
                            setGovFolders([])
                            return
                          }
                          setSelectedGovSiteId(site.id)
                          setSelectedGovOrgId('')
                          await reloadGovernance(site.id, '')
                        }}
                      >
                        <div className="text-base font-semibold text-slate-100">{site.name}</div>
                        <div className="text-xs text-slate-400 mt-1">Retention days: {String(site.retention_days ?? '(inherit/none)')}</div>
                      </button>
                      <div className="flex items-center gap-2">
                        <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs" onClick={() => openEditSiteModal(site)}>
                          Edit
                        </button>
                        <button
                          className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                          onClick={() =>
                            openConfirm('Delete site', `Delete site "${site.name}"? This will remove everything under it.`, async () => {
                              await deleteGovSite(site.id)
                              if (selectedGovSiteId === site.id) {
                                setSelectedGovSiteId('')
                                setSelectedGovOrgId('')
                                setGovOrgs([])
                                setGovFolders([])
                              }
                              await reloadGovernance('', '')
                            })
                          }
                        >
                          Delete
                        </button>
                      </div>
                    </div>

                    {expanded && (
                      <div className="border-t border-slate-800 p-4">
                        <div className="mb-3">
                          <div className="text-sm font-medium text-slate-200">Organisations</div>
                          <div className="text-xs text-slate-400 mt-1">Organisation names can repeat across sites.</div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mb-4">
                          <div className="md:col-span-2">
                            <input
                              value={newOrgName}
                              onChange={(e) => setNewOrgName(e.target.value)}
                              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                              placeholder="New organisation name"
                              disabled={govLoading}
                            />
                          </div>
                          <div>
                            <input
                              value={newOrgRetentionDays}
                              onChange={(e) => setNewOrgRetentionDays(e.target.value)}
                              className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                              placeholder="Retention days (blank inherit)"
                              disabled={govLoading}
                            />
                          </div>
                          <div className="md:col-span-3">
                            <button
                              className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                              disabled={govLoading}
                              onClick={async () => {
                                try {
                                  const name = String(newOrgName || '').trim()
                                  if (!name) return
                                  const rRaw = String(newOrgRetentionDays || '').trim()
                                  const retention = rRaw ? Number(rRaw) : null
                                  if (rRaw && !Number.isFinite(retention)) return
                                  await createGovOrganisation({ site_id: site.id, name, retention_days: retention })
                                  setNewOrgName('')
                                  setNewOrgRetentionDays('')
                                  await reloadGovernance(site.id, '')
                                } catch (e: any) {
                                  setGovError(e?.message || 'Failed to create organisation')
                                }
                              }}
                            >
                              Add Organisation
                            </button>
                          </div>
                        </div>

                        {govOrgs.length === 0 ? (
                          <div className="text-sm text-slate-400">No organisations under this site.</div>
                        ) : (
                          <div className="space-y-2">
                            {govOrgs.map((org) => {
                              const orgExpanded = selectedGovOrgId === org.id
                              const orgRetentionEffective = org.retention_days ?? site.retention_days
                              return (
                                <div key={org.id} className="rounded-md border border-slate-800 bg-slate-950/20">
                                  <div className="p-3 flex items-start justify-between gap-3">
                                    <button
                                      className="text-left"
                                      onClick={async () => {
                                        if (orgExpanded) {
                                          setSelectedGovOrgId('')
                                          setGovFolders([])
                                          setReviewUsers([])
                                          return
                                        }
                                        setSelectedGovOrgId(org.id)
                                        setReviewUsers([])
                                        await reloadGovernance(site.id, org.id)
                                      }}
                                    >
                                      <div className="text-sm font-medium text-slate-100">{org.name}</div>
                                      <div className="text-xs text-slate-400 mt-1">
                                        Retention days: {String(org.retention_days ?? '(inherit)')} • Effective: {String(orgRetentionEffective ?? '')}
                                      </div>
                                    </button>
                                    <div className="flex items-center gap-2">
                                      <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs" onClick={() => openEditOrgModal(org)}>
                                        Edit
                                      </button>
                                      <button
                                        className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                                        onClick={() =>
                                          openConfirm('Delete organisation', `Delete organisation "${org.name}"? This will remove folders under it.`, async () => {
                                            await deleteGovOrganisation(org.id)
                                            if (selectedGovOrgId === org.id) {
                                              setSelectedGovOrgId('')
                                              setGovFolders([])
                                            }
                                            await reloadGovernance(site.id, '')
                                          })
                                        }
                                      >
                                        Delete
                                      </button>
                                    </div>
                                  </div>

                                  {orgExpanded && (
                                    <div className="border-t border-slate-800 p-3">
                                      <div className="mb-2 text-sm font-medium text-slate-200">Users to review</div>
                                      <div className="text-xs text-slate-400 mb-3">
                                        Recordings for these people are the ones Auden Oversight checks. The company user id is how a recording is matched to them.
                                      </div>
                                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mb-3">
                                        <input
                                          value={newReviewName}
                                          onChange={(e) => setNewReviewName(e.target.value)}
                                          className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                          placeholder="Name"
                                          disabled={govLoading}
                                        />
                                        <input
                                          value={newReviewEmail}
                                          onChange={(e) => setNewReviewEmail(e.target.value)}
                                          className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                          placeholder="Email"
                                          disabled={govLoading}
                                        />
                                        <input
                                          value={newReviewCompanyId}
                                          onChange={(e) => setNewReviewCompanyId(e.target.value)}
                                          className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                          placeholder="Company user id"
                                          disabled={govLoading}
                                        />
                                        <div className="md:col-span-3">
                                          <button
                                            className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                                            disabled={govLoading}
                                            onClick={async () => {
                                              try {
                                                const name = String(newReviewName || '').trim()
                                                if (!name) throw new Error('Name is required')
                                                await createReviewUser({
                                                  display_name: name,
                                                  email: String(newReviewEmail || '').trim() || null,
                                                  company_user_id: String(newReviewCompanyId || '').trim() || null,
                                                  site_id: site.id,
                                                  organisation_id: org.id,
                                                })
                                                setNewReviewName('')
                                                setNewReviewEmail('')
                                                setNewReviewCompanyId('')
                                                await reloadGovernance(site.id, org.id)
                                              } catch (e: any) {
                                                setGovError(e?.message || 'Failed to add user')
                                              }
                                            }}
                                          >
                                            Add user
                                          </button>
                                        </div>
                                      </div>
                                      {reviewUsers.length === 0 ? (
                                        <div className="text-sm text-slate-400 mb-4">No users to review under this organisation.</div>
                                      ) : (
                                        <div className="space-y-2 mb-4">
                                          {reviewUsers.map((u) => (
                                            <div key={u.id} className="p-3 rounded-md border border-slate-800 bg-slate-950/30 flex items-start justify-between gap-3">
                                              <div>
                                                <div className="text-sm font-medium text-slate-100">
                                                  {u.display_name}
                                                  {!u.active && <span className="ml-2 text-xs text-slate-400">ended</span>}
                                                </div>
                                                <div className="text-xs text-slate-400 mt-1">
                                                  {u.email || 'No email'}
                                                  {u.company_user_id ? ` · ${u.company_user_id}` : ''}
                                                </div>
                                              </div>
                                              <button
                                                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                                                onClick={async () => {
                                                  try {
                                                    await setReviewUserActive(u.id, !u.active)
                                                    await reloadGovernance(site.id, org.id)
                                                  } catch (e: any) {
                                                    setGovError(e?.message || 'Failed to update user')
                                                  }
                                                }}
                                              >
                                                {u.active ? 'End-date' : 'Reactivate'}
                                              </button>
                                            </div>
                                          ))}
                                        </div>
                                      )}

                                      <div className="mb-2 text-sm font-medium text-slate-200">Monitored folders</div>

                                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mb-3">
                                        <div className="md:col-span-2">
                                          <select
                                            className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                            defaultValue=""
                                            onChange={(e) => {
                                              const v = e.target.value
                                              setNewFolderJobId(v)
                                              const job = (govUnlinkedJobs || []).find((j) => j.id === v)
                                              if (job) {
                                                setNewFolderName(job.name)
                                              }
                                            }}
                                          >
                                            <option value="">Select a monitoring job to create a monitored folder…</option>
                                            {(govUnlinkedJobs || []).map((j) => (
                                              <option key={j.id} value={j.id}>
                                                {j.name}
                                              </option>
                                            ))}
                                          </select>
                                        </div>
                                        <div>
                                          <input
                                            value={newFolderRetentionDays}
                                            onChange={(e) => setNewFolderRetentionDays(e.target.value)}
                                            className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                            placeholder="Retention days (blank inherit)"
                                          />
                                        </div>
                                        <div>
                                          <input
                                            value={newFolderTechLabel}
                                            onChange={(e) => setNewFolderTechLabel(e.target.value)}
                                            className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                            placeholder="Folder label"
                                          />
                                        </div>
                                        <div className="md:col-span-2">
                                          <input
                                            value={newFolderName}
                                            onChange={(e) => setNewFolderName(e.target.value)}
                                            className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                                            placeholder="Folder name (defaults to job name)"
                                          />
                                        </div>
                                        <div className="md:col-span-3">
                                          <button
                                            className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                                            onClick={async () => {
                                              try {
                                                const jobId = String(newFolderJobId || '').trim()
                                                if (!jobId) throw new Error('Please select a monitoring job from the dropdown')

                                                const selectedJobName = String(newFolderName || '').trim()
                                                if (!selectedJobName) throw new Error('Folder name is required')
                                                const label = String(newFolderTechLabel || '').trim()
                                                const rRaw = String(newFolderRetentionDays || '').trim()
                                                const retention = rRaw ? Number(rRaw) : null
                                                if (rRaw && !Number.isFinite(retention)) return

                                                const createdFolder = await createGovFolder({
                                                  organisation_id: org.id,
                                                  name: selectedJobName,
                                                  technology_label: label || null,
                                                  retention_days: retention,
                                                })

                                                await linkJobToFolder(createdFolder.id, jobId)

                                                setNewFolderName('')
                                                setNewFolderTechLabel('')
                                                setNewFolderRetentionDays('')
                                                setNewFolderJobId('')
                                                await reloadGovernance(site.id, org.id)
                                              } catch (e: any) {
                                                setGovError(e?.message || 'Failed to create monitored folder')
                                              }
                                            }}
                                          >
                                            Add Monitored Folder
                                          </button>
                                        </div>
                                      </div>

                                      {govFolders.length === 0 ? (
                                        <div className="text-sm text-slate-400">No monitored folders under this organisation.</div>
                                      ) : (
                                        <div className="space-y-2">
                                          {govFolders.map((f) => {
                                            const effRetention = f.retention_days ?? org.retention_days ?? site.retention_days
                                            return (
                                              <div key={f.id} className="p-3 rounded-md border border-slate-800 bg-slate-950/30">
                                                <div className="flex items-start justify-between gap-3">
                                                  <div>
                                                    <div className="text-sm font-medium text-slate-100">{f.name}</div>
                                                    <div className="text-xs text-slate-400 mt-1">Label: {f.technology_label || ''}</div>
                                                    <div className="text-xs text-slate-400 mt-1">
                                                      Retention days: {String(f.retention_days ?? '(inherit)')} • Effective: {String(effRetention ?? '')}
                                                    </div>
                                                    <div className="text-xs text-slate-400 mt-1">
                                                      Monitoring: {f.monitoring_active}/{f.monitoring_total} active
                                                    </div>
                                                  </div>
                                                  <div className="flex items-center gap-2">
                                                    <button
                                                      className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                                                      onClick={() => openEditFolderModal(f)}
                                                    >
                                                      Edit
                                                    </button>
                                                    <button
                                                      className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                                                      onClick={() =>
                                                        openConfirm('Delete folder', `Delete folder "${f.name}"?`, async () => {
                                                          await deleteGovFolder(f.id)
                                                          await reloadGovernance(site.id, org.id)
                                                        })
                                                      }
                                                    >
                                                      Delete
                                                    </button>
                                                  </div>
                                                </div>
                                              </div>
                                            )
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      ) : tab === 'llm' ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="mb-6">
            <h2 className="text-lg font-semibold text-slate-100">LLM Provider</h2>
            <p className="text-sm text-slate-400">Configure which LLM is used for review contexts.</p>
          </div>

          {(llmProvider === 'openai' || llmProvider === 'gemini' || llmProvider === 'mistral') && (
            <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/30 p-4">
              <div className="text-sm text-slate-200 font-medium">Cloud credential status</div>
              <div className="text-xs text-slate-400 mt-1">
                OpenAI key: {llmCreds ? String(llmCreds.openai) : 'unknown'} • Gemini key: {llmCreds ? String(llmCreds.gemini) : 'unknown'} • Mistral key: {llmCreds ? String(llmCreds.mistral) : 'unknown'}
              </div>
              <div className="text-xs text-slate-400 mt-1">Keys are read from environment variables (not stored in the app database).</div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Provider</label>
              <select
                value={llmProvider}
                onChange={(e) => setSettings((s) => ({ ...s, 'llm.provider': e.target.value }))}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={loadingSettings || settingsSaving}
              >
                <option value="ollama">ollama (local)</option>
                <option value="openai">openai (cloud)</option>
                <option value="gemini">gemini (cloud)</option>
                <option value="mistral">mistral (cloud)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Model</label>
              <input
                value={llmModel}
                onChange={(e) => setSettings((s) => ({ ...s, 'llm.model': e.target.value }))}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={loadingSettings || settingsSaving}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Ollama Base URL</label>
              <input
                value={ollamaBaseUrl}
                onChange={(e) => setSettings((s) => ({ ...s, 'llm.ollama.base_url': e.target.value }))}
                className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                disabled={loadingSettings || settingsSaving}
              />
            </div>
          </div>

          <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/30 p-4">
            <div className="text-sm text-slate-200 font-medium">Dashboard</div>
            <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Recent Calls Limit</label>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={Number.isFinite(dashboardCallsLimit) ? dashboardCallsLimit : 50}
                  onChange={(e) => setSettings((s) => ({ ...s, 'dashboard.calls_limit': Number(e.target.value) }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={loadingSettings || settingsSaving}
                />
              </div>
              <div className="text-xs text-slate-400">Used by the Home dashboard when loading recent calls.</div>
            </div>
          </div>

          <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/30 p-4">
            <div className="text-sm text-slate-200 font-medium">Transcription</div>

            <div className="mt-4 pt-4 border-t border-slate-700 text-xs text-slate-400">
              Transcription models (local and cloud) are set on the{' '}
              <button className="text-blue-300 underline" onClick={() => setTab('transcription')}>Transcription</button> tab.
            </div>

            {/* Low Confidence Threshold */}
            <div className="mt-4 pt-4 border-t border-slate-700">
              <label className="block text-xs font-medium text-slate-300 mb-2">
                Low Confidence Threshold
              </label>
              <p className="text-xs text-slate-400 mb-2">
                Words with confidence below this value will be flagged in red. Range: 0.0 - 1.0
              </p>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={lowConfidenceThreshold}
                onChange={(e) => setLowConfidenceThreshold(parseFloat(e.target.value))}
                className="w-full h-2 bg-slate-800 rounded-lg appearance-none cursor-pointer"
              />
              <div className="mt-2 text-sm text-slate-400">
                Current threshold: <span className="text-blue-300 font-medium">{(lowConfidenceThreshold * 100).toFixed(0)}%</span>
              </div>
            </div>

            {/* Force English */}
            <div className="mt-4 pt-4 border-t border-slate-700">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={forceEnglishTranscription}
                  onChange={(e) => setSettings((s) => ({ ...s, 'transcription.force_english': e.target.checked }))}
                  className="h-4 w-4"
                  disabled={loadingSettings || settingsSaving}
                />
                <span className="text-sm text-slate-300">Force English (en) when language is not specified</span>
              </div>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
              onClick={() => reloadAll()}
              disabled={loadingSettings || settingsSaving}
            >
              Reload
            </button>
            <button
              className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
              onClick={() => saveLLMSettings()}
              disabled={loadingSettings || settingsSaving}
            >
              {settingsSaving ? 'Saving…' : 'Save'}
            </button>
          </div>

          <div className="mt-10 mb-4 flex items-center justify-between">
            <div>
              <h3 className="text-lg font-semibold text-slate-100">Review Contexts</h3>
              <p className="text-sm text-slate-400">Prompt templates used to review transcripts.</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => reloadContexts()}
                disabled={loadingContexts}
              >
                Refresh
              </button>
              <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm" onClick={() => openCreateContext()}>
                Add
              </button>
            </div>
          </div>

          {loadingContexts ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : contexts.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No contexts configured.</div>
          ) : (
            <div className="space-y-2">
              {contexts.map((c) => (
                <div key={c.id} className="p-4 border border-slate-800 rounded-lg bg-slate-950/30">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-100">{c.name}</div>
                      <div className="text-xs text-slate-400 mt-1">Active: {String(c.active)}</div>
                      {c.description && <div className="text-xs text-slate-400 mt-1">{c.description}</div>}
                      <div className="text-xs text-slate-300 mt-2 whitespace-pre-wrap">{c.prompt_template}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                        onClick={() => openEditContext(c)}
                      >
                        Edit
                      </button>
                      <button
                        className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() => handleDeleteContext(c)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {contextDialogOpen && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
              <div className="w-full max-w-2xl rounded-lg border border-slate-800 bg-slate-950 p-5">
                <div className="flex items-start justify-between gap-4 mb-4">
                  <div>
                    <div className="text-lg font-semibold text-slate-100">
                      {editingContext ? 'Edit Review Context' : 'Add Review Context'}
                    </div>
                    <div className="text-sm text-slate-400">This is the prompt template used when reviewing transcripts.</div>
                  </div>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setContextDialogOpen(false)}
                    disabled={contextSaving}
                  >
                    Close
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                    <input
                      value={contextForm.name}
                      onChange={(e) => setContextForm((v) => ({ ...v, name: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div className="flex items-center gap-2 mt-6">
                    <input
                      type="checkbox"
                      checked={contextForm.active}
                      onChange={(e) => setContextForm((v) => ({ ...v, active: e.target.checked }))}
                      className="h-4 w-4"
                    />
                    <span className="text-sm text-slate-300">Active</span>
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Description</label>
                    <input
                      value={contextForm.description}
                      onChange={(e) => setContextForm((v) => ({ ...v, description: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Prompt template</label>
                    <textarea
                      value={contextForm.prompt_template}
                      onChange={(e) => setContextForm((v) => ({ ...v, prompt_template: e.target.value }))}
                      rows={10}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setContextDialogOpen(false)}
                    disabled={contextSaving}
                  >
                    Cancel
                  </button>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                    onClick={() => submitContext()}
                    disabled={contextSaving}
                  >
                    {contextSaving ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : tab === 'transcription' ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="mb-6">
            <h2 className="text-lg font-semibold text-slate-100">Transcription Settings</h2>
            <p className="text-sm text-slate-400">Configure audio transcription provider and quality settings.</p>
          </div>

          {/* Models (local and cloud), default and fallbacks */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/30 p-4 mb-4">
            <div className="text-sm text-slate-200 font-medium mb-1">Models</div>
            <p className="text-xs text-slate-400 mb-3">Local and cloud speech-to-text models for Auden Capture&apos;s calls: a default, and fallbacks tried in order.</p>
            <TranscriptionModels />
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950/30 p-4">
            <div className="text-sm text-slate-200 font-medium mb-3">Quality Settings</div>
            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium text-slate-300">Low Confidence Threshold: {lowConfidenceThreshold}%</label>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={lowConfidenceThreshold}
                  onChange={(e) => setLowConfidenceThreshold(Number(e.target.value))}
                  className="w-full mt-2"
                />
                <p className="text-xs text-slate-400 mt-1">
                  Words below this confidence will be highlighted for review. Lower = stricter quality control.
                </p>
              </div>
            </div>
          </div>

          {/* Usage Information (folder monitoring: not used when linked to Auden Capture) */}
          {!captureConnected && <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/30 p-4">
            <div className="text-sm text-slate-200 font-medium mb-2">💡 Usage Tips</div>
            <ul className="text-xs text-slate-400 space-y-1">
              <li>• Transcription runs on monitored folders with <strong>"Transcription" job type</strong></li>
              <li>• Enable the transcription checkbox in Folder Monitoring settings for each job</li>
              <li>• Results appear in the QA Dashboard with word-level confidence highlighting</li>
              <li>• Low confidence words shown in yellow/red for manual verification</li>
              <li>• Check Live Logs to monitor transcription progress in real-time</li>
            </ul>
          </div>}
        </div>
      ) : tab === 'technologies' ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="mb-6 flex items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">Technologies & Mappings</h2>
              <p className="text-sm text-slate-400">
                Manage technology/system types and the mapping criteria used to interpret sidecar metadata.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => reloadTechnologies()}
                disabled={technologiesLoading}
              >
                Refresh
              </button>
              <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm" onClick={() => openCreateTech()}>
                Add
              </button>
            </div>
          </div>

          {technologiesLoading ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : technologies.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No technologies configured.</div>
          ) : (
            <div className="space-y-2">
              {technologies.map((t) => (
                <div key={t.id} className="p-4 border border-slate-800 rounded-lg bg-slate-950/30">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-100">{t.name}</div>
                      <div className="text-xs text-slate-400 mt-1">Active: {String(Boolean(t.active))}</div>
                      {t.description && <div className="text-xs text-slate-400 mt-1">{t.description}</div>}
                      <div className="text-xs text-slate-300 mt-2 whitespace-pre-wrap">
                        {(() => {
                          try {
                            return JSON.stringify(t.criteria ?? {}, null, 2)
                          } catch {
                            return ''
                          }
                        })()}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                        onClick={() => openEditTech(t)}
                      >
                        Edit
                      </button>
                      <button
                        className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() => handleDeleteTech(t)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {techDialogOpen && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
              <div className="w-full max-w-2xl rounded-lg border border-slate-800 bg-slate-950 p-5">
                <div className="flex items-start justify-between gap-4 mb-4">
                  <div>
                    <div className="text-lg font-semibold text-slate-100">{editingTech ? 'Edit Technology' : 'Add Technology'}</div>
                    <div className="text-sm text-slate-400">Configure mapping criteria used for sidecar attribution.</div>
                  </div>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setTechDialogOpen(false)}
                    disabled={techSaving}
                  >
                    Close
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                    <input
                      value={techForm.name}
                      onChange={(e) => setTechForm((s) => ({ ...s, name: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      disabled={techSaving}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Active</label>
                    <div className="flex items-center gap-2 h-[42px]">
                      <input
                        type="checkbox"
                        checked={Boolean(techForm.active)}
                        onChange={(e) => setTechForm((s) => ({ ...s, active: e.target.checked }))}
                        className="h-4 w-4"
                        disabled={techSaving}
                      />
                      <span className="text-sm text-slate-300">Enabled for matching</span>
                    </div>
                  </div>
                </div>

                <div className="mt-3">
                  <label className="block text-xs font-medium text-slate-300 mb-1">Description</label>
                  <input
                    value={techForm.description}
                    onChange={(e) => setTechForm((s) => ({ ...s, description: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    disabled={techSaving}
                  />
                </div>

                <div className="mt-4">
                  <div className="text-sm font-medium text-slate-200">Metadata mapping</div>
                  <div className="text-xs text-slate-400 mt-1">Configure how sidecar metadata is interpreted for this technology.</div>

                  <div className="mt-3">
                    <label className="block text-xs font-medium text-slate-300 mb-1">User ID field</label>
                    <input
                      value={techForm.userIdFieldsText}
                      onChange={(e) => setTechForm((s) => ({ ...s, userIdFieldsText: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      disabled={techSaving}
                      placeholder="agent_id"
                    />
                    <div className="text-xs text-slate-400 mt-1">Field from sidecar metadata used to match a monitored user.</div>
                  </div>

                  <div className="mt-3">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-medium text-slate-300">Field aliases</label>
                      <button
                        className="px-2 py-1 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() =>
                          setTechForm((s) => ({ ...s, fieldAliases: [...(s.fieldAliases || []), { key: '', value: '' }] }))
                        }
                        disabled={techSaving}
                        type="button"
                      >
                        Add
                      </button>
                    </div>
                    <div className="mt-2 space-y-2">
                      {(techForm.fieldAliases || []).length === 0 ? (
                        <div className="text-xs text-slate-500">No aliases.</div>
                      ) : (
                        (techForm.fieldAliases || []).map((row, idx) => (
                          <div key={idx} className="grid grid-cols-1 md:grid-cols-5 gap-2 items-center">
                            <input
                              value={row.key}
                              onChange={(e) =>
                                setTechForm((s) => ({
                                  ...s,
                                  fieldAliases: (s.fieldAliases || []).map((it, i) => (i === idx ? { ...it, key: e.target.value } : it)),
                                }))
                              }
                              className="md:col-span-2 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 text-sm"
                              placeholder="VendorFieldName"
                              disabled={techSaving}
                            />
                            <input
                              value={row.value}
                              onChange={(e) =>
                                setTechForm((s) => ({
                                  ...s,
                                  fieldAliases: (s.fieldAliases || []).map((it, i) => (i === idx ? { ...it, value: e.target.value } : it)),
                                }))
                              }
                              className="md:col-span-2 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 text-sm"
                              placeholder="CanonicalFieldName"
                              disabled={techSaving}
                            />
                            <button
                              className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                              onClick={() =>
                                setTechForm((s) => ({
                                  ...s,
                                  fieldAliases: (s.fieldAliases || []).filter((_, i) => i !== idx),
                                }))
                              }
                              disabled={techSaving}
                              type="button"
                            >
                              Remove
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  <div className="mt-4">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-medium text-slate-300">Display fields</label>
                      <button
                        className="px-2 py-1 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() =>
                          setTechForm((s) => ({ ...s, displayFields: [...(s.displayFields || []), { key: '', source: '' }] }))
                        }
                        disabled={techSaving}
                        type="button"
                      >
                        Add
                      </button>
                    </div>
                    <div className="text-xs text-slate-400 mt-1">These are persisted as <span className="font-mono">mapped_metadata</span> for UI display.</div>
                    <div className="mt-2 space-y-2">
                      {(techForm.displayFields || []).length === 0 ? (
                        <div className="text-xs text-slate-500">No display fields configured.</div>
                      ) : (
                        (techForm.displayFields || []).map((row, idx) => (
                          <div key={idx} className="grid grid-cols-1 md:grid-cols-5 gap-2 items-center">
                            <input
                              value={row.key}
                              onChange={(e) =>
                                setTechForm((s) => ({
                                  ...s,
                                  displayFields: (s.displayFields || []).map((it, i) => (i === idx ? { ...it, key: e.target.value } : it)),
                                }))
                              }
                              className="md:col-span-2 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 text-sm"
                              placeholder="Display key (e.g. dialed_number)"
                              disabled={techSaving}
                            />
                            <input
                              value={row.source}
                              onChange={(e) =>
                                setTechForm((s) => ({
                                  ...s,
                                  displayFields: (s.displayFields || []).map((it, i) => (i === idx ? { ...it, source: e.target.value } : it)),
                                }))
                              }
                              className="md:col-span-2 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 text-sm"
                              placeholder="Metadata source field (e.g. destination_caller_id)"
                              disabled={techSaving}
                            />
                            <button
                              className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                              onClick={() =>
                                setTechForm((s) => ({
                                  ...s,
                                  displayFields: (s.displayFields || []).filter((_, i) => i !== idx),
                                }))
                              }
                              disabled={techSaving}
                              type="button"
                            >
                              Remove
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  <div className="mt-4 flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={Boolean(techForm.showAdvanced)}
                      onChange={(e) => setTechForm((s) => ({ ...s, showAdvanced: e.target.checked }))}
                      className="h-4 w-4"
                      disabled={techSaving}
                    />
                    <span className="text-sm text-slate-300">Advanced JSON</span>
                  </div>

                  {techForm.showAdvanced && (
                    <div className="mt-2">
                      <label className="block text-xs font-medium text-slate-300 mb-1">Criteria (JSON)</label>
                      <textarea
                        value={techForm.criteriaText}
                        onChange={(e) => setTechForm((s) => ({ ...s, criteriaText: e.target.value }))}
                        className="w-full h-48 px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100 font-mono text-xs"
                        disabled={techSaving}
                      />
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setTechDialogOpen(false)}
                    disabled={techSaving}
                  >
                    Cancel
                  </button>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                    onClick={() => handleSaveTech()}
                    disabled={techSaving}
                  >
                    {techSaving ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-slate-800 bg-slate-900/40 p-6">
          <div className="mb-6 rounded-lg border border-slate-800 bg-slate-950/30 p-4">
            <div className="text-sm text-slate-200 font-medium">Monitoring Defaults</div>
            <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-300 mb-1">Global Copy Destination</label>
                <input
                  value={monitoringCopyRoot}
                  onChange={(e) => setSettings((s) => ({ ...s, 'monitoring.copy_root': e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  placeholder="D:\\MonitoredCopies"
                  disabled={loadingSettings || settingsSaving}
                />
                <div className="text-xs text-slate-400 mt-1">When set, each monitored folder will also copy calls into this folder (per job subfolder).</div>
              </div>
              <div className="flex gap-2">
                <button
                  className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                  onClick={() => reloadAll()}
                  disabled={loadingSettings || settingsSaving}
                >
                  Reload
                </button>
                <button
                  className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                  onClick={() => saveMonitoringSettings()}
                  disabled={loadingSettings || settingsSaving}
                >
                  {settingsSaving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">Folder Monitoring Jobs</h2>
              <p className="text-sm text-slate-400">Configure monitored folders and retention per folder.</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => reloadJobs()}
                disabled={jobsLoading}
              >
                Refresh
              </button>
              <button className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm" onClick={() => openCreateJob()}>
                Add
              </button>
            </div>
          </div>

          {jobsLoading ? (
            <div className="text-center py-8 text-slate-400">Loading…</div>
          ) : jobs.length === 0 ? (
            <div className="text-center py-8 text-slate-400">No monitoring jobs configured.</div>
          ) : (
            <div className="space-y-2">
              {jobs.map((j) => (
                <div key={j.id} className="p-4 border border-slate-800 rounded-lg bg-slate-950/30">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-100">{j.name}</div>
                      <div className="text-xs text-slate-400 mt-1">Type: {j.job_type || 'QA'} • Active: {String(j.active)} • Retention: {j.retention_days} day(s)</div>
                      <div className="text-xs text-slate-400 mt-1">
                        Technology:{' '}
                        {(() => {
                          const cfg = (j.config || {}) as any;
                          const tid = String(cfg.technology_id || '').trim();
                          if (!tid) return 'None';
                          return (technologies || []).find((t) => t.id === tid)?.name || tid;
                        })()}
                      </div>
                      <div className="text-xs text-slate-400 mt-1">Monitor: {j.monitor_path}</div>
                      <div className="text-xs text-slate-400 mt-1">QA: {j.red_folder} | {j.amber_folder} | {j.green_folder}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                        onClick={() => openEditJob(j)}
                      >
                        Edit
                      </button>
                      {j.active ? (
                        <button
                          className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                          onClick={() => handleStop(j.id)}
                        >
                          Stop
                        </button>
                      ) : (
                        <button
                          className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-xs"
                          onClick={() => handleStart(j.id)}
                        >
                          Start
                        </button>
                      )}
                      <button
                        className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-xs"
                        onClick={() => handleDeleteJob(j)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {jobDialogOpen && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
              <div className="w-full max-w-2xl rounded-lg border border-slate-800 bg-slate-950 p-5">
                <div className="flex items-start justify-between gap-4 mb-4">
                  <div>
                    <div className="text-lg font-semibold text-slate-100">{editingJob ? 'Edit Monitoring Job' : 'Add Monitoring Job'}</div>
                    <div className="text-sm text-slate-400">
                      This creates QA folders under <span className="font-mono">processed\\qa</span> and uses <span className="font-mono">processed\\pass|fail</span> automatically.
                    </div>
                  </div>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setJobDialogOpen(false)}
                    disabled={jobSaving}
                  >
                    Close
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                    <input
                      value={jobForm.name}
                      onChange={(e) => setJobForm((v) => ({ ...v, name: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Type</label>
                    <select
                      value={jobForm.job_type}
                      onChange={(e) => setJobForm((v) => ({ ...v, job_type: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    >
                      <option value="Transcription">Transcription (Audio to Text)</option>
                      <option value="QA">QA (Quality Assurance)</option>
                      <option value="Surveillance">Surveillance (Monitoring)</option>
                      <option value="Risk">Risk (Compliance Analysis)</option>
                    </select>
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Technology</label>
                    <select
                      value={jobForm.technology_id}
                      onChange={(e) => setJobForm((v) => ({ ...v, technology_id: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    >
                      <option value="">None</option>
                      {(technologies || [])
                        .filter((t) => Boolean(t.active))
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                    </select>
                    <div className="text-xs text-slate-400 mt-1">Used for sidecar user ID mapping during ingestion.</div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Retention (days)</label>
                    <input
                      type="number"
                      value={jobForm.retention_days}
                      onChange={(e) => setJobForm((v) => ({ ...v, retention_days: Number(e.target.value) }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Monitor path</label>
                    <input
                      value={jobForm.monitor_path}
                      onChange={(e) => setJobForm((v) => ({ ...v, monitor_path: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      placeholder="C:\\path\\to\\watch"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Description</label>
                    <input
                      value={jobForm.description}
                      onChange={(e) => setJobForm((v) => ({ ...v, description: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                    />
                  </div>
                  <div className="md:col-span-2 flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={jobForm.active}
                      onChange={(e) => setJobForm((v) => ({ ...v, active: e.target.checked }))}
                      className="h-4 w-4"
                    />
                    <span className="text-sm text-slate-300">Start immediately</span>
                  </div>

                  <div className="md:col-span-2 mt-2">
                    <div className="text-sm font-medium text-slate-200">Apply to this folder</div>
                    <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-2">
                      <label className="flex items-center gap-2 text-sm text-slate-300">
                        <input
                          type="checkbox"
                          checked={jobForm.apply_transcription}
                          onChange={(e) => setJobForm((v) => ({ ...v, apply_transcription: e.target.checked }))}
                        />
                        Transcription
                      </label>
                      <label className="flex items-center gap-2 text-sm text-slate-300">
                        <input
                          type="checkbox"
                          checked={jobForm.apply_qa}
                          onChange={(e) => setJobForm((v) => ({ ...v, apply_qa: e.target.checked }))}
                        />
                        QA metrics
                      </label>
                      <label className="flex items-center gap-2 text-sm text-slate-300">
                        <input
                          type="checkbox"
                          checked={jobForm.apply_lexicon}
                          onChange={(e) => setJobForm((v) => ({ ...v, apply_lexicon: e.target.checked }))}
                        />
                        Lexicon search
                      </label>
                      <label className="flex items-center gap-2 text-sm text-slate-300">
                        <input
                          type="checkbox"
                          checked={jobForm.apply_llm}
                          onChange={(e) => setJobForm((v) => ({ ...v, apply_llm: e.target.checked }))}
                        />
                        LLM review
                      </label>
                    </div>
                  </div>

                  {jobForm.apply_lexicon && (
                    <div className="md:col-span-2">
                      <label className="block text-xs font-medium text-slate-300 mb-1">Lexicons</label>
                      <select
                        multiple
                        value={jobForm.selected_lexicon_ids}
                        onChange={(e) => {
                          const selected = Array.from(e.target.selectedOptions).map((o) => o.value)
                          setJobForm((v) => ({ ...v, selected_lexicon_ids: selected }))
                        }}
                        className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      >
                        {loadingLexicons ? (
                          <option value="">Loading…</option>
                        ) : (
                          lexicons.map((l) => (
                            <option key={l.id} value={l.id}>
                              {l.name}
                            </option>
                          ))
                        )}
                      </select>
                      <div className="text-xs text-slate-400 mt-1">Hold Ctrl to select multiple.</div>
                    </div>
                  )}

                  {jobForm.apply_llm && (
                    <div className="md:col-span-2">
                      <label className="block text-xs font-medium text-slate-300 mb-1">LLM Review Contexts</label>
                      <select
                        multiple
                        value={jobForm.selected_review_context_ids}
                        onChange={(e) => {
                          const selected = Array.from(e.target.selectedOptions).map((o) => o.value)
                          setJobForm((v) => ({ ...v, selected_review_context_ids: selected }))
                        }}
                        className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                      >
                        {contexts.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <div className="text-xs text-slate-400 mt-1">Hold Ctrl to select multiple.</div>
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                    onClick={() => setJobDialogOpen(false)}
                    disabled={jobSaving}
                  >
                    Cancel
                  </button>
                  <button
                    className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                    onClick={() => submitJob()}
                    disabled={jobSaving}
                  >
                    {jobSaving ? 'Saving…' : (editingJob ? 'Save' : 'Create')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {siteDialogOpen && editingSite && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-lg rounded-lg border border-slate-800 bg-slate-950 p-5">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <div className="text-lg font-semibold text-slate-100">Edit Site</div>
                <div className="text-sm text-slate-400">Update site name and retention period.</div>
              </div>
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setSiteDialogOpen(false)}
                disabled={siteSaving}
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                <input
                  value={siteForm.name}
                  onChange={(e) => setSiteForm((s) => ({ ...s, name: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={siteSaving}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Retention days</label>
                <input
                  value={siteForm.retention_days}
                  onChange={(e) => setSiteForm((s) => ({ ...s, retention_days: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={siteSaving}
                  placeholder="Leave blank for none"
                />
              </div>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setSiteDialogOpen(false)}
                disabled={siteSaving}
              >
                Cancel
              </button>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => saveSiteModal()}
                disabled={siteSaving}
              >
                {siteSaving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {folderDialogOpen && editingFolder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-lg rounded-lg border border-slate-800 bg-slate-950 p-5">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <div className="text-lg font-semibold text-slate-100">Edit Folder</div>
                <div className="text-sm text-slate-400">Update folder name and technology label.</div>
              </div>
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setFolderDialogOpen(false)}
                disabled={folderSaving}
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Name</label>
                <input
                  value={folderForm.name}
                  onChange={(e) => setFolderForm((s) => ({ ...s, name: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={folderSaving}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Technology label</label>
                <input
                  value={folderForm.technology_label}
                  onChange={(e) => setFolderForm((s) => ({ ...s, technology_label: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={folderSaving}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Retention days</label>
                <input
                  value={folderForm.retention_days}
                  onChange={(e) => setFolderForm((s) => ({ ...s, retention_days: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-700 rounded-md bg-slate-950 text-slate-100"
                  disabled={folderSaving}
                  placeholder="Leave blank to inherit"
                />
              </div>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setFolderDialogOpen(false)}
                disabled={folderSaving}
              >
                Cancel
              </button>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => saveFolderModal()}
                disabled={folderSaving}
              >
                {folderSaving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-lg rounded-lg border border-slate-800 bg-slate-950 p-5">
            <div className="mb-2 text-lg font-semibold text-slate-100">{confirmTitle}</div>
            <div className="text-sm text-slate-300">{confirmMessage}</div>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                className="px-3 py-2 rounded-md bg-slate-900/40 border border-slate-800 text-slate-300 text-sm"
                onClick={() => setConfirmDialogOpen(false)}
                disabled={confirmBusy}
              >
                Cancel
              </button>
              <button
                className="px-3 py-2 rounded-md bg-slate-800 text-slate-100 text-sm"
                onClick={() => runConfirm()}
                disabled={confirmBusy}
              >
                {confirmBusy ? 'Working…' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  )
}
