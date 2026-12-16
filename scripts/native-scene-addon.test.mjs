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

test('FLVER original triangle and UNORM8 weight lanes stay tied to the same native scene', () => {
  const positions = Buffer.alloc(36);
  [-1, -1, 0, 1, -1, 0, 0, 1, 0].forEach((value, i) => positions.writeFloatLE(value, i * 4));
  const indices = Buffer.from([0, 0, 1, 0, 2, 0]);
  const sourcePrimitives = Buffer.from([6, 0, 0, 0]);
  const weights = Buffer.from([100, 155, 0, 0, 100, 155, 0, 0, 100, 155, 0, 0]);
  const joints = Buffer.from([0,0,1,0,0,0,0,0, 0,0,1,0,0,0,0,0, 0,0,1,0,0,0,0,0]);
  const fk = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
  const bones = [0,1].map(index => ({
    index, name: index ? 'moved' : 'root', parentIndex: index - 1,
    translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], referenceFkMatrix: fk.slice(),
  }));
  const key = { family: 'model', offset: '2' };
  const mesh = { key, faceSet: 7, indexBytes: 2, color: [70,120,220], positions, indices, sourcePrimitives,
    skin: { weights, joints, bones } };
  const row = { key, label: 'same native mesh', position: [0,0,0] };
  const scene = new NativeScene(SOURCE, [row], [mesh]);
  assert.equal(scene.state().skinAvailable, true);
  const layout = { epoch: '1', width: 80, height: 60 };
  const camera = { center: [0,0,0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 20 };
  const frame = scene.frame(layout, camera);
  scene.present(frame.stamp);
  const state = scene.pick(frame.stamp, '1', 40, 30);
  assert.deepEqual(state.pickedSurface, { faceSet: 7, frameDraw: 0, primitiveStart: 6, vertices: [0,1,2] });
  assert.deepEqual(scene.skinVertex(state.stamp, 0).lanes.map(x => x.weight), [100,155,0,0]);
  const posed = scene.skinPose(state.stamp, 1, 60);
  assert.equal(posed.dirty, false);
  assert.throws(() => scene.skinRig(state.stamp), /StaleState/);
  const rig = scene.skinRig(posed.stamp);
  assert.equal(rig.revision, `flver-rig:${SOURCE.revision}`);
  assert.deepEqual(rig.bones.map(({slot, parent, label}) => [slot, parent, label]),
    [[0, undefined, 'root'], [1, 0, 'moved']]);
  assert.deepEqual(rig.bones[1].reference.rotation, [0, 0, 0, 1]);
  assert.notDeepEqual(scene.frame(layout, camera).rgba, frame.rgba);
  assert.throws(() => scene.skinTransfer(posed.stamp, 0, 0, 1, 10, [0]), /LockedInfluence/);
  const edited = scene.skinTransfer(posed.stamp, 0, 0, 1, 10, []);
  assert.equal(edited.dirty, true);
  assert.deepEqual(scene.skinVertex(edited.stamp, 0).lanes.map(x => x.weight), [90,165,0,0]);
  assert.deepEqual(scene.skinDraft(), [
    { vertex: 0, lane: 0, bone: 0, before: 100, after: 90 },
    { vertex: 0, lane: 1, bone: 1, before: 155, after: 165 },
  ]);
  assert.equal(scene.undo(edited.stamp).dirty, false);
  assert.equal(weights[0], 100);
  bones[1].referenceFkMatrix[12] = 123;
  const incompatible = new NativeScene(SOURCE, [row], [mesh]);
  assert.equal(incompatible.state().skinAvailable, false);
  assert.throws(() => incompatible.skinRig(incompatible.state().stamp), /UnsupportedField/);
  assert.equal(incompatible.frame(layout, camera).rgba.byteLength, 80 * 60 * 4);
});

test('material preview uses original UV without changing raw FLVER or skin draft state', () => {
  const floats = values => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
    return bytes;
  };
  const key = { family: 'model', offset: '2' };
  const materialSource = { slot: 4, name: 'example', shader: 'example.mtd', textures: [{ slot: 8, role: 'albedo', name: 'body.dds' }] };
  const scene = new NativeScene(SOURCE, [{ key, label: 'mesh', position: [0, 0, 0] }], [{
    key, faceSet: 5, indexBytes: 2, color: [70, 120, 220],
    positions: floats([-1,-1,0, 1,-1,0, -1,1,0, 1,1,0]),
    indices: Buffer.from([0,0,1,0,2,0, 2,0,1,0,3,0]), sourcePrimitives: Buffer.from([3,0,0,0, 6,0,0,0]),
    uvSets: [floats([0,1, 1,1, 0,0, 1,0])], materialSource,
  }]);
  const dds = Buffer.alloc(148 + 16, 0);
  dds.write('DDS ', 0); dds.write('DX10', 84);
  for (const [offset, value] of [[4,124],[8,0x100f],[12,2],[16,2],[20,8],[28,1],
    [76,32],[80,4],[108,0x1000],[128,29],[132,3],[140,1],[144,1]]) dds.writeUInt32LE(value, offset);
  dds.set([255,0,0,255, 0,255,0,255, 0,0,255,255, 255,255,0,255], 148);
  const opening = scene.state();
  assert.deepEqual(opening.materialSource, materialSource);
  assert.equal(opening.uvSets, 1);
  assert.throws(() => scene.previewMaterial(opening.stamp, { dds, uv: 4, mip: 0, wrap: 'clamp' }), /UnsupportedField/);
  const textured = scene.previewMaterial(opening.stamp, { dds, uv: 0, mip: 0, wrap: 'clamp' });
  assert.equal(textured.dirty, false);
  assert.throws(() => scene.previewMaterial(opening.stamp), /StaleState/);
  const layout = { epoch: '1', width: 80, height: 60 };
  const camera = { center: [0,0,0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 20 };
  const frame = scene.frame(layout, camera);
  assert.deepEqual(frame.rgba.subarray((17*80+27)*4, (17*80+27)*4+4), Buffer.from([255,0,0,255]));
  scene.present(frame.stamp);
  const picked = scene.pick(frame.stamp, '1', 27, 17);
  assert.equal(picked.pickedSurface.faceSet, 5);
  const cleared = scene.previewMaterial(picked.stamp);
  assert.equal(cleared.materialPreview, undefined);
  assert.deepEqual(scene.draft(), []);
});
