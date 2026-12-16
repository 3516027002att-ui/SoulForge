import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement } from 'react';
import type { NativeSceneCamera, NativeSceneFrameStamp, NativeSceneLayout, NativeSceneReply, NativeSceneRequest } from '@soulforge/shared';

export type NativeSceneDispatch = (request: NativeSceneRequest) => Promise<NativeSceneReply>;

interface Props {
  send: NativeSceneDispatch;
  lease: string;
  camera: NativeSceneCamera;
  serial: string;
  whenFit(): void;
  whenFocus(): void;
  whenOrbit(angle: number): void;
  whenZoom(scale: number): void;
  whenPick(frame: NativeSceneFrameStamp, sequence: string, x: number, y: number): void;
  whenError(code: string): void;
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

export function NativeSceneCanvas(props: Props): ReactElement {
  const { send, lease, camera, serial, whenError } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const layoutId = useRef(0);
  const clickId = useRef(0);
  const displayed = useRef<{
    stamp: NativeSceneFrameStamp; cssWidth: number; cssHeight: number;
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
  }, [camera, layout, lease, send, serial, whenError]);

  function click(event: MouseEvent<HTMLCanvasElement>): void {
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
      case '+': case '=': props.whenZoom(1.2); break;
      case '-': props.whenZoom(1 / 1.2); break;
      default: return;
    }
    event.preventDefault();
  }

  return <canvas ref={canvasRef} className="native-map-canvas" aria-label="Rust 场景预览"
    aria-describedby="native-map-controls" tabIndex={0} onKeyDown={key} onClick={click} />;
}
