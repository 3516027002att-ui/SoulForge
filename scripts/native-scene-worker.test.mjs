import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import test from 'node:test';

test('desktop worker retains map drafts, publishes exact surfaces, evaluates motion and paints only original DDS pixels', async (t) => {
  const worker = new Worker(new URL('../apps/desktop/out/main/nativeSceneWorker.js', import.meta.url), {
    workerData: { addon: fileURLToPath(new URL('../apps/desktop/.native/scene_engine.node', import.meta.url)) },
  });
  t.after(() => worker.terminate());
  let id = 0;
  const ask = command => new Promise((resolve, reject) => {
    const sent = ++id;
    const timeout = setTimeout(() => {
      worker.off('message', listener);
      reject(new Error('native scene worker timed out'));
    }, 6000);
    function listener(reply) {
      if (reply.id !== sent) return;
      clearTimeout(timeout);
      worker.off('message', listener);
      reply.ok ? resolve(reply.value) : reject(new Error(reply.error));
    }
    worker.on('message', listener);
    worker.postMessage({ id: sent, command });
  });
  const key = { family: 'part', offset: '512' };
  const ready = await ask({ kind: 'initialize', projection: {
    source: { mount: 'smoke', resource: 'file://map/fixture.msb', revision: '1'.repeat(64), layer: 'project' },
    rows: [{ key, label: 'center', position: [0, 0, 0], rotationDegrees: [0, 0, 0], scale: [1, 1, 1] }],
    omitted: 0,
  } });
  const frame = await ask({ kind: 'frame', lease: 'test', layout: { epoch: '1', width: 40, height: 40 },
    camera: { center: [0, 0, 0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 20 },
  });
  assert.equal(ready.kind, 'ready');
  assert.equal(frame.rgba.byteLength, 6400);
  assert.deepEqual(frame.rgba.slice((20 * 40 + 20) * 4, (20 * 40 + 20) * 4 + 4), Uint8Array.from([102, 169, 219, 255]));
  await ask({ kind: 'present', lease: 'test', frame: frame.frame });
  const picked = await ask({ kind: 'pick', lease: 'test', frame: frame.frame, sequence: '1', x: 20, y: 20 });
  assert.deepEqual(picked.state.selected.key, key);
  const moved = await ask({ kind: 'set', lease: 'test', stamp: picked.state.stamp, key, field: 'position-x', value: 8 });
  assert.deepEqual(moved.state.selected.position, [8, 0, 0]);
  assert.deepEqual(await ask({ kind: 'park' }), { kind: 'parked' });
  await assert.rejects(ask({ kind: 'frame', lease: 'test', layout: frame.frame.layout, camera: {
    center: [0, 0, 0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 20,
  } }), /SCENE_Closed/);
  const rebound = await ask({ kind: 'rebind' });
  assert.deepEqual(rebound.state.selected.position, [8, 0, 0]);
  assert.equal(rebound.state.dirty, true);
  await assert.rejects(ask({ kind: 'present', lease: 'test', frame: frame.frame }), /SCENE_StaleFrame/);

  const project = readFileSync(new URL('../testdata/scene/motion-project-sample.json', import.meta.url), 'utf8');
  const motion = await ask({ kind: 'motion-initialize', project });
  const endpoint = await ask({ kind: 'motion-sample', time: 1,
    foot: { bone: 11, point: [0, 0, 0], start: 0, end: 1 } });
  assert.equal(motion.result.frames[0].time, 0);
  assert.equal(endpoint.result.frames[0].time, 1);
  assert.deepEqual(endpoint.result.frames[0].targetRoot, [5, 0, 0]);
  assert.equal(endpoint.result.foot.horizontalDistance, 5);
  assert.equal(endpoint.result.frames[0].target[1].parent, 10);
  await assert.rejects(ask({ kind: 'motion-initialize', project: '{"schema":4}' }), /SCENE_MotionSchema/);
  assert.equal((await ask({ kind: 'motion-sample', time: .5 })).result.frames[0].time, .5);
  assert.deepEqual((await ask({ kind: 'draft', lease: 'test' })).changes.map(change => [change.before, change.after]), [[0, 0x41000000]]);

  const positions = Buffer.alloc(36);
  [-1,-1,0, 1,-1,0, 0,1,0].forEach((value, index) => positions.writeFloatLE(value, index * 4));
  const surface = { key, positions, indices: Buffer.from([0,0,1,0,2,0]), sourcePrimitives: Buffer.from([12,0,0,0]),
    indexBytes: 2, color: [70,120,220], faceSet: 9 };
  const source = { part: key, modelOffset: '896', resource: 'map-model', revision: 'a'.repeat(64), mesh: 0,
    materialSlot: 3, faceSet: 9, outerRevision: 'b'.repeat(64), binderEntry: 2 };
  await assert.rejects(ask({ kind: 'install-map-surface', stamp: picked.state.stamp, projection: { surface, source } }), /SCENE_StaleState/);
  await assert.rejects(ask({ kind: 'install-map-surface', stamp: rebound.state.stamp,
    projection: { surface, source: { ...source, faceSet: 11 } } }), /SCENE_InvalidMapSurface/);
  const shown = await ask({ kind: 'install-map-surface', stamp: rebound.state.stamp, projection: { surface, source } });
  assert.deepEqual(shown.state.mapSurface, source);
  assert.deepEqual(shown.state.selected.position, [8, 0, 0]);
  const geometryFrame = await ask({ kind: 'frame', lease: 'test', layout: { epoch: '2', width: 40, height: 40 },
    camera: { center: [8, 0, 0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 10 } });
  await ask({ kind: 'present', lease: 'test', frame: geometryFrame.frame });
  const hit = await ask({ kind: 'pick', lease: 'test', frame: geometryFrame.frame, sequence: '2', x: 20, y: 20 });
  assert.deepEqual(hit.state.pickedSurface, { faceSet: 9, frameDraw: 0, primitiveStart: 12, vertices: [0,1,2], mapIdentity: source });
  assert.equal(hit.state.dirty, true);
  assert.deepEqual(await ask({ kind: 'rehearse-map', lease: 'test', stamp: hit.state.stamp }),
    { kind: 'rehearsed-map', evidence: { fields: 1, appliedReadback: 1, restoredReadback: 1 } });
  assert.deepEqual((await ask({ kind: 'draft', lease: 'test' })).changes.map(change => change.after), [0x41000000]);

  const share = await ask({ kind: 'map-draft-export', stamp: hit.state.stamp });
  assert.equal(share.kind, 'map-draft');
  assert.equal(share.draft.source.mount, undefined);
  assert.deepEqual(share.draft.changes, [{ key, field: 'position-x', before: 0, after: 0x41000000 }]);
  const back = await ask({ kind: 'undo', stamp: hit.state.stamp });
  assert.deepEqual(await ask({ kind: 'map-draft-review', stamp: back.state.stamp, draft: share.draft }),
    { kind: 'map-draft-review', current: [0] });
  assert.deepEqual((await ask({ kind: 'draft' })).changes, []);
  const imported = await ask({ kind: 'map-draft-apply', stamp: back.state.stamp, draft: share.draft });
  assert.equal(imported.state.dirty, true);
  assert.deepEqual(imported.state.selected.position, [8, 0, 0]);
  assert.equal(imported.state.pickedSurface, undefined);
  await assert.rejects(ask({ kind: 'map-draft-review', stamp: back.state.stamp, draft: share.draft }), /StaleState/);

  // The same worker path that receives verified MSB bindings must keep older
  // models and their instances selectable after a second model is installed.
  const peers = [key, { family: 'part', offset: '768' }, { family: 'part', offset: '1024' }];
  const map = await ask({ kind: 'initialize', projection: {
    source: { mount: 'smoke', resource: 'multi', revision: 'v2', layer: 'project' },
    rows: peers.map((part, i) => ({ key: part, label: 'same', position: [3 * i, 0, 0],
      rotationDegrees: [0,0,0], scale: [1,1,1] })), omitted: 0,
  } });
  const first = await ask({ kind: 'select', stamp: map.state.stamp, key });
  const pair = await ask({ kind: 'install-map-model', stamp: first.state.stamp,
    chunks: [{ surface, source }], peers: [peers[1]] });
  const third = await ask({ kind: 'select', stamp: pair.state.stamp, key: peers[2] });
  assert.equal(third.state.mapSurface, undefined);
  const extra = { ...source, modelOffset: '960', resource: 'other', part: peers[2], mesh: 5 };
  const together = await ask({ kind: 'install-map-model', stamp: third.state.stamp, peers: [],
    chunks: [{ surface: { ...surface, key: peers[2] }, source: extra }] });
  assert.deepEqual(together.state.mapResidency, { models: 2, instances: 3, evictedModels: 0 });
  await ask({ kind: 'park' });
  const resumed = await ask({ kind: 'rebind' });
  assert.deepEqual(resumed.state.mapResidency, together.state.mapResidency);
  for (const [i, part] of peers.entries()) {
    const image = await ask({ kind: 'frame', layout: { epoch: '1', width: 100, height: 40 },
      camera: { center: [3, 0, 0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 10 } });
    await ask({ kind: 'present', frame: image.frame });
    const result = await ask({ kind: 'pick', frame: image.frame, sequence: String(i + 1), x: 20 + i * 30, y: 20 });
    assert.deepEqual(result.state.selected.key, part);
    assert.deepEqual(result.state.pickedSurface.mapIdentity, i === 2 ? extra : { ...source, part });
  }

  const root = { family: 'model', offset: '5' };
  const bones = [0,1].map(index => ({ index, name: 'joint', parentIndex: index - 1,
    translation: [0,0,0], rotation: [0,0,0], scale: [1,1,1],
    referenceFkMatrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] }));
  const projection = {
    source: { mount: 'one', resource: 'file://chr/sample.flver', revision: 'c'.repeat(64), layer: 'overlay' },
    rows: [{ key: root, label: 'mesh', position: [0,0,0] }], omitted: 0,
    surfaces: [{ ...surface, key: root, skin: { bones,
      weights: Buffer.from([100,155,0,0, 100,155,0,0, 100,155,0,0]),
      joints: Buffer.from([0,0,1,0,0,0,0,0, 0,0,1,0,0,0,0,0, 0,0,1,0,0,0,0,0]) } }],
  };
  const model = await ask({ kind: 'initialize', projection });
  const bind = await ask({ kind: 'skin-glb-export', stamp: model.state.stamp });
  assert.equal(bind.kind, 'skin-glb');
  assert.deepEqual(bind.stamp, model.state.stamp);
  assert.equal(Buffer.from(bind.glb).toString('ascii', 0, 4), 'glTF');

  const transfer = { kind: 'skin-transfer', slot: 2, donor: 0, receiver: 1, units: 5, locked: [] };
  const changed = await ask({ ...transfer, stamp: model.state.stamp });
  await assert.rejects(ask({ kind: 'skin-glb-export', stamp: model.state.stamp }), /StaleState/);
  const edited = await ask({ kind: 'skin-glb-export', stamp: changed.state.stamp });
  assert.notDeepEqual(edited.glb, bind.glb);
  const exported = await ask({ kind: 'skin-draft-export', stamp: changed.state.stamp });
  assert.equal(exported.kind, 'skin-draft');
  assert.equal(exported.draft.source.mount, undefined);
  assert.equal(exported.draft.mesh, 5);
  assert.equal(exported.draft.faceSet, 9);
  projection.source.mount = 'other';
  const fresh = await ask({ kind: 'initialize', projection });
  const review = { kind: 'skin-draft-review', stamp: fresh.state.stamp, locked: [], draft: exported.draft };
  await assert.rejects(ask({ ...review, locked: [0] }), /LockedInfluence/);
  assert.deepEqual((await ask(review)).current, [{ current: 100, conflict: false }, { current: 155, conflict: false }]);
  const merged = await ask({ ...review, kind: 'skin-draft-apply' });
  assert.deepEqual((await ask({ kind: 'draft' })).weights, exported.draft.weights);
  await assert.rejects(ask(review), /StaleState/);
  const revertedSkin = await ask({ kind: 'undo', stamp: merged.state.stamp });
  assert.equal(revertedSkin.state.dirty, false);
  const replay = await ask({ kind: 'redo', stamp: revertedSkin.state.stamp });
  assert.equal(replay.state.dirty, true);
  const divergent = await ask({ ...transfer, stamp: replay.state.stamp });
  const conflict = { ...review, stamp: divergent.state.stamp };
  assert.deepEqual((await ask(conflict)).current, [{ current: 90, conflict: true }, { current: 165, conflict: true }]);
  await assert.rejects(ask({ ...conflict, kind: 'skin-draft-apply' }), /Conflict/);

  const weightsBeforeMotion = (await ask({ kind: 'draft' })).weights;
  const bound = JSON.parse(project);
  bound.target = (await ask({ kind: 'skin-rig', stamp: divergent.state.stamp })).rig;
  bound.mappings[0].target = 1;
  delete bound.foot;
  const openMotion = { kind: 'skin-motion-open', stamp: divergent.state.stamp, project: JSON.stringify(bound) };
  const animation = await ask(openMotion);
  assert.equal(animation.state.skinMotion.time, 0);
  assert.equal(animation.state.skinMotion.targetRevision, bound.target.revision);
  await assert.rejects(ask(openMotion), /StaleState/);
  await assert.rejects(ask({ ...openMotion, stamp: animation.state.stamp, project: '界'.repeat(1_500_000) }), /Capacity/);
  await assert.rejects(ask({ ...openMotion, stamp: animation.state.stamp, project: '{invalid' }), /MotionSchema/);
  await assert.rejects(ask({ ...openMotion, stamp: animation.state.stamp, project }), /IncompatibleRig/);
  const seek = { kind: 'skin-motion-seek', stamp: animation.state.stamp, time: 1, placeRoot: true };
  const scrub = await ask(seek);
  assert.deepEqual(scrub.state.skinMotion.targetRoot, endpoint.result.frames[0].targetRoot);
  assert.deepEqual(scrub.state.skinMotion.sourceRoot, [10,0,0]);
  assert.equal(scrub.state.skinMotion.time, 1);
  assert.equal(scrub.state.skinMotion.target, undefined);
  await ask({ kind: 'park' });
  await assert.rejects(ask(seek), /Closed/);
  const returned = await ask({ kind: 'rebind' });
  assert.deepEqual(returned.state.skinMotion, scrub.state.skinMotion);
  const settled = await ask({ kind: 'skin-motion-close', stamp: returned.state.stamp });
  assert.equal(settled.state.skinMotion, undefined);
  assert.deepEqual((await ask({ kind: 'draft' })).weights, weightsBeforeMotion);

  const dds = Buffer.alloc(148 + 16 + 4 + 2, 0);
  dds.write('DDS ', 0);
  dds.write('DX10', 84);
  for (const [offset, value] of [[4,124],[8,0x2100f],[12,2],[16,2],[20,8],[28,2],[76,32],
    [80,4],[108,0x401008],[128,29],[132,3],[140,1],[144,1]]) dds.writeUInt32LE(value, offset);
  dds.set([30,31,32,50, 30,31,32,50, 30,31,32,50, 30,31,32,50, 64,64,64,180, 201,202], 148);
  const opened = await ask({ kind: 'texture-initialize', dds, mipCount: 2 });
  const painted = await ask({ kind: 'texture-paint', lease: 'test', stamp: opened.frame.stamp,
    brush: { mip: 1, x: 0, y: 0, radius: 0, rgb: [77,88,99] } });
  assert.equal(painted.frame.changedPixels, 1);
  assert.deepEqual(painted.frame.rgba, Uint8Array.from([77,88,99,180]));
  await assert.rejects(ask({ kind: 'texture-export', lease: 'test', stamp: opened.frame.stamp }), /SCENE_StaleState/);
  const saved = Buffer.from((await ask({ kind: 'texture-export', lease: 'test', stamp: painted.frame.stamp })).dds);
  assert.deepEqual(saved.subarray(0,164), dds.subarray(0,164));
  assert.deepEqual(saved.subarray(164), Buffer.from([77,88,99,180,201,202]));
  const reverted = await ask({ kind: 'texture-undo', lease: 'test', mip: 1, stamp: painted.frame.stamp });
  assert.equal(reverted.frame.changedPixels, 0);
  assert.deepEqual(Buffer.from((await ask({ kind: 'texture-export', lease: 'test', stamp: reverted.frame.stamp })).dds), dds);
});
