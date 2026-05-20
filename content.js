// ─── Class Countdown — content script ────────────────────────────────────────
(() => {
  if (window.__ccLoaded) return;
  window.__ccLoaded = true;

  // ── DOM ────────────────────────────────────────────────────────────────────
  let root      = null;
  let digitsEl  = null;
  let labelEl   = null;

  function ensureDom() {
    if (root) return;
    root = document.createElement('div');
    root.id = 'cc-overlay';
    root.innerHTML = `
      <div class="cc-label" data-cc-label></div>
      <div class="cc-digits" data-cc-digits>0:15</div>
    `;
    document.documentElement.appendChild(root);
    digitsEl = root.querySelector('[data-cc-digits]');
    labelEl  = root.querySelector('[data-cc-label]');
  }

  // ── Audio ──────────────────────────────────────────────────────────────────
  let audioCtx = null;
  let alarmInterval = null;
  let audioPrimed = false;

  function getCtx() {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
      catch (e) { console.warn('[cc] AudioContext failed:', e); return null; }
    }
    return audioCtx;
  }

  function tryResume() {
    const ctx = getCtx();
    if (!ctx) return Promise.resolve(false);
    if (ctx.state === 'running') { audioPrimed = true; return Promise.resolve(true); }
    // Only attempt resume if a user gesture is currently active.
    // Without this guard, ctx.resume() throws an unhandled rejection on
    // every speculative call (e.g. when state updates arrive without a
    // recent click). Real priming still happens via the event listeners
    // below, which fire inside genuine user gestures.
    const ua = navigator.userActivation;
    if (ua && !ua.isActive) return Promise.resolve(false);
    return ctx.resume()
      .then(() => { audioPrimed = (ctx.state === 'running'); return audioPrimed; })
      .catch(() => false);
  }

  // Force a resume attempt regardless of user-activation status.
  // Used by the message handler — the hotkey press in the background
  // sometimes propagates as a gesture to the receiving tab, but the
  // userActivation API may not reflect it yet.
  function forceResume() {
    const ctx = getCtx();
    if (!ctx) return Promise.resolve(false);
    if (ctx.state === 'running') { audioPrimed = true; return Promise.resolve(true); }
    return ctx.resume()
      .then(() => { audioPrimed = (ctx.state === 'running'); return audioPrimed; })
      .catch(() => false);
  }

  function beep(freq, durMs, gain = 0.6) {
    const ctx = getCtx();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      // last-ditch attempt — only if a user gesture is active
      const ua = navigator.userActivation;
      if (!ua || ua.isActive) {
        ctx.resume().catch(() => {});
      }
      if (ctx.state !== 'running') {
        console.warn('[cc] Audio still suspended at beep time.');
        return;
      }
    }
    try {
      const osc = ctx.createOscillator();
      const g   = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      g.gain.setValueAtTime(0, ctx.currentTime);
      g.gain.linearRampToValueAtTime(gain, ctx.currentTime + 0.005);
      g.gain.linearRampToValueAtTime(0, ctx.currentTime + durMs / 1000);
      osc.connect(g).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + durMs / 1000 + 0.02);
    } catch (e) {
      console.warn('[cc] beep failed:', e);
    }
  }

  // Classic alarm-clock triple beep — three identical short beeps, all same tone
  const ALARM_FREQ = 1000;
  const BEEP_MS    = 90;
  function biBiBeep() {
    beep(ALARM_FREQ, BEEP_MS);
    setTimeout(() => beep(ALARM_FREQ, BEEP_MS), 140);
    setTimeout(() => beep(ALARM_FREQ, BEEP_MS), 280);
  }

  function startAlarm() {
    if (alarmInterval) return;
    forceResume().then(() => {
      biBiBeep();
      alarmInterval = setInterval(biBiBeep, 1000);
    });
  }
  function stopAlarm() {
    if (alarmInterval) { clearInterval(alarmInterval); alarmInterval = null; }
  }

  // ── Prime audio context on any user interaction ──────────────────────────
  function primeAudio() {
    tryResume().then((ok) => {
      if (ok) {
        window.removeEventListener('click',      primeAudio, true);
        window.removeEventListener('keydown',    primeAudio, true);
        window.removeEventListener('mousedown',  primeAudio, true);
        window.removeEventListener('touchstart', primeAudio, true);
      }
    });
  }
  window.addEventListener('click',      primeAudio, true);
  window.addEventListener('keydown',    primeAudio, true);
  window.addEventListener('mousedown',  primeAudio, true);
  window.addEventListener('touchstart', primeAudio, true);
  // Try once on load too — sometimes the context will already be allowed
  // (e.g. if the page was already interacted with before the script injected)
  primeAudio();

  // ── Render ─────────────────────────────────────────────────────────────────
  let lastPhase = 'hidden';

  function formatTime(seconds) {
    const s = Math.max(0, Math.ceil(seconds));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r.toString().padStart(2, '0')}`;
  }

  function applyState(state) {
    if (!state) return;

    if (state.phase === 'hidden') {
      if (root) {
        root.classList.remove('cc-visible');
      }
      stopAlarm();
      lastPhase = 'hidden';
      return;
    }

    ensureDom();
    root.classList.add('cc-visible');
    root.classList.remove('cc-idle', 'cc-running', 'cc-paused', 'cc-alarm');
    root.classList.add(`cc-${state.phase}`);

    if (state.phase === 'idle') {
      labelEl.textContent  = 'Starting…';
      digitsEl.textContent = formatTime(state.duration);
    } else if (state.phase === 'running') {
      labelEl.textContent  = '';
      digitsEl.textContent = formatTime(state.remaining);
    } else if (state.phase === 'paused') {
      labelEl.textContent  = 'Paused';
      digitsEl.textContent = formatTime(state.remaining);
    } else if (state.phase === 'alarm') {
      labelEl.textContent  = 'Time!';
      digitsEl.textContent = '0:00';
      if (lastPhase !== 'alarm') startAlarm();
    }

    if (lastPhase === 'alarm' && state.phase !== 'alarm') stopAlarm();
    lastPhase = state.phase;
  }

  // ── Message listener ───────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'cc:state') {
      // Try to resume audio on every state update — the hotkey press
      // sometimes counts as a user gesture in the receiving tab even
      // when userActivation.isActive hasn't caught up yet.
      forceResume();
      applyState(msg.state);
    }
  });

  // On load, ask background for current state in case timer is already running
  // (e.g. content script just injected into a new tab while timer is going)
  chrome.runtime.sendMessage({ type: 'cc:getState' }, (resp) => {
    if (chrome.runtime.lastError) return;
    if (resp?.state) applyState(resp.state);
  });
})();
