import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { createSpatialAudio } from '../src/main/spatial-audio.js';

function fixture({ failBinaural = false, failRestore = false } = {}) {
  const processes = [];
  const status = [];
  let launches = 0;
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const media = command.endsWith('tas_media_control.exe');
    const binaural = args.includes('--sofa');
    const engineNumber = media ? 0 : ++launches;
    const proc = { child, args, dir: options.cwd, media, binaural, closed: false };
    processes.push(proc);
    const close = (code) => {
      if (proc.closed) return;
      proc.closed = true;
      child.emit('close', code);
    };
    child.stdin.on('finish', () => setImmediate(() => close(0)));
    child.kill = () => close(1);
    if (!media) setImmediate(() => {
      if ((failBinaural && binaural) || (failRestore && engineNumber === 3)) {
        child.stderr.write('Error: output unavailable\n');
        close(1);
      } else child.stdout.write('Desktop PCM: ' + (binaural ? 'HRTF' : 'Windows') + '\n');
    });
    return child;
  };
  const audio = createSpatialAudio(path.resolve('engine'), path.resolve('demo'), (value) => status.push(value), {
    platform: 'win32', spawn, switchTimeout: 500,
    execute: async () => ({ stdout: '[0] Capture\n ID: source\n[1] Headphones\n ID: output\n' }),
  });
  const start = async () => {
    await audio.devices();
    await audio.start({ input: 'source', output: 'output', profile: { a: 1 }, pose: { yaw: 0 }, media: { player: 'spotify' } });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { audio, status, processes, start };
}

test('live switching keeps one session, keeps media alive and does not report stopped', async (t) => {
  const f = fixture();
  t.after(() => f.audio.stop());
  await f.start();
  const before = f.processes[0];
  assert.equal(f.processes.filter((p) => p.media).length, 1);
  f.audio.update({ profile: { a: 2 }, pose: { yaw: 33 }, media: { player: 'spotify', electricOn: false } });
  const result = await f.audio.switchRenderer('binaural');
  assert.deepEqual(result, { renderer: 'binaural', error: '' });
  const replacement = f.processes.find((p) => p.binaural);
  assert.equal(before.closed, true);
  assert.equal(replacement.dir, before.dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(replacement.dir, 'pose.json'))).yaw, 33);
  assert.equal(JSON.parse(fs.readFileSync(path.join(replacement.dir, 'preset.json'))).a, 2);
  assert.equal(f.processes.filter((p) => p.media).length, 1);
  assert.equal(f.processes.find((p) => p.media).closed, false);
  assert.equal(f.status.some((s) => s.running === false), false);
  assert.equal(f.status.at(-1).pcm, 'HRTF');
  assert.deepEqual(await f.audio.switchRenderer('windows'), { renderer: 'windows', error: '' });
  assert.equal(f.processes.filter((p) => p.media).length, 1);
  assert.equal(f.status.at(-1).pcm, 'Windows');
  await f.audio.stop();
  assert.equal(f.status.at(-1).running, false);
  assert.ok(f.processes.every((p) => p.closed));
  assert.equal(fs.existsSync(before.dir), false);
});

test('a failed switch automatically restores the previous renderer and media session', async (t) => {
  const f = fixture({ failBinaural: true });
  t.after(() => f.audio.stop());
  await f.start();
  const result = await f.audio.switchRenderer('binaural');
  assert.equal(result.renderer, 'windows');
  assert.match(result.error, /Restored the previous renderer/);
  assert.equal(f.processes.filter((p) => p.media).length, 1);
  assert.equal(f.status.some((s) => s.running === false), false);
  assert.equal(f.status.at(-1).pcm, 'Windows');
});

test('if both renderers fail the entire session closes instead of leaving an orphan process', async (t) => {
  const f = fixture({ failBinaural: true, failRestore: true });
  t.after(() => f.audio.stop());
  await f.start();
  await assert.rejects(f.audio.switchRenderer('binaural'), /Could not restore audio/);
  assert.equal(f.status.at(-1).running, false);
  assert.ok(f.processes.every((p) => p.closed));
  assert.equal(fs.existsSync(f.processes[0].dir), false);
});
