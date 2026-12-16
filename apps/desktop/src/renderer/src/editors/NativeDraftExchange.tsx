import { useEffect, useRef, useState, type ReactElement } from 'react';
import { NATIVE_SCENE_DRAFT_MAX_BYTES, type NativeDraftSource, type NativeSceneFailure, type NativeSceneReply,
  type NativeSceneRequest, type NativeSceneState } from '@soulforge/shared';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

const PAGE = 16;

export interface DraftExchangeProps {
  state: NativeSceneState;
  lease: string;
  busy: boolean;
  send: NativeSceneDispatch;
  mutate(request: NativeSceneRequest): Promise<boolean>;
  fail(code: string): void;
}

export interface DraftReviewRow {
  status: '待合入' | '已一致' | '冲突';
  label: string;
  before: string;
  after: string;
  local: string;
}

interface Exchange<T> extends DraftExchangeProps {
  name: string;
  description: string;
  conflict: string;
  pendingInputs?: boolean;
  reviewError(code: NativeSceneFailure): string | undefined;
  decode(input: unknown): T;
  exportRequest: NativeSceneRequest;
  readExport(reply: NativeSceneReply): T;
  reviewRequest(draft: T): NativeSceneRequest;
  compare(draft: T, reply: NativeSceneReply): DraftReviewRow[];
  applyRequest(draft: T): NativeSceneRequest;
}

function comparison<T>(draft: T, rows: DraftReviewRow[]) {
  const conflicts = rows.filter(row => row.status === '冲突');
  const incoming = rows.filter(row => row.status === '待合入');
  const same = rows.filter(row => row.status === '已一致');
  return { draft, rows: [...conflicts, ...incoming, ...same], conflicts: conflicts.length, incoming: incoming.length, same: same.length };
}

// The enclosing panel remounts this review for every change of lease or stamp.
// Neither an asynchronous file read nor a pending comparison can authorize a later edit.
export function NativeDraftExchange<T extends { source: NativeDraftSource }>(props: Exchange<T>): ReactElement {
  const { name, state, busy, pendingInputs, send, mutate, fail } = props;
  const [review, setReview] = useState<ReturnType<typeof comparison<T>>>();
  const [note, setNote] = useState('');
  const [page, setPage] = useState(0);
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);

  async function download(): Promise<void> {
    if (!state.dirty || reading || busy) return;
    const here = ++generation.current;
    setReading(true);
    setNote('');
    try {
      const reply = await send(props.exportRequest);
      if (here !== generation.current) return;
      if (!reply.ok) { fail(reply.code); return; }
      const data = props.readExport(reply);
      const blob = new Blob([JSON.stringify(data) + '\n'], { type: 'application/json' });
      if (blob.size > NATIVE_SCENE_DRAFT_MAX_BYTES) { fail('limit'); return; }
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'SoulForge-' + name + '草稿-' + data.source.revision.slice(0, 8) + '.json';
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
        setNote(`请选择 1 MiB 以内的${name}草稿 JSON。`); return;
      }
      const bytes = await file.arrayBuffer();
      if (here !== generation.current) return;
      const draft = props.decode(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      const reply = await send(props.reviewRequest(draft));
      if (here !== generation.current) return;
      if (!reply.ok) {
        const warning = props.reviewError(reply.code);
        if (warning) setNote(warning);
        else fail(reply.code);
        return;
      }
      setReview(comparison(draft, props.compare(draft, reply)));
    } catch {
      if (here === generation.current) setNote(`无法读取该${name}草稿。请检查文件格式、字段和版本。`);
    } finally { if (here === generation.current) setReading(false); }
  }

  const disabled = busy || reading;
  return <section className="native-draft-exchange" aria-label={`${name}草稿交换`}>
    <strong>{name}草稿交换</strong>
    <p>{props.description}</p>
    <button className="button" type="button" disabled={disabled || !state.dirty}
      onClick={() => void download()}>{`导出${name}草稿`}</button>
    <label>{`导入${name}草稿`}
      <input type="file" accept=".json,application/json" aria-label={`导入${name}草稿`} disabled={disabled}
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
      {review.conflicts > 0 && <p role="alert">{props.conflict}请先解决冲突，整份草稿均未合入。</p>}
      {pendingInputs && <p role="alert">请先处理尚未应用的输入。</p>}
      <ol start={page * PAGE + 1}>{review.rows.slice(page * PAGE, (page + 1) * PAGE).map(row =>
        <li key={row.label}>
          <strong>{row.status} · {row.label}</strong>
          <div>原值 {row.before} → 导入 {row.after}</div>
          {row.status === '冲突' && <div>当前 {row.local}</div>}
        </li>)}</ol>
      {review.rows.length > PAGE && <div className="native-map-toolbar">
        <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>上一组</button>
        <span>{page + 1} / {Math.ceil(review.rows.length / PAGE)}</span>
        <button type="button" disabled={(page + 1) * PAGE >= review.rows.length} onClick={() => setPage(page + 1)}>下一组</button>
      </div>}
      <button type="button" className="button" disabled={disabled || !!pendingInputs || !!review.conflicts || !review.incoming}
        onClick={() => {
          if (!disabled && !pendingInputs && !review.conflicts && review.incoming) {
            void mutate(props.applyRequest(review.draft));
          }
        }}>合入当前草稿</button>
      <button type="button" className="button" disabled={disabled} onClick={() => setReview(undefined)}>取消导入</button>
    </>}
  </section>;
}
