import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getRendererBridge, getRendererRuntime } from './rendererRuntime.js';

test('a render without a Window stays read-only and does not cache over later preload discovery', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  Reflect.deleteProperty(globalThis, 'window');
  assert.deepEqual(getRendererRuntime(), { kind: 'browser-preview', bridge: null });
  const bridge = { openWorkspaceDialog() {}, scanWorkspace() {} };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { soulforge: bridge } });
  assert.equal(getRendererBridge(), bridge);
});
