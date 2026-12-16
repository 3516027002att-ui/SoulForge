import assert from 'node:assert/strict';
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
