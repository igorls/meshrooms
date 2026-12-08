// The enrolment window (desktop/src-tauri/src/control.rs): a browser asking to control this computer's agents. It shows the
// address the link names as its main fact, what letting the browser in means, and the app's own code for the person to
// type in their browser; then it takes the five words the browser shows, then the choices (which harnesses remote
// prompts may reach) before Let this browser in. Trust (sending prompts) isn't offered here: it is the Remote control
// window's, later. Next and Let this browser in wait ARMING_MS after their step shows, and again after the window comes
// back into focus, so a click or key meant for another window can't press them. It never receives the words or the
// secret: the app checks what is typed. Everything from the app is shown as text, never as markup.
const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);
const $ = id => document.getElementById(id);
/** How long a confirming button waits (links.rs ARMING, the Approvals window's SETTLE_MS). */
const ARMING_MS = 1500;
let focused = false, stage = '', shownHarnesses = '', shownId, shownStep = '', matched = false;
/** When Next and Let this browser in may be pressed. */
let armedAt = 0, armTimer;

function text(title, lead) { $('title').textContent = title; $('lead').textContent = lead; }

/** The buttons wait `ms` from now (never less than they already wait), then the window shows them ready. */
function arm(ms) {
  armedAt = Math.max(armedAt, Date.now() + ms);
  clearTimeout(armTimer);
  armTimer = setTimeout(buttons, armedAt - Date.now() + 10);
  buttons();
}
const armed = () => Date.now() >= armedAt;
function buttons() {
  $('next').disabled = !(matched && armed());
  $('enrol').disabled = !armed() || $('enrol').dataset.sent === 'yes';
}

/** The harness choices, built once per policy read so the person's ticks aren't undone by the next refresh. */
function harnesses(view) {
  const key = JSON.stringify(view.harnesses || []) + view.policyKnown;
  if (key === shownHarnesses) return;
  shownHarnesses = key;
  const box = $('harnesses');
  box.replaceChildren(...(view.harnesses || []).map(h => {
    const label = document.createElement('label'), input = document.createElement('input');
    label.className = 'check';
    input.type = 'checkbox'; input.value = h.harness; input.checked = !!h.allowed;
    label.append(input, ` ${h.label}${h.detected ? '' : ' (not found on this computer)'}`);
    return label;
  }));
  $('harnesses-box').hidden = !view.policyKnown;
  $('harnesses-note').textContent = view.policyKnown
    ? (view.enabled ? 'Remote control is on here. Untick them all to turn it off.' : 'Remote control is off here. Tick a harness to turn it on.')
    : '';
}

function render(view) {
  stage = view.stage;
  // Another browser's enrolment: nothing typed or ticked for the last one carries over.
  if (view.id !== shownId) {
    shownId = view.id;
    shownHarnesses = '';
    $('enrol').dataset.sent = '';
    $('words').value = '';
    $('problem').textContent = '';
    $('after-problem').textContent = '';
    matched = false;
    focused = false;
  }
  // A step newly shown (the words, the choices once read): its button waits again, at least as long as the app says.
  const step = `${view.id}:${view.stage}:${view.read === true}`;
  if (step !== shownStep) { shownStep = step; arm(Math.max(ARMING_MS, Number(view.armingMs) || 0)); }
  $('origin').textContent = view.origin || '';
  $('code').textContent = view.code || '';
  $('ask').hidden = view.stage !== 'asking';
  $('review').hidden = !(view.stage === 'reviewing' && view.read === true);
  $('after').hidden = ['asking', 'reviewing', 'sending'].includes(view.stage);
  $('after-problem').textContent = view.problem || '';
  buttons();
  if (view.stage === 'asking') {
    text('Let a browser control the agents on this computer?',
      `A browser at this address, calling itself “${view.name}”, asks to be let in. It would see the agent sessions on this computer and, once you trust it, send them prompts.`);
    if (!focused) { focused = true; $('words').focus(); }
    return;
  }
  if (view.stage === 'reviewing') {
    if (view.read !== true) { text('The words match', 'Reading this computer’s remote control settings…'); return; }
    harnesses(view);
    text('Let this browser in?', view.policyKnown
      ? `The words match. Choose what ${view.name} may reach here. You can change this, trust it, or remove it in this app’s Remote control window at any time.`
      : `The words match. This computer’s remote control settings couldn’t be read, so they stay as they are.`);
    return;
  }
  if (view.stage === 'sending') text('Letting the browser in…', `Adding ${view.name} to this computer.`);
  else if (view.stage === 'done') text('Done', `${view.name} can reach this computer now. To let it send prompts, mark it trusted in this app’s Remote control window.`);
  else if (view.stage === 'failed') text('The browser wasn’t let in', '');
  else if (view.stage === 'expired') text('This expired', 'Start again from your browser.');
  else text('Nothing is waiting', 'Start from Meshrooms in your browser.');
}

async function refresh() {
  try { render(await invoke('control_view')); } catch { /* The next refresh tries again. */ }
}
const reject = () => invoke('control_reject').catch(() => invoke('control_close'));

$('words').addEventListener('input', async () => {
  $('problem').textContent = '';
  // Not matched until the app answers for the words as typed now; an answer for earlier text is dropped.
  const typed = $('words').value;
  matched = false;
  buttons();
  let answer = false;
  try { answer = await invoke('control_check', { typed }) === true; } catch { answer = false; }
  if ($('words').value !== typed) return;
  matched = answer;
  buttons();
});
$('ask').addEventListener('submit', async event => {
  event.preventDefault();
  if (!armed() || !matched) return;
  $('next').disabled = true;
  try { await invoke('control_verify', { typed: $('words').value }); $('words').value = ''; matched = false; }
  catch (error) { $('problem').textContent = String(error); }
  refresh();
});
$('review').addEventListener('submit', async event => {
  event.preventDefault();
  if (!armed()) return;
  $('enrol').dataset.sent = 'yes';
  buttons();
  const allow = [...document.querySelectorAll('#harnesses input:checked')].map(input => input.value);
  try { await invoke('control_confirm', { allow }); } catch (error) { $('after-problem').textContent = String(error); $('enrol').dataset.sent = ''; buttons(); }
  refresh();
});
for (const id of ['reject', 'reject2']) $(id).addEventListener('click', reject);
$('close').addEventListener('click', () => (stage === 'sending' ? invoke('control_close') : reject()).catch(() => {}));
// Back in focus: the buttons wait again, so the click that brought the window forward can't press them.
window.addEventListener('focus', () => { arm(ARMING_MS); refresh(); });
refresh();
setInterval(refresh, 700);
