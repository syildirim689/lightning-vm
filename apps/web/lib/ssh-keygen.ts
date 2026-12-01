// SSH key pairs made in the browser (WebCrypto): the private key is handed to the person as a file and never leaves the
// page otherwise. Ed25519, or ECDSA P-256 in a browser without it; both in OpenSSH's own format, as ssh-keygen writes.
const utf8 = (s: string) => new TextEncoder().encode(s);
function join(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const u32 = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const field = (b: Uint8Array) => join(u32(b.length), b);
const text = (s: string) => field(utf8(s));
// A positive number as SSH writes it: no leading zeros, but one where the top bit would make it negative.
function mpint(b: Uint8Array) {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const n = b.slice(i);
  return field(n[0] & 128 ? join(new Uint8Array([0]), n) : n);
}
const b64 = (b: Uint8Array) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join(''));
const fromUrl = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export type KeyPair = { publicKey: string; privateKey: string };

// The unencrypted openssh-key-v1 container.
function container(type: string, pub: Uint8Array, secret: Uint8Array, comment: string): KeyPair {
  const check = crypto.getRandomValues(new Uint8Array(4));
  const inner = join(check, check, text(type), secret, text(comment));
  const pad = Uint8Array.from({ length: (8 - (inner.length % 8)) % 8 }, (_, i) => i + 1);
  const file = join(utf8('openssh-key-v1\0'), text('none'), text('none'), field(new Uint8Array()), u32(1), field(pub), field(join(inner, pad)));
  return { publicKey: `${type} ${b64(pub)} ${comment}`, privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64(file).replace(/.{1,70}/g, '$&\n')}-----END OPENSSH PRIVATE KEY-----\n` };
}

export async function generateSshKey(comment: string, only?: 'ed25519' | 'ecdsa'): Promise<KeyPair> {
  const name = comment.replace(/[^A-Za-z0-9@._-]+/g, '-').slice(0, 60) || 'lightning';
  if (only !== 'ecdsa') {
    const pair = await (crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>).catch((e) => { if (only) throw e; return null; });
    if (pair) {
      const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
      const pub = fromUrl(jwk.x!), seed = fromUrl(jwk.d!);
      return container('ssh-ed25519', join(text('ssh-ed25519'), field(pub)), join(field(pub), field(join(seed, pub))), name);
    }
  }
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const point = join(new Uint8Array([4]), fromUrl(jwk.x!), fromUrl(jwk.y!));
  const type = 'ecdsa-sha2-nistp256', curve = text('nistp256');
  return container(type, join(text(type), curve, field(point)), join(curve, field(point), mpint(fromUrl(jwk.d!))), name);
}

export function downloadText(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
