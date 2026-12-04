import { createPanel } from './panel.js';
import { acousticsFor } from '../shared/acoustics.js';
import { normalizeEqualizer } from '../shared/equalizer.js';
import { createViews } from './views.js';
import { mediaTelemetry, spatialPose, spatialProfile } from '../shared/spatial-profile.js';
import {
  LABEL_COLORS, LABEL_MAX, MAX_SPEAKERS, addPair, addSpeaker, copySpeakers, linkPair, moveSpeakers, pasteSpeakers, patchSpeakers,
  removeSpeakers, setCoordinate, setBoundsEdge, shiftGains, unlinkPair,
} from '../shared/layout.js';
import { nudge } from '../shared/view.js';
import {
  EMPTY, boxSelect, clickSelect, pruneSelection, selectAll,
} from '../shared/selection.js';
import {
  addVariant, adoptPicked, adoptVehicle, allPresetKey, copyVariant, deleteVariant, moveVariant, alternatesOf, applyScope, chooseVariant, createPreset, currentScope, cycleVariant, deletePreset, dropAlternate, editLayout, exportFiles,
  importClashes, importPresets, isVariantOf, levelOf, pausePreset, resetDefault, resetPlan,
  keyPath, newAlternate, parseSelection, pickAlternate, planAssign, planScope, presetOptions, presetTree, rememberVehicle, resolvePlaying, scopeLabel, scopeLadder,
  scopesOf, selectionValue, truckStatus, variantChoice, variantKey, holdManualSelection, restoreManualSelection,
} from '../shared/presets.js';
import { isCollectionKey } from '../shared/collection.js';
import { ask } from './dialog.js';
import { createKeyTree } from './key-tree.js';
import { branchIds, chooseExport, exportItems } from './export-dialog.js';
import { isCable } from '../shared/devices.js';
import { normalizeSettings, stepVolume } from '../shared/settings.js';
import { isSilenced } from '../shared/dsp.js';
import {
  cameraPoint, cameraView, coachExteriorDistance, createCameraWatch, createFallbackWatch, exteriorGain, outsideCab, withCameraView,
} from '../shared/camera.js';
import {
  angleText, createFrameWatch, createPauseHold, createRamp, headRestX, lockAxes, musicSilenced, pluginWarning, turnLook, turnsToDeg,
  withTurnLook,
} from '../shared/pose.js';

const SAVE_DELAY_MS = 500;
const STATUS_PERIOD_MS = 100;

const loaded = await window.aux.load();
const linux = loaded.platform === 'linux';
const initialStore = { ...loaded.store, collection: loaded.collection.collection };
const state = {
  // The shared presets ride along in store.collection (presets.js); they are never saved.
  store: initialStore,
  collectionWarnings: loaded.collection.warnings, // files in presets/ that are not presets
  settings: loaded.settings,

  selection: loaded.settings.profileSelectionMode === 'automatic'
    ? { mode: 'auto' } : restoreManualSelection(initialStore, loaded.settings.manualPresetKey),
  truck: null,
  pose: null,
  silenced: false, // music muted: the vehicle is parked or the game paused (settings.muteWhen, pauseBehavior), or by hand
  mutedByHand: false, // Mute (its binding, the button beside Volume): until pressed again or the volume changes; not kept
  editorOpen: readEditorOpen(), // the Editor View shown (kept per viewer, as the panels' folds)

  inWorld: false,  // game frames are coming (not the main menu or loading)
  turn: 0,          // the game's look into turns and toward the blinker, added to the head, in turns
  view: { source: null }, // the game camera's view (shared/camera.js), when trucker_aux_camera.dll runs
  cameraFallback: false, // seen in the game without the camera: the Game camera settings are shown
  heard: null,      // the pose the engine and the views were given last
  roll: 0,          // the head's roll against the cab, in turns: shown, heard unless locked (lockAxes)
  picked: EMPTY,   // selected speakers { ids, primary } (state.selection is the preset choice)

  clipboard: [],   // copied speakers, kept across presets for this session
  presetClip: null, // the preset copied in the tree (Ctrl+C there, or its menu's Copy), for Paste
  // Session-only, by speaker id. Ids repeat across presets, so these are cleared when
  // the truck or the chosen preset changes.
  solo: null,
  muted: new Set(),
  devices: [],
  inputId: null,
  outputId: null,
  storeWarnings: loaded.warnings,
  audioWarnings: [],
  audioStatus: {},
  audioMode: null,
  pendingStart: false,
  pluginWarning: null, // an scs-telemetry revision the offsets were not made for (pose.js)
  controlWarning: null, // global keyboard and controller bindings
  capturing: null,      // the action whose binding is being pressed (Controls)
  controlNames: {},     // the controllers' names: { "vid:pid": name }
};
let pauseSwitch = null;
const playing = () => resolvePlaying(state.store, state.selection, state.truck);
const autoFollow = () => state.settings.profileSelectionMode === 'automatic';
const fallbackSelection = () => autoFollow() ? { mode: 'auto' } : restoreManualSelection(state.store, null);
const order = () => playing().layout.speakers.map((s) => s.id);

function syncEngine() {
  const { layout } = playing();
  const ids = new Set(layout.speakers.map((s) => s.id));
  state.picked = pruneSelection(state.picked, order());
  if (state.solo && !ids.has(state.solo)) {
    state.solo = null;
  }
  for (const id of state.muted) if (!ids.has(id)) state.muted.delete(id);
  updateSpatial();
}

// The Editor View (the projections, the 3D view, Bounds): closed, the panel takes its place;
// View › Editor View and Open Editor View (Layout, Speakers) bring it back. Kept per viewer.
const EDITOR_KEY = 'truckerAux.editorView';
// Called for state's first value, before EDITOR_KEY is set: the name is written out.
function readEditorOpen() {
  try {
    return localStorage.getItem('truckerAux.editorView') !== 'closed';
  } catch {
    return true;
  }
}
// Closed, the window narrows to the tree and the panel (main.js, which widens it back when it
// opens), and follows the tree's width while it is closed.
const sideWidth = () => Math.ceil(['tree', 'panel'].reduce((sum, id) => sum + document.getElementById(id).getBoundingClientRect().width, 0));
function showEditor() {
  document.body.classList.toggle('no-editor', !state.editorOpen);
  window.aux.menuEditor(state.editorOpen);
  window.aux.editorWindow(state.editorOpen, sideWidth());
}
new ResizeObserver(() => {
  if (!state.editorOpen) window.aux.fitWindow(sideWidth());
}).observe(document.getElementById('tree'));

let spatialTimer;
let lastSpatial = '';
let lastSpatialProfile;
function updateSpatial() {
  if (state.audioMode !== 'live' || spatialTimer) return;
  spatialTimer = setTimeout(() => {
    spatialTimer = null;
    if (state.audioMode !== 'live') return;
    const { profile, ...live } = currentAudioState();
    const key = JSON.stringify(live);
    const profileChanged = profile !== lastSpatialProfile;
    if (!profileChanged && key === lastSpatial) return;
    lastSpatial = key;
    lastSpatialProfile = profile;
    window.aux.updateSpatial(profileChanged ? { ...live, profile } : live);
  }, 30);
}

let testSequence = 0;
let speakerTest = null;
let testTimer;
let profileCache;
function currentProfile() {
  const { layout } = playing();
  const muted = [...state.muted];
  if (profileCache && profileCache.layout === layout && profileCache.solo === state.solo
      && profileCache.preview === speakerTest && profileCache.muted.length === muted.length
      && muted.every((id, i) => id === profileCache.muted[i])) return profileCache.profile;

  const profile = speakerTest
    ? spatialProfile({ ...layout, speakers: [{ ...speakerTest.speaker, volumePercent: 100, gainDb: 0 }] })
    : spatialProfile(layout, state.solo, muted);
  profileCache = { layout, solo: state.solo, muted, preview: speakerTest, profile };
  return profile;
}

function stopSpeakerTest() {
  clearTimeout(testTimer);
  speakerTest = null;
}
function exteriorDistance() {
  if (state.selection.pause) return null;
  const { bounds, vehicleSpace } = playing().layout;
  const headX = headRestX(state.truck);
  if (vehicleSpace === 'coach') return coachExteriorDistance(state.view, headX, bounds);
  return outsideCab(state.view, headX, bounds) ? state.view.distance : null;
}
const currentAudioState = () => ({
  profile: currentProfile(),
  pose: {
    ...spatialPose(state.selection.pause ? null : state.heard, headRestX(state.truck),
      state.silenced || Boolean(pauseSwitch), state.settings.volume, exteriorDistance()),
    ...(speakerTest ? { testSequence: speakerTest.sequence, testSpeaker: speakerTest.speaker.id } : {}),
  },
  media: mediaTelemetry(state.pose, state.inWorld, state.settings.electricPlayer),
});

// Another truck or another chosen preset is another set of speakers: drop solo, mute and
// the selection. Not called when the first edit in a truck creates its preset.
function resetSession() {
  if (state.audioMode !== 'speaker-preview') stopSpeakerTest();
  state.solo = null;
  state.muted = new Set();
  state.picked = EMPTY;
}

// The engine is told only when the state flips; each call starts a new fade.
function applySilence() {
  const { muteWhen, pauseBehavior } = state.settings;
  const on = state.mutedByHand || musicSilenced(state.pose, muteWhen, state.inWorld, pauseBehavior);
  if (on === state.silenced) return;
  state.silenced = on;
  updateSpatial();
}

let saveTimer = null;
let savePending = false;
let volumeSaveTimer = null;
const VOLUME_SAVE_MS = 600;
let frozen = false;     // File › Import under way: nothing is saved over what it brings (the window reloads)
let saveWarning = null; // a save that failed: the next one that works takes only it away
// Saves the presets now, if a save is waiting.
async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!savePending || frozen) return;
  savePending = false;
  const { collection, ...own } = state.store;
  const warning = await window.aux.saveLayouts(own);
  if (warning === saveWarning) return;
  state.storeWarnings = [...state.storeWarnings.filter((w) => w !== saveWarning), ...(warning ? [warning] : [])];
  saveWarning = warning;
  render();
}
function scheduleSave() {
  savePending = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
}

async function saveSettings() {
  if (frozen) return;
  const warning = await window.aux.saveSettings(state.settings);
  if (warning) {
    state.storeWarnings = [warning];
    render();
  }
}

// Undo / redo: snapshots of your presets and keys (the shared files are not yours to undo),
// taken before each change. Changes of one kind in quick succession (a drag sends many edits)
// make one step.
const HISTORY_LIMIT = 100;
const COALESCE_MS = 800;
const history = { undo: [], redo: [], tag: null, at: 0 };
const ownStore = () => {
  const { collection, ...own } = state.store;
  return structuredClone(own);
};
function remember(tag = null) {
  // An edit puts away what was said (an import's summary and so on), not a failed save.
  state.storeWarnings = state.storeWarnings.filter((w) => w === saveWarning);
  const now = performance.now();
  if (tag && tag === history.tag && now - history.at < COALESCE_MS) {
    history.at = now;
    return;
  }
  history.undo.push(ownStore());
  if (history.undo.length > HISTORY_LIMIT) history.undo.shift();
  history.redo = [];
  history.tag = tag;
  history.at = now;
}
function stepHistory(from, to) {
  if (!from.length) return;
  to.push(ownStore());
  const before = playing().key;
  state.store = { ...from.pop(), collection: state.store.collection };
  history.tag = null;
  if (state.selection.mode === 'truck' && !isCollectionKey(state.selection.key) && !state.store.presets[state.selection.key]) {
    state.selection = fallbackSelection();
  }
  if (playing().key !== before) resetSession();
  else {
    state.picked = pruneSelection(state.picked, order());
  }
  syncEngine();
  scheduleSave();
  render();
}

// The name, label and colour of what plays change on that very preset: unlike the speakers,
// they never make a copy for this chassis or key first (a key picked in the map that only
// inherits has no preset of its own to name, so it goes the usual way).
function editPlayingMeta(change) {
  const { key, kind } = playing();
  const own = state.selection.mode !== 'scope' || state.store.assignments[state.selection.scope] === key;
  if (kind !== 'preset' || !own) return edit(change);
  remember();
  state.store = { ...state.store, presets: { ...state.store.presets, [key]: change(state.store.presets[key]) } };
  scheduleSave();
  render();
}

// Every change to a layout goes through here: routing (with auto-created truck
// presets), the engine and saving.
function edit(change) {
  remember('edit');
  // A shared file picked in the list is never changed: it becomes your own copy first.
  ({ store: state.store, selection: state.selection } = adoptPicked(state.store, state.selection));
  state.store = editLayout(state.store, state.selection, state.truck, change);
  syncEngine();
  scheduleSave();
  render();
}

function chooseEndpoint(saved, eligible) {
  if (saved) return state.devices.find((device) => device.deviceId === saved.id)
    ?? state.devices.find((device) => device.label === saved.label) ?? null;
  return state.devices.find(eligible) ?? null;
}

async function refreshAudioDevices() {
  try {
    state.devices = await window.aux.spatialDevices();
    const virtual = (device) => linux ? device.virtual : isCable(device.label) || /Steam Streaming Speakers|TruckAudioSim Virtual Audio|VoiceMeeter/i.test(device.label);
    state.inputId = chooseEndpoint(state.settings.input, virtual)?.deviceId ?? null;
    state.outputId = chooseEndpoint(state.settings.output, (device) => !virtual(device) && (!linux || device.defaultOutput))?.deviceId
      ?? (linux && !state.settings.output ? state.devices.find((device) => !virtual(device))?.deviceId : null) ?? null;
    state.audioWarnings = [];
    if (!state.inputId) state.audioWarnings.push(linux ? 'Choose TruckAudioSim_Input or another playback device with a monitor.'
      : 'Choose a Windows playback device to capture (for example Steam Streaming Speakers).');
    if (!state.outputId) state.audioWarnings.push(linux ? 'Choose your headphones or stereo output.' : 'Choose your physical headphones or audio output.');
  } catch (error) {
    state.audioWarnings = [`Cannot list playback devices: ${error.message}`];
  }
  render();
}

async function startAudio(diagnostic = false, speakerPreview = false) {
  if (state.pendingStart || state.audioMode) return;
  state.pendingStart = true;
  state.audioMode = speakerPreview ? 'speaker-preview' : diagnostic ? 'diagnostic' : 'live';
  state.audioStatus = {};
  lastSpatial = '';
  render();
  try {
    await window.aux.startSpatial({
      input: state.inputId, output: state.outputId, diagnostic, speakerPreview,
      spatialRenderer: state.settings.spatialRenderer,
      ...currentAudioState(),
    });
    lastSpatial = '';
    updateSpatial();
  } catch (error) {
    state.audioMode = null;
    stopSpeakerTest();
    state.audioStatus = { error: error.message };
  } finally {
    state.pendingStart = false;
    render();
  }
}

window.aux.onSpatialStatus((status) => {
  state.audioStatus = { ...state.audioStatus, ...status };
  if (status.running === false) {
    state.audioMode = null;
    stopSpeakerTest();
  }
  render();
});

// The cab's buttons (shared/controls.js): Next and Previous try the model's variants as a
// pick in the list does; Auto goes back to what fitted the cab when you got in (nothing is
// remembered while trying). Getting out keeps the one tried for the cab (see onPose).
function controlAction(action) {
  if (action === 'volumeUp' || action === 'volumeDown' || action === 'mute') {
    if (action === 'mute') actions.toggleMusicMute();
    else actions.nudgeVolume(action === 'volumeUp' ? 1 : -1);
    window.aux.volumeFeedback(Math.round(state.settings.volume * 100), state.mutedByHand);
    return;
  }
  if (action === 'auto') {
    actions.setAutoFollow(true);
    return;
  }
  if (!state.truck) return;
  const from = playing().key;
  const next = cycleVariant(state.store, state.truck, from, action === 'next' ? 1 : -1);
  if (!next || next.key === from) return;
  state.selection = { mode: 'truck', key: next.key, cycled: true };
  resetSession();
  syncEngine();
  render();
}

// A preset of yours or a file, there still.
const presetExists = (key) => Boolean(key && (state.store.presets[key] ?? state.store.collection?.[key]));

// The key picked in the tree (a key's row, or a variant's row: its key) for Paste and Duplicate;
// null in Auto or for a preset picked elsewhere.
function pickedScope() {
  const { selection } = state;
  if (selection.mode === 'scope') return selection.scope;
  return selection.mode === 'truck' ? selection.variantOf ?? null : null;
}

function applyControls() {
  window.aux.setControls(state.settings.controls);
  window.aux.controlNames().then((names) => {
    state.controlNames = names;
    render();
  });
}

const deviceRef = (id) => {
  const device = state.devices.find((d) => d.deviceId === id);
  return device ? { id, label: device.label } : null;
};

// Asks what the card's scope choice needs (see moveToScope) and carries it out. True when
// something changed.
// The pause menu's preset (Audio › Pause behavior: Pause menu preset): Auto plays it while the
// game is paused or in its menu (the main menu, loading), the head at rest; a fade out, the
// change, and a fade in. A preset picked by hand plays on through it.
const PAUSE_SWITCH_MS = 350;
function syncPauseMenu(pose) {
  const menu = Boolean(pose?.sdkActive) && (!state.inWorld || Boolean(pose.paused));
  const want = menu && state.settings.pauseBehavior === 'preset' && Boolean(pausePreset(state.store));
  if (!autoFollow() || state.selection.mode !== 'auto' || Boolean(state.selection.pause) === want || pauseSwitch) return;
  pauseSwitch = setTimeout(() => {
    pauseSwitch = null;
    if (autoFollow() && state.selection.mode === 'auto') {
      const before = playing().key;
      state.selection = want ? { mode: 'auto', pause: true } : { mode: 'auto' };
      if (playing().key !== before) resetSession();
      syncEngine();
      render();
    }
    updateSpatial();
  }, PAUSE_SWITCH_MS);
  updateSpatial();
}

// A binding set or cleared: a main action's (settings.controls) or an extra layer's.
function setControl(action, ids) {
  state.settings = normalizeSettings({ ...state.settings, controls: { ...state.settings.controls, [action]: ids } });
  saveSettings();
  applyControls();
}

// After a preset is set for the vehicle in the game by hand (the card's Use it in and Variant,
// the tree's Play in this vehicle, Set the current preset here on one of its keys): back to Auto
// when Auto now plays what the pick plays, so nothing changes to the ear. A pick of another
// preset stays (it is being edited); one tried with the cab's buttons gives way.
function autoAfterSet() {
  if (!autoFollow() || state.selection.mode === 'auto' || !state.truck) return;
  const auto = resolvePlaying(state.store, { mode: 'auto' }, state.truck);
  if (state.selection.cycled || auto.key === playing().key) state.selection = { mode: 'auto' };
}

async function putAtScope(to) {
  const truck = state.truck;
  const plan = truck && planScope(state.store, state.selection, truck, to);
  if (!plan) {
    render(); // puts the dropdown back
    return false;
  }
  const ladder = scopeLadder(state.store, truck);
  const labelOf = (scope) => ladder.find((r) => r.scope === scope)?.label ?? scope;
  return carryOut(plan, labelOf, resolvePlaying(state.store, state.selection, truck).layout.name, true);
}

// Asks what a plan (planScope, planAssign) needs and carries it out. True when something
// changed. inVehicle: the plan is about the vehicle in the game (the card), not the map.
async function carryOut(plan, labelOf, name, inVehicle) {
  const { to } = plan;
  const truck = state.truck;
  const lines = [];
  // A preset of yours there can stay on the key as a variant (a brand's, a game's; a model takes variants anyway).
  const asVariant = Boolean(plan.taken && !plan.taken.keeps && !plan.taken.key.startsWith('file:'));
  if (plan.taken) {
    lines.push(`"${plan.taken.name}" will no longer apply to ${labelOf(to)}.${plan.taken.keeps ? '' : ' It stays in the list, unassigned.'}`);
    if (asVariant) lines.push(`Add as a variant: both stay on ${labelOf(to)}, this one plays and "${plan.taken.name}" waits; the card picks between them.`);
  }
  if (plan.outplayed) {
    const what = plan.outplayed.file ? `The collection's "${plan.outplayed.name}"` : `"${plan.outplayed.name}"`;
    lines.push(`${what} is narrower and will keep playing in this vehicle.`);
  }
  if (!inVehicle && plan.shadow.length) {
    lines.push('Narrower presets on the way keep playing for their vehicles unless unassigned:');
  }
  const checks = plan.shadow.map((s) => ({
    value: s.scope,
    label: `Also unassign "${s.name}" from ${s.label}${inVehicle ? ' (otherwise it keeps playing in this vehicle)' : ''}`,
  }));
  const copies = plan.mode === 'copy' || plan.mustCopy;
  let answer = { button: copies ? 'copy' : 'move', checked: checks.map((c) => c.value) };
  if ((plan.direction === 'down' || plan.direction === 'across') && !plan.mustCopy) {
    const after = plan.fallback ? `"${plan.fallback.name}" (${plan.fallback.label})` : 'a wider preset';
    answer = await ask({
      title: `"${name}" to ${labelOf(to)}`,
      lines: [
        `Move: it no longer applies to ${labelOf(plan.from)}; other vehicles there will play ${after}.`,
        `Copy for here: ${labelOf(plan.from)} keeps it, and a copy applies to ${labelOf(to)}.`,
        ...lines,
      ],
      checks,
      buttons: [{ value: 'move', label: 'Move' }, { value: 'copy', label: 'Copy for here', primary: true }, { value: null, label: 'Cancel' }],
    });
  } else if (lines.length || checks.length || plan.mustCopy) {
    let title = `"${name}" to ${labelOf(to)}`;
    if (plan.mustCopy) {
      title = `A copy of "${name}" to ${labelOf(to)}`;
      lines.unshift('All vehicles keep this preset: something must play when nothing else does.');
    }
    answer = await ask({
      title,
      lines,
      checks,
      buttons: [
        { value: answer.button, label: copies ? 'Copy' : 'Move', primary: true },
        ...(asVariant ? [{ value: 'variant', label: 'Add as a variant' }] : []),
        { value: null, label: 'Cancel' },
      ],
    });
  }
  if (!answer) {
    render();
    return false;
  }
  const before = speakerIds();
  remember();
  const variant = answer.button === 'variant';
  state.store = applyScope(state.store, plan, truck, { copy: variant ? copies : answer.button === 'copy', clear: answer.checked, variant });
  afterScopeChange(before);
  return true;
}

// What plays may have changed with the scopes: solo and mute stay only on the same layout
// (a copy of what plays keeps them).
const speakerIds = () => JSON.stringify(playing().layout.speakers);
function afterScopeChange(before) {
  if (speakerIds() !== before) resetSession();
  syncEngine();
  scheduleSave();
  render();
}

const actions = {
  selectInput(id) {
    state.inputId = id || null;
    state.settings = { ...state.settings, input: deviceRef(id) };
    saveSettings();
    render();
  },
  selectOutput(id) {
    state.outputId = id || null;
    state.settings = { ...state.settings, output: deviceRef(id) };
    saveSettings();
    render();
  },
  async setSpatialRenderer(value) {
    if (linux || state.pendingStart || speakerTest || (state.audioMode && state.audioMode !== 'live')) return;
    const previous = state.settings.spatialRenderer;
    const next = normalizeSettings({ spatialRenderer: value }).spatialRenderer;
    if (next === previous) return;
    state.settings = { ...state.settings, spatialRenderer: next };
    if (!state.audioMode) {
      saveSettings();
      render();
      return;
    }
    state.pendingStart = true;
    state.audioStatus = { ...state.audioStatus, switching: true, pcm: '', capacity: '', error: '' };
    render();
    try {
      const result = await window.aux.switchSpatialRenderer(next);
      state.settings = { ...state.settings, spatialRenderer: result.renderer };
      if (result.error) state.audioStatus = { ...state.audioStatus, error: result.error };
    } catch (error) {
      state.settings = { ...state.settings, spatialRenderer: previous };
      state.audioStatus = { ...state.audioStatus, error: error.message };
    } finally {
      state.pendingStart = false;
      state.audioStatus = { ...state.audioStatus, switching: false };
      lastSpatial = '';
      updateSpatial();
      saveSettings();
      render();
    }
  },
  refreshAudioDevices,
  startAudio: () => startAudio(),
  testAudio: () => startAudio(true),
  stopAudio: () => window.aux.stopSpatial(),
  openVolumeMixer: () => window.aux.openVolumeMixer(),
  installGamePlugins: () => window.aux.installGamePlugins(),
  setElectricPlayer(player) {
    state.settings = normalizeSettings({ ...state.settings, electricPlayer: player });
    saveSettings();
    updateSpatial();
    render();
  },
  // Camera › Mode: 'game', 'vr' or 'telemetry' (settings.js HEAD_SOURCES); the next pose takes it.
  setHeadFrom(value) {
    state.settings = normalizeSettings({ ...state.settings, headFrom: value });
    saveSettings();
    render();
  },
  // Camera › Lock: an axis of the head locked, or not, for the mode chosen.
  setAxisLock(axis, on) {
    const way = state.settings.headFrom;
    const locks = { ...state.settings.axisLocks, [way]: { ...state.settings.axisLocks[way], [axis]: on } };
    state.settings = normalizeSettings({ ...state.settings, axisLocks: locks });
    saveSettings();
    render();
  },
  // { on, percent, reverse, blinkers }: any of them; the next pose applies it.
  setTurnLook(patch) {
    state.settings = normalizeSettings({ ...state.settings, turnLook: { ...state.settings.turnLook, ...patch } });
    saveSettings();
    render();
  },
  // Linear gain. Saved when the slider is released.
  // A change of the volume takes a mute by hand off, as on a TV.
  setVolume(fraction, save = true) {
    state.settings = normalizeSettings({ ...state.settings, volume: fraction });
    state.mutedByHand = false;
    applySilence();
    updateSpatial();
    if (save) saveSettings();
    render();
  },
  // Volume Up / Down (the bindings): the slider's next 10 % step that way (stepVolume), saved once
  // the presses stop.
  nudgeVolume(direction) {
    actions.setVolume(stepVolume(state.settings.volume, direction), false);
    clearTimeout(volumeSaveTimer);
    volumeSaveTimer = setTimeout(saveSettings, VOLUME_SAVE_MS);
  },
  // Mute (the binding, the button beside Volume): the music off with a fade, until pressed again
  // or the volume changes; over Mute when and the pause, and not kept between runs.
  toggleMusicMute() {
    state.mutedByHand = !state.mutedByHand;
    applySilence();
    render();
  },
  setMuteWhen(mode) {
    state.settings = { ...state.settings, muteWhen: mode };
    saveSettings();
    applySilence();
    render();
  },
  // Controls: waits for a combination for the action (a second click cancels), or clears it.
  async bindControl(action) {
    if (state.capturing) {
      window.aux.cancelCapture();
      return;
    }
    state.capturing = action;
    document.activeElement?.blur?.(); // Space or Enter must not press the button again
    render();
    const ids = await window.aux.captureControl();
    state.capturing = null;
    if (ids?.length) {
      setControl(action, ids);
    }
    render();
  },
  clearControl(action) {
    setControl(action, []);
    render();
  },
  setPauseBehavior(mode) {
    state.settings = { ...state.settings, pauseBehavior: mode };
    saveSettings();
    applySilence();
    render();
  },
  selectPreset(value) {
    // The Auto entry and the card's Back to Auto are explicit opt-ins, just like the mode selector.
    if (value === 'auto') return actions.setAutoFollow(true);
    state.selection = parseSelection(value);
    resetSession();
    syncEngine();
    render();
  },
  setAutoFollow(on) {
    const before = playing().key;
    const mode = on ? 'automatic' : 'manual';
    if (on) state.selection = { mode: 'auto' };
    else state.selection = restoreManualSelection(state.store, before);
    state.settings = {
      ...state.settings, profileSelectionMode: mode,
      ...(on ? {} : { manualPresetKey: state.selection.key }),
    };
    if (playing().key !== before) resetSession();
    syncEngine();
    saveSettings();
    render();
  },
  // Copies what plays now into a new preset (not tied to a truck) and switches to it.
  newPreset() {
    remember();
    const created = createPreset(state.store, playing().layout);
    state.store = created.store;
    state.selection = { mode: 'truck', key: created.key };
    resetSession();
    syncEngine();
    scheduleSave();
    render();
  },
  renamePreset(name) {
    const trimmed = name.trim();
    if (trimmed && playing().kind === 'preset') editPlayingMeta((layout) => ({ ...layout, name: trimmed }));
    else render(); // an empty name puts the old one back
  },
  // The card's Applies to (presets.js planScope): moves the preset that plays up or down
  // this vehicle's ladder, asking first when that takes a scope from another preset, leaves
  // narrower ones playing, or (down) whether to move or copy.
  async moveToScope(to) {
    await putAtScope(to);
  },
  // A preset picked in the list is put to use in this vehicle as well; back to Auto when Auto
  // plays it then (autoAfterSet).
  async useInScope(to) {
    if (await putAtScope(to)) autoAfterSet();
    render();
  },
  // A variant picked on the card: your own vehicle remembers it by its plate, another by its
  // hook (presets.js chooseVariant); it plays at once in Auto, or after a pick of another preset
  // is let go (autoAfterSet).
  cardVariant(key) {
    const before = speakerIds();
    remember();
    state.store = chooseVariant(state.store, state.truck, key);
    if (autoFollow()) autoAfterSet();
    else state.selection = { mode: 'truck', key, variantOf: state.truck.key };
    afterScopeChange(before);
  },
  // The tree's menu: one of a key's variants plays there (on the model of the vehicle in the
  // game, in that vehicle, as the card picks). New ones, copies, join a key's variants and what
  // plays there stays (presets.js addVariant); the key opens to show them.
  playVariant(scope, key) {
    const before = speakerIds();
    remember();
    const inGame = state.truck?.key === scope;
    state.store = inGame ? chooseVariant(state.store, state.truck, key) : pickAlternate(state.store, scope, key);
    if (inGame) {
      if (autoFollow()) autoAfterSet();
      else state.selection = { mode: 'truck', key, variantOf: scope };
    }
    afterScopeChange(before);
  },
  // Add current as variant: a copy of what plays now, labelled "new".
  newVariant(scope, from = playing().key) {
    const before = speakerIds();
    remember();
    state.store = newAlternate(state.store, scope, state.truck, from);
    keyTree.reveal(scope);
    afterScopeChange(before);
  },
  // Duplicate, Paste: a copy of a preset or a file (with its label) among a key's variants.
  copyToKey(scope, key) {
    if (!scope || !key) return;
    const before = speakerIds();
    const copied = copyVariant(state.store, scope, key, state.truck);
    if (!copied.key) return;
    remember();
    state.store = copied.store;
    keyTree.reveal(scope);
    afterScopeChange(before);
  },
  // Reset Default (the tree's menu, on a key with defaults): it plays them again; asked first,
  // naming your presets that go (Undo brings them back).
  setEditorOpen(open) {
    state.editorOpen = open;
    try {
      if (open) localStorage.removeItem(EDITOR_KEY);
      else localStorage.setItem(EDITOR_KEY, 'closed');
    } catch {
      // not kept: it still shows or hides now
    }
    showEditor();
    render();
  },
  canResetDefault: (scope) => resetPlan(state.store, scope).changes,
  async resetDefault(scope) {
    const plan = resetPlan(state.store, scope);
    if (!plan.changes) return;
    const label = scopeLabel(state.store, scope, state.truck);
    const names = plan.yours.map((k) => { const p = state.store.presets[k]; return p.label ? `${p.name} · ${p.label}` : p.name; });
    const answer = await ask({
      title: `Reset ${label} to its defaults?`,
      lines: [
        ...(names.length ? [`Your presets there come off it, and go unless another key uses them: ${names.join('; ')}.`] : []),
        ...(levelOf(scope) === 'model' ? ['Its hooks and your vehicles forget what they remembered; defaults taken off it show again.'] : []),
        'Undo brings it all back.',
      ],
      buttons: [{ value: null, label: 'Cancel' }, { value: 'reset', label: 'Reset', primary: true }],
    });
    if (!answer) return;
    const before = speakerIds();
    remember();
    state.store = resetDefault(state.store, scope);
    if (state.selection.mode === 'truck' && !presetExists(state.selection.key)) state.selection = fallbackSelection();
    afterScopeChange(before);
  },
  // Delete in the tree: off the key, and gone when no other key uses it (a file of a model: hidden
  // from it).
  deleteVariant(scope, key) {
    const before = speakerIds();
    remember();
    state.store = deleteVariant(state.store, scope, key);
    if (state.selection.mode === 'truck' && state.selection.key === key && !presetExists(key)) state.selection = fallbackSelection();
    afterScopeChange(before);
  },
  // The tree's Copy and Paste; the keyboard's work on what is picked there (pickedScope).
  copyPreset(key = playing().key) {
    state.presetClip = key;
  },
  canPaste: () => presetExists(state.presetClip),
  pastePreset(scope = pickedScope()) {
    if (actions.canPaste()) actions.copyToKey(scope, state.presetClip);
  },
  duplicatePicked() {
    actions.copyToKey(pickedScope(), playing().key);
  },
  // A variant's row clicked in the preset map: it plays, to edit it (a file of the model becomes
  // your copy in its place at the first edit: presets.js adoptPicked).
  selectVariant(scope, key) {
    state.selection = { mode: 'truck', key, variantOf: scope };
    resetSession();
    syncEngine();
    render();
  },
  dropVariant(scope, key) {
    const before = speakerIds();
    remember();
    state.store = dropAlternate(state.store, scope, key);
    afterScopeChange(before);
  },
  // A key clicked in the preset map: it plays what it has or inherits; editing gives it its own.
  selectScope(scope) {
    state.selection = { mode: 'scope', scope };
    resetSession();
    syncEngine();
    render();
  },
  // The map's menu: the preset that plays now set on a key (shared), or a copy of it there.
  async assignCurrent(scope) {
    const { key, layout } = playing();
    const plan = planAssign(state.store, key, scope);
    if (!plan) return render();
    const done = await carryOut(plan, (s) => scopeLabel(state.store, s, state.truck), layout.name, false);
    // On a key of the vehicle in the game: set for it by hand.
    if (done && state.truck && scopeLadder(state.store, state.truck).some((r) => r.scope === scope)) {
      autoAfterSet();
      render();
    }
    return done;
  },
  async copyCurrent(scope) {
    const { key, layout } = playing();
    const plan = planAssign(state.store, key, scope)
      ?? { mode: 'use', key, from: null, to: scope, direction: null, mustCopy: false, taken: null, shadow: [], fallback: null, outplayed: null };
    return carryOut({ ...plan, mode: 'copy' }, (s) => scopeLabel(state.store, s, state.truck), layout.name, false);
  },
  undo() {
    stepHistory(history.undo, history.redo);
  },
  redo() {
    stepHistory(history.redo, history.undo);
  },
  // Dragging in the map adds to the key's variants, what plays there stays: a preset of yours
  // moves from its key (one on no key leaves the unused ones); with Ctrl, from all vehicles
  // (something must play there) or a file, a copy goes.
  dropInMap({ from, key, file }, to, copy) {
    if (copy || file || from === 'all') return actions.copyToKey(to, key);
    const before = speakerIds();
    remember();
    state.store = from ? moveVariant(state.store, from, to, key) : addVariant(state.store, to, key);
    keyTree.reveal(to);
    afterScopeChange(before);
  },
  // A key's preset dropped among the unused presets: it leaves that key (the preset stays).
  // With Ctrl, from all vehicles (something must play) or for a shared file: a copy instead.
  dropToUnused({ from, key, file }, copy) {
    if (copy || file || from === 'all' || !from) return actions.duplicatePresetKey(key);
    actions.dropVariant(from, key);
  },
  // The unused presets' menu and in-place rename.
  // The short label of what plays, shown beside its keys in the map; empty removes it.
  setPresetLabel(text) {
    const label = text.trim().slice(0, LABEL_MAX);
    if (playing().kind !== 'preset' || (playing().layout.label ?? '') === label) return render();
    editPlayingMeta((layout) => {
      const { label: _old, labelColor, ...rest } = layout;
      return label ? { ...rest, label, ...(labelColor ? { labelColor } : {}) } : rest; // no label, no colour
    });
  },
  setPresetLabelColor(color) {
    if (playing().kind !== 'preset' || !LABEL_COLORS.includes(color)) return render();
    editPlayingMeta((layout) => {
      const { labelColor: _old, ...rest } = layout;
      return color === 'blue' ? rest : { ...rest, labelColor: color };
    });
  },
  renamePresetKey(key, name) {
    if (!state.store.presets[key]) return;
    remember();
    state.store = { ...state.store, presets: { ...state.store.presets, [key]: { ...state.store.presets[key], name } } };
    scheduleSave();
    render();
  },
  duplicatePresetKey(key) {
    const layout = state.store.presets[key] ?? state.store.collection?.[key]?.layout;
    if (!layout) return;
    remember();
    state.store = createPreset(state.store, layout).store;
    scheduleSave();
    render();
  },
  deletePresetKey(key) {
    const layout = state.store.presets[key];
    if (!layout || key === allPresetKey(state.store)) return;
    if (!confirm(`Delete the preset "${layout.name}"?`)) return;
    const before = speakerIds();
    remember();
    state.store = deletePreset(state.store, key);
    if (state.selection.mode === 'truck' && state.selection.key === key) state.selection = fallbackSelection();
    afterScopeChange(before);
  },
  // Unbind: the preset that plays leaves the scope it holds here (off the model as a variant,
  // off your vehicle, off the brand or the game); the preset stays.
  truckAction(action) {
    if (action === 'auto') return actions.selectPreset('auto');
    if (action !== 'unbind' || !state.truck) return;
    const from = currentScope(state.store, state.selection, state.truck);
    if (from) actions.dropVariant(from, playing().key);
  },
  // The export window, ticked at first: from: a key of the tree (its presets and those under
  // it, but vehicles' own), 'playing' (the preset that plays), { key } (a variant's row: that
  // preset), or nothing (all your presets on keys but vehicles' own). Then Save As in main.
  async exportPresets(from = null) {
    const map = presetTree(state.store, state.truck, state.selection);
    const items = exportItems(map);
    const find = (n, scope) => (n.scope === scope ? n : n.children.map((c) => find(c, scope)).find(Boolean));
    const findIn = (scope) => find(map.root, scope) ?? (map.pause?.scope === scope ? map.pause : null);
    let checked;
    const one = from === 'playing' ? playing().key : from?.key;
    if (one) checked = [...items].filter(([, item]) => item.key === one).map(([id]) => id);
    else if (from) {
      const node = findIn(from);
      checked = node ? branchIds(node, (item) => !item.personal) : [];
    } else checked = branchIds(map.root, (item) => !item.personal && !item.file);
    const picks = await chooseExport({ map, checked, check: (p) => exportFiles(state.store, p, state.truck) });
    if (!picks) return;
    const set = exportFiles(state.store, picks, state.truck);
    const name = typeof from === 'string' && from !== 'playing' && !from.startsWith('?') ? keyPath(state.store, from, state.truck) : 'Trucker AUX presets';
    const result = await window.aux.exportPresets(set.files, name);
    if (result.canceled) return;
    state.storeWarnings = result.warning ? [result.warning] : [`Exported ${result.written} preset(s) to ${result.path}.`];
    render();
  },
  // File › Export › All presets: the export window's choice with all of yours ticked (a file for
  // each key a preset is on, a vehicle's own for its hook), not the shared files, without the
  // window. Then Save As in main.
  async exportAllPresets() {
    const map = presetTree(state.store, state.truck, state.selection);
    const picks = [...exportItems(map).values()].filter((item) => !item.file);
    if (!picks.length) return;
    const set = exportFiles(state.store, picks, state.truck);
    const result = await window.aux.exportPresets(set.files, 'Trucker AUX presets');
    if (result.canceled) return;
    state.storeWarnings = result.warning ? [result.warning] : [`Exported ${result.written} preset(s) to ${result.path}.`];
    render();
  },
  // Import: preset files (main asks which) become your presets, a file for a model a variant of
  // it (importPresets). The hooks (or models, brands, games) that play a preset of yours are
  // listed: on the ticked ones the imported one plays, on the others yours keeps playing; both
  // stay variants. Undo takes it all back.
  async importPresets() {
    const result = await window.aux.importPresets();
    if (result.canceled) return;
    const { entries, warnings } = result;
    let replace = new Set();
    const clashes = importClashes(state.store, entries, state.truck);
    if (clashes.length) {
      const answer = await ask({
        title: `Import ${entries.length} preset(s)`,
        lines: ['These play a preset of yours. The imported ones become variants either way (the card picks between them). Tick where the imported one should play; elsewhere yours keeps playing.'],
        checks: clashes.map((c) => ({ value: c.scope, label: `${c.label}: ${c.yours} → ${c.theirs}`, checked: false })),
        buttons: [{ value: null, label: 'Cancel' }, { value: 'import', label: 'Import', primary: true }],
      });
      if (!answer) return;
      replace = new Set(answer.checked);
    }
    const before = speakerIds();
    remember();
    const done = importPresets(state.store, entries, replace);
    state.store = done.store;
    const parts = [`${done.placed} on their keys`, ...(done.variants ? [`${done.variants} as variants`] : []), `${done.unused} among the unused`, ...(done.same ? [`${done.same} yours already`] : [])];
    state.storeWarnings = [...warnings, ...(entries.length ? [`Imported ${entries.length} preset(s): ${parts.join(', ')}.`] : [])];
    afterScopeChange(before);
  },
  deleteCurrentPreset() {
    const current = playing();
    if (current.kind !== 'preset' || current.key === allPresetKey(state.store)) return;
    const scopes = scopesOf(state.store, current.key);
    const after = scopes.length
      ? ` It applies to ${scopes.map((s) => scopeLabel(state.store, s, state.truck)).join('; ')}: those will play a wider preset.`
      : '';
    if (!confirm(`Delete the preset "${current.layout.name}"?${after}`)) return;
    remember();
    state.store = deletePreset(state.store, current.key);
    state.selection = fallbackSelection();
    resetSession();
    syncEngine();
    scheduleSave();
    render();
  },
  // In the game's free camera new speakers go where the camera is.
  addSpeaker() {
    const at = cameraPoint(state.view, headRestX(state.truck));
    edit((layout) => {
      const result = addSpeaker(layout, at);
      if (result.id) state.picked = { ids: [result.id], primary: result.id };
      return result.layout;
    });
  },
  addPair() {
    const at = cameraPoint(state.view, headRestX(state.truck));
    edit((layout) => {
      const result = addPair(layout, at);
      if (result.ids.length) state.picked = { ids: result.ids, primary: result.ids[0] };
      return result.layout;
    });
  },
  // id null: a click on empty space. mods: { toggle, range }.
  selectSpeaker(id, mods = {}) {
    state.picked = clickSelect(state.picked, id, mods, order());
    render();
  },
  selectBox(ids, add) {
    state.picked = boxSelect(state.picked, ids, add, order());
    render();
  },
  selectAll() {
    state.picked = selectAll(state.picked, order());
    render();
  },
  // The grabbed speaker goes to `position`; the rest of the selection moves by the same step.
  moveSelection(leaderId, position) {
    const ids = state.picked.ids.includes(leaderId) ? state.picked.ids : [leaderId];
    edit((layout) => {
      const leader = layout.speakers.find((s) => s.id === leaderId);
      if (!leader) return layout;
      return moveSpeakers(layout, ids, position.map((c, i) => c - leader.position[i]), leaderId);
    });
  },
  nudgeSelection(key, big) {
    const { ids, primary } = state.picked;
    const leader = playing().layout.speakers.find((s) => s.id === primary);
    const target = leader && nudge(leader.position, key, big);
    if (!target) return false;
    edit((layout) => moveSpeakers(layout, ids, target.map((c, i) => c - leader.position[i]), primary));
    return true;
  },
  setBoundsEdge(axis, side, metres) {
    edit((layout) => setBoundsEdge(layout, axis, side, metres));
  },
  toggleSolo(id) {
    state.solo = state.solo === id ? null : id;
    updateSpatial();
    render();
  },
  toggleMute(id) {
    const on = !state.muted.has(id);
    if (on) state.muted.add(id);
    else state.muted.delete(id);
    updateSpatial();
    render();
  },
  // Apply the same value to every selected speaker.
  updateSelected(patch) {
    const { ids } = state.picked;
    if (ids.length) edit((layout) => patchSpeakers(layout, ids, patch));
  },
  // The form's level slider shows the primary speaker; the others move by the same step.
  setAcoustics(patch) {
    edit((layout) => ({ ...layout, acoustics: { ...acousticsFor(layout), ...patch } }));
  },
  resetAcoustics() {
    edit((layout) => ({
      ...layout, acoustics: { ...acousticsFor({ ...layout, acoustics: null }), enabled: acousticsFor(layout).enabled },
    }));
  },
  setEqualizer(patch) {
    edit((layout) => ({ ...layout, equalizer: normalizeEqualizer({ ...normalizeEqualizer(layout.equalizer), ...patch }) }));
  },
  setEqBand(index, gain) {
    const { gains } = normalizeEqualizer(playing().layout.equalizer);
    gains[index] = gain;
    actions.setEqualizer({ gains });
  },
  testSpeaker(id) {
    const speaker = playing().layout.speakers.find((item) => item.id === id);
    if (!speaker || !state.outputId || state.pendingStart || speakerTest ||
        (state.audioMode && state.audioMode !== 'live')) return;
    testSequence = testSequence % 2147483646 + 1;
    speakerTest = { speaker, sequence: testSequence };
    if (state.audioMode === 'live') {
      updateSpatial();
      testTimer = setTimeout(() => {
        stopSpeakerTest();
        updateSpatial();
        render();
      }, 925);
      render();
    } else startAudio(false, true);
  },
  setLevel(gainDb) {
    const { ids, primary } = state.picked;
    const current = playing().layout.speakers.find((s) => s.id === primary);
    if (current) edit((layout) => shiftGains(layout, ids, gainDb - current.gainDb));
  },
  setCoordinate(axis, metres) {
    const { ids, primary } = state.picked;
    if (ids.length) edit((layout) => setCoordinate(layout, ids, axis, metres, primary));
  },
  setPair(otherId) {
    const id = state.picked.primary;
    if (id) edit((layout) => (otherId ? linkPair(layout, id, otherId) : unlinkPair(layout, id)));
  },
  deleteSelected() {
    const { ids } = state.picked;
    if (!ids.length) return;
    state.picked = EMPTY;
    edit((layout) => removeSpeakers(layout, ids));
  },
  copySelected() {
    if (!state.picked.ids.length) return;
    state.clipboard = copySpeakers(playing().layout, state.picked.ids);
    render();
  },
  paste(clip = state.clipboard) {
    if (!clip.length) return;
    edit((layout) => {
      const result = pasteSpeakers(layout, clip);
      if (result.ids.length) state.picked = { ids: result.ids, primary: result.ids[0] };
      return result.layout;
    });
  },
  // Like copy and paste, without touching the clipboard.
  duplicateSelected() {
    if (state.picked.ids.length) actions.paste(copySpeakers(playing().layout, state.picked.ids));
  },
};

const panel = createPanel(document.getElementById('panel'), actions, document.getElementById('bounds'), linux);
const keyTree = createKeyTree(document.getElementById('tree'), actions);
const views = createViews(document.getElementById('views'), actions);

// three.js is loaded on demand; without it the app still works, only the 3D view is missing.
let overview = null;
import('./overview3d.js')
  .then(({ createOverview }) => {
    overview = createOverview(document.getElementById('overview'));
    render();
    refreshEditorPose();
  })
  .catch((err) => {
    document.getElementById('overview').textContent = `3D view unavailable: ${err.message}`;
  });

let menuHistory = null; // what Edit › Undo / Redo were last told
function render() {
  // Save the actual preset, not a vehicle-dependent scope. This also handles copies made by
  // editing shared profiles, undo/delete fallbacks, and changes made using the cab's buttons.
  if (!autoFollow()) {
    const key = playing().key;
    if (key !== state.settings.manualPresetKey) {
      state.settings = { ...state.settings, manualPresetKey: key };
      saveSettings();
    }
  }
  const can = `${history.undo.length > 0} ${history.redo.length > 0}`;
  if (can !== menuHistory) {
    menuHistory = can;
    window.aux.menuHistory(history.undo.length > 0, history.redo.length > 0);
  }
  keyTree.update(
    { ...presetTree(state.store, state.truck, state.selection), currentKey: playing().key },
    { undo: history.undo.length, redo: history.redo.length, auto: state.selection.mode === 'auto', autoFollow: autoFollow() },
  );
  const current = playing();
  const { layout } = current;
  const { ids } = state.picked;
  // Speakers you do not hear (muted, or another one soloed) are drawn grey.
  const silentIds = layout.speakers.filter((s) => s.volumePercent === 0 || isSilenced(s, state.solo, state.muted)).map((s) => s.id);
  panel.update({
    warnings: [state.pluginWarning, state.controlWarning, ...state.storeWarnings, ...state.collectionWarnings,
      ...state.audioWarnings, state.audioStatus.error].filter(Boolean),
    devices: state.devices,
    inputId: state.inputId,
    outputId: state.outputId,
    spatialRenderer: state.settings.spatialRenderer,
    audioMode: state.audioMode,
    audioStatus: state.audioStatus,
    pendingStart: state.pendingStart,
    testingSpeaker: speakerTest?.speaker.id ?? null,
    acoustics: acousticsFor(layout),
    equalizer: normalizeEqualizer(layout.equalizer),
    muteWhen: state.settings.muteWhen,
    electricPlayer: state.settings.electricPlayer,
    turnLook: state.settings.turnLook,
    cameraSource: state.view.source,
    cameraFallback: state.cameraFallback,
    headFrom: state.settings.headFrom,
    axisLocks: state.settings.axisLocks[state.settings.headFrom],
    pauseBehavior: state.settings.pauseBehavior,
    volume: state.settings.volume,
    mutedByHand: state.mutedByHand,
    editorOpen: state.editorOpen,
    controls: state.settings.controls,
    controlNames: state.controlNames,
    capturing: state.capturing,
    presets: presetOptions(state.store, state.truck, state.selection),
    card: truckStatus(state.store, state.selection, state.truck),
    variant: variantChoice(state.store, state.truck),
    preset: selectionValue(state.selection),
    canDelete: current.kind === 'preset' && current.key !== allPresetKey(state.store), // all vehicles' preset and files stay
    canRename: current.kind === 'preset',
    presetName: layout.name,
    presetLabel: layout.label ?? '',
    presetLabelColor: layout.labelColor ?? 'blue',
    bounds: layout.bounds,
    headX: headRestX(state.truck),
    headFromGame: typeof state.truck?.centerX === 'number',
    speakers: layout.speakers,
    maxSpeakers: MAX_SPEAKERS,
    picked: ids,
    selected: layout.speakers.filter((s) => ids.includes(s.id)),
    primary: layout.speakers.find((s) => s.id === state.picked.primary) ?? null,
    canDuplicate: ids.length > 0 && layout.speakers.length + ids.length <= MAX_SPEAKERS,
    canPaste: state.clipboard.length > 0 && layout.speakers.length + state.clipboard.length <= MAX_SPEAKERS,
    solo: state.solo,
    muted: state.muted,
    silentIds,
  });
  if (editorIsVisible()) {
    const model = { layout, layoutKey: current.key, selectedIds: ids, silentIds };
    views.update(model);
    overview?.update(model);
    refreshEditorPose();
  }
}

// The status line: [the vehicle or the game's state, the angles and notes]. Two lines that
// never wrap and angles of one width (angleText), so the panel does not jump as they change.
function statusText() {
  const pose = state.pose;
  if (!pose || !pose.sdkActive) return ['Game not running', ''];
  if (!state.inWorld) return ['Game in the menu or loading', state.selection.pause ? 'pause menu preset' : ''];
  const truck = state.truck;
  const name = truck ? `${truck.name}${truck.variant ? ` (hook ${truck.variant} m)` : ''}` : 'Unknown vehicle';
  let muted = '';
  if (state.mutedByHand || (state.silenced && pose.paused && state.settings.pauseBehavior === 'muted')) muted = ' · muted';
  else if (state.silenced) muted = ` · muted, ${state.settings.muteWhen === 'engine' ? 'engine' : 'electrics'} off`;
  if (pose.paused) return [name, `paused${state.selection.pause ? ' · pause menu preset' : ''}${muted}`];
  const head = (state.heard ?? pose).head;
  const lookNote = Math.round(state.turn * 360) ? ` (turn look ${angleText(turnsToDeg(state.turn), 2)})` : '';
  let cameraNote = state.view.source ? ` · camera: ${state.view.source}` : '';
  if (state.cameraFallback && state.settings.headFrom === 'game' && !state.view.source) {
    cameraNote = ' · camera: telemetry fallback';
  }
  if (state.settings.headFrom === 'telemetry') cameraNote = ' · camera: adjusted telemetry';
  if (state.settings.headFrom === 'vr') cameraNote = ' · camera: raw telemetry';
  const distance = exteriorDistance();
  if (distance !== null) cameraNote += ` · ${distance.toFixed(1)} m ${exteriorGain(distance) > 0 ? 'from cab' : '· out of earshot'}`;
  const angles = `yaw ${angleText(turnsToDeg(head.heading), 3)}${lookNote} · pitch ${angleText(turnsToDeg(head.pitch), 2)} · roll ${angleText(turnsToDeg(state.roll), 2)}`;
  const audioNote = state.audioStatus.poseWarning ? ' · audio pose update pending' : '';
  return [name, `${angles}${cameraNote}${audioNote}${muted}`];
}

// The renderer must still process live audio while minimized or behind the game.
function editorIsVisible() {
  return state.editorOpen && document.visibilityState === 'visible' && document.hasFocus();
}

function refreshEditorPose() {
  if (!editorIsVisible()) return;
  const pose = state.selection.pause ? null : state.heard;
  const headX = headRestX(state.truck);
  views.setPose(pose, headX);
  overview?.setPose(pose, headX);
}

window.addEventListener('focus', render);
document.addEventListener('visibilitychange', () => {
  if (editorIsVisible()) render();
});

let lastStatus = 0;
const frameWatch = createFrameWatch();
const rampBlinker = createRamp();
const holdPause = createPauseHold();
const cameraWatch = createCameraWatch();
const fallbackWatch = createFallbackWatch();
// presets/ changed: new, edited or removed shared files. A picked file that is gone
// uses the all-vehicles fallback in Manual, or Auto when Automatic is selected.
window.aux.onCollection(({ collection, warnings }) => {
  const before = playing().key;
  state.store = { ...state.store, collection };
  state.collectionWarnings = warnings;
  if (state.selection.mode === 'truck' && isCollectionKey(state.selection.key) && !collection[state.selection.key]) {
    state.selection = fallbackSelection();
  }
  if (playing().key !== before) resetSession();
  syncEngine();
  render();
});

window.aux.onPose((pose) => {
  state.pose = pose;
  state.inWorld = Boolean(pose?.sdkActive) && frameWatch(pose.renderTime, performance.now());
  const revisionWarning = pluginWarning(pose);
  if (revisionWarning !== state.pluginWarning) {
    state.pluginWarning = revisionWarning;
    render();
  }
  const truck = pose && pose.sdkActive ? pose.truck : null;
  // The axis may arrive a frame after the truck's name, so it counts as a change too.
  // Another chassis of the same model, or another truck with its own plate, counts too.
  const identity = (t) => (t ? `${variantKey(t)}#${t.plate ?? ''}` : null);
  const otherTruck = identity(truck) !== identity(state.truck);
  // The same cab told again: its hook or plate arriving a frame after the model is no getting out.
  const sameCab = (a, b) => Boolean(a && b) && a.key === b.key
    && (!a.variant || !b.variant || a.variant === b.variant) && (!a.plate || !b.plate || a.plate === b.plate);
  if (otherTruck || (truck?.centerX ?? null) !== (state.truck?.centerX ?? null)) {
    const left = state.truck;
    const played = playing().key;
    state.truck = truck;
    if (otherTruck && autoFollow()) resetSession();
    // Only Automatic follows the next vehicle or remembers a temporary pick on the old cab.
    // Manual holds the exact preset across first connection, chassis/plate changes and disconnect.
    if (autoFollow() && otherTruck && left && !sameCab(left, truck)) {
      if (state.selection.mode !== 'auto' && isVariantOf(state.store, left, played)) {
        remember();
        state.store = chooseVariant(state.store, left, played);
        scheduleSave();
      }
      state.selection = { mode: 'auto' };
    }
    // Its name, game and brand name the model's scopes while you drive something else; a model
    // new to the app gets its first variant, a hook new to you remembers what it plays.
    const learned = adoptVehicle(rememberVehicle(state.store, truck), truck);
    if (learned !== state.store) {
      state.store = learned;
      scheduleSave();
    }
    if (!autoFollow()) state.selection = holdManualSelection(state.store, state.selection, truck, played);
    if (!autoFollow() && playing().key !== played) resetSession();
    syncEngine();
    render();
  }
  // The head is placed from the truck's axis: left of it by what the game reports, and
  // turned by the game's look into turns and toward the blinker, which the telemetry
  // leaves out. With trucker_aux_camera.dll the view comes from the game's camera, those
  // included, and exterior views use the actual camera placement. Without it, those angles
  // are emulated from the Camera settings, the blinker's step
  // ramped in. In VR the telemetry's head is the headset's: nothing is added.
  const headX = headRestX(state.truck);
  // The telemetry by choice (Camera › Mode: Raw or Adjusted Telemetry): the camera is not read.
  const way = state.settings.headFrom;
  const camera = way === 'game' ? pose?.camera : null;
  const view = cameraView(pose, camera, cameraWatch(camera, performance.now()));
  const fallback = fallbackWatch({ inWorld: state.inWorld, truck: pose?.truck, source: view.source }, performance.now());
  if (view.source !== state.view.source || fallback !== state.cameraFallback) {
    state.view = view;
    state.cameraFallback = fallback;
    render(); // "+ Speaker" goes to the free camera; the turn look's settings show without the camera
  }
  state.view = view;
  let heard;
  if (view.source) {
    state.turn = 0;
    heard = withCameraView(pose, view);
  } else {
    const look = way === 'vr' ? { steer: 0, blinker: 0 } : turnLook(pose, state.settings.turnLook);
    state.turn = look.steer + rampBlinker(look.blinker, performance.now());
    heard = withTurnLook(pose, state.turn);
  }
  heard = holdPause(heard); // paused: the head stays where it was in the game
  syncPauseMenu(pose);
  state.roll = heard?.head?.roll ?? 0;
  // The axes locked for this mode (the roll at first: the ears level in the cab); the free
  // camera's turns are its own.
  if (view.source !== 'free' && view.source !== 'outside') heard = lockAxes(heard, state.settings.axisLocks[way]);
  state.heard = heard;
  updateSpatial();
  applySilence();
  refreshEditorPose();
  const now = performance.now();
  if (document.visibilityState === 'visible' && now - lastStatus >= STATUS_PERIOD_MS) {
    lastStatus = now;
    panel.setStatus(statusText());
  }
});

// The menu bar (main.js appMenu). An import of data saves what is waiting, then saves nothing
// until the window reloads with what it brought; an export of data saves first too.
window.aux.onMenu(async (action) => {
  const [name, kind] = action.split(':');
  if (name === 'import-data') {
    await saveNow();
    frozen = true;
    const result = await window.aux.importData(kind);
    if (result.ok) {
      location.reload();
      return;
    }
    frozen = false;
    if (result.warning) {
      state.storeWarnings = [result.warning];
      render();
    }
  } else if (name === 'export-data') {
    await saveNow();
    const result = await window.aux.exportData();
    if (result.canceled) return;
    state.storeWarnings = [result.warning ?? `Exported all data${result.presets ? ` and ${result.presets} preset file(s)` : ''} to ${result.path}.`];
    render();
  } else if (name === 'export-all-presets') actions.exportAllPresets();
  else if (name === 'export-presets') actions.exportPresets();
  else if (name === 'import-presets') actions.importPresets();
  else if (name === 'undo') actions.undo();
  else if (name === 'redo') actions.redo();
  else if (name === 'reset-layout') {
    panel.resetLayout();
    keyTree.resetLayout();
    actions.setEditorOpen(true);
  } else if (name === 'editor-view') actions.setEditorOpen(!state.editorOpen);
});

window.aux.onControl(controlAction);
window.aux.onControlWarning((message) => {
  if (message === state.controlWarning) return;
  state.controlWarning = message;
  render();
});

// Keyboard, outside text fields: arrows nudge the selection (Shift: 10 cm), Delete removes
// it, Esc clears it; Ctrl+A / C / V / D select all, copy, paste, duplicate the speakers, or,
// while the tree was clicked last, copy, paste and duplicate the preset picked there.
const SHORTCUTS = {
  z: (shift) => (shift ? actions.redo() : actions.undo()),
  y: () => actions.redo(),
  a: () => actions.selectAll(),
  c: () => (keyTree.isActive() ? actions.copyPreset() : actions.copySelected()),
  v: () => (keyTree.isActive() ? actions.pastePreset() : actions.paste()),
  d: () => (keyTree.isActive() ? actions.duplicatePicked() : actions.duplicateSelected()),
};
// While a binding is pressed (Controls) the keys are for it alone.
for (const type of ['keydown', 'keyup']) {
  document.addEventListener(type, (event) => {
    if (!state.capturing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}
document.addEventListener('keydown', (event) => {
  if (event.target instanceof Element && event.target.closest('input, select, textarea')) return;
  const shortcut = (event.ctrlKey || event.metaKey) && !event.altKey && SHORTCUTS[event.key.toLowerCase()];
  if (shortcut) {
    event.preventDefault();
    shortcut(event.shiftKey);
  } else if (event.key === 'Delete') {
    actions.deleteSelected();
  } else if (event.key === 'Escape') {
    actions.selectSpeaker(null);
  } else if (state.picked.ids.length && actions.nudgeSelection(event.key, event.shiftKey)) {
    event.preventDefault();
  }
});

document.getElementById('close-editor').onclick = () => actions.setEditorOpen(false);
showEditor();
render();
refreshAudioDevices();
applyControls();

