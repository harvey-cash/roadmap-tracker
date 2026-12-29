import { schedule } from './waves.mjs';

// A sheet lookup and several tabs can overlap. Order by request start,
// and don't regress a run to an older GitHub observation from another tab.
const recentRuns = new Map();
let revision = 0;
let revokedAt = 0;

export function beginRunRead() {
  return { order: ++revision, at: Date.now() };
}

function remember(path, run, read) {
  const key = path.toLowerCase();
  const previous = recentRuns.get(key);
  if (read.order < revokedAt || previous?.read.order > read.order) return;
  if (run?.id && previous?.id === run.id && previous.updatedAt === run.updatedAt &&
      previous.status === run.status && previous.observed > run.observed) {
    // The lookup is current, but a different board saw GitHub more recently.
    // Keep that evidence and its original expiry while advancing request order.
    previous.read = read;
    return false;
  }
  clearTimeout(previous?.timer);
  const remaining = (run?.freshFor ?? 120000) - (Date.now() - read.at);
  const { id, status, updatedAt, observed, stale, outcome, pullPath, head } = remaining > 0 && run ? run : {};
  // Retain a short-lived empty marker on removal to reject late responses.
  const entry = { id, status, updatedAt, observed, stale, outcome, pullPath, head, read };
  entry.timer = setTimeout(() => {
    if (!status) return recentRuns.delete(key);
    remember(key, null, entry.read);
    window.dispatchEvent(new Event('attentionchange'));
  }, status ? remaining : 65000);
  recentRuns.set(key, entry);
  return previous?.id !== id || previous?.status !== status || previous?.stale !== stale ||
    previous?.outcome !== outcome || previous?.pullPath !== pullPath || previous?.head !== head;
}

export function noteRun(path, run, read) {
  const changed = remember(path, run, read);
  if (changed) window.dispatchEvent(new Event('attentionchange'));
  return changed !== undefined;
}

export function noteRuns(roadmap, runs, read, hasSnapshot) {
  const summaries = new Map(runs?.map((run) => [run.issue, run]));
  const accepted = new Map();
  let changed = false;
  // Run access applies to the whole workspace. A cold or failed board read
  // cannot establish revocation. Ignore responses started before access loss.
  if (hasSnapshot && !Array.isArray(runs) && read.order > revokedAt) {
    revokedAt = read.order;
    for (const [path, entry] of recentRuns) {
      if (entry.read.order > revokedAt) continue;
      clearTimeout(entry.timer);
      recentRuns.delete(path);
      accepted.set(path, null);
      if (entry.status) changed = true;
    }
  }
  for (const issue of roadmap.issues) {
    const path = issue.path.toLowerCase();
    const run = summaries.get('https://github.com' + path);
    // Even an empty first read must supersede an older in-flight lookup.
    const result = remember(path, run, read);
    if (result === undefined) continue;
    accepted.set(path, recentRuns.get(path).status ? run : null);
    if (result) changed = true;
  }
  if (changed) window.dispatchEvent(new Event('attentionchange'));
  window.dispatchEvent(new CustomEvent('runsnapshot', { detail: { accepted, authorized: Array.isArray(runs) } }));
}

export function codexWorking(issue) {
  const run = recentRuns.get(issue.path.toLowerCase());
  return !issue.closed && !issue.cancelled && !run?.stale &&
    (run?.status === 'starting' || run?.status === 'running');
}

export function reviewPull(issue) {
  return issue.open.find((pr) => pr.stage === 'In review' && pr.ci === 'SUCCESS');
}

export function attention(issue, evidence = recentRuns.get(issue.path?.toLowerCase())) {
  const reasons = [];
  const idle = { needs: false, ready: false, active: false, reasons };
  if (issue.cancelled || issue.closed)
    return { ...idle, label: issue.cancelled ? 'Cancelled' : 'Done' };

  const run = evidence?.stale ? undefined : evidence?.status;
  const running = run === 'starting' || run === 'running';
  const linked = run === 'completed' && issue.open.find((pr) =>
    pr.path === evidence.pullPath && pr.head && pr.head === evidence.head);
  if (issue.reviewRequired && !issue.waiting.length) reasons.push('Human review');
  if (run === 'awaiting-input') reasons.push('Input requested');
  if (run === 'failed') reasons.push('Run failed');
  if (run === 'completed') {
    if (evidence.outcome === 'no-pr') reasons.push('Finished without a PR');
    if (linked && ['FAILURE', 'ERROR'].includes(linked.ci)) reasons.push('Checks failed');
  }
  const review = reviewPull(issue);
  if (review) reasons.push('Checks passed');
  const needs = reasons.length > 0;
  if (issue.reviewRequired && issue.waiting.length) reasons.push('Human review');
  if (needs) {
    const actions = [];
    if (run === 'awaiting-input') actions.push('Reply in Desktop');
    if (run === 'failed' || reasons.includes('Finished without a PR')) actions.push('Inspect the run in Desktop');
    if (reasons.includes('Checks failed')) actions.push('Inspect checks on PR #' + linked.number);
    if (review) actions.push('Review PR #' + review.number + ' for merge');
    return { ...idle, run, label: 'Needs you', needs, actions };
  }

  const pull = linked || issue.open[0];
  if (pull) {
    let label = 'Checks unknown';
    if (pull.stage === 'Draft') label = 'Draft';
    else if (['EXPECTED', 'PENDING'].includes(pull.ci)) label = 'Checking';
    else if (['FAILURE', 'ERROR'].includes(pull.ci)) label = 'Checks failed';
    else if (pull.ci === 'No checks') label = 'No checks';
    return { ...idle, run, label, active: true };
  }
  if (evidence?.stale) return { ...idle, label: 'Run status stale' };
  if (run === 'completed' && evidence.outcome === 'reconciling')
    return { ...idle, run, label: 'Checking for PR', active: true };
  if (run === 'completed' && evidence.outcome === 'unknown')
    return { ...idle, run, label: 'PR unconfirmed' };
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
