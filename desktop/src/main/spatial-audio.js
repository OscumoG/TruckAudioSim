// SPDX-License-Identifier: MIT
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parsePlaybackDevices } from '../shared/spatial-profile.js';
import { writeJsonAtomic } from './store.js';
import { listLinuxDevices } from './linux-audio.js';
import { startLinuxMedia } from './linux-media.js';

const execute = promisify(execFile);

export function createSpatialAudio(engineDir, demoDir, notify, runtime = {}) {
  const linux = (runtime.platform ?? process.platform) === 'linux';
  const spawnChild = runtime.spawn ?? spawn;
  const executeChild = runtime.execute ?? execute;
  const switchTimeout = runtime.switchTimeout ?? 8000;
  const engine = path.join(engineDir, linux ? 'tas_binaural' : 'tas_spatial.exe');
  const mediaEngine = path.join(engineDir, 'tas_media_control.exe');
  const demo = path.join(demoDir, 'prueba_7_1_canales_48k.wav');
  let endpoints = [];
  let active = null;
  let queue = Promise.resolve();
  const run = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  async function devices() {
    if (linux) {
      endpoints = await listLinuxDevices();
      return endpoints;
    }
    const { stdout } = await executeChild(engine, ['--list-devices'], { windowsHide: true, timeout: 5000 });
    endpoints = parsePlaybackDevices(stdout);
    return endpoints;
  }

  function write(session, name, value) {
    const file = path.join(session.dir, name);
    const text = JSON.stringify(value);
    if (session.written.get(name) === text) return;
    const warning = writeJsonAtomic(file, value);
    if (warning) throw Error(warning);
    session.written.set(name, text);
  }

  async function stopEngine(session) {
    const instance = session.instance;
    if (!instance) return;
    if (instance.exited) return instance.closed;
    instance.stopping = true;
    instance.child.stdin?.end();
    // Diagnostic WAV playback has no control pipe. A stalled WASAPI stream has a short deadline.
    const kill = setTimeout(() => instance.child.kill(), session.demo ? 0 : 800);
    await instance.closed.finally(() => clearTimeout(kill));
  }

  function finishSession(session, error = '') {
    if (session.finishing) return session.finishing;
    session.stopping = true;
    clearTimeout(session.retry);
    session.finishing = (async () => {
      try {
        await session.stopLinuxMedia?.();
        await stopMedia(session);
      } finally {
        if (active === session) {
          active = null;
          notify({ running: false, switching: false, pcm: '', capacity: '', mediaStatus: '', error });
        }
        try { fs.rmSync(session.dir, { recursive: true, force: true }); } catch {}
      }
    })();
    return session.finishing;
  }

  async function close() {
    if (!active) return;
    const session = active;
    session.stopping = true;
    clearTimeout(session.retry);
    await stopEngine(session);
    await finishSession(session);
  }

  function startMedia(session) {
    const child = spawnChild(mediaEngine, ['--telemetry-file', 'media.json'], {
      cwd: session.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    session.mediaChild = child;
    child.stdin.on('error', () => {});
    let pending = '';
    let failure = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        if (active === session && !session.stopping && line.startsWith('Media:')) {
          notify({ mediaStatus: line.slice('Media:'.length).trim() });
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { failure = (failure + chunk).slice(-2000); });
    child.on('error', (error) => { failure = error.message; });
    session.mediaClosed = new Promise((resolve) => child.once('close', (code) => {
      session.mediaChild = null;
      if (code !== 0 && active === session && !session.stopping) {
        notify({ mediaStatus: failure.trim() || 'Windows media controller stopped.' });
      }
      resolve();
    }));
  }

  async function stopMedia(session) {
    const child = session.mediaChild;
    if (!child) return;
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 800);
    await session.mediaClosed.finally(() => clearTimeout(kill));
  }

  function announceReady(session, instance, error = '') {
    if (active !== session || session.stopping || session.instance !== instance || instance.exited) return;
    // Keep the media controller (including ownership of a paused player) alive across switches.
    if (!session.demo && !session.mediaClosed) {
      if (linux) session.stopLinuxMedia ??= startLinuxMedia(session.dir, (status) => {
        if (active === session && !session.stopping) notify({ mediaStatus: status });
      });
      else startMedia(session);
    }
    notify({ pcm: instance.pcm, capacity: instance.capacity || '', running: true, switching: false, error });
  }

  function launchEngine(session, renderer) {
    const args = [...session.args];
    if (linux && process.env.TAS_HRTF_SOFA) args.push('--sofa', process.env.TAS_HRTF_SOFA);
    if (!linux && renderer === 'binaural') args.push('--sofa', path.resolve(process.env.TAS_HRTF_SOFA || path.join(engineDir, 'default.sofa')));
    const child = spawnChild(engine, args, { cwd: session.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const instance = { child, renderer, pcm: '', capacity: '', exited: false, stopping: false };
    session.instance = instance;
    child.stdin.on('error', () => {});
    let failure = '';
    let pending = '';
    let resolveReady;
    instance.ready = new Promise((resolve) => { resolveReady = resolve; });
    const current = () => active === session && session.instance === instance && !session.stopping && !instance.stopping;
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        if (!current()) continue;
        if (line.startsWith('Desktop PCM:') || (session.diagnostic && line.startsWith('Activated discrete objects:'))) {
          instance.pcm = line.startsWith('Desktop PCM:') ? line.slice('Desktop PCM:'.length).trim() : line;
          resolveReady({ ok: true });
          if (!session.switching) announceReady(session, instance);
        }
        if (line.startsWith('Desktop capacity:')) {
          instance.capacity = line.slice('Desktop capacity:'.length).trim();
          if (!session.switching) notify({ capacity: instance.capacity });
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { failure = (failure + chunk).slice(-4000); });
    child.on('error', (error) => { failure = error.message; });
    instance.closed = new Promise((resolve) => child.once('close', async (code) => {
      instance.exited = true;
      const firstError = failure.split(/\r?\n/).find((line) => line.startsWith('Error:')) ?? failure.trim();
      const error = session.stopping || instance.stopping || code === 0 ? '' : firstError || `Audio engine stopped (code ${code}).`;
      resolveReady({ ok: false, error: error || 'Audio engine closed before it was ready.' });
      try {
        // A switch replaces only the native renderer, not the session directory or media helper.
        if (active === session && session.instance === instance && !session.switching)
          await finishSession(session, error);
      } finally { resolve(); }
    }));
    return instance;
  }

  async function waitUntilReady(instance) {
    let timeout;
    try {
      const result = await Promise.race([instance.ready, new Promise((resolve) => {
        timeout = setTimeout(() => resolve({ ok: false, error: 'Audio renderer did not become ready.' }), switchTimeout);
      })]);
      if (!result.ok || instance.exited) throw Error(result.error || 'Audio renderer disconnected.');
    } finally { clearTimeout(timeout); }
  }

  function switchRenderer(renderer) {
    return run(async () => {
      if (linux || !['windows', 'binaural'].includes(renderer)) throw Error('Invalid Windows spatial renderer.');
      const session = active;
      if (!session || session.demo || session.stopping) throw Error('Start live audio before switching the renderer.');
      const previous = session.instance.renderer;
      if (previous === renderer) return { renderer, error: '' };
      session.switching = true;
      notify({ switching: true, pcm: '', capacity: '', error: '' });
      try {
        await stopEngine(session);
        const instance = launchEngine(session, renderer);
        await waitUntilReady(instance);
        session.switching = false;
        announceReady(session, instance);
        return { renderer, error: '' };
      } catch (error) {
        await stopEngine(session);
        // If an endpoint has no spatial objects or a SOFA file is missing, recover the previous mode.
        try {
          const restored = launchEngine(session, previous);
          await waitUntilReady(restored);
          session.switching = false;
          const warning = `Could not switch renderer: ${error.message} Restored the previous renderer.`;
          announceReady(session, restored, warning);
          return { renderer: previous, error: warning };
        } catch (restoreError) {
          await stopEngine(session);
          session.switching = false;
          const warning = `Could not switch renderer: ${error.message} Could not restore audio: ${restoreError.message}`;
          await finishSession(session, warning);
          throw Error(warning);
        }
      }
    });
  }

  function start({ input, output, profile, pose, media, spatialRenderer = 'windows', diagnostic = false, speakerPreview = false }) {
    const preview = diagnostic || speakerPreview;
    return run(async () => {
      const present = (id) => endpoints.some((entry) => entry.deviceId === id);
      const binaural = linux || spatialRenderer === 'binaural';
      if (!present(output)) throw Error(binaural ? 'Choose your headphones for binaural audio.' : 'Choose a Windows output and enable Spatial Sound on it.');
      if (!preview && (!present(input) || input === output)) throw Error('Choose a capture device different from the output.');
      await close();
      const capture = endpoints.find((entry) => entry.deviceId === input);
      if (linux && !preview && !capture?.monitor) throw Error('Choose a playback device with a monitor source.');
      const session = { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'TruckAudioSim-')), written: new Map(), demo: preview, diagnostic };
      try {
        const args = [linux ? '--output' : '--output-id', output];
        if (diagnostic) args.push('--channel-test', '--wav', demo);
        else {
          write(session, 'preset.json', profile);
          write(session, 'pose.json', pose);
          write(session, 'media.json', media ?? { player: 'off', vehicle: '', electricOn: null });
          args.push('--preset', 'preset.json', '--pose-file', 'pose.json');
          if (speakerPreview) {
            const wav = Buffer.alloc(44 + 48000 * 4);
            wav.write('RIFF', 0);
            wav.writeUInt32LE(wav.length - 8, 4);
            wav.write('WAVEfmt ', 8);
            wav.writeUInt32LE(16, 16);
            wav.writeUInt16LE(1, 20);
            wav.writeUInt16LE(2, 22);
            wav.writeUInt32LE(48000, 24);
            wav.writeUInt32LE(192000, 28);
            wav.writeUInt16LE(4, 32);
            wav.writeUInt16LE(16, 34);
            wav.write('data', 36);
            wav.writeUInt32LE(wav.length - 44, 40);
            fs.writeFileSync(path.join(session.dir, 'preview.wav'), wav);
            args.push('--wav', 'preview.wav');
          } else if (linux) args.push('--input', capture.monitor, '--mask', String(capture.mask));
          else args.push('--input-id', input, '--edit-live');
        }
        session.args = args;
        active = session;
        launchEngine(session, binaural ? 'binaural' : 'windows');
      } catch (error) {
        if (active === session) active = null;
        fs.rmSync(session.dir, { recursive: true, force: true });
        throw error;
      }
    });
  }

  function flush(session) {
    session.retry = null;
    if (session !== active || session.stopping) return;
    const { profile, pose, media } = session.update;
    try {
      write(session, 'pose.json', pose);
      if (media) write(session, 'media.json', media);
      if (profile) {
        write(session, 'preset.json', profile);
        delete session.update.profile;
      }
      if (session.updateWarning) {
        session.updateWarning = false;
        notify({ poseWarning: '' });
      }
    } catch (error) {
      // On Windows a native reader can briefly hold the old file open during rename.
      // Retry the newest complete update even if the camera stays still afterwards.
      if (!session.updateWarning && Date.now() - session.pendingSince >= 1000) {
        session.updateWarning = true;
        notify({ poseWarning: `Could not update the spatial engine: ${error.message}` });
      }
      session.retry = setTimeout(() => flush(session), 23);
    }
  }

  function update(values) {
    if (!active || active.stopping || active.demo) return;
    // Keep a pending preset if a pose-only update arrives during a retry.
    active.update = { profile: active.update?.profile, ...values };
    if (active.retry) return;
    active.pendingSince = Date.now();
    flush(active);
  }

  return { devices, start, switchRenderer, update, stop: () => run(close), close };
}
