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
      signal: AbortSignal.timeout(30000),
    });
    return { ok: response.ok, data: await response.json() };
  } catch {
    return { ok: false, data: { error: 'Could not confirm the GitHub result. Check the pull request before trying again.' } };
  }
}

export function createMergeActions(refresh) {
  const dialog = document.getElementById('merge-dialog');
  const form = document.getElementById('merge-form');
  const pullLink = document.getElementById('merge-pull');
  const base = document.getElementById('merge-base');
  const head = document.getElementById('merge-head');
  const method = document.getElementById('merge-method');
  const error = document.getElementById('merge-error');
  const submit = document.getElementById('confirm-merge');
  const cancel = document.getElementById('cancel-merge');
  const status = document.getElementById('merge-status');
  const merged = new Set();
  let selection;
  let busy = false;

  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  function open(trigger, target, methods, label) {
    selection = { trigger, target, label };
    pullLink.href = target.pullRequest;
    pullLink.textContent = label;
    base.textContent = target.base;
    head.textContent = target.head;
    method.replaceChildren(...methods.map((value) => new Option(value, value)));
    error.textContent = '';
    status.hidden = true;
    submit.disabled = false;
    dialog.showModal();
    dialog.addEventListener('close', () => {
      if (!trigger.isConnected) document.getElementById('detail-link')?.focus({ preventScroll: true });
    }, { once: true });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selection || busy || submit.disabled) return;
    busy = submit.disabled = cancel.disabled = method.disabled = true;
    error.textContent = '';
    submit.textContent = 'Merging…';
    const { trigger, target, label } = selection;
    const { ok, data } = await requestMerge(mergePath, { ...target, mergeMethod: method.value });
    busy = cancel.disabled = method.disabled = false;
    submit.textContent = 'Confirm merge';
    if (ok && ['merged', 'already_merged'].includes(data.status)) {
      const identity = target.pullRequest.toLowerCase();
      merged.add(identity);
      for (const action of document.querySelectorAll('[data-merge-pull]'))
        if (action.dataset.mergePull === identity) action.remove();
      dialog.close();
      status.hidden = false;
      status.textContent = label + (data.status === 'already_merged' ? ' was already merged.' : ' merged.');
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
      const { ok, data } = await requestMerge(mergePath + '/preview', target);
      if (!row.isConnected) return;
      if (merged.has(identity)) continue;
      if (!ok) {
        if (changed.has(data?.code)) {
          element('span', row, 'warning', data.error);
          position();
        }
        continue;
      }
      if (data?.pullRequest?.toLowerCase() !== pullRequest.toLowerCase() ||
          data.head !== target.head || data.base !== target.base || !data.methods?.length) continue;
      const label = new URL(pullRequest).pathname.slice(1).replace('/pull/', ' PR #');
      const button = element('button', row, 'close', 'Merge PR');
      button.type = 'button';
      button.dataset.mergePull = identity;
      button.setAttribute('aria-label', 'Merge PR · ' + label);
      button.addEventListener('click', () => open(button, target, data.methods, label));
      position();
    }
  };
}
