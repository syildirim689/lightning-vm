import test from 'node:test';
import assert from 'node:assert/strict';
import { ConsoleKeys } from './console-keys.ts';

// The console as ESXi's behaves: the key of a US keyboard, with whatever Shift is down.
const row = ['`1234567890-=[]\\;\',./', '~!@#$%^&*()_+{}|:"<>?'];
function guest() {
  let out = '';
  const down = new Set<number>();
  const keys = new ConsoleKeys((k, _c, d) => {
    if (d === undefined) { type(k); return; }
    if (d) { if (!down.has(k)) { down.add(k); type(k); } } else down.delete(k);
  });
  function type(k: number) {
    if (k < 0x20 || k > 0x7e) return;
    const s = down.has(0xffe1) || down.has(0xffe2), alt = [0xfe03, 0xffea].some((x) => down.has(x));
    let c = String.fromCharCode(k).toLowerCase();
    const i = row[1].indexOf(c);
    if (i >= 0) c = row[0][i];
    const j = row[0].indexOf(c);
    out += alt ? '?ALT' : s ? (j >= 0 ? row[1][j] : c.toUpperCase()) : c;
  }
  return { keys, down, text: () => out };
}
const press = (g: ReturnType<typeof guest>, c: string) => { g.keys.key(c.charCodeAt(0), null, true); g.keys.key(c.charCodeAt(0), null, false); };
const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');

test('every printable character arrives as it is, typed by a program or pressed without Shift', () => {
  const a = guest(); for (const c of all) a.keys.key(c.charCodeAt(0), null);
  assert.equal(a.text(), all);
  const b = guest(); for (const c of all) press(b, c);
  assert.equal(b.text(), all);
  assert.deepEqual([a.down.size, b.down.size], [0, 0], 'nothing stays down');
});

test('another layout: Shift+7 is "/" on a Turkish keyboard and AltGr+Q is "@"; the modifiers are down again afterwards', () => {
  const g = guest();
  g.keys.key(0xffe1, 'ShiftLeft', true); press(g, '/'); press(g, 'A');
  assert.deepEqual([...g.down], [0xffe1]);
  g.keys.key(0xffe1, 'ShiftLeft', false);
  g.keys.key(0xfe03, 'AltRight', true); press(g, '@'); press(g, '#'); g.keys.key(0xfe03, 'AltRight', false);
  press(g, 'b');
  assert.equal(g.text(), '/A@#b');
  assert.equal(g.down.size, 0);
});

test('Caps Lock stays here, other keys and shortcuts pass, and a lost focus forgets what was down', () => {
  const sent: unknown[][] = [];
  const k = new ConsoleKeys((...a) => { sent.push(a); });
  k.key(0xffe5, 'CapsLock', true); k.key(0xffe5, 'CapsLock', false);
  assert.equal(sent.length, 0);
  k.key(0xffe3, 'ControlLeft', true); k.key(0x75, 'KeyU', true); k.key(0x75, 'KeyU', false); k.key(0xffe3, 'ControlLeft', false); k.key(0xff0d, 'Enter');
  assert.deepEqual(sent, [[0xffe3, 'ControlLeft', true], [0x75, 'KeyU', true], [0x75, 'KeyU', false], [0xffe3, 'ControlLeft', false], [0xff0d, 'Enter', undefined]]);
  const g = guest();
  g.keys.key(0xffe1, 'ShiftLeft', true); g.keys.reset(); g.down.clear(); press(g, 'x');
  assert.equal(g.text(), 'x');
});
