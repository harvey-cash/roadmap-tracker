const pendingStarts = new Map();

async function requestRun(endpoint, method, body) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(endpoint, {
      method, headers, body, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(method === 'POST' ? 65000 : 10000),
    });
    const data = await response.json();
    return { status: response.status, data };
  } catch {
    return { status: 503, data: { error: 'Could not reach the Codex launcher. Check the run before retrying.' } };
  }
}

export function addCodexAction(details, element, issue, roadmap, position) {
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
  const start = element('button', actions, 'close', 'Start with Codex');
  start.type = 'button';
  const form = element('form', section, 'codex-form');
  form.hidden = true;
  element('p', form, '', 'Start Codex for ' + target + '?');
  const controls = element('div', form, 'facts');
  const confirm = element('button', controls, 'close', 'Confirm start');
  confirm.type = 'submit';
  const check = element('button', controls, 'close', 'Check run');
  check.type = 'button';
  const cancel = element('button', controls, 'close', 'Cancel');
  cancel.type = 'button';
  const status = element('p', section);
  status.setAttribute('role', 'status');
  status.hidden = true;
  let poll;
  let revision = 0;
  let startedId;

  function show(text = '', id) {
    status.textContent = text + (id ? ' · Run ' + id : '');
    status.hidden = !text;
    position();
  }

  function presentRun(run) {
    const active = run?.status === 'starting' || run?.status === 'running';
    start.disabled = confirm.disabled = active;
    const moveFocus = active && form.contains(details.ownerDocument.activeElement);
    if (active) {
      form.hidden = true;
      start.hidden = false;
    }
    const text = {
      starting: 'Codex is starting…',
      running: run?.id === startedId ? 'Codex started' : 'Codex is already running',
      completed: 'Codex run completed',
      failed: run?.error || 'Codex run failed.',
    }[run?.status];
    show(text, run?.id);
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
      show('Codex is starting…');
      const result = await waiting;
      if (result.status !== 200 && result.status !== 202) failure = result.data;
      if (!section.isConnected || attempt !== revision) return;
    }
    const { status: code, data } = await requestRun(lookup, 'GET');
    if (!section.isConnected || attempt !== revision) return;
    if (code === 200) {
      section.hidden = !data.available;
      const run = data.run;
      const active = run?.status === 'starting' || run?.status === 'running';
      if (failure && !active && (!failure.id || failure.id !== run?.id)) {
        start.disabled = confirm.disabled = false;
        show(failure.error || 'Could not start Codex.', failure.id);
      } else {
        presentRun(run);
        if (requested && data.available && !run) show('No Codex run for this issue.');
      }
    } else {
      start.disabled = confirm.disabled = false;
      if (!section.hidden) show(data.error || 'Codex is unavailable.');
    }
  }

  start.addEventListener('click', () => {
    form.hidden = false;
    start.hidden = true;
    confirm.focus();
    position();
  });
  cancel.addEventListener('click', () => {
    form.hidden = true;
    start.hidden = false;
    start.focus();
    position();
  });
  check.addEventListener('click', () => inspect(true));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (confirm.disabled || pendingStarts.has(issueKey)) return;
    clearTimeout(poll);
    const attempt = ++revision;
    confirm.disabled = check.disabled = cancel.disabled = true;
    show('Codex is starting…');
    const waiting = requestRun(endpoint, 'POST', JSON.stringify({ issue }));
    pendingStarts.set(issueKey, waiting);
    const { status: code, data } = await waiting;
    pendingStarts.delete(issueKey);
    if (!section.isConnected || attempt !== revision) return;
    confirm.disabled = check.disabled = cancel.disabled = false;
    if (code === 200 || code === 202) {
      if (code === 202) startedId = data.id;
      presentRun(data);
      form.hidden = true;
      start.hidden = false;
      position();
    } else {
      show(data.error || 'Could not start Codex.', data.id);
    }
  });
  inspect();
}
