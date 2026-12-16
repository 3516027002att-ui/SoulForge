import type { ReactElement } from 'react';
import { decodeNativeMapDraft, type NativeMapDraft } from '@soulforge/shared';
import { NativeDraftExchange, type DraftExchangeProps } from './NativeDraftExchange.js';

const fields = { position: '位置', rotation: '旋转', scale: '缩放' };
function display(bits: number): string {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, bits);
  const value = view.getFloat32(0);
  return Object.is(value, -0) ? '-0' : String(value);
}

export function NativeMapDraftExchange(props: DraftExchangeProps & { pendingInputs: boolean }): ReactElement {
  const { lease, state: { stamp } } = props;
  return <NativeDraftExchange<NativeMapDraft> {...props} name="地图"
    description="只交换已应用的变换值与来源标识。合入前需核对同一版本，原文件保持不变。"
    conflict="本地已改动相同字段。"
    reviewError={code => code === 'stale' ? '地图、来源层、版本或原值不匹配，未合入。' : undefined}
    decode={decodeNativeMapDraft}
    exportRequest={{ kind: 'map-draft-export', lease, stamp }}
    readExport={reply => {
      if (!reply.ok || reply.kind !== 'map-draft') throw new Error('unexpected-export');
      return decodeNativeMapDraft(reply.draft);
    }}
    reviewRequest={draft => ({ kind: 'map-draft-review', lease, stamp, draft })}
    compare={(draft, reply) => {
      if (!reply.ok || reply.kind !== 'map-draft-review' || reply.current.length !== draft.changes.length) {
        throw new Error('incomplete-review');
      }
      return draft.changes.map(({ key, field, before, after }, index) => {
        const local = reply.current[index]!;
        const status = local === before ? '待合入' : local === after ? '已一致' : '冲突';
        const property = field.slice(0, -2) as keyof typeof fields;
        const label = [key.family === 'part' ? '部件' : '区域', key.offset, fields[property], field.slice(-1).toUpperCase()].join(' ');
        return { status, label, before: display(before), after: display(after), local: display(local) };
      });
    }}
    applyRequest={draft => ({ kind: 'map-draft-apply', lease, stamp, draft })} />;
}
