import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNativeMapPlacement } from '../apps/desktop/src/main/nativeSceneMapProjection.ts';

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
