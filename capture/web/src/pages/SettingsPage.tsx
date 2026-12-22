import { Alert, Button, Card, Group, NumberInput, Select, Stack, Switch, Tabs, TagsInput, Text, TextInput } from '@mantine/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { ErrorAlert, Loading, PageHeader, notifyOk } from '../components/common';

type FieldDef = { key: string; label: string; type: 'text' | 'number' | 'bool' | 'tags' | 'select'; description?: string; min?: number; max?: number; options?: { value: string; label: string }[] };

const SECTIONS: { key: string; label: string; note?: string; fields: FieldDef[] }[] = [
  {
    key: 'general', label: 'General', fields: [
      { key: 'siteName', label: 'Site name', type: 'text', description: 'Shown next to Auden Capture in the header. Use the firm or site name.' },
      { key: 'timezone', label: 'Time zone', type: 'text', description: 'IANA name, e.g. Europe/London' },
      { key: 'sessionHours', label: 'Session length (hours)', type: 'number', min: 1, max: 24 },
      { key: 'oversightUrl', label: 'Auden Oversight address', type: 'text', description: 'Web address of Auden Oversight, e.g. https://oversight.example.com. Adds an Oversight link to the header that opens it in the same light or dark theme. Leave blank to hide the link.' },
    ],
  },
  {
    key: 'retention', label: 'Retention', note: 'Retention is fixed for each recording when it is archived; changes apply to new recordings only. The default is a calendar-year policy, with day-based overrides raised to the effective floor. Confirm the selected period against your applicable rules and legal advice.', fields: [
      { key: 'defaultYears', label: 'Default retention (calendar years)', type: 'number', min: 5, max: 100, description: 'At least 5 calendar years on a live system. For example, set 6 for a six-calendar-year policy.' },
      { key: 'defaultDays', label: 'Legacy default retention (days)', type: 'number', min: 1825, description: 'Backward-compatible day-based period. The effective default is the longer of this value and the calendar-year policy.' },
      { key: 'minimumDays', label: 'Minimum retention (days)', type: 'number', min: 1825, description: 'No org unit, line, or person override can go below this or the calendar-year floor' },
      { key: 'autoPurge', label: 'Purge expired recordings automatically', type: 'bool', description: 'When off, expired recordings are only purged by an administrator from Archive & retention' },
    ],
  },
  {
    key: 'export', label: 'Exports', fields: [
      { key: 'requirePassword', label: 'Require an encryption password', type: 'bool' },
      { key: 'requireApproval', label: 'Require a second person to approve exports (four-eyes)', type: 'bool', description: 'The export is built at once but cannot be downloaded until someone else with “Approve exports” for those recordings approves it' },
      { key: 'minPasswordLength', label: 'Minimum export password length', type: 'number', min: 8, max: 128 },
      { key: 'expiryDays', label: 'Delete export files after (days)', type: 'number', min: 1, max: 90 },
      { key: 'maxRecordings', label: 'Maximum recordings per export', type: 'number', min: 1, max: 10000 },
    ],
  },
  {
    key: 'archive', label: 'Archive', note: 'Changing the archive folder does not move existing recordings.', fields: [
      { key: 'root', label: 'Archive folder', type: 'text', description: 'Absolute path, or relative to the install folder' },
      { key: 'verifyOnReplay', label: 'Verify file hashes before every replay', type: 'bool' },
    ],
  },
  {
    key: 'recorder', label: 'Recorder', note: 'Read by the loggers at start-up. The recording length for long calls applies within seconds, without a restart.', fields: [
      { key: 'sipPort', label: 'SIP port', type: 'number', min: 1, max: 65535 },
      { key: 'tcp', label: 'Accept SIPREC over TCP', type: 'bool' },
      { key: 'udp', label: 'Accept SIPREC over UDP', type: 'bool' },
      { key: 'rtpPortMin', label: 'Audio port range start', type: 'number', min: 1024, max: 65534 },
      { key: 'rtpPortMax', label: 'Audio port range end', type: 'number', min: 1025, max: 65535 },
      { key: 'allowedSbcAddresses', label: 'Allowed SBC addresses', type: 'tags', description: 'IPv4 addresses or CIDR ranges; press Enter after each' },
      { key: 'rtpTimeoutSec', label: 'End a call after this many seconds without audio', type: 'number', min: 0, max: 3600, description: 'Closes recordings whose BYE never arrived. Calls on hold are not affected. 0 turns it off.' },
      { key: 'maxCallSec', label: 'Maximum call length (seconds)', type: 'number', min: 0, max: 172800, description: 'A backstop for calls that never end. 0 turns it off.' },
      { key: 'splitMinutes', label: 'Length of each recording for long calls (minutes)', type: 'number', min: 0, max: 1440,
        description: 'Open speaker lines left up all day are cut into recordings of this length (e.g. 60). The line is not interrupted: the next recording starts at the same moment, and each one links to the one before and after. 5–1440, or 0 for one recording per call.' },
      { key: 'splitScope', label: 'Cut', type: 'select', options: [
        { value: 'speaker', label: 'Speaker calls only (BT turret loudspeaker)' },
        { value: 'all', label: 'Every call longer than the length (any source)' },
      ], description: 'Speaker calls: BT IPTrade calls on loudspeaker 1 or 2. Cisco Built-in-Bridge calls are never cut.' },
      { key: 'splitAlign', label: 'Cut on the clock', type: 'bool',
        description: 'On: cuts fall on the clock (60 minutes = on the hour, the logger’s local time), so a line opened at 07:40 is recorded 07:40–08:00, 08:00–09:00 … The first part may be shorter. Off: every part is the full length from when the call began.' },
    ],
  },
  {
    key: 'wba', label: 'Call metadata', note: 'WBA servers, tokens and identity mappings are configured per integration under Integrations.', fields: [
      { key: 'missedAfterMinutes', label: 'Report a call as possibly missed after (minutes)', type: 'number', min: 1, max: 1440, description: 'How long after a call ends to wait for its recording before it appears on the Completeness page' },
    ],
  },
  {
    key: 'processing', label: 'Archiving & speech', note: 'Each call from a logger is speech-checked and archived so it can be searched. When Auden Oversight is selected, it adds the lines afterwards. Changes apply to calls archived from now on.', fields: [
      { key: 'archiveFormat', label: 'Archive each call as', type: 'select', options: [
        { value: 'separate', label: 'One WAV per side (TX and RX separately)' },
        { value: 'stereo', label: 'One stereo WAV: TX on the left, RX on the right' },
        { value: 'mono', label: 'One mono WAV: both sides mixed (sides cannot be separated later)' },
      ], description: 'The streams the logger delivered are recorded in each recording\'s manifest with their hashes' },
      { key: 'archiveEncoding', label: 'Archive audio quality', type: 'select', options: [
        { value: 'pcm16', label: 'WAV 16-bit PCM: lossless, as recorded (about 58 MB per side per hour)' },
        { value: 'g711', label: 'WAV G.711: the call\'s own codec, identical to what crossed the network (about 29 MB)' },
        { value: 'flac', label: 'FLAC: lossless, compressed (typically 20–35 MB)' },
        { value: 'opus', label: 'Opus: compressed, smallest; very good speech but not bit-exact (about 7 MB at 16 kbit/s)' },
      ], description: 'The speech check and transcription always use the full-quality audio before it is encoded. Replay works with every format.' },
      { key: 'opusKbps', label: 'Opus bit rate per side (kbit/s)', type: 'select', options: [12, 16, 24, 32, 48].map((v) => ({ value: String(v), label: `${v} kbit/s` })), description: 'Used only when the archive quality is Opus. 16 is very good for speech; 24 or more for music on hold or wideband sources' },
      { key: 'speechDetection', label: 'Check each side for speech', type: 'bool', description: 'Flags calls with no speech, or speech on one side only, and sides recorded too quietly or distorted' },
      { key: 'speechEngine', label: 'Speech detection engine', type: 'select', options: [
        { value: 'silero', label: 'Silero VAD: neural model, tells speech from noise, music and tones' },
        { value: 'energy', label: 'Energy: level-based, fastest, can mistake loud noise for speech' },
      ], description: 'If Silero cannot run, the energy method is used and the recording says so' },
      { key: 'speechMinSec', label: 'A side counts as silent with less speech than (seconds)', type: 'number', min: 1, max: 60 },
      { key: 'transcription', label: 'Transcription', type: 'select', options: [{ value: 'none', label: 'None' }, { value: 'server', label: 'Auden Oversight' }], description: 'The call is archived and can be searched straight away. Auden Oversight reads each side afterwards and adds the lines, keeping the speaker. Connect it under Integrations → Recorders. None leaves the call with no transcript.' },
      { key: 'transcriptionCloud', label: 'Allow cloud transcription models', type: 'bool', description: 'Off: Auden Oversight transcribes with its local models only, and call audio never leaves your network. On: it may also use the cloud models set up in Oversight (for example as a fallback), which sends call audio to that provider. Each recording shows which model transcribed it.' },
      { key: 'failAfterAttempts', label: 'Archive a call as received after this many failed processing attempts', type: 'number', min: 1, max: 50 },
    ],
  },
  {
    key: 'monitoring', label: 'Monitoring', note: 'Alert rules, call quality and node log capture for the whole estate. Alerts and their forwarding are on the Estate health page.', fields: [
      { key: 'captureLevel', label: 'Node logs sent to the console', type: 'select', options: [{ value: 'warn', label: 'Warnings and errors' }, { value: 'info', label: 'Everything (more storage)' }], description: 'Applies to every logger, router and import server within a few seconds' },
      { key: 'eventRetentionDays', label: 'Keep node logs for (days)', type: 'number', min: 1, max: 3650 },
      { key: 'offlineAfterSec', label: 'Alert when a node is silent for (seconds)', type: 'number', min: 10, max: 3600 },
      { key: 'capacityWarnPct', label: 'Recording group usage: warning at (%)', type: 'number', min: 1, max: 100 },
      { key: 'capacityCriticalPct', label: 'Recording group usage: critical at (%)', type: 'number', min: 1, max: 100 },
      { key: 'minCoveragePct', label: 'Flag a recording as incomplete below this much audio (%)', type: 'number', min: 1, max: 100, description: 'Compared with the length of the call. A quiet end counts as missing audio. Packets lost in the middle count too. Time on hold does not.' },
      { key: 'lateStartSec', label: 'Flag audio that starts later than (seconds)', type: 'number', min: 1, max: 300 },
      { key: 'qualityWarnPct', label: 'Logger quality: warning when this share of recent recordings is flagged (%)', type: 'number', min: 1, max: 100 },
      { key: 'qualityCriticalPct', label: 'Logger quality: critical at (%)', type: 'number', min: 1, max: 100 },
      { key: 'qualityMinCalls', label: 'Logger quality: only after this many recordings in 15 minutes', type: 'number', min: 1, max: 10000 },
      { key: 'lostByeWarn', label: 'Alert when one logger closes this many abandoned calls in 15 minutes', type: 'number', min: 1 },
      { key: 'uploadBacklogWarn', label: 'Alert when a node has this many recordings waiting to upload', type: 'number', min: 1 },
      { key: 'nodeErrorsWarn', label: 'Alert when a node logs this many errors in 5 minutes', type: 'number', min: 1 },
      { key: 'diskWarnPct', label: 'Archive disk: warning below this much free space (%)', type: 'number', min: 1, max: 99 },
      { key: 'diskCriticalPct', label: 'Archive disk: critical below (%)', type: 'number', min: 1, max: 99 },
      { key: 'renotifyMinutes', label: 'Repeat open critical alerts every (minutes)', type: 'number', min: 0, max: 10080, description: '0 sends them once only' },
    ],
  },
  {
    key: 'security', label: 'Security', fields: [
      { key: 'minPasswordLength', label: 'Minimum user password length', type: 'number', min: 8, max: 128 },
      { key: 'maxFailedLogins', label: 'Lock account after failed sign-ins', type: 'number', min: 1, max: 50 },
      { key: 'lockoutMinutes', label: 'Lockout duration (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'requireMfa', label: 'Require two-step sign-in for every user', type: 'bool', description: 'Users without it must set up an authenticator app at their next sign-in, before they can do anything else' },
    ],
  },
];

function SectionForm({ section, value, readOnly }: { section: (typeof SECTIONS)[number]; value: Record<string, any>; readOnly: boolean }) {
  const qc = useQueryClient();
  const [form, setForm] = useState(value);
  useEffect(() => setForm(value), [value]);
  const save = useMutation({
    mutationFn: () => api.put(`/api/settings/${section.key}`, form),
    onSuccess: () => { notifyOk(`${section.label} settings saved`); qc.invalidateQueries({ queryKey: ['settings'] }); },
  });
  const dirty = JSON.stringify(form) !== JSON.stringify(value);
  return (
    <Stack maw={560}>
      {section.note && <Alert color="blue" variant="light">{section.note}</Alert>}
      {section.fields.map((f) => {
        const common = { label: f.label, description: f.description, disabled: readOnly };
        if (f.type === 'bool') return <Switch key={f.key} {...common} checked={!!form[f.key]} onChange={(e) => setForm({ ...form, [f.key]: e.currentTarget.checked })} />;
        if (f.type === 'number') return <NumberInput key={f.key} {...common} min={f.min} max={f.max} allowDecimal={false} value={form[f.key]} onChange={(v) => setForm({ ...form, [f.key]: typeof v === 'number' ? v : Number(v) })} />;
        if (f.type === 'select') return <Select key={f.key} {...common} data={f.options || []} allowDeselect={false} value={form[f.key] == null ? null : String(form[f.key])}
          onChange={(v) => setForm({ ...form, [f.key]: typeof value[f.key] === 'number' ? Number(v) : v })} />;
        if (f.type === 'tags') return <TagsInput key={f.key} {...common} value={form[f.key] || []} onChange={(v) => setForm({ ...form, [f.key]: v })} />;
        return <TextInput key={f.key} {...common} value={form[f.key] ?? ''} onChange={(e) => setForm({ ...form, [f.key]: e.currentTarget.value })} />;
      })}
      {save.error && <Alert color="red">{(save.error as Error).message}</Alert>}
      {!readOnly && (
        <Group>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!dirty}>Save</Button>
          <Button variant="subtle" color="gray" onClick={() => setForm(value)} disabled={!dirty}>Discard changes</Button>
        </Group>
      )}
    </Stack>
  );
}

export function SettingsPage() {
  const { can } = useAuth();
  const { data, isLoading, error } = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Record<string, Record<string, any>>>('/api/settings') });
  if (isLoading) return <Loading />;
  if (error || !data) return <ErrorAlert error={error} />;
  const readOnly = !can('settings.manage');
  // a test system (set in the server's config file) may keep recordings for as little as a day
  const sys = (data as any).system || {};
  const sections = SECTIONS.map((s) => (s.key === 'retention' && sys.testSystem ? {
    ...s,
    note: `Test system (set in the server's config file): retention can be as short as ${sys.retentionFloorDays} day(s). Retention is fixed for each recording when it is archived; changes apply to new recordings only. A live system must use at least 5 calendar years.`,
    fields: s.fields.map((f) => (f.type === 'number' ? { ...f, min: sys.retentionFloorDays, description: f.key === 'minimumDays' ? 'No org unit or line override can go below this' : f.description } : f)),
  } : s));
  return (
    <>
      <PageHeader title="Settings" description={readOnly ? 'Read-only — only administrators can change settings.' : 'Every change is recorded in the audit log with old and new values.'} />
      <Card withBorder>
        <Tabs defaultValue="general" orientation="vertical" variant="pills">
          <Tabs.List mr="lg">
            {sections.map((s) => <Tabs.Tab key={s.key} value={s.key}>{s.label}</Tabs.Tab>)}
          </Tabs.List>
          {sections.map((s) => (
            <Tabs.Panel key={s.key} value={s.key}>
              <Text fw={600} mb="sm">{s.label}</Text>
              <SectionForm section={s} value={data[s.key]} readOnly={readOnly} />
            </Tabs.Panel>
          ))}
        </Tabs>
      </Card>
    </>
  );
}
