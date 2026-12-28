// A Codex operator credential is independent of GitHub sign-in and only lives in this page.
let operatorToken = '';
const pendingStarts = new Map();

async function requestRun(endpoint, method, body, tailscale) {
  const token = tailscale ? '' : operatorToken;
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(endpoint, {
      method, headers, body, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(method === 'POST' ? 65000 : 10000),
    });
    const data = await response.json();
    if (response.status === 403 && token && operatorToken === token) operatorToken = '';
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
  const field = element('label', form, 'codex-token', 'Codex operator token');
  const input = element('input', field);
  input.type = 'password';
  input.autocomplete = 'off';
  input.maxLength = 256;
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
  let tailscale = false;

  function show(text = '', id) {
    status.textContent = text + (id ? ' · Run ' + id : '');
    status.hidden = !text;
    field.hidden = tailscale || Boolean(operatorToken);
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
    const { status: code, data } = await requestRun(lookup, 'GET', undefined, tailscale);
    if (!section.isConnected || attempt !== revision) return;
    if (code === 200) {
      tailscale = data.authMode === 'tailscale';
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
      if (code === 403 && data.available) section.hidden = false;
      start.disabled = confirm.disabled = false;
      if (!section.hidden) show(data.error || 'Codex is unavailable.');
    }
  }

  function canRequest() {
    if (tailscale) return true;
    const value = input.value.trim();
    if (/^[A-Za-z0-9._~-]{32,256}$/.test(value)) {
      operatorToken = value;
      input.value = '';
    }
    if (operatorToken) return true;
    show('Enter the Codex operator token.');
    input.focus();
    return false;
  }

  start.addEventListener('click', () => {
    field.hidden = tailscale || Boolean(operatorToken);
    form.hidden = false;
    start.hidden = true;
    (field.hidden ? confirm : input).focus();
    position();
  });
  cancel.addEventListener('click', () => {
    input.value = '';
    form.hidden = true;
    start.hidden = false;
    start.focus();
    position();
  });
  check.addEventListener('click', () => {
    if (canRequest()) inspect(true);
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (confirm.disabled || pendingStarts.has(issueKey) || !canRequest()) return;
    clearTimeout(poll);
    const attempt = ++revision;
    confirm.disabled = check.disabled = cancel.disabled = true;
    show('Codex is starting…');
    const waiting = requestRun(endpoint, 'POST', JSON.stringify({ issue }), tailscale);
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
