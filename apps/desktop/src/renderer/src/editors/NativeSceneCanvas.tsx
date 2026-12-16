import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';
import type { NativeSceneCamera, NativeSceneFrameStamp, NativeSceneLayout, NativeSceneReply, NativeSceneRequest } from '@soulforge/shared';

export type NativeSceneDispatch = (request: NativeSceneRequest) => Promise<NativeSceneReply>;

interface Props {
  send: NativeSceneDispatch;
  lease: string;
  camera: NativeSceneCamera;
  serial: string;
  whenFit(): void;
  whenFocus(): void;
  whenOrbit(yaw: number, pitch?: number): void;
  whenZoom(scale: number): void;
  whenPick(frame: NativeSceneFrameStamp, sequence: string, x: number, y: number): void;
  whenError(code: string): void;
  whenPresented?(stamp: NativeSceneFrameStamp['state'] | undefined): void;
  whenInteract?(): void;
}

function pixels(element: HTMLCanvasElement): { width: number; height: number; cssWidth: number; cssHeight: number } | undefined {
  const rect = element.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return undefined;
  const scale = Math.min(window.devicePixelRatio || 1, 1024 / rect.width, 960 / rect.height);
  return {
    width: Math.max(1, Math.floor(rect.width * scale)), height: Math.max(1, Math.floor(rect.height * scale)),
    cssWidth: rect.width, cssHeight: rect.height,
  };
}

const DRAG_THRESHOLD = 4; // CSS pixels
const RADIANS_PER_PIXEL = 0.008;

export function NativeSceneCanvas(props: Props): ReactElement {
  const { send, lease, camera, serial, whenError, whenPresented } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controlsId = useId();
  const layoutId = useRef(0);
  const clickId = useRef(0);
  const displayed = useRef<{
    stamp: NativeSceneFrameStamp; cssWidth: number; cssHeight: number;
  } | undefined>(undefined);
  const gesture = useRef<{
    id: number; x: number; y: number; dragged: boolean; paint: typeof displayed.current;
  } | undefined>(undefined);
  const [layout, setLayout] = useState<(NativeSceneLayout & { cssWidth: number; cssHeight: number })>();
  const requested = useRef(0);
  const rendering = useRef(false);
  const waiting = useRef<(() => Promise<void>) | undefined>(undefined);


  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    let frame: number | undefined;
    let last: ReturnType<typeof pixels>;
    const schedule = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = pixels(element);
        if (!next || (last && next.width === last.width && next.height === last.height &&
            next.cssWidth === last.cssWidth && next.cssHeight === last.cssHeight)) return;
        last = next;
        displayed.current = undefined;
        setLayout({ ...next, epoch: String(++layoutId.current) });
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [lease]);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element || !layout) return;
    let stopped = false;
    const request = ++requested.current;
    displayed.current = undefined;
    whenPresented?.(undefined);
    function renderLatest(): void {
      const next = waiting.current;
      if (rendering.current || !next) return;
      waiting.current = undefined;
      rendering.current = true;
      const finish = () => {
        rendering.current = false;
        renderLatest();
      };
      void next().then(finish, finish);
    }
    const stillCurrent = () => !stopped && requested.current === request;
    const render = async () => {
      try {
        const { width, height, epoch } = layout;
        const reply = await send({ kind: 'frame', lease, layout: { width, height, epoch }, camera });
        if (!stillCurrent()) return;
        if (!reply.ok) { whenError(reply.code); return; }
        if (reply.kind !== 'frame' || reply.frame.layout.epoch !== epoch || reply.frame.state.serial !== serial ||
            !(reply.rgba instanceof Uint8Array) || reply.rgba.byteLength !== width * height * 4) {
          whenError('stale'); return;
        }
        const context = element.getContext('2d');
        if (!context) { whenError('unavailable'); return; }
        if (element.width !== width) element.width = width;
        if (element.height !== height) element.height = height;
        const rgba = reply.rgba.buffer instanceof ArrayBuffer
          ? new Uint8ClampedArray(reply.rgba.buffer, reply.rgba.byteOffset, reply.rgba.byteLength)
          : new Uint8ClampedArray(reply.rgba);
        context.putImageData(new ImageData(rgba, width, height), 0, 0);
        // Bind input only after the paint was handed off and the source accepted that exact frame.
        const accepted = await send({ kind: 'present', lease, frame: reply.frame });
        if (!stillCurrent()) return;
        if (!accepted.ok) { whenError(accepted.code); return; }
        if (accepted.kind === 'presented') {
          displayed.current = { stamp: reply.frame, cssWidth: layout.cssWidth, cssHeight: layout.cssHeight };
          whenPresented?.(reply.frame.state);
        }
      } catch {
        if (stillCurrent()) whenError('worker-failed');
      }
    };
    const animation = requestAnimationFrame(() => {
      // Keep frame and present together. Never enqueue per-frame IPC behind
      // an outstanding render: replace the one waiting job instead.
      waiting.current = render;
      renderLatest();
    });
    return () => {
      stopped = true;
      cancelAnimationFrame(animation);
      if (waiting.current === render) waiting.current = undefined;
    };
  }, [camera, layout, lease, send, serial, whenError, whenPresented]);

  function begin(event: PointerEvent<HTMLCanvasElement>): void {
    if (!event.isPrimary || event.button !== 0 || gesture.current) return;
    props.whenInteract?.();
    const target = event.currentTarget;
    target.focus({ preventScroll: true });
    target.setPointerCapture(event.pointerId);
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false, paint: displayed.current };
  }

  function move(event: PointerEvent<HTMLCanvasElement>): void {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    if (!active.dragged && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    active.dragged = true;
    active.x = event.clientX;
    active.y = event.clientY;
    if (dx || dy) props.whenOrbit(dx * RADIANS_PER_PIXEL, dy * RADIANS_PER_PIXEL);
  }

  function cancel(event: PointerEvent<HTMLCanvasElement>): void {
    if (gesture.current?.id === event.pointerId) gesture.current = undefined;
  }

  function release(event: PointerEvent<HTMLCanvasElement>): void {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    // A captured pointer can finish outside the canvas or without an intervening move event.
    move(event);
    gesture.current = undefined;
    if (active.dragged || active.paint !== displayed.current) return;
    pick(event);
  }

  function pick(event: PointerEvent<HTMLCanvasElement>): void {
    const paint = displayed.current;
    if (!paint || event.button !== 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (Math.abs(bounds.width - paint.cssWidth) > 0.1 || Math.abs(bounds.height - paint.cssHeight) > 0.1) return;
    const { width, height } = paint.stamp.layout;
    const x = Math.floor((event.clientX - bounds.left) * width / bounds.width);
    const y = Math.floor((event.clientY - bounds.top) * height / bounds.height);
    if (x >= 0 && x < width && y >= 0 && y < height) props.whenPick(paint.stamp, String(++clickId.current), x, y);
  }
  function key(event: KeyboardEvent<HTMLCanvasElement>): void {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.defaultPrevented ||
        event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    switch (event.key) {
      case 'f': case 'F': props.whenFocus(); break;
      case 'Home': props.whenFit(); break;
      case 'ArrowLeft': props.whenOrbit(-0.14); break;
      case 'ArrowRight': props.whenOrbit(0.14); break;
      case 'ArrowUp': props.whenOrbit(0, -0.14); break;
      case 'ArrowDown': props.whenOrbit(0, 0.14); break;
      case '+': case '=': props.whenZoom(1.2); break;
      case '-': props.whenZoom(1 / 1.2); break;
      default: return;
    }
    event.preventDefault();
  }

  return <>
    <span id={controlsId} className="sr-only">拖动或按方向键旋转，单击选择。</span>
    <canvas ref={canvasRef} className="native-map-canvas" aria-label="Rust 场景预览"
      aria-describedby={controlsId} tabIndex={0} onKeyDown={key}
      onPointerDown={begin} onPointerMove={move} onPointerUp={release}
      onPointerCancel={cancel} onLostPointerCapture={cancel} />
  </>;
}
