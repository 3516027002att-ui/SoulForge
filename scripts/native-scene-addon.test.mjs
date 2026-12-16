import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const moduleFile = fileURLToPath(new URL('../apps/desktop/.native/scene_engine.node', import.meta.url));
const { NativeScene } = require(moduleFile);
const SOURCE = { mount: 'mount-sample', resource: 'map-sample', layer: 'project',
  revision: 'v1', outerRevision: 'wrapper-v1' };
const LEFT = { family: 'part', offset: '256' };
const RIGHT = { family: 'part', offset: '512' };
const make = () => new NativeScene(SOURCE, [
  { key: LEFT, label: 'same', position: [-1, -0, 0], rotationDegrees: [0, 0, 0], scale: [1, 1, 1] },
  { key: RIGHT, label: 'same', position: [1, 0, 0], rotationDegrees: [0, 0, 0], scale: [1, 1, 1] },
]);

test('the same in-process scene produces the picture, pick, exact field draft and undo', () => {
  const scene = make();
  const list = scene.list(0, 2);
  assert.deepEqual(list.map(row => row.key), [LEFT, RIGHT]);
  const frame = scene.frame(
    { epoch: '1', width: 100, height: 60 },
    { center: [0, 0, 0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 25 },
  );
  assert.equal(frame.rgba.byteLength, 100 * 60 * 4);
  assert.throws(() => scene.pick(frame.stamp, '1', 75, 30), /StaleFrame/);
  scene.present(frame.stamp);
  const picked = scene.pick(frame.stamp, '1', 75, 30);
  assert.deepEqual(picked.selected.key, RIGHT);
  assert.equal(picked.selected.position[0], 1);
  const edit = scene.set(picked.stamp, RIGHT, 'position-x', 9);
  assert.equal(edit.selected.position[0], 9);
  assert.deepEqual(scene.draft(), [{ key: RIGHT, field: 'position-x', before: 0x3f800000, after: 0x41100000 }]);
  assert.equal(scene.list(0, 1)[0].position[0], -1);
  assert.throws(() => scene.undo(picked.stamp), /StaleState/);
  assert.equal(scene.undo(edit.stamp).selected.position[0], 1);
  assert.deepEqual(scene.draft(), []);
});

test('missing fields and non-representable values do not invent data in the draft', () => {
  const region = { family: 'region', offset: '300' };
  const scene = new NativeScene(SOURCE, [{ key: region, label: 'r', position: [0, 0, 0] }]);
  const state = scene.state();
  assert.throws(() => scene.set(state.stamp, region, 'scale-z', 5), /UnsupportedField/);
  assert.throws(() => scene.set(state.stamp, region, 'position-z', 1e40), /InvalidNumber/);
  assert.deepEqual(scene.draft(), []);
});

test('independent opened scenes and viewports cannot share stale pick or edit tokens', () => {
  const first = make();
  const second = make();
  assert.throws(() => second.set(first.state().stamp, RIGHT, 'position-x', 1), /StaleState/);
});
