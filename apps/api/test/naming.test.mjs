// Server names from a pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
const { parsePattern, makeName, checkPattern, variety, slug } = await import('../dist/naming.js');

test('the pattern makes host names; the variables are folded, the random part is whole', () => {
  const p = parsePattern('{brand}-{location}-vm-[a-z0-9]{6}');
  assert.match(makeName(p, { brand: 'Vrege', location: 'İstanbul' }), /^vrege-istanbul-vm-[a-z0-9]{6}$/);
  assert.match(makeName(p, { brand: 'x'.repeat(80), location: 'y'.repeat(80) }), /^x{24}-y{24}-vm-[a-z0-9]{6}$/);
  assert.match(makeName(p, { brand: '', location: '' }), /^vm-[a-z0-9]{6}$/, 'an empty variable leaves no stray hyphens');
  assert.match(makeName(parsePattern('web\\d{4}[a-c]'), {}), /^web\d{4}[a-c]$/);
  assert.equal(variety(parsePattern('[a-f0-9]{4}')), 65536);
  assert.equal(slug('Çağrı Şİrketi', 30), 'cagri-sirketi');
});

test('what is not a pattern, makes no host name or too few of them is refused', () => {
  for (const bad of ['{nobody}-[a-z]{6}', 'A-[a-z]{6}', '(a|b)[a-z]{6}', '[z-a]{6}', '[a-9]{6}', '[a-z]{0}', '[a-z]{33}', 'a.*', '[]{6}', `${'a'.repeat(60)}[a-z0-9]{6}`]) assert.equal(checkPattern(bad), 'NAME_PATTERN_INVALID', bad);
  assert.equal(checkPattern('vm-\\d{2}'), 'NAME_PATTERN_NARROW');
  assert.equal(checkPattern('vm'), 'NAME_PATTERN_NARROW');
  assert.equal(checkPattern(''), null);
  assert.equal(checkPattern('{brand}-{location}-vm-[a-z0-9]{6}'), null);
});
