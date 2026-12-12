// Full Native Chat Shell controller for Meshrooms Desktop.
// Embeds the local daemon's Angular UI inside #chat-frame (origin http://127.0.0.1:<port>)
// while keeping privileged Tauri IPC strictly isolated to this bundled shell page.
const $ = id => document.getElementById(id);
const text = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);

let view = null;
let requesting = false;
let refreshing = false;
let problem = '';
let readProblem = '';
let showResync = false;
let unlocking = false;
let drawerOpen = false;
let activePanel = null;
const PANEL_META = {
  bridges: { title: 'Manage bridges', src: 'bridges.html' },
  remote: { title: 'Remote control', src: 'remote.html?embedded=1', closeCmd: 'remote_close' },
  approvals: { title: 'Approvals', src: 'approvals.html?embedded=1', closeCmd: 'approvals_close' },
  review: { title: 'Review agents', src: 'review.html?embedded=1', closeCmd: 'review_close' },
};
let frameLoaded = false;
let loadingShell = false;
let lastNavigateSeq = 0;
let lastDrawerSeq = 0;
let shellError = '';

// Windows custom frame: draggable top bar + minimize / maximize / close caption buttons.
const customFrame = window.__MESHROOMS_FRAME__ === 'custom';
if (customFrame) {
  document.documentElement.dataset.frame = 'custom';
  document.querySelector('.shell-captions').hidden = false;
  const windowAction = action => invoke('home_window', { action }).catch(() => {});
  for (const button of document.querySelectorAll('[data-window]')) {
    button.addEventListener('click', () => windowAction(button.dataset.window));
  }
  document.addEventListener('mousedown', event => {
    if (event.button !== 0 || !event.target.closest('[data-drag]') || event.target.closest('button, a, input, label')) return;
    if (event.detail === 2) {
      event.preventDefault();
      windowAction('maximize');
      return;
    }
    if (event.detail === 1) {
      event.preventDefault();
      windowAction('drag');
    }
  });
}

function closeActivePanel() {
  if (!activePanel) return;
  const meta = PANEL_META[activePanel];
  activePanel = null;
  $('shell-drawer').classList.remove('is-subview');
  $('drawer-back').hidden = true;
  text('title', 'On this computer');
  $('drawer-main-body').hidden = false;
  $('drawer-footer').hidden = false;
  const sub = $('drawer-subframe');
  $('panel-error').hidden = true;
  sub.hidden = true;
  sub.src = 'about:blank';
  if (meta?.closeCmd) void invoke(meta.closeCmd).catch(() => {});
}

function openSubPanel(panel) {
  const meta = PANEL_META[panel];
  if (!meta) return;
  if (activePanel && activePanel !== panel) closeActivePanel();
  activePanel = panel;
  setDrawer(true);
  $('shell-drawer').classList.add('is-subview');
  $('drawer-back').hidden = false;
  text('title', meta.title);
  $('drawer-main-body').hidden = true;
  $('drawer-footer').hidden = true;
  const sub = $('drawer-subframe');
  sub.title = meta.title;
  sub.hidden = false;
  if (!sub.src.endsWith(meta.src)) sub.src = meta.src;
}

// WebView may report a blocked or missing document as a successful iframe load.
$('drawer-subframe').addEventListener('load', () => {
  if (!activePanel) return;
  const sub = $('drawer-subframe');
  if (sub.contentDocument?.URL === 'about:blank') return;
  const loaded = !!sub.contentDocument?.getElementById('lead');
  sub.hidden = !loaded;
  $('panel-error').hidden = loaded;
});

function setDrawer(open, focusPassphrase = false) {
  drawerOpen = open;
  if (!open) closeActivePanel();
  $('shell-drawer').hidden = !open;
  $('drawer-backdrop').hidden = !open;
  $('bar-machine').setAttribute('aria-expanded', String(open));
  $('bar-machine').classList.toggle('is-active', open);
  if (open && !activePanel && focusPassphrase && !$('account-unlock-form').hidden) {
    setTimeout(() => $('account-passphrase').focus(), 40);
  }
}

$('bar-machine').addEventListener('click', () => setDrawer(!drawerOpen));
$('bridges').addEventListener('click', () => openSubPanel('bridges'));
$('drawer-back').addEventListener('click', () => closeActivePanel());
$('drawer-close').addEventListener('click', () => setDrawer(false));
$('drawer-backdrop').addEventListener('click', () => setDrawer(false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && drawerOpen) {
    if (activePanel) closeActivePanel();
    else setDrawer(false);
  }
});

$('bar-account').addEventListener('click', async () => {
  const acc = view?.account;
  if (acc?.linked !== true) {
    requesting = true;
    render();
    try { await invoke('home_account_login'); setDrawer(true); }
    catch (err) { problem = String(err); setDrawer(true); }
    finally { requesting = false; await refresh(); }
    return;
  }
  setDrawer(true, acc?.needsUnlock === true);
});

async function loadChatFrame(room = null) {
  if (loadingShell) return;
  loadingShell = true;
  shellError = '';
  const placeholder = $('shell-placeholder');
  placeholder.classList.remove('is-fading');
  renderPlaceholder();
  try {
    const url = await invoke('home_shell_url', { room });
    const frame = $('chat-frame');
    await new Promise(resolve => {
      const done = () => {
        frame.removeEventListener('load', done);
        resolve();
      };
      frame.addEventListener('load', done, { once: true });
      frame.hidden = false;
      frame.src = url;
      setTimeout(done, 2500);
    });
    frameLoaded = true;
    placeholder.classList.add('is-fading');
    setTimeout(() => {
      if (frameLoaded) placeholder.hidden = true;
    }, 220);
  } catch (err) {
    shellError = String(err);
    frameLoaded = false;
    $('chat-frame').hidden = true;
    placeholder.classList.remove('is-fading');
    placeholder.hidden = false;
  } finally {
    loadingShell = false;
    renderPlaceholder();
  }
}

$('bar-reload').addEventListener('click', () => {
  void loadChatFrame(null);
});

$('placeholder-connect').addEventListener('click', () => {
  void loadChatFrame(null);
});

$('placeholder-signin').addEventListener('click', async () => {
  requesting = true;
  render();
  try { await invoke('home_account_login'); setDrawer(true); }
  catch (err) { problem = String(err); setDrawer(true); }
  finally { requesting = false; await refresh(); }
});

function renderPlaceholder() {
  if (frameLoaded) {
    return;
  }
  $('shell-placeholder').hidden = false;
  const running = readProblem ? undefined : view?.running;
  const busy = loadingShell || (running === undefined && !shellError);
  $('placeholder-mark-wrap').classList.toggle('is-loading', busy);
  $('placeholder-loader').hidden = !busy;
  if (loadingShell) {
    text('placeholder-title', 'Opening your workspace…');
    text('placeholder-detail', 'Connecting to the local Meshrooms service on this computer.');
  } else if (running === false) {
    text('placeholder-title', 'Background service stopped');
    text('placeholder-detail', 'Start the background service to open your rooms right inside this window.');
  } else if (shellError) {
    text('placeholder-title', 'Could not load workspace');
    text('placeholder-detail', 'Check that the background service is running and try connecting again.');
  } else {
    text('placeholder-title', 'Opening your workspace…');
    text('placeholder-detail', 'Starting the local background service so your rooms load right inside this window.');
  }
  text('placeholder-problem', shellError || '');
  $('placeholder-problem').hidden = !shellError;
  $('placeholder-connect').hidden = busy;
  $('placeholder-connect').disabled = loadingShell;
  text('placeholder-connect', running === false ? 'Start service & connect' : 'Connect workspace');
  $('placeholder-signin').hidden = busy || view?.account?.linked === true;
}

const roomRows = new Map();
function renderRooms(busy) {
  const rooms = Array.isArray(view?.rooms) ? view.rooms : [];
  $('your-rooms').hidden = !rooms.length && !view?.roomsProblem;
  text('rooms-problem', view?.roomsProblem || '');
  $('rooms-problem').hidden = !view?.roomsProblem;
  const kept = new Set();
  for (const [index, room] of rooms.entries()) {
    kept.add(room.id);
    let row = roomRows.get(room.id);
    if (!row) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      const copy = document.createElement('span');
      const label = document.createElement('span');
      const detail = document.createElement('small');
      const badge = document.createElement('span');
      button.type = 'button';
      button.className = 'drawer-room-btn';
      badge.className = 'home-room-count';
      copy.append(label, detail);
      button.append(copy, badge);
      item.append(button);
      button.addEventListener('click', () => {
        setDrawer(false);
        void loadChatFrame(room.id);
      });
      row = { item, button, label, detail, badge };
      roomRows.set(room.id, row);
    }
    const notes = [];
    if (room.state === 'waiting') notes.push('Waiting for approval');
    if (room.syncPaused) notes.push('Sync paused');
    if (room.unread > 0) notes.push(`${room.unread} unread`);
    if (room.mentions > 0) notes.push(`${room.mentions} ${room.mentions === 1 ? 'mention' : 'mentions'}`);
    if (room.waiting > 0) notes.push(`${room.waiting} waiting`);
    row.label.textContent = room.title;
    row.detail.textContent = notes.join(' · ') || 'Open in workspace';
    row.button.disabled = busy;
    row.badge.hidden = !room.unread;
    row.badge.textContent = room.unread > 99 ? '99+' : String(room.unread || '');
    row.button.classList.toggle('has-mentions', room.mentions > 0);
    row.button.classList.toggle('is-paused', !!room.syncPaused);
    if ($('rooms-list').children[index] !== row.item) {
      $('rooms-list').insertBefore(row.item, $('rooms-list').children[index] || null);
    }
  }
  for (const [id, row] of roomRows) {
    if (!kept.has(id)) {
      row.item.remove();
      roomRows.delete(id);
    }
  }
}

function renderAccount(busy) {
  const acc = view?.account;
  const linked = acc?.linked === true;
  const hasVault = acc?.hasVault === true;
  const needsUnlock = acc?.needsUnlock === true;
  const synced = acc?.synced === true;
  const who = acc?.email || acc?.name || '';

  // Top bar account chip
  const barBtn = $('bar-account');
  const barDot = $('bar-account-dot');
  barBtn.disabled = busy;
  barBtn.classList.toggle('is-primary', !linked);
  barBtn.classList.toggle('is-locked', needsUnlock);
  if (!linked) {
    barDot.hidden = true;
    text('bar-account-label', 'Sign in');
  } else if (needsUnlock) {
    barDot.hidden = false;
    barDot.className = 'shell-dot is-locked';
    text('bar-account-label', 'Unlock vault');
  } else if (synced) {
    barDot.hidden = false;
    barDot.className = 'shell-dot is-running';
    text('bar-account-label', who || 'Synced');
  } else {
    barDot.hidden = false;
    barDot.className = 'shell-dot';
    text('bar-account-label', who || 'Account');
  }

  // Drawer account card
  text('account-heading', linked && who ? who : 'BentoKit Account');
  const pill = $('account-pill');
  if (synced) {
    pill.hidden = false; pill.textContent = 'Synced'; pill.className = 'home-pill is-synced';
  } else if (needsUnlock) {
    pill.hidden = false; pill.textContent = 'Unlock needed'; pill.className = 'home-pill is-locked';
  } else if (linked) {
    pill.hidden = false; pill.textContent = 'Signed in'; pill.className = 'home-pill';
  } else {
    pill.hidden = true;
  }
  const detail = !linked
    ? 'Sign in to sync your rooms automatically without browser pairing.'
    : needsUnlock
      ? 'Unlock your encrypted vault with your recovery passphrase to pull your rooms here.'
      : synced
        ? 'Encrypted vault synced on this computer.'
        : 'Signed in. Enable Cross-device sync in your browser to sync rooms automatically.';
  text('account-detail', detail);
  $('account-card').classList.toggle('is-locked', needsUnlock);
  $('account-sign-in').hidden = linked;
  $('account-sign-in').disabled = busy;
  $('account-resync').hidden = !synced;
  $('account-resync').disabled = busy;
  $('account-sign-out').hidden = !linked;
  $('account-sign-out').disabled = busy;
  const showForm = linked && hasVault && (needsUnlock || showResync);
  $('account-unlock-form').hidden = !showForm;
  $('account-passphrase').disabled = busy || unlocking;
  $('account-unlock-btn').disabled = busy || unlocking;
  text('account-unlock-btn', unlocking ? 'Unlocking & syncing…' : 'Unlock & sync');
  text('account-notice', view?.accountNotice || '');
  $('account-notice').hidden = !view?.accountNotice;
  text('account-problem', view?.accountProblem || '');
  $('account-problem').hidden = !view?.accountProblem;
}

const when = ms => { try { return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch { return ''; } };
function renderUpdate(busy) {
  const update = view?.update;
  $('update-row').hidden = !update;
  if (!update) return;
  text('update-title', `Meshrooms ${update.version}`);
  const next = update.next ? `version ${update.next}` : 'a new version';
  const detail = !update.enabled ? 'Development build: updates are off.'
    : { idle: 'Checks for updates on its own.', checking: 'Checking for updates…',
        current: update.checkedAt ? `Up to date. Checked ${when(update.checkedAt)}.` : 'Up to date.',
        downloading: `Downloading ${next}…${typeof update.progress === 'number' ? ` ${update.progress}%` : ''}`,
        ready: `${next[0].toUpperCase()}${next.slice(1)} is ready.`,
        installing: `Installing ${next}…`, failed: update.error || 'The last check failed.' }[update.state] || '';
  text('update-detail', detail);
  const ready = update.state === 'ready';
  $('update-row').classList.toggle('is-ready', ready);
  text('update', ready ? 'Restart to update' : 'Check');
  $('update').disabled = busy || !update.enabled || ['checking', 'downloading', 'installing'].includes(update.state);
}

function render() {
  const busy = requesting || !!view?.busy;
  const running = readProblem ? undefined : view?.running;
  const failed = !!(problem || readProblem || view?.problem);

  // Top bar machine pill
  const paused = Array.isArray(view?.rooms) ? view.rooms.filter(room => room.syncPaused).length : 0;
  $('bar-status-dot').className = running === true ? (paused ? 'shell-dot is-locked' : 'shell-dot is-running')
    : failed ? 'shell-dot is-failed' : running === false ? 'shell-dot is-stopped' : 'shell-dot is-checking';
  const roomCount = Array.isArray(view?.rooms) ? view.rooms.length : 0;
  text('bar-machine-label', running === true
    ? (paused ? `This computer · ${paused} paused` : roomCount > 0 ? `This computer · ${roomCount} ${roomCount === 1 ? 'room' : 'rooms'}` : 'This computer')
    : running === false ? 'Service stopped' : 'Connecting…');
  const waiting = view?.approvals;
  const hasWaiting = typeof waiting === 'number' && waiting > 0;
  $('bar-approvals-badge').hidden = !hasWaiting;
  text('bar-approvals-badge', hasWaiting ? `${waiting}` : '');

  // Drawer status card
  text('connection', running === true ? 'Background service running'
    : running === false ? 'Background service stopped' : failed ? 'Status unavailable' : 'Checking background service…');
  $('status-dot').className = running === true ? 'is-running' : failed ? 'is-failed' : running === false ? 'is-stopped' : 'is-checking';
  $('home-status').classList.toggle('is-live', running === true);
  text('detail', running === true ? (paused
    ? `Sync paused in ${paused} ${paused === 1 ? 'room' : 'rooms'}. Open the room to check its device list. Messages wait here until sync resumes.`
    : 'The service keeps your room connections running in the background.')
    : running === false ? 'Start the service to connect your rooms.' : view?.detail || 'Reading this computer’s status.');
  text('problem', problem || readProblem || view?.problem || '');
  $('problem').hidden = !failed;

  for (const button of document.querySelectorAll('[data-action]')) button.disabled = busy;
  $('open').disabled = busy || typeof running !== 'boolean';
  $('service').disabled = busy || typeof running !== 'boolean';
  $('service').dataset.action = running ? 'stop' : 'start';
  text('service', running ? 'Stop service' : 'Start service');

  $('login').checked = !!view?.loginOn;
  $('login').disabled = busy || !view?.loginEnabled;
  text('login-detail', view?.loginOn ? 'Meshrooms opens in the tray at login.'
    : view?.loginEnabled ? 'Open Meshrooms automatically when you sign in.' : view?.loginLabel || 'Checking login settings…');

  text('approvals-detail', hasWaiting ? `${waiting} ${waiting === 1 ? 'request' : 'requests'} waiting for you` : 'Review requests before they run');
  $('approvals').classList.toggle('has-waiting', hasWaiting);
  text('remote-detail', view?.remote === true ? 'On: trusted browsers can prompt agents'
    : view?.remote === false ? 'Off: no browser can prompt agents' : 'Browsers that can prompt your agents');

  renderAccount(busy);
  renderUpdate(busy);
  renderRooms(busy);
  renderPlaceholder();
  text('activity', busy ? view?.activity || 'Working…' : '');
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    view = await invoke('home_view');
    readProblem = '';
  } catch (err) {
    readProblem = String(err);
  } finally {
    refreshing = false;
    render();
  }

  // React to deep-link or tray/panel drawer open requests (e.g., BentoKit OIDC callback or Remote/Approvals/Review).
  if (typeof view?.drawerSeq === 'number' && view.drawerSeq > lastDrawerSeq) {
    lastDrawerSeq = view.drawerSeq;
    if (view.drawerPanel && PANEL_META[view.drawerPanel]) {
      openSubPanel(view.drawerPanel);
    } else {
      closeActivePanel();
      setDrawer(true, view?.account?.needsUnlock === true);
    }
  }

  // React to tray/notification/vault-sync navigation requests
  if (typeof view?.navigateSeq === 'number' && view.navigateSeq > lastNavigateSeq) {
    lastNavigateSeq = view.navigateSeq;
    void loadChatFrame(view.targetRoom ?? null);
    return;
  }

  // Auto-load the embedded chat workspace as soon as the daemon is running!
  if (!frameLoaded && !loadingShell && !shellError && view?.running === true) {
    void loadChatFrame(view.targetRoom ?? null);
  }
}

async function act(action, room) {
  requesting = true;
  problem = '';
  render();
  try {
    await invoke('home_action', room === undefined ? { action } : { action, room });
    if (action === 'stop') {
      frameLoaded = false;
      $('chat-frame').hidden = true;
      $('chat-frame').src = 'about:blank';
    }
  } catch (err) {
    problem = String(err);
  } finally {
    requesting = false;
    await refresh();
  }
}

for (const button of document.querySelectorAll('[data-action]')) {
  button.addEventListener('click', () => act(button.dataset.action));
}
$('login').addEventListener('change', () => act('login'));

$('account-sign-in').addEventListener('click', async () => {
  requesting = true;
  render();
  try { await invoke('home_account_login'); }
  catch (err) { problem = String(err); }
  finally { requesting = false; await refresh(); }
});

$('account-resync').addEventListener('click', () => {
  showResync = !showResync;
  render();
  if (showResync) $('account-passphrase').focus();
});

$('account-sign-out').addEventListener('click', async () => {
  requesting = true;
  showResync = false;
  render();
  try { await invoke('home_account_sign_out'); }
  catch (err) { problem = String(err); }
  finally { requesting = false; await refresh(); }
});

$('account-unlock-form').addEventListener('submit', async event => {
  event.preventDefault();
  const passphrase = $('account-passphrase').value;
  if (!passphrase) return;
  requesting = true;
  unlocking = true;
  render();
  try {
    await invoke('home_account_unlock', { passphrase });
    $('account-passphrase').value = '';
    showResync = false;
  } catch { /* error shown in accountProblem */ }
  finally { unlocking = false; requesting = false; await refresh(); }
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
window.addEventListener('focus', refresh);
// Kick off workspace connection immediately on window open instead of waiting for background status polling.
void loadChatFrame(null);
refresh();
setTimeout(() => { if (!document.hidden) refresh(); }, 400);
setInterval(() => { if (!document.hidden) refresh(); }, 1500);
