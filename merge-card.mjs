import { action, addIcon, svg } from './actions.mjs';

const mergePath = '/pull-request-merges';
const changed = new Set([
  'stale_head', 'stale_base', 'not_ready', 'checks_not_green', 'merge_blocked', 'merge_outcome_unknown', 'unsupported_base',
  'github_merge_forbidden',
]);

async function requestMerge(path, target) {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
    return { ok: response.ok, data: await response.json() };
  } catch {
    return { ok: false, data: { error: 'Could not confirm the GitHub result. Check the pull request before trying again.' } };
  }
}

function createMergeResults() {
  const status = document.getElementById('merge-status');
  const open = document.getElementById('open-merges');
  const dialog = document.getElementById('merge-results');
  const history = document.getElementById('merge-history');
  const queue = [];
  const completed = new Set(['Deleted.', 'Already deleted.', 'Removed.', 'Already absent.', 'Archived.', 'Already archived.']);
  open.addEventListener('click', () => dialog.showModal());
  document.getElementById('close-merges').addEventListener('click', () => dialog.close());

  return function showResult(label, data) {
    const result = document.createElement('section');
    const message = document.createElement('p');
    const outcome = data.status === 'already_merged' ? ' was already merged.' : ' merged.';
    message.textContent = label + outcome;
    const details = document.createElement('div');
    details.setAttribute('aria-live', 'polite');
    result.append(message, details);
    history.prepend(result);
    open.hidden = false;

    const toast = document.createElement('button');
    toast.type = 'button';
    toast.setAttribute('aria-haspopup', 'dialog');
    toast.title = 'View merge results and cleanup';
    addIcon(toast, 'done');
    const summary = document.createElement('span');
    summary.textContent = label.slice(label.lastIndexOf('PR #')) + outcome;
    const note = document.createElement('small');
    summary.append(note);
    toast.append(summary);
    const ring = svg('svg', toast, { width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': 'true' });
    svg('circle', ring, { cx: 10, cy: 10, r: 8, pathLength: 1 });
    toast.addEventListener('click', () => {
      dialog.showModal();
      result.scrollIntoView({ block: 'nearest' });
    });
    // Only the visible result runs its countdown, including during bursts.
    toast.addEventListener('animationend', (event) => {
      if (event.target !== toast) return;
      queue.shift();
      status.replaceChildren(...queue.slice(0, 1));
    });
    queue.push(toast);

    function showCleanup({ cleanup, cleanupId }) {
      details.replaceChildren();
      if (!cleanup) return;
      const list = document.createElement('ul');
      for (const [name, outcome] of [['Remote branch', cleanup.branch], ['Worktree', cleanup.worktree], ['Codex chat', cleanup.chat]]) {
        const item = document.createElement('li');
        item.textContent = name + ' · ' + outcome;
        if (!completed.has(outcome)) item.className = 'warning';
        list.append(item);
      }
      details.append(list);
      const attention = cleanupId || list.querySelector('.warning');
      note.textContent = attention ? 'Check cleanup' : '';
      result.classList.toggle('check-cleanup', Boolean(attention));
      if (!cleanupId) return;
      const retry = document.createElement('button');
      const warning = document.createElement('span');
      retry.type = 'button';
      retry.textContent = 'Retry cleanup';
      action(retry, 'refresh', 'destructive');
      retry.addEventListener('click', async () => {
        retry.disabled = true;
        retry.ariaBusy = 'true';
        warning.textContent = ' Retrying…';
        const response = await requestMerge(mergePath + '/cleanup', { cleanupId });
        retry.ariaBusy = 'false';
        if (response.ok && response.data.cleanup) showCleanup(response.data);
        else {
          warning.dataset.tone = 'failure';
          warning.textContent = ' ' + (response.data.error || 'Could not confirm cleanup.');
          retry.disabled = false;
        }
      });
      details.append(retry, warning);
    }
    showCleanup(data);
    if (queue.length === 1) status.append(toast);
  };
}

export function createMergeActions(refresh, requestSettings, checkAuth) {
  const dialog = document.getElementById('merge-dialog');
  const form = document.getElementById('merge-form');
  const pullLink = document.getElementById('merge-pull');
  const base = document.getElementById('merge-base');
  const head = document.getElementById('merge-head');
  const method = document.getElementById('merge-method');
  const cleanup = document.getElementById('merge-cleanup');
  const error = document.getElementById('merge-error');
  const submit = document.getElementById('confirm-merge');
  const cancel = document.getElementById('cancel-merge');
  const showResult = createMergeResults();
  action(submit, 'merge', 'primary');
  action(cancel, 'cancel');
  const merged = new Set();
  let selection;
  let busy = false;

  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  async function open(trigger, target, methods, label) {
    selection = { trigger, target, label };
    pullLink.href = target.pullRequest;
    pullLink.textContent = label;
    base.textContent = target.base;
    head.textContent = target.head;
    method.replaceChildren(...methods.map((value) => new Option(value, value)));
    error.textContent = '';
    cleanup.checked = false;
    submit.disabled = cleanup.disabled = true;
    submit.ariaBusy = 'true';
    dialog.showModal();
    dialog.addEventListener('close', () => {
      if (!trigger.isConnected) document.getElementById('detail-link')?.focus({ preventScroll: true });
    }, { once: true });
    const current = selection;
    const settings = await requestSettings().catch(() => null);
    if (current !== selection || !dialog.open) return;
    if (!settings) error.textContent = 'Could not load settings. Cleanup defaults to off.';
    cleanup.checked = settings?.cleanupAfterMerge === true;
    submit.ariaBusy = 'false';
    submit.disabled = cleanup.disabled = false;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selection || busy || submit.disabled) return;
    busy = submit.disabled = cancel.disabled = cleanup.disabled = method.disabled = true;
    error.textContent = '';
    submit.ariaBusy = 'true';
    submit.lastChild.textContent = 'Merging…';
    const { trigger, target, label } = selection;
    const { ok, data } = await requestMerge(mergePath, { ...target, mergeMethod: method.value, cleanup: cleanup.checked });
    busy = cancel.disabled = cleanup.disabled = method.disabled = false;
    submit.ariaBusy = 'false';
    submit.lastChild.textContent = 'Confirm merge';
    if (ok && ['merged', 'already_merged'].includes(data.status)) {
      const identity = target.pullRequest.toLowerCase();
      merged.add(identity);
      for (const action of document.querySelectorAll('[data-merge-pull]'))
        if (action.dataset.mergePull === identity) action.remove();
      dialog.close();
      showResult(label, data);
      refresh();
    } else {
      error.textContent = data.error || 'GitHub did not confirm the merge.';
      const needsRefresh = changed.has(data.code) || !data.code;
      submit.disabled = needsRefresh || ['unauthorized', 'github_session_rejected'].includes(data.code);
      if (submit.disabled) trigger.remove();
      if (needsRefresh) refresh();
      error.focus({ preventScroll: true });
    }
  });

  // Check one candidate at a time. Changing cards stops checks for former details.
  return async function addActions(candidates, roadmap, issue, element, position) {
    for (const { row, pull } of candidates) {
      if (!row.isConnected) return;
      if (pull.stage !== 'In review' || pull.ci !== 'SUCCESS' || !pull.head || !pull.base) continue;
      const pullRequest = new URL(pull.path, 'https://github.com').href;
      const identity = pullRequest.toLowerCase();
      if (merged.has(identity)) continue;
      const target = { roadmap, issue, pullRequest, head: pull.head, base: pull.base };
      const progress = element('span', row, '', 'Checking merge…');
      const preview = () => requestMerge(mergePath + '/preview', target);
      let { ok, data } = await preview();
      if (!row.isConnected) return;
      const access = data?.code === 'unauthorized' ? await checkAuth() : null;
      // A transient authorization or GitHub read failure can clear on a second
      // lookup. Only repeat the read-only preview, never a merge submission.
      if (row.isConnected && !ok && (access?.authorized || access?.unavailable ||
          data?.code === 'github_unavailable' || !data?.code)) {
        progress.textContent = 'Retrying merge check…';
        ({ ok, data } = await preview());
      }
      progress.remove();
      if (!row.isConnected) return;
      if (merged.has(identity)) continue;
      if (!ok || data?.pullRequest?.toLowerCase() !== identity ||
          data.head !== target.head || data.base !== target.base || !data.methods?.length) {
        if (data?.code === 'disabled') continue;
        const message = element('span', row, 'warning', data?.error || 'Could not verify merge readiness.');
        if (data?.code === 'unauthorized') {
          message.textContent = access?.unavailable || access?.authorized
            ? 'Could not verify GitHub access. Try again.'
            : 'Check GitHub sign-in and repository access in Settings.';
        }
        const retry = action(element('button', row, '', 'Retry merge check'), 'refresh');
        retry.type = 'button';
        retry.onclick = () => {
          message.remove();
          retry.remove();
          addActions([{ row, pull }], roadmap, issue, element, position);
        };
        position();
        continue;
      }
      const label = new URL(pullRequest).pathname.slice(1).replace('/pull/', ' PR #');
      const button = action(element('button', row, '', 'Merge PR'), 'merge');
      button.type = 'button';
      button.dataset.mergePull = identity;
      button.setAttribute('aria-label', 'Merge PR · ' + label);
      button.addEventListener('click', () => open(button, target, data.methods, label));
      position();
    }
  };
}
