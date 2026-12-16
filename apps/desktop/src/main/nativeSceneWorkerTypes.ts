import type {
  NativeSceneAction, NativeSceneBounds, NativeSceneCamera, NativeSceneChange, NativeSceneField,
  NativeSceneFrameStamp, NativeSceneKey, NativeSceneLayout, NativeSceneObject, NativeSceneStamp, NativeSceneState
} from '@soulforge/shared';

/** Trusted main -> worker only. The public schema never has a file/module path. */
export interface NativeSceneSource {
  mount: string; resource: string; layer: 'project' | 'overlay' | 'base'; revision: string; outerRevision?: string;
}
export interface NativeSceneProjection {
  source: NativeSceneSource;
  rows: NativeSceneObject[];
  omitted: number;
}
export type NativeSceneWorkerCommand =
  | { kind: 'initialize'; projection: NativeSceneProjection }
  | { kind: 'rebind' | 'park' }
  | NativeSceneAction;
export type NativeSceneWorkerValue =
  | { kind: 'ready'; state: NativeSceneState; total: number; bounds?: NativeSceneBounds }
  | { kind: 'parked' | 'presented' }
  | { kind: 'list'; rows: NativeSceneObject[] }
  | { kind: 'frame'; frame: NativeSceneFrameStamp; rgba: Uint8Array }
  | { kind: 'state'; state: NativeSceneState }
  | { kind: 'draft'; changes: NativeSceneChange[] };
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
}
