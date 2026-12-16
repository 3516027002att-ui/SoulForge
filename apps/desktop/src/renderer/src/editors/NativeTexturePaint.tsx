import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import type { NativeSceneRequest, NativeTextureBrush, NativeTextureFrame, NativeTextureSource } from '@soulforge/shared';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

const notice: Record<string, string> = {
  unavailable: '当前运行环境没有 Rust 源码预览模块。',
  'unsupported-field': '该 DDS 的像素封装、Mip 或 Alpha 声明不在当前画笔范围内；仍可看原预览。',
  'source-unavailable': '未核对到这个 TPF 版本中的独立 DDS 槽。',
  stale: '纹理版本或所见画面已变化。请重新打开画布。',
  limit: '原纹理超出这个编辑器的像素或文件上限。',
  busy: '前一项操作尚未完成，请稍后重试。',
  invalid: '笔刷坐标、半径或颜色值不合法。',
  'worker-failed': 'Rust 纹理工作器未返回结果。',
};

export function NativeTexturePaint({ send, resource, index, revision }: {
  send: NativeSceneDispatch; resource: string; index: number; revision: string;
}): ReactElement {
  const generation = useRef(0);
  const busyRef = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const visible = useRef<NativeTextureFrame | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [lease, setLease] = useState<string>();
  const [source, setSource] = useState<NativeTextureSource>();
  const [frame, setFrame] = useState<NativeTextureFrame>();
  const [pending, setPending] = useState<string>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [hex, setHex] = useState('#ff8833');
  const [radius, setRadius] = useState('0');
  const [x, setX] = useState('0');
  const [y, setY] = useState('0');

  useEffect(() => {
    const id = ++generation.current;
    busyRef.current = true;
    setBusy(true);
    setStatus('正在读取原纹理槽…');
    setFrame(undefined); setLease(undefined); setPending(undefined); setSource(undefined); setConfirm(false);
    void send({ kind: 'texture-open', resource, revision, index }).then(result => {
      if (generation.current !== id) return;
      if (!result.ok) {
        setPending(result.pending?.lease);
        setStatus(result.code === 'draft-pending' ? '另一槽位的画笔草稿仍保留。可以回到原槽继续，或确认放弃。'
          : notice[result.code] ?? notice['worker-failed']!);
      } else if (result.kind === 'texture-opened') {
        setFrame(result.frame);
        setLease(result.lease);
        setSource(result.source);
        setStatus('');
      } else setStatus(notice['worker-failed']!);
    }).catch(() => { if (generation.current === id) setStatus(notice['worker-failed']!); }).finally(() => {
      if (generation.current === id) { busyRef.current = false; setBusy(false); }
    });
    return () => { generation.current++; visible.current = undefined; };
  }, [send, resource, index, revision, attempt]);

  useLayoutEffect(() => {
    visible.current = undefined;
    const canvas = canvasRef.current;
    if (!canvas || !frame || frame.rgba.byteLength !== frame.width * frame.height * 4) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    canvas.width = frame.width;
    canvas.height = frame.height;
    context.putImageData(new ImageData(Uint8ClampedArray.from(frame.rgba), frame.width, frame.height), 0, 0);
    visible.current = frame;
  }, [frame]);

  async function act(request: NativeSceneRequest) {
    if (busyRef.current) return;
    const id = generation.current;
    busyRef.current = true;
    setBusy(true);
    try {
      const reply = await send(request);
      if (generation.current !== id) return;
      if (!reply.ok) { setStatus(notice[reply.code] ?? notice['worker-failed']!); return; }
      if (reply.kind === 'texture-frame') { setFrame(reply.frame); setStatus(''); }
      else if (reply.kind === 'texture-closed') setAttempt(value => value + 1);
      else if (reply.kind === 'texture-dds') {
        const url = URL.createObjectURL(new Blob([Uint8Array.from(reply.dds)], { type: 'application/octet-stream' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `SoulForge-纹理槽-${reply.source.index}.dds`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus('已生成独立 DDS 下载。游戏纹理包没有更改。');
      }
    } catch {
      if (generation.current === id) setStatus(notice['worker-failed']!);
    } finally {
      if (generation.current === id) { busyRef.current = false; setBusy(false); }
    }
  }

  function paint(px: number, py: number) {
    if (!lease || !frame || visible.current !== frame || busyRef.current) return;
    const color = hex.trim().replace(/^#/, '');
    if (!/^(?:[a-f\d]{6}|[a-f\d]{8})$/i.test(color) || (color.length === 8 && !frame.alphaEditable) ||
        !/^(0|[1-9]\d?)$/.test(radius) || Number(radius) > 32 ||
        !Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px >= frame.width || py >= frame.height) {
      setStatus(notice.invalid!);
      return;
    }
    const channel = (position: number) => Number.parseInt(color.slice(position, position + 2), 16);
    const brush: NativeTextureBrush = { mip: frame.mip, x: px, y: py, radius: Number(radius),
      rgb: [channel(0), channel(2), channel(4)], ...(color.length === 8 ? { alpha: channel(6) } : {}) };
    setX(String(px)); setY(String(py));
    void act({ kind: 'texture-paint', lease, stamp: frame.stamp, brush });
  }

  return (
    <section aria-label="Rust 原 DDS 画笔" style={{ display: 'grid', gap: 8, width: '100%' }}>
      <p className="muted">每次只画入指定的原 DDS Mip。暂支持独立 DX10 RGBA8 2D，导出另存 DDS。</p>
      {status && <p role="status">{status}</p>}
      {!frame && !pending && <button type="button" disabled={busy} onClick={() => setAttempt(value => value + 1)}>重读原槽</button>}
      {frame && lease && source && <>
        <label>Mip <select disabled={busy} value={frame.mip} onChange={event => {
          setX('0'); setY('0'); void act({ kind: 'texture-frame', lease, mip: Number(event.target.value) });
        }}>
          {Array.from({ length: frame.mipCount }, (_, level) => <option key={level} value={level}>{level}</option>)}
        </select> · {frame.width}×{frame.height} · {frame.space === 'linear' ? '原始线性存储' : '原始 sRGB 存储'}</label>
        <canvas ref={canvasRef} aria-label={`纹理槽 ${source.index} 的原 Mip ${frame.mip}`}
          style={{ display: 'block', width: '100%', maxWidth: 570, imageRendering: 'pixelated', cursor: busy ? 'wait' : 'crosshair' }}
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary || visible.current !== frame) return;
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            paint(Math.floor((event.clientX - rect.left) * frame.width / rect.width),
              Math.floor((event.clientY - rect.top) * frame.height / rect.height));
          }} />
        <label>原始像素颜色 <input value={hex} maxLength={9} disabled={busy}
          onChange={event => setHex(event.target.value)} /> {frame.alphaEditable ? 'RRGGBB 或 RRGGBBAA' : 'RRGGBB；原透明度保留'}</label>
        <label>半径 <input type="number" min={0} max={32} value={radius} disabled={busy}
          onChange={event => setRadius(event.target.value)} /> 像素</label>
        <form onSubmit={event => {
          event.preventDefault();
          if (!x.trim() || !y.trim()) { setStatus(notice.invalid!); return; }
          paint(Number(x), Number(y));
        }}>
          <label>X <input type="number" min={0} max={frame.width - 1} value={x} disabled={busy}
            onChange={event => setX(event.target.value)} /></label>
          <label>Y <input type="number" min={0} max={frame.height - 1} value={y} disabled={busy}
            onChange={event => setY(event.target.value)} /></label>
          <button disabled={busy}>涂画这一处</button>
        </form>
        <p>当前有 {frame.changedPixels} 个原像素不同于打开时的 DDS。</p>
        <button type="button" disabled={busy} onClick={() => void act({ kind: 'texture-undo', lease, stamp: frame.stamp, mip: frame.mip })}>撤销上一次画笔</button>
        <button type="button" disabled={busy || !frame.changedPixels}
          onClick={() => void act({ kind: 'texture-export', lease, stamp: frame.stamp })}>导出 DDS 副本</button>
      </>}
      {(pending || frame?.changedPixels) ? <>
        <button type="button" disabled={busy} onClick={() => setConfirm(true)}>放弃保留的纹理草稿…</button>
        {confirm && <div>
          <button type="button" disabled={busy} onClick={() => {
            const target = pending ?? lease;
            if (target) void act({ kind: 'texture-discard', lease: target });
          }}>确认放弃</button>
          <button type="button" onClick={() => setConfirm(false)}>保留草稿</button>
        </div>}
      </> : null}
    </section>
  );
}
