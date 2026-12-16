import type {
  NativeMapSurfaceSource, NativeMotionFootRequest, NativeMotionResult,
  NativeSceneAction, NativeSceneBounds, NativeSceneCamera, NativeSceneChange, NativeSceneField,
  NativeSceneFrameStamp, NativeSceneKey, NativeSceneLayout, NativeSceneObject, NativeSceneRigDefinition,
  NativeSceneRehearsal, NativeSceneStamp, NativeSceneState, NativeSkinChange, NativeSkinVertex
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
}
export interface NativeSceneProjection {
  source: NativeSceneSource;
  rows: NativeSceneObject[];
  omitted: number;
  surfaces?: NativeSceneSurface[];
  mapModels?: ReadonlyMap<string, NativeMapModelBinding>;
}
export interface NativeMapModelBinding { modelName: string; modelOffset: string }
export interface NativeMapSurfaceProjection { surface: NativeSceneSurface; source: NativeMapSurfaceSource }
export type NativeSceneWorkerCommand =
  | { kind: 'initialize'; projection: NativeSceneProjection }
  | { kind: 'rebind' | 'park' }
  | { kind: 'motion-initialize'; project: string }
  | { kind: 'motion-sample'; time: number; foot?: NativeMotionFootRequest }
  | { kind: 'install-map-surface'; stamp: NativeSceneStamp; projection: NativeMapSurfaceProjection }
  | NativeSceneAction;
export type NativeSceneWorkerValue =
  | { kind: 'ready'; state: NativeSceneState; total: number; bounds?: NativeSceneBounds }
  | { kind: 'parked' | 'presented' }
  | { kind: 'motion'; result: NativeMotionResult }
  | { kind: 'rehearsed-map'; evidence: NativeSceneRehearsal }
  | { kind: 'list'; rows: NativeSceneObject[] }
  | { kind: 'frame'; frame: NativeSceneFrameStamp; rgba: Uint8Array }
  | { kind: 'state'; state: NativeSceneState }
  | { kind: 'skin-vertex'; vertex: NativeSkinVertex }
  | { kind: 'skin-rig'; rig: NativeSceneRigDefinition }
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
  installMapSurface(stamp: NativeSceneStamp, surface: NativeSceneSurface, source: NativeMapSurfaceSource): NativeSceneState;
  rehearseMap(stamp: NativeSceneStamp): NativeSceneRehearsal;
  skinTransfer(stamp: NativeSceneStamp, slot: number, donor: number, receiver: number,
    units: number, locked: number[]): NativeSceneState;
  skinPose(stamp: NativeSceneStamp, bone: number, degrees: number): NativeSceneState;
  skinDraft(): NativeSkinChange[];
}
