const byId = (id) => document.getElementById(id);

function add(parent, tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  parent.append(node);
  return node;
}

export function createRoadmapChat(refresh) {
  const toggle = byId('chat-toggle');
  const panel = byId('planner');
  const history = byId('chat-history');
  const progress = byId('chat-progress');
  const input = byId('chat-input');
  const workflow = byId('chat-workflow');
  const send = byId('chat-send');
  const form = byId('chat-form');
  const mobile = matchMedia('(max-width: 880px)');
  const drafts = new Map();
  const submitted = new Map();
  const publishing = new Set();
  let target;
  let revision = 0;
  let timer;
  let state;
  let busy = false;

  function link(parent, number) {
    const anchor = add(parent, 'a', '#' + number);
    anchor.href = target.replace(/\d+$/, number);
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  }

  function button(parent, label, action) {
    const control = add(parent, 'button', label);
    control.onclick = action;
    return control;
  }

  function updateControls() {
    const partial = state?.plan?.drafts.some((issue) => issue.creating || issue.number);
    const disabled = !state || busy || state.pending || partial;
    send.disabled = disabled || !input.value.trim();
    workflow.disabled = disabled;
    input.disabled = !!partial;
    for (const control of history.querySelectorAll('button')) control.disabled = busy || !state;
  }

  function draw() {
    history.replaceChildren();
    progress.replaceChildren();
    if (!state.messages.length)
      add(history, 'p', 'Discuss an idea, review a plan, then approve new issues and dependencies.', 'chat-muted');
    for (const entry of state.messages) {
      const row = add(history, 'article', '', entry.message ? 'chat-user' : 'chat-answer');
      add(row, 'b', entry.message ? 'You' : 'Codex');
      add(row, 'p', entry.message || entry.reply);
      for (const number of entry.links ?? []) link(row, number);
    }
    if (state.notice) add(history, 'small', state.notice, 'chat-muted');
    if (state.plan) {
      const plan = add(history, 'section', '', 'chat-plan');
      add(plan, 'h3', 'Proposed issues');
      for (const [index, issue] of state.plan.drafts.entries()) {
        const item = add(plan, 'article', '');
        add(item, 'b', 'P' + (index + 1) + ' · ' + issue.title);
        add(item, 'p', issue.body);
        if (issue.blockedBy.length) add(item, 'small', 'Blocked by ' + issue.blockedBy.join(', '));
        if (issue.number) {
          link(item, issue.number);
          add(item, 'small', issue.linked ? 'Linked' : 'Created · links pending');
        } else if (issue.creating) add(item, 'small', 'Creation unconfirmed');
      }
      const id = state.plan.id;
      const approve = button(plan, state.error ? 'Retry publication' : 'Approve & publish to GitHub',
        () => request({ approve: id }));
      approve.className = 'chat-primary';
      button(plan, 'Set aside', () => request({ abandon: true }));
    }
    if (state.error) add(progress, 'p', state.error, 'warning');
    if (state.resumeFailed) {
      add(progress, 'p', 'Could not resume this conversation. Try sending again or start fresh.', 'warning');
      button(progress, 'Start fresh', () => request({ fresh: true }));
    }
    if (state.pending) {
      add(progress, 'p', state.stalled ? 'Still waiting for Codex.' : 'Codex is planning…');
      if (state.stalled) {
        button(progress, 'Reconnect', () => request());
        button(progress, 'Leave turn and start fresh', () => request({ abandon: true }));
      }
    }
    const plan = history.querySelector('.chat-plan');
    history.scrollTop = plan ? plan.offsetTop : history.scrollHeight;
  }

  async function request(action) {
    if (busy || !panel.open || (action && !state)) return;
    if (action?.message) submitted.set(target, { message: action.message, version: state.version });
    if (action?.approve) publishing.add(target);
    busy = true;
    clearTimeout(timer);
    updateControls();
    const current = revision;
    const endpoint = new URL('/roadmap-chat', location.href);
    endpoint.searchParams.set('roadmap', target);
    if (!state?.pending || action)
      progress.textContent = action?.approve ? 'Publishing…' : action?.message ? 'Sending…' : 'Connecting…';
    try {
      const response = await fetch(endpoint, {
        signal: AbortSignal.timeout(60000),
        ...(action && {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...action, version: state.version }),
        }),
      });
      const data = await response.json();
      if (current !== revision) return;
      if (!response.ok || !Array.isArray(data.messages)) {
        progress.textContent = data.error || 'Chat unavailable.';
        if (response.status === 403 && !action?.approve) history.replaceChildren();
        if (response.status !== 403 || !action?.approve) state = null;
        else publishing.delete(target);
        button(progress, 'Reconnect', () => request());
        return;
      }
      // A response may have been lost after the server saved the turn.
      const sent = submitted.get(target);
      if (sent && data.version > sent.version && input.value.trim() === sent.message &&
          data.messages.some((entry) => entry.message === sent.message)) input.value = '';
      submitted.delete(target);
      const changed = !state?.pending || state.version !== data.version || state?.stalled || data.stalled;
      state = data;
      if (changed) draw();
      if (state.pending && !state.stalled) timer = setTimeout(() => request(), 1800);
      if (publishing.delete(target)) refresh();
    } catch {
      if (current !== revision) return;
      state = null;
      progress.textContent = 'Connection lost. Reconnect to check the last action.';
      button(progress, 'Reconnect', () => request());
    } finally {
      if (current === revision) {
        busy = false;
        updateControls();
      }
    }
  }

  function reset() {
    if (target) drafts.set(target, { message: input.value, workflow: workflow.value });
    revision++;
    clearTimeout(timer);
    state = null;
    busy = false;
    history.replaceChildren();
    progress.replaceChildren();
  }

  function collapse() {
    reset();
    panel.close();
    toggle.setAttribute('aria-expanded', 'false');
    toggle.focus({ preventScroll: true });
  }

  function show() {
    if (mobile.matches) panel.showModal();
    else panel.show();
    toggle.setAttribute('aria-expanded', 'true');
    input.focus({ preventScroll: true });
  }

  mobile.addEventListener('change', () => {
    if (!panel.open) return;
    panel.close();
    show();
  });
  toggle.onclick = () => {
    if (panel.open) return collapse();
    show();
    request();
  };
  byId('chat-collapse').onclick = collapse;
  panel.addEventListener('cancel', (event) => {
    event.preventDefault();
    collapse();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      collapse();
    } else if (event.key === 'Enter' && event.target === input && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  input.oninput = updateControls;
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!send.disabled) request({ message: input.value.trim(), workflow: workflow.value });
  };

  return {
    select(url, available) {
      if (url !== target) {
        reset();
        target = url;
        const draft = drafts.get(url);
        workflow.value = draft?.workflow || 'manage-roadmap';
        input.value = draft?.message || '';
        byId('chat-target').textContent = url ? new URL(url).pathname.slice(1).replace('/issues/', ' #') : '';
        updateControls();
      }
      toggle.hidden = !url || !available;
      if (!url || available === false) {
        if (panel.open) collapse();
      } else if (panel.open && !state && !busy && !progress.textContent && available) request();
    },
  };
}
