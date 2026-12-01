"use client";
// Makes an SSH key for the person: the public half is added to the account, the private half is saved as a file. A key the
// account did not take leaves no file behind.
import { toast } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import { apiFetch, type ApiError } from '../lib/api';
import { uniqueName } from '../lib/proposals';
import { downloadText, generateSshKey, type KeyPair } from '../lib/ssh-keygen';

export function useGenerateKey() {
  const t = useTranslations('Servers.keys');
  const client = useQueryClient();
  // A pair whose public half was not accepted is offered again, so that one click never leaves two files.
  const pending = useRef<{ name: string; pair: KeyPair } | null>(null);
  return async (wanted: string, taken: string[]): Promise<string> => {
    const name = pending.current?.name ?? uniqueName(wanted || 'lightning', taken, { max: 100 });
    const file = `${name.replace(/[^A-Za-z0-9._-]+/g, '-')}.key`;
    if (!pending.current) pending.current = { name, pair: await generateSshKey(name) };
    const { pair } = pending.current;
    const id = await apiFetch<{ id: string }>('/ssh-keys', { method: 'POST', body: { name, publicKey: pair.publicKey } }).then((k) => k.id, async (e: ApiError) => {
      // An earlier attempt whose answer was lost did add it.
      const known = e.fields?.publicKey === 'KEY_EXISTS' ? (await apiFetch<{ keys: { id: string; name: string }[] }>('/ssh-keys')).keys.find((k) => k.name === name) : undefined;
      if (!known) { if (e.code !== 'NETWORK') pending.current = null; throw e; }
      return known.id;
    });
    pending.current = null;
    downloadText(file, pair.privateKey);
    // The only copy: the message stays until it is closed, and saves the file once more when the browser did not.
    toast.success(t('generated', { file }), { timeout: 0, actionProps: { children: t('saveAgain'), size: 'sm', variant: 'secondary', onPress: () => downloadText(file, pair.privateKey) } });
    await client.invalidateQueries({ queryKey: ['ssh-keys'] });
    return id;
  };
}
