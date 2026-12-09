"use client";
import { Button, toast } from '@heroui/react';
import { I } from '../../../../../components/icon';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, useErrorText } from '../../../../../lib/api';
import { Notice, PageHeader, StatusChip } from '../../../../../components/ui';
import { ConsoleKeys } from '../../../../../lib/console-keys';
import { ConsoleSnippets } from '../../../../../components/console-snippets';

// The screen is drawn by noVNC (MPL-2.0, bundled; the VM's console endpoint speaks plain RFB). It is loaded on first use,
// in the browser only.
type Rfb = EventTarget & { scaleViewport: boolean; clipViewport: boolean; viewOnly: boolean; focusOnClick: boolean; background: string;
  disconnect: () => void; sendCtrlAltDel: () => void; sendKey: (keysym: number, code: string | null, down?: boolean) => void;
  clipboardPasteFrom: (text: string) => void; focus: () => void };
type RfbClass = new (target: HTMLElement, channel: WebSocket, options?: object) => Rfb;

type State = 'requesting' | 'connecting' | 'reconnecting' | 'connected' | 'closed' | 'error';
const gatewayUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/console/ws`;
// Close reasons the gateway sends; anything else is shown as a generic disconnect.
const knownReasons = ['CONSOLE_SESSION_INVALID', 'CONSOLE_REVOKED', 'CONSOLE_EXPIRED', 'CONSOLE_LIMIT', 'CONSOLE_UNREACHABLE',
  'CONSOLE_TLS_MISMATCH', 'CONSOLE_TICKET_REJECTED', 'CONSOLE_ENDPOINT_BLOCKED', 'CONSOLE_CLOSED', 'CONSOLE_RECORDING_FAILED'];
// A dropped link is retried (with a fresh ticket) only when it may be a passing network problem.
const retryable = (reason: string) => !reason || reason === 'CONSOLE_CLOSED' || reason === 'CONSOLE_UNREACHABLE';
const maxRetries = 3;

// X11 keysym of one character: Latin-1 is its own code, everything else is the Unicode code point plus 0x01000000.
function keysym(cp: number) {
  if (cp === 10 || cp === 13) return 0xff0d; // Return
  if (cp === 9) return 0xff09; // Tab
  if (cp < 0x20) return 0;
  if (cp < 0x7f || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return cp === 0x7f ? 0xffff : 0x01000000 + cp;
}

// Each request issues a fresh one-time console session (HttpOnly cookie, 60 s) for this VM.
const requestSession = (sessionPath: string) => apiFetch<{ vmName: string; password?: string; recorded?: { input: boolean } }>(sessionPath, { method: 'POST' });

// sessionPath: the admin route for any inventory VM, or the customer route for an owned server.
export default function ConsoleView({ sessionPath, title }: { sessionPath: string; title: string }) {
  const t = useTranslations('Console');
  const { error } = useErrorText();
  const [state, setState] = useState<State>('requesting');
  const [detail, setDetail] = useState<string>();
  const [vmName, setVmName] = useState<string>();
  const [desktop, setDesktop] = useState<string>();
  const [probe, setProbe] = useState<string>();
  // The session is recorded (logging settings); the person is told so, and whether their keystrokes are too.
  const [recorded, setRecorded] = useState<{ input: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const [fit, setFit] = useState(true);
  const [viewOnly, setViewOnly] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const rfb = useRef<Rfb>(undefined);
  const generation = useRef(0); // a newer start (or leaving the page) makes every older one stale
  const retries = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const options = useRef({ fit, viewOnly });
  options.current = { fit, viewOnly };

  const stop = useCallback(() => {
    generation.current++;
    clearTimeout(timer.current);
    const r = rfb.current;
    rfb.current = undefined;
    try { r?.disconnect(); } catch { /* already closed */ }
  }, []);

  const start = useCallback(async function run(manual: boolean) {
    stop();
    const mine = generation.current;
    const stale = () => mine !== generation.current;
    if (manual) retries.current = 0;
    setDetail(undefined);
    setState('requesting');
    try {
      const session = await requestSession(sessionPath);
      if (stale()) return;
      setVmName(session.vmName);
      setRecorded(session.recorded);
      setState(retries.current ? 'reconnecting' : 'connecting');
      const RFB = (await import('@novnc/novnc')).default as unknown as RfbClass;
      if (stale() || !box.current) return;
      // The gateway refuses a connection without a valid ticket before it is opened (HTTP 401): the socket then closes
      // with no code or reason, before any data. That is "session invalid, open it again".
      const ws = new WebSocket(gatewayUrl(), ['binary']);
      let closed: { code: number; reason: string } | undefined;
      let connected = false;
      ws.addEventListener('close', (e) => { closed = { code: e.code, reason: e.reason }; });
      const screen = new RFB(box.current, ws, session.password ? { credentials: { password: session.password } } : {});
      rfb.current = screen;
      screen.focusOnClick = true;
      // Every key, pressed or typed for the person, goes through the Shift ESXi needs (lib/console-keys.ts).
      const raw = screen.sendKey.bind(screen);
      const keys = new ConsoleKeys(raw);
      screen.sendKey = (k, c, d) => keys.key(k, c, d);
      box.current.addEventListener('focusout', () => keys.reset());
      screen.background = '#000';
      screen.scaleViewport = options.current.fit;
      screen.clipViewport = !options.current.fit;
      screen.viewOnly = options.current.viewOnly;
      const fail = (text: string) => { if (stale()) return; rfb.current = undefined; setState('error'); setDetail(text); };
      screen.addEventListener('connect', () => {
        if (stale()) return;
        connected = true;
        retries.current = 0;
        setAttempt(0);
        setState('connected');
        screen.focus();
      });
      screen.addEventListener('desktopname', (e) => { if (!stale()) setDesktop((e as CustomEvent<{ name: string }>).detail.name); });
      screen.addEventListener('credentialsrequired', () => { fail(t('credentials')); try { screen.disconnect(); } catch { /* closed */ } });
      screen.addEventListener('securityfailure', (e) => fail(t('securityFailed', { reason: (e as CustomEvent<{ reason?: string }>).detail.reason || t('unknown') })));
      screen.addEventListener('disconnect', () => {
        if (stale()) return;
        rfb.current = undefined;
        const reason = closed?.reason ?? '';
        // Never connected and no reason: the ticket was refused before the upgrade.
        const shown = knownReasons.includes(reason) ? reason : connected ? 'CONSOLE_CLOSED' : 'CONSOLE_SESSION_INVALID';
        // A link that worked and then dropped is worth another try; a refusal is not.
        if (connected && retryable(reason) && retries.current < maxRetries) {
          const n = ++retries.current;
          setAttempt(n);
          setState('reconnecting');
          setDetail(t(`reason.${shown as 'CONSOLE_CLOSED'}`));
          timer.current = setTimeout(() => void run(false), 1500 * 2 ** (n - 1));
          return;
        }
        setState('closed');
        setDetail(t(`reason.${shown as 'CONSOLE_CLOSED'}`));
      });
    } catch (e) {
      if (!stale()) { setState('error'); setDetail(error(e)); }
    }
  }, [sessionPath]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setCanFullscreen(!!document.fullscreenEnabled);
    const change = () => setFullscreen(document.fullscreenElement === shell.current);
    document.addEventListener('fullscreenchange', change);
    void start(true);
    return () => { document.removeEventListener('fullscreenchange', change); stop(); };
  }, [start, stop]);

  useEffect(() => { const r = rfb.current; if (r) { r.scaleViewport = fit; r.clipViewport = !fit; } }, [fit]);
  useEffect(() => { const r = rfb.current; if (r) r.viewOnly = viewOnly; }, [viewOnly]);

  // The guest has no clipboard agent, so text goes in as key presses, one per character.
  async function typeText(text: string) {
    const screen = rfb.current;
    if (!screen) return;
    let n = 0;
    for (const ch of text.replace(/\r\n?/g, '\n')) {
      if (rfb.current !== screen) return;
      const sym = keysym(ch.codePointAt(0)!);
      if (sym) screen.sendKey(sym, null);
      if (++n % 40 === 0) await new Promise((r) => setTimeout(r, 15)); // do not flood the link
    }
  }

  async function typeClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) { toast.warning(t('clipboardEmpty')); return; }
      rfb.current?.clipboardPasteFrom(text); // also offered as the guest's clipboard, for guests that have an agent
      await typeText(text);
      toast.success(t('clipboardTyped', { count: [...text].length }));
    } catch { toast.danger(t('clipboardDenied')); }
    rfb.current?.focus();
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void shell.current?.requestFullscreen().catch(() => toast.danger(t('fullscreenDenied')));
  }

  // Diagnostic: opens the gateway WebSocket with a fresh session and reports whether the VM's console endpoint
  // answered (network path, pinned TLS and ticket all worked), then closes.
  async function testGateway() {
    setProbe(t('probe.running'));
    try {
      setVmName((await requestSession(sessionPath)).vmName);
    } catch (e) { setProbe(error(e)); return; }
    const ws = new WebSocket(gatewayUrl(), ['binary']);
    let received = 0, opened = false;
    ws.onopen = () => { opened = true; };
    ws.onmessage = (m) => { received += typeof m.data === 'string' ? m.data.length : 1; if (received) { setProbe(t('probe.ok')); ws.close(1000); } };
    ws.onclose = (e) => { if (!received) setProbe(knownReasons.includes(e.reason) ? t(`reason.${e.reason as 'CONSOLE_CLOSED'}`) : !opened ? t('reason.CONSOLE_SESSION_INVALID') : t('probe.failed', { code: e.code })); };
  }

  const live = state === 'connected';
  const tone = live ? 'success' : state === 'error' || state === 'closed' ? 'danger' : state === 'reconnecting' ? 'warning' : 'default';
  const label = state === 'reconnecting' ? t('state.reconnecting', { n: attempt, max: maxRetries }) : t(`state.${state}`);
  const tool = (text: string, icon: string, onPress: () => void, extra?: { pressed?: boolean; disabled?: boolean; primary?: boolean }) =>
    <Button size="sm" variant={extra?.primary ? 'primary' : extra?.pressed ? 'tertiary' : 'secondary'} aria-label={text} aria-pressed={extra?.pressed}
      isDisabled={extra?.disabled} onPress={onPress}><I name={icon} size={16}/><span className="hidden lg:inline">{text}</span></Button>;

  return <div className="flex flex-col gap-4">
    <PageHeader title={t('title', { name: vmName ?? title })}/>
    <Notice tone="warning">{t('osLogin')}</Notice>
    {recorded && <Notice tone="accent" title={t('recordedTitle')}>{t(recorded.input ? 'recordedInput' : 'recordedScreen')}</Notice>}
    <div ref={shell} className={fullscreen ? 'flex h-dvh flex-col gap-2 bg-background p-2' : 'flex flex-col gap-2'}>
      <div role="toolbar" aria-label={t('toolbar')} className="flex flex-wrap items-center gap-2">
        <StatusChip tone={tone}><span role="status">{label}</span></StatusChip>
        {live && desktop && <span className="max-w-48 truncate text-sm text-muted" title={desktop}>{desktop}</span>}
        <div className="ms-auto flex flex-wrap items-center gap-2">
          {tool(t('cad'), 'keyboard', () => { rfb.current?.sendCtrlAltDel(); rfb.current?.focus(); }, { disabled: !live || viewOnly })}
          {tool(t('clipboard'), 'clipboard-paste', () => void typeClipboard(), { disabled: !live || viewOnly })}
          {tool(fit ? t('actualSize') : t('fitWindow'), fit ? 'scan' : 'monitor', () => setFit(!fit), { disabled: !live })}
          {tool(t('viewOnly'), 'eye', () => setViewOnly(!viewOnly), { pressed: viewOnly, disabled: !live })}
          {canFullscreen && tool(fullscreen ? t('exitFullscreen') : t('fullscreen'), fullscreen ? 'minimize' : 'maximize', toggleFullscreen)}
          {tool(t('reconnect'), 'refresh-cw', () => void start(true), { primary: state === 'closed' || state === 'error' })}
          {tool(t('probe.button'), 'activity', () => void testGateway())}
        </div>
      </div>
      <div className={`relative overflow-hidden rounded-[var(--radius)] border border-border bg-black ${fullscreen ? 'min-h-0 flex-1' : 'h-[min(70dvh,56rem)] min-h-72'}`}>
        <div ref={box} role="group" aria-label={t('screen')} className="size-full"/>
        {!live && <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70 p-4 text-center text-sm text-white">
          <p>{label}</p>
          {detail && <p className="max-w-xl text-white/80">{detail}</p>}
          {(state === 'closed' || state === 'error') && <Button size="sm" onPress={() => void start(true)}><I name="refresh-cw" size={16}/>{t('reconnect')}</Button>}
        </div>}
      </div>
      {probe && <p aria-live="polite" className="text-sm font-medium">{probe}</p>}
    </div>
    <ConsoleSnippets ready={live && !viewOnly} send={(text) => void typeText(text)}/>
  </div>;
}
