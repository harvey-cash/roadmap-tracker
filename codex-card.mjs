import { action, addIcon } from './actions.mjs';
import { issueSettingsEditor, requestCodexSettings } from './codex-settings.mjs';
import { beginRunRead } from './attention.mjs';

const pending = new Map();
const activeStatuses = new Set(['starting', 'running', 'awaiting-input', 'unconfirmed']);

async function requestRun(endpoint, body) {
  try {
    const response = await fetch(endpoint, {
      method: body ? 'POST' : 'GET', credentials: 'omit', redirect: 'error',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(body ? 65000 : 10000),
    });
    if (!body && !response.ok) return { status: response.status };
    const data = await response.json();
    return { status: response.status, data };
  } catch {
    return { status: 503, data: { error: 'Could not reach the Codex launcher.' } };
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
  const launch = element('div', actions, 'launch-controls');
  const start = action(element('button', launch, '', 'Start with Codex'), 'start', 'launch-start');
  const shield = element('span', launch, 'access-shield');
  shield.tabIndex = 0;
  shield.setAttribute('role', 'img');
  shield.setAttribute('aria-label', 'Full access');
  addIcon(shield, 'shield');
  element('span', shield, '', 'Full access').setAttribute('role', 'tooltip');
  const stop = action(element('button', actions, '', 'Stop'), 'stop', 'destructive');
  stop.hidden = true;
  const dialog = element('dialog', section, 'tracker-dialog');
  element('h2', dialog, '', 'Stop Codex?').id = 'stop-codex-title';
  dialog.setAttribute('aria-labelledby', 'stop-codex-title');
  element('p', dialog, '', 'Interrupt the current turn for ' + target + '? The chat and worktree will be kept.');
  const controls = element('div', dialog, 'facts');
  const cancel = action(element('button', controls, '', 'Cancel'), 'cancel');
  const confirm = action(element('button', controls, '', 'Stop'), 'stop', 'destructive');
  const settingsEndpoint = new URL(lookup);
  settingsEndpoint.pathname = '/codex-issue-settings';
  const edit = action(element('button', actions, 'settings', 'Issue settings'), 'settings');
  const editor = issueSettingsEditor(section, element, settingsEndpoint, (message) => {
    editor.hide();
    launch.hidden = edit.hidden = false;
    edit.focus();
    if (message) settingsStatus.textContent = message;
  });
  const settingsStatus = element('p', section);
  settingsStatus.setAttribute('aria-live', 'polite');
  const status = element('p', section);
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  status.hidden = true;
  let poll;
  let revision = 0;
  let startedId;
  let displayed;
  let selected;
  let settingsRead;
  let stopNotice;

  function show(text = '', run) {
    const chat = run?.chatTitle || run?.threadId;
    const reference = chat ? ' · Desktop chat: ' + chat : '';
    status.textContent = text + (run?.id ? ' · Run ' + run.id : '') + reference;
    status.hidden = !text;
  }

  function sameTurn(run) {
    return selected && run?.id === selected.id && run.threadId === selected.threadId &&
      run.turnId === selected.turnId && ['running', 'awaiting-input'].includes(run.status);
  }

  function presentRun(run) {
    clearTimeout(poll);
    previousStatus = run?.status;
    displayed = run;
    const active = activeStatuses.has(run?.status);
    start.disabled = active;
    start.ariaBusy = String(run?.status === 'starting');
    stop.disabled = false;
    stop.ariaBusy = 'false';
    stop.hidden = !(run?.id && run.threadId && run.turnId && ['running', 'awaiting-input'].includes(run.status));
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
    // A failed lookup has no run ID and cannot resolve a pending Stop error.
    if (!active || (run.id && run.id !== stopNotice?.id)) stopNotice = undefined;
    const message = (text ?? '') + limitation + (run?.stale ? ' · Board status stale' : '');
    show(stopNotice ? stopNotice.message + ' · ' + message : message, run);
    if (dialog.open && !sameTurn(run)) {
      dialog.close();
      (status.hidden ? edit : status).focus();
    }
    if (active) poll = setTimeout(inspect, 3000);
  }

  async function inspect() {
    if (!section.isConnected) return;
    clearTimeout(poll);
    const attempt = ++revision;
    const waiting = pending.get(issueKey);
    let failure;
    if (waiting) {
      section.hidden = false;
      start.disabled = true;
      start.ariaBusy = String(!waiting.stop);
      stop.disabled = true;
      stop.ariaBusy = String(Boolean(waiting.stop));
      previousStatus = 'unconfirmed';
      show(waiting.stop ? 'Stopping Codex…' : 'Codex is starting…');
      const { status: code, data } = await waiting.result;
      if (!section.isConnected || attempt !== revision) return;
      if (waiting.stop) {
        stopNotice = { id: waiting.stop.id, message: data?.error || 'Stop requested' };
      } else if ((code === 200 || code === 202) && data?.id && data.status) {
        if (code === 202) startedId = data.id;
        if (reportRun(data, waiting.read)) return presentRun(data);
      } else {
        failure = data?.error || 'Could not confirm the Codex launch.';
      }
    }
    const read = beginRunRead();
    const { status: code, data } = await requestRun(lookup);
    if (!section.isConnected || attempt !== revision) return;
    if (code === 200 && data) {
      const run = data.available ? data.run : null;
      if (!reportRun(run, read)) return;
      section.hidden = !data.available;
      presentRun(run);
      if (data.available && failure && !activeStatuses.has(run?.status) && failure !== run?.error) {
        // A lost launch response can be followed by a newly finished turn.
        // Keep its outcome and chat, but don't attribute an older run to a retry.
        if (run?.id && run.id !== waiting.previousId) status.prepend(failure + ' · ');
        else show(failure);
      }
    } else if (code >= 500 || code === 408 || code === 429) {
      // Retry even the first lookup after reload. Never enable a second launch
      // while the outcome of a request is unknown.
      if (activeStatuses.has(previousStatus)) {
        const run = { status: 'unconfirmed' };
        if (!reportRun(run, read)) return;
        section.hidden = false;
        presentRun(run);
      } else {
        poll = setTimeout(inspect, 3000);
      }
    } else {
      if (!reportRun(null, read)) return;
      section.hidden = true;
      presentRun(null);
    }
  }

  edit.onclick = async () => {
    const read = settingsRead = requestCodexSettings(null, settingsEndpoint);
    settingsStatus.textContent = 'Loading Codex settings…';
    try {
      const settings = await read;
      if (settingsRead !== read || !section.isConnected || section.hidden) return;
      settingsStatus.textContent = '';
      launch.hidden = edit.hidden = true;
      editor.open(settings);
    } catch (error) {
      if (settingsRead === read) settingsStatus.textContent = error.message;
    }
  };

  function submit(turn) {
    if (!section.isConnected || pending.has(issueKey)) return;
    const url = new URL(endpoint);
    if (turn) url.pathname += '/stop';
    const result = requestRun(url, { issue, ...turn }).finally(() => pending.delete(issueKey));
    pending.set(issueKey, { result, stop: turn, previousId: displayed?.id, read: beginRunRead() });
    inspect();
    status.focus({ preventScroll: true });
  }
  start.onclick = () => {
    if (!start.disabled) submit();
  };
  stop.onclick = () => {
    const { id, threadId, turnId } = displayed;
    selected = { id, threadId, turnId };
    dialog.showModal();
    cancel.focus();
  };
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => {
    if (!stop.hidden && !stop.disabled) stop.focus();
  };
  confirm.onclick = () => {
    if (!dialog.open || !sameTurn(displayed)) return;
    dialog.close();
    submit(selected);
  };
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
      edit.hidden = launch.hidden = false;
      section.hidden = true;
      startedId = undefined;
      presentRun(null);
      return;
    }
    if (pending.has(issueKey)) return;
    if (!run && section.hidden) {
      // A board with no run cannot establish launch access for this issue.
      inspect();
      return;
    }
    revision++;
    section.hidden = false;
    if (run?.id && displayed?.id === run.id) {
      // Summaries omit immutable chat and turn identifiers, even while the
      // tracked turn transitions between running and waiting for input.
      const { threadId, turnId, chatTitle } = displayed;
      run = { threadId, turnId, chatTitle, ...run };
    }
    presentRun(run);
  };
}
