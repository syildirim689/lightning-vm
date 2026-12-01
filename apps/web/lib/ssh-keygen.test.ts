import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { generateSshKey } from './ssh-keygen.ts';

// Reads what generateSshKey wrote the way OpenSSH does.
function reader(b: Buffer) {
  let at = 0;
  const bytes = (n: number) => { assert.ok(at + n <= b.length, 'cut off'); at += n; return b.subarray(at - n, at); };
  return { bytes, u32: () => bytes(4).readUInt32BE(), field: () => bytes(b.subarray(at, at + 4).readUInt32BE() + 4).subarray(4), rest: () => b.subarray(at) };
}
const sshKeyPattern = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) ([A-Za-z0-9+/]+={0,2})( [^\r\n]{0,200})?$/; // the API's (smart-rules.ts)
const url = (b: Buffer) => b.toString('base64url');

for (const kind of ['ed25519', 'ecdsa'] as const) test(`${kind}: the private file holds the public key's other half, in OpenSSH's format`, async () => {
  for (let i = 0; i < 40; i++) { // often enough for numbers with leading zeros or the top bit set
    const { publicKey, privateKey } = await generateSshKey('web 1 çok', kind);
    assert.match(publicKey, sshKeyPattern);
    assert.ok(publicKey.endsWith(' web-1-ok'), publicKey);
    assert.ok(privateKey.split('\n').every((l) => l.length <= 70));
    const r = reader(Buffer.from(privateKey.replace(/-----.*-----|\n/g, ''), 'base64'));
    assert.equal(r.bytes(15).toString(), 'openssh-key-v1\0');
    assert.deepEqual([r.field().toString(), r.field().toString(), r.field().length, r.u32()], ['none', 'none', 0, 1]);
    const pub = r.field();
    assert.equal(pub.toString('base64'), publicKey.split(' ')[1]);
    const body = r.field();
    assert.equal(r.rest().length, 0);
    assert.equal(body.length % 8, 0);
    const s = reader(body);
    assert.equal(s.u32(), s.u32(), 'the two check numbers agree');
    const type = s.field().toString();
    const p = reader(pub);
    assert.equal(p.field().toString(), type);
    let jwk;
    if (kind === 'ed25519') {
      const x = p.field();
      assert.deepEqual(s.field(), x);
      const both = s.field();
      assert.deepEqual([both.length, both.subarray(32)], [64, x]);
      jwk = { kty: 'OKP', crv: 'Ed25519', x: url(x), d: url(both.subarray(0, 32)) };
    } else {
      assert.equal(p.field().toString(), 'nistp256');
      const q = p.field();
      assert.equal(s.field().toString(), 'nistp256');
      assert.deepEqual(s.field(), q);
      const d = s.field();
      assert.ok(!(d[0] & 128), 'not negative');
      assert.ok(d[0] !== 0 || d[1] & 128, 'no needless zero');
      const full = Buffer.concat([Buffer.alloc(33), d]).subarray(-32);
      jwk = { kty: 'EC', crv: 'P-256', x: url(q.subarray(1, 33)), y: url(q.subarray(33)), d: url(full) };
    }
    assert.equal(s.field().toString(), 'web-1-ok');
    assert.deepEqual([...s.rest()], [...s.rest()].map((_, n) => n + 1), 'the padding');
    const key = createPrivateKey({ key: jwk, format: 'jwk' });
    const algo = kind === 'ed25519' ? null : 'sha256';
    assert.ok(verify(algo, Buffer.from('x'), createPublicKey(key), sign(algo, Buffer.from('x'), key)));
  }
});
