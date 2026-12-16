import { useEffect, useRef, useState, type ReactElement } from 'react';
import { decodeNativeMapDraft, NATIVE_SCENE_DRAFT_MAX_BYTES, type NativeMapDraft, type NativeSceneRequest,
  type NativeSceneState } from '@soulforge/shared';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

const PAGE = 16;
const fields = { position: '位置', rotation: '旋转', scale: '缩放' };
function display(bits: number): string {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, bits);
  const value = view.getFloat32(0);
  return Object.is(value, -0) ? '-0' : String(value);
}

function compare(draft: NativeMapDraft, current: number[]) {
  if (current.length !== draft.changes.length) throw new Error('incomplete-review');
  const rows = draft.changes.map(({ key, field, before, after }, index) => {
    const local = current[index]!;
    const status = local === before ? '待合入' : local === after ? '已一致' : '冲突';
    const property = field.slice(0, -2) as keyof typeof fields;
    const label = [key.family === 'part' ? '部件' : '区域', key.offset, fields[property], field.slice(-1).toUpperCase()].join(' ');
    return { status, label, before, after, local };
  });
  const conflicts = rows.filter(row => row.status === '冲突');
  const incoming = rows.filter(row => row.status === '待合入');
  const same = rows.filter(row => row.status === '已一致');
  return { draft, rows: [...conflicts, ...incoming, ...same], conflicts: conflicts.length, incoming: incoming.length, same: same.length };
}

// The enclosing panel remounts this review for every change of lease or stamp.
// Neither an asynchronous file read nor a pending comparison can authorize a later edit.
export function NativeMapDraftExchange({ state, lease, busy, pendingInputs, send, mutate, fail }: {
  state: NativeSceneState; lease: string; busy: boolean; pendingInputs: boolean;
  send: NativeSceneDispatch; mutate(request: NativeSceneRequest): Promise<boolean>; fail(code: string): void;
}): ReactElement {
  const [review, setReview] = useState<ReturnType<typeof compare>>();
  const [note, setNote] = useState('');
  const [page, setPage] = useState(0);
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const stamp = state.stamp;

  async function download(): Promise<void> {
    if (!state.dirty || reading || busy) return;
    const here = ++generation.current;
    setReading(true);
    setNote('');
    try {
      const reply = await send({ kind: 'map-draft-export', lease, stamp });
      if (here !== generation.current) return;
      if (!reply.ok || reply.kind !== 'map-draft') { fail(reply.ok ? 'worker-failed' : reply.code); return; }
      const data = decodeNativeMapDraft(reply.draft);
      const blob = new Blob([JSON.stringify(data) + '\n'], { type: 'application/json' });
      if (blob.size > NATIVE_SCENE_DRAFT_MAX_BYTES) { fail('limit'); return; }
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'SoulForge-地图草稿-' + data.source.revision.slice(0, 8) + '.json';
        anchor.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch {
      if (here === generation.current) fail('worker-failed');
    } finally { if (here === generation.current) setReading(false); }
  }

  async function inspect(file: File | undefined): Promise<void> {
    if (!file || busy) return;
    const here = ++generation.current;
    setReading(true);
    setNote('');
    setReview(undefined);
    setPage(0);
    try {
      if (!file.size || file.size > NATIVE_SCENE_DRAFT_MAX_BYTES) {
        setNote('请选择 1 MiB 以内的地图草稿 JSON。'); return;
      }
      const bytes = await file.arrayBuffer();
      if (here !== generation.current) return;
      const draft = decodeNativeMapDraft(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      const reply = await send({ kind: 'map-draft-review', lease, stamp, draft });
      if (here !== generation.current) return;
      if (!reply.ok || reply.kind !== 'map-draft-review') {
        if (!reply.ok && reply.code === 'stale') setNote('地图、来源层、版本或原值不匹配，未合入。');
        else fail(reply.ok ? 'worker-failed' : reply.code);
        return;
      }
      setReview(compare(draft, reply.current));
    } catch {
      if (here === generation.current) setNote('无法读取该地图草稿。请检查文件格式、字段和版本。');
    } finally { if (here === generation.current) setReading(false); }
  }

  const disabled = busy || reading;
  return <section className="native-draft-exchange" aria-label="地图草稿交换">
    <strong>地图草稿交换</strong>
    <p>只交换已应用的变换值与来源标识。合入前需核对同一版本，原文件保持不变。</p>
    <button className="button" type="button" disabled={disabled || !state.dirty}
      onClick={() => void download()}>导出地图草稿</button>
    <label>导入地图草稿
      <input type="file" accept=".json,application/json" aria-label="导入地图草稿" disabled={disabled}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          return inspect(file);
        }} />
    </label>
    {reading && <p role="status">正在核对…</p>}
    {note && <p role="alert">{note}</p>}
    {review && <>
      <p role="status">待合入 {review.incoming} · 已一致 {review.same} · 冲突 {review.conflicts}</p>
      {review.conflicts > 0 && <p role="alert">本地已改动相同字段。请先解决冲突，整份草稿均未合入。</p>}
      {pendingInputs && <p role="alert">请先处理尚未应用的输入。</p>}
      <ol start={page * PAGE + 1}>{review.rows.slice(page * PAGE, (page + 1) * PAGE).map(row =>
        <li key={row.label}>
          <strong>{row.status} · {row.label}</strong>
          <div>原值 {display(row.before)} → 导入 {display(row.after)}</div>
          {row.status === '冲突' && <div>当前 {display(row.local)}</div>}
        </li>)}</ol>
      {review.rows.length > PAGE && <div className="native-map-toolbar">
        <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>上一组</button>
        <span>{page + 1} / {Math.ceil(review.rows.length / PAGE)}</span>
        <button type="button" disabled={(page + 1) * PAGE >= review.rows.length} onClick={() => setPage(page + 1)}>下一组</button>
      </div>}
      <button type="button" className="button" disabled={disabled || pendingInputs || !!review.conflicts || !review.incoming}
        onClick={() => {
          if (!disabled && !pendingInputs && !review.conflicts && review.incoming) {
            void mutate({ kind: 'map-draft-apply', lease, stamp, draft: review.draft });
          }
        }}>合入当前草稿</button>
      <button type="button" className="button" disabled={disabled} onClick={() => setReview(undefined)}>取消导入</button>
    </>}
  </section>;
}
