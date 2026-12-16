import { createHash } from 'node:crypto';
import type { NativeTextureProjection } from './nativeSceneWorkerTypes.js';

const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
export function buildNativeTextureSource(resource: string, revision: string, index: number, value: unknown): NativeTextureProjection | undefined {
  if (!value || typeof value !== 'object' || !sha(revision)) return undefined;
  const record = value as Record<string, unknown>;
  const { sourceHash, ddsHash, outerHash, textureIndex, dataOffset, dataSize, mipCount, ddsBase64 } = record;
  if (sourceHash !== revision || textureIndex !== index || !sha(ddsHash) || !sha(outerHash) ||
      typeof dataOffset !== 'number' || !Number.isInteger(dataOffset) || dataOffset < 16 || dataOffset > 0xffff_ffff ||
      typeof dataSize !== 'number' || !Number.isInteger(dataSize) || dataSize < 148 || dataSize > 8 * 1024 * 1024 ||
      typeof mipCount !== 'number' || !Number.isInteger(mipCount) || mipCount < 1 || mipCount > 32 ||
      typeof ddsBase64 !== 'string' || ddsBase64.length !== Math.ceil(dataSize / 3) * 4) return undefined;
  const dds = Buffer.from(ddsBase64, 'base64');
  if (dds.length !== dataSize || createHash('sha256').update(dds).digest('hex') !== ddsHash) return undefined;
  return { dds, mipCount, source: { resource, revision, index, dataOffset, ddsHash, outerHash } };
}
