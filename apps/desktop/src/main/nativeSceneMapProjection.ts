import type { NativeSceneKey, NativeSceneObject, NativeSceneVector } from '@soulforge/shared';
import type { NativeMapModelBinding, NativeSceneProjection, NativeSceneSource } from './nativeSceneWorkerTypes.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
export function getNativeMapRevision(response: unknown): string | undefined {
  const packet = asRecord(response);
  const hash = asRecord(packet?.data)?.sourceHash;
  return packet?.ok === true && typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash) ? hash : undefined;
}
function vector(x: unknown, y: unknown, z: unknown): NativeSceneVector | undefined {
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return undefined;
  return [x, y, z].every(v => Number.isFinite(Math.fround(v))) ? [x, y, z] : undefined;
}

/** Read-only subset from the existing native MSB response. Missing positions
 * never become selectable markers at the origin. New slots get no write port. */
export function buildNativeMapPlacement(input: {
  mount: string;
  resource: string;
  layer: NativeSceneSource['layer'];
  response: unknown;
}): NativeSceneProjection | undefined {
  const result = asRecord(input.response);
  const map = asRecord(result?.data);
  if (result?.ok !== true || !map || typeof map.sourceHash !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(map.sourceHash) || !Array.isArray(map.parts) || !Array.isArray(map.regions) ||
      typeof map.partCount !== 'number' || typeof map.regionCount !== 'number' ||
      !Number.isSafeInteger(map.partCount) || !Number.isSafeInteger(map.regionCount) ||
      map.partCount < map.parts.length || map.regionCount < map.regions.length) return undefined;
  if (map.parts.length + map.regions.length > 32_768) return undefined;

  const rows: NativeSceneObject[] = [];
  const mapModels = new Map<string, NativeMapModelBinding>();
  const models = Array.isArray(map.models) && map.models.length === map.modelCount ? map.models : undefined;
  const modelSlots = new Map<number, number>();
  for (const item of models ?? []) {
    const offset = asRecord(item)?.nativeOffset;
    if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0) {
      modelSlots.set(offset, (modelSlots.get(offset) ?? 0) + 1);
    }
  }
  let omitted = map.partCount - map.parts.length + map.regionCount - map.regions.length;
  for (const [family, group] of [['part', map.parts], ['region', map.regions]] as const) {
    const counts = new Map<number, number>();
    for (const value of group) {
      const offset = asRecord(value)?.nativeOffset;
      if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0) {
        counts.set(offset, (counts.get(offset) ?? 0) + 1);
      }
    }
    for (const value of group) {
      const p = asRecord(value);
      const offset = p?.nativeOffset;
      const position = p && p.positionEvidence === true ? vector(p.posX, p.posY, p.posZ) : undefined;
      if (!p || typeof offset !== 'number' || counts.get(offset) !== 1 || !position || typeof p.name !== 'string') {
        omitted++;
        continue;
      }
      const key: NativeSceneKey = { family, offset: String(offset) };
      const rotationDegrees = vector(p.rotX, p.rotY, p.rotZ);
      // An MSB region's shape dimensions are not a part-scale vector.
      const scale = family === 'part' ? vector(p.scaleX, p.scaleY, p.scaleZ) : undefined;
      if (family === 'part' && p.typeId === 0 && scale && rotationDegrees &&
          typeof p.modelIndex === 'number' && Number.isSafeInteger(p.modelIndex) && p.modelIndex >= 0) {
        const model = asRecord(models?.[p.modelIndex]);
        if (model?.typeId === 0 && typeof model.nativeOffset === 'number' && modelSlots.get(model.nativeOffset) === 1
            && typeof model.name === 'string' && /^m\d{6}$/i.test(model.name)) {
          mapModels.set(key.offset, { modelName: model.name, modelOffset: String(model.nativeOffset) });
        }
      }
      rows.push({
        key, label: p.name.slice(0, 256), position,
        ...(rotationDegrees ? { rotationDegrees } : {}), ...(scale ? { scale } : {}),
      });
    }
  }

  return {
    source: { mount: input.mount, resource: input.resource, layer: input.layer, revision: map.sourceHash },
    rows, omitted, ...(mapModels.size ? { mapModels } : {}),
  };
}

type Layer = 'overlay' | 'base';
type AssetKind = 'flver' | 'mapbnd';
/** Limited old-format direct mapping: a native MapPiece slot plus its map directory.
 * Refuse other naming schemes, unrelated folders, fuzzy suffixes and same-layer ties. */
export function selectNativeMapAsset<T extends { relativePath: string }>(
  mapFile: string, binding: NativeMapModelBinding, files: readonly T[],
  layer: (file: T) => Layer | undefined,
): { file: T; layer: Layer; kind: AssetKind; stem: string } | undefined {
  const leaf = mapFile.replaceAll('\\', '/').split('/').at(-1)?.toLowerCase();
  const mapId = leaf?.match(/^(m\d{2}_\d{2}_\d{2}_\d{2})\.msb(?:\.dcx)?$/)?.[1];
  const short = binding.modelName.toLowerCase().match(/^m(\d{6})$/)?.[1];
  if (!mapId || !short) return undefined;
  const stem = `${mapId}_${short}`;
  const prefix = `map/${mapId}/${stem}`;
  const candidates = files.flatMap(file => {
    const path = file.relativePath.replaceAll('\\', '/').toLowerCase();
    const kind: AssetKind | undefined = path === prefix + '.flver' ? 'flver'
      : path === prefix + '.mapbnd' || path === prefix + '.mapbnd.dcx' ? 'mapbnd' : undefined;
    if (!kind) return [];
    const origin = layer(file);
    return origin ? [{ file, layer: origin, kind, stem }] : [];
  });
  const overlay = candidates.filter(candidate => candidate.layer === 'overlay');
  const chosen = overlay.length ? overlay : candidates;
  return chosen.length === 1 ? chosen[0] : undefined;
}
