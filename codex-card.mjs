import { action } from './actions.mjs';
import { describeCodexSettings, issueSettingsEditor, requestCodexSettings } from './codex-settings.mjs';
import { beginRunRead } from './attention.mjs';

const pendingStarts = new Map();
const activeStatuses = new Set(['starting', 'running', 'awaiting-input', 'unconfirmed']);

async function requestRun(endpoint, method, body, expectedSettings) {
  const headers = {};
  if (expectedSettings) headers['X-Codex-Settings'] = expectedSettings;
  if (body) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(endpoint, {
      method, headers, body, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(method === 'POST' ? 65000 : 10000),
    });
    if (method === 'GET' && !response.ok) return { status: response.status };
    const data = await response.json();
    return { status: response.status, data };
  } catch {
    return { status: 503, data: { error: 'Could not reach the Codex launcher. Check the run before retrying.' } };
  }
}

export function addCodexAction(details, element, issue, roadmap, reportRun, previousStatus) {
  const endpoint = new URL('/codex-runs', details.ownerDocument.location.href);
  endpoint.searchParams.set('roadmap', roadmap);
  const lookup = new URL(endpoint);
  lookup.searchParams.set('issue', issue);
  const [owner, repo, , number] = new URL(issue).pathname.slice(1).split('/');
  const target = owner + '/' + repo + '#' + number;
  const issueKey = issue.toLowerCase();

  const section = element('div', details);
  section.hidden = true;
  const actions = element('div', section, 'facts');
  const start = action(element('button', actions, '', 'Start with Codex'), 'start', 'launch-start');
  start.type = 'button';
  const inspectRun = action(element('button', actions, 'inspect-run', 'Check run'), 'refresh');
  inspectRun.hidden = true;
  inspectRun.onclick = () => inspect(true);
  const settingsEndpoint = new URL(lookup);
  settingsEndpoint.pathname = '/codex-issue-settings';
  const edit = action(element('button', actions, '', 'Issue settings'), 'settings');
  edit.type = 'button';
  const editor = issueSettingsEditor(section, element, settingsEndpoint, (message) => {
    editor.hide();
    start.hidden = edit.hidden = false;
    edit.focus();
    if (message) settingsStatus.textContent = message;
  });
  const settingsStatus = element('p', section);
  settingsStatus.setAttribute('aria-live', 'polite');
  const form = element('form', section, 'codex-form');
  form.hidden = true;
  element('p', form, '', 'Start Codex for ' + target + '?');
  const effective = element('p', form);
  element('p', form, '', 'Codex will have full access to host files and network without command approval prompts.');
  const controls = element('div', form, 'facts');
  const confirm = action(element('button', controls, '', 'Confirm start'), 'start', 'primary');
  confirm.type = 'submit';
  const check = action(element('button', controls, '', 'Check run'), 'refresh');
  check.type = 'button';
  const cancel = action(element('button', controls, '', 'Cancel'), 'cancel');
  cancel.type = 'button';
  const status = element('p', section);
  status.setAttribute('role', 'status');
  status.hidden = true;
  let poll;
  let revision = 0;
  let startedId;
  let displayed;
  let settingsRead;
  let expectedSettings;

  function show(text = '', run) {
    const chat = run?.chatTitle || run?.threadId;
    const reference = chat ? ' · Desktop chat: ' + chat : '';
    status.textContent = text + (run?.id ? ' · Run ' + run.id : '') + reference;
    status.hidden = !text;
  }

  function presentRun(run) {
    clearTimeout(poll);
    previousStatus = run?.status;
    displayed = run;
    const active = activeStatuses.has(run?.status);
    start.disabled = confirm.disabled = active;
    start.ariaBusy = String(run?.status === 'starting');
    confirm.ariaBusy = 'false';
    inspectRun.hidden = !active;
    const moveFocus = active && form.contains(details.ownerDocument.activeElement);
    if (active && !form.hidden) {
      form.hidden = true;
      start.hidden = edit.hidden = false;
    }
    const text = {
      starting: 'Codex is starting…',
      running: run?.id === startedId ? 'Codex started' : 'Codex is already running',
      'awaiting-input': 'Codex is waiting for input',
      completed: 'Codex turn finished · Check the chat for the outcome',
      interrupted: 'Codex turn interrupted',
      unconfirmed: run?.error || 'Codex turn status is unconfirmed.',
      failed: run?.error || 'Codex run failed.',
    }[run?.status];
    const limitation = run?.status === 'running' && run.inputSupported === false
      ? ' · Input detection unavailable. Check Desktop.' : '';
    show(run?.stale ? 'Run status stale · Refresh the board' : (text ?? '') + limitation, run);
    if (moveFocus) {
      status.tabIndex = -1;
      status.focus({ preventScroll: true });
    }
    if (active) poll = setTimeout(inspect, 3000);
  }

  async function inspect(requested = false) {
    if (!section.isConnected) return;
    clearTimeout(poll);
    const attempt = ++revision;
    const waiting = pendingStarts.get(issueKey);
    let failure;
    if (waiting) {
      section.hidden = false;
      start.disabled = confirm.disabled = true;
      start.ariaBusy = 'true';
      show('Codex is starting…');
      const result = await waiting;
      if (result.status !== 200 && result.status !== 202) failure = result.data;
      else previousStatus = result.data.status;
      if (!section.isConnected || attempt !== revision) return;
      start.ariaBusy = 'false';
    }
    const read = beginRunRead();
    const { status: code, data } = await requestRun(lookup, 'GET');
    if (!section.isConnected || attempt !== revision) return;
    if (code === 200) {
      const run = data.available ? data.run : null;
      if (!reportRun(run, read)) return;
      section.hidden = !data.available;
      const active = activeStatuses.has(run?.status);
      if (data.available && failure && !active && (!failure.id || failure.id !== run?.id)) {
        start.disabled = confirm.disabled = false;
        show(failure.error || 'Could not start Codex.', failure);
      } else {
        presentRun(run);
        if (requested && data.available && !run) show('No Codex run for this issue.');
      }
    } else if ((code >= 500 || code === 408 || code === 429) && activeStatuses.has(previousStatus)) {
      // An unavailable lookup cannot confirm a finish. Allow only a retry,
      // without reusing run identifiers or chat details from the last lookup.
      const run = { status: 'unconfirmed' };
      if (!reportRun(run, read)) return;
      section.hidden = false;
      presentRun(run);
    } else {
      if (!reportRun(null, read)) return;
      section.hidden = true;
      presentRun(null);
    }
  }

  async function loadSettings(editing) {
    const read = settingsRead = requestCodexSettings(null, settingsEndpoint);
    settingsStatus.textContent = 'Loading Codex settings…';
    try {
      const settings = await read;
      if (settingsRead !== read || !section.isConnected || section.hidden) return;
      settingsStatus.textContent = '';
      if (!editing && start.disabled) return;
      start.hidden = edit.hidden = true;
      if (editing) return editor.open(settings);
      effective.textContent = describeCodexSettings(settings.effective);
      expectedSettings = JSON.stringify([settings.effective.model, settings.effective.reasoningEffort]);
      form.hidden = false;
      confirm.focus();
    } catch (error) {
      if (settingsRead === read) settingsStatus.textContent = error.message;
    }
  }
  start.onclick = () => loadSettings(false);
  edit.onclick = () => loadSettings(true);
  cancel.addEventListener('click', () => {
    form.hidden = true;
    start.hidden = edit.hidden = false;
    start.focus();
  });
  check.addEventListener('click', () => inspect(true));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (confirm.disabled || pendingStarts.has(issueKey)) return;
    clearTimeout(poll);
    const attempt = ++revision;
    confirm.disabled = check.disabled = cancel.disabled = true;
    confirm.ariaBusy = 'true';
    show('Codex is starting…');
    const read = beginRunRead();
    const waiting = requestRun(endpoint, 'POST', JSON.stringify({ issue }), expectedSettings);
    pendingStarts.set(issueKey, waiting);
    const { status: code, data } = await waiting;
    pendingStarts.delete(issueKey);
    if (!section.isConnected || attempt !== revision) return;
    confirm.disabled = check.disabled = cancel.disabled = false;
    confirm.ariaBusy = 'false';
    if (data.id && !reportRun(data, read)) return inspect();
    if (code === 200 || code === 202) {
      if (code === 202) startedId = data.id;
      presentRun(data);
      form.hidden = true;
      start.hidden = edit.hidden = false;
    } else {
      displayed = data;
      show(data.error || 'Could not start Codex.', data);
    }
  });
  inspect();

  // A metadata-only snapshot can supersede even a terminal sheet lookup.
  // Apply it locally without feeding it back into the attention store.
  return (run, authorized) => {
    if (!section.isConnected) return;
    if (!authorized) {
      revision++;
      settingsRead = undefined;
      settingsStatus.textContent = '';
      editor.hide();
      edit.hidden = false;
      section.hidden = form.hidden = true;
      start.hidden = check.disabled = cancel.disabled = false;
      startedId = undefined;
      presentRun(null);
      return;
    }
    if (pendingStarts.has(issueKey)) return;
    if (!run && section.hidden) {
      // A board with no run cannot establish launch access for this issue.
      inspect();
      return;
    }
    revision++;
    section.hidden = false;
    if (run?.id && displayed?.id === run.id && displayed.status === run.status && !run.stale)
      run = { ...displayed, ...run };
    presentRun(run);
  };
}
