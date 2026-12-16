import { useEffect, useRef, useState, type ReactElement } from 'react';
import { NATIVE_MOTION_PROJECT_MAX_BYTES, type NativeSceneRequest, type NativeSceneState,
  type NativeSceneStamp, type NativeSceneVector } from '@soulforge/shared';

interface Props {
  lease: string;
  state: NativeSceneState;
  busy: boolean;
  playing: boolean;
  setPlaying(value: boolean): void;
  presented: NativeSceneStamp | undefined;
  mutate(request: NativeSceneRequest): Promise<boolean>;
}

interface Seek { time: number; placeRoot: boolean }
const point = (p: NativeSceneVector) => p.map(n => n.toFixed(3)).join(', ');

export function NativeSkinMotion({ lease, state, busy, playing, setPlaying, presented, mutate }: Props): ReactElement {
  const { stamp, skinMotion: motion } = state;
  const [notice, setNotice] = useState('');
  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState<Seek>();
  const generation = useRef(0);
  const origin = useRef(0);
  const ready = presented?.scene === stamp.scene && presented.serial === stamp.serial;
  const disabled = busy || reading;
  useEffect(() => () => { generation.current++; }, []);

  // Acknowledgement of the exact painted version is the playback clock's
  // backpressure signal. Keep one requested time, never a queue of poses.
  useEffect(() => {
    if (!motion || !ready || disabled || (!pending && !playing)) return;
    const id = requestAnimationFrame(now => {
      const time = pending?.time ?? Math.min(motion.duration, Math.max(motion.time, (now - origin.current) / 1000));
      if (time >= motion.duration) setPlaying(false);
      const here = generation.current;
      void mutate({ kind: 'skin-motion-seek', lease, stamp, time, placeRoot: pending?.placeRoot ?? motion.placeRoot })
        .then(ok => {
          if (generation.current !== here) return;
          if (!ok) setPlaying(false);
          if (pending) setPending(latest => latest === pending ? undefined : latest);
        });
    });
    return () => cancelAnimationFrame(id);
  }, [motion, ready, disabled, pending, playing, setPlaying, lease, stamp, mutate]);

  async function load(file: File): Promise<void> {
    const here = ++generation.current;
    setPlaying(false);
    setPending(undefined);
    setNotice('');
    if (!file.size || file.size > NATIVE_MOTION_PROJECT_MAX_BYTES) {
      setNotice('请选择 4 MiB 以内的完整动作方案。');
      return;
    }
    setReading(true);
    try {
      const project = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (here !== generation.current) return;
      await mutate({ kind: 'skin-motion-open', lease, stamp, project });
    } catch {
      if (here === generation.current) setNotice('无法读取动作方案，请检查文件和字符编码。');
    } finally {
      if (here === generation.current) setReading(false);
    }
  }

  function queue(time: number, placeRoot: boolean): void {
    if (!motion || !Number.isFinite(time) || time < 0 || time > motion.duration) return;
    setPlaying(false);
    setPending({ time, placeRoot });
  }

  function toggle(): void {
    if (!motion || motion.duration <= 0) return;
    if (playing) { setPlaying(false); return; }
    const from = motion.time >= motion.duration ? 0 : motion.time;
    origin.current = performance.now() - from * 1000;
    if (from !== motion.time) setPending({ time: from, placeRoot: motion.placeRoot });
    setPlaying(true);
  }

  return <section className="native-skin-motion" aria-label="网格动作预览">
    <div className="native-map-toolbar">
      <label>动作方案 <input aria-label="载入网格动作方案" type="file" accept="application/json,.json"
        disabled={disabled || playing} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) return load(file);
        }} /></label>
      {motion && <>
        <button type="button" className="button" disabled={!motion.duration || (!playing && (disabled || !!pending))}
          onClick={toggle}>{playing ? '暂停动作' : '播放动作'}</button>
        <button type="button" className="button" disabled={disabled}
          onClick={() => {
            setPlaying(false);
            setPending(undefined);
            return mutate({ kind: 'skin-motion-close', lease, stamp });
          }}>卸下动作</button>
      </>}
    </div>
    {notice && <p role="alert">{notice}</p>}
    {motion ? <>
      <div className="native-map-toolbar">
        <input type="range" aria-label="网格动作时间" min={0} max={motion.duration} step="any"
          disabled={!motion.duration || reading} value={pending?.time ?? motion.time}
          onChange={event => queue(Number(event.currentTarget.value), pending?.placeRoot ?? motion.placeRoot)} />
        <output title={motion.clipRevision}>{motion.time.toFixed(3)} / {motion.duration.toFixed(3)} 秒</output>
        <label><input type="checkbox" aria-label="应用目标根位移" checked={pending?.placeRoot ?? motion.placeRoot}
          disabled={motion.rootStatus !== 'known' || reading}
          onChange={event => queue(pending?.time ?? motion.time, event.currentTarget.checked)} />应用目标根位移</label>
      </div>
      <p className="muted">{motion.sourceRoot && motion.targetRoot
        ? `源根位移 (${point(motion.sourceRoot)}) · 目标 (${point(motion.targetRoot)})`
        : '根轨道未知，仅预览骨骼姿势。'}
        {motion.sourceScaleChanged && ' 当前源缩放变化未移植。'}</p>
    </> : <p className="muted">载入使用本模型目标骨架的完整动作方案，预览当前权重下的网格变形。</p>}
  </section>;
}
