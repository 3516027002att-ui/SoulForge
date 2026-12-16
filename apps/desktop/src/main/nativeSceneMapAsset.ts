import type { NativeSceneKey } from '@soulforge/shared';
import { buildNativeModelSurface } from './nativeSceneModelProjection.js';
import type {
  NativeMapModelBinding, NativeMapSurfaceProjection,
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
  if (result?.ok !== true || !payload || input.part.family !== 'part' || !sha(payload.sourceHash)) return undefined;
  const owner = record(payload.mapBinding);
  if (input.kind === 'mapbnd' && (!owner || owner.modelName !== input.stem || !sha(owner.outerHash) || !sha(owner.binderHash)
      || typeof owner.entryIndex !== 'number' || !Number.isInteger(owner.entryIndex) || owner.entryIndex < 0
      || owner.entryIndex > 0x7fff_ffff)) return undefined;
  const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 0x7fff_ffff;
  const { empty, unsupported, variants, budget } = payload;
  if (!integer(empty) || !integer(unsupported) || !integer(variants) || !integer(budget) ||
      !Array.isArray(payload.chunks) || payload.chunks.length > 128) return undefined;
  const chunks: NativeMapSurfaceProjection['chunks'] = [];
  let triangleCount = 0, vertexCount = 0;
  const seen = new Set<string>();
  for (const raw of payload.chunks) {
    const row = record(raw);
    if (!row || row.sourceHash !== payload.sourceHash || !integer(row.meshIndex) || !integer(row.faceSet) ||
        !integer(row.vertexCount) || !integer(row.indexCount) || typeof row.materialIndex !== 'number') return undefined;
    const id = String(row.meshIndex) + ':' + String(row.faceSet);
    if (seen.has(id)) return undefined;
    seen.add(id);
    const model = buildNativeModelSurface({ mount: input.mount, resource: input.resource, layer: input.layer,
      mesh: row.meshIndex, response: { ok: true, data: row } });
    const surface = model?.surfaces?.[0];
    if (!surface) return undefined;
    const {skin: _s, materialSource: _m, uvSets: _u, ...staticSurface} = surface;
    chunks.push({ surface: { ...staticSurface, key: input.part },
      source: { part: input.part, modelOffset: input.binding.modelOffset, resource: input.resource,
        revision: payload.sourceHash as string, mesh: row.meshIndex, materialSlot: row.materialIndex, faceSet: row.faceSet,
        ...(input.kind === 'mapbnd' && owner ? {outerRevision: owner.outerHash as string, binderEntry: owner.entryIndex as number} : {}) } });
    triangleCount += row.indexCount / 3;
    vertexCount += row.vertexCount;
  }
  if (triangleCount > 70_000 || vertexCount > 150_000) return undefined;
  return { chunks, triangleCount, vertexCount, status: { chunks: chunks.length, instances: 0, omittedInstances: 0, empty, unsupported, variants, budget } };
}
