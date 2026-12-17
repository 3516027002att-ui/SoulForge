import type {
  NativeMaterialInput, NativeMaterialSource,
  NativeMapDraft, NativeMapModelStatus, NativeMapSurfaceSource, NativeMotionFootRequest, NativeMotionResult,
  NativeSceneAction, NativeSceneBounds, NativeSceneCamera, NativeSceneChange, NativeSceneField,
  NativeSceneFrameStamp, NativeSceneKey, NativeSceneLayout, NativeSceneObject, NativeSceneRigDefinition,
  NativeSceneRehearsal, NativeSceneStamp, NativeSceneState, NativeSkinChange, NativeSkinDraft, NativeSkinVertex, NativeWeightReview,
  NativeTextureBrush, NativeTextureFrame, NativeTextureRequest, NativeTextureSource
} from '@soulforge/shared';

/** Trusted main -> worker only. The public schema never has a file/module path. */
export interface NativeSceneSource {
  mount: string; resource: string; layer: 'project' | 'overlay' | 'base'; revision: string; outerRevision?: string;
}
export interface NativeFlverBone {
  index: number;
  name: string;
  parentIndex: number;
  translation: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  referenceFkMatrix: number[];
}
export interface NativeFlverSkin {
  weights: Uint8Array;
  joints: Uint8Array;
  bones: NativeFlverBone[];
}
export interface NativeSceneSurface {
  key: NativeSceneKey;
  faceSet: number;
  indexBytes: 2 | 4;
  positions: Uint8Array;
  indices: Uint8Array;
  sourcePrimitives: Uint8Array;
  color: [number, number, number];
  skin?: NativeFlverSkin;
  uvSets?: Uint8Array[];
  materialSource?: NativeMaterialSource;
}
export interface NativeSceneProjection {
  source: NativeSceneSource;
  rows: NativeSceneObject[];
  omitted: number;
  surfaces?: NativeSceneSurface[];
  mapModels?: ReadonlyMap<string, NativeMapModelBinding>;
}
export interface NativeMapModelBinding { modelName: string; modelOffset: string }
export interface NativeMapChunk { surface: NativeSceneSurface; source: NativeMapSurfaceSource }
export interface NativeMapSurfaceProjection {
  chunks: NativeMapChunk[]; status: NativeMapModelStatus; triangleCount: number; vertexCount: number;
}
export interface NativeTextureProjection { dds: Uint8Array; mipCount: number; source: NativeTextureSource }
export type NativeSceneWorkerCommand =
  | { kind: 'initialize'; projection: NativeSceneProjection }
  | { kind: 'rebind' | 'park' }
  | { kind: 'motion-initialize'; project: string }
  | { kind: 'motion-sample'; time: number; foot?: NativeMotionFootRequest }
  | { kind: 'install-map-surface'; stamp: NativeSceneStamp; projection: NativeMapChunk }
  | { kind: 'install-map-model'; stamp: NativeSceneStamp; chunks: NativeMapChunk[]; peers: NativeSceneKey[] }
  | { kind: 'texture-initialize'; dds: Uint8Array; mipCount: number }
  | Exclude<NativeTextureRequest, { kind: 'texture-open' | 'texture-discard' }>
  | NativeSceneAction;
export type NativeSceneWorkerValue =
  | { kind: 'ready'; state: NativeSceneState; total: number; bounds?: NativeSceneBounds }
  | { kind: 'parked' | 'presented' }
  | { kind: 'motion'; result: NativeMotionResult }
  | { kind: 'map-draft'; draft: NativeMapDraft }
  | { kind: 'map-draft-review'; current: number[] }
  | { kind: 'rehearsed-map'; evidence: NativeSceneRehearsal }
  | { kind: 'texture-frame'; frame: NativeTextureFrame }
  | { kind: 'texture-dds'; dds: Uint8Array }
  | { kind: 'list'; rows: NativeSceneObject[] }
  | { kind: 'frame'; frame: NativeSceneFrameStamp; rgba: Uint8Array }
  | { kind: 'state'; state: NativeSceneState }
  | { kind: 'skin-draft'; draft: NativeSkinDraft }
  | { kind: 'skin-draft-review'; current: NativeWeightReview[] }
  | { kind: 'skin-vertex'; vertex: NativeSkinVertex }
  | { kind: 'skin-rig'; rig: NativeSceneRigDefinition }
  | { kind: 'skin-glb'; stamp: NativeSceneStamp; glb: Uint8Array }
  | { kind: 'draft'; changes: NativeSceneChange[]; weights?: NativeSkinChange[] };
export type NativeSceneWorkerReply =
  | { id: number; ok: true; value: NativeSceneWorkerValue }
  | { id: number; ok: false; error: string };
export interface NativeSceneInstance {
  state(): NativeSceneState;
  list(first: number, size: number): NativeSceneObject[];
  bounds(): NativeSceneBounds | undefined;
  resetView(): void;
  frame(layout: NativeSceneLayout, camera: NativeSceneCamera): { stamp: NativeSceneFrameStamp; rgba: Buffer };
  present(stamp: NativeSceneFrameStamp): void;
  pick(frame: NativeSceneFrameStamp, sequence: string, x: number, y: number): NativeSceneState;
  select(stamp: NativeSceneStamp, key?: NativeSceneKey): NativeSceneState;
  set(stamp: NativeSceneStamp, key: NativeSceneKey, field: NativeSceneField, value: number): NativeSceneState;
  undo(stamp: NativeSceneStamp): NativeSceneState;
  redo(stamp: NativeSceneStamp): NativeSceneState;
  draft(): NativeSceneChange[];
  skinVertex(stamp: NativeSceneStamp, slot: number): NativeSkinVertex;
  skinRig(stamp: NativeSceneStamp): NativeSceneRigDefinition;
  installMapModel(stamp: NativeSceneStamp, chunks: NativeMapChunk[], peers: NativeSceneKey[]): NativeSceneState;
  installMapSurface(stamp: NativeSceneStamp, surface: NativeSceneSurface, source: NativeMapSurfaceSource): NativeSceneState;
  exportMapDraft(stamp: NativeSceneStamp): NativeMapDraft;
  reviewMapDraft(stamp: NativeSceneStamp, draft: NativeMapDraft): number[];
  applyMapDraft(stamp: NativeSceneStamp, draft: NativeMapDraft): NativeSceneState;
  rehearseMap(stamp: NativeSceneStamp): NativeSceneRehearsal;
  previewMaterial(stamp: NativeSceneStamp, input?: NativeMaterialInput): NativeSceneState;
  skinTransfer(stamp: NativeSceneStamp, slot: number, donor: number, receiver: number,
    units: number, locked: number[]): NativeSceneState;
  skinPose(stamp: NativeSceneStamp, bone: number, degrees: number): NativeSceneState;
  exportSkinGlb(stamp: NativeSceneStamp): Buffer;
  exportSkinDraft(stamp: NativeSceneStamp): NativeSkinDraft;
  reviewSkinDraft(stamp: NativeSceneStamp, draft: NativeSkinDraft, locked: number[]): NativeWeightReview[];
  applySkinDraft(stamp: NativeSceneStamp, draft: NativeSkinDraft, locked: number[]): NativeSceneState;
  skinMotionOpen(stamp: NativeSceneStamp, project: unknown): NativeSceneState;
  skinMotionSeek(stamp: NativeSceneStamp, time: number, placeRoot: boolean): NativeSceneState;
  skinMotionClose(stamp: NativeSceneStamp): NativeSceneState;
  skinDraft(): NativeSkinChange[];
}
export interface NativeTextureInstance {
  frame(mip: number): NativeTextureFrame;
  paint(stamp: NativeSceneStamp, brush: NativeTextureBrush): NativeTextureFrame;
  undo(stamp: NativeSceneStamp, mip: number): NativeTextureFrame;
  exportDds(stamp: NativeSceneStamp): Buffer;
}
