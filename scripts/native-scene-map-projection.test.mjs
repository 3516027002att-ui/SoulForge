import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNativeMapPlacement, getNativeMapRevision, selectNativeMapAsset } from '../apps/desktop/src/main/nativeSceneMapProjection.ts';

import { decodeNativeSceneRequest } from '../packages/shared/src/native-scene-protocol.ts';

test('desktop exchange accepts bounded map bits without granting path, mount or writer authority', () => {
  const source = { resource: 'file://map/MapStudio/m10_00_00_00.msb.dcx', layer: 'base', revision: 'a'.repeat(64) };
  const key = { family: 'region', offset: '9007199254740993' };
  const change = { key, field: 'position-z', before: 0x80000000, after: 0 };
  const draft = { kind: 'soulforge-map-draft', schema: 1, source, changes: [change] };
  const request = { kind: 'map-draft-review', lease: 'one', stamp: { scene: '2', serial: '1' }, draft };
  assert.deepEqual(decodeNativeSceneRequest(request), request);
  assert.deepEqual(decodeNativeSceneRequest({ ...request, kind: 'map-draft-apply' }), { ...request, kind: 'map-draft-apply' });
  for (const invalid of [
    { ...draft, source: { ...source, mount: 'different-session' } },
    { ...draft, source: { ...source, outerRevision: 'wrong' } },
    { ...draft, source: { ...source, resource: 'file:///absolute/map.msb' } },
    { ...draft, source: { ...source, resource: 'file://map/%2e%2e/other.msb' } },
    { ...draft, source: { ...source, resource: 'file://C:/map.msb' } },
    { ...draft, output: 'another-file' }, { ...draft, schema: 2 }, { ...draft, changes: [] },
    { ...draft, changes: [change, change] },
    { ...draft, changes: [{ ...change, key: { ...key, family: 'model' } }] },
    { ...draft, changes: [{ ...change, key: { ...key, offset: '18446744073709551616' } }] },
    { ...draft, changes: [{ ...change, after: -1 }] },
    { ...draft, changes: [{ ...change, after: 1.25 }] },
    { ...draft, changes: [{ ...change, after: 0x7fc00000 }] },
    { ...draft, changes: [{ ...change, after: 0x80000000 }] },
    { ...draft, changes: Array.from({ length: 4097 }, (_, i) => ({ ...change, key: { ...key, offset: String(i + 1) } })) },
  ]) assert.throws(() => decodeNativeSceneRequest({ ...request, draft: invalid }));
});

const exact = (offset, x) => ({
  nativeOffset: offset, name: 'same', positionEvidence: true, posX: x, posY: 0, posZ: -0,
  rotX: 0, rotY: 90, rotZ: 0, scaleX: 1, scaleY: 2, scaleZ: -1,
});
const build = (parts, regions = [], counts = {}) => buildNativeMapPlacement({
  mount: 'mount1', resource: 'map-01', layer: 'overlay',
  response: { ok: true, data: { sourceHash: 'aa'.repeat(32), partCount: parts.length,
    regionCount: regions.length, parts, regions, ...counts } },
});

test('map placement binds actual original offsets, not labels or projected order', () => {
  const projection = build([exact(512, 1), exact(256, 2)], [exact(256, 3)]);
  assert.deepEqual(projection.rows.map(row => [row.key.family, row.key.offset, row.position[0]]),
    [['part','512',1],['part','256',2],['region','256',3]]);
  assert.deepEqual(projection.rows[0].scale, [1, 2, -1]);
  assert.equal(Object.is(projection.rows[0].position[2], -0), true);
  assert.equal(projection.rows[2].scale, undefined);
  assert.equal(projection.source.outerRevision, undefined);
});

test('missing values, repeated physical slots and missing pages are kept out of the editable projection', () => {
  const projection = build([
    exact(512, 1),
    { ...exact(256, 0), positionEvidence: false },
    exact(512, 2),
    exact(768, 5),
  ], [], { partCount: 6 });
  assert.deepEqual(projection.rows.map(row => row.key.offset), ['768']);
  assert.equal(projection.omitted, 5);
});

test('map geometry follows the native model index to a unique physical model slot, not a string label', () => {
  const models = [{ nativeOffset: 1024, name: 'm000147', typeId: 0 }, { nativeOffset: 2048, name: 'm000948', typeId: 0 }];
  const parts = [
    { ...exact(512, 1), modelIndex: 1, typeId: 0 },
    { ...exact(256, 2), modelIndex: 0, typeId: 0 },
    { ...exact(768, 3), modelIndex: 2, typeId: 0 },
    { ...exact(128, 3), modelIndex: 1, typeId: 2 },
    { ...exact(192, 3), modelIndex: 0, typeId: 0, rotY: undefined },
  ];
  const projection = build(parts, [], { models, modelCount: 2 });
  assert.deepEqual([...projection.mapModels], [
    ['512', { modelName: 'm000948', modelOffset: '2048' }],
    ['256', { modelName: 'm000147', modelOffset: '1024' }],
  ]);
  assert.equal(build(parts, [], { models, modelCount: 3 }).mapModels, undefined);
  const sameSlot = [{ ...models[0], nativeOffset: 2048 }, models[1]];
  assert.equal(build(parts, [], { models: sameSlot, modelCount: 2 }).mapModels, undefined);
});

test('exact map assets do not follow labels, foreign folders or ambiguous loose/binder copies', () => {
  const overlay = { relativePath: 'map/m10_00_00_00/m10_00_00_00_000010.mapbnd.dcx', origin: 'overlay' };
  const base = { ...overlay, origin: 'base' };
  const loose = { ...overlay, relativePath: overlay.relativePath.replace('.mapbnd.dcx', '.flver') };
  const other = { ...overlay, relativePath: overlay.relativePath.replace('/m10_', '/m11_') };
  const near = { ...overlay, relativePath: overlay.relativePath.replace('_000010.', '_000010_backup.') };
  const choose = files => selectNativeMapAsset('map/MapStudio/m10_00_00_00.msb.dcx',
    { modelName: 'm000010', modelOffset: '896' }, files, file => file.origin);
  assert.equal(choose([base, other, near])?.file, base);
  assert.equal(choose([base, overlay, other])?.file, overlay);
  assert.equal(choose([base, loose, overlay]), undefined);
  assert.equal(choose([other, near]), undefined);
  assert.equal(getNativeMapRevision({ ok: true, data: { sourceHash: 'a'.repeat(64) } }), 'a'.repeat(64));
  assert.equal(getNativeMapRevision({ ok: false, data: { sourceHash: 'a'.repeat(64) } }), undefined);
});
