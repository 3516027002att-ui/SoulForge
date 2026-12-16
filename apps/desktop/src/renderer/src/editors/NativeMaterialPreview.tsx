import { useRef, useState, type ReactElement } from 'react';
import type { NativeSceneRequest, NativeSceneState } from '@soulforge/shared';

export function NativeMaterialPreview({ state, lease, busy, mutate, fail }: {
  state: NativeSceneState; lease: string; busy: boolean;
  mutate(request: NativeSceneRequest): Promise<boolean>; fail(code: string): void;
}): ReactElement | null {
  const [file, setFile] = useState<File>();
  const [uv, setUv] = useState(0);
  const [mip, setMip] = useState('0');
  const [wrap, setWrap] = useState<'clamp' | 'repeat'>('clamp');
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState('');
  const inProgress = useRef(false);
  if (!state.materialSource) return null;
  const material = state.materialSource;
  const uvCount = state.uvSets ?? 0;

  async function apply() {
    if (!file || inProgress.current || busy || uv >= uvCount) return;
    if (!/^(0|[1-9]\d?)$/.test(mip) || Number(mip) > 32 ||
        file.size < 148 || file.size > 8 * 1024 * 1024) {
      setNote('请选择 8 MiB 以内的不透明 DX10 RGBA8 DDS，并输入正确的 Mip。');
      return;
    }
    inProgress.current = true;
    setReading(true);
    setNote('');
    try {
      const dds = new Uint8Array(await file.arrayBuffer());
      const ok = await mutate({ kind: 'material-preview', lease, stamp: state.stamp,
        input: { dds, uv, mip: Number(mip), wrap } });
      if (!ok) setNote('没有应用此贴图。请核对 DDS 透明度、Mip、原 UV 或已换版状态。');
    } catch { fail('worker-failed'); }
    finally { inProgress.current = false; setReading(false); }
  }

  return <details>
    <summary>原材质槽 {material.slot} · 贴图预览</summary>
    <p>{material.name || '未命名材质'}{material.shader ? ` · ${material.shader}` : ''}</p>
    {material.textures.length > 0 && <ul>{material.textures.map(texture => <li key={texture.slot}>
      原纹理槽 {texture.slot} · {texture.role || '未标记'} · {texture.name || '无名称'}
    </li>)}</ul>}
    {uvCount === 0 ? <p>没有完整原 UV，保留中性网格预览。</p> : <>
      <p className="muted">只在当前网格预览不透明 DDS，不模拟游戏光照、混合或透明材质。可载入 TPF 画笔导出的 DDS。</p>
      <label>DDS <input type="file" accept=".dds" disabled={busy || reading}
        onChange={event => { setFile(event.target.files?.[0]); setNote(''); }} /></label>
      <label>原 UV <select value={uv} disabled={busy || reading} onChange={event => setUv(Number(event.target.value))}>
        {Array.from({ length: uvCount }, (_, index) => <option key={index} value={index}>{index}</option>)}
      </select></label>
      <label>Mip <input type="number" min={0} max={32} value={mip} disabled={busy || reading}
        onChange={event => setMip(event.target.value)} /></label>
      <label>边界 <select disabled={busy || reading} value={wrap} onChange={event => setWrap(event.target.value === 'repeat' ? 'repeat' : 'clamp')}>
        <option value="clamp">夹取</option><option value="repeat">重复</option>
      </select></label>
      <button type="button" disabled={busy || reading || !file} onClick={() => void apply()}>贴到原 UV 预览</button>
      {state.materialPreview && <>
        <p>当前：UV {state.materialPreview.uv}，Mip {state.materialPreview.mip}，{state.materialPreview.wrap === 'repeat' ? '重复' : '夹取'}。</p>
        <button type="button" disabled={busy || reading}
          onClick={() => void mutate({ kind: 'material-preview', lease, stamp: state.stamp })}>恢复中性网格</button>
      </>}
      {note && <p role="alert">{note}</p>}
    </>}
  </details>;
}
