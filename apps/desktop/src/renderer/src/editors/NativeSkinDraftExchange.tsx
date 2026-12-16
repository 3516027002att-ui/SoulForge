import type { ReactElement } from 'react';
import { decodeNativeSkinDraft, type NativeSkinDraft } from '@soulforge/shared';
import { NativeDraftExchange, type DraftExchangeProps } from './NativeDraftExchange.js';

export function NativeSkinDraftExchange(props: DraftExchangeProps & { locked: number[] }): ReactElement {
  const { lease, state: { stamp }, locked } = props;
  return <NativeDraftExchange<NativeSkinDraft> {...props} name="权重"
    description="只交换原顶点的权重差异与来源标识。仅合入同版网格，保留参考姿势与原文件。"
    conflict="本地改过同一顶点的权重。"
    reviewError={code => {
      if (code === 'stale') return '文件、来源层、版本、网格或面集不匹配，未合入。';
      if (code === 'unsupported-field') return '请核对原顶点、骨骼、锁定项和权重原值。未合入。';
      return undefined;
    }}
    decode={decodeNativeSkinDraft}
    exportRequest={{ kind: 'skin-draft-export', lease, stamp }}
    readExport={reply => {
      if (!reply.ok || reply.kind !== 'skin-draft') throw new Error('unexpected-export');
      return decodeNativeSkinDraft(reply.draft);
    }}
    reviewRequest={draft => ({ kind: 'skin-draft-review', lease, stamp, draft, locked })}
    compare={(draft, reply) => {
      if (!reply.ok || reply.kind !== 'skin-draft-review' || reply.current.length !== draft.weights.length) {
        throw new Error('incomplete-review');
      }
      return draft.weights.map(({ vertex, lane, bone, before, after }, index) => {
        const { current, conflict } = reply.current[index]!;
        const status = conflict ? '冲突' : current === after ? '已一致' : current === before ? '待合入' : '冲突';
        const label = `顶点 ${vertex} · 槽 ${lane} · 骨骼 ${bone}`;
        return { status, label, before: before + '/255', after: after + '/255', local: current + '/255' };
      });
    }}
    applyRequest={draft => ({ kind: 'skin-draft-apply', lease, stamp, draft, locked })} />;
}
