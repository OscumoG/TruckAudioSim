import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStore, defaultLayout } from '../src/shared/layout.js';
import { resolvePlaying, restoreManualSelection, holdManualSelection, adoptVehicle, rememberVehicle, presetOptions } from '../src/shared/presets.js';

const A = { key: 'vehicle.a', game: 'ats', brand: 'a', name: 'A', variant: '2.1', plate: 'A-1' };
const B = { key: 'vehicle.b', game: 'ats', brand: 'b', name: 'B', variant: '3.2', plate: 'B-1' };
const store = normalizeStore({
  version: 3,
  presets: { 'p.1': defaultLayout(), 'p.2': { ...defaultLayout(), name: 'A' }, 'p.3': { ...defaultLayout(), name: 'B' } },
  assignments: { all: 'p.1', [A.key]: 'p.2', [B.key]: 'p.3' },
});
const AUTO = { mode: 'auto' };

test('manual holds the exact profile across first connection, vehicle/chassis/plate changes and disconnect', () => {
  let selection = restoreManualSelection(store, 'p.2');
  for (const truck of [null, A, { ...A, variant: '3.2', plate: 'A-2' }, B, null]) {
    selection = holdManualSelection(store, selection, truck, 'p.2');
    assert.equal(resolvePlaying(store, selection, truck).key, 'p.2');
  }
  assert.equal(resolvePlaying(store, AUTO, A).key, 'p.2');
  assert.equal(resolvePlaying(store, AUTO, B).key, 'p.3');
});

test('manual pins the prior preset when telemetry changes an inherited scope', () => {
  const scope = { mode: 'scope', scope: 'vehicle.new' };
  const nextTruck = { ...A, key: scope.scope, name: 'New' };
  const prior = resolvePlaying(store, scope, null).key;
  const learned = adoptVehicle(rememberVehicle(store, nextTruck), nextTruck);
  assert.notEqual(resolvePlaying(learned, scope, nextTruck).key, prior);
  const held = holdManualSelection(learned, scope, nextTruck, prior);
  assert.deepEqual(held, { mode: 'truck', key: prior });
  assert.equal(resolvePlaying(learned, held, nextTruck).key, prior);
});

test('manual restores a shared file, and falls back to all vehicles for a missing preset', () => {
  const key = 'file:default/cab.json';
  const withFile = { ...store, collection: { [key]: { key, layout: defaultLayout() } } };
  assert.deepEqual(restoreManualSelection(withFile, key), { mode: 'truck', key });
  assert.deepEqual(restoreManualSelection(store, key), { mode: 'truck', key: 'p.1' });
  const held = holdManualSelection(store, AUTO, B, 'p.2');
  assert.deepEqual(held, { mode: 'truck', key: 'p.2' });
  assert.ok(presetOptions(store, null, restoreManualSelection(store, null)).some((p) => p.value === 'truck:p.1'));
});
