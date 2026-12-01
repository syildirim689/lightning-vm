// The name a VM is shown under in vSphere.
import test from 'node:test';
import assert from 'node:assert/strict';
import './harness.mjs';
const { vmLabelOf } = await import('../operations.mjs');
const s = { id: '22222222-2222-4222-8222-222222222222', name: 'acme-istanbul-vm-a1b2c3' };

test('the template is filled in; what no VM may be called gives none', () => {
  assert.equal(vmLabelOf('{name}', s), 'acme-istanbul-vm-a1b2c3');
  assert.equal(vmLabelOf('Prod {name}_{id}', s), 'Prod-acme-istanbul-vm-a1b2c3_22222222');
  assert.equal(vmLabelOf('', s), null);
  assert.equal(vmLabelOf('{name}', { ...s, name: 'lvm-x' }), null, 'never a managed name');
  assert.equal(vmLabelOf('../{name}/x', { ...s, name: 'a' }), 'a-x');
  assert.ok(vmLabelOf('{name}', { ...s, name: 'a'.repeat(200) }).length <= 70);
});
