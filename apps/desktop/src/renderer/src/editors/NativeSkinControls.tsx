import { useEffect, useState, type ReactElement } from 'react';
import type { NativeSceneRequest, NativeSceneState, NativeSkinVertex } from '@soulforge/shared';
import { NativeSkinDraftExchange } from './NativeSkinDraftExchange.js';
import { NativeSkinExport } from './NativeSkinExport.js';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

async function exportSkeleton(
  send: NativeSceneDispatch, lease: string, stamp: NativeSceneState['stamp'], fail: (code: string) => void,
) {
  try {
    const reply = await send({ kind: 'skin-rig', lease, stamp });
    if (!reply.ok || reply.kind !== 'skin-rig') {
      fail(reply.ok ? 'unsupported-field' : reply.code);
      return;
    }
    const file = { kind: 'soulforge-target-rig', schema: 1, target: reply.rig };
    const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
    if (blob.size > 1024 * 1024) { fail('limit'); return; }
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'SoulForge-目标骨架.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch { fail('worker-failed'); }
}

export function NativeSkinControls(props: {
  lease: string;
  mesh: number;
  revision: string;
  state: NativeSceneState;
  busy: boolean;
  exchange: boolean;
  playing: boolean;
  send: NativeSceneDispatch;
  mutate(request: NativeSceneRequest): Promise<boolean>;
  fail(code: string): void;
}): ReactElement {
  const { lease, state, send, fail } = props;
  const vertices = state.pickedSurface?.vertices;
  const signature = vertices?.join(',') ?? '';
  const [chosen, setChosen] = useState(0);
  const [snapshot, setSnapshot] = useState<{ vertex: NativeSkinVertex; stamp: NativeSceneState['stamp'] }>();
  const [donor, setDonor] = useState(0);
  const [receiver, setReceiver] = useState(1);
  const [units, setUnits] = useState('10');
  const [locked, setLocked] = useState<number[]>([]);
  const [angle, setAngle] = useState('45');

  useEffect(() => {
    setChosen(0); setSnapshot(undefined);
  }, [signature, lease]);

  useEffect(() => { setLocked([]); }, [lease]);

  const slot = vertices?.[chosen];
  useEffect(() => {
    if (props.playing || !state.skinAvailable || slot === undefined) return;
    let gone = false;
    void send({ kind: 'skin-vertex', lease, stamp: state.stamp, slot }).then(result => {
      if (gone) return;
      if (result.ok && result.kind === 'skin-vertex') setSnapshot({ vertex: result.vertex, stamp: state.stamp });
      else if (!result.ok) fail(result.code);
    }).catch(() => { if (!gone) fail('worker-failed'); });
    return () => { gone = true; };
  }, [fail, lease, props.playing, send, signature, slot, state.skinAvailable, state.stamp]);

  if (!state.skinAvailable) return <p>此网格没有可核对的原权重与绑定姿势，只显示静态网格</p>;
  if (props.playing) return <p>暂停后可检查顶点与编辑权重。</p>;
  const tools = <>
    {props.exchange && <NativeSkinDraftExchange key={[lease, state.stamp.scene, state.stamp.serial, ...locked].join(':')}
      lease={lease} state={state} locked={locked} busy={props.busy} send={send} mutate={props.mutate} fail={fail} />}
    <button type="button" disabled={props.busy}
      onClick={() => void exportSkeleton(send, lease, state.stamp, fail)}>导出目标骨架</button>
    <NativeSkinExport send={send} lease={lease} stamp={state.stamp} mesh={props.mesh}
      revision={props.revision} busy={props.busy} fail={fail} />
    {!!locked.length && <div>
      <p>已锁定骨骼 {locked.join('、')}</p>
      <button type="button" disabled={props.busy} onClick={() => setLocked([])}>解除全部锁定</button>
    </div>}
  </>;
  if (!vertices?.length) return <section aria-label="原顶点权重">
    {tools}<p>在画面选中一个原始面，再选该面的顶点</p>
  </section>;
  const current = snapshot?.stamp === state.stamp && snapshot.vertex.slot === slot ? snapshot.vertex : undefined;
  const from = current?.lanes.find(lane => lane.lane === donor);
  const to = current?.lanes.find(lane => lane.lane === receiver);
  const disabled = props.busy || !current || !from?.weight || !to?.weight || donor === receiver ||
    locked.includes(from?.bone ?? -1) || locked.includes(to?.bone ?? -1);

  function transfer(): void {
    if (!current || disabled || !/^[1-9]\d{0,2}$/.test(units) || Number(units) > 255) { fail('invalid'); return; }
    void props.mutate({ kind: 'skin-transfer', lease, stamp: state.stamp, slot: current.slot,
      donor, receiver, units: Number(units), locked });
  }

  function preview(degrees: number): void {
    const bone = to?.bone ?? from?.bone;
    if (bone === undefined || !Number.isFinite(degrees) || Math.abs(degrees) > 180) { fail('invalid'); return; }
    void props.mutate({ kind: 'skin-pose', lease, stamp: state.stamp, bone, degrees });
  }

  return <section aria-label="原顶点权重">
    {tools}
    <label>原顶点 <select value={chosen} onChange={event => setChosen(Number(event.target.value))}>
      {vertices.map((id, index) => <option key={`${id}:${index}`} value={index}>{id}</option>)}
    </select></label>
    {current && <>
      <ul className="native-map-rows">{current.lanes.map(lane => <li key={lane.lane}>
        <span>槽 {lane.lane} · {lane.label ?? '未使用'} · {lane.weight}/255</span>
        {lane.bone !== undefined && <label>
          <input type="checkbox" disabled={props.busy} checked={locked.includes(lane.bone)}
            onChange={event => {
              const bone = lane.bone!;
              const next = event.target.checked;
              setLocked(previous => next ? [...new Set([...previous, bone])] : previous.filter(id => id !== bone));
            }} />锁定
        </label>}
      </li>)}</ul>
      <form onSubmit={event => { event.preventDefault(); transfer(); }}>
        <label>从 <select value={donor} onChange={event => setDonor(Number(event.target.value))}>
          {current.lanes.map(lane => <option key={lane.lane} value={lane.lane}>{lane.lane}</option>)}
        </select></label>
        <label>移到 <select value={receiver} onChange={event => setReceiver(Number(event.target.value))}>
          {current.lanes.map(lane => <option key={lane.lane} value={lane.lane}>{lane.lane}</option>)}
        </select></label>
        <label>移入量 <input value={units} inputMode="numeric" maxLength={3} onChange={event => setUnits(event.target.value)} /></label>
        <button className="button" disabled={disabled}>更新草稿</button>
      </form>
      <div>
        <label>试转角度 <input value={angle} inputMode="decimal" maxLength={12} onChange={event => setAngle(event.target.value)} /></label>
        <button type="button" className="button" disabled={props.busy || to?.bone === undefined}
          onClick={() => {
            if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(angle)) { fail('invalid'); return; }
            preview(Number(angle));
          }}>试转接收骨</button>
        <button type="button" className="button" disabled={props.busy} onClick={() => preview(0)}>回参考姿势</button>
      </div>
    </>}
  </section>;
}
