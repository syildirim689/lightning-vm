// Private-network mode (install.sh lan) serves a certificate made on the panel's own server, which no other machine
// trusts. The update reporter gets the SHA-256 of that certificate's public key and accepts the panel only with it
// (curl --pinnedpubkey); install.sh keeps the key when it renews the certificate. Asked from the proxy on the internal
// network, so it is always the key in use.
import { createHash, X509Certificate } from 'node:crypto';
import { connect } from 'node:tls';

// The pin of a self-signed certificate that is for this host; null for any other (it needs no pin, or is not the panel's).
export function pinOf(cert: X509Certificate, host: string): string | null {
  if (cert.issuer !== cert.subject || !cert.verify(cert.publicKey)) return null;
  if (!cert.checkIP(host) && !cert.checkHost(host)) return null;
  return createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
}

export function panelPin(origin: string, proxy = { host: 'proxy', port: 443 }): Promise<string | null> {
  const url = new URL(origin);
  if (url.protocol !== 'https:') return Promise.resolve(null);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    // Nothing is sent: only the certificate is read, and it is judged by pinOf.
    const s = connect({ ...proxy, rejectUnauthorized: false, servername: /^[\d.]+$|:/.test(host) ? '' : host });
    const end = (pin: string | null) => { clearTimeout(timer); s.destroy(); resolve(pin); };
    const timer = setTimeout(() => end(null), 3000);
    s.on('error', () => end(null));
    s.on('secureConnect', () => { try { const c = s.getPeerX509Certificate(); end(c ? pinOf(c, host) : null); } catch { end(null); } });
  });
}
