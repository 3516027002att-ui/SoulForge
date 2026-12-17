/** Bounded view/draft commands. Caller never supplies a native path or file writer. */
export type NativeSceneFamily = 'part' | 'region' | 'model';
export type NativeSceneField = `${'position' | 'rotation' | 'scale'}-${'x' | 'y' | 'z'}`;
export type NativeSceneVector = [number, number, number];

export interface NativeSceneKey { family: NativeSceneFamily; offset: string }
export interface NativeSceneObject {
  key: NativeSceneKey;
  label: string;
  position: NativeSceneVector;
  rotationDegrees?: NativeSceneVector;
  scale?: NativeSceneVector;
}

export interface NativeSceneStamp { scene: string; serial: string }
export interface NativeSceneLayout { epoch: string; width: number; height: number }
export interface NativeSceneFrameStamp {
  viewport: string; sequence: string; state: NativeSceneStamp; layout: NativeSceneLayout;
}
export interface NativeSceneCamera {
  center: NativeSceneVector; yawRadians: number; pitchRadians: number; pixelsPerUnit: number;
}
export interface NativeSceneState {
  stamp: NativeSceneStamp;
  selected?: NativeSceneObject;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  skinAvailable?: boolean;
  skinMotion?: NativeSkinMotion;
  skinBounds?: NativeSceneBounds;
  pickedSurface?: { faceSet: number; primitiveStart: number; frameDraw: number; vertices: number[]; mapIdentity?: NativeMapSurfaceSource };
  mapSurface?: NativeMapSurfaceSource;
  mapResidency?: { models: number; instances: number; evictedModels: number };
  mapModelStatus?: NativeMapModelStatus;
  materialSource?: NativeMaterialSource;
  uvSets?: number;
  materialPreview?: { uv: number; mip: number; wrap: 'clamp' | 'repeat' };
}
export interface NativeMaterialSource {
  slot: number; name: string; shader: string; textures: Array<{ slot: number; role: string; name: string }>;
}
export interface NativeMaterialInput { dds: Uint8Array; uv: number; mip: number; wrap: 'clamp' | 'repeat' }
export interface NativeMapModelStatus {
  chunks: number; instances: number; omittedInstances: number; empty: number; unsupported: number; variants: number; budget: number;
}
export interface NativeMapSurfaceSource {
  part: NativeSceneKey; modelOffset: string; resource: string; revision: string;
  outerRevision?: string; binderEntry?: number; mesh: number; materialSlot: number; faceSet: number;
}
export interface NativeSceneBounds { min: NativeSceneVector; max: NativeSceneVector }
export interface NativeSceneChange {
  key: NativeSceneKey; field: NativeSceneField; before: number; after: number;
}

/** Upper bound for the standalone, self-contained skin GLB. */
export const NATIVE_SKIN_GLB_MAX_BYTES = 24 * 1024 * 1024;

/** A portable, inert field delta. Session IDs and native file access stay in the host. */
export const NATIVE_SCENE_DRAFT_MAX_BYTES = 1024 * 1024;
export interface NativeDraftSource {
  resource: string;
  layer: 'base' | 'overlay' | 'project';
  revision: string;
  outerRevision?: string;
}
export interface NativeMapDraft {
  kind: 'soulforge-map-draft';
  schema: 1;
  source: NativeDraftSource;
  changes: NativeSceneChange[];
}

export interface NativeSkinDraft {
  kind: 'soulforge-skin-draft';
  schema: 1;
  source: NativeDraftSource;
  mesh: number;
  faceSet: number;
  weights: NativeSkinChange[];
}
export interface NativeWeightReview { current: number; conflict: boolean }

export interface NativeSkinVertex {
  slot: number;
  lanes: Array<{ lane: number; weight: number; bone?: number; label?: string }>;
}
export interface NativeSkinChange { vertex: number; lane: number; bone: number; before: number; after: number }
export interface NativeSceneRehearsal { fields: number; appliedReadback: number; restoredReadback: number }
export interface NativeSceneRigDefinition {
  revision: string;
  bones: Array<{
    slot: number; parent?: number; label: string;
    reference: { translation: NativeSceneVector; rotation: [number, number, number, number]; scale: NativeSceneVector };
  }>;
}

/** Read-only projection of an explicit motion plan. No source edit authority. */
export interface NativeMotionFootRequest { bone: number; point: NativeSceneVector; start: number; end: number }
export const NATIVE_MOTION_PROJECT_MAX_BYTES = 4 * 1024 * 1024;
export interface NativeMotionCapturedSource {
  schema: 1;
  method: 'native-interleaved' | 'sampled-grid';
  capture: {
    taeOuterHash: string;
    taeDocumentRevision: string;
    animationOuterHash: string;
    animationEntryIndex: number;
    animationEntryId: number;
    animationHkxHash: string;
    animationObjectOffset: number;
    bindingObjectOffset: number;
    skeletonHkxHash: string;
    skeletonObjectOffset: number;
  };
  source: { revision: string; bones: Array<{ slot: number; label?: string; parent?: number }> };
  clip: { revision: string; duration: number; tracks: unknown[]; root: { kind: 'unknown' } };
}

export function decodeNativeMotionCapturedSource(value: unknown): NativeMotionCapturedSource | undefined {
  try {
    const candidate = record(value);
    if (candidate.schema !== 1 || (candidate.method !== 'native-interleaved' && candidate.method !== 'sampled-grid')) return undefined;
    const capture = record(candidate.capture);
    for (const field of ['taeOuterHash', 'taeDocumentRevision', 'animationOuterHash', 'animationHkxHash', 'skeletonHkxHash']) {
      if (!/^[a-f0-9]{64}$/i.test(text(capture[field], 64))) return undefined;
    }
    for (const field of ['animationEntryIndex', 'animationObjectOffset', 'bindingObjectOffset', 'skeletonObjectOffset']) {
      natural(capture[field], 0x7fff_ffff);
    }
    const entryId = number(capture.animationEntryId);
    if (!Number.isInteger(entryId) || entryId < -0x8000_0000 || entryId > 0x7fff_ffff) return undefined;
    const source = record(candidate.source);
    const clip = record(candidate.clip);
    if (!text(source.revision, 1024).startsWith('hkx-rig:') || !text(clip.revision, 1024).startsWith('hkx-clip:')
      || !Array.isArray(source.bones) || !source.bones.length || source.bones.length > 1024
      || !Array.isArray(clip.tracks) || !clip.tracks.length || clip.tracks.length > source.bones.length
      || number(clip.duration) < 0 || number(clip.duration) > 36_000 || record(clip.root).kind !== 'unknown') return undefined;
    // Rust checks the full bone topology, transforms, and track coverage on open.
    return value as NativeMotionCapturedSource;
  } catch { return undefined; }
}

/** A target-only plan can never replace the active source capture or clip. */
export function assembleNativeMotionTarget(value: unknown, input: NativeMotionCapturedSource): Record<string, unknown> | undefined {
  try {
    const target = record(value);
    if (target.schema !== 1 || target.sourceRevision !== input.source.revision || target.clipRevision !== input.clip.revision
        || target.source !== undefined || target.clip !== undefined || !Array.isArray(target.mappings)) return undefined;
    return { schema: 1, source: input.source, clip: input.clip, target: record(target.target),
      mappings: target.mappings, rootPolicy: record(target.rootPolicy) };
  } catch { return undefined; }
}
/** Compact motion cursor for the deformed mesh. Bone matrices stay in Rust. */
export interface NativeSkinMotion {
  sourceRevision: string;
  targetRevision: string;
  clipRevision: string;
  time: number;
  duration: number;
  rootStatus: 'known' | 'unknown';
  sourceRoot?: NativeSceneVector;
  targetRoot?: NativeSceneVector;
  placeRoot: boolean;
  sourceScaleChanged: boolean;
}

export interface NativeMotionResult {
  kind: 'retargeted-projection';
  sourceRevision: string;
  targetRevision: string;
  clipRevision: string;
  duration: number;
  frames: Array<{
    time: number;
    target: Array<{
      slot: number;
      parent?: number;
      joint: NativeSceneVector;
      local: { translation: NativeSceneVector; rotation: [number, number, number, number]; scale: NativeSceneVector };
    }>;
    rootStatus: 'unknown' | 'known';
    targetRoot?: NativeSceneVector;
    sourceScaleChanged: boolean;
  }>;
  foot?: { horizontalDistance: number; verticalChange: number };
  footUnavailable?: 'root-unknown';
}

export type NativeMotionRequest =
  | { kind: 'motion-open'; project: string }
  | { kind: 'motion-sample'; lease: string; time: number; foot?: NativeMotionFootRequest }
  | { kind: 'motion-close'; lease: string };

export interface NativeTextureBrush {
  mip: number; x: number; y: number; radius: number; rgb: [number, number, number]; alpha?: number;
}
export interface NativeTextureSource {
  resource: string; revision: string; outerHash: string; index: number; dataOffset: number; ddsHash: string;
}
export interface NativeTextureFrame {
  stamp: NativeSceneStamp; width: number; height: number; mip: number; mipCount: number;
  space: 'srgb' | 'linear'; alphaEditable: boolean; changedPixels: number; rgba: Uint8Array;
}
export type NativeTextureRequest =
  | { kind: 'texture-open'; resource: string; revision: string; index: number }
  | { kind: 'texture-frame'; lease: string; mip: number }
  | { kind: 'texture-paint'; lease: string; stamp: NativeSceneStamp; brush: NativeTextureBrush }
  | { kind: 'texture-undo'; lease: string; stamp: NativeSceneStamp; mip: number }
  | { kind: 'texture-export'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'texture-discard'; lease: string };

export type NativeSceneRequest =
  | NativeMotionRequest
  | NativeTextureRequest
  | { kind: 'availability' }
  | { kind: 'open-map'; resource: string }
  | { kind: 'open-model'; resource: string; mesh: number }
  | { kind: 'map-surface'; lease: string; stamp: NativeSceneStamp; key: NativeSceneKey }
  | { kind: 'discard'; lease: string }
  | { kind: 'park'; lease: string }
  | { kind: 'list'; lease: string; first: number; size: number }
  | { kind: 'frame'; lease: string; layout: NativeSceneLayout; camera: NativeSceneCamera }
  | { kind: 'present'; lease: string; frame: NativeSceneFrameStamp }
  | { kind: 'pick'; lease: string; frame: NativeSceneFrameStamp; sequence: string; x: number; y: number }
  | { kind: 'select'; lease: string; stamp: NativeSceneStamp; key: NativeSceneKey | null }
  | { kind: 'set'; lease: string; stamp: NativeSceneStamp; key: NativeSceneKey; field: NativeSceneField; value: number }
  | { kind: 'draft'; lease: string }
  | { kind: 'map-draft-export'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'map-draft-review' | 'map-draft-apply'; lease: string; stamp: NativeSceneStamp; draft: NativeMapDraft }
  | { kind: 'rehearse-map'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'material-preview'; lease: string; stamp: NativeSceneStamp; input?: NativeMaterialInput }
  | { kind: 'skin-draft-export'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'skin-draft-review' | 'skin-draft-apply'; lease: string; stamp: NativeSceneStamp; draft: NativeSkinDraft; locked: number[] }
  | { kind: 'skin-motion-open'; lease: string; stamp: NativeSceneStamp; project: string }
  | { kind: 'skin-motion-seek'; lease: string; stamp: NativeSceneStamp; time: number; placeRoot: boolean }
  | { kind: 'skin-motion-close'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'skin-vertex'; lease: string; stamp: NativeSceneStamp; slot: number }
  | { kind: 'skin-rig'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'skin-glb-export'; lease: string; stamp: NativeSceneStamp }
  | { kind: 'skin-transfer'; lease: string; stamp: NativeSceneStamp; slot: number; donor: number; receiver: number; units: number; locked: number[] }
  | { kind: 'skin-pose'; lease: string; stamp: NativeSceneStamp; bone: number; degrees: number }
  | { kind: 'undo' | 'redo'; lease: string; stamp: NativeSceneStamp };

export type NativeSceneAction = Exclude<NativeSceneRequest, NativeMotionRequest | NativeTextureRequest | {
  kind: 'availability' | 'open-map' | 'open-model' | 'discard' | 'park' | 'map-surface'
}>;

export type NativeSceneFailure =
  | 'unavailable' | 'invalid' | 'busy' | 'source-unavailable' | 'stale'
  | 'draft-pending' | 'limit' | 'unsupported-field' | 'incompatible-rig' | 'unknown-root' | 'worker-failed';

export type NativeSceneReply =
  | { ok: false; code: NativeSceneFailure; pending?: { resource: string; lease: string } }
  | { ok: true; kind: 'availability'; available: boolean }
  | { ok: true; kind: 'motion-opened'; lease: string; result: NativeMotionResult }
  | { ok: true; kind: 'motion-sampled'; lease: string; result: NativeMotionResult }
  | { ok: true; kind: 'motion-closed' }
  | { ok: true; kind: 'map-model-empty'; status: NativeMapModelStatus }
  | { ok: true; kind: 'texture-opened'; lease: string; frame: NativeTextureFrame; source: NativeTextureSource }
  | { ok: true; kind: 'texture-frame'; frame: NativeTextureFrame }
  | { ok: true; kind: 'texture-dds'; dds: Uint8Array; source: NativeTextureSource }
  | { ok: true; kind: 'texture-closed' }
  | { ok: true; kind: 'opened'; lease: string; revision: string; state: NativeSceneState; total: number; omitted: number; bounds?: NativeSceneBounds }
  | { ok: true; kind: 'closed' | 'parked' | 'presented' }
  | { ok: true; kind: 'list'; rows: NativeSceneObject[] }
  | { ok: true; kind: 'frame'; frame: NativeSceneFrameStamp; rgba: Uint8Array }
  | { ok: true; kind: 'state'; state: NativeSceneState }
  | { ok: true; kind: 'skin-draft'; draft: NativeSkinDraft }
  | { ok: true; kind: 'skin-draft-review'; current: NativeWeightReview[] }
  | { ok: true; kind: 'skin-vertex'; vertex: NativeSkinVertex }
  | { ok: true; kind: 'skin-rig'; rig: NativeSceneRigDefinition }
  | { ok: true; kind: 'skin-glb'; stamp: NativeSceneStamp; glb: Uint8Array }
  | { ok: true; kind: 'draft'; resource: string; revision: string; changes: NativeSceneChange[]; weights?: NativeSkinChange[] }
  | { ok: true; kind: 'map-draft'; draft: NativeMapDraft }
  | { ok: true; kind: 'map-draft-review'; current: number[] }
  | { ok: true; kind: 'rehearsed-map'; evidence: NativeSceneRehearsal };

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('native-scene-record');
  return value as Record<string, unknown>;
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('native-scene-number');
  return value;
}
function natural(value: unknown, maximum: number): number {
  const v = number(value);
  if (!Number.isSafeInteger(v) || v < 0 || v > maximum) throw new TypeError('native-scene-range');
  return v;
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max ||
      [...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new TypeError('native-scene-text');
  return value;
}
function id(value: unknown): string {
  const s = text(value, 20);
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new TypeError('native-scene-id');
  return s;
}
function key(value: unknown): NativeSceneKey {
  const r = record(value);
  if (r.family !== 'part' && r.family !== 'region' && r.family !== 'model') throw new TypeError('native-scene-family');
  return { family: r.family, offset: id(r.offset) };
}
function stamp(value: unknown): NativeSceneStamp {
  const r = record(value);
  return { scene: id(r.scene), serial: id(r.serial) };
}
function layout(value: unknown): NativeSceneLayout {
  const r = record(value);
  const width = natural(r.width, 2048);
  const height = natural(r.height, 2048);
  if (!width || !height || width * height > 1_048_576) throw new TypeError('native-scene-layout');
  return { epoch: id(r.epoch), width, height };
}
function frame(value: unknown): NativeSceneFrameStamp {
  const r = record(value);
  return { viewport: id(r.viewport), sequence: id(r.sequence), state: stamp(r.state), layout: layout(r.layout) };
}
function camera(value: unknown): NativeSceneCamera {
  const r = record(value);
  if (!Array.isArray(r.center) || r.center.length !== 3) throw new TypeError('native-scene-center');
  return {
    center: [number(r.center[0]), number(r.center[1]), number(r.center[2])],
    yawRadians: number(r.yawRadians), pitchRadians: number(r.pitchRadians), pixelsPerUnit: number(r.pixelsPerUnit),
  };
}

function only(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const r = record(value);
  if (Object.keys(r).some(name => !fields.includes(name))) throw new TypeError('native-draft-property');
  return r;
}
function draftSource(value: unknown): NativeDraftSource {
  const s = only(value, ['resource', 'layer', 'revision', 'outerRevision']);
  const resource = text(s.resource, 1024);
  const path = decodeURIComponent(resource.slice('file://'.length));
  if (!resource.startsWith('file://') || /[\\:\u0000-\u001f\u007f]/u.test(path) ||
      path.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
      (s.layer !== 'base' && s.layer !== 'overlay' && s.layer !== 'project')) throw new TypeError('native-draft-source');
  const hash = (v: unknown): string => {
    const digest = text(v, 64);
    if (!/^[a-f0-9]{64}$/i.test(digest)) throw new TypeError('native-draft-hash');
    return digest;
  };
  return { resource, layer: s.layer, revision: hash(s.revision),
    ...(s.outerRevision === undefined ? {} : { outerRevision: hash(s.outerRevision) }) };
}
function sceneField(value: unknown): NativeSceneField {
  if (typeof value !== 'string' || !/^(position|rotation|scale)-[xyz]$/.test(value)) throw new TypeError('native-scene-field');
  return value as NativeSceneField;
}

export function decodeNativeMapDraft(value: unknown): NativeMapDraft {
  const r = only(value, ['kind', 'schema', 'source', 'changes']);
  if (r.kind !== 'soulforge-map-draft' || r.schema !== 1 || !Array.isArray(r.changes) ||
      !r.changes.length || r.changes.length > 4096) throw new TypeError('native-map-draft');
  const source = draftSource(r.source);
  const seen = new Set<string>();
  const changes: NativeSceneChange[] = [];
  for (const item of r.changes) {
    const c = only(item, ['key', 'field', 'before', 'after']);
    const target = key(only(c.key, ['family', 'offset']));
    const field = sceneField(c.field);
    const identity = [target.family, target.offset, field].join(':');
    const before = natural(c.before, 0xffff_ffff);
    const after = natural(c.after, 0xffff_ffff);
    if (target.family === 'model' || target.offset === '0' || BigInt(target.offset) > 0xffff_ffff_ffff_ffffn ||
        seen.has(identity) || before === after || (before & 0x7f800000) === 0x7f800000 ||
        (after & 0x7f800000) === 0x7f800000) throw new TypeError('native-map-delta');
    seen.add(identity);
    changes.push({ key: target, field, before, after });
  }
  return { kind: r.kind, schema: r.schema, source, changes };
}

export function decodeNativeSkinDraft(value: unknown): NativeSkinDraft {
  const r = only(value, ['kind', 'schema', 'source', 'mesh', 'faceSet', 'weights']);
  if (r.kind !== 'soulforge-skin-draft' || r.schema !== 1 || !Array.isArray(r.weights) ||
      !r.weights.length || r.weights.length > 8192) throw new TypeError('native-skin-draft');
  const source = draftSource(r.source);
  const mesh = natural(r.mesh, 65_535);
  const faceSet = natural(r.faceSet, 1_048_576);
  const groups = new Map<number, { lanes: Set<number>; bones: Set<number>; before: number; after: number }>();
  const weights: NativeSkinChange[] = [];
  for (const item of r.weights) {
    const row = only(item, ['vertex', 'lane', 'bone', 'before', 'after']);
    const vertex = natural(row.vertex, 99_999);
    const lane = natural(row.lane, 3);
    const bone = natural(row.bone, 511);
    const before = natural(row.before, 254);
    const after = natural(row.after, 254);
    const group = groups.get(vertex) ?? { lanes: new Set<number>(), bones: new Set<number>(), before: 0, after: 0 };
    if (!before || !after || before === after || group.lanes.has(lane) || group.bones.has(bone)) {
      throw new TypeError('native-skin-delta');
    }
    group.lanes.add(lane);
    group.bones.add(bone);
    group.before += before;
    group.after += after;
    groups.set(vertex, group);
    weights.push({ vertex, lane, bone, before, after });
  }
  // Untouched lanes remain in the original. Rust rechecks the complete vector and the joint bindings.
  for (const { before, after } of groups.values()) {
    if (before !== after || before > 255) throw new TypeError('native-skin-balance');
  }
  return { kind: r.kind, schema: r.schema, source, mesh, faceSet, weights };
}

function lockedBones(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > 512) throw new TypeError('native-skin-lock');
  const locked = Array.from(value, v => natural(v, 511));
  if (new Set(locked).size !== locked.length) throw new TypeError('native-skin-lock');
  return locked;
}

export function decodeNativeSceneRequest(input: unknown): NativeSceneRequest {
  const r = record(input);
  const kind = r.kind;
  if (kind === 'availability') return { kind };
  if (kind === 'open-map') return { kind, resource: text(r.resource, 1024) };
  if (kind === 'open-model') return { kind, resource: text(r.resource, 1024), mesh: natural(r.mesh, 65_535) };
  if (kind === 'texture-open') {
    const revision = text(r.revision, 64);
    if (!/^[a-f0-9]{64}$/i.test(revision)) throw new TypeError('native-texture-version');
    return { kind, resource: text(r.resource, 1024), index: natural(r.index, 100_000), revision };
  }
  if (kind === 'motion-open' || kind === 'skin-motion-open') {
    if (typeof r.project !== 'string' || !r.project.length || r.project.length > NATIVE_MOTION_PROJECT_MAX_BYTES) {
      throw new TypeError('native-motion-project');
    }
    return kind === 'motion-open' ? { kind, project: r.project } : {
      kind, project: r.project, lease: text(r.lease, 64), stamp: stamp(r.stamp),
    };
  }
  const lease = text(r.lease, 64);
  switch (kind) {
    case 'skin-motion-close': return { kind, lease, stamp: stamp(r.stamp) };
    case 'skin-motion-seek': {
      const time = number(r.time);
      if (time < 0 || time > 36_000 || typeof r.placeRoot !== 'boolean') throw new TypeError('native-skin-time');
      return { kind, lease, stamp: stamp(r.stamp), time, placeRoot: r.placeRoot };
    }
    case 'skin-draft-export': return { kind, lease, stamp: stamp(r.stamp) };
    case 'skin-draft-apply': case 'skin-draft-review':
      return { kind, lease, stamp: stamp(r.stamp), draft: decodeNativeSkinDraft(r.draft), locked: lockedBones(r.locked) };
    case 'map-draft-export': return { kind, lease, stamp: stamp(r.stamp) };
    case 'map-draft-apply': case 'map-draft-review':
      return { kind, lease, stamp: stamp(r.stamp), draft: decodeNativeMapDraft(r.draft) };
    case 'material-preview': {
      if (r.input === undefined) return { kind, lease, stamp: stamp(r.stamp) };
      const b = record(r.input);
      if (!(b.dds instanceof Uint8Array) || b.dds.byteLength < 148 || b.dds.byteLength > 8 * 1024 * 1024 ||
          (b.wrap !== 'clamp' && b.wrap !== 'repeat')) throw new TypeError('native-material-input');
      return { kind, lease, stamp: stamp(r.stamp), input: {
        dds: b.dds, uv: natural(b.uv, 3), mip: natural(b.mip, 32), wrap: b.wrap,
      } };
    }
    case 'texture-frame': return { kind, lease, mip: natural(r.mip, 32) };
    case 'texture-discard': return { kind, lease };
    case 'texture-export': return { kind, lease, stamp: stamp(r.stamp) };
    case 'texture-undo': return { kind, lease, stamp: stamp(r.stamp), mip: natural(r.mip, 32) };
    case 'texture-paint': {
      const b = record(r.brush);
      if (!Array.isArray(b.rgb) || b.rgb.length !== 3) throw new TypeError('native-texture-brush');
      return { kind, lease, stamp: stamp(r.stamp), brush: {
        x: natural(b.x, 2048), y: natural(b.y, 2048), mip: natural(b.mip, 32), radius: natural(b.radius, 32),
        rgb: [natural(b.rgb[0], 255), natural(b.rgb[1], 255), natural(b.rgb[2], 255)],
        ...(b.alpha === undefined ? {} : { alpha: natural(b.alpha, 255) }),
      } };
    }
    case 'map-surface': return { kind, lease, stamp: stamp(r.stamp), key: key(r.key) };
    case 'motion-close': return { kind, lease };
    case 'motion-sample': {
      const time = number(r.time);
      if (r.foot === undefined) return { kind, lease, time };
      const foot = record(r.foot);
      if (!Array.isArray(foot.point) || foot.point.length !== 3) throw new TypeError('native-motion-foot');
      return { kind, lease, time, foot: { bone: natural(foot.bone, 0xffff_ffff),
        point: [number(foot.point[0]), number(foot.point[1]), number(foot.point[2])],
        start: number(foot.start), end: number(foot.end) } };
    }
    case 'park': case 'discard': case 'draft': return { kind, lease };
    case 'list': return { kind, lease, first: natural(r.first, 65_536), size: natural(r.size, 256) };
    case 'frame': return { kind, lease, layout: layout(r.layout), camera: camera(r.camera) };
    case 'present': return { kind, lease, frame: frame(r.frame) };
    case 'pick': return { kind, lease, frame: frame(r.frame), sequence: id(r.sequence), x: natural(r.x, 2048), y: natural(r.y, 2048) };
    case 'select': return { kind, lease, stamp: stamp(r.stamp), key: r.key === null ? null : key(r.key) };
    case 'undo': case 'redo': case 'skin-rig': case 'skin-glb-export': case 'rehearse-map': return { kind, lease, stamp: stamp(r.stamp) };
    case 'skin-vertex': return { kind, lease, stamp: stamp(r.stamp), slot: natural(r.slot, 99_999) };
    case 'skin-pose': return { kind, lease, stamp: stamp(r.stamp), bone: natural(r.bone, 511), degrees: number(r.degrees) };
    case 'skin-transfer': {
      return { kind, lease, stamp: stamp(r.stamp), slot: natural(r.slot, 99_999),
        donor: natural(r.donor, 3), receiver: natural(r.receiver, 3), units: natural(r.units, 255),
        locked: lockedBones(r.locked) };
    }
    case 'set': return { kind, lease, stamp: stamp(r.stamp), key: key(r.key), field: sceneField(r.field), value: number(r.value) };
    default: throw new TypeError('native-scene-command');
  }
}
