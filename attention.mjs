import { schedule } from './waves.mjs';

// Only retain the status from an authorized lookup. Never persist run details
// or infer a PR association from the timing of a turn.
const recentRuns = new Map();

export function noteRun(path, run) {
  const key = path.toLowerCase();
  const previous = recentRuns.get(key);
  clearTimeout(previous?.timer);
  const status = run?.status;
  if (status) {
    const timer = setTimeout(() => noteRun(path, null), 120000);
    recentRuns.set(key, { status, timer });
  } else {
    recentRuns.delete(key);
  }
  if (previous?.status === status) return false;
  window.dispatchEvent(new Event('attentionchange'));
  return true;
}

export function reviewPull(issue) {
  return issue.open.find((pr) => pr.stage === 'In review' && pr.ci === 'SUCCESS');
}

// The optional evidence argument also lets a future authorized #60 adapter
// supply confirmed outcomes. A completed turn alone says nothing about PRs.
export function attention(issue, evidence = recentRuns.get(issue.path?.toLowerCase())) {
  const reasons = [];
  const idle = { needs: false, ready: false, active: false, reasons };
  if (issue.cancelled || issue.closed)
    return { ...idle, label: issue.cancelled ? 'Cancelled' : 'Done' };

  const run = evidence?.stale ? undefined : evidence?.status;
  const running = run === 'starting' || run === 'running';
  if (issue.reviewRequired && !issue.waiting.length) reasons.push('Human review');
  if (run === 'awaiting-input') reasons.push('Input requested');
  if (run === 'failed') reasons.push('Run failed');
  if (run === 'completed') {
    if (evidence.outcome === 'no-pr' && !issue.open.length) reasons.push('Finished without a PR');
    if (issue.open.some((pr) => pr.path === evidence.pullPath && pr.head && pr.head === evidence.head &&
      ['FAILURE', 'ERROR'].includes(pr.ci))) reasons.push('Checks failed');
  }
  if (reviewPull(issue)) reasons.push('Checks passed');
  const needs = reasons.length > 0;
  if (issue.reviewRequired && issue.waiting.length) reasons.push('Human review');
  if (needs) return { ...idle, run, label: 'Needs you', needs };

  const pull = issue.open[0];
  if (pull) {
    let label = 'Checks unknown';
    if (pull.stage === 'Draft') label = 'Draft';
    else if (['EXPECTED', 'PENDING'].includes(pull.ci)) label = 'Checking';
    else if (['FAILURE', 'ERROR'].includes(pull.ci)) label = 'Checks failed';
    else if (pull.ci === 'No checks') label = 'No checks';
    return { ...idle, run, label, active: true };
  }
  if (run === 'unconfirmed') return { ...idle, run, label: 'Run unconfirmed' };
  if (running || issue.status === 'doing') return { ...idle, run, label: 'Active', active: true };
  // A merged PR can leave a reopened issue with a live approval hold.
  if (issue.status === 'done' && !issue.reviewRequired) return { ...idle, run, label: 'Done' };
  return { ...idle, run, label: issue.ready ? 'Ready' : 'Blocked', ready: issue.ready };
}

export function counts(snapshot, waveLimit) {
  const { byId } = schedule(snapshot.issues, snapshot.external, waveLimit, snapshot.waveHistory);
  const totals = { needs: 0, ready: 0, active: 0 };
  for (const issue of byId.values()) {
    const state = attention(issue);
    for (const key of Object.keys(totals)) if (state[key]) totals[key]++;
  }
  return totals;
}
