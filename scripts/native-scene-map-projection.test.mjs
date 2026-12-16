import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNativeMapPlacement, getNativeMapRevision, selectNativeMapAsset } from '../apps/desktop/src/main/nativeSceneMapProjection.ts';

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
