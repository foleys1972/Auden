import { Anchor, Badge, Box, Collapse, Group, ScrollArea, Stack, Text, TextInput, UnstyledButton } from '@mantine/core';
import { IconPaperclip, IconSearch } from '@tabler/icons-react';
import { useMemo, useState } from 'react';
import type { ArchivedFile, ChatMessage } from '../types';
import { bytes, date, dateTime, time } from '../format';

/** Chat HTML (Teams, email) shown as plain text: parsed inertly, never inserted as markup. */
export function plainText(m: Pick<ChatMessage, 'body' | 'body_format'>) {
  if (m.body_format !== 'html') return m.body;
  const html = m.body.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

const EVENT_TEXT: Record<string, string> = { joined: 'joined', left: 'left', system: '' };

/** One message id with all its archived versions (edits are kept, never overwritten). */
interface Thread { key: string; versions: ChatMessage[]; latest: ChatMessage; first: ChatMessage }

export function ChatView({ messages, files, canDownload, recordingId }: { messages: ChatMessage[]; files: ArchivedFile[]; canDownload: boolean; recordingId: number }) {
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const fileByLabel = useMemo(() => new Map(files.map((f) => [f.label, f])), [files]);
  const threads = useMemo(() => {
    const by = new Map<string, ChatMessage[]>();
    for (const m of messages) {
      if (!by.has(m.source_msg_id)) by.set(m.source_msg_id, []);
      by.get(m.source_msg_id)!.push(m);
    }
    const out: Thread[] = [];
    for (const [key, versions] of by) {
      versions.sort((a, b) => a.revision.localeCompare(b.revision) || a.id - b.id);
      out.push({ key, versions, latest: versions[versions.length - 1], first: versions[0] });
    }
    return out.sort((a, b) => a.first.sent_at.localeCompare(b.first.sent_at) || a.first.id - b.first.id);
  }, [messages]);
  const f = filter.trim().toLowerCase();
  const shown = f ? threads.filter((t) => t.versions.some((v) => plainText(v).toLowerCase().includes(f) || (v.sender_name || v.sender_value || '').toLowerCase().includes(f))) : threads;

  let lastDay = '';
  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">{threads.length} messages{messages.length > threads.length ? ` · ${messages.length - threads.length} earlier versions kept` : ''}</Text>
        <TextInput size="xs" placeholder="Find in this chat" leftSection={<IconSearch size={14} />} value={filter} onChange={(e) => setFilter(e.currentTarget.value)} aria-label="Find in this chat" w={240} />
      </Group>
      <ScrollArea.Autosize mah={560} type="auto">
        <Stack gap={6} pr="sm">
          {shown.length === 0 && <Text size="sm" c="dimmed">No messages{f ? ' match' : ''}.</Text>}
          {shown.map((t) => {
            const m = t.latest;
            const day = date(t.first.sent_at);
            const sep = day !== lastDay;
            lastDay = day;
            const who = m.sender_name || m.sender_value || 'unknown';
            const edited = t.versions.length > 1 || m.event === 'edited';
            const deleted = t.versions.some((v) => v.event === 'deleted');
            if (['joined', 'left', 'system'].includes(m.event)) {
              return (
                <Box key={t.key}>
                  {sep && <Text size="xs" fw={600} ta="center" c="dimmed" my={6}>{day}</Text>}
                  <Text size="xs" c="dimmed" ta="center">{time(m.sent_at)} · {who} {EVENT_TEXT[m.event]} {plainText(m)}</Text>
                </Box>
              );
            }
            return (
              <Box key={t.key}>
                {sep && <Text size="xs" fw={600} ta="center" c="dimmed" my={6}>{day}</Text>}
                <Box className="chat-msg" p={8} style={{ borderRadius: 8, background: 'var(--mantine-color-default-hover)' }}>
                  <Group gap={6} mb={2} wrap="nowrap">
                    <Text size="sm" fw={600}>{who}</Text>
                    <Text size="xs" c="dimmed">{time(t.first.sent_at)}</Text>
                    {edited && (
                      <UnstyledButton onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(t.key)) n.delete(t.key); else n.add(t.key); return n; })}
                        aria-expanded={open.has(t.key)} aria-label={`Show the ${t.versions.length} archived versions of this message`}>
                        <Badge size="xs" variant="light" color="yellow">edited · {t.versions.length} versions</Badge>
                      </UnstyledButton>
                    )}
                    {deleted && <Badge size="xs" variant="light" color="red">deleted by sender</Badge>}
                  </Group>
                  <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {plainText(deleted ? (t.versions.slice().reverse().find((v) => v.event !== 'deleted' && v.body) || m) : m) || (m.event === 'attachment' ? '' : <i>(empty)</i>)}
                  </Text>
                  {m.attachments.length > 0 && (
                    <Stack gap={2} mt={4}>
                      {m.attachments.map((a, i) => {
                        const file = a.label ? fileByLabel.get(a.label) : undefined;
                        return (
                          <Group key={i} gap={4}>
                            <IconPaperclip size={14} />
                            {file && canDownload
                              ? <Anchor size="sm" href={`/api/recordings/${recordingId}/files/${file.id}`}>{a.name}</Anchor>
                              : <Text size="sm">{a.name}</Text>}
                            <Text size="xs" c="dimmed">{a.size ? bytes(a.size) : ''}{!file ? ' · file not archived (name only)' : ''}</Text>
                          </Group>
                        );
                      })}
                    </Stack>
                  )}
                  <Collapse in={open.has(t.key)}>
                    <Stack gap={4} mt={6} pl="sm" style={{ borderLeft: '2px solid var(--mantine-color-yellow-5)' }}>
                      {t.versions.map((v) => (
                        <Box key={v.id}>
                          <Text size="xs" c="dimmed">{v.event === 'deleted' ? 'Deleted' : 'Version'} {v.revision ? `as of ${dateTime(v.revision)}` : ''} · batch {v.batch_label}</Text>
                          <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{plainText(v) || <i>(empty)</i>}</Text>
                        </Box>
                      ))}
                    </Stack>
                  </Collapse>
                </Box>
              </Box>
            );
          })}
        </Stack>
      </ScrollArea.Autosize>
    </Stack>
  );
}
