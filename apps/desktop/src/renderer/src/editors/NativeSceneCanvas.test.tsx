import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import TestRenderer, { type ReactTestRenderer } from 'react-test-renderer';
import type { NativeSceneReply } from '@soulforge/shared';
import { NativeSceneCanvas, type NativeSceneDispatch } from './NativeSceneCanvas.js';

test('one viewport frame stays in flight and rapid camera changes preserve only the newest waiting frame', async t => {
  let nextAnimation = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  let paints = 0;
  const canvas = { width: 0, height: 0, getBoundingClientRect: () => ({ width: 8, height: 8 }),
    getContext: () => ({ putImageData: () => { paints++; } }) };
  const globals = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: (cb: FrameRequestCallback) => { callbacks.set(++nextAnimation, cb); return nextAnimation; },
    cancelAnimationFrame: (id: number) => { callbacks.delete(id); },
    ResizeObserver: class { observe() {} disconnect() {} },
    ImageData: class {},
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const frameTick = () => act(async () => {
    const frame = [...callbacks.values()];
    callbacks.clear();
    for (const callback of frame) callback(0);
  });
  const angles: number[] = [];
  const receipts: ((reply: NativeSceneReply) => void)[] = [];
  let presents = 0;
  const send: NativeSceneDispatch = async request => {
    if (request.kind === 'present') {
      presents++;
      return { ok: true, kind: 'presented' };
    }
    assert.equal(request.kind, 'frame');
    angles.push(request.camera.yawRadians);
    return new Promise(resolve => receipts.push(resolve));
  };
  const ignored = () => {};
  const element = (yawRadians: number) => <NativeSceneCanvas lease="map" serial="1" send={send}
    camera={{ center: [0, 0, 0], yawRadians, pitchRadians: 0, pixelsPerUnit: 1 }}
    whenFit={ignored} whenFocus={ignored} whenOrbit={ignored} whenZoom={ignored}
    whenPick={ignored} whenError={ignored} />;
  let view!: ReactTestRenderer;
  await act(async () => { view = TestRenderer.create(element(0), { createNodeMock: () => canvas }); });
  try {
    await frameTick();
    await frameTick();
    for (const angle of [1, 2, 3]) {
      await act(async () => view.update(element(angle)));
      await frameTick();
    }
    assert.deepEqual(angles, [0]);
    const reply = {
      ok: true, kind: 'frame', frame: { viewport: '1', sequence: '1',
        state: { scene: '1', serial: '1' }, layout: { epoch: '1', width: 8, height: 8 } },
      rgba: new Uint8Array(8 * 8 * 4),
    } as const;
    await act(async () => receipts.shift()!(reply));
    assert.deepEqual(angles, [0, 3]);
    assert.equal(paints, 0);
    assert.equal(presents, 0);
    await act(async () => receipts.shift()!(reply));
    assert.equal(paints, 1);
    assert.equal(presents, 1);

    await act(async () => view.update(element(4)));
    await frameTick();
    await act(async () => view.update(element(5)));
    await frameTick();
    await act(async () => view.unmount());
    await act(async () => receipts.shift()!(reply));
    assert.deepEqual(angles, [0, 3, 4]);
    assert.equal(paints, 1);
  } finally {
    await act(async () => view.unmount());
  }
});
