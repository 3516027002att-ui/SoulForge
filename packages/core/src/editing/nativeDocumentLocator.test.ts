import assert from 'node:assert/strict';
import test from 'node:test';
import type { BridgeDocumentLocatorLayerDto, BridgeDocumentLocatorValue } from '@soulforge/shared';
import { buildNativeDocumentLocator } from './nativeDocumentLocator.js';

const HASH = 'aa'.repeat(32);
const layer = (
  layerIndex: number,
  parentLayerIndex: number | null,
  formatId: string,
  slot: number | null = null,
): BridgeDocumentLocatorLayerDto & { parentLayerIndex: number | null } => {
  const stableEntryId = slot === null ? null : `bnd4:${slot}:aabb`;
  return {
    layerIndex, parentLayerIndex, formatId, confirmedBy: 'bridge', childStableId: stableEntryId,
    entry: stableEntryId !== null && slot !== null ? {
      stableEntryId, entryIndex: slot, entryName: 'same.bin', expectedEntryHash: HASH,
    } : null,
  };
};

const value = (layers: BridgeDocumentLocatorValue['layers'], leafFormatId = 'param'): BridgeDocumentLocatorValue => ({
  outerResourceId: 'resource:same-digest-prefix', outerByteLength: 100, outerHash: HASH,
  containerRole: 'gameparam-binder', layers, leafFormatId, probeStatus: 'confirmed',
  reasonCode: null, confirmedStackIds: [],
});

function open(bridgeValue: BridgeDocumentLocatorValue, outerSourceUri = 'sf-file://one'):
  Extract<ReturnType<typeof buildNativeDocumentLocator>, { kind: 'confirmed' }>['locator'] {
  const result = buildNativeDocumentLocator({
    outerResourceId: bridgeValue.outerResourceId, outerSourceUri, sourceVariant: 'overlay',
    expectedOuterRevision: 'rev-1', bridgeValue,
  });
  if (result.kind !== 'confirmed') assert.fail(`expected confirmed, got ${result.kind}`);
  return result.locator;
}

test('a binder index greater than the child indices still owns both physical slots', () => {
  const locator = open(value([layer(0, null, 'dcx-dflt'), layer(3, 0, 'bnd4'),
    layer(1, 3, 'param', 0), layer(2, 3, 'unknown', 1)]));
  assert.deepEqual(locator.layers.flatMap(l => l.entry ? [[l.entry.entryIndex, l.entry.parentLayerIndex]] : []),
    [[0, 3], [1, 3]]);
  assert.equal(locator.leafDocumentStableId, 'bnd4-root');
});

test('a binder directory cannot turn its last confirmed child into the selected document', () => {
  const locator = open(value([layer(2, null, 'bnd4'), layer(0, 2, 'param', 0), layer(1, 2, 'param', 1)]));
  assert.equal(locator.leafDocumentStableId, 'bnd4-root');
});

test('the same bytes in two different resources cannot reuse one open handle', () => {
  const fixture = value([layer(0, null, 'param')]);
  assert.notEqual(open(fixture, 'sf-file://map-first').locatorId, open(fixture, 'sf-file://map-second').locatorId);
});

test('a slot whose parent is not its binder is not a confirmed physical target', () => {
  const result = buildNativeDocumentLocator({
    outerResourceId: 'resource:example', outerSourceUri: 'sf-file://one', sourceVariant: 'overlay',
    expectedOuterRevision: 'rev-1',
    bridgeValue: value([layer(0, null, 'dcx-dflt'), layer(3, 0, 'bnd4'), layer(1, 0, 'param', 0)]),
  });
  assert.equal(result.kind, 'unsupported');
});

test('a compression layer and its single loose leaf have separate identities', () => {
  const locator = open(value([layer(0, null, 'dcx-dflt'), layer(1, 0, 'param')]));
  assert.deepEqual(locator.layers.map(l => l.layerIndex), [0, 1]);
  assert.equal(locator.leafDocumentStableId, 'loose:param');
});
