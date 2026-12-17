import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import {
  decodeNativeSceneRequest, type NativeSceneFailure, type NativeSceneKey, type NativeSceneReply,
  type NativeTextureRequest, type NativeTextureSource,
} from '@soulforge/shared';
import type {
  NativeMapModelBinding, NativeMapSurfaceProjection, NativeSceneProjection,
  NativeSceneWorkerCommand, NativeSceneWorkerReply, NativeSceneWorkerValue,
  NativeTextureProjection,
} from '../nativeSceneWorkerTypes.js';

interface Owner { id: number; once(event: 'destroyed', callback: () => void): unknown }
interface Pending {
  id: number;
  resolve(value: NativeSceneWorkerValue): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

class SceneWorker {
  private readonly worker: Worker;
  private pending: Pending | undefined;
  private sequence = 0;
  private closed = false;

  constructor(workerFile: string, addon: string) {
    this.worker = new Worker(workerFile, { workerData: { addon } });
    this.worker.on('message', (message: NativeSceneWorkerReply) => {
      const pending = this.pending;
      if (!pending || pending.id !== message.id) return;
      this.pending = undefined;
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(new Error(message.error));
    });
    this.worker.once('error', () => this.close());
    this.worker.once('exit', () => this.close());
  }

  get busy(): boolean { return this.pending !== undefined; }

  send(command: NativeSceneWorkerCommand): Promise<NativeSceneWorkerValue> {
    if (this.closed) return Promise.reject(new Error('SCENE_WorkerFailed'));
    if (this.pending) return Promise.reject(new Error('SCENE_Busy'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => this.close(), 20_000);
      this.pending = { id, resolve, reject, timer };
      try { this.worker.postMessage({ id, command }); }
      catch { this.close(); }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new Error('SCENE_WorkerFailed'));
      this.pending = undefined;
    }
    void this.worker.terminate().catch(() => undefined);
  }
}

interface Slot {
  worker: SceneWorker;
  mount: string;
  resource: string;
  viewKey: string;
  revision: string;
  omitted: number;
  lease: string;
  dirty: boolean;
  mapModels?: ReadonlyMap<string, NativeMapModelBinding>;
  surfaceLoad?: AbortController;
}

interface OwnerEntry {
  destroyed: boolean;
  opening: boolean;
  slot?: Slot;
  motion?: { worker: SceneWorker; lease: string };
  motionOpening?: boolean;
  texture?: { worker: SceneWorker; lease: string; mount: string; source: NativeTextureSource; dirty: boolean };
  textureOpening?: boolean;
}

interface NativeSceneServiceOptions {
  addonFile: string;
  workerFile: string;
  currentMount(): string | undefined;
  loadMap(mount: string, resource: string): Promise<NativeSceneProjection | undefined>;
  loadModel(mount: string, resource: string, mesh: number): Promise<NativeSceneProjection | undefined>;
  loadMapSurface(
    mount: string, resource: string, revision: string, part: NativeSceneKey,
    binding: NativeMapModelBinding, signal: AbortSignal,
  ): Promise<NativeMapSurfaceProjection | undefined>;
  loadTexture(mount: string, resource: string, revision: string, index: number): Promise<NativeTextureProjection | undefined>;
}
const reject = (code: NativeSceneFailure): NativeSceneReply => ({ ok: false, code });

export function createNativeSceneService(options: NativeSceneServiceOptions) {
  const owners = new Map<number, OwnerEntry>();
  const available = () => existsSync(options.addonFile) && existsSync(options.workerFile);

  function ownerEntry(owner: Owner): OwnerEntry {
    const previous = owners.get(owner.id);
    if (previous) return previous;
    const entry: OwnerEntry = { destroyed: false, opening: false };
    owners.set(owner.id, entry);
    owner.once('destroyed', () => {
      entry.destroyed = true;
      entry.slot?.surfaceLoad?.abort();
      entry.slot?.worker.close();
      entry.motion?.worker.close();
      entry.texture?.worker.close();
      if (owners.get(owner.id) === entry) owners.delete(owner.id);
    });
    return entry;
  }

  function opened(slot: Slot, response: NativeSceneWorkerValue): NativeSceneReply {
    if (response.kind !== 'ready') return reject('worker-failed');
    slot.dirty = response.state.dirty;
    return {
      ok: true, kind: 'opened', lease: slot.lease, revision: slot.revision, state: response.state,
      total: response.total, omitted: slot.omitted, ...(response.bounds ? { bounds: response.bounds } : {}),
    };
  }

  async function open(entry: OwnerEntry, resource: string, mesh?: number): Promise<NativeSceneReply> {
    if (!available()) return reject('unavailable');
    if (entry.opening) return reject('busy');
    const mount = options.currentMount();
    if (!mount) return reject('source-unavailable');
    const existing = entry.slot;
    const viewKey = JSON.stringify([resource, mesh ?? null]);
    if (existing?.worker.busy) return reject('busy');
    if (existing && (existing.viewKey !== viewKey || existing.mount !== mount) && existing.dirty) {
      return { ok: false, code: 'draft-pending', pending: { resource: existing.resource, lease: existing.lease } };
    }
    entry.opening = true;
    let candidate: SceneWorker | undefined;
    try {
      // Preserve an active draft as the original version, including when the user
      // returns via a new React tab. A clean open recaptures the underlying file.
      if (existing && existing.viewKey === viewKey && existing.mount === mount && existing.dirty) {
        const response = await existing.worker.send({ kind: 'rebind' });
        if (entry.destroyed || mount !== options.currentMount()) return reject('stale');
        existing.lease = randomUUID();
        return opened(existing, response);
      }
      const projection = mesh === undefined
        ? await options.loadMap(mount, resource) : await options.loadModel(mount, resource, mesh);
      if (entry.destroyed || mount !== options.currentMount()) return reject('stale');
      if (!projection || projection.source.mount !== mount || projection.source.resource !== resource) {
        return reject('source-unavailable');
      }
      candidate = new SceneWorker(options.workerFile, options.addonFile);
      const { mapModels, ...workerProjection } = projection;
      const response = await candidate.send({ kind: 'initialize', projection: workerProjection });
      if (entry.destroyed || mount !== options.currentMount()) return reject('stale');
      if (response.kind !== 'ready') return reject('worker-failed');
      const slot = {
        worker: candidate, mount, resource, viewKey, revision: projection.source.revision,
        omitted: projection.omitted, lease: randomUUID(), dirty: false, ...(mapModels ? { mapModels } : {}),
      };
      existing?.surfaceLoad?.abort();
      existing?.worker.close();
      entry.slot = slot;
      candidate = undefined;
      return opened(slot, response);
    } finally {
      candidate?.close();
      entry.opening = false;
    }
  }

  async function openMotion(entry: OwnerEntry, project: string): Promise<NativeSceneReply> {
    if (!available()) return reject('unavailable');
    if (entry.motionOpening || entry.motion?.worker.busy) return reject('busy');
    entry.motionOpening = true;
    let candidate: SceneWorker | undefined;
    try {
      candidate = new SceneWorker(options.workerFile, options.addonFile);
      const response = await candidate.send({ kind: 'motion-initialize', project });
      if (entry.destroyed) return reject('stale');
      if (response.kind !== 'motion') return reject('worker-failed');
      const lease = randomUUID();
      entry.motion?.worker.close();
      entry.motion = { worker: candidate, lease };
      candidate = undefined;
      return { ok: true, kind: 'motion-opened', lease, result: response.result };
    } finally {
      candidate?.close();
      entry.motionOpening = false;
    }
  }

  async function openTexture(entry: OwnerEntry, request: Extract<NativeTextureRequest, { kind: 'texture-open' }>): Promise<NativeSceneReply> {
    if (!available()) return reject('unavailable');
    const mount = options.currentMount();
    if (!mount) return reject('source-unavailable');
    if (entry.textureOpening || entry.texture?.worker.busy) return reject('busy');
    const existing = entry.texture;
    const same = existing && existing.mount === mount && existing.source.resource === request.resource &&
      existing.source.revision === request.revision && existing.source.index === request.index;
    if (existing?.dirty && !same) {
      return { ok: false, code: 'draft-pending', pending: { resource: existing.source.resource, lease: existing.lease } };
    }
    entry.textureOpening = true;
    let candidate: SceneWorker | undefined;
    try {
      if (existing?.dirty && same) {
        const back = await existing.worker.send({ kind: 'texture-frame', lease: existing.lease, mip: 0 });
        if (entry.destroyed || entry.texture !== existing || mount !== options.currentMount()) return reject('stale');
        if (back.kind !== 'texture-frame') return reject('worker-failed');
        existing.lease = randomUUID();
        return { ok: true, kind: 'texture-opened', lease: existing.lease, source: existing.source, frame: back.frame };
      }
      const projection = await options.loadTexture(mount, request.resource, request.revision, request.index);
      if (entry.destroyed || mount !== options.currentMount()) return reject('stale');
      if (!projection) return reject('source-unavailable');
      candidate = new SceneWorker(options.workerFile, options.addonFile);
      const response = await candidate.send({ kind: 'texture-initialize', dds: projection.dds, mipCount: projection.mipCount });
      if (entry.destroyed || mount !== options.currentMount()) return reject('stale');
      if (response.kind !== 'texture-frame') return reject('worker-failed');
      const lease = randomUUID();
      existing?.worker.close();
      entry.texture = { worker: candidate, lease, mount, source: projection.source, dirty: false };
      candidate = undefined;
      return { ok: true, kind: 'texture-opened', lease, frame: response.frame, source: projection.source };
    } finally {
      candidate?.close();
      entry.textureOpening = false;
    }
  }

  return async (owner: Owner, input: unknown): Promise<NativeSceneReply> => {
    let request: ReturnType<typeof decodeNativeSceneRequest>;
    try { request = decodeNativeSceneRequest(input); }
    catch { return reject('invalid'); }
    if (request.kind === 'availability') return { ok: true, kind: 'availability', available: available() };
    const entry = ownerEntry(owner);
    try {
      if (request.kind === 'open-map') return await open(entry, request.resource);
      if (request.kind === 'open-model') return await open(entry, request.resource, request.mesh);
      if (request.kind === 'texture-open') return await openTexture(entry, request);
      if (request.kind === 'texture-frame' || request.kind === 'texture-paint' || request.kind === 'texture-undo'
          || request.kind === 'texture-export' || request.kind === 'texture-discard') {
        const texture = entry.texture;
        if (!texture || request.lease !== texture.lease) return reject('stale');
        if (entry.textureOpening) return reject('busy');
        if (request.kind === 'texture-discard') {
          texture.worker.close();
          delete entry.texture;
          return { ok: true, kind: 'texture-closed' };
        }
        if (texture.mount !== options.currentMount()) return reject('stale');
        const response = await texture.worker.send(request);
        if (entry.destroyed || entry.texture !== texture || texture.mount !== options.currentMount()) return reject('stale');
        if (response.kind === 'texture-frame') {
          texture.dirty = response.frame.changedPixels > 0;
          return { ok: true, ...response };
        }
        if (response.kind === 'texture-dds') return { ok: true, ...response, source: texture.source };
        return reject('worker-failed');
      }
      if (request.kind === 'motion-open') return await openMotion(entry, request.project);
      if (request.kind === 'motion-sample' || request.kind === 'motion-close') {
        const motion = entry.motion;
        if (!motion || request.lease !== motion.lease) return reject('stale');
        if (request.kind === 'motion-close') {
          motion.worker.close();
          delete entry.motion;
          return { ok: true, kind: 'motion-closed' };
        }
        const response = await motion.worker.send(request);
        if (entry.destroyed || entry.motion !== motion) return reject('stale');
        if (response.kind !== 'motion') return reject('worker-failed');
        return { ok: true, kind: 'motion-sampled', lease: motion.lease, result: response.result };
      }
      if (entry.opening) return reject('busy');
      const slot = entry.slot;
      if (!slot || request.lease !== slot.lease) return reject('stale');
      if (request.kind === 'discard') {
        slot.surfaceLoad?.abort();
        slot.worker.close();
        delete entry.slot;
        return { ok: true, kind: 'closed' };
      }
      const mount = options.currentMount();
      if (request.kind !== 'draft' && request.kind !== 'park' && slot.mount !== mount) return reject('stale');
      if (request.kind === 'map-surface') {
        const binding = request.key.family === 'part' ? slot.mapModels?.get(request.key.offset) : undefined;
        if (!binding) return reject('source-unavailable');
        slot.surfaceLoad?.abort();
        const load = new AbortController();
        slot.surfaceLoad = load;
        try {
          const projection = await options.loadMapSurface(
            slot.mount, slot.resource, slot.revision, request.key, binding, load.signal,
          );
          if (load.signal.aborted || entry.destroyed || entry.slot !== slot ||
              slot.mount !== options.currentMount() || slot.lease !== request.lease) return reject('stale');
          if (!projection) return reject('source-unavailable');
          if (!projection.chunks.length) return { ok: true, kind: 'map-model-empty', status: projection.status };
          const compatible = [...(slot.mapModels ?? [])].filter(([offset, model]) => offset !== request.key.offset &&
            model.modelOffset === binding.modelOffset && model.modelName === binding.modelName);
          const copies = Math.max(1, Math.min(24, Math.floor(120_000 / projection.triangleCount),
            Math.floor(500_000 / projection.vertexCount)));
          const peers = compatible.slice(0, copies - 1).map(([offset]) => ({ family: 'part' as const, offset }));
          const response = await slot.worker.send({ kind: 'install-map-model', stamp: request.stamp, chunks: projection.chunks, peers });
          if (load.signal.aborted || entry.destroyed || entry.slot !== slot ||
              slot.mount !== options.currentMount() || slot.lease !== request.lease) return reject('stale');
          if (response.kind !== 'state') return reject('worker-failed');
          slot.dirty = response.state.dirty;
          return { ok: true, ...response, state: { ...response.state, mapModelStatus: {
            ...projection.status, instances: peers.length + 1, omittedInstances: compatible.length - peers.length,
          } } };
        } catch (error) {
          if (load.signal.aborted) return reject('stale');
          throw error;
        } finally {
          if (slot.surfaceLoad === load) delete slot.surfaceLoad;
        }
      }
      if (request.kind === 'park') slot.surfaceLoad?.abort();
      const response = await slot.worker.send(request);
      if (entry.destroyed || entry.slot !== slot || request.lease !== slot.lease) return reject('stale');
      if (response.kind === 'state') slot.dirty = response.state.dirty;
      if (request.kind !== 'draft' && request.kind !== 'park' && slot.mount !== options.currentMount()) return reject('stale');
      switch (response.kind) {
        case 'ready': case 'motion': case 'texture-frame': case 'texture-dds': return reject('worker-failed');
        case 'draft': return { ok: true, ...response, resource: slot.resource, revision: slot.revision };
        default: return { ok: true, ...response };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      switch (message) {
        case 'SCENE_StaleState': case 'SCENE_StaleFrame': case 'SCENE_StalePick': case 'SCENE_Closed':
        case 'SCENE_Stale': case 'SCENE_Conflict':
          return reject('stale');
        case 'SCENE_Capacity': return reject('limit');
        case 'SCENE_IncompatibleRig': return reject('incompatible-rig');
        case 'SCENE_RootUnknown': return reject('unknown-root');
        case 'SCENE_UnverifiedTrack': case 'SCENE_UnsupportedSpace': return reject('unsupported-field');
        case 'SCENE_Busy': return reject('busy');
        case 'SCENE_UnsupportedField': case 'SCENE_UnsupportedWeights': case 'SCENE_LockedInfluence':
        case 'SCENE_Unsupported': case 'SCENE_UnsupportedDds': case 'SCENE_IncompleteDds': case 'SCENE_InvalidMaterialPreview':
          return reject('unsupported-field');
        case 'SCENE_InvalidNumber': case 'SCENE_InvalidIdentity': case 'SCENE_InvalidLayout':
        case 'SCENE_InvalidCamera': case 'SCENE_InvalidPage': case 'SCENE_MotionSchema': case 'SCENE_InvalidMapSurface':
        case 'SCENE_InvalidClip': case 'SCENE_InvalidBoneSlot': case 'SCENE_MissingBone':
        case 'SCENE_InvalidRootPolicy': case 'SCENE_InvalidRootTrack': case 'SCENE_InvalidVectorLength':
        case 'SCENE_InvalidTransform': case 'SCENE_DuplicateBone': case 'SCENE_Cycle':
        case 'SCENE_Empty': case 'SCENE_DuplicateField': case 'SCENE_InvalidValue': case 'SCENE_BadBrush':
          return reject('invalid');
        default: return reject('worker-failed');
      }
    }
  };
}
