import type { NativeFlverBone, NativeFlverSkin, NativeSceneProjection, NativeSceneSource, NativeSceneSurface } from './nativeSceneWorkerTypes.js';
import type { NativeMaterialSource } from '@soulforge/shared';

const MAX_VERTICES = 100_000;
const MAX_INDICES = 300_000;

function record(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}
function boundedBase64(value: unknown, exactBytes: number): Buffer | undefined {
  if (typeof value !== 'string' || !Number.isSafeInteger(exactBytes) || exactBytes < 1 ||
      value.length !== 4 * Math.ceil(exactBytes / 3)) return undefined;
  const data = Buffer.from(value, 'base64');
  return data.length === exactBytes ? data : undefined;
}
function integer(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && minimum <= value && value <= maximum;
}

function finiteVector(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(v => typeof v === 'number' && Number.isFinite(v));
}
function sourceMaterial(value: unknown, slot: number): NativeMaterialSource | undefined {
  const row = record(value);
  const label = (item: unknown): item is string => typeof item === 'string' && item.length <= 256 && !/[\u0000-\u001f]/u.test(item);
  if (!row || row.slot !== slot || slot < 0 || !label(row.name) || !label(row.shader) ||
      !Array.isArray(row.textures) || row.textures.length > 32) return undefined;
  const textures: NativeMaterialSource['textures'] = [];
  const known = new Set<number>();
  for (const input of row.textures) {
    const texture = record(input);
    if (!texture || !integer(texture.slot, 0, 1_048_576) || known.has(texture.slot)
        || !label(texture.role) || !label(texture.name)) return undefined;
    known.add(texture.slot);
    textures.push({ slot: texture.slot, role: texture.role, name: texture.name });
  }
  return { slot, name: row.name, shader: row.shader, textures };
}
function skinProjection(value: unknown, vertices: number): NativeFlverSkin | undefined {
  const data = record(value);
  if (!data || !Array.isArray(data.bones) || data.bones.length < 1 || data.bones.length > 512) return undefined;
  const weights = boundedBase64(data.weights, vertices * 4);
  const joints = boundedBase64(data.joints, vertices * 8);
  if (!weights || !joints) return undefined;
  const bones: NativeFlverBone[] = [];
  const seen = new Set<number>();
  for (const input of data.bones) {
    const bone = record(input);
    if (!bone || !integer(bone.index, 0, data.bones.length - 1) || seen.has(bone.index) ||
        !integer(bone.parentIndex, -1, data.bones.length - 1) || bone.parentIndex === bone.index ||
        typeof bone.name !== 'string' || bone.rotationOrder !== 'XZY' ||
        !finiteVector(bone.translation) || !finiteVector(bone.rotation) || !finiteVector(bone.scale) ||
        !Array.isArray(bone.referenceFkMatrix) || bone.referenceFkMatrix.length !== 16 ||
        !bone.referenceFkMatrix.every(v => typeof v === 'number' && Number.isFinite(v))) return undefined;
    seen.add(bone.index);
    bones.push({ index: bone.index, parentIndex: bone.parentIndex, name: bone.name,
      translation: bone.translation, rotation: bone.rotation, scale: bone.scale, referenceFkMatrix: bone.referenceFkMatrix });
  }
  return { weights, joints, bones };
}

/** Native bridge owns FLVER interpretation; this only copies its already verified projection. */
export function buildNativeModelSurface(input: {
  mount: string; resource: string; layer: NativeSceneSource['layer'];
  mesh: number; response: unknown;
}): NativeSceneProjection | undefined {
  const result = record(input.response);
  const mesh = record(result?.data);
  if (result?.ok !== true || !mesh || mesh.meshIndex !== input.mesh ||
      typeof mesh.sourceHash !== 'string' || !/^[a-f0-9]{64}$/i.test(mesh.sourceHash) ||
      !integer(mesh.vertexCount, 0, MAX_VERTICES) || !integer(mesh.materialIndex, -1, 1_048_576)) return undefined;
  const key = { family: 'model' as const, offset: String(input.mesh) };
  const source: NativeSceneSource = { mount: input.mount, resource: input.resource, layer: input.layer, revision: mesh.sourceHash };
  const row = { key, label: `网格 ${input.mesh} · 材质槽 ${mesh.materialIndex}`, position: [0,0,0] as [number,number,number] };
  if (mesh.geometryEmpty === true) {
    return { source, rows: [{ ...row, label: `${row.label} · 空拓扑` }], omitted: 0, surfaces: [] };
  }

  if (!integer(mesh.faceSet, 0, 1_048_576) || !integer(mesh.indexCount, 3, MAX_INDICES) ||
      mesh.indexCount % 3 !== 0 || (mesh.indexBytes !== 2 && mesh.indexBytes !== 4)) return undefined;
  const positions = boundedBase64(mesh.positionsBase64, mesh.vertexCount * 12);
  const indices = boundedBase64(mesh.indicesBase64, mesh.indexCount * mesh.indexBytes);
  const sourcePrimitives = boundedBase64(mesh.nativePrimitivesBase64, mesh.indexCount / 3 * 4);
  if (!positions || !indices || !sourcePrimitives) return undefined;

  const skin = skinProjection(mesh.exactSkin, mesh.vertexCount);
  const material = sourceMaterial(mesh.sourceMaterial, mesh.materialIndex);
  const uv = material && Array.isArray(mesh.nativeUvSetsBase64) &&
    mesh.nativeUvSetsBase64.length > 0 && mesh.nativeUvSetsBase64.length <= 4
    ? mesh.nativeUvSetsBase64.map(value => boundedBase64(value, mesh.vertexCount as number * 8)) : [];
  const surface: NativeSceneSurface = {
    key, faceSet: mesh.faceSet, indexBytes: mesh.indexBytes, positions, indices, sourcePrimitives,
    color: [116 + (mesh.materialIndex & 15), 154, 187],
    ...(skin ? { skin } : {}),
    ...(material ? { materialSource: material } : {}),
    ...(uv.length && uv.every((item): item is Buffer => item !== undefined) ? { uvSets: uv } : {}),
  };
  return { source, rows: [row], omitted: 0, surfaces: [surface] };
}
