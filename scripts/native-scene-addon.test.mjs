import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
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

function skinnedTriangle() {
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
  return { row, mesh, weights, bones };
}

test('FLVER original triangle and UNORM8 weight lanes stay tied to the same native scene', () => {
  const { row, mesh, weights, bones } = skinnedTriangle();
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
  assert.equal(edited.canUndo, true);
  const skinFile = JSON.parse(JSON.stringify(scene.exportSkinDraft(edited.stamp)));
  const { mount: _mount, ...origin } = SOURCE;
  assert.deepEqual(skinFile, { kind: 'soulforge-skin-draft', schema: 1, source: origin, mesh: 2,
    faceSet: 7, weights: scene.skinDraft() });
  const undone = scene.undo(edited.stamp);
  assert.equal(undone.dirty, false);
  assert.equal(undone.canRedo, true);
  const redone = scene.redo(undone.stamp);
  assert.equal(redone.canRedo, false);
  assert.deepEqual(scene.skinDraft(), skinFile.weights);
  const reopened = new NativeScene({ ...SOURCE, mount: 'peer' }, [row], [mesh]);
  const peer = reopened.skinPose(reopened.state().stamp, 1, 60);
  const beforeMerge = reopened.frame(layout, camera);
  reopened.present(beforeMerge.stamp);
  assert.deepEqual(reopened.reviewSkinDraft(peer.stamp, skinFile, []),
    [{ current: 100, conflict: false }, { current: 155, conflict: false }]);
  assert.throws(() => reopened.applySkinDraft(peer.stamp, skinFile, [1]), /LockedInfluence/);
  for (const wrong of [
    { mesh: 3 }, { faceSet: 4 }, { schema: 1.1 }, { source: { ...origin, outerRevision: 'other' } },
    { weights: skinFile.weights.map(x => ({ ...x, after: x.after + 256 })) },
    { weights: skinFile.weights.map(x => ({ ...x, lane: x.lane + 0.5 })) },
    { weights: skinFile.weights.map(x => ({ ...x, vertex: 0x100000000 })) },
    { weights: skinFile.weights.map(x => ({ ...x, bone: 1 - x.bone })) },
  ]) assert.throws(() => reopened.applySkinDraft(peer.stamp, { ...skinFile, ...wrong }, []));
  assert.deepEqual(reopened.state(), peer);
  for (const locked of [[0.5], [0,0], [512], [-1]]) {
    assert.throws(() => reopened.reviewSkinDraft(peer.stamp, skinFile, locked));
  }
  assert.throws(() => reopened.skinTransfer(peer.stamp, 0, 0, 1, 2.5, []));
  assert.throws(() => reopened.skinTransfer(peer.stamp, 0x100000000, 0, 1, 10, []));
  const merged = reopened.applySkinDraft(peer.stamp, skinFile, []);
  assert.throws(() => reopened.pick(beforeMerge.stamp, '1', 40, 30), /StaleFrame/);
  assert.deepEqual(reopened.skinDraft(), skinFile.weights);
  assert.notDeepEqual(reopened.frame(layout, camera).rgba, beforeMerge.rgba);
  assert.equal(reopened.undo(merged.stamp).canRedo, true);
  assert.deepEqual(reopened.frame(layout, camera).rgba, beforeMerge.rgba);
  assert.equal(weights[0], 100);
  bones[1].referenceFkMatrix[12] = 123;
  const incompatible = new NativeScene(SOURCE, [row], [mesh]);
  assert.equal(incompatible.state().skinAvailable, false);
  assert.throws(() => incompatible.skinRig(incompatible.state().stamp), /UnsupportedField/);
  assert.equal(incompatible.frame(layout, camera).rgba.byteLength, 80 * 60 * 4);
});

function matchedProject(scene) {
  const project = JSON.parse(readFileSync(new URL('../testdata/scene/motion-project-sample.json', import.meta.url)));
  project.target = scene.skinRig(scene.state().stamp);
  project.target.bones.reverse();
  project.mappings[0].target = 1;
  delete project.foot;
  return project;
}

test('native motion deforms the exact FLVER bind and preserves weight history and physical picks', () => {
  const { row, mesh } = skinnedTriangle();
  const scene = new NativeScene(SOURCE, [row], [mesh]);
  const project = matchedProject(scene);
  const layout = { epoch: '1', width: 100, height: 80 };
  const camera = { center: [0,0,0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 28 };
  const image = () => scene.frame(layout, camera);
  const start = scene.select(scene.state().stamp, row.key);
  const rest = image();
  scene.present(rest.stamp);
  const opened = scene.skinMotionOpen(start.stamp, project);
  assert.equal(opened.skinMotion.time, 0);
  assert.equal(opened.skinMotion.duration, 1);
  assert.equal(opened.skinMotion.targetRevision, project.target.revision);
  assert.equal(opened.skinMotion.clipRevision, project.clip.revision);
  assert.equal(opened.dirty, false);
  assert.deepEqual(image().rgba, rest.rgba);
  assert.throws(() => scene.pick(rest.stamp, '1', 50, 40), /StaleFrame/);
  const pose = scene.skinMotionSeek(opened.stamp, 0.5, false);
  assert.equal(pose.skinMotion.placeRoot, false);
  assert.deepEqual(pose.skinMotion.targetRoot, [2.5, 0, 0]);
  assert.deepEqual(pose.skinMotion.sourceRoot, [5, 0, 0]);
  const posed = image();
  assert.notDeepEqual(posed.rgba, rest.rgba);
  assert.throws(() => scene.skinMotionSeek(opened.stamp, 1, true), /StaleState/);
  assert.throws(() => scene.skinMotionSeek(pose.stamp, 1.01, true), /InvalidClip/);
  assert.deepEqual(scene.state(), pose);
  scene.present(posed.stamp);
  const hit = scene.pick(posed.stamp, '2', 50, 40);
  assert.deepEqual(hit.pickedSurface.vertices, [0,1,2]);
  const changed = scene.skinTransfer(hit.stamp, 0, 0, 1, 60, []);
  const adjusted = image();
  assert.notDeepEqual(adjusted.rgba, posed.rgba);
  assert.equal(changed.skinMotion.time, 0.5);
  const projected = scene.skinMotionSeek(changed.stamp, 0.5, true);
  assert.equal(projected.skinMotion.placeRoot, true);
  assert.notDeepEqual(image().rgba, adjusted.rgba);
  assert.ok(projected.skinBounds.min[0] > 1);
  const reset = scene.skinMotionSeek(projected.stamp, 0.5, false);
  assert.deepEqual(image().rgba, adjusted.rgba);
  const undone = scene.undo(reset.stamp);
  assert.equal(undone.canRedo, true);
  assert.deepEqual(image().rgba, posed.rgba);
  const closed = scene.skinMotionClose(undone.stamp);
  assert.equal(closed.skinMotion, undefined);
  assert.equal(closed.canRedo, true);
  assert.deepEqual(image().rgba, rest.rgba);
  assert.throws(() => scene.skinMotionSeek(closed.stamp, 0, false), /Closed/);
  assert.equal(scene.redo(closed.stamp).dirty, true);
});

test('a rejected motion replacement keeps the prior sample, mesh, root provenance and draft intact', () => {
  const { row, mesh } = skinnedTriangle();
  const scene = new NativeScene(SOURCE, [row], [mesh]);
  const project = matchedProject(scene);
  project.clip.root = { kind: 'unknown' };
  const next = scene.skinMotionOpen(scene.state().stamp, project);
  const base = scene.skinMotionSeek(next.stamp, .25, false);
  assert.equal(base.skinMotion.rootStatus, 'unknown');
  assert.equal(base.skinMotion.sourceRoot, undefined);
  assert.equal(base.skinMotion.targetRoot, undefined);
  assert.throws(() => scene.skinMotionSeek(base.stamp, .25, true), /RootUnknown/);
  for (const alter of [
    t => { t.revision += 'x'; },
    t => { delete t.bones[0].parent; },
    t => { t.bones[0].reference.translation[0] += 1; },
    t => { t.bones[0].reference.rotation = [0,1,0,0]; },
    t => { t.bones[0].reference.scale = [2,1,1]; },
  ]) {
    const target = structuredClone(project.target);
    alter(target);
    assert.throws(() => scene.skinMotionOpen(base.stamp, { ...project, target }), /IncompatibleRig/);
    assert.deepEqual(scene.state(), base);
  }
  const invalid = structuredClone(project);
  invalid.clip.tracks[0].keys[0].local.translation = [1e60,0,0];
  invalid.mappings[0].translationScale = 1;
  assert.throws(() => scene.skinMotionOpen(base.stamp, invalid), /InvalidTransform/);
  assert.deepEqual(scene.state(), base);
  const continued = scene.skinMotionSeek(base.stamp, .8, false);
  assert.equal(continued.skinMotion.time, .8);
  const manual = scene.skinPose(continued.stamp, 1, 30);
  assert.equal(manual.skinMotion, undefined);
  assert.equal(manual.dirty, false);
});

// Parse the exported standard container independently from the Rust writer.
function readBindGlb(input) {
  const bytes = Buffer.from(input);
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const headerEnd = 20 + bytes.readUInt32LE(12);
  assert.equal(headerEnd % 4, 0);
  assert.equal(bytes.toString('ascii', 16, 20), 'JSON');
  const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, headerEnd)));
  const bin = bytes.subarray(headerEnd + 8);
  assert.equal(bytes.readUInt32LE(headerEnd), bin.length);
  assert.equal(bytes.toString('ascii', headerEnd + 4, headerEnd + 8), 'BIN\0');
  assert.deepEqual(header.buffers, [{ byteLength: bin.length }]);
  for (const view of header.bufferViews) {
    assert.equal(view.buffer, 0);
    assert.equal(view.byteOffset % 4, 0);
    assert.ok(view.byteOffset + view.byteLength <= bin.length);
  }
  const read = (accessor, row) => {
    const spec = header.accessors[accessor];
    const view = header.bufferViews[spec.bufferView];
    const count = { VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16, SCALAR: 1 }[spec.type];
    const [size, method] = { 5121: [1, 'readUInt8'], 5123: [2, 'readUInt16LE'],
      5125: [4, 'readUInt32LE'], 5126: [4, 'readFloatLE'] }[spec.componentType];
    const start = (spec.byteOffset ?? 0) + row * (view.byteStride ?? count * size);
    assert.ok(row >= 0 && row < spec.count && start + count * size <= view.byteLength);
    return Array.from({ length: count }, (_, i) => bin[method](view.byteOffset + start + i * size));
  };
  return { header, bin, read };
}

test('GLB keeps bind vertices, source face IDs, UVs, inverse binds and edited weights independent of playback', () => {
  const { row, mesh, bones } = skinnedTriangle();
  const source = { ...SOURCE, revision: 'f'.repeat(64) };
  bones[0].translation[0] = 2;
  bones[0].referenceFkMatrix[12] = 2;
  bones[1].translation[1] = 4;
  bones[1].referenceFkMatrix[12] = 2;
  bones[1].referenceFkMatrix[13] = 4;
  bones[1].name = '左 "手"';
  bones.reverse();
  mesh.uvSets = [Buffer.from(new Float32Array([0,1, 1,0, 0.5,-0.25]).buffer)];
  mesh.materialSource = { slot: 3, name: 'private-material', shader: 'private-shader', textures: [] };
  const scene = new NativeScene(source, [row], [mesh]);
  const start = scene.state();
  const original = scene.exportSkinGlb(start.stamp);
  const changed = scene.skinTransfer(start.stamp, 1, 0, 1, 10, []);
  assert.throws(() => scene.exportSkinGlb(start.stamp), /StaleState/);
  const edited = scene.exportSkinGlb(changed.stamp);
  const project = matchedProject(scene);
  const opened = scene.skinMotionOpen(changed.stamp, project);
  const posed = scene.skinMotionSeek(opened.stamp, .5, true);
  assert.deepEqual(scene.exportSkinGlb(posed.stamp), edited);
  assert.deepEqual(scene.state(), posed);
  assert.notDeepEqual(edited, original);
  const { header, bin, read } = readBindGlb(edited);
  const primitive = header.meshes[0].primitives[0];
  const attr = primitive.attributes;
  const skin = header.skins[header.nodes[0].skin];
  const joints = skin.joints.map(i => header.nodes[i]);
  assert.deepEqual(joints.map(j => j.extras.slot), [1, 0]);
  assert.equal(joints[0].name, '左 "手"');
  assert.deepEqual(header.nodes[skin.skeleton].children, [skin.joints[1]]);
  assert.deepEqual(joints[1].children, [skin.joints[0]]);
  // Inversion can produce negative zero in a computed matrix.
  const inverse = row => read(skin.inverseBindMatrices, row).map(n => n === 0 ? 0 : n);
  assert.deepEqual(inverse(0), [1,0,0,0, 0,1,0,0, 0,0,1,0, -2,-4,0,1]);
  assert.deepEqual(inverse(1).slice(12), [-2,0,0,1]);
  assert.deepEqual(read(attr.POSITION, 1), [1,-1,0]);
  assert.deepEqual(header.accessors[attr.POSITION].min, [-1,-1,0]);
  assert.deepEqual(header.accessors[attr.POSITION].max, [1,1,0]);
  assert.deepEqual(read(attr.TEXCOORD_0, 2), [0.5,-0.25]);
  assert.equal(header.accessors[attr.WEIGHTS_0].normalized, true);
  assert.equal(header.accessors[attr.WEIGHTS_0].componentType, 5121);
  assert.deepEqual(read(attr.JOINTS_0, 1), [1,0,0,0]);
  assert.deepEqual(read(attr.WEIGHTS_0, 1), [90,165,0,0]);
  assert.deepEqual(read(attr.WEIGHTS_0, 2), [100,155,0,0]);
  assert.deepEqual([0,1,2].map(i => read(primitive.indices, i)[0]), [0,1,2]);
  assert.equal(primitive.extras.mesh, 2);
  assert.equal(primitive.extras.faceSet, 7);
  assert.equal(primitive.extras.sourceRevision, source.revision);
  assert.equal(bin.readUInt32LE(header.bufferViews[primitive.extras.sourcePrimitiveView].byteOffset), 6);
  assert.doesNotMatch(JSON.stringify(header), /private-|map-sample|mount-sample|wrapper-v1|\.dds|animations/);
  const undone = scene.undo(posed.stamp);
  assert.deepEqual(scene.exportSkinGlb(undone.stamp), original);
  assert.deepEqual(scene.exportSkinGlb(scene.redo(undone.stamp).stamp), edited);
  assert.throws(() => make().exportSkinGlb(undone.stamp), /StaleState/);
  const unbound = make();
  assert.throws(() => unbound.exportSkinGlb(unbound.state().stamp), /UnsupportedField/);
});

test('a GLB consumer reconstructs native posed bounds with noncommuting joint rotations and parent scale', () => {
  const { row, mesh, bones } = skinnedTriangle();
  Object.assign(bones[0], { rotation: [0,0,Math.PI / 2], scale: [2,1,1],
    referenceFkMatrix: [0,2,0,0, -1,0,0,0, 0,0,1,0, 0,0,0,1] });
  Object.assign(bones[1], { translation: [3,1,0], rotation: [Math.PI / 2,0,0],
    referenceFkMatrix: [0,2,0,0, 0,0,1,0, 1,0,0,0, -1,6,0,1] });
  const scene = new NativeScene({ ...SOURCE, revision: 'c'.repeat(64) }, [row], [mesh]);
  const changed = scene.skinTransfer(scene.state().stamp, 0, 0, 1, 12, []);
  const { header, read } = readBindGlb(scene.exportSkinGlb(changed.stamp));
  const skin = header.skins[0];
  const attr = header.meshes[0].primitives[0].attributes;
  const [root, child] = skin.joints.map(id => header.nodes[id]);
  // Apply a glTF local TRS to a point using quaternion vector rotation.
  const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
  const apply = (node, point) => {
    const v = point.map((n, i) => n * node.scale[i]);
    const q = node.rotation;
    const t = cross(q, v);
    const u = cross(q, t);
    return v.map((n, i) => node.translation[i] + n + 2 * (q[3] * t[i] + u[i]));
  };
  const posed = scene.skinPose(changed.stamp, 1, 90);
  const points = [0,1,2].map(vertex => {
    const [x,y,z] = read(attr.POSITION, vertex);
    const weights = read(attr.WEIGHTS_0, vertex);
    const result = [0,0,0];
    read(attr.JOINTS_0, vertex).forEach((joint, lane) => {
      if (!weights[lane]) return;
      const m = read(skin.inverseBindMatrices, joint);
      const p = [0,1,2].map(i => m[i]*x + m[i+4]*y + m[i+8]*z + m[i+12]);
      // The preview rotates the child by +90 degrees around its local Y.
      const v = apply(root, joint === 1 ? apply(child, [p[2], p[1], -p[0]]) : p);
      v.forEach((n, i) => { result[i] += n * weights[lane] / 255; });
    });
    return result;
  });
  for (const bound of ['min', 'max']) for (let i = 0; i < 3; i++) {
    const value = Math[bound](...points.map(p => p[i]));
    assert.ok(Math.abs(value - posed.skinBounds[bound][i]) < 1e-5);
  }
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

test('a portable map draft joins separate sessions atomically and one undo keeps the recipient’s edits', () => {
  const map = { resource: 'file://map/MapStudio/m10_00_00_00.msb.dcx', layer: 'overlay',
    revision: '1'.repeat(64), outerRevision: '2'.repeat(64) };
  const part = { family: 'part', offset: '9007199254740993' };
  const region = { ...part, family: 'region' };
  const rows = [part, region].map(key => ({ key, label: 'private name', position: [1, -0, 0] }));
  const a = new NativeScene({ ...map, mount: 'sender' }, rows);
  const b = new NativeScene({ ...map, mount: 'receiver' }, [...rows].reverse());
  a.set(a.state().stamp, part, 'position-x', 4);
  a.set(a.state().stamp, region, 'position-y', 0);
  a.set(a.state().stamp, region, 'position-z', 2);
  const draft = JSON.parse(JSON.stringify(a.exportMapDraft(a.state().stamp)));
  assert.deepEqual(draft, { kind: 'soulforge-map-draft', schema: 1, source: map, changes: [
    { key: part, field: 'position-x', before: 0x3f800000, after: 0x40800000 },
    { key: region, field: 'position-y', before: 0x80000000, after: 0 },
    { key: region, field: 'position-z', before: 0, after: 0x40000000 },
  ] });
  b.set(b.state().stamp, part, 'position-x', 4);
  b.set(b.state().stamp, part, 'position-z', 5);
  const local = b.draft();
  const initial = b.state();
  assert.deepEqual(b.reviewMapDraft(initial.stamp, draft), [0x40800000, 0x80000000, 0]);
  assert.deepEqual(b.state(), initial);
  const image = b.frame({ epoch: '1', width: 40, height: 32 },
    { center: [1, 0, 0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 5 });
  b.present(image.stamp);
  const joined = b.applyMapDraft(initial.stamp, draft);
  assert.equal(joined.stamp.serial, '3');
  assert.deepEqual(b.list(0, 2).map(r => r.position), [[1, 0, 2], [4, -0, 5]]);
  assert.throws(() => b.pick(image.stamp, '1', 20, 16), /StaleFrame/);
  assert.throws(() => b.applyMapDraft(initial.stamp, draft), /StaleState/);
  assert.deepEqual(b.applyMapDraft(joined.stamp, draft), joined);
  const undone = b.undo(joined.stamp);
  assert.deepEqual(b.draft(), local);
  assert.equal(undone.canRedo, true);
  assert.deepEqual(b.list(0, 1)[0].position, [1, -0, 0]);
  const redone = b.redo(undone.stamp);
  assert.deepEqual(b.list(0, 1)[0].position, [1, 0, 2]);
  assert.equal(b.rehearseMap(redone.stamp).restoredReadback, 4);
});

test('a conflict at the last field or a forged source never partially applies or clears redo', () => {
  const a = make();
  a.set(a.state().stamp, LEFT, 'position-x', 2);
  a.set(a.state().stamp, RIGHT, 'rotation-y', 90);
  const draft = a.exportMapDraft(a.state().stamp);
  const b = make();
  b.set(b.state().stamp, RIGHT, 'rotation-y', 45);
  b.set(b.state().stamp, LEFT, 'position-z', 1);
  const initial = b.undo(b.state().stamp);
  assert.deepEqual(b.reviewMapDraft(initial.stamp, draft), [0xbf800000, 0x42340000]);
  assert.throws(() => b.applyMapDraft(initial.stamp, draft), /Conflict/);
  for (const wrong of [{ revision: 'v2' }, { outerRevision: undefined }, { resource: 'different' }, { layer: 'base' }]) {
    assert.throws(() => b.reviewMapDraft(initial.stamp, { ...draft, source: { ...draft.source, ...wrong } }), /Stale/);
  }
  const [first, last] = draft.changes;
  for (const changes of [[], [first, first], [first, { ...last, before: 0x80000000 }],
    [first, { ...last, after: 0x7f800000 }], [first, { ...last, after: 0x100000000 }],
    [first, { ...last, after: 1.5 }], [first, { ...last, key: { ...RIGHT, family: 'model' } }]]) {
    assert.throws(() => b.reviewMapDraft(initial.stamp, { ...draft, changes }));
  }
  assert.deepEqual(b.state(), initial);
  assert.deepEqual(b.list(0, 1)[0].position, [-1, -0, 0]);
  assert.equal(b.redo(initial.stamp).dirty, true);
  assert.equal(b.list(0, 1)[0].position[2], 1);
});

function mapChunk(part, modelOffset, mesh = 0, x = 0, revision = 'a') {
  const positions = Buffer.alloc(36);
  [x - .4, -.5, 0, x + .4, -.5, 0, x, .5, 0].forEach((value, i) => positions.writeFloatLE(value, i * 4));
  const faceSet = 2 + mesh;
  return {
    surface: { key: part, faceSet, positions, indexBytes: 2, color: [80, 90, 100],
      indices: Buffer.from([0, 0, 1, 0, 2, 0]), sourcePrimitives: Buffer.from([6 + mesh, 0, 0, 0]) },
    source: { part, modelOffset, resource: 'piece-' + modelOffset, revision: revision.repeat(64),
      mesh, materialSlot: mesh + 1, faceSet },
  };
}

test('multiple original models stay visible, with physical instance and exact clicked face provenance', () => {
  const THIRD = { family: 'part', offset: '768' };
  const scene = new NativeScene(SOURCE, [LEFT, RIGHT, THIRD].map((key, i) => ({
    key, label: 'same', position: [i * 2 - 2, 0, 0], rotationDegrees: [0,0,0], scale: [1,1,1],
  })));
  const show = () => {
    const frame = scene.frame({ epoch: '1', width: 160, height: 60 },
      { center: [0,0,0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 24 });
    scene.present(frame.stamp);
    return frame;
  };
  const chunks = [mapChunk(LEFT, '901', 2, -.5), mapChunk(LEFT, '901', 3, .5)];
  const placed = scene.select(scene.state().stamp, LEFT);
  const first = scene.installMapModel(placed.stamp, chunks, [RIGHT]);
  assert.deepEqual(first.mapSurface, chunks[0].source);
  assert.deepEqual(scene.select(first.stamp, RIGHT).mapSurface, { ...chunks[0].source, part: RIGHT });
  const marker = scene.select(scene.state().stamp, THIRD);
  assert.equal(marker.mapSurface, undefined);
  const previous = show();
  const other = mapChunk(THIRD, '902', 4);
  const both = scene.installMapModel(marker.stamp, [other], []);
  assert.deepEqual(both.mapResidency, { models: 2, instances: 3, evictedModels: 0 });
  assert.throws(() => scene.pick(previous.stamp, '1', 128, 30), /StaleFrame/);
  let sequence = 1;
  for (const [x, part, chunk] of [[20, LEFT, chunks[0]], [44, LEFT, chunks[1]],
    [68, RIGHT, chunks[0]], [92, RIGHT, chunks[1]], [128, THIRD, other]]) {
    const picked = scene.pick(show().stamp, String(sequence++), x, 30);
    assert.deepEqual(picked.selected.key, part);
    assert.deepEqual(picked.mapSurface, { ...chunk.source, part });
    assert.deepEqual(picked.pickedSurface.mapIdentity, picked.mapSurface);
    assert.equal(picked.pickedSurface.primitiveStart, 6 + chunk.source.mesh);
  }
  const before = scene.state();
  assert.throws(() => scene.installMapModel(before.stamp, [other], [LEFT]), /InvalidMapSurface/);
  assert.deepEqual(scene.state(), before);
  const repaint = mapChunk(THIRD, '902', 7, 0, 'c');
  const after = scene.installMapModel(before.stamp, [repaint], []);
  assert.deepEqual(after.mapResidency, before.mapResidency);
  assert.equal(after.pickedSurface, undefined);
  assert.deepEqual(scene.pick(show().stamp, String(sequence++), 128, 30).mapSurface, repaint.source);
  assert.deepEqual(scene.pick(show().stamp, String(sequence++), 44, 30).mapSurface, chunks[1].source);
  assert.deepEqual(scene.draft(), []);
});

test('geometry admission charges every placed copy and evicts whole models without discarding edits', () => {
  const keys = Array.from({ length: 12 }, (_, i) => ({ family: 'part', offset: String(256 + i * 16) }));
  const scene = new NativeScene(SOURCE, keys.map((key, i) => ({
    key, label: 'same', position: [i, 0, 0], rotationDegrees: [0,0,0], scale: [1,1,1],
  })));
  const large = (part, offset) => {
    const chunk = mapChunk(part, offset);
    const positions = Buffer.alloc(90_000 * 12);
    chunk.surface.positions.copy(positions);
    chunk.surface.positions = positions;
    return chunk;
  };
  const left = scene.select(scene.state().stamp, keys[0]);
  const edit = scene.set(left.stamp, keys[0], 'position-y', 2);
  scene.installMapModel(edit.stamp, [large(keys[0], '910')], keys.slice(1, 6));
  const right = scene.select(scene.state().stamp, keys[6]);
  const both = scene.installMapModel(right.stamp, [large(keys[6], '911')], keys.slice(7));
  assert.deepEqual(both.mapResidency, { models: 1, instances: 6, evictedModels: 1 });
  const old = scene.select(both.stamp, keys[0]);
  assert.equal(old.mapSurface, undefined);
  assert.equal(old.selected.position[1], 2);
  assert.equal(old.dirty, true);
  const tooBig = Array.from({ length: 2 }, (_, i) => {
    const chunk = large(keys[0], '910');
    chunk.source.mesh = i;
    return chunk;
  });
  assert.throws(() => scene.installMapModel(old.stamp, tooBig, keys.slice(1, 6)), /Capacity/);
  assert.deepEqual(scene.state(), old);
  assert.equal(scene.select(old.stamp, keys[11]).mapSurface.modelOffset, '911');
  assert.equal(scene.undo(scene.state().stamp).dirty, false);
});

test('the undo cursor survives an edit back to the original value and redo tracks branching', () => {
  const scene = make();
  const first = scene.select(scene.state().stamp, LEFT);
  assert.equal(first.canUndo, false);
  assert.equal(first.canRedo, false);
  const edited = scene.set(first.stamp, LEFT, 'rotation-y', 90);
  const clean = scene.set(edited.stamp, LEFT, 'rotation-y', 0);
  assert.equal(clean.dirty, false);
  assert.equal(clean.canUndo, true);
  const undo = scene.undo(clean.stamp);
  assert.equal(undo.selected.rotationDegrees[1], 90);
  assert.equal(undo.canRedo, true);
  const branch = scene.set(undo.stamp, LEFT, 'scale-z', -1);
  assert.equal(branch.canRedo, false);
  assert.deepEqual(scene.draft().map(row => [row.field, row.before, row.after]),
    [['rotation-y', 0, 0x42b40000], ['scale-z', 0x3f800000, 0xbf800000]]);
  const rehearsal = scene.rehearseMap(branch.stamp);
  assert.deepEqual(rehearsal, { fields: 2, appliedReadback: 2, restoredReadback: 2 });
});
