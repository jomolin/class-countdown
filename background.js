// ─── Class Countdown — background service worker ─────────────────────────────
// Owns timer state, persists across tab switches via chrome.alarms + storage.

const DURATION_SEQUENCE = [15, 30, 60, 90, 120, 150, 180]; // seconds
const IDLE_MS           = 3000;   // 3s pre-start idle
const ALARM_MS          = 10000;  // 10s alarm flash duration
const DOUBLE_PRESS_MS   = 300;    // double-press detection window
const TICK_PERIOD       = 0.5;    // chrome.alarms minimum is technically 30s in MV3,
                                  // but we use setTimeout chain — alarms used only for wake-up

// State lives in memory; mirrored to chrome.storage.session for resilience.
let state = {
  phase: 'hidden',          // hidden | idle | running | paused | alarm
  durationIndex: 0,         // index into DURATION_SEQUENCE
  duration: 15,             // seconds — what the timer is set to
  remaining: 15,            // seconds remaining (running/paused only)
  idleStartTs: 0,           // ms epoch when current idle started
  runStartTs: 0,            // ms epoch when running phase started (or resumed)
  pausedAt: 0,              // remaining seconds at pause moment
  alarmStartTs: 0,          // ms epoch when alarm phase started
  lastPressTs: 0            // for double-press detection
};

// ─── Persistence ─────────────────────────────────────────────────────────────
async function saveState() {
  try { await chrome.storage.session.set({ state }); } catch (e) { /* ignore */ }
}
async function loadState() {
  try {
    const r = await chrome.storage.session.get('state');
    if (r.state) state = r.state;
  } catch (e) { /* ignore */ }
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────
chrome.runtime.onStartup.addListener(loadState);
chrome.runtime.onInstalled.addListener(() => { state.phase = 'hidden'; saveState(); });

// Self-restoring tick loop. setTimeout is fine inside a service worker as long
// as we keep it alive with chrome.alarms heartbeat.
let tickHandle = null;
function startTickLoop() {
  if (tickHandle) return;
  const loop = () => {
    tick();
    tickHandle = setTimeout(loop, 100); // 100ms tick — smooth enough for MM:SS
  };
  loop();
}
function stopTickLoop() {
  if (tickHandle) { clearTimeout(tickHandle); tickHandle = null; }
}

// chrome.alarms keeps the service worker alive (MV3 kills idle workers after 30s)
chrome.alarms.create('heartbeat', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'heartbeat') {
    if (state.phase !== 'hidden') startTickLoop();
  }
});

// ─── Core tick — drives phase transitions ────────────────────────────────────
function tick() {
  const now = Date.now();

  if (state.phase === 'idle') {
    const elapsed = now - state.idleStartTs;
    if (elapsed >= IDLE_MS) {
      // 3s idle complete — start running
      state.phase     = 'running';
      state.runStartTs = now;
      state.remaining = state.duration;
      saveState();
    }
    broadcast();
    return;
  }

  if (state.phase === 'running') {
    const elapsedSec = (now - state.runStartTs) / 1000;
    const remaining  = Math.max(0, state.duration - elapsedSec);
    state.remaining  = remaining;
    if (remaining <= 0) {
      state.phase        = 'alarm';
      state.alarmStartTs = now;
      saveState();
      broadcast();
      return;
    }
    broadcast();
    return;
  }

  if (state.phase === 'alarm') {
    if (now - state.alarmStartTs >= ALARM_MS) {
      hideAndReset();
      return;
    }
    broadcast();
    return;
  }

  // hidden / paused — nothing to do
  if (state.phase === 'hidden') {
    stopTickLoop();
  }
}

// ─── Actions triggered by hotkey ─────────────────────────────────────────────
function handleTrigger() {
  const now      = Date.now();
  const isDouble = (now - state.lastPressTs) < DOUBLE_PRESS_MS;
  state.lastPressTs = now;

  // Double-press from running/paused → reset
  if (isDouble && (state.phase === 'running' || state.phase === 'paused' || state.phase === 'idle')) {
    hideAndReset();
    return;
  }

  switch (state.phase) {
    case 'hidden':
      // First press: show overlay at 0:15 idle
      state.phase         = 'idle';
      state.durationIndex = 0;
      state.duration      = DURATION_SEQUENCE[0];
      state.remaining     = state.duration;
      state.idleStartTs   = now;
      startTickLoop();
      break;

    case 'idle':
      // Cycle to next duration, restart 3s idle countdown.
      // Within the predefined sequence (0..6 → 15s..3:00), step through it.
      // Past the end, keep adding 30s indefinitely.
      state.durationIndex += 1;
      if (state.durationIndex < DURATION_SEQUENCE.length) {
        state.duration = DURATION_SEQUENCE[state.durationIndex];
      } else {
        // 3:30, 4:00, 4:30, ...
        const stepsBeyond = state.durationIndex - (DURATION_SEQUENCE.length - 1);
        state.duration = DURATION_SEQUENCE[DURATION_SEQUENCE.length - 1] + 30 * stepsBeyond;
      }
      state.remaining   = state.duration;
      state.idleStartTs = now;
      break;

    case 'running':
      // Single press during running = pause
      state.phase    = 'paused';
      state.pausedAt = state.remaining;
      break;

    case 'paused':
      // Single press while paused = resume
      state.phase      = 'running';
      state.duration   = state.pausedAt;       // treat remaining as new "full"
      state.runStartTs = now;
      state.remaining  = state.pausedAt;
      break;

    case 'alarm':
      // Dismiss alarm early
      hideAndReset();
      return;
  }

  saveState();
  broadcast();
}

function hideAndReset() {
  state.phase         = 'hidden';
  state.durationIndex = 0;
  state.duration      = DURATION_SEQUENCE[0];
  state.remaining     = 0;
  state.lastPressTs   = 0;
  stopTickLoop();
  saveState();
  broadcast();
}

// ─── Broadcast state to all tabs ─────────────────────────────────────────────
async function broadcast() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (!t.id) continue;
      const url = t.url || '';
      if (url.startsWith('chrome://') || url.startsWith('edge://')
          || url.startsWith('chrome-extension://') || url.startsWith('about:')) continue;
      chrome.tabs.sendMessage(t.id, { type: 'cc:state', state }).catch(() => {});
    }
  } catch (e) { /* ignore */ }
}

// ─── Wire up commands + messages ─────────────────────────────────────────────
chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === 'trigger') handleTrigger();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'cc:trigger') { handleTrigger(); sendResponse({ ok: true }); return; }
  if (msg?.type === 'cc:getState') { sendResponse({ state }); return; }
  if (msg?.type === 'cc:reset')   { hideAndReset(); sendResponse({ ok: true }); return; }
});

// On install / activation, make sure state is sane
loadState();
