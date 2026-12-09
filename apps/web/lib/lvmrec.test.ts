// Console recordings (run with: node --test lib/*.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { inputEvents, parseRecording, typedLines } from './lvmrec.ts';

function rec(frames: [string, number, number[]][], cut = 0) {
  const head = new TextEncoder().encode('LVMREC1\n' + JSON.stringify({ v: 1, id: 'x', vm: 'vm-1', vmName: 'web', input: true }) + '\n');
  const parts: number[] = [...head];
  for (const [dir, t, data] of frames) {
    const h = new Uint8Array(10); const v = new DataView(h.buffer);
    h[0] = dir.charCodeAt(0); v.setUint32(1, t); h[5] = 2; v.setUint32(6, data.length);
    parts.push(...h, ...data);
  }
  return new Uint8Array(cut ? parts.slice(0, -cut) : parts);
}
const key = (sym: number, down = true) => { const b = new Uint8Array(8); const v = new DataView(b.buffer); b[0] = 4; b[1] = down ? 1 : 0; v.setUint32(4, sym); return [...b]; };

test('reads the header and the frames; a cut-off record at the end is left out', () => {
    const r = parseRecording(rec([['S', 0, [82, 70, 66]], ['C', 5, [1]], ['S', 9, [1, 2, 3, 4]]], 2));
    assert.equal(r.header.vmName, 'web');
    assert.deepEqual(r.frames.map((f) => [f.fromVm, f.t, f.data.length]), [[true, 0, 3], [false, 5, 1]]);
    assert.equal(r.truncated, true);
    assert.throws(() => parseRecording(new TextEncoder().encode('nope')), /NOT_A_RECORDING/);
  });

test('turns key and mouse messages into what was typed and clicked', () => {
    const { frames } = parseRecording(rec([
      ['C', 0, [0x52, 0x46, 0x42]], // handshake: skipped
      ['C', 100, [...key(0x6c), ...key(0x6c, false), ...key(0x73)]],
      ['C', 200, [...key(0xffe3), ...key(0x63), ...key(0xffe3, false)]],
      ['C', 300, key(0xff0d)],
      ['C', 5000, [5, 1, 0, 10, 0, 20]],
      ['S', 5100, key(0x61)], // from the VM: not input
    ]));
    const ev = inputEvents(frames);
    assert.deepEqual(ev.map((e) => e.text), ['l', 's', '[Ctrl+c]', '[⏎]', 'L@10,20']);
    assert.deepEqual(typedLines(ev).map((l) => l.text), ['ls[Ctrl+c][⏎]', '🖱 L@10,20']);
  });
