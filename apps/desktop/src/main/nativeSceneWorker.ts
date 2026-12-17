import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type {
  NativeSceneInstance, NativeSceneSource, NativeSceneSurface, NativeSceneWorkerCommand, NativeSceneWorkerReply,
  NativeSceneWorkerValue, NativeTextureInstance
} from './nativeSceneWorkerTypes.js';
import { decodeNativeMapDraft, decodeNativeSkinDraft, NATIVE_MOTION_PROJECT_MAX_BYTES, NATIVE_SKIN_GLB_MAX_BYTES,
  type NativeMotionFootRequest, type NativeMotionResult,
  type NativeSceneObject } from '@soulforge/shared';

interface NativeMotionInstance { sample(times: number[], foot?: NativeMotionFootRequest): NativeMotionResult }
interface Module {
  NativeScene: new(source: NativeSceneSource, rows: NativeSceneObject[], surfaces?: NativeSceneSurface[]) => NativeSceneInstance;
  NativeMotion: new(project: unknown) => NativeMotionInstance;
  NativeTexture: new(dds: Buffer, expectedMips: number) => NativeTextureInstance;
}
const port = parentPort;
if (!port) throw new Error('SCENE_WORKER_PORT_REQUIRED');
const binding = createRequire(import.meta.url)((workerData as { addon: string }).addon) as Module;
let scene: NativeSceneInstance | undefined;
let total = 0;
let parked = false;
let motion: NativeMotionInstance | undefined;
let texture: NativeTextureInstance | undefined;

function ready(active: NativeSceneInstance): NativeSceneWorkerValue {
  const bounds = active.bounds();
  return { kind: 'ready', state: active.state(), total, ...(bounds ? { bounds } : {}) };
}
function toNativeSurface(surface: NativeSceneSurface): NativeSceneSurface {
  const buffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    ...surface, positions: buffer(surface.positions), indices: buffer(surface.indices),
    sourcePrimitives: buffer(surface.sourcePrimitives),
    ...(surface.skin ? { skin: { ...surface.skin, weights: buffer(surface.skin.weights), joints: buffer(surface.skin.joints) } } : {}),
    ...(surface.uvSets ? { uvSets: surface.uvSets.map(buffer) } : {}),
  };
}

// Both consumers use the same byte limit and native project schema. Keep
// parsed tracks inside the worker and reuse the bound sampler on every seek.
function withMotion<T>(text: string, accept: (project: unknown) => T): T {
  if (Buffer.byteLength(text) > NATIVE_MOTION_PROJECT_MAX_BYTES) throw new Error('SCENE_Capacity');
  try { return accept(JSON.parse(text)); }
  catch (error) {
    if (error instanceof Error && /^SCENE_[A-Za-z]+$/.test(error.message)) throw error;
    throw new Error('SCENE_MotionSchema');
  }
}

function dispatch(command: NativeSceneWorkerCommand): NativeSceneWorkerValue {
  if (command.kind === 'texture-initialize') {
    const { dds, mipCount } = command;
    const candidate = new binding.NativeTexture(Buffer.from(dds.buffer, dds.byteOffset, dds.byteLength), mipCount);
    const frame = candidate.frame(0);
    texture = candidate;
    return { kind: 'texture-frame', frame };
  }
  if (command.kind === 'texture-frame' || command.kind === 'texture-paint'
      || command.kind === 'texture-undo' || command.kind === 'texture-export') {
    if (!texture) throw new Error('SCENE_Closed');
    if (command.kind === 'texture-frame') return { kind: 'texture-frame', frame: texture.frame(command.mip) };
    if (command.kind === 'texture-paint') return { kind: 'texture-frame', frame: texture.paint(command.stamp, command.brush) };
    if (command.kind === 'texture-undo') return { kind: 'texture-frame', frame: texture.undo(command.stamp, command.mip) };
    return { kind: 'texture-dds', dds: texture.exportDds(command.stamp) };
  }
  if (command.kind === 'motion-initialize') {
    return withMotion<NativeSceneWorkerValue>(command.project, project => {
      const candidate = new binding.NativeMotion(project);
      const result = candidate.sample([0]);
      motion = candidate;
      return { kind: 'motion', result };
    });
  }
  if (command.kind === 'motion-sample') {
    if (!motion) throw new Error('SCENE_Closed');
    return { kind: 'motion', result: motion.sample([command.time], command.foot) };
  }
  if (command.kind === 'initialize') {
    const surfaces = command.projection.surfaces?.map(toNativeSurface);
    scene = new binding.NativeScene(command.projection.source, command.projection.rows, surfaces);
    total = command.projection.rows.length;
    parked = false;
    return ready(scene);
  }
  if (!scene) throw new Error('SCENE_Closed');
  if (command.kind === 'rebind') {
    scene.resetView();
    parked = false;
    return ready(scene);
  }
  if (command.kind === 'park') {
    scene.resetView();
    parked = true;
    return { kind: 'parked' };
  }
  if (command.kind === 'draft') return { kind: 'draft', changes: scene.draft(), weights: scene.skinDraft() };
  if (parked) throw new Error('SCENE_Closed');
  switch (command.kind) {
    case 'install-map-model': return { kind: 'state', state: scene.installMapModel(command.stamp,
      command.chunks.map(chunk => ({ ...chunk, surface: toNativeSurface(chunk.surface) })), command.peers) };
    case 'install-map-surface': return { kind: 'state', state: scene.installMapSurface(command.stamp,
      toNativeSurface(command.projection.surface), command.projection.source) };
    case 'map-draft-export': return { kind: 'map-draft', draft: decodeNativeMapDraft(scene.exportMapDraft(command.stamp)) };
    case 'map-draft-review': return { kind: 'map-draft-review', current: scene.reviewMapDraft(command.stamp, command.draft) };
    case 'map-draft-apply': return { kind: 'state', state: scene.applyMapDraft(command.stamp, command.draft) };
    case 'rehearse-map': return { kind: 'rehearsed-map', evidence: scene.rehearseMap(command.stamp) };
    case 'material-preview': {
      const input = command.input;
      return { kind: 'state', state: scene.previewMaterial(command.stamp, input
        ? { ...input, dds: Buffer.from(input.dds.buffer, input.dds.byteOffset, input.dds.byteLength) } : undefined) };
    }
    case 'list': return { kind: 'list', rows: scene.list(command.first, command.size) };
    case 'frame': {
      const frame = scene.frame(command.layout, command.camera);
      return { kind: 'frame', frame: frame.stamp, rgba: frame.rgba };
    }
    case 'present':
      scene.present(command.frame);
      return { kind: 'presented' };
    case 'pick': return { kind: 'state', state: scene.pick(command.frame, command.sequence, command.x, command.y) };
    case 'select': return { kind: 'state', state: scene.select(command.stamp, command.key ?? undefined) };
    case 'set': return { kind: 'state', state: scene.set(command.stamp, command.key, command.field, command.value) };
    case 'skin-motion-open': {
      const active = scene;
      return { kind: 'state', state: withMotion(command.project, project => active.skinMotionOpen(command.stamp, project)) };
    }
    case 'skin-motion-seek': return { kind: 'state', state: scene.skinMotionSeek(command.stamp, command.time, command.placeRoot) };
    case 'skin-motion-close': return { kind: 'state', state: scene.skinMotionClose(command.stamp) };
    case 'skin-draft-export': return { kind: 'skin-draft', draft: decodeNativeSkinDraft(scene.exportSkinDraft(command.stamp)) };
    case 'skin-draft-review': return { kind: 'skin-draft-review',
      current: scene.reviewSkinDraft(command.stamp, command.draft, command.locked) };
    case 'skin-draft-apply': return { kind: 'state', state: scene.applySkinDraft(command.stamp, command.draft, command.locked) };
    case 'skin-vertex': return { kind: 'skin-vertex', vertex: scene.skinVertex(command.stamp, command.slot) };
    case 'skin-glb-export': {
      const glb = scene.exportSkinGlb(command.stamp);
      if (glb.byteLength > NATIVE_SKIN_GLB_MAX_BYTES) throw new Error('SCENE_Capacity');
      return { kind: 'skin-glb', stamp: command.stamp, glb };
    }
    case 'skin-rig': return { kind: 'skin-rig', rig: scene.skinRig(command.stamp) };
    case 'skin-transfer': return { kind: 'state', state: scene.skinTransfer(command.stamp, command.slot,
      command.donor, command.receiver, command.units, command.locked) };
    case 'skin-pose': return { kind: 'state', state: scene.skinPose(command.stamp, command.bone, command.degrees) };
    case 'undo': return { kind: 'state', state: scene.undo(command.stamp) };
    case 'redo': return { kind: 'state', state: scene.redo(command.stamp) };
  }
}

port.on('message', ({ id, command }: { id: number; command: NativeSceneWorkerCommand }) => {
  try {
    const value = dispatch(command);
    const reply: NativeSceneWorkerReply = { id, ok: true, value };
    // napi::Buffer owns the Rust Vec; transfer only the actual full allocation.
    const bytes = value.kind === 'frame' ? value.rgba : value.kind === 'texture-frame' ? value.frame.rgba
      : value.kind === 'texture-dds' ? value.dds : undefined;
    if (bytes?.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
      try { port.postMessage(reply, [bytes.buffer]); return; }
      catch (error) {
        if (!(error instanceof Error) || error.name !== 'DataCloneError') throw error;
      }
    }
    port.postMessage(reply);
  } catch (error) {
    const message = error instanceof Error && /^SCENE_[A-Za-z]+$/.test(error.message) ? error.message : 'SCENE_WorkerFailed';
    const reply: NativeSceneWorkerReply = { id, ok: false, error: message };
    port.postMessage(reply);
  }
});
