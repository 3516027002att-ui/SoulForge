import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import test from 'node:test';

test('desktop worker opens a Rust projection, publishes a frame and parks its exact draft', async (t) => {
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
    source: { mount: 'smoke', resource: 'map', revision: 'one', layer: 'project' },
    rows: [{ key, label: 'center', position: [0, 0, 0] }],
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
});
