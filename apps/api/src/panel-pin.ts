// Private-network mode (install.sh lan) serves a certificate made on the panel's own server, which no other machine
// trusts. The update reporter gets the SHA-256 of that certificate's public key and accepts the panel only with it
// (curl --pinnedpubkey); install.sh keeps the key when it renews the certificate. It is asked from the proxy on the
// internal network or, behind another web server, from the panel's address when install.sh found that to be this
// server's own (settings.json ownAddress). Never over a network, where someone in between could answer.
import { createHash, X509Certificate } from 'node:crypto';
import { connect } from 'node:tls';
import { settings } from './maintenance';

// The pin of a self-signed certificate that is for this host; null for any other (it needs no pin, or is not the panel's).
export function pinOf(cert: X509Certificate, host: string): string | null {
  if (cert.issuer !== cert.subject || !cert.verify(cert.publicKey)) return null;
  if (!cert.checkIP(host) && !cert.checkHost(host)) return null;
  return createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
}

type At = { host: string; port: number };
export async function panelPin(origin: string, proxy: At = { host: 'proxy', port: 443 }, own = settings().ownAddress): Promise<string | null> {
  const url = new URL(origin);
  return await ask(origin, proxy) ?? (own && url.hostname === own ? ask(origin, { host: own, port: Number(url.port) || 443 }) : null);
}

function ask(origin: string, at: At): Promise<string | null> {
  const url = new URL(origin);
  if (url.protocol !== 'https:') return Promise.resolve(null);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    // Nothing is sent: only the certificate is read, and it is judged by pinOf.
    const s = connect({ ...at, rejectUnauthorized: false, servername: /^[\d.]+$|:/.test(host) ? '' : host });
    const end = (pin: string | null) => { clearTimeout(timer); s.destroy(); resolve(pin); };
    const timer = setTimeout(() => end(null), 3000);
    s.on('error', () => end(null));
    s.on('secureConnect', () => { try { const c = s.getPeerX509Certificate(); end(c ? pinOf(c, host) : null); } catch { end(null); } });
  });
}
