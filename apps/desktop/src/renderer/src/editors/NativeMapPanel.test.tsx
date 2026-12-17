import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import TestRenderer, { type ReactTestRenderer } from 'react-test-renderer';
import type { NativeSceneObject, NativeSceneRequest, NativeSceneState } from '@soulforge/shared';
import { NativeMapPanel } from './NativeMapPanel.js';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test('native transform inspector only submits the selected physical component, including signed zero', async t => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const part: NativeSceneObject = {
    key: { family: 'part', offset: '256' }, label: 'same', position: [3, 4, -0],
    rotationDegrees: [0, 90, -45], scale: [-1, 1, 2],
  };
  const region: NativeSceneObject = {
    key: { family: 'region', offset: '256' }, label: 'same', position: [5, 6, 7],
  };
  const base: NativeSceneState = {
    stamp: { scene: '1', serial: '1' }, selected: part, dirty: false, canUndo: true, canRedo: false,
  };
  const edits: NativeSceneRequest[] = [];
  const invoke: NativeSceneDispatch = async request => {
    switch (request.kind) {
      case 'open-map': return { ok: true, kind: 'opened', lease: 'test', revision: 'one', state: base, total: 2, omitted: 0 };
      case 'list': return { ok: true, kind: 'list', rows: [part, region] };
      case 'set':
        edits.push(request);
        return { ok: true, kind: 'state', state: { ...base, selected: { ...part, rotationDegrees: [0, -0, -45] },
          stamp: { scene: '1', serial: '2' }, dirty: true } };
      case 'select': return { ok: true, kind: 'state', state: { ...base, selected: region } };
      case 'park': return { ok: true, kind: 'parked' };
      default: throw new Error('unexpected ' + request.kind);
    }
  };
  let rendered!: ReactTestRenderer;
  await act(async () => {
    rendered = TestRenderer.create(<NativeMapPanel resource="map" label="sample" invoke={invoke} exit={() => {}} />);
  });
  try {
    const inputs = () => rendered.root.findAllByType('input');
    assert.equal(inputs().length, 9);
    const byLabel = (text: string) => rendered.root.findByProps({ 'aria-label': text });
    const buttons = rendered.root.findAllByType('button');
    assert.equal(buttons.find(b => b.props.children === '撤销')?.props.disabled, false);
    assert.equal(buttons.find(b => b.props.children === '重做')?.props.disabled, true);
    assert.equal(byLabel('Z 位置').props.value, '-0');
    assert.equal(byLabel('X 缩放').props.value, '-1');
    const y = byLabel('Y 旋转（度）');
    const submit = () => y.parent!.parent!.props.onSubmit({ preventDefault() {} });
    await act(async () => y.props.onChange({ target: { value: '1e39' } }));
    await act(async () => submit());
    assert.deepEqual(edits, []);
    await act(async () => y.props.onChange({ target: { value: '-0' } }));
    await act(async () => submit());
    assert.deepEqual(edits, [{ kind: 'set', stamp: base.stamp, lease: 'test', key: part.key, field: 'rotation-y', value: -0 }]);
    assert.equal(y.props.value, '-0');
    const list = rendered.root.findByType('ul').findAllByType('button');
    await act(async () => list[1]!.props.onClick());
    assert.equal(inputs().length, 3);
    assert.equal(byLabel('X 位置').props.value, '5');
  } finally {
    await act(async () => rendered.unmount());
  }
});

test('portable draft review keeps local edits intact, blocks conflicts and requires an explicit merge', async t => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const part: NativeSceneObject = { key: { family: 'part', offset: '512' }, label: 'bridge', position: [0, -0, 0] };
  const resource = 'file://map/fixture.msb';
  const revision = '1'.repeat(64);
  const draft = { schema: 1, kind: 'soulforge-map-draft', source: { resource, revision, layer: 'base' },
    changes: [{ key: part.key, field: 'position-y', before: 0x80000000, after: 0x40400000 }] };
  const base: NativeSceneState = {
    stamp: { scene: '4', serial: '1' }, selected: part, dirty: false, canUndo: false, canRedo: false,
  };
  let local = 0x40000000;
  const edits: NativeSceneRequest[] = [];
  const invoke: NativeSceneDispatch = async request => {
    switch (request.kind) {
      case 'open-map': return { ok: true, kind: 'opened', lease: 'active', revision, state: base, total: 1, omitted: 0 };
      case 'list': return { ok: true, kind: 'list', rows: [part] };
      case 'map-draft-review': return { ok: true, kind: 'map-draft-review', current: [local] };
      case 'map-draft-apply':
        edits.push(request);
        return { ok: true, kind: 'state', state: { ...base, dirty: true, canUndo: true,
          selected: { ...part, position: [0, 3, 0] }, stamp: { scene: '4', serial: '2' } } };
      case 'park': return { ok: true, kind: 'parked' };
      default: throw new Error('unexpected ' + request.kind);
    }
  };
  let rendered!: ReactTestRenderer;
  await act(async () => {
    rendered = TestRenderer.create(<NativeMapPanel resource={resource} label="sample" invoke={invoke} exit={() => {}} />);
  });
  try {
    const button = (name: string) => rendered.root.findAllByType('button').find(b => b.props.children === name)!;
    const file = new File([JSON.stringify(draft)], 'draft.json');
    assert.ok(button('草稿交换'));
    await act(async () => button('草稿交换').props.onClick());
    const choose = async (input: File) => act(async () => {
      await rendered.root.findByProps({ 'aria-label': '导入地图草稿' }).props.onChange({ currentTarget: { files: [input] } });
    });
    await choose(file);
    assert.equal(button('合入当前草稿').props.disabled, true);
    assert.match(JSON.stringify(rendered.toJSON()), /冲突/);
    assert.equal(rendered.root.findByProps({ 'aria-label': 'Y 位置' }).props.value, '-0');
    await choose(new File(['{}'], 'invalid.json'));
    assert.equal(button('合入当前草稿'), undefined);
    local = 0x80000000;
    await choose(file);
    assert.equal(button('合入当前草稿').props.disabled, false);
    assert.equal(edits.length, 0);
    await act(async () => button('合入当前草稿').props.onClick());
    assert.deepEqual(edits, [{ kind: 'map-draft-apply', lease: 'active', stamp: base.stamp, draft }]);
    assert.equal(rendered.root.findByProps({ 'aria-label': 'Y 位置' }).props.value, '3');
    assert.equal(button('合入当前草稿'), undefined);
    assert.equal(button('撤销').props.disabled, false);
  } finally {
    await act(async () => rendered.unmount());
  }
});

test('model exchange invalidates a review on a lock change and merges the entire vector only after confirmation', async t => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const resource = 'file://chr/sample.flver';
  const revision = '7'.repeat(64);
  const mesh: NativeSceneObject = { key: { family: 'model', offset: '0' }, label: 'mesh', position: [0,0,0] };
  const draft = { schema: 1, kind: 'soulforge-skin-draft', source: { resource, revision, layer: 'overlay' },
    mesh: 0, faceSet: 3, weights: [{ vertex: 0, lane: 0, bone: 10, before: 100, after: 90 },
      { vertex: 0, lane: 1, bone: 12, before: 155, after: 165 }] };
  const base: NativeSceneState = {
    stamp: { scene: '7', serial: '1' }, selected: mesh, dirty: false, canUndo: true, canRedo: true,
    skinAvailable: true, pickedSurface: { faceSet: 3, frameDraw: 0, primitiveStart: 0, vertices: [0,1,2] },
  };
  let conflict = true;
  const edits: NativeSceneRequest[] = [];
  const invoke: NativeSceneDispatch = async request => {
    switch (request.kind) {
      case 'open-model': return { ok: true, kind: 'opened', lease: 'mesh', revision, state: base, total: 1, omitted: 0 };
      case 'list': return { ok: true, kind: 'list', rows: [mesh] };
      case 'skin-vertex': return { ok: true, kind: 'skin-vertex', vertex: { slot: 0, lanes: [
        { lane: 0, bone: 10, weight: edits.length ? 90 : 100 }, { lane: 1, bone: 12, weight: edits.length ? 165 : 155 },
      ] } };
      case 'skin-draft-review':
        if (request.locked.includes(10)) return { ok: false, code: 'unsupported-field' };
        return { ok: true, kind: 'skin-draft-review', current: [{ current: 100, conflict }, { current: 155, conflict }] };
      case 'skin-draft-apply':
        edits.push(request);
        return { ok: true, kind: 'state', state: { ...base, dirty: true, canRedo: false,
          stamp: { scene: '7', serial: '2' } } };
      case 'park': return { ok: true, kind: 'parked' };
      default: throw new Error('unexpected ' + request.kind);
    }
  };
  let rendered!: ReactTestRenderer;
  await act(async () => {
    rendered = TestRenderer.create(<NativeMapPanel mode="model" resource={resource} label="sample" invoke={invoke} exit={() => {}} />);
  });
  try {
    const button = (name: string) => rendered.root.findAllByType('button').find(b => b.props.children === name)!;
    const choose = async (file = new File([JSON.stringify(draft)], 'skin.json')) => act(async () => {
      await rendered.root.findByProps({ 'aria-label': '导入权重草稿' }).props.onChange({ currentTarget: { files: [file] } });
    });
    const lock = async (checked: boolean) => act(async () =>
      rendered.root.findAllByProps({ type: 'checkbox' })[0]!.props.onChange({ target: { checked } }));
    assert.equal(button('撤销').props.disabled, false);
    assert.equal(button('重做').props.disabled, false);
    await act(async () => button('草稿交换').props.onClick());
    assert.equal(button('导出权重草稿').props.disabled, true);
    await choose();
    assert.equal(button('合入当前草稿').props.disabled, true);
    assert.match(JSON.stringify(rendered.toJSON()), /顶点 0 · 槽 0 · 骨骼 10/);
    conflict = false;
    await choose();
    assert.equal(button('合入当前草稿').props.disabled, false);
    await lock(true);
    assert.equal(button('合入当前草稿'), undefined);
    await choose();
    assert.equal(button('合入当前草稿'), undefined);
    await lock(false);
    await choose();
    assert.equal(edits.length, 0);
    await act(async () => button('合入当前草稿').props.onClick());
    assert.deepEqual(edits, [{ kind: 'skin-draft-apply', lease: 'mesh', stamp: base.stamp, draft, locked: [] }]);
    assert.equal(button('合入当前草稿'), undefined);
    assert.equal(button('导出权重草稿').props.disabled, false);
    assert.equal(button('重做').props.disabled, true);
    assert.match(JSON.stringify(rendered.toJSON()), /"165"|\b165\b/);
  } finally {
    await act(async () => rendered.unmount());
  }
});

// A valid one-joint triangle inside a larger Node buffer. Only the view
// belongs in the download, even when the underlying bytes are shared.
function skinFile(sourceRevision: string) {
  const json = JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0, skin: 0 }, { children: [2] }, { extras: { slot: 1 } }],
    skins: [{ skeleton: 1, joints: [2], inverseBindMatrices: 4 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 }, indices: 3,
      extras: { sourceRevision, mesh: 0, faceSet: 7, space: 'bind-model', sourcePrimitiveView: 3,
        sourcePrimitiveEncoding: 'uint32-le' } }] }],
    buffers: [{ byteLength: 152 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 72, byteStride: 24, target: 34962 },
      { buffer: 0, byteOffset: 72, byteLength: 12, target: 34963 },
      { buffer: 0, byteOffset: 84, byteLength: 64 }, { buffer: 0, byteOffset: 148, byteLength: 4 },
    ],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, type: 'VEC3', count: 3, min: [0,0,0], max: [1,1,0] },
      { bufferView: 0, byteOffset: 12, componentType: 5123, type: 'VEC4', count: 3 },
      { bufferView: 0, byteOffset: 20, componentType: 5121, type: 'VEC4', count: 3, normalized: true },
      { bufferView: 1, componentType: 5125, type: 'SCALAR', count: 3 },
      { bufferView: 2, componentType: 5126, type: 'MAT4', count: 1 },
    ],
  });
  const header = json.padEnd(Math.ceil(json.length / 4) * 4);
  const bin = header.length + 28;
  const file = Buffer.alloc(bin + 152 + 12).subarray(8, bin + 152 + 8);
  file.write('glTF'); file.writeUInt32LE(2, 4); file.writeUInt32LE(file.length, 8);
  file.writeUInt32LE(header.length, 12); file.write('JSON', 16); file.write(header, 20);
  file.writeUInt32LE(152, bin - 8); file.write('BIN\0', bin - 4);
  file.writeFloatLE(1, bin + 24); file.writeFloatLE(1, bin + 52);
  for (let i = 0; i < 3; i++) { file[bin + i * 24 + 20] = 255; file.writeUInt32LE(i, bin + 72 + i * 4); }
  for (let i = 0; i < 4; i++) file.writeFloatLE(1, bin + 84 + i * 20);
  return file;
}

test('skin download rejects broken results and ignores a reply after the model is closed', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const files: string[] = [];
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement: () => ({ download: '', click() { files.push(this.download); } }),
  } });
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const blobs: Blob[] = [];
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => { blobs.push(blob); return 'blob:skin'; });
  const stamp = { scene: '9', serial: '3' };
  const revision = '8'.repeat(64);
  const replies: Array<(result: Awaited<ReturnType<NativeSceneDispatch>>) => void> = [];
  const send: NativeSceneDispatch = async request => {
    switch (request.kind) {
      case 'open-model': return { ok: true, kind: 'opened', lease: 'm', revision, total: 1, omitted: 0,
        state: { stamp, dirty: false, canUndo: false, canRedo: false, skinAvailable: true } };
      case 'list': return { ok: true, kind: 'list', rows: [] };
      case 'skin-glb-export':
        assert.deepEqual(request, { kind: 'skin-glb-export', lease: 'm', stamp });
        return new Promise(resolve => replies.push(resolve));
      case 'park': return { ok: true, kind: 'parked' };
      default: throw new Error('unexpected ' + request.kind);
    }
  };
  let rendered!: ReactTestRenderer;
  await act(async () => {
    rendered = TestRenderer.create(<NativeMapPanel mode="model" resource="file://chr/test.flver" label="sample"
      invoke={send} exit={() => {}} />);
  });
  const exportButton = () => rendered.root.findAllByType('button').find(b => b.props.children === '导出绑定皮肤 GLB');
  try {
    assert.ok(exportButton());
    await act(async () => { exportButton()!.props.onClick(); exportButton()!.props.onClick(); });
    assert.equal(replies.length, 1);
    assert.equal(exportButton()!.props.disabled, true);
    await act(async () => replies.shift()!({ ok: true, kind: 'skin-glb', stamp, glb: new Uint8Array(32) }));
    assert.equal(blobs.length, 0);
    assert.equal(exportButton()!.props.disabled, false);
    assert.match(JSON.stringify(rendered.toJSON()), /未通过.*校验/);
    const valid = skinFile(revision);
    const missingIndices = skinFile(revision);
    missingIndices.write('9', missingIndices.indexOf('"indices":3') + '"indices":'.length);
    for (const bad of [skinFile('a'.repeat(64)), missingIndices]) {
      await act(async () => { exportButton()!.props.onClick(); });
      await act(async () => replies.shift()!({ ok: true, kind: 'skin-glb', stamp, glb: bad }));
      assert.equal(blobs.length, 0);
    }
    await act(async () => { exportButton()!.props.onClick(); });
    await act(async () => replies.shift()!({ ok: true, kind: 'skin-glb', stamp, glb: valid }));
    assert.deepEqual(files, ['SoulForge-皮肤-0-88888888.glb']);
    assert.ok(blobs[0]);
    assert.deepEqual(Buffer.from(await blobs[0].arrayBuffer()), valid);
    await act(async () => { exportButton()!.props.onClick(); });
    assert.equal(replies.length, 1);
  } finally {
    await act(async () => rendered.unmount());
  }
  await act(async () => replies.shift()!({ ok: true, kind: 'skin-glb', stamp, glb: skinFile(revision) }));
  assert.equal(blobs.length, 1);
  assert.equal(files.length, 1);
});
