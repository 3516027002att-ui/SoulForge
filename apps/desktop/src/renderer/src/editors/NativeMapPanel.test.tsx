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
