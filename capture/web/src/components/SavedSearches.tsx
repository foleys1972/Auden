import { ActionIcon, Button, Group, Menu, Modal, Stack, Text, TextInput } from '@mantine/core';
import { IconBookmark, IconBookmarkPlus, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { notifyError, notifyOk } from './common';

interface SavedSearch { id: number; name: string; params: string }

/** The user's saved searches: open one, save the current filters under a name, or delete one. */
export function SavedSearches({ params, canSave, onOpen }: { params: string; canSave: boolean; onOpen: (params: string) => void }) {
  const qc = useQueryClient();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const { data } = useQuery({ queryKey: ['saved-searches'], queryFn: () => api.get<{ searches: SavedSearch[] }>('/api/recordings/saved-searches') });
  const list = data?.searches || [];
  const save = useMutation({
    mutationFn: () => api.post<SavedSearch>('/api/recordings/saved-searches', { name: name.trim(), params }),
    onSuccess: (s) => { notifyOk(`Saved “${s.name}”`); setNaming(false); setName(''); qc.invalidateQueries({ queryKey: ['saved-searches'] }); },
    onError: notifyError,
  });
  const remove = useMutation({
    mutationFn: (s: SavedSearch) => api.del(`/api/recordings/saved-searches/${s.id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['saved-searches'] }),
    onError: notifyError,
  });
  const clash = list.some((s) => s.name.toLowerCase() === name.trim().toLowerCase());

  return (
    <>
      <Menu position="bottom-end" width={300} withinPortal>
        <Menu.Target>
          <Button variant="default" leftSection={<IconBookmark size={16} />}>Saved</Button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item leftSection={<IconBookmarkPlus size={16} />} disabled={!canSave} onClick={() => setNaming(true)}>Save this search…</Menu.Item>
          <Menu.Divider />
          {list.length === 0 && <Menu.Label>No saved searches yet</Menu.Label>}
          {list.map((s) => (
            <Menu.Item key={s.id} onClick={() => onOpen(s.params)}
              rightSection={
                <ActionIcon size="sm" variant="subtle" color="gray" aria-label={`Delete saved search ${s.name}`} component="span"
                  onClick={(e: React.MouseEvent) => { e.stopPropagation(); remove.mutate(s); }}><IconTrash size={14} /></ActionIcon>
              }>
              <Text size="sm" truncate>{s.name}</Text>
            </Menu.Item>
          ))}
        </Menu.Dropdown>
      </Menu>
      <Modal opened={naming} onClose={() => setNaming(false)} title="Save this search">
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}>
          <Stack>
            <TextInput label="Name" placeholder="e.g. FX desk — not reviewed by me" data-autofocus value={name} maxLength={80}
              onChange={(e) => setName(e.currentTarget.value)} description={clash ? 'A saved search has this name: saving replaces it.' : 'Keeps the filters and sort, not the page.'} />
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setNaming(false)}>Cancel</Button>
              <Button type="submit" loading={save.isPending} disabled={!name.trim()}>{clash ? 'Replace' : 'Save'}</Button>
            </Group>
          </Stack>
        </form>
      </Modal>
    </>
  );
}
