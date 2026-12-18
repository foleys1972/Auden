import { Badge, Button, CopyButton, Group, ScrollArea, Stack, Switch, Table, Text, Title, Tooltip } from '@mantine/core';
import { useState } from 'react';

/** Call metadata with Verint Verba / VFC field names (server/services/call-meta.js), grouped for reading. */
export type CallMeta = Record<string, unknown> & { notAvailable?: Record<string, string>; bt_session_list?: BtSession[]; bt_history?: BtChange[] };

/** One call inside a BT IPTrade recording (mixed mode holds several), decoded by server/services/call-meta.js. */
interface BtSession {
  session_id: string; call_id: string | null; call_type: string | null; intercom_group: string | null; device: string | null; direction: string | null; slot: string | null;
  call_ref: string | null; call_ref_added: string | null; talk_state: string | null; login: string | null; turret_id: string | null; bridge_id: string | null;
  call_state: string | null; cti_only: string | null; test_call: string | null; call_alert_from: string | null; call_alert_to: string | null;
  start: string | null; stop: string | null; parties: { aor: string | null; name: string | null; calling: string | null }[];
}
interface BtChange { atMs: number; method: string; changes: { in: string; field: string; from: string | null; to: string | null }[] }

const BT_GROUP: { title: string; fields: [string, string][] } = {
  title: 'BT turret (IPTrade SIPREC)', fields: [
    ['bt_user_id', 'Turret user (UserID)'], ['bt_turret_id', 'Turret (TurretID)'], ['bt_mode', 'Recording mode'], ['bt_call_id', 'Turret call id (CallID)'],
    ['bt_call_ids', 'All call ids in this recording'], ['bt_call_types', 'Call type'], ['bt_intercom_groups', 'Intercom group'], ['bt_devices', 'Device'], ['bt_directions', 'Direction'],
    ['bt_slots', 'DDI slot'], ['bt_call_refs', 'Internal call reference'], ['bt_talk_states', 'Talk state (TPO)'], ['bt_logins', 'Participant logins (Suid)'],
    ['bt_bridge_ids', 'Slot bridge id'], ['bt_call_states', 'Call state'], ['bt_cti_only', 'CTI only (no voice)'], ['bt_test_call', 'Test call'],
    ['bt_call_alerts', 'Radio call-alert (from → to)'], ['bt_sessions', 'Calls in this recording'], ['bt_changes', 'Changes during the call'],
  ],
};

const fmtMs = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** The calls of a BT recording (one row each) and what changed while it was recorded. */
function BtDetail({ sessions, history }: { sessions: BtSession[]; history: BtChange[] }) {
  return (
    <div>
      {sessions.length > 0 && <>
        <Title order={6} mt="xs" mb={4}>Calls in this recording</Title>
        <ScrollArea type="auto">
          <Table striped withTableBorder fz="xs">
            <Table.Thead><Table.Tr>
              <Table.Th>Call id</Table.Th><Table.Th>Type</Table.Th><Table.Th>Direction</Table.Th><Table.Th>Device</Table.Th><Table.Th>Slot</Table.Th>
              <Table.Th>Talk</Table.Th><Table.Th>Login</Table.Th><Table.Th>State</Table.Th><Table.Th>Parties</Table.Th><Table.Th>Start → stop (UTC)</Table.Th>
            </Table.Tr></Table.Thead>
            <Table.Tbody>
              {sessions.map((s) => (
                <Table.Tr key={s.session_id}>
                  <Table.Td className="mono">{s.call_id || '—'}{s.call_ref ? <Text size="xs" c="dimmed">ref {s.call_ref}{s.call_ref_added ? ` (joined ${s.call_ref_added})` : ''}</Text> : null}</Table.Td>
                  <Table.Td>{s.call_type || '—'}{s.intercom_group ? <Text size="xs" c="dimmed">group {s.intercom_group}</Text> : null}{s.cti_only === 'Yes' && <Badge size="xs" ml={4} color="gray">CTI only</Badge>}{s.test_call === 'Yes' && <Badge size="xs" ml={4} color="yellow">test</Badge>}</Table.Td>
                  <Table.Td>{s.direction || '—'}</Table.Td>
                  <Table.Td>{s.device || '—'}</Table.Td>
                  <Table.Td>{s.slot || '—'}{s.bridge_id ? <Text size="xs" c="dimmed">bridge {s.bridge_id}</Text> : null}</Table.Td>
                  <Table.Td>{s.talk_state || '—'}</Table.Td>
                  <Table.Td>{s.login || '—'}{s.turret_id ? <Text size="xs" c="dimmed">{s.turret_id}</Text> : null}</Table.Td>
                  <Table.Td>{s.call_state || '—'}</Table.Td>
                  <Table.Td>{s.parties.map((p, i) => <Text key={i} size="xs">{p.calling === 'true' ? '→ ' : ''}{p.name || p.aor}{p.name && p.aor ? <span className="mono"> {p.aor}</span> : null}</Text>)}</Table.Td>
                  <Table.Td className="mono">{(s.start || '').slice(11, 19) || '?'} → {(s.stop || '').slice(11, 19) || 'end'}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </ScrollArea>
      </>}
      {history.length > 0 && <>
        <Title order={6} mt="xs" mb={4}>Changes during the call</Title>
        <ScrollArea.Autosize mah={240} type="auto">
          <Table fz="xs" withTableBorder>
            <Table.Thead><Table.Tr><Table.Th>At</Table.Th><Table.Th>From</Table.Th><Table.Th>Where</Table.Th><Table.Th>Field</Table.Th><Table.Th>Was → now</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {history.flatMap((h, i) => h.changes.map((c, j) => (
                <Table.Tr key={`${i}-${j}`}>
                  <Table.Td className="mono">{j === 0 ? fmtMs(h.atMs) : ''}</Table.Td><Table.Td>{j === 0 ? h.method : ''}</Table.Td>
                  <Table.Td>{c.in}</Table.Td><Table.Td className="mono">{c.field}</Table.Td><Table.Td>{c.from ?? '—'} → {c.to ?? '—'}</Table.Td>
                </Table.Tr>
              )))}
            </Table.Tbody>
          </Table>
        </ScrollArea.Autosize>
      </>}
    </div>
  );
}

const GROUPS: { title: string; fields: [string, string][] }[] = [
  {
    title: 'Calling party (source)', fields: [
      ['source_caller_id', 'CLI'], ['source_name', 'Name'], ['source_device', 'Device'], ['source_eth', 'MAC address'],
      ['source_ip', 'IP address'], ['source_user_id', 'Person (user id)'],
    ],
  },
  {
    title: 'Called party (destination)', fields: [
      ['destination_caller_id', 'Number dialled'], ['destination_name', 'Name'], ['destination_device', 'Device'], ['destination_eth', 'MAC address'],
      ['destination_ip', 'IP address'], ['destination_user_id', 'Person (user id)'],
    ],
  },
  {
    title: 'Recorded party', fields: [
      ['recorded_cid', 'Number / address'], ['recorded_uid', 'Person (user id)'], ['agent_id', 'Agent / login'], ['recorded_party', 'Recorded party (0 calling, 1 called)'],
      ['referred_by', 'Transferred / forwarded from'], ['refer_to', 'Transferred / forwarded to'], ['conference', 'Conference'],
    ],
  },
  {
    title: 'Call', fields: [
      ['modality_id', 'Modality'], ['direction_id', 'Direction'], ['start_time', 'Start (UTC)'], ['end_time', 'End (UTC)'], ['cause_id', 'Ending reason'],
      ['signaling_id', 'Signalling'], ['audio_codec_id', 'Audio codec'], ['video_codec_id', 'Video codec'], ['ondemand', 'On-demand recording'],
      ['controlled', 'Controlled recording'], ['keep', 'Kept (on-demand)'], ['voice_mail', 'Voice mail'], ['secondary', 'Secondary (2N) copy'], ['sms', 'SMS text'],
    ],
  },
  {
    title: 'Identifiers', fields: [
      ['id', 'Conversation id'], ['native_id', 'Native id'], ['native_call_id', 'Native Call-ID'], ['platform_call_id', 'Platform call id (relates both parties)'],
      ['cisco_guid', 'Cisco GUID'], ['cisco_id_nearend', 'Cisco near-end call ref'], ['cisco_id_farend', 'Cisco far-end call ref'], ['cluster_id', 'CUCM cluster'],
      ['session_id', 'SIP Session-ID'], ['ms_conversation_id', 'Lync conversation id'], ['meeting_id', 'Meeting id'], ['meeting_uri', 'Meeting URI'], ['enterprise_id', 'SIPREC enterprise id'],
    ],
  },
  {
    title: 'Recording', fields: [
      ['location', 'Recording server'], ['recorder_service_id', 'Recorder id'], ['location_eid', 'Recorder site (org unit)'], ['owner_eid', 'Owner (org unit)'],
      ['segment', 'Segment'], ['media_encryption', 'Audio encryption (to the recorder)'], ['signaling_security', 'Signalling security'], ['sbc_ip', 'SBC address'], ['user_agent', 'Sending device / software'], ['encryption_id', 'Encryption key'], ['signature_id', 'Signature'],
    ],
  },
  {
    title: 'Conversation', fields: [
      ['silence_percent', 'Silence (%)'], ['crosstalk_percent', 'Crosstalk (%)'], ['longest_silence_length', 'Longest silence (s)'],
    ],
  },
];

const show = (v: unknown) => (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v));

export function CallMetadata({ meta }: { meta: CallMeta | null | undefined }) {
  const [empty, setEmpty] = useState(true);
  if (!meta) {
    return <Text size="sm" c="dimmed">No call metadata: this recording was archived before call metadata was collected, or did not come from a logger.</Text>;
  }
  const na = meta.notAvailable || {};
  const bt = meta.bt_user_id != null || meta.bt_sessions != null;
  const groups = bt ? [BT_GROUP, ...GROUPS] : GROUPS;
  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Text size="xs" c="dimmed">Field names as in Verint Verba (VFC). Empty fields say why the source does not supply them.</Text>
        <Group gap="xs">
          <Switch size="xs" label="Show empty fields" checked={empty} onChange={(e) => setEmpty(e.currentTarget.checked)} />
          <CopyButton value={JSON.stringify(meta, null, 2)}>
            {({ copied, copy }) => <Button size="xs" variant="default" onClick={copy}>{copied ? 'Copied' : 'Copy as JSON'}</Button>}
          </CopyButton>
        </Group>
      </Group>
      {groups.map((g) => {
        const rows = g.fields.filter(([k]) => empty || (meta[k] !== null && meta[k] !== undefined && meta[k] !== ''));
        if (!rows.length) return null;
        return (
          <div key={g.title}>
            <Title order={6} mt="xs" mb={4}>{g.title}</Title>
            <Table>
              <Table.Tbody>
                {rows.map(([k, label]) => {
                  const v = meta[k];
                  const has = v !== null && v !== undefined && v !== '';
                  return (
                    <Table.Tr key={k}>
                      <Table.Td w="38%"><Text size="sm">{label}</Text><Text size="xs" c="dimmed" className="mono">{k}</Text></Table.Td>
                      <Table.Td>
                        {has
                          ? <Text size="sm" className={typeof v === 'string' && v.length > 24 ? 'mono' : undefined} style={{ wordBreak: 'break-all' }}>{show(v)}</Text>
                          : <Tooltip label={na[k] || 'Not supplied'} multiline w={320}><Text size="sm" c="dimmed">Not available{na[k] ? ` — ${na[k]}` : ''}</Text></Tooltip>}
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
            {g === BT_GROUP && <BtDetail sessions={meta.bt_session_list || []} history={meta.bt_history || []} />}
          </div>
        );
      })}
    </Stack>
  );
}
