import type { NativeSceneKey, NativeSceneObject, NativeSceneVector } from '@soulforge/shared';
import type { NativeSceneProjection, NativeSceneSource } from './nativeSceneWorkerTypes.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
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
      rows.push({
        key, label: p.name.slice(0, 256), position,
        ...(rotationDegrees ? { rotationDegrees } : {}), ...(scale ? { scale } : {}),
      });
    }
  }

  return {
    source: { mount: input.mount, resource: input.resource, layer: input.layer, revision: map.sourceHash },
    rows, omitted,
  };
}
