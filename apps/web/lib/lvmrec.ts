// A recorded console session (services/console/recorder.go): "LVMREC1\n", a JSON header line, then records of
// direction ('S' from the VM, 'C' from the browser), milliseconds since the start, frame type, length and bytes.
export type RecHeader = { v: number; id: string; vm: string; vmName: string; userId: string; connectionId: string; startedAt: string; input: boolean; subprotocol: string };
export type RecFrame = { fromVm: boolean; t: number; data: Uint8Array };
export type InputEvent = { t: number; kind: 'key' | 'click' | 'paste'; text: string };

const magic = 'LVMREC1\n';

export function parseRecording(buf: Uint8Array): { header: RecHeader; frames: RecFrame[]; truncated: boolean } {
  if (new TextDecoder().decode(buf.subarray(0, magic.length)) !== magic) throw new Error('NOT_A_RECORDING');
  const nl = buf.indexOf(10, magic.length);
  if (nl < 0) throw new Error('NOT_A_RECORDING');
  const header = JSON.parse(new TextDecoder().decode(buf.subarray(magic.length, nl))) as RecHeader;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const frames: RecFrame[] = [];
  let i = nl + 1;
  // A session cut off mid-write (the gateway stopped) ends with a part of a record: what is whole is played.
  let truncated = false;
  while (i < buf.length) {
    if (i + 10 > buf.length) { truncated = true; break; }
    const len = view.getUint32(i + 6);
    if (i + 10 + len > buf.length) { truncated = true; break; }
    frames.push({ fromVm: buf[i] === 0x53, t: view.getUint32(i + 1), data: buf.subarray(i + 10, i + 10 + len) });
    i += 10 + len;
  }
  return { header, frames, truncated };
}

// Names of the keys that are not a character (X11 keysyms).
const named: Record<number, string> = { 0xff0d: '⏎', 0xff09: '⇥', 0xff08: '⌫', 0xff1b: 'Esc', 0xffff: 'Del', 0xff51: '←', 0xff52: '↑', 0xff53: '→', 0xff54: '↓',
  0xff50: 'Home', 0xff57: 'End', 0xff55: 'PgUp', 0xff56: 'PgDn', 0xff63: 'Ins' };
const modifiers = new Set([0xffe1, 0xffe2, 0xffe3, 0xffe4, 0xffe9, 0xffea, 0xffeb, 0xffec, 0xffe7, 0xffe8, 0xfe03]);
const modName: Record<number, string> = { 0xffe3: 'Ctrl', 0xffe4: 'Ctrl', 0xffe9: 'Alt', 0xffea: 'Alt', 0xfe03: 'AltGr', 0xffeb: 'Win', 0xffec: 'Win' };

function keyText(sym: number) {
  if (named[sym]) return `[${named[sym]}]`;
  if (sym >= 0xffbe && sym <= 0xffc9) return `[F${sym - 0xffbe + 1}]`;
  if (sym >= 0x20 && sym <= 0xff) return String.fromCharCode(sym);
  if (sym >= 0x01000100 && sym <= 0x0110ffff) return String.fromCodePoint(sym - 0x01000000);
  return `[0x${sym.toString(16)}]`;
}

// What the person did, from the browser's RFB messages (only in recordings that kept the input): the keys pressed
// (with Ctrl/Alt), mouse clicks and pasted text. Frames that are not whole client messages (the handshake) are skipped.
export function inputEvents(frames: RecFrame[]): InputEvent[] {
  const out: InputEvent[] = [];
  const held = new Set<number>();
  let buttons = 0;
  for (const f of frames) {
    if (f.fromVm) continue;
    const d = f.data;
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const parsed: InputEvent[] = [];
    let i = 0, ok = true;
    while (i < d.length && ok) {
      const type = d[i];
      if (type === 4 && i + 8 <= d.length) {
        const down = d[i + 1] === 1, sym = v.getUint32(i + 4);
        if (modifiers.has(sym)) { if (down) held.add(sym); else held.delete(sym); }
        else if (down) {
          const mods = [...new Set([...held].map((m) => modName[m]).filter(Boolean))];
          const k = keyText(sym);
          parsed.push({ t: f.t, kind: 'key', text: mods.length ? `[${mods.join('+')}+${k.replace(/^\[|\]$/g, '')}]` : k });
        }
        i += 8;
      } else if (type === 5 && i + 6 <= d.length) {
        const mask = d[i + 1];
        const pressed = mask & ~buttons & 0x07;
        if (pressed) parsed.push({ t: f.t, kind: 'click', text: `${pressed & 1 ? 'L' : pressed & 4 ? 'R' : 'M'}@${v.getUint16(i + 2)},${v.getUint16(i + 4)}` });
        buttons = mask;
        i += 6;
      } else if (type === 6 && i + 8 <= d.length) {
        const len = v.getUint32(i + 4);
        if (i + 8 + len > d.length) { ok = false; break; }
        parsed.push({ t: f.t, kind: 'paste', text: new TextDecoder('latin1').decode(d.subarray(i + 8, i + 8 + len)) });
        i += 8 + len;
      } else if (type === 3 && i + 10 <= d.length) i += 10;
      else if (type === 0 && i + 20 <= d.length) i += 20;
      else if (type === 2 && i + 4 <= d.length) { const n = v.getUint16(i + 2); if (i + 4 + n * 4 > d.length) ok = false; else i += 4 + n * 4; }
      else ok = false;
    }
    if (ok) out.push(...parsed);
  }
  return out;
}

// Typed keys of one stretch joined into readable lines: characters run together, a pause, Enter or a click starts a new one.
export function typedLines(events: InputEvent[], gapMs = 2000) {
  const lines: { t: number; text: string }[] = [];
  let last = -Infinity;
  for (const e of events) {
    const cur = lines[lines.length - 1];
    if (e.kind === 'key' && cur && e.t - last < gapMs && !cur.text.endsWith('[⏎]')) cur.text += e.text;
    else lines.push({ t: e.t, text: e.kind === 'click' ? `🖱 ${e.text}` : e.kind === 'paste' ? `📋 ${e.text}` : e.text });
    last = e.t;
  }
  return lines;
}
