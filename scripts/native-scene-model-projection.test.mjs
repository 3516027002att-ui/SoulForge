import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildNativeTextureSource } from '../apps/desktop/src/main/nativeTextureSource.ts';
import test from 'node:test';
import { decodeNativeSceneRequest, decodeNativeSkinDraft } from '../packages/shared/src/native-scene-protocol.ts';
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

test('skin motion requests bind the scene stamp, finite time, project size and explicit root choice', () => {
  const stamp = { scene: '3', serial: '1' };
  const base = { lease: 'test', stamp };
  const open = { ...base, kind: 'skin-motion-open', project: '{"schema":1}' };
  const seek = { ...base, kind: 'skin-motion-seek', time: .5, placeRoot: false };
  const close = { ...base, kind: 'skin-motion-close' };
  const glb = { ...base, kind: 'skin-glb-export' };
  assert.deepEqual(decodeNativeSceneRequest({ ...glb, output: 'ignored', source: 'ignored' }), glb);
  for (const request of [open, seek, close, glb]) {
    assert.deepEqual(decodeNativeSceneRequest(request), request);
    assert.throws(() => decodeNativeSceneRequest({ ...request, stamp: undefined }));
    assert.throws(() => decodeNativeSceneRequest({ ...request, lease: '' }));
  }
  for (const project of [undefined, '', ' '.repeat(4 * 1024 * 1024 + 1), { schema: 1 }]) {
    assert.throws(() => decodeNativeSceneRequest({ ...open, project }));
  }
  for (const time of [NaN, -1, Infinity, 36000.1, '0']) {
    assert.throws(() => decodeNativeSceneRequest({ ...seek, time }));
  }
  for (const placeRoot of [0, 'false', null, undefined]) {
    assert.throws(() => decodeNativeSceneRequest({ ...seek, placeRoot }));
  }
});

test('skin draft exchange only accepts balanced deltas to unique physical influences', () => {
  const weights = [{ vertex: 0, lane: 1, bone: 8, before: 120, after: 110 },
    { vertex: 0, lane: 3, bone: 0, before: 100, after: 110 }];
  const source = { resource: 'file://chr/sample.flver', layer: 'overlay', revision: '4'.repeat(64) };
  const draft = { kind: 'soulforge-skin-draft', schema: 1, source, mesh: 7, faceSet: 4, weights };
  assert.deepEqual(decodeNativeSkinDraft(draft), draft);
  const request = { lease: 'abc', stamp: { scene: '2', serial: '1' }, draft, locked: [0,1,4,5,6] };
  for (const kind of ['skin-draft-review', 'skin-draft-apply']) {
    assert.deepEqual(decodeNativeSceneRequest({ ...request, kind }), { ...request, kind });
    for (const locked of [null, [0, 0], [512], [-1], [0.5], Array(513).fill(0)]) {
      assert.throws(() => decodeNativeSceneRequest({ ...request, kind, locked }));
    }
  }
  for (const extra of [
    { mesh: -1 }, { mesh: 65536 }, { faceSet: 1.5 }, { schema: 2 }, { path: 'other' },
    { source: { ...source, mount: 'private' } }, { source: { ...source, resource: 'file:///etc/private' } },
    { weights: [] }, { weights: Array(8193).fill(weights[0]) }, { weights: weights.slice(1) },
    { weights: [...weights, ...weights] }, { weights: weights.map(x => ({ ...x, bone: 2 })) },
    { weights: weights.map((x, i) => ({ ...x, vertex: i })) },
    { weights: weights.map(x => ({ ...x, before: x.before + 50, after: x.after + 50 })) },
    ...[ { vertex: 100000 }, { vertex: -1 }, { lane: 4 }, { lane: 2.5 }, { bone: 512 }, { bone: 1.5 },
      { before: 0 }, { after: 0 }, { before: 256 }, { after: 120 }, { slot: 0 } ]
      .map(x => ({ weights: [{ ...weights[0], ...x }, weights[1]] })),
  ]) assert.throws(() => decodeNativeSkinDraft({ ...draft, ...extra }));
});
