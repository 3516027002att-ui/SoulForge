import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import type {
  NativeSceneBounds, NativeSceneCamera, NativeSceneField, NativeSceneObject, NativeSceneReply,
  NativeSceneRequest, NativeSceneState, NativeSceneStamp,
} from '@soulforge/shared';
import { WorkbenchLayout } from '../workbench/WorkbenchLayout.js';
import { NativeSceneCanvas, type NativeSceneDispatch } from './NativeSceneCanvas.js';
import { NativeMapDraftExchange } from './NativeMapDraftExchange.js';
import { NativeSkinControls } from './NativeSkinControls.js';
import { NativeSkinMotion } from './NativeSkinMotion.js';
import { NativeMaterialPreview } from './NativeMaterialPreview.js';
import './NativeMapPanel.css';

type Opened = Extract<NativeSceneReply, { ok: true; kind: 'opened' }>;
const PAGE_SIZE = 64;
const AXES = ['x', 'y', 'z'] as const;
const TRANSFORMS = [
  { prefix: 'position', label: '位置', property: 'position' },
  { prefix: 'rotation', label: '旋转（度）', property: 'rotationDegrees' },
  { prefix: 'scale', label: '缩放', property: 'scale' },
] as const;
const LABELS: Record<string, string> = {
  unavailable: '未安装或无法加载 Rust 预览模块。可返回原视口。',
  invalid: '该输入不符合当前场景或字段范围。',
  busy: '上一项操作尚未完成。',
  'source-unavailable': '没有可核对的场景来源或完整的原始数据。',
  stale: '当前图像或原件已经换版，本次操作没有应用。',
  'draft-pending': '已有场景草稿。可返回原场景继续编辑，或确认放弃后打开新场景。',
  limit: '当前软件预览已达到工作上限。可缩小视野或返回原视口。',
  'unsupported-field': '原件缺少所需字段或动作轨道。',
  'incompatible-rig': '目标骨架与当前网格的版本、骨槽或参考姿势不一致。请使用本模型导出的目标骨架。',
  'unknown-root': '该方案没有可核对的根位移。',
  'worker-failed': 'Rust 预览未接通或运行失败。未修改磁盘文件。',
};
const signal = (code: string) => LABELS[code] ?? LABELS['worker-failed']!;

function fit(bounds?: NativeSceneBounds): NativeSceneCamera {
  const center: [number, number, number] = [0, 0, 0];
  let extent = 1;
  if (bounds) {
    for (const i of [0, 1, 2] as const) {
      center[i] = (bounds.max[i] + bounds.min[i]) / 2;
      extent = Math.max(extent, bounds.max[i] - bounds.min[i]);
    }
  }
  return { center, yawRadians: 0.32, pitchRadians: 0.58, pixelsPerUnit: Math.min(1e7, Math.max(1e-9, 175 / extent)) };
}
function fieldText(value: number): string { return Object.is(value, -0) ? '-0' : String(value); }
const physicalKey = (object: NativeSceneObject) => `${object.key.family}:${object.key.offset}`;

export function NativeMapPanel({ invoke, resource, label, exit, mode = 'map' }: {
  invoke: NativeSceneDispatch; resource: string; label: string; exit(): void; mode?: 'map' | 'model';
}): ReactElement {
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const send = useCallback((request: NativeSceneRequest): Promise<NativeSceneReply> => {
    const result = tail.current.then(() => invoke(request)).catch(() => ({ ok: false as const, code: 'worker-failed' as const }));
    tail.current = result;
    return result;
  }, [invoke]);
  const generation = useRef(0);
  const leaseRef = useRef<string | undefined>(undefined);
  const [opened, setOpened] = useState<Opened>();
  const [state, setState] = useState<NativeSceneState>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [presented, setPresented] = useState<NativeSceneStamp>();
  const mutating = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [meshName, setMeshName] = useState('0');
  const [mesh, setMesh] = useState(0);
  const [pending, setPending] = useState<{ resource: string; lease: string }>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [rows, setRows] = useState<NativeSceneObject[]>([]);
  const [page, setPage] = useState(0);
  const [camera, setCamera] = useState<NativeSceneCamera>(() => fit());
  const [draftText, setDraftText] = useState<string>();
  const [exchange, setExchange] = useState(false);
  const [input, setInput] = useState<Record<string, string>>({});
  const fail = useCallback((code: string) => { setPlaying(false); setMessage(signal(code)); }, []);

  useEffect(() => {
    const here = ++generation.current;
    setOpened(undefined); setState(undefined); setPending(undefined); setConfirmDiscard(false);
    setPage(0); setRows([]); setDraftText(undefined); setInput({}); setExchange(false);
    setPlaying(false); setPresented(undefined);
    setMessage('正在打开 Rust 场景…');
    const intent: NativeSceneRequest = mode === 'model' ? { kind: 'open-model', resource, mesh } : { kind: 'open-map', resource };
    void send(intent).then(reply => {
      if (generation.current !== here) {
        if (reply.ok && reply.kind === 'opened') void send({ kind: 'park', lease: reply.lease });
        return;
      }
      if (!reply.ok) { setPending(reply.pending); fail(reply.code); return; }
      if (reply.kind !== 'opened') { fail('worker-failed'); return; }
      leaseRef.current = reply.lease;
      setOpened(reply); setState(reply.state); setCamera(fit(reply.bounds)); setMessage('');
    });
    return () => {
      generation.current++;
      const lease = leaseRef.current;
      leaseRef.current = undefined;
      if (lease) void send({ kind: 'park', lease });
    };
  }, [attempt, fail, mesh, mode, resource, send]);

  useEffect(() => {
    if (!opened) return;
    let gone = false;
    void send({ kind: 'list', lease: opened.lease, first: page * PAGE_SIZE, size: PAGE_SIZE }).then(reply => {
      if (gone) return;
      if (reply.ok && reply.kind === 'list') setRows(reply.rows);
      else if (!reply.ok) fail(reply.code);
    });
    return () => { gone = true; };
  }, [opened, page, send, fail]);

  const mutate = useCallback(async (request: NativeSceneRequest): Promise<boolean> => {
    if (mutating.current) return false;
    if (request.kind !== 'skin-motion-seek') setPlaying(false);
    const here = generation.current;
    mutating.current = true; setBusy(true);
    try {
      const reply = await send(request);
      if (here !== generation.current) return false;
      if (!reply.ok) { fail(reply.code); return false; }
      if (reply.kind !== 'state') return false;
      setState(reply.state); setDraftText(undefined);
      setMessage(request.kind === 'map-draft-apply' || request.kind === 'skin-draft-apply' ? '已合入当前草稿，可一次撤销。原文件未更改。' : '');
      return true;
    } finally {
      mutating.current = false; setBusy(false);
    }
  }, [fail, send]);

  function selected(): NativeSceneObject | undefined { return state?.selected; }
  async function loadSelectedSurface(): Promise<void> {
    if (!opened || !state || state.selected?.key.family !== 'part' || mutating.current) return;
    const here = generation.current;
    const selection = state.selected.key;
    mutating.current = true;
    setBusy(true);
    setMessage('正在读取选中模型的原网格与面集…');
    try {
      // Do not block viewport frames on the format reader. Delivery still
      // consumes the original state stamp, so it cannot attach to a new part.
      const reply = await invoke({ kind: 'map-surface', lease: opened.lease, stamp: state.stamp, key: selection });
      if (here !== generation.current) return;
      if (!reply.ok) {
        if (reply.code === 'source-unavailable') setMessage('没有核对到该部件的原模型，保留原显示。');
        else fail(reply.code);
        return;
      }
      if (reply.kind !== 'state' && reply.kind !== 'map-model-empty') { fail('worker-failed'); return; }
      if (reply.kind === 'state') setState(reply.state);
      const s = reply.kind === 'state' ? reply.state.mapModelStatus : reply.status;
      setMessage(s ? ['原面集 ' + s.chunks, '实例 ' + s.instances, '空 ' + s.empty,
        '不支持 ' + s.unsupported, '独立变体 ' + s.variants, '超预算 ' + s.budget,
        '保留标记实例 ' + s.omittedInstances].join(' · ') : '原模型已显示。');
    } catch {
      if (here === generation.current) fail('worker-failed');
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }
  function confirmField(event: FormEvent<HTMLFormElement>, field: NativeSceneField, fieldId: string): void {
    event.preventDefault();
    const current = selected();
    const literal = input[fieldId];
    if (!opened || !state || !current || literal === undefined || busy) return;
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(literal) ||
        !Number.isFinite(Math.fround(Number(literal)))) { fail('invalid'); return; }
    void mutate({ kind: 'set', lease: opened.lease, stamp: state.stamp, key: current.key, field, value: Number(literal) })
      .then(ok => { if (ok) setInput(prior => {
        if (prior[fieldId] !== literal) return prior;
        const next = { ...prior }; delete next[fieldId]; return next;
      }); });
  }

  function showDraft(lease: string): void {
    const here = generation.current;
    void send({ kind: 'draft', lease }).then(reply => {
      if (here !== generation.current) return;
      if (!reply.ok) { fail(reply.code); return; }
      if (reply.kind === 'draft') {
        const { resource: original, revision, changes, weights } = reply;
        setDraftText(JSON.stringify({ resource: original, revision, changes, ...(weights?.length ? { weights } : {}) }, null, 2));
      }
    });
  }

  async function rehearseDraft(): Promise<void> {
    if (!opened || !state?.dirty || mutating.current) return;
    const here = generation.current;
    mutating.current = true;
    setBusy(true);
    try {
      const result = await send({ kind: 'rehearse-map', lease: opened.lease, stamp: state.stamp });
      if (here !== generation.current) return;
      if (!result.ok) { fail(result.code); return; }
      if (result.kind !== 'rehearsed-map') { fail('worker-failed'); return; }
      const e = result.evidence;
      setMessage(`离线副本：已核对 ${e.appliedReadback}/${e.fields} 项变更，恢复后核对 ${e.restoredReadback}/${e.fields} 项。当前草稿保留。`);
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function discard(lease: string): Promise<void> {
    const here = generation.current;
    const reply = await send({ kind: 'discard', lease });
    if (here !== generation.current) return;
    if (!reply.ok) { fail(reply.code); return; }
    leaseRef.current = undefined;
    setAttempt(value => value + 1);
  }
  function changePage(delta: number): void {
    setRows([]);
    setPage(value => Math.max(0, value + delta));
  }
  const focus = () => {
    const object = selected();
    if (object) setCamera(value => ({ ...value, center: object.position }));
  };
  const orbit = (yaw: number, pitch = 0) => setCamera(value => ({
    ...value,
    yawRadians: (value.yawRadians + yaw) % (2 * Math.PI),
    pitchRadians: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, value.pitchRadians + pitch)),
  }));
  const zoom = (ratio: number) => setCamera(value => ({ ...value, pixelsPerUnit: Math.max(1e-9, Math.min(1e7, value.pixelsPerUnit * ratio)) }));
  const current = selected();
  const currentId = current ? physicalKey(current) : undefined;
  const visibleBounds = state?.skinBounds ?? opened?.bounds;

  return <WorkbenchLayout label={mode === 'model' ? 'Rust 网格检查' : 'Rust 地图摆放工作台'} className="native-map-workbench"
    toolbar={<div className="native-map-toolbar">
      <button type="button" className="button" onClick={exit}>返回原视口</button>
      <strong>{label}</strong>
      <span>{mode === 'model' ? '原网格预览 · 可试贴图 · 支持的权重仅编辑草稿' : '软件摆放预览 · 可读取选中原网格 · 仅草稿'}</span>
      {state?.mapResidency && <span>
        已载入 {state.mapResidency.models} 个模型 · {state.mapResidency.instances} 个实例
        {state.mapResidency.evictedModels > 0 && <> · 因预览上限已将 {state.mapResidency.evictedModels} 个旧模型退回标记（累计）</>}
      </span>}
      {mode === 'model' && <form className="native-map-toolbar" onSubmit={event => {
        event.preventDefault();
        if (/^(0|[1-9][0-9]*)$/.test(meshName) && Number(meshName) <= 65_535) {
          if (mesh === Number(meshName)) setAttempt(value => value + 1);
          else setMesh(Number(meshName));
        } else fail('invalid');
      }}>
        <label>网格槽 <input value={meshName} inputMode="numeric" maxLength={5} onChange={event => setMeshName(event.target.value)} /></label>
        <button className="button">打开网格</button>
      </form>}
      {opened && state && (mode === 'map' || state.skinAvailable) && <>
        <button type="button" className="button" disabled={busy || !state.canUndo}
          onClick={() => { void mutate({ kind: 'undo', lease: opened.lease, stamp: state.stamp }); }}>撤销</button>
        <button type="button" className="button" disabled={busy || !state.canRedo}
          onClick={() => { void mutate({ kind: 'redo', lease: opened.lease, stamp: state.stamp }); }}>重做</button>
        <button type="button" className="button" disabled={!state.dirty}
          onClick={() => showDraft(opened.lease)}>查看草稿</button>
        <button type="button" className="button" aria-expanded={exchange}
          onClick={() => setExchange(value => !value)}>草稿交换</button>
        {mode === 'map' && <button type="button" className="button" disabled={busy || !state.dirty}
          title="只在本工具的临时副本应用并恢复，不连接游戏"
          onClick={() => void rehearseDraft()}>离线副本预演</button>}
      </>}
    </div>}
    columns={[
      {
        id: 'native-map-objects', title: mode === 'model' ? '原网格' : '地图对象', hint: opened ? String(opened.total) : '',
        initialWidth: 210, minWidth: 145,
        children: <>
          {opened && <div className="native-map-toolbar">
            <button type="button" className="button" disabled={page === 0} onClick={() => changePage(-1)}>上一页</button>
            <button type="button" className="button" disabled={(page + 1) * PAGE_SIZE >= opened.total}
              onClick={() => changePage(1)}>下一页</button>
          </div>}
          <ul className="native-map-rows">{rows.map(row => <li key={physicalKey(row)}>
            <button type="button" className="button" disabled={busy}
              aria-pressed={physicalKey(row) === currentId}
              onClick={() => {
                if (opened && state) void mutate({ kind: 'select', lease: opened.lease, stamp: state.stamp, key: row.key });
              }}>{row.label || '未命名'} <small>{row.key.family === 'part' ? '部件' : row.key.family === 'model' ? '网格' : '区域'} · {row.key.offset}</small></button>
          </li>)}</ul>
          {opened && opened.total === 0 && <p>此预览没有可确认位置的对象</p>}
        </>,
      },
      {
        id: 'native-map-view', title: '场景', minWidth: 260,
        children: <div className="native-map-view">
          <div className="native-map-toolbar">
            <button type="button" className="button" onClick={() => setCamera(fit(visibleBounds))}>全图</button>
            <button type="button" className="button" disabled={!current} onClick={focus}>聚焦选中</button>
            <button type="button" className="button" onClick={() => orbit(-0.2)}>左转</button>
            <button type="button" className="button" onClick={() => orbit(0.2)}>右转</button>
            <button type="button" className="button" onClick={() => zoom(1.25)}>放大</button>
            <button type="button" className="button" onClick={() => zoom(0.8)}>缩小</button>
          </div>
          {opened && state && <NativeSceneCanvas key={opened.lease} send={send} lease={opened.lease} camera={camera}
            serial={state.stamp.serial} whenFit={() => setCamera(fit(visibleBounds))}
            {...(state.skinAvailable ? { whenPresented: setPresented, whenInteract: () => setPlaying(false) } : {})} whenFocus={focus}
            whenOrbit={orbit} whenZoom={zoom} whenError={fail}
            whenPick={(frame, sequence, x, y) => { void mutate({ kind: 'pick', lease: opened.lease, frame, sequence, x, y }); }} />}
          {mode === 'model' && opened && state?.skinAvailable && <NativeSkinMotion key={'motion:' + opened.lease}
            lease={opened.lease} state={state} busy={busy} playing={playing} setPlaying={setPlaying}
            presented={presented} mutate={mutate} />}
        </div>,
      },
      {
        id: 'native-map-properties', title: mode === 'model' ? '原面信息' : '变换', initialWidth: 254, minWidth: 151,
        children: <div className="native-map-properties">
          {mode === 'map' && exchange && opened && state && <>
            <NativeMapDraftExchange key={opened.lease + ':' + state.stamp.scene + ':' + state.stamp.serial}
              lease={opened.lease} state={state} busy={busy} pendingInputs={Object.keys(input).length > 0}
              send={send} mutate={mutate} fail={fail} />
            {Object.keys(input).length > 0 && <button type="button" className="button" disabled={busy}
              onClick={() => setInput({})}>清除未应用的输入</button>}
          </>}
          {!current && <p>在左栏或画面选择对象</p>}
          {mode === 'map' && current && <><p>{current.label || '未命名'} · {current.key.offset}</p>
            {current.key.family === 'part' && <button type="button" className="button" disabled={busy}
              onClick={() => void loadSelectedSurface()}>读取原模型</button>}
            {state?.mapSurface?.part.offset === current.key.offset && current.key.family === 'part' && <p>
              原模型槽 {state.mapSurface.modelOffset}
            </p>}
            {TRANSFORMS.map(({ prefix, label: groupLabel, property }) => {
              const vector = current[property];
              if (!vector) return null;
              return <fieldset key={prefix} className="native-map-transform">
                <legend>{groupLabel}</legend>
                {AXES.map((axis, index) => {
                  const field = `${prefix}-${axis}` as const;
                  const fieldId = `${currentId}:${field}`;
                  const direction = axis.toUpperCase();
                  return <form key={fieldId} onSubmit={event => confirmField(event, field, fieldId)}>
                    <label>{direction} <input aria-label={`${direction} ${groupLabel}`} inputMode="decimal"
                      value={input[fieldId] ?? fieldText(vector[index]!)} maxLength={48}
                      onChange={event => { const value = event.target.value; setInput(prior => ({ ...prior, [fieldId]: value })); }} /></label>
                    <button className="button" disabled={busy || input[fieldId] === undefined}>应用</button>
                  </form>;
                })}
              </fieldset>;
            })}
          </>}

          {mode === 'model' && current && <p>{current.label}</p>}
          {state?.pickedSurface && <p>
            {state.pickedSurface.mapIdentity && <>网格 {state.pickedSurface.mapIdentity.mesh} · 原材质槽 {state.pickedSurface.mapIdentity.materialSlot} · </>}面集 {state.pickedSurface.faceSet} · 原索引起点 {state.pickedSurface.primitiveStart}
          </p>}
          {mode === 'model' && opened && state && <NativeSkinControls key={'skin:' + opened.lease} lease={opened.lease}
            mesh={mesh} revision={opened.revision} state={state} exchange={exchange} playing={playing}
            busy={busy} send={send} mutate={mutate} fail={fail} />}
          {mode === 'model' && opened && state && <NativeMaterialPreview key={opened.lease}
            lease={opened.lease} state={state} busy={busy} mutate={mutate} fail={fail} />}
          {(state?.dirty || pending) && <button type="button" className="button"
            onClick={() => setConfirmDiscard(true)} disabled={busy}>放弃本场景草稿…</button>}
          {confirmDiscard && (opened || pending) && <p className="native-map-toolbar">
            <button type="button" className="button" onClick={() => { void discard((opened ?? pending)!.lease); }}>确认放弃</button>
            <button type="button" className="button" onClick={() => setConfirmDiscard(false)}>保留</button>
          </p>}
          {pending && <button type="button" className="button" onClick={() => showDraft(pending.lease)}>查看保留的草稿</button>}
          {draftText !== undefined && <label>{mode === 'model' ? '逐槽权重草稿（原始字节）' : '逐字段草稿（原始浮点位型）'}
            <textarea readOnly aria-label="Rust 场景草稿" value={draftText} rows={12} />
          </label>}
        </div>,
      },
    ]}
    footer={<div role="status">{message || (opened && opened.omitted > 0 ? `另有 ${opened.omitted} 项来源待核，未显示标记。` :
      state?.dirty ? '当前草稿仅在桌面会话内，未写入游戏文件。' : '')}</div>} />;
}
