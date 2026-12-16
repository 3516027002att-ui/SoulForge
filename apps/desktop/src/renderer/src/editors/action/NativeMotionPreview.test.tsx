import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import TestRenderer, { type ReactTestRenderer } from 'react-test-renderer';
import type { NativeMotionCapturedSource } from '@soulforge/shared';
import { NativeMotionPreview } from './NativeMotionPreview.js';

test('download uses the same captured tracks, original slots and bounded UTF-8 input as the mesh and CLI', async t => {
  const files: Blob[] = [];
  const globals = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: { createElement: () => ({ click() {} }) },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => { files.push(blob); return 'blob:motion'; });
  const reference = { translation: [0,0,0], rotation: [0,0,0,1], scale: [1,1,1] };
  const source = { revision: 'hkx-rig:a', bones: [{ slot: 2, label: '源', reference }] };
  const target = { revision: 'flver-rig:b', bones: [{ slot: 17, label: '目标', reference }] };
  const hash = 'c'.repeat(64);
  const captured: NativeMotionCapturedSource = {
    schema: 1, method: 'native-interleaved', source,
    capture: { taeOuterHash: hash, taeDocumentRevision: hash, animationOuterHash: hash, animationEntryIndex: 0,
      animationEntryId: 10, animationHkxHash: hash, animationObjectOffset: 12, bindingObjectOffset: 30,
      skeletonHkxHash: hash, skeletonObjectOffset: 7 },
    clip: { revision: 'hkx-clip:c', duration: 2, root: { kind: 'unknown' },
      tracks: [{ bone: 2, keys: [{ time: 0, local: reference }, { time: 2, local: reference }] }] },
  };
  let view!: ReactTestRenderer;
  await act(async () => {
    view = TestRenderer.create(<NativeMotionPreview captureSource={async () => captured}
      send={async () => { throw new Error('Export never opens a session'); }} />);
  });
  const click = (name: string) => act(async () => {
    const button = view.root.findAllByType('button').find(b => b.props.children === name);
    assert.ok(button, name);
    button.props.onClick();
  });
  const select = (index: number, value: string) => act(async () =>
    view.root.findAllByType('select')[index]!.props.onChange({ target: { value } }));
  try {
    await click('从选中动作捕获源骨架');
    await act(async () => {
      const file = new File([JSON.stringify({ kind: 'soulforge-target-rig', schema: 1, target })], 'rig.json');
      view.root.findAllByType('input')[0]!.props.onChange({ target: { files: [file] } });
    });
    await select(0, '2'); await select(1, '17');
    await act(async () => view.root.findByProps({ maxLength: 100 }).props.onChange({ target: { value: '0 0 0 1' } }));
    await click('添加映射');
    await click('下载网格与 CLI 动作方案');
    const text = await files[0]!.text();
    assert.equal(text.trim(), JSON.stringify(JSON.parse(text)));
    assert.deepEqual(JSON.parse(text), { schema: 1, source, target, clip: captured.clip,
      mappings: [{ source: 2, target: 17, axes: [0,0,0,1] }], rootPolicy: { kind: 'in-place' }, samples: [0, 1, 2] });
    source.bones[0]!.label = '界'.repeat(1_400_000);
    await click('下载网格与 CLI 动作方案');
    assert.equal(files.length, 1);
    assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /4 MiB/);
  } finally {
    await act(async () => view.unmount());
  }
});
