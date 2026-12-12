// Only the bundled parent invokes IPC. Treat names, titles and diagnostic strings as plain text.
const $ = id => document.getElementById(id);
const invoke = (action, id, link) => window.parent.__TAURI__.core.invoke('home_bridges', { action, id, ...(link ? { link } : {}) });
const group = row => row.issue ? 'blocked' : row.managed ? 'managed' : 'ready';
const eligible = row => group(row) === 'ready';
const titles = { ready: 'Ready to manage', managed: 'Managed here', blocked: 'Needs attention' };
let view, busy = false, pending;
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
function render() {
  $('problem').textContent = view.problem || '';
  $('problem').hidden = !view.problem;
  $('settings').hidden = !view.preview;
  if (!view.preview) { $('lead').textContent = 'Bridge list unavailable'; return; }
  const rows = view.bridges, ready = rows.filter(eligible), blocked = rows.filter(r => r.issue).length;
  $('lead').textContent = rows.length + (rows.length === 1 ? ' bridge' : ' bridges') + ' · ' +
    rows.filter(r => r.managed).length + ' managed · ' + blocked + (blocked === 1 ? ' needs attention' : ' need attention');
  $('automatic').checked = view.auto;
  $('attention').hidden = !blocked;
  $('attention').textContent = 'Needs attention (' + blocked + ')';
  $('all').hidden = !ready.length;
  $('all').textContent = 'Review ' + ready.length + (ready.length === 1 ? ' verified bridge' : ' verified bridges');
  filter();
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
  if (document.hidden || busy || pending || !view?.preview || view.problem) return;
  const original = view;
  try {
    const next = await invoke('list');
    if (busy || pending || view !== original || !next.preview || next.problem || JSON.stringify(next) === JSON.stringify(view)) return;
    if ($('results').querySelector('details[open], :focus')) return;
    view = next;
    render();
  } catch { /* A manual refresh reports service failures without discarding a review. */ }
}
setInterval(recheck, 30000);
document.addEventListener('visibilitychange', recheck);
function ask(action, row) {
  if (busy) return;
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
$('refresh').addEventListener('click', () => load());
$('search').addEventListener('input', filter);
$('filter').addEventListener('change', filter);
void load();
