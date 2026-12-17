// Compare identical synthetic native workloads on the same host. Timings include
// the named boundary only and are deliberately excluded from correctness gates.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';

const addon = fileURLToPath(new URL('../apps/desktop/.native/scene_engine.node', import.meta.url));
const { NativeScene, NativeMotion } = createRequire(import.meta.url)(addon);
const workerFile = new URL('../apps/desktop/out/main/nativeSceneWorker.js', import.meta.url);
const count = 100_000;
const width = 400;
const boneCount = 512;
const key = { family: 'model', offset: '0' };
const frame = { kind: 'frame', layout: { epoch: '1', width: 960, height: 540 },
  camera: { center: [0,0,0], yawRadians: 0, pitchRadians: 0, pixelsPerUnit: 250 } };
const source = { mount: 'benchmark', resource: 'file://synthetic.flver', revision: 'a'.repeat(64), layer: 'project' };

function projection() {
  const bones = Array.from({ length: boneCount }, (_, index) => ({
    index, parentIndex: Math.floor((index - 1) / 2), name: 'joint-' + index,
    translation: [0,0,0], rotation: [0,0,0], scale: [1,1,1],
    referenceFkMatrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1],
  }));
  const positions = Buffer.alloc(count * 12);
  const joints = Buffer.alloc(count * 8);
  const weights = Buffer.alloc(count * 4);
  const triangles = (width - 1) * (count / width - 1);
  const indices = Buffer.alloc(triangles * 12);
  const sourcePrimitives = Buffer.alloc(triangles * 4);
  for (let i = 0, tri = 0; i < count; i++) {
    const col = i % width;
    positions.writeFloatLE(col / 125 - 1.6, i * 12);
    positions.writeFloatLE(Math.floor(i / width) / 125 - 1, i * 12 + 4);
    weights.set([100, 80, 50, 25], i * 4);
    for (let k = 0; k < 4; k++) joints.writeUInt16LE((Math.floor(i / 8) + k) % boneCount, i * 8 + k * 2);
    if (col + 1 === width || i + width >= count) continue;
    indices.writeUInt32LE(i, tri * 12);
    indices.writeUInt32LE(i + 1, tri * 12 + 4);
    indices.writeUInt32LE(i + width, tri * 12 + 8);
    sourcePrimitives.writeUInt32LE(tri * 3, tri * 4);
    tri++;
  }
  return { source, rows: [{ key, label: 'grid', position: [0,0,0] }], omitted: 0,
    surfaces: [{ key, positions, indices, sourcePrimitives, indexBytes: 4, color: [70,120,220],
      faceSet: 1, skin: { weights, joints, bones } }] };
}

function project(target) {
  const tracks = target.bones.map(({ slot: bone, reference }) => ({
    bone, keys: Array.from({ length: 12 }, (_, i) => {
      const time = i / 11;
      const angle = Math.sin(time * 2 + bone * .03) * time * .025;
      return { time, local: { ...reference, rotation: [0, Math.sin(angle), 0, Math.cos(angle)] } };
    }),
  }));
  return { schema: 1, source: { ...target, revision: 'synthetic-source' }, target,
    clip: { duration: 1, revision: 'synthetic-clip', tracks, missingUsesRest: true, root: { kind: 'unknown' } },
    mappings: target.bones.map(({ slot }) => ({ source: slot, target: slot, axes: [0,0,0,1] })),
    rootPolicy: { kind: 'in-place' } };
}

const digest = data => createHash('sha256').update(data).digest('hex').slice(0, 24);
const print = (name, times) => {
  times.sort((a,b) => a - b);
  const p = fraction => times[Math.ceil(fraction * times.length) - 1].toFixed(3);
  console.log(name, 'p50=' + p(.5) + 'ms p95=' + p(.95) + 'ms');
};
async function measure(name, action, samples = 48) {
  const times = [];
  for (let i = 0; i < samples + 8; i++) {
    const start = performance.now();
    await action(i);
    const ms = performance.now() - start;
    if (i >= 8) times.push(ms);
  }
  print(name, times);
}

const input = projection();
const scene = new NativeScene(input.source, input.rows, input.surfaces);
let state = scene.state();
assert.ok(state.skinAvailable);
const plan = project(scene.skinRig(state.stamp));
const motion = new NativeMotion(plan);
console.log('vertices', count, 'triangles', input.surfaces[0].sourcePrimitives.length / 4,
  'bones', boneCount, 'pixels', frame.layout.width * frame.layout.height);
await measure('retarget + JS projection', i => motion.sample([(i % 30) / 29]));
await measure('pose + deform', i => { state = scene.skinPose(state.stamp, 1, (i % 30) - 15); }, 96);
state = scene.skinPose(state.stamp, 1, 15);
let image;
await measure('render + present', () => {
  image = scene.frame(frame.layout, frame.camera);
  scene.present(image.stamp);
});
const expected = digest(image.rgba);
console.log('manual-pose digest', expected, 'bytes', image.rgba.byteLength);
const channels = new MessageChannel();
try {
  for (const transfer of [false, true]) {
    let bytes = new Uint8Array(image.rgba);
    await measure(transfer ? 'owned array transfer' : 'structured clone', async () => {
      const received = once(channels.port2, 'message');
      channels.port1.postMessage(bytes, transfer ? [bytes.buffer] : []);
      if (transfer) assert.equal(bytes.byteLength, 0);
      [bytes] = await received;
    });
    assert.equal(digest(bytes), expected);
  }
} finally {
  channels.port1.close();
  channels.port2.close();
}

const worker = new Worker(workerFile, { workerData: { addon } });
let id = 0;
async function ask(command) {
  const pending = once(worker, 'message', { signal: AbortSignal.timeout(15_000) });
  worker.postMessage({ id: ++id, command });
  const [reply] = await pending;
  assert.equal(reply.id, id);
  assert.equal(reply.ok, true, reply.error);
  return reply.value;
}
try {
  const result = await ask({ kind: 'initialize', projection: input });
  const posed = await ask({ kind: 'skin-pose', stamp: result.state.stamp, bone: 1, degrees: 15 });
  let resultFrame;
  await measure('production worker render + round trip + present', async () => {
    resultFrame = await ask(frame);
    assert.equal((await ask({ kind: 'present', frame: resultFrame.frame })).kind, 'presented');
  });
  assert.equal(digest(resultFrame.rgba), expected);
  assert.deepEqual(resultFrame.frame.state, posed.state.stamp);
  console.log('worker digest', digest(resultFrame.rgba));

  const projectText = JSON.stringify(plan);
  const motionSamples = 48;
  assert.ok(Buffer.byteLength(projectText) <= 4 * 1024 * 1024);
  const sampleAt = i => (i % 30) / 29;
  state = scene.skinMotionOpen(state.stamp, plan);
  await measure('native retarget + mesh projection', i => {
    state = scene.skinMotionSeek(state.stamp, sampleAt(i), false);
  }, motionSamples);
  image = scene.frame(frame.layout, frame.camera);
  scene.present(image.stamp);
  const animated = digest(image.rgba);
  assert.notEqual(animated, expected);
  let active = await ask({ kind: 'skin-motion-open', stamp: posed.state.stamp, project: projectText });
  await measure('production worker retarget + deform + render + round trip + present', async i => {
    const time = sampleAt(i);
    active = await ask({ kind: 'skin-motion-seek', stamp: active.state.stamp, time, placeRoot: false });
    assert.equal(active.state.skinMotion.time, time);
    resultFrame = await ask(frame);
    assert.equal((await ask({ kind: 'present', frame: resultFrame.frame })).kind, 'presented');
  }, motionSamples);
  assert.deepEqual(resultFrame.frame.state, active.state.stamp);
  assert.equal(digest(resultFrame.rgba), animated);
  assert.deepEqual(active.state.skinMotion, state.skinMotion);
  console.log('motion digest', animated);

  // One-off export is never on the playback path. Include structured
  // cloning in the worker measurement and compare complete file bytes.
  let direct, snapshot;
  await measure('bind GLB generation', () => { direct = scene.exportSkinGlb(state.stamp); }, 24);
  await measure('production worker bind GLB + round trip', async () => {
    snapshot = await ask({ kind: 'skin-glb-export', stamp: active.state.stamp });
  }, 24);
  assert.equal(snapshot.kind, 'skin-glb');
  assert.deepEqual(snapshot.stamp, active.state.stamp);
  assert.equal(digest(snapshot.glb), digest(direct));
  console.log('bind GLB digest', digest(direct), 'bytes', direct.byteLength);
} finally {
  await worker.terminate();
}
