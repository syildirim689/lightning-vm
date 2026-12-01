// The pin an update reporter gets when the panel serves a certificate made on its own server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { pinOf, panelPin } = await import('../dist/panel-pin.js');
const { guestScript } = await import('../dist/guest-updates-script.js');
const noOpenssl = !!spawnSync('openssl', ['version']).error;

test('self-signed for this address: the pin of its key; another address, plain http or no proxy: none', { skip: noOpenssl }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'pin-'));
  const key = join(d, 'key.pem');
  const make = (name, how) => {
    execFileSync('openssl', ['req', '-x509', ...how, '-sha256', '-days', '2', '-subj', '/O=Lightning VM/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', join(d, name)], { stdio: 'ignore' });
    return new X509Certificate(readFileSync(join(d, name)));
  };
  try {
    const cert = make('a.pem', ['-newkey', 'rsa:2048', '-nodes', '-keyout', key]), renewed = make('b.pem', ['-key', key]);
    const pin = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
    assert.equal(pinOf(cert, '127.0.0.1'), pin);
    assert.equal(pinOf(renewed, '127.0.0.1'), pin, 'a renewal with the same key keeps the pin');
    assert.equal(pinOf(cert, '192.0.2.1'), null);
    const server = createServer({ key: readFileSync(key), cert: cert.toString() }, (_q, r) => r.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = { host: '127.0.0.1', port: server.address().port };
    assert.equal(await panelPin('https://127.0.0.1', at), pin);
    assert.equal(await panelPin('https://192.0.2.1', at), null);
    assert.equal(await panelPin('http://127.0.0.1', at), null);
    const none = { host: '127.0.0.1', port: 1 };
    assert.equal(await panelPin(`https://127.0.0.1:${at.port}`, none, '127.0.0.1'), pin, "behind another web server: from this server's own address");
    assert.equal(await panelPin(`https://127.0.0.1:${at.port}`, none, ''), null, 'another address is never asked');
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    assert.equal(await panelPin('https://127.0.0.1', at), null);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the reporter never calls curl past the pin', () => {
  const calls = guestScript.split('\n').filter((l) => /(^|\s)curl -/.test(l) && !l.startsWith('#') && !l.startsWith('web()'));
  assert.deepEqual(calls, []);
  assert.match(guestScript, /\| web -sS -m 60/);
});
