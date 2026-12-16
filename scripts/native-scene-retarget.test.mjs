import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { assembleNativeMotionTarget, decodeNativeMotionCapturedSource } from '../packages/shared/src/native-scene-protocol.ts';

const cli = fileURLToPath(new URL('../tools/soulforge-cli/sfcli.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../testdata/scene/motion-project-sample.json', import.meta.url));

test('sfcli rehearses a prepared map in a throwaway scene and restores its encoded value', () => {
  const key = { family: 'part', offset: '528' };
  const project = { schema: 1, source: { mount: 'sample', resource: 'synthetic-map', layer: 'project', revision: 'initial' },
    objects: [{ key, label: 'part', position: [0, 0, 0] }], edits: [{ key, field: 'position-x', value: 8 }] };
  const run = spawnSync(process.execPath, [cli, 'scene', 'rehearse', '-'], {
    input: JSON.stringify(project), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { kind: 'offline-map-rehearsal', revision: 'initial',
    fields: 1, appliedReadback: 1, restoredReadback: 1 });
  project.source.layer = 'base';
  const out = spawnSync(process.execPath, [cli, 'scene', 'rehearse', '-'], {
    input: JSON.stringify(project), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /SCENE_RehearsalSchema/);
});

test('sfcli evaluates the same native retarget operation without opening the game or a workspace', () => {
  const run = spawnSync(process.execPath, [cli, 'scene', 'retarget', sample], { encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.deepEqual(output.frames.map(frame => frame.time), [0, .5, 1]);
  assert.deepEqual(output.frames[1].target.find(bone => bone.slot === 11).local.translation, [5,0,0]);
  assert.deepEqual(output.frames[1].target.find(bone => bone.slot === 11).joint, [5,0,0]);
  assert.equal(output.frames[1].target.find(bone => bone.slot === 11).parent, 10);
  assert.ok(Math.abs(output.frames[1].target.find(bone => bone.slot === 11).local.rotation[2] - Math.SQRT1_2) < 1e-9);
  assert.deepEqual(output.frames[2].targetRoot, [5,0,0]);
  assert.equal(output.foot.horizontalDistance, 5);
  assert.equal(output.sourceRevision, 'synthetic-source-v1');
  assert.equal(output.targetRevision, 'synthetic-target-v1');
  assert.equal(output.kind, 'retargeted-projection');
});

test('the native plan does not alias a fractional, overflowing or repeated physical bone slot', () => {
  const invoke = project => spawnSync(process.execPath, [cli, 'scene', 'retarget', '-'], {
    input: JSON.stringify(project), encoding: 'utf8', timeout: 10000,
  });
  for (const invalid of [10.5, 2 ** 32 + 10]) {
    const project = JSON.parse(readFileSync(sample, 'utf8'));
    project.mappings[0].target = invalid;
    const run = invoke(project);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /SCENE_InvalidBoneSlot/);
  }
  const project = JSON.parse(readFileSync(sample, 'utf8'));
  project.mappings.push({ ...project.mappings[0] });
  const run = invoke(project);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /SCENE_DuplicateBone/);
});

test('sfcli reports an unavailable foot comparison when source root was not read', () => {
  const project = JSON.parse(readFileSync(sample, 'utf8'));
  project.clip.root = { kind: 'unknown' };
  const run = spawnSync(process.execPath, [cli, 'scene', 'retarget', '-'], {
    input: JSON.stringify(project), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(output.frames[1].rootStatus, 'unknown');
  assert.equal(output.frames[1].targetRoot, undefined);
  assert.equal(output.foot, undefined);
  assert.equal(output.footUnavailable, 'root-unknown');
});

test('a target-only transfer must match source and clip revisions without replacing either capture', () => {
  const project = JSON.parse(readFileSync(sample, 'utf8'));
  project.source.revision = 'hkx-rig:captured-source';
  project.clip.revision = 'hkx-clip:captured-action';
  project.clip.root = { kind: 'unknown' };
  const hash = 'a'.repeat(64);
  const read = {
    schema: 1, method: 'sampled-grid', source: project.source, clip: project.clip,
    capture: { taeOuterHash: hash, taeDocumentRevision: hash, animationOuterHash: hash,
      animationHkxHash: hash, skeletonHkxHash: hash, animationEntryIndex: 0,
      animationEntryId: 1, animationObjectOffset: 160, bindingObjectOffset: 96, skeletonObjectOffset: 320 },
  };
  const captured = decodeNativeMotionCapturedSource(read);
  assert.ok(captured);
  assert.equal(decodeNativeMotionCapturedSource({ ...read, capture: { ...read.capture, bindingObjectOffset: -1 } }), undefined);
  const input = { schema: 1, sourceRevision: project.source.revision, clipRevision: project.clip.revision,
    target: project.target, mappings: project.mappings, rootPolicy: project.rootPolicy };
  assert.equal(assembleNativeMotionTarget({ ...input, clipRevision: 'old-revision' }, captured), undefined);
  assert.equal(assembleNativeMotionTarget({ ...input, clip: { ...project.clip, duration: 5 } }, captured), undefined);
  const wire = assembleNativeMotionTarget(input, captured);
  assert.equal(wire.source, project.source);
  assert.equal(wire.clip, project.clip);
  const run = spawnSync(process.execPath, [cli, 'scene', 'retarget', '-'], {
    input: JSON.stringify({ ...wire, samples: [0, .5, 1] }), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).frames[2].rootStatus, 'unknown');
});
