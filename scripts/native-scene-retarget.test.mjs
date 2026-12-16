import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const cli = fileURLToPath(new URL('../tools/soulforge-cli/sfcli.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../testdata/scene/motion-project-sample.json', import.meta.url));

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
