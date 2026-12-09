// What the activity log keeps of a request's input (request-log.ts): readable, with every secret masked.
// Field names whose value is never written: passwords, keys, tokens, codes, card and bank numbers, certificates.
const secretName = /pass(word|phrase)?|secret|token|api.?key|private.?key|^key$|keyPem|pem$|otp|^code$|totp|cvc|cvv|card.?number|iban|credential|cookie|authorization|signature|ticket|seed|salt|^hash$/i;
const maxText = 300;

// The input as it can be read later: secrets masked, long texts cut, deep or wide structures shortened.
export const maxDetails = 8000;
export function maskInput(v: unknown, depth = 0, name = ''): unknown {
  if (name && secretName.test(name)) return v === null || v === undefined || v === '' ? v : '***';
  if (typeof v === 'string') {
    // A PEM block or an SSH key pasted into a field of any name.
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|^ssh-(rsa|ed25519|dss) |^ecdsa-sha2-/.test(v)) return '***';
    return v.length > maxText ? `${v.slice(0, maxText)}… (${v.length})` : v;
  }
  if (v === null || typeof v !== 'object') return v;
  if (depth >= 4) return Array.isArray(v) ? `[${v.length}]` : '{…}';
  if (Array.isArray(v)) return [...v.slice(0, 20).map((x) => maskInput(x, depth + 1)), ...(v.length > 20 ? [`… +${v.length - 20}`] : [])];
  const entries = Object.entries(v as Record<string, unknown>);
  return Object.fromEntries([...entries.slice(0, 50).map(([k, x]) => [k, maskInput(x, depth + 1, k)]), ...(entries.length > 50 ? [['…', `+${entries.length - 50}`]] : [])]);
}

