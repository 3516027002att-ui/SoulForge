import type { NativeSceneKey } from '@soulforge/shared';
import { buildNativeModelSurface } from './nativeSceneModelProjection.js';
import type {
  NativeMapModelBinding, NativeMapSurfaceProjection, NativeSceneSource,
} from './nativeSceneWorkerTypes.js';

type Layer = 'overlay' | 'base';
type AssetKind = 'flver' | 'mapbnd';
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

export function buildNativeSelectedMapSurface(input: {
  mount: string; layer: Layer; resource: string; part: NativeSceneKey;
  binding: NativeMapModelBinding; kind: AssetKind; stem: string; response: unknown;
}): NativeMapSurfaceProjection | undefined {
  const result = record(input.response);
  const payload = record(result?.data);
  if (result?.ok !== true || !payload || input.part.family !== 'part' || payload.meshIndex !== 0 || !sha(payload.sourceHash)) return undefined;
  const owner = record(payload.mapBinding);
  if (input.kind === 'mapbnd' && (!owner || owner.modelName !== input.stem || !sha(owner.outerHash) || !sha(owner.binderHash)
      || typeof owner.entryIndex !== 'number' || !Number.isInteger(owner.entryIndex) || owner.entryIndex < 0
      || owner.entryIndex > 0x7fff_ffff)) return undefined;
  const model = buildNativeModelSurface({
    mount: input.mount, resource: input.resource, layer: input.layer as NativeSceneSource['layer'],
    mesh: 0, response: input.response,
  });
  const surface = model?.surfaces?.[0];
  if (!surface || typeof payload.materialIndex !== 'number') return undefined;
  // Map surfaces are inspected, not edited as loose FLVER files. Do not pass skin or write authority.
  const { skin: _skin, materialSource: _material, uvSets: _uv, ...staticSurface } = surface;
  return { surface: { ...staticSurface, key: input.part },
    source: { part: input.part, modelOffset: input.binding.modelOffset, resource: input.resource,
      revision: payload.sourceHash, mesh: 0, materialSlot: payload.materialIndex, faceSet: surface.faceSet,
      ...(input.kind === 'mapbnd' && owner
        ? { outerRevision: owner.outerHash as string, binderEntry: owner.entryIndex as number } : {}) } };
}
