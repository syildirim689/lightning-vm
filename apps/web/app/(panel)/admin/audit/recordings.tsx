"use client";
// Recorded console sessions: the list (who, which VM, when, how long, how large) and the player. The player unpacks
// the recording in the browser and feeds the VM's side of it to noVNC through a stand-in socket, at the speed it
// was sent (faster on request, long idle stretches shortened); with the input recorded, what was typed and clicked
// runs alongside. Watching is audited by the API.
import { Button, Card, SearchField, toast } from '@heroui/react';
import { useFormatter, useTranslations } from 'next-intl';
import { parseAsString, useQueryState } from 'nuqs';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { I } from '../../../../components/icon';
import { ConfirmButton, Mono, SelectInput, StatusChip } from '../../../../components/ui';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { inputEvents, parseRecording, typedLines, type RecFrame, type RecHeader } from '../../../../lib/lvmrec';
import { useMe } from '../../../../lib/me';
import { can } from '../../../../lib/permissions';
import { useApiQuery } from '../../../../lib/query';
import { useQueryClient } from '@tanstack/react-query';

type Recording = { id: string; userId: string | null; email: string | null; connectionName: string | null; serverId: string | null; serverName: string | null; vm: string; vmName: string;
  input: boolean; status: 'issued' | 'recording' | 'done' | 'failed'; reason: string | null; issuedAt: string; startedAt: string | null; endedAt: string | null; durationMs: string | null; bytes: string | null };
type Page = { recordings: Recording[]; nextBefore: string | null };

const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ''}${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const size = (b: number) => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const statusTone = { issued: 'default', recording: 'accent', done: 'success', failed: 'danger' } as const;

export default function Recordings() {
  const t = useTranslations('Logs');
  const format = useFormatter();
  const { error } = useErrorText();
  const client = useQueryClient();
  const me = useMe();
  const [q, setQ] = useQueryState('rq', parseAsString.withDefault(''));
  const [playing, setPlaying] = useQueryState('play', parseAsString.withDefault(''));
  const settings = useApiQuery<{ recordConsole: boolean }>(['settings', 'logging'], '/admin/settings/logging').data;
  const params = new URLSearchParams(q ? { q } : {}).toString();
  const first = useApiQuery<Page>(['admin', 'console-recordings', params], `/admin/console-recordings?${params}`, { keep: true }).data;
  const [more, setMore] = useState<{ params: string; list: Recording[]; next: string | null } | null>(null);
  const extra = more?.params === params ? more : null;
  const list = [...(first?.recordings ?? []), ...(extra?.list ?? [])];
  const cursor = extra ? extra.next : first?.nextBefore;
  const current = list.find((r) => r.id === playing);
  const mayDelete = can(me?.permissions, 'settings.manage');

  return <div className="flex flex-col gap-4">
    {settings && !settings.recordConsole && <Card><Card.Content className="flex flex-wrap items-center gap-3 text-sm">
      <I name="info" size={16}/>{t('recordingOff')}<a className="text-accent hover:underline" href="/admin/settings?tab=logging">{t('openSettings')}</a></Card.Content></Card>}
    {playing && <Player key={playing} id={playing} meta={current} onClose={() => { void setPlaying(null); }}/>}
    <Card><Card.Content className="flex flex-col gap-4">
      <SearchField aria-label={t('search')} value={q} onChange={(v) => setQ(v || null)} className="w-full md:w-80">
        <SearchField.Group><SearchField.SearchIcon/><SearchField.Input placeholder={t('recSearch')}/><SearchField.ClearButton/></SearchField.Group>
      </SearchField>
      {!first ? <p role="status" className="text-sm text-muted">…</p> : !list.length ? <p className="py-8 text-center text-sm text-muted">{t('noRecordings')}</p>
      : <ul className="flex flex-col">
        {list.map((r) => <li key={r.id} className={`flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-separator py-3 last:border-0 ${r.id === playing ? 'bg-accent-soft/40' : ''}`}>
          <I name="monitor-play" size={18}/>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2 text-sm"><span className="font-medium">{r.serverName ?? r.vmName ?? r.vm}</span>
              <StatusChip tone={statusTone[r.status]}>{t(`recStatus.${r.status}`)}</StatusChip>
              {r.input && <StatusChip tone="warning">{t('withInput')}</StatusChip>}
              {r.reason && r.reason !== 'CONSOLE_CLOSED' && <Mono>{r.reason}</Mono>}</div>
            <div className="flex flex-wrap gap-x-3 text-xs text-muted">
              <span className="flex items-center gap-1"><I name="user" size={12}/>{r.email ?? r.userId ?? '—'}</span>
              <span>{format.dateTime(new Date(r.startedAt ?? r.issuedAt), { dateStyle: 'medium', timeStyle: 'medium' })}</span>
              {r.durationMs !== null && <span>{clock(Number(r.durationMs))}</span>}
              {r.bytes !== null && Number(r.bytes) > 0 && <span>{size(Number(r.bytes))}</span>}
              {r.connectionName && <span>{r.connectionName}</span>}
              {r.vmName && r.serverName && <Mono>{r.vmName}</Mono>}
            </div>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant={r.id === playing ? 'primary' : 'secondary'} isDisabled={r.status === 'issued'} onPress={() => { void setPlaying(r.id); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
              <I name="play" size={15}/>{t('play')}</Button>
            {mayDelete && <ConfirmButton size="sm" variant="danger-soft" icon={<I name="trash-2" size={15}/>} label={t('delete')} title={t('deleteTitle')} body={t('deleteBody')} confirmLabel={t('delete')} cancelLabel={t('cancel')}
              onConfirm={async () => {
                try { await apiFetch(`/admin/console-recordings/${r.id}`, { method: 'DELETE' }); if (playing === r.id) void setPlaying(null); setMore(null); await client.invalidateQueries({ queryKey: ['admin', 'console-recordings'] }); toast.success(t('deleted')); }
                catch (e) { toast.danger(error(e)); }
              }}/>}
          </div>
        </li>)}
      </ul>}
      {cursor && <div><Button variant="secondary" size="sm" onPress={async () => {
        try { const r = await apiFetch<Page>(`/admin/console-recordings?${params}${params ? '&' : ''}before=${encodeURIComponent(cursor)}`); setMore({ params, list: [...(extra?.list ?? []), ...r.recordings], next: r.nextBefore }); }
        catch (e) { toast.danger(error(e)); }
      }}><I name="chevrons-down" size={15}/>{t('more')}</Button></div>}
    </Card.Content></Card>
  </div>;
}

type Rfb = EventTarget & { scaleViewport: boolean; viewOnly: boolean; background: string; disconnect: () => void };
type RfbClass = new (target: HTMLElement, channel: object, options?: object) => Rfb;

// Stands in for the WebSocket noVNC reads from: what it sends is dropped, what the VM sent is handed over by the player.
function replayChannel() {
  const ch = {
    binaryType: 'arraybuffer', protocol: 'binary', readyState: 'open' as 'open' | 'closed',
    onopen: null as null | (() => void), onmessage: null as null | ((e: { data: ArrayBuffer }) => void), onerror: null as null | ((e: unknown) => void), onclose: null as null | ((e: object) => void),
    send() { /* the recording plays the VM's side only */ },
    close() { if (ch.readyState === 'closed') return; ch.readyState = 'closed'; ch.onclose?.({ code: 1000, reason: '', wasClean: true }); },
    push(data: Uint8Array) { if (ch.readyState === 'open') ch.onmessage?.({ data: data.slice().buffer }); },
  };
  return ch;
}

function Player({ id, meta, onClose }: { id: string; meta?: Recording; onClose: () => void }) {
  const t = useTranslations('Logs');
  const { error } = useErrorText();
  const box = useRef<HTMLDivElement>(null);
  const [rec, setRec] = useState<{ header: RecHeader; frames: RecFrame[]; truncated: boolean } | null>(null);
  const [failed, setFailed] = useState<string>();
  const [pos, setPos] = useState(0); // ms into the recording
  const [running, setRunning] = useState(false);
  const [speed, setSpeed] = useState('1');
  const [skipIdle, setSkipIdle] = useState(true);
  const state = useRef({ i: 0, rfb: undefined as Rfb | undefined, ch: undefined as ReturnType<typeof replayChannel> | undefined, timer: 0 as unknown as ReturnType<typeof setTimeout> });

  // Download and unpack once.
  useEffect(() => {
    const ctl = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/admin/console-recordings/${id}/file`, { signal: ctl.signal, headers: { 'x-lightning-csrf': '1' } });
        if (!res.ok) { const b = await res.json().catch(() => null); throw { code: b?.code ?? 'UNKNOWN', status: res.status }; }
        // A recording still being written, or one whose end is missing (the gateway was stopped), does not unpack to
        // the end: what could be unpacked is played.
        const reader = res.body!.pipeThrough(new DecompressionStream('gzip')).getReader();
        const parts: Uint8Array[] = [];
        let n = 0;
        try { for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; } }
        catch (e) { if (ctl.signal.aborted) throw e; if (!n) throw { code: 'RECORDING_DAMAGED' }; }
        const raw = new Uint8Array(n);
        let at = 0;
        for (const p of parts) { raw.set(p, at); at += p.length; }
        setRec(parseRecording(raw));
      } catch (e) { if (!ctl.signal.aborted) setFailed(error(e)); }
    })();
    return () => ctl.abort();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const vmFrames = useMemo(() => rec?.frames.filter((f) => f.fromVm) ?? [], [rec]);
  const total = vmFrames.length ? Math.max(vmFrames[vmFrames.length - 1]!.t, rec?.frames[rec.frames.length - 1]?.t ?? 0) : 0;
  const typed = useMemo(() => (rec?.header.input ? typedLines(inputEvents(rec.frames)) : []), [rec]);

  const halt = useCallback(() => { clearTimeout(state.current.timer); setRunning(false); }, []);
  // A fresh screen at the start (going back means playing again from the start).
  const reset = useCallback(async () => {
    const s = state.current;
    clearTimeout(s.timer);
    try { s.rfb?.disconnect(); } catch { /* closed */ }
    if (!box.current) return;
    box.current.replaceChildren();
    const RFB = (await import('@novnc/novnc')).default as unknown as RfbClass;
    const ch = replayChannel();
    // The password is never in a recording; the VM's challenge is answered with anything and its answer is replayed.
    const rfb = new RFB(box.current, ch, { credentials: { password: 'replay', username: 'replay', target: 'replay' }, shared: true });
    rfb.viewOnly = true; rfb.scaleViewport = true; rfb.background = '#000';
    s.rfb = rfb; s.ch = ch; s.i = 0;
    setPos(0);
  }, []);
  useEffect(() => { if (rec) void reset(); const s = state.current; return () => { clearTimeout(s.timer); try { s.rfb?.disconnect(); } catch { /* closed */ } }; }, [rec, reset]);

  // Hands over every frame up to a time at once (seeking forward).
  const feedTo = useCallback((ms: number) => {
    const s = state.current;
    while (s.i < vmFrames.length && vmFrames[s.i]!.t <= ms) s.ch?.push(vmFrames[s.i++]!.data);
    setPos(ms);
  }, [vmFrames]);

  const play = useCallback(() => {
    const s = state.current;
    const rate = Number(speed) || 1;
    const step = () => {
      if (s.i >= vmFrames.length) { setRunning(false); setPos(total); return; }
      const f = vmFrames[s.i]!;
      s.ch?.push(f.data);
      s.i++;
      setPos(f.t);
      const next = vmFrames[s.i];
      if (!next) { setRunning(false); return; }
      let wait = (next.t - f.t) / rate;
      if (skipIdle) wait = Math.min(wait, 1500);
      s.timer = setTimeout(step, wait);
    };
    setRunning(true);
    s.timer = setTimeout(step, 0);
  }, [vmFrames, speed, skipIdle, total]);

  const seek = async (ms: number) => {
    const wasRunning = running;
    halt();
    if (ms < pos) await reset();
    feedTo(ms);
    if (wasRunning) play();
  };
  // A change of speed or idle handling while playing takes effect at once.
  useEffect(() => { if (running) { clearTimeout(state.current.timer); play(); } }, [speed, skipIdle]); // eslint-disable-line react-hooks/exhaustive-deps

  const recent = typed.filter((l) => l.t <= pos).slice(-12);
  return <Card><Card.Content className="flex flex-col gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <I name="monitor-play" size={18}/>
      <span className="font-medium">{meta?.serverName ?? rec?.header.vmName ?? meta?.vmName ?? id}</span>
      {meta?.email && <span className="text-sm text-muted">· {meta.email}</span>}
      {rec && <span className="text-sm text-muted">· {new Date(rec.header.startedAt).toLocaleString()}</span>}
      {rec?.truncated && <StatusChip tone="warning">{t('truncated')}</StatusChip>}
      <Button className="ms-auto" size="sm" variant="tertiary" onPress={onClose}><I name="x" size={15}/>{t('closePlayer')}</Button>
    </div>
    {failed ? <p className="text-sm text-danger">{failed}</p> : !rec && <p role="status" className="text-sm text-muted">{t('loadingRecording')}</p>}
    <div className="flex flex-col gap-3 lg:flex-row">
      <div ref={box} className="aspect-video w-full overflow-hidden rounded-lg bg-black lg:flex-1"/>
      {rec?.header.input && <div className="flex w-full flex-col gap-1 lg:w-72">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted">{t('typed')}</span>
        <ol className="flex max-h-96 flex-col gap-1 overflow-auto rounded-lg bg-default p-2 font-mono text-xs">
          {!recent.length ? <li className="text-muted">{t('nothingTyped')}</li> : recent.map((l, i) => <li key={i}>
            <button type="button" className="mr-2 text-muted hover:text-accent" onClick={() => void seek(l.t)}>{clock(l.t)}</button><span className="break-all">{l.text}</span></li>)}
        </ol>
        <span className="text-xs text-muted">{t('typedCount', { n: typed.length })}</span>
      </div>}
    </div>
    {rec && <div className="flex flex-wrap items-center gap-3">
      <Button size="sm" onPress={() => (running ? halt() : pos >= total ? void reset().then(play) : play())}>
        <I name={running ? 'pause' : pos >= total && pos > 0 ? 'rotate-ccw' : 'play'} size={15}/>{running ? t('pause') : pos >= total && pos > 0 ? t('again') : t('play')}</Button>
      <Button size="sm" variant="secondary" onPress={() => { halt(); void reset(); }}><I name="skip-back" size={15}/>{t('restart')}</Button>
      <input type="range" aria-label={t('position')} className="min-w-40 flex-1 accent-[var(--accent)]" min={0} max={Math.max(total, 1)} step={250} value={Math.min(pos, total)}
        onChange={(e) => void seek(Number(e.target.value))}/>
      <span className="tabular-nums text-sm">{clock(pos)} / {clock(total)}</span>
      <SelectInput className="w-28" label={t('speed')} value={speed} onChange={(v) => setSpeed(v || '1')} options={['0.5', '1', '2', '4', '8', '16'].map((s) => ({ id: s, label: `${s}×` }))}/>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={skipIdle} onChange={(e) => setSkipIdle(e.target.checked)}/>{t('skipIdle')}</label>
    </div>}
  </Card.Content></Card>;
}
