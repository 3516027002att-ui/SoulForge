import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildNativeTextureSource } from '../apps/desktop/src/main/nativeTextureSource.ts';
import test from 'node:test';
import { buildNativeModelSurface } from '../apps/desktop/src/main/nativeSceneModelProjection.ts';

function meshInput() {
  const p = Buffer.alloc(36);
  p.writeFloatLE(-1, 0); p.writeFloatLE(1, 12); p.writeFloatLE(1, 28);
  const indices = Buffer.from([0,0,1,0,2,0]);
  const primitive = Buffer.alloc(4);
  primitive.writeUInt32LE(6);
  return { meshIndex: 2, sourceHash: 'bb'.repeat(32), vertexCount: 3, materialIndex: 9, faceSet: 7,
    indexCount: 3, indexBytes: 2, positionsBase64: p.toString('base64'), indicesBase64: indices.toString('base64'),
    nativePrimitivesBase64: primitive.toString('base64') };
}

const open = data => buildNativeModelSurface({
  mount: 'm2', resource: 'model/x.flver', layer: 'overlay', mesh: 2, response: { ok: true, data },
});
test('the preview keeps the format-owned primitive offset and face set without reversing the display order', () => {
  const scene = open(meshInput());
  assert.deepEqual(scene.rows[0].key, { family: 'model', offset: '2' });
  assert.equal(scene.surfaces[0].faceSet, 7);
  assert.equal(scene.surfaces[0].sourcePrimitives.readUInt32LE(0), 6);
});
test('a missing primitive map or a mismatched child never invents a preview association', () => {
  assert.equal(open({ ...meshInput(), nativePrimitivesBase64: '' }), undefined);
  assert.equal(open({ ...meshInput(), meshIndex: 1 }), undefined);
  assert.deepEqual(open({ ...meshInput(), geometryEmpty: true }).surfaces, []);
});

test('a TPF paint projection binds the exact native slot, source version and raw DDS hash', () => {
  const raw = Buffer.alloc(169, 0xaa);
  const hash = createHash('sha256').update(raw).digest('hex');
  const revision = 'b'.repeat(64);
  const wire = { textureIndex: 9, sourceHash: revision, outerHash: 'c'.repeat(64), dataOffset: 512,
    dataSize: raw.length, mipCount: 2, ddsHash: hash, ddsBase64: raw.toString('base64') };
  const bound = buildNativeTextureSource('texture', revision, 9, wire);
  assert.deepEqual(bound.dds, raw);
  assert.equal(bound.source.dataOffset, 512);
  assert.equal(buildNativeTextureSource('texture', revision, 8, wire), undefined);
  assert.equal(buildNativeTextureSource('texture', '9'.repeat(64), 9, wire), undefined);
  assert.equal(buildNativeTextureSource('texture', revision, 9, { ...wire, ddsBase64: Buffer.alloc(169, 0xbb).toString('base64') }), undefined);
});
