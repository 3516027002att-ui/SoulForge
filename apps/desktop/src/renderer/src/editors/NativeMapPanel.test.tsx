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
