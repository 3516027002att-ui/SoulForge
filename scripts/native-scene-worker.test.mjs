import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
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
});
