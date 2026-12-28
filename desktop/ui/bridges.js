// Only the bundled parent invokes IPC. Treat names, titles and diagnostic strings as plain text.
const $ = id => document.getElementById(id);
const invoke = (action, id, link, payload) => window.parent.__TAURI__.core.invoke('home_bridges', {
  action, id, ...(link ? { link } : {}), ...(payload !== undefined ? { payload } : {})
});
const group = row => row.issue ? 'blocked' : row.managed ? 'managed' : 'ready';
const eligible = row => group(row) === 'ready';
const titles = { ready: 'Ready to manage', managed: 'Managed here', blocked: 'Needs attention' };
const HERMES_STATES = {
  unbound: 'Not enabled',
  'awaiting-approval': 'Awaiting approval',
  starting: 'Starting',
  ready: 'Ready',
  paused: 'Paused',
  off: 'Off',
  error: 'Error'
};
const MENTION_LABELS = {
  handled: 'Mention handled',
  pending: 'Mention waiting for reply',
  'no-mentions': 'Listening · no mentions yet',
  'not-listening': 'Not listening'
};
let view, hermesView, busy = false, pending, hermesTarget;
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function actionButton(label, action, row) {
  const button = el('button', label);
  button.type = 'button';
  button.setAttribute('aria-label', label + ' ' + row.name + ' in ' + row.room);
  button.addEventListener('click', () => ask(action, row));
  return button;
}
function item(row, grouped = false) {
  const li = el('li'), info = el('div', '', 'info'), controls = el('div', '', 'controls');
  info.append(el('strong', row.name), el('span', ' · ' + (grouped ? row.device : row.room), 'room'));
  const state = row.tracked ? 'Supervised' : row.running ? 'Running separately' : 'Offline';
  info.append(el('small', [state, row.version, row.wakes && 'Wakes ' + row.wakes, row.pid ? 'PID ' + row.pid : row.device]
    .filter(Boolean).join(' · '), 'meta'));
  if (row.issue && !grouped) info.append(el('small', row.issue, 'attention'));
  else if (row.waiting) info.append(el('small', 'Update waiting · ' + row.waiting));
  else if (row.managed && !row.tracked) info.append(el('small', 'Waiting for the supervisor to attach.'));
  if (eligible(row)) controls.append(actionButton('Manage', 'manage', row));
  if (row.managed) {
    if (!row.issue && row.tracked) controls.append(actionButton('Restart', 'restart', row));
    controls.append(actionButton('Release', 'release', row));
  }
  li.append(info);
  if (controls.childElementCount) li.append(controls);
  return li;
}
const recoveryLabels = { renew: 'Open in browser', verify: 'Verify host', join: 'Join with link' };
function recoveryGroup(rows) {
  const row = rows[0], section = el('section', '', 'recovery');
  const header = el('div', '', 'line');
  header.append(el('strong', row.room), el('span', rows.length === 1 ? '1 bridge' : rows.length + ' bridges', 'room'));
  const details = el('details'), list = el('ul');
  list.append(...rows.map(r => item(r, true)));
  details.append(el('summary', 'Diagnostics'), list);
  const controls = el('div', '', 'line');
  controls.append(actionButton(recoveryLabels[row.recovery.kind], 'recover', row));
  section.append(header, el('p', row.issue), controls, details);
  return section;
}
function filter() {
  if (!view?.bridges) return;
  const query = $('search').value.trim().toLowerCase(), kind = $('filter').value;
  const results = $('results');
  results.replaceChildren();
  for (const [key, title] of Object.entries(titles)) {
    if (kind !== 'all' && key !== kind) continue;
    const rows = view.bridges.filter(r => group(r) === key && [r.name, r.room, r.device, r.pid].join(' ').toLowerCase().includes(query));
    if (!rows.length) continue;
    rows.sort((a, b) => a.room.localeCompare(b.room) || a.name.localeCompare(b.name));
    const list = el('ul'), recoveries = new Map();
    for (const row of rows) {
      const r = row.recovery;
      if (key !== 'blocked' || !r || !Object.hasOwn(recoveryLabels, r.kind)) {
        list.append(item(row));
        continue;
      }
      const groupId = [r.kind, r.origin, r.roomId].join('/');
      if (!recoveries.has(groupId)) recoveries.set(groupId, []);
      recoveries.get(groupId).push(row);
    }
    results.append(el('h3', title + ' · ' + rows.length));
    for (const affected of recoveries.values()) results.append(recoveryGroup(affected));
    if (list.childElementCount) results.append(list);
  }
  $('empty').hidden = !!results.childElementCount;
  $('empty').textContent = view.bridges.length ? 'No bridges match your filters.' : 'No agent bridges found on this computer.';
}
function renderHermes() {
  const section = $('hermes-section'), listEl = $('hermes-list');
  const agents = Array.isArray(hermesView?.agents) ? hermesView.agents : [];
  if (!agents.length) {
    section.hidden = true;
    listEl.replaceChildren();
    return;
  }
  section.hidden = false;
  const awaiting = agents.filter(a => a.state === 'awaiting-approval').length;
  const ready = agents.filter(a => a.state === 'ready').length;
  $('hermes-approvals').hidden = !awaiting && !(hermesView?.approvalsWaiting > 0);
  $('hermes-lead').textContent = ready + ' ready · ' + awaiting + ' awaiting approval · ' + agents.length + (agents.length === 1 ? ' Hermes agent' : ' Hermes agents');
  listEl.replaceChildren();
  for (const agent of agents) {
    const card = el('article', '', 'hermes-card');
    const head = el('div', '', 'hermes-head');
    const titleWrap = el('div', '', 'info');
    const nameEl = el('span', agent.name, 'hermes-name');
    const roomEl = el('span', ' · ' + (agent.roomTitle || ('Room ' + agent.roomId.slice(0, 8))), 'room');
    titleWrap.append(nameEl, roomEl);
    const badge = el('span', HERMES_STATES[agent.state] || agent.state, 'hermes-badge is-' + agent.state);
    head.append(titleWrap, badge);
    card.append(head);

    const metaParts = [];
    if (agent.bindingKind === 'new') metaParts.push('New room-only session');
    else if (agent.bindingKind === 'existing') metaParts.push('Existing session');
    if (agent.mention) {
      const label = MENTION_LABELS[agent.mention.status] || agent.mention.status;
      metaParts.push(agent.mention.handledCount > 0 ? label + ' (' + agent.mention.handledCount + ')' : label);
    }
    if (metaParts.length) card.append(el('small', metaParts.join(' · '), 'meta'));
    if (agent.error) card.append(el('small', agent.error, 'attention'));
    else if (agent.reason) card.append(el('small', agent.reason));

    const controls = el('div', '', 'controls hermes-controls');
    if (agent.state === 'awaiting-approval') {
      const btn = el('button', 'Open Approvals', 'primary');
      btn.type = 'button';
      btn.addEventListener('click', () => void openApprovals());
      controls.append(btn);
    } else if (agent.canBind) {
      const btn = el('button', 'Enable automatic replies', 'primary');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Enable automatic replies for ' + agent.name);
      btn.addEventListener('click', () => openHermesDialog(agent));
      controls.append(btn);
    }
    if (agent.canPause) {
      const btn = el('button', 'Pause');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Pause ' + agent.name);
      btn.addEventListener('click', () => void hermesControl(agent, 'pause'));
      controls.append(btn);
    }
    if (agent.canResume) {
      const btn = el('button', 'Resume');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Resume ' + agent.name);
      btn.addEventListener('click', () => void hermesControl(agent, 'resume'));
      controls.append(btn);
    }
    if (agent.canTurnOff) {
      const btn = el('button', 'Turn off');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Turn off ' + agent.name);
      btn.addEventListener('click', () => void hermesControl(agent, 'off'));
      controls.append(btn);
    }
    if (agent.roomState === 'connected') {
      const btn = el('button', 'Check mention');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Check mention for ' + agent.name);
      btn.addEventListener('click', () => void hermesControl(agent, 'check'));
      controls.append(btn);
    }
    if (controls.childElementCount) card.append(controls);
    listEl.append(card);
  }
}
function syncHermesDialog() {
  const existing = $('hermes-mode-existing').checked;
  $('hermes-existing-wrap').hidden = !existing;
  const sessions = Array.isArray(hermesView?.sessions?.sessions) ? hermesView.sessions.sessions : [];
  $('hermes-no-sessions').hidden = sessions.length > 0;
  $('hermes-session-select').hidden = sessions.length === 0;
  $('hermes-submit').disabled = existing && !sessions.length;
}
function openHermesDialog(agent) {
  if (busy) return;
  hermesTarget = agent;
  $('hermes-dialog-target').textContent = agent.name + ' · ' + (agent.roomTitle || ('Room ' + agent.roomId.slice(0, 8)));
  $('hermes-mode-new').checked = true;
  $('hermes-mode-existing').checked = false;
  const select = $('hermes-session-select');
  select.replaceChildren();
  const sessions = Array.isArray(hermesView?.sessions?.sessions) ? hermesView.sessions.sessions : [];
  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = (s.title || s.id) + (s.folder ? ' · ' + s.folder : '');
    select.append(opt);
  }
  syncHermesDialog();
  $('hermes-dialog').returnValue = '';
  $('hermes-dialog').showModal();
}
async function openApprovals() {
  try { await invoke('open-approvals'); }
  catch (error) { $('problem').textContent = String(error); $('problem').hidden = false; }
}
async function loadHermes() {
  try { hermesView = await invoke('hermes-list'); }
  catch { hermesView = undefined; }
  renderHermes();
}
async function hermesBind(agent, mode, sessionId) {
  if (busy) return;
  busy = true;
  $('notice').hidden = true;
  $('problem').hidden = true;
  try {
    const res = await invoke('hermes-bind', undefined, undefined, {
      roomId: agent.roomId, identityId: agent.identityId, mode, ...(mode === 'existing' ? { sessionId } : {})
    });
    if (Array.isArray(res?.agents)) hermesView = { ...(hermesView || {}), agents: res.agents };
    $('notice').textContent = 'Sent to Approvals. Review and confirm in the Approvals window to start automatic replies.';
    $('notice').hidden = false;
  } catch (error) {
    $('problem').textContent = String(error);
    $('problem').hidden = false;
  } finally {
    busy = false;
    renderHermes();
  }
}
async function hermesControl(agent, op) {
  if (busy) return;
  busy = true;
  $('notice').hidden = true;
  $('problem').hidden = true;
  try {
    const res = await invoke('hermes-control', undefined, undefined, { roomId: agent.roomId, identityId: agent.identityId, op });
    if (Array.isArray(res?.agents)) hermesView = { ...(hermesView || {}), agents: res.agents };
    if (op === 'check' && res?.mention) {
      $('notice').textContent = agent.name + ': ' + (MENTION_LABELS[res.mention.status] || res.mention.status) +
        (res.mention.handledCount > 0 ? ' (' + res.mention.handledCount + ' handled).' : '.');
      $('notice').hidden = false;
    } else if (op === 'pause') {
      $('notice').textContent = 'Paused automatic replies for ' + agent.name + '.';
      $('notice').hidden = false;
    } else if (op === 'resume') {
      $('notice').textContent = 'Resumed automatic replies for ' + agent.name + '.';
      $('notice').hidden = false;
    } else if (op === 'off') {
      $('notice').textContent = 'Turned off automatic replies for ' + agent.name + '.';
      $('notice').hidden = false;
    }
  } catch (error) {
    $('problem').textContent = String(error);
    $('problem').hidden = false;
  } finally {
    busy = false;
    renderHermes();
  }
}
function render() {
  $('problem').textContent = view.problem || '';
  $('problem').hidden = !view.problem;
  $('settings').hidden = !view.preview;
  if (!view.preview) { $('lead').textContent = 'Bridge list unavailable'; renderHermes(); return; }
  const rows = view.bridges, ready = rows.filter(eligible), blocked = rows.filter(r => r.issue).length;
  $('lead').textContent = rows.length + (rows.length === 1 ? ' bridge' : ' bridges') + ' · ' +
    rows.filter(r => r.managed).length + ' managed · ' + blocked + (blocked === 1 ? ' needs attention' : ' need attention');
  $('automatic').checked = view.auto;
  $('attention').hidden = !blocked;
  $('attention').textContent = 'Needs attention (' + blocked + ')';
  $('all').hidden = !ready.length;
  $('all').textContent = 'Review ' + ready.length + (ready.length === 1 ? ' verified bridge' : ' verified bridges');
  filter();
  renderHermes();
}
let followUp;
async function load(action = 'list', id, attempts = 3, link) {
  if (busy || $('confirm').open) return;
  clearTimeout(followUp);
  busy = true;
  $('refresh').disabled = true;
  $('settings').inert = true;
  $('notice').hidden = true;
  $('lead').textContent = action === 'list' ? 'Checking this computer…' : 'Applying change…';
  try {
    const response = await invoke(action, id, link);
    if (action === 'recover') {
      $('notice').textContent = response.notice;
      $('notice').hidden = false;
      view = await invoke('list');
    } else view = response;
    if (action === 'list') {
      try { hermesView = await invoke('hermes-list'); } catch { hermesView = undefined; }
    }
  } catch (error) {
    if (action === 'recover') view = { ...view, problem: String(error) };
    else view = { problem: /404|503/.test(String(error)) ? 'This background service needs an update. Restart it after updating Meshrooms.'
      : 'Couldn’t reach the bridge manager. Check the background service and refresh before trying again.' };
  } finally {
    busy = false;
    $('refresh').disabled = false;
    $('settings').inert = false;
    render();
    if (attempts && !view.problem && view.bridges?.some(r => r.managed && !r.tracked && (!r.running || !r.issue))) {
      followUp = setTimeout(() => load('list', undefined, attempts - 1), 4000);
    }
  }
}
// While this drawer is open, background adoption may clear an entire room.
// Preserve focus, scroll and expanded diagnostics when nothing changed.
async function recheck() {
  if (document.hidden || busy || pending || $('hermes-dialog').open || !view?.preview || view.problem) return;
  const original = view, originalHermes = hermesView;
  try {
    const [next, nextHermes] = await Promise.all([invoke('list'), invoke('hermes-list').catch(() => undefined)]);
    if (busy || pending || $('hermes-dialog').open || view !== original || !next.preview || next.problem) return;
    const bridgesSame = JSON.stringify(next) === JSON.stringify(view);
    const hermesSame = JSON.stringify(nextHermes) === JSON.stringify(originalHermes);
    if (bridgesSame && hermesSame) return;
    if (!bridgesSame && $('results').querySelector('details[open], :focus')) return;
    view = next;
    hermesView = nextHermes;
    render();
  } catch { /* A manual refresh reports service failures without discarding a review. */ }
}
setInterval(recheck, 30000);
document.addEventListener('visibilitychange', recheck);
function ask(action, row) {
  if (busy) return;
  $('notice').hidden = true;
  const rows = row ? [row] : action === 'manage-all' ? view.bridges.filter(eligible) : [];
  const kind = row?.recovery?.kind;
  const [title, description, button] = {
    recover: {
      renew: ['Open the hosted room?', 'Use the browser profile that hosts this room. Leave it online to renew the signed device list. No desktop credentials are sent.', 'Open in browser'],
      join: ['Join on this computer?', 'Check the room link first. Meshrooms will open the normal join flow for your personal device.', 'Continue'],
      verify: ['Verify the host?', 'The link must match the signed device list and your existing room membership. It cannot replace a trusted host.', 'Verify host']
    }[kind],
    'manage-all': ['Manage these bridges?', 'Only the listed connections will be added. Sessions, workspaces and wake settings stay in place.', 'Manage all'],
    manage: ['Manage this bridge?', 'The service will keep this connection running. Its session and wake settings stay in place.', 'Manage'],
    release: ['Release this bridge?', row?.registered ? 'Desktop controls will be removed. Existing CLI supervision continues.' :
      'Desktop supervision will end. The current bridge keeps running.', 'Release'],
    restart: ['Restart this bridge?', 'The connection will briefly go offline. A busy bridge will stay running. Wake settings are preserved.', 'Restart'],
    enable: ['Manage verified bridges automatically?', 'The service will include current and future bridges belonging to you. Released bridges are skipped.', 'Enable'],
    disable: ['Turn off automatic management?', 'Bridges you already manage stay managed.', 'Turn off']
  }[action];
  $('question').textContent = title;
  $('explain').textContent = description;
  $('accept').textContent = button;
  $('preview').replaceChildren(...rows.map(r => el('div', r.name + ' · ' + r.room + ' · ' + r.device)));
  if (action === 'recover') $('preview').replaceChildren(el('div', row.room + ' · ' + row.recovery.origin + '/r/' + row.recovery.roomId));
  $('room-proof').hidden = action !== 'recover' || kind === 'renew';
  $('room-link').value = '';
  $('accept').disabled = !$('room-proof').hidden;
  pending = { action, id: row?.id || view.preview };
  $('confirm').returnValue = '';
  $('confirm').showModal();
}
$('confirm').addEventListener('close', () => {
  const link = $('room-link').value.trim();
  $('room-link').value = '';
  if ($('confirm').returnValue === 'yes' && pending) void load(pending.action, pending.id, 3, link);
  pending = undefined;
});
$('room-link').addEventListener('input', () => { $('accept').disabled = !$('room-link').value.trim(); });
$('attention').addEventListener('click', () => {
  $('filter').value = 'blocked';
  $('search').value = '';
  filter();
  $('filter').focus();
});
$('logs').addEventListener('click', async () => {
  try { await window.parent.__TAURI__.core.invoke('home_action', { action: 'logs' }); }
  catch { $('problem').textContent = 'Could not open the service logs.'; $('problem').hidden = false; }
});
$('all').addEventListener('click', () => ask('manage-all'));
$('automatic').addEventListener('change', () => {
  $('automatic').checked = view.auto;
  ask(view.auto ? 'disable' : 'enable');
});
$('hermes-approvals').addEventListener('click', () => void openApprovals());
$('hermes-mode-new').addEventListener('change', syncHermesDialog);
$('hermes-mode-existing').addEventListener('change', syncHermesDialog);
$('hermes-dialog').addEventListener('close', () => {
  const target = hermesTarget;
  hermesTarget = undefined;
  if ($('hermes-dialog').returnValue === 'yes' && target) {
    const mode = $('hermes-mode-existing').checked ? 'existing' : 'new';
    const sessionId = $('hermes-session-select').value;
    void hermesBind(target, mode, sessionId);
  }
});
$('refresh').addEventListener('click', () => load());
$('search').addEventListener('input', filter);
$('filter').addEventListener('change', filter);
void load();
