import { ActionIcon, Alert, Button, Checkbox, CopyButton, Group, Modal, PasswordInput, SegmentedControl, Select, Stack, Text, TextInput, Textarea, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy, IconKey } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import type { Hold } from '../types';
import { notifyOk } from './common';

/** Creates an evidence export for the given recordings. */
export function ExportModal({ ids, opened, onClose }: { ids: number[]; opened: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['exports'], queryFn: () => api.get<{ settings: { requirePassword: boolean; minPasswordLength: number; maxRecordings: number } }>('/api/exports'), enabled: opened });
  const cfg = data?.settings;
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [transcripts, setTranscripts] = useState(true);
  const [generated, setGenerated] = useState(false);
  // 20 characters from an unambiguous alphabet (no 0/O, 1/l/I), crypto-random
  const generate = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789-_';
    const bytes = crypto.getRandomValues(new Uint32Array(20));
    const pw = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    setPassword(pw);
    setConfirm(pw);
    setGenerated(true);
  };
  const m = useMutation({
    mutationFn: () => api.post<{ approval: string }>('/api/exports', { recordingIds: ids, reason, password, includeTranscripts: transcripts }),
    onSuccess: (r) => {
      notifyOk(r.approval === 'pending'
        ? 'Export requested — it needs approval from a second person before you can download it'
        : 'Export requested — it will be ready to download shortly');
      qc.invalidateQueries({ queryKey: ['exports'] });
      onClose();
      nav('/exports');
    },
  });
  const mismatch = password !== confirm;
  return (
    <Modal opened={opened} onClose={onClose} title={`Export ${ids.length} recording${ids.length === 1 ? '' : 's'}`} size="md">
      <Stack>
        <Text size="sm" c="dimmed">Creates a ZIP with each recording's audio, metadata and a manifest of SHA-256 hashes. The request is audited.</Text>
        {cfg && ids.length > cfg.maxRecordings && <Alert color="red">At most {cfg.maxRecordings} recordings per export.</Alert>}
        <Textarea label="Reason" description="Why the recordings are being exported (e.g. regulator request reference)" required autosize minRows={2} value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
        <Group align="flex-end" gap="xs" wrap="nowrap">
          <PasswordInput style={{ flex: 1 }} label="Encryption password" description={`AES-256. ${cfg?.requirePassword ? 'Required' : 'Optional'}, at least ${cfg?.minPasswordLength ?? 12} characters.`}
            value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="new-password" required={cfg?.requirePassword}
            visible={generated} onVisibilityChange={setGenerated} />
          <Button variant="default" leftSection={<IconKey size={14} />} onClick={generate}>Generate</Button>
          <CopyButton value={password}>
            {({ copied, copy }) => (
              <Tooltip label={copied ? 'Copied' : 'Copy password'}>
                <ActionIcon variant="default" size="lg" onClick={copy} disabled={!password} aria-label="Copy password">
                  {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
                </ActionIcon>
              </Tooltip>
            )}
          </CopyButton>
        </Group>
        <PasswordInput label="Confirm password" value={confirm} onChange={(e) => setConfirm(e.currentTarget.value)} autoComplete="new-password" error={confirm && mismatch ? 'Passwords do not match' : null} />
        <Alert color="yellow" variant="light" p="xs">
          <Text size="xs">The password is not stored anywhere. Copy it now and send it to the recipient by a different channel from the file — it cannot be recovered.</Text>
        </Alert>
        <Checkbox label="Include transcripts" checked={transcripts} onChange={(e) => setTranscripts(e.currentTarget.checked)} />
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => m.mutate()} loading={m.isPending} disabled={!reason.trim() || mismatch || (cfg?.requirePassword && !password)}>Create export</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Adds recordings to an existing active hold, or creates a new hold covering them. */
export function HoldModal({ ids, opened, onClose }: { ids: number[]; opened: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'existing' | 'new'>('existing');
  const [holdId, setHoldId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [caseRef, setCaseRef] = useState('');
  const [reason, setReason] = useState('');
  const { data } = useQuery({ queryKey: ['holds', 'active'], queryFn: () => api.get<{ holds: Hold[] }>('/api/holds?status=active'), enabled: opened });
  const m = useMutation({
    mutationFn: (): Promise<unknown> => (mode === 'existing'
      ? api.post(`/api/holds/${holdId}/items`, { recordingIds: ids })
      : api.post('/api/holds', { name, caseRef, reason, scope: { type: 'recordings', ids } })),
    onSuccess: () => {
      notifyOk(mode === 'existing' ? 'Recordings added to the hold' : 'Legal hold created');
      qc.invalidateQueries();
      onClose();
    },
  });
  return (
    <Modal opened={opened} onClose={onClose} title={`Place ${ids.length} recording${ids.length === 1 ? '' : 's'} on legal hold`}>
      <Stack>
        <Text size="sm" c="dimmed">Recordings on hold are never purged, even after their retention period, until the hold is released.</Text>
        <SegmentedControl value={mode} onChange={(v) => setMode(v as 'existing' | 'new')} data={[{ value: 'existing', label: 'Add to existing hold' }, { value: 'new', label: 'New hold' }]} />
        {mode === 'existing' ? (
          <Select label="Hold" placeholder={data?.holds.length ? 'Choose a hold' : 'No active holds'} value={holdId} onChange={setHoldId}
            data={(data?.holds || []).map((h) => ({ value: String(h.id), label: `${h.name}${h.case_ref ? ` (${h.case_ref})` : ''}` }))} />
        ) : (
          <>
            <TextInput label="Hold name" required value={name} onChange={(e) => setName(e.currentTarget.value)} />
            <TextInput label="Case reference" value={caseRef} onChange={(e) => setCaseRef(e.currentTarget.value)} />
            <Textarea label="Reason" required autosize minRows={2} value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
          </>
        )}
        {m.error && <Alert color="red">{(m.error as Error).message}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color="orange" onClick={() => m.mutate()} loading={m.isPending}
            disabled={mode === 'existing' ? !holdId : !name.trim() || !reason.trim()}>Place on hold</Button>
        </Group>
      </Stack>
    </Modal>
  );
}
