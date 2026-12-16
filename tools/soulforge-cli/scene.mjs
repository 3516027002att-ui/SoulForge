import process from 'node:process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const addon = fileURLToPath(new URL('../../apps/desktop/.native/scene_engine.node', import.meta.url));
const require = createRequire(import.meta.url);
const maxBytes = 4 * 1024 * 1024;

async function read(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('SCENE_ProjectTooLarge');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || value.schema !== 1) throw new Error('SCENE_ProjectSchema');
  return value;
}

export async function runSceneCommand(args) {
  if (args.length !== 2 || !['retarget', 'rehearse'].includes(args[0]) || !args[1]) {
    throw new Error('用法: sfcli scene <retarget|rehearse> <方案.json|->');
  }
  let project;
  if (args[1] === '-') project = await read(process.stdin);
  else {
    const file = await open(args[1], constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (!stats.isFile()) throw new Error('SCENE_ProjectMustBeFile');
      if (stats.size > maxBytes) throw new Error('SCENE_ProjectTooLarge');
      project = await read(file.createReadStream({ autoClose: false }));
    } finally {
      await file.close();
    }
  }
  let binding;
  try { binding = require(addon); }
  catch { throw new Error('原生场景模块未加载。请先运行 npm run scene:build'); }
  // Instances are app-owned; only the normalized input derives from disk.
  // No hooks to a game, workspace, or writers are opened.
  if (args[0] === 'rehearse') {
    if (project.source?.layer !== 'project' || !Array.isArray(project.objects) ||
        !Array.isArray(project.edits) || project.edits.length < 1 || project.edits.length > 4096) {
      throw new Error('SCENE_RehearsalSchema');
    }
    const scene = new binding.NativeScene(project.source, project.objects);
    let state = scene.state();
    for (const edit of project.edits) {
      if (!edit || typeof edit.value !== 'number' || !Number.isFinite(edit.value)) throw new Error('SCENE_RehearsalSchema');
      state = scene.set(state.stamp, edit.key, edit.field, edit.value);
    }
    return { kind: 'offline-map-rehearsal', revision: project.source.revision, ...scene.rehearseMap(state.stamp) };
  }
  if (!Array.isArray(project.samples) || !project.samples.every(time => typeof time === 'number' && Number.isFinite(time))) {
    throw new Error('SCENE_MotionSchema');
  }
  const motion = new binding.NativeMotion(project);
  return motion.sample(project.samples, project.foot);
}
