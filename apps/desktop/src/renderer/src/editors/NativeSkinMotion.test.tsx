import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import TestRenderer, { type ReactTestRenderer } from 'react-test-renderer';
import type { NativeSceneReply, NativeSceneState, NativeSkinMotion } from '@soulforge/shared';
import { NativeMapPanel } from './NativeMapPanel.js';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

test('motion playback waits for present, coalesces scrubs and never infers a missing root', async t => {
  let next = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  let paints = 0;
  const canvas = { width: 0, height: 0, getBoundingClientRect: () => ({ width: 8, height: 8, top: 0, left: 0 }),
    getContext: () => ({ putImageData: () => { paints++; } }) };
  const globals = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: Object.assign(new EventTarget(), { devicePixelRatio: 1 }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { callbacks.set(++next, cb); return next; },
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
  const tick = (elapsed = 50) => act(async () => {
    const frame = [...callbacks.values()];
    callbacks.clear();
    for (const callback of frame) callback(performance.now() + elapsed);
  });
  const resource = 'file://chr/sample.flver';
  const revision = 'a'.repeat(64);
  const animation: NativeSkinMotion = { time: 0, duration: 2, rootStatus: 'unknown', placeRoot: false,
    sourceRevision: 'source', clipRevision: 'clip', targetRevision: 'flver-rig:' + revision, sourceScaleChanged: false };
  let serial = 0;
  let state: NativeSceneState = { stamp: { scene: '4', serial: '0' }, skinAvailable: true, dirty: false, canUndo: false, canRedo: false };
  const pending: ((reply: NativeSceneReply) => void)[] = [];
  const seeks: number[] = [];
  let opens = 0;
  const changed = (motion?: NativeSkinMotion): NativeSceneReply => {
    const { skinMotion: _old, ...base } = state;
    state = { ...base, stamp: { scene: '4', serial: String(++serial) }, ...(motion ? { skinMotion: motion } : {}) };
    return { ok: true, kind: 'state', state };
  };
  const send: NativeSceneDispatch = async request => {
    switch (request.kind) {
      case 'open-model': return { ok: true, kind: 'opened', lease: 'active', revision, state, total: 1, omitted: 0 };
      case 'list': return { ok: true, kind: 'list', rows: [] };
      case 'frame': return { ok: true, kind: 'frame', rgba: new Uint8Array(256), frame: {
        viewport: '1', sequence: String(paints + 1), state: state.stamp, layout: request.layout } };
      case 'present': return state.skinMotion ? new Promise(resolve => pending.push(resolve)) : { ok: true, kind: 'presented' };
      case 'skin-motion-open': opens++; return changed(animation);
      case 'skin-motion-seek':
        assert.deepEqual(request.stamp, state.stamp);
        assert.equal(request.placeRoot, false);
        seeks.push(request.time);
        return changed({ ...animation, time: request.time });
      case 'skin-motion-close': return changed();
      case 'park': return { ok: true, kind: 'parked' };
      default: throw new Error('unexpected ' + request.kind);
    }
  };
  let view!: ReactTestRenderer;
  await act(async () => {
    view = TestRenderer.create(<NativeMapPanel mode="model" resource={resource} label="sample" invoke={send} exit={() => {}} />,
      { createNodeMock: node => node.type === 'canvas' ? canvas : null });
  });
  const byLabel = (name: string) => view.root.findByProps({ 'aria-label': name });
  const click = async (name: string) => act(async () => {
    const button = view.root.findAllByType('button').find(b => b.props.children === name);
    assert.ok(button, name);
    assert.equal(!!button.props.disabled, false);
    await button.props.onClick();
  });
  const choose = (file: File) => act(async () => {
    await byLabel('载入网格动作方案').props.onChange({ currentTarget: { files: [file] } });
  });
  const acknowledge = () => act(async () => {
    assert.equal(pending.length, 1);
    pending.shift()!({ ok: true, kind: 'presented' });
  });
  try {
    await tick(); await tick();
    assert.equal(paints, 1);
    await choose(new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'large.json'));
    assert.equal(opens, 0);
    await choose(new File(['{"schema":1}'], 'motion.json'));
    await tick();
    assert.equal(opens, 1);
    assert.equal(byLabel('应用目标根位移').props.disabled, true);
    await click('播放动作');
    await tick(); await tick();
    assert.equal(seeks.length, 0, 'pending frame has not been accepted');
    await acknowledge();
    await tick(250);
    assert.equal(seeks.length, 1);
    assert.ok(seeks[0]! > 0 && seeks[0]! < 2);
    await tick(); await tick();
    assert.equal(seeks.length, 1, 'slow present must not cause a seek backlog');
    await click('暂停动作');
    for (const time of ['0.3', '0.8', '1.25']) {
      await act(async () => byLabel('网格动作时间').props.onChange({ currentTarget: { value: time } }));
    }
    await acknowledge();
    await tick();
    assert.deepEqual(seeks.slice(1), [1.25]);
    await tick(); await acknowledge();
    await click('播放动作'); await tick(3500);
    assert.equal(seeks.at(-1), 2, 'terminal pose is sampled rather than wrapped');
    await tick(); await acknowledge();
    await tick(4500);
    assert.equal(seeks.length, 3);
    await click('卸下动作');
    assert.equal(state.skinMotion, undefined);
    await tick();
    assert.equal(seeks.length, 3);
  } finally {
    await act(async () => view.unmount());
  }
});
