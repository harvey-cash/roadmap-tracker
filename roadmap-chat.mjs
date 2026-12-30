const byId = (id) => document.getElementById(id);

function add(parent, tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  parent.append(node);
  return node;
}

export function createRoadmapChat() {
  const toggle = byId('chat-toggle');
  const panel = byId('planner');
  const history = byId('chat-history');
  const progress = byId('chat-progress');
  const input = byId('chat-input');
  const send = byId('chat-send');
  const form = byId('chat-form');
  const mobile = matchMedia('(max-width: 880px)');
  const drafts = new Map();
  const submitted = new Map();
  let target;
  let revision = 0;
  let timer;
  let state;
  let busy = false;

  function button(parent, label, action) {
    const control = add(parent, 'button', label);
    control.onclick = action;
    return control;
  }

  function updateControls() {
    send.disabled = !state || busy || state.pending || state.resumeFailed || !input.value.trim();
  }

  function draw() {
    history.replaceChildren();
    progress.replaceChildren();
    for (const entry of state.messages) {
      const row = add(history, 'article', '', entry.message ? 'chat-user' : 'chat-answer');
      add(row, 'b', entry.message ? 'You' : 'Codex');
      add(row, 'p', entry.message || entry.reply);
    }
    if (state.error) add(progress, 'p', state.error, 'warning');
    if (state.resumeFailed) {
      add(progress, 'p', 'Could not load this conversation.', 'warning');
      button(progress, 'Reconnect', () => request());
      button(progress, 'Start fresh', () => request({ fresh: true }));
    }
    if (state.pending) add(progress, 'p', 'Codex is working…');
    history.scrollTop = history.scrollHeight;
  }

  async function request(action) {
    if (busy || !panel.open || (action && !state)) return;
    if (action?.message) submitted.set(target, { message: action.message, version: state.version });
    busy = true;
    clearTimeout(timer);
    updateControls();
    const current = revision;
    const endpoint = new URL('/roadmap-chat', location.href);
    endpoint.searchParams.set('roadmap', target);
    if (!state?.pending || action)
      progress.textContent = action?.message ? 'Sending…' : 'Connecting…';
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
        if (response.status === 403) history.replaceChildren();
        state = null;
        button(progress, 'Reconnect', () => request());
        return;
      }
      // A response may have been lost after the server saved the turn.
      const sent = submitted.get(target);
      if (sent && data.version !== sent.version && input.value === sent.message &&
          data.messages.some((entry) => entry.message === sent.message)) input.value = '';
      submitted.delete(target);
      const changed = !state?.pending || !data.pending || state.messages.length !== data.messages.length;
      state = data;
      if (changed) draw();
      if (state.pending) timer = setTimeout(() => request(), 1800);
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
    if (target) drafts.set(target, input.value);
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
    if (!send.disabled) request({ message: input.value });
  };

  return {
    select(url, available) {
      if (url !== target) {
        reset();
        target = url;
        input.value = drafts.get(url) || '';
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
