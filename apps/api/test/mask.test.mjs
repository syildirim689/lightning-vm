import test from 'node:test';
import assert from 'node:assert/strict';
const { maskInput } = await import('../dist/mask.js');

test('secrets are masked by name and by shape; the rest stays readable', () => {
  const out = maskInput({ name: 'web-1', password: 'hunter2', apiKey: 'k', nested: { clientSecret: 's', token: '', code: '123456' },
    note: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', sshKey: 'ssh-ed25519 AAAA', cpu: 4, tags: ['a', 'b'] });
  assert.deepEqual(out, { name: 'web-1', password: '***', apiKey: '***', nested: { clientSecret: '***', token: '', code: '***' },
    note: '***', sshKey: '***', cpu: 4, tags: ['a', 'b'] });
});

test('long texts, wide and deep input are shortened', () => {
  const out = maskInput({ text: 'x'.repeat(400), list: Array.from({ length: 25 }, (_, i) => i), a: { b: { c: { d: { e: 1 } } } } });
  assert.match(out.text, /… \(400\)$/);
  assert.equal(out.list.length, 21);
  assert.equal(out.a.b.c.d, '{…}');
});
