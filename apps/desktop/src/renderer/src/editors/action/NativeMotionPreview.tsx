import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  assembleNativeMotionTarget, NATIVE_MOTION_PROJECT_MAX_BYTES, type NativeMotionCapturedSource,
  type NativeMotionFootRequest, type NativeMotionResult, type NativeSceneRigDefinition,
} from '@soulforge/shared';
import type { NativeSceneDispatch } from '../NativeSceneCanvas.js';

const errors: Record<string, string> = {
  unavailable: '没有加载 Rust 场景模块。源码版先运行 npm run scene:build。',
  invalid: '方案或采样值无效。检查骨槽、父子关系、时间、映射和四元数。',
  limit: '方案超过当前预览的大小或骨骼数量上限。',
  stale: '这份预览已关闭或被替换，请重新打开方案。',
  busy: '上一项预览尚未结束。',
  'worker-failed': 'Rust 预览未返回结果。',
};
type Sample = NativeMotionResult['frames'][number];
type Point = [number, number, number];
type Mapping = { source: number; target: number; axes: [number, number, number, number] };

function projected(point: Point, yaw: number): [number, number] {
  return [point[0] * Math.cos(yaw) + point[2] * Math.sin(yaw), -point[1]];
}
function Drawing({ sample, first, yaw, placeRoot }: {
  sample: Sample; first: Sample; yaw: number; placeRoot: boolean;
}): ReactElement {
  const toPoint = (joint: Point, relative: Sample) => projected(
    placeRoot && relative.targetRoot
      ? [joint[0] + relative.targetRoot[0], joint[1] + relative.targetRoot[1], joint[2] + relative.targetRoot[2]]
      : joint,
    yaw,
  );
  const frame = first.target.map(bone => toPoint(bone.joint, first));
  const minX = frame.reduce((m, p) => Math.min(m, p[0]), Infinity);
  const maxX = frame.reduce((m, p) => Math.max(m, p[0]), -Infinity);
  const minY = frame.reduce((m, p) => Math.min(m, p[1]), Infinity);
  const maxY = frame.reduce((m, p) => Math.max(m, p[1]), -Infinity);
  const span = Math.max(maxX - minX, (maxY - minY) * 1.5, 0.1);
  if (!Number.isFinite(span)) return <p>当前观察方向超出可绘范围。</p>;
  const points = new Map(sample.target.map(bone => {
    const point = toPoint(bone.joint, sample);
    return [bone.slot, [150 + (point[0] - minX - (maxX - minX) * 0.5) * 220 / span,
      90 + (point[1] - minY - (maxY - minY) * 0.5) * 220 / span]] as const;
  }));
  const valid = (point: readonly number[] | undefined): point is readonly [number, number] =>
    point !== undefined && point.every(Number.isFinite);
  return (
    <svg viewBox="0 0 300 180" role="img" aria-label="目标骨骼姿态，原始骨槽可单独检查"
      style={{ width: '100%', maxHeight: 260, overflow: 'hidden', background: 'var(--surface-2, #17212a)', borderRadius: 6 }}>
      {sample.target.map(bone => {
        const at = points.get(bone.slot);
        const parent = bone.parent === undefined ? undefined : points.get(bone.parent);
        if (!valid(at)) return null;
        return (
          <g key={bone.slot}>
            {valid(parent) && <line x1={parent[0]} y1={parent[1]} x2={at[0]} y2={at[1]} stroke="#9ccef7" strokeWidth={2} />}
            <circle cx={at[0]} cy={at[1]} fill="#f7d1a1" r={2.8}><title>骨槽 {bone.slot}</title></circle>
          </g>
        );
      })}
    </svg>
  );
}

function downloadProjection(filename: string, value: unknown) {
  const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
  if (blob.size > NATIVE_MOTION_PROJECT_MAX_BYTES) return false;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function NativeMotionPreview({ send, captureSource }: {
  send: NativeSceneDispatch;
  captureSource?: () => Promise<NativeMotionCapturedSource>;
}): ReactElement {
  const generation = useRef(0);
  const lease = useRef<string | undefined>(undefined);
  const [result, setResult] = useState<NativeMotionResult>();
  const [first, setFirst] = useState<Sample>();
  const [status, setStatus] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [time, setTime] = useState('0');
  const [yaw, setYaw] = useState(0.45);
  const [placeRoot, setPlaceRoot] = useState(false);
  const [foot, setFoot] = useState('');
  const [footStart, setFootStart] = useState('0');
  const [footEnd, setFootEnd] = useState('0');
  const [captured, setCaptured] = useState<NativeMotionCapturedSource>();
  const [activeInput, setActiveInput] = useState<NativeMotionCapturedSource['method'] | 'external'>();
  const [target, setTarget] = useState<NativeSceneRigDefinition>();
  const [maps, setMaps] = useState<Mapping[]>([]);
  const [sourceSlot, setSourceSlot] = useState('');
  const [targetSlot, setTargetSlot] = useState('');
  const [basis, setBasis] = useState('');

  useEffect(() => () => {
    generation.current++;
    const current = lease.current;
    lease.current = undefined;
    if (current) void send({ kind: 'motion-close', lease: current }).catch(() => undefined);
  }, [send]);

  async function open(file: Blob) {
    if (file.size === 0 || file.size > NATIVE_MOTION_PROJECT_MAX_BYTES) {
      setStatus('请选择不超过 4 MiB 的动作方案 JSON 文件。');
      return;
    }
    const id = ++generation.current;
    setBusy(true);
    setStatus(undefined);
    try {
      const read = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (id !== generation.current) return;
      let project = read;
      let input: typeof activeInput = 'external';
      const candidate = JSON.parse(read) as { source?: unknown; clip?: unknown } | null;
      if (candidate && candidate.source === undefined && candidate.clip === undefined) {
        const bound = captured && assembleNativeMotionTarget(candidate, captured);
        if (!bound) {
          setStatus('目标映射方案未绑定这次捕获的源骨架和动作版本。请重新下载模板。');
          return;
        }
        project = JSON.stringify(bound);
        if (new TextEncoder().encode(project).byteLength > NATIVE_MOTION_PROJECT_MAX_BYTES) {
          setStatus('合并的动作与目标映射超过当前 4 MiB 预览上限。');
          return;
        }
        input = captured.method;
      }
      const reply = await send({ kind: 'motion-open', project });
      if (id !== generation.current) {
        if (reply.ok && reply.kind === 'motion-opened') {
          void send({ kind: 'motion-close', lease: reply.lease }).catch(() => undefined);
        }
        return;
      }
      if (!reply.ok || reply.kind !== 'motion-opened') {
        setStatus(reply.ok ? errors['worker-failed'] : errors[reply.code]);
        return;
      }
      lease.current = reply.lease;
      setActiveInput(input);
      setResult(reply.result);
      setFirst(reply.result.frames[0]);
      setPlaceRoot(false);
      setTime('0');
      setFoot('');
      setFootStart('0');
      setFootEnd(String(reply.result.duration));
    } catch {
      if (id === generation.current) setStatus('未能打开这份 UTF-8 动作方案。');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  async function capture() {
    if (!captureSource || busy) return;
    const id = ++generation.current;
    setBusy(true);
    setStatus(undefined);
    setCaptured(undefined);
    setMaps([]);
    setSourceSlot('');
    try {
      const result = await captureSource();
      if (id === generation.current) setCaptured(result);
    } catch (error) {
      if (id === generation.current) setStatus(error instanceof Error ? error.message : '无法读取当前源动作。');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  async function loadRig(file: File) {
    if (!file.size || file.size > 1024 * 1024) { setStatus('目标骨架文件须为 1 MiB 以内的 JSON。'); return; }
    const id = ++generation.current;
    setBusy(true);
    setStatus(undefined);
    try {
      const wire: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
      if (id !== generation.current) return;
      if (!wire || typeof wire !== 'object' || !('kind' in wire) || wire.kind !== 'soulforge-target-rig'
          || !('target' in wire) || !wire.target || typeof wire.target !== 'object') {
        setStatus('请选择在 FLVER 的 Rust 网格检查器中导出的目标骨架。'); return;
      }
      const rig = wire.target as NativeSceneRigDefinition;
      if (typeof rig.revision !== 'string' || !rig.revision || rig.revision.length > 1024 || !Array.isArray(rig.bones)
          || !rig.bones.length || rig.bones.length > 1024 ||
          !rig.bones.every(bone => bone && Number.isSafeInteger(bone.slot) && bone.slot >= 0 && bone.slot <= 0xffff_ffff
            && typeof bone.label === 'string') || new Set(rig.bones.map(bone => bone.slot)).size !== rig.bones.length) {
        setStatus('目标骨架的原槽目录不完整或有重复。'); return;
      }
      setTarget(rig);
      setTargetSlot('');
      setMaps([]);
    } catch {
      if (id === generation.current) setStatus('无法打开目标骨架 JSON。');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  function addMapping() {
    const source = Number(sourceSlot);
    const targetId = Number(targetSlot);
    const axes = basis.trim().split(/\s+/u).map(Number);
    if (!sourceSlot || !targetSlot || !captured?.source.bones.some(bone => bone.slot === source)
        || !target?.bones.some(bone => bone.slot === targetId) ||
        axes.length !== 4 || !axes.every(Number.isFinite) || Math.hypot(...axes) < 1e-10) {
      setStatus('请选择两个骨槽，填写有效的 XYZW 轴变换四元数。'); return;
    }
    if (maps.some(map => map.source === source || map.target === targetId)) {
      setStatus('每个源槽和目标槽只能参与一条映射。'); return;
    }
    setStatus(undefined);
    setMaps(previous => [...previous, { source, target: targetId, axes: axes as Mapping['axes'] }]);
  }

  const fullProject = captured && target && maps.length ? {
    schema: 1, source: captured.source, clip: captured.clip, target, mappings: maps,
    rootPolicy: { kind: 'in-place' }, samples: [...new Set([0, captured.clip.duration / 2, captured.clip.duration])],
  } : undefined;
  const targetInput = fullProject && captured ? {
    schema: 1, sourceRevision: captured.source.revision, clipRevision: captured.clip.revision, target, mappings: maps,
    rootPolicy: fullProject.rootPolicy,
  } : undefined;

  async function sample(measureFoot: boolean) {
    const current = lease.current;
    if (!current || !result || busy) return;
    const timeValue = Number(time);
    if (!time.trim() || !Number.isFinite(timeValue) || timeValue < 0 || timeValue > result.duration) {
      setStatus('采样时间必须在动作的起点与终点之间。');
      return;
    }
    let footRequest: NativeMotionFootRequest | undefined;
    if (measureFoot) {
      const [bone, start, end] = [Number(foot), Number(footStart), Number(footEnd)];
      if (![foot, footStart, footEnd].every(value => value.trim().length > 0) ||
          !result.frames[0]?.target.some(row => row.slot === bone) ||
          !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end > result.duration) {
        setStatus('请填写有效的目标骨槽与接触起止时间。');
        return;
      }
      footRequest = { bone, start, end, point: [0, 0, 0] };
    }
    const id = ++generation.current;
    setBusy(true);
    setStatus(undefined);
    try {
      const reply = await send({ kind: 'motion-sample', lease: current, time: timeValue,
        ...(footRequest ? { foot: footRequest } : {}) });
      if (id !== generation.current || current !== lease.current) return;
      if (reply.ok && reply.kind === 'motion-sampled' && reply.lease === current) setResult(reply.result);
      else setStatus(reply.ok ? errors['worker-failed'] : errors[reply.code]);
    } catch {
      if (id === generation.current) setStatus(errors['worker-failed']);
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  const frame = result?.frames[0];
  return (
    <section aria-label="Rust 动作移植预览" style={{ display: 'grid', gap: 8, padding: '8px 0' }}>
      <p className="muted">载入动作方案：源骨架与关键帧、目标骨架、按骨槽指定的映射。这里显示骨架预览，不写回动作或 TAE 事件。</p>
      {captureSource && <button type="button" disabled={busy} onClick={() => void capture()}>从选中动作捕获源骨架</button>}
      {captured && (
        <>
          <p className="muted">已读取 {captured.source.bones.length} 个源骨槽。可载入 FLVER 网格检查器导出的目标骨架。</p>
          <label>目标骨架 <input type="file" accept=".json,application/json" disabled={busy}
            onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void loadRig(file); }} /></label>
          {target && <fieldset disabled={busy}>
            <legend>逐槽映射</legend>
            <label>源骨槽 <select value={sourceSlot} onChange={event => setSourceSlot(event.target.value)}>
              <option value="">请选择</option>{captured.source.bones.map(bone =>
                <option key={bone.slot} value={bone.slot}>{bone.slot} · {bone.label ?? ''}</option>)}
            </select></label>
            <label>目标骨槽 <select value={targetSlot} onChange={event => setTargetSlot(event.target.value)}>
              <option value="">请选择</option>{target.bones.map(bone =>
                <option key={bone.slot} value={bone.slot}>{bone.slot} · {bone.label}</option>)}
            </select></label>
            <label>轴变换 XYZW <input value={basis} maxLength={100} placeholder="同轴时填 0 0 0 1"
              onChange={event => setBasis(event.target.value)} /></label>
            <button type="button" onClick={addMapping}>添加映射</button>
            <ul>{maps.map(map => <li key={map.source}>{map.source} → {map.target}（{map.axes.join(' ')}）
              <button type="button" onClick={() => setMaps(previous => previous.filter(row => row.source !== map.source))}>移除</button>
            </li>)}</ul>
            {fullProject && targetInput && <>
              <button type="button" onClick={() => void open(new Blob([JSON.stringify(targetInput)]))}>预览映射</button>
              <button type="button" onClick={() => {
                const saved = downloadProjection('SoulForge-动作预览方案.json', fullProject);
                setStatus(saved ? undefined : '动作方案超过网格与 CLI 的 4 MiB 上限，本次未下载。');
              }}>下载网格与 CLI 动作方案</button>
            </>}
          </fieldset>}
          <button type="button" disabled={busy} onClick={() => {
            const saved = downloadProjection('SoulForge-目标骨槽映射模板.json', {
              schema: 1, sourceRevision: captured.source.revision, clipRevision: captured.clip.revision,
              sourceSlots: captured.source.bones.map(bone => ({ slot: bone.slot, label: bone.label, parent: bone.parent })),
              target: { revision: '', bones: [] }, mappings: [], rootPolicy: { kind: 'in-place' },
            });
            setStatus(saved ? undefined : '目标映射模板超过 4 MiB 上限。');
          }}>下载目标映射模板</button>
        </>
      )}
      <label>动作方案 JSON <input type="file" accept=".json,application/json" disabled={busy}
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void open(file); }} /></label>
      {status && <p role="alert">{status}</p>}
      {result && frame && first && (
        <>
          <Drawing sample={frame} first={first} yaw={yaw} placeRoot={placeRoot} />
          {activeInput === 'sampled-grid' && <p className="muted">源动画按有限网格采样；采样点之间是近似预览。</p>}
          <label>视角 <input type="range" min="-3.14" max="3.14" step="0.01" value={yaw}
            onChange={event => setYaw(Number(event.target.value))} /></label>
          <label><input type="checkbox" disabled={frame.rootStatus === 'unknown'} checked={placeRoot}
            onChange={event => setPlaceRoot(event.target.checked)} /> 显示根位移</label>
          <label>采样时间（秒） <input type="number" min={0} max={result.duration} step="any" value={time}
            disabled={busy} onChange={event => setTime(event.target.value)} /></label>
          <button type="button" disabled={busy} onClick={() => void sample(false)}>查看姿态</button>
          <p className="muted">当前 {frame.time.toFixed(3)} / {result.duration.toFixed(3)} 秒。{
            frame.targetRoot ? `根位移：${frame.targetRoot.map(value => value.toFixed(3)).join(', ')}` : '源根位移未提供'
          }。{frame.sourceScaleChanged ? '存在未移植的源缩放变化。' : ''}</p>
          <details>
            <summary>比较一个骨槽的起止位移</summary>
            <label>目标骨槽 <select value={foot} disabled={busy} onChange={event => setFoot(event.target.value)}>
              <option value="">请选择</option>{frame.target.map(bone => <option key={bone.slot} value={bone.slot}>{bone.slot}</option>)}
            </select></label>
            <label>起点（秒） <input type="number" min={0} max={result.duration} step="any" value={footStart}
              disabled={busy} onChange={event => setFootStart(event.target.value)} /></label>
            <label>终点（秒） <input type="number" min={0} max={result.duration} step="any" value={footEnd}
              disabled={busy} onChange={event => setFootEnd(event.target.value)} /></label>
            <button type="button" disabled={busy || !foot} onClick={() => void sample(true)}>测量两端</button>
            {result.foot && <p>水平 {result.foot.horizontalDistance.toFixed(4)}，竖向 {result.foot.verticalChange.toFixed(4)}（骨架单位）。</p>}
            {result.footUnavailable && <p>缺少根位移证据，无法把两端的差值当作全局脚滑。</p>}
          </details>
          <details>
            <summary>骨架和动作版本</summary>
            <dl><dt>源骨架</dt><dd>{result.sourceRevision}</dd><dt>目标骨架</dt><dd>{result.targetRevision}</dd>
              <dt>动作</dt><dd>{result.clipRevision}</dd></dl>
          </details>
        </>
      )}
    </section>
  );
}
