import { useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { NATIVE_SKIN_GLB_MAX_BYTES, type NativeSceneStamp } from '@soulforge/shared';
import type { NativeSceneDispatch } from './NativeSceneCanvas.js';

interface Props {
  send: NativeSceneDispatch;
  lease: string;
  stamp: NativeSceneStamp;
  busy: boolean;
  mesh: number;
  revision: string;
  fail(code: string): void;
}

// This reads only the bounded directory of our own GLB response. Never let a
// stale mesh, a truncated chunk or an external buffer become a local download.
function checkDirectory(glb: Uint8Array, revision: string, mesh: number) {
  if (!(glb instanceof Uint8Array) || glb.byteLength < 32 || glb.byteLength > NATIVE_SKIN_GLB_MAX_BYTES ||
      !/^[a-f0-9]{64}$/i.test(revision)) return;
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const word = (offset: number) => view.getUint32(offset, true);
  const end = 20 + word(12);
  if (word(0) !== 0x46546c67 || word(4) !== 2 || word(8) !== glb.byteLength ||
      word(16) !== 0x4e4f534a || end % 4 || end > 2 * 1024 * 1024 || end + 8 >= glb.byteLength ||
      word(end + 4) !== 0x004e4942 || word(end) !== glb.byteLength - end - 8) return;
  try {
    const file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(glb.subarray(20, end)));
    const surface = file.meshes[0].primitives[0];
    const source = surface.extras;
    const positions = file.accessors[surface.attributes.POSITION];
    const influences = file.accessors[surface.attributes.JOINTS_0];
    const weights = file.accessors[surface.attributes.WEIGHTS_0];
    const indices = file.accessors[surface.indices];
    const joints = file.skins[0].joints;
    const inverse = file.accessors[file.skins[0].inverseBindMatrices];
    const count = positions.count;
    if (file.asset.version !== '2.0' || file.buffers.length !== 1 || file.buffers[0].uri !== undefined ||
        file.buffers[0].byteLength !== word(end) || file.images !== undefined || file.animations !== undefined ||
        file.meshes.length !== 1 || file.meshes[0].primitives.length !== 1 || file.skins.length !== 1 ||
        source.sourceRevision !== revision || source.mesh !== mesh || source.space !== 'bind-model' ||
        source.sourcePrimitiveEncoding !== 'uint32-le' || !Number.isSafeInteger(source.faceSet) || source.faceSet < 0 ||
        !Number.isSafeInteger(count) || count <= 0 || count > 100_000 || positions.componentType !== 5126 ||
        weights.count !== count || weights.componentType !== 5121 || weights.normalized !== true ||
        influences.count !== count || influences.componentType !== 5123 ||
        !Array.isArray(joints) || !joints.length || joints.length > 512 || inverse.count !== joints.length ||
        !Number.isSafeInteger(indices.count) || indices.count < 3 || indices.count > 300_000 || indices.count % 3 ||
        indices.componentType !== 5125) return;

    // Check the four regions of this specific native layout in constant
    // time. Index offsets and inverse matrices must be inside the same BIN.
    const views = file.bufferViews;
    const stride = views[positions.bufferView].byteStride;
    if (views.length !== 4 || !Number.isSafeInteger(stride) || stride < 24 || stride > 56 || stride % 8 ||
        influences.bufferView !== positions.bufferView || weights.bufferView !== positions.bufferView) return;
    let cursor = 0;
    function region(index: number, size: number) {
      const view = views[index];
      if (view.buffer !== 0 || view.byteOffset !== cursor || view.byteLength !== size) return false;
      cursor += size;
      return true;
    }
    if (!region(positions.bufferView, stride * count) || !region(indices.bufferView, indices.count * 4) ||
        !region(inverse.bufferView, joints.length * 64) || !region(source.sourcePrimitiveView, indices.count / 3 * 4) ||
        cursor !== word(end)) return;
    return { vertices: count as number, bones: joints.length, faceSet: source.faceSet as number };
  } catch { return; }
}

export function NativeSkinExport({ send, lease, stamp, busy, mesh, revision, fail }: Props): ReactElement {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const active = useRef(false);
  const generation = useRef(0);
  useLayoutEffect(() => {
    active.current = false;
    setPending(false);
    setNotice('');
    return () => { generation.current++; };
  }, [lease, stamp.scene, stamp.serial, mesh, revision]);

  async function save(): Promise<void> {
    if (busy || active.current) return;
    const here = generation.current;
    active.current = true;
    setPending(true);
    setNotice('');
    try {
      const reply = await send({ kind: 'skin-glb-export', lease, stamp });
      if (here !== generation.current) return;
      if (!reply.ok) { fail(reply.code); return; }
      if (reply.kind !== 'skin-glb' || reply.stamp.scene !== stamp.scene || reply.stamp.serial !== stamp.serial) {
        fail('stale'); return;
      }
      const summary = checkDirectory(reply.glb, revision, mesh);
      if (!summary) { setNotice('未通过绑定皮肤校验，已取消下载。'); return; }
      const { glb } = reply;
      const bytes = glb.buffer instanceof ArrayBuffer && glb.byteOffset === 0 && glb.byteLength === glb.buffer.byteLength
        ? glb.buffer : new Uint8Array(glb).buffer;
      const url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `SoulForge-皮肤-${mesh}-${revision.slice(0, 8)}.glb`;
        anchor.click();
        setNotice(`已生成面集 ${summary.faceSet} 的绑定皮肤，含 ${summary.vertices} 个顶点、${summary.bones} 根骨骼。`);
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      if (here === generation.current) setNotice('无法生成皮肤副本。可重试或导出权重草稿。');
    } finally {
      if (here === generation.current) { active.current = false; setPending(false); }
    }
  }

  return <div>
    <button type="button" disabled={busy || pending} onClick={() => void save()}>导出绑定皮肤 GLB</button>
    <p className="muted">单独保存当前面集的绑定网格、骨架、权重草稿和可用 UV。预览姿势、动作及贴图不随文件导出。</p>
    {(pending || notice) && <p role="status">{pending ? '正在生成皮肤副本…' : notice}</p>}
  </div>;
}
