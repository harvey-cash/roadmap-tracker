const { parseIssueUrl } = require('./roadmaps.cjs');

// A turn can finish before the closing link becomes visible to GitHub.
// Only a successful board read begun after the grace period proves absence.
const graceMs = 90000;
const freshMs = 120000;

function summarizeRun(run, snapshot, warning, now = Date.now()) {
  const { issue, id, status, startedAt, updatedAt, inputSupported } = run;
  const observed = snapshot?.observed;
  const summary = { issue, id, status, startedAt, updatedAt, observed, inputSupported, outcome: status };
  summary.stale = Boolean(warning || !Number.isFinite(observed) || observed > now ||
    now - observed >= freshMs || !Number.isFinite(updatedAt));
  if (summary.stale) return { ...summary, outcome: 'stale' };
  summary.freshFor = freshMs - (now - observed);
  if (status !== 'completed') return summary;

  const pulls = snapshot.pulls?.get(issue);
  if (!pulls || !run.branch || !run.base) return { ...summary, outcome: 'unknown' };
  if (observed < updatedAt) return { ...summary, outcome: 'reconciling' };
  const { repository } = parseIssueUrl(issue);
  const matches = pulls.filter((pr) => pr.headRefName === run.branch &&
    pr.repository.nameWithOwner.toLowerCase() === repository && pr.baseRefName === run.base &&
    pr.headRepository?.nameWithOwner.toLowerCase() === repository);
  if (!matches.length) {
    if (pulls.some((pr) => pr.headRefName === run.branch))
      return { ...summary, outcome: 'unknown' };
    return { ...summary, outcome: observed - updatedAt >= graceMs ? 'no-pr' : 'reconciling' };
  }
  const open = matches.filter((pr) => pr.state === 'OPEN');
  if (!open.length) return { ...summary, outcome: 'closed-pr' };
  const [pr] = open;
  if (open.length !== 1 || !pr.headRefOid || pr.headRefOid !== pr.commits?.nodes[0]?.commit?.oid)
    return { ...summary, outcome: 'unknown' };
  return {
    ...summary, outcome: 'linked', head: pr.headRefOid,
    pullPath: '/' + pr.repository.nameWithOwner + '/pull/' + pr.number,
  };
}

module.exports = { summarizeRun };
