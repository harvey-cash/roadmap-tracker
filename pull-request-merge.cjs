const { parseIssueUrl, parseRepositoryUrl } = require('./roadmaps.cjs');
const { createCleanup } = require('./merge-cleanup.cjs');
const { definitions, unavailableMethod } = require('./settings.mjs');

const api = 'https://api.github.com';
const mergeMethods = new Map([
  ['merge', 'mergeCommitAllowed'],
  ['squash', 'squashMergeAllowed'],
  ['rebase', 'rebaseMergeAllowed'],
]);
const oid = /^[a-f0-9]{40}$/i;
const readinessQuery = `
  query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      nameWithOwner visibility defaultBranchRef { name }
      mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
      pullRequest(number: $number) {
        number title state isDraft headRefOid baseRefName baseRepository { nameWithOwner }
        headRefName headRepository { id nameWithOwner defaultBranchRef { name } }
        mergeable mergeStateStatus reviewDecision mergeCommit { oid }
        statusCheckRollup { state commit { oid } contexts(first: 1) { totalCount } }
        closingIssuesReferences(first: 100, after: $after) {
          nodes { number repository { nameWithOwner visibility }
            parent { number repository { nameWithOwner visibility } }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

function parseMergeRequest(body) {
  if (!body || typeof body.roadmap !== 'string' || typeof body.issue !== 'string' ||
      typeof body.pullRequest !== 'string' || typeof body.head !== 'string' || !oid.test(body.head))
    return null;
  const hasCleanup = Object.hasOwn(body, 'cleanup');
  const hasMethod = Object.hasOwn(body, 'mergeMethod');
  const hasBase = Object.hasOwn(body, 'base');
  if (Object.keys(body).length !== 4 + Number(hasCleanup) + Number(hasMethod) + Number(hasBase) ||
      (hasCleanup && typeof body.cleanup !== 'boolean') ||
      (hasMethod && !mergeMethods.has(body.mergeMethod)) ||
      (hasBase && (typeof body.base !== 'string' || !body.base || body.base.length > 255)))
    return null;
  const roadmap = parseIssueUrl(body.roadmap);
  const issue = parseIssueUrl(body.issue);
  const match = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pull\/([1-9]\d{0,9})\/?$/i.exec(body.pullRequest);
  const pull = match && parseRepositoryUrl(match[1]);
  if (!roadmap || !issue || !pull || Number(match[2]) > 2147483647) return null;
  const number = Number(match[2]);
  return {
    roadmap, issue, cleanup: body.cleanup === true,
    pull: { ...pull, number, url: pull.url + '/pull/' + number },
    head: body.head.toLowerCase(), base: body.base, mergeMethod: body.mergeMethod,
  };
}

function sameIssue(candidate, expected) {
  return candidate?.number === expected.number &&
    candidate.repository?.nameWithOwner?.toLowerCase() === expected.repository;
}

function failure(status, code, error) {
  return [status, { code, error }];
}

const unauthorized = () => failure(403, 'unauthorized', 'Sign in with a GitHub account authorized to merge in this repository.');
const unavailable = () => failure(503, 'github_unavailable', 'Could not verify the pull request on GitHub. Try again.');
const notLinked = () => failure(404, 'not_linked', 'This pull request does not close the selected issue on this roadmap.');
const staleHead = () => failure(409, 'stale_head', 'The pull request head has changed. Refresh the board before trying again.');
const unknownOutcome = () => failure(503, 'merge_outcome_unknown', 'GitHub did not confirm the merge. Refresh or retry to check its outcome.');

async function inspect(request, headers, { roadmap, issue, pull }, canShare, signal) {
  let after = null;
  for (let page = 0; page < 3; page++) {
    const response = await request(api + '/graphql', {
      method: 'POST', headers, redirect: 'error', signal,
      body: JSON.stringify({
        query: readinessQuery,
        variables: { owner: pull.owner, name: pull.name, number: pull.number, after },
      }),
    });
    if (!response.ok) return;
    const { data, errors } = await response.json();
    if (errors?.length || !data) return;
    const repository = data.repository;
    const candidate = repository?.pullRequest;
    if (repository?.nameWithOwner?.toLowerCase() !== pull.repository ||
        candidate?.number !== pull.number ||
        candidate.baseRepository?.nameWithOwner?.toLowerCase() !== pull.repository ||
        !canShare(repository)) return null;
    const { nodes, pageInfo } = candidate.closingIssuesReferences ?? {};
    if (!Array.isArray(nodes) || typeof pageInfo?.hasNextPage !== 'boolean') return;
    if (nodes.some((node) =>
      sameIssue(node, issue) && sameIssue(node.parent, roadmap) &&
      canShare(node.repository) && canShare(node.parent.repository))) return { repository, candidate };
    if (!pageInfo.hasNextPage) return null;
    if (typeof pageInfo.endCursor !== 'string' || !pageInfo.endCursor ||
        pageInfo.endCursor.length > 512 || pageInfo.endCursor === after) return;
    after = pageInfo.endCursor;
  }
}

function createPullRequestMerger(auth, request = fetch, getMethod = () => definitions.get('mergeMethod').initial) {
  const active = new Set();
  let checking = 0;

  const cleanup = createCleanup(auth, request, active);
  async function merge(req, targets, canShare = () => true, preview = false, launcher) {
    const { pull, head, base, mergeMethod } = targets;
    const authorization = await auth.authorizeMerge(req, pull.repository);
    if (!authorization) return unauthorized();
    if (active.has(pull.url))
      return failure(409, 'merge_in_progress', 'A merge for this pull request is already in progress.');
    if (preview ? checking >= 4 : active.size >= 4)
      return failure(503, 'merge_busy', 'The tracker is busy processing merges. Try again.');

    if (preview) checking++;
    else active.add(pull.url);
    try {
      const headers = {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + authorization.token,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2026-03-10',
      };
      const signal = AbortSignal.timeout(12000);
      const result = await inspect(request, headers, targets, canShare, signal).catch(() => undefined);
      if (!auth.isCurrentMergeSession(req, authorization)) return unauthorized();
      if (result === undefined) return unavailable();
      if (result === null) return notLinked();
      const { repository, candidate } = result;
      if (!repository.defaultBranchRef?.name || candidate.baseRefName !== repository.defaultBranchRef.name)
        return failure(409, 'unsupported_base', 'Only pull requests targeting the repository’s default branch can be merged here.');
      if (base && candidate.baseRefName !== base)
        return failure(409, 'stale_base', 'The target branch has changed. Refresh the board before trying again.');
      if (candidate.headRefOid !== head) return staleHead();
      const complete = (status, mergeCommit) => [
        200, { status, pullRequest: pull.url, head, mergeCommit },
      ];
      if (!preview && candidate.state === 'MERGED' && oid.test(candidate.mergeCommit?.oid ?? ''))
        return complete('already_merged', candidate.mergeCommit.oid);
      if (candidate.state !== 'OPEN' || candidate.isDraft !== false)
        return failure(409, 'not_ready', 'The pull request must be open and ready for review.');

      const rollup = candidate.statusCheckRollup;
      const checks = rollup?.contexts?.totalCount;
      if (rollup?.state !== 'SUCCESS' || rollup.commit?.oid !== head ||
          !Number.isInteger(checks) || checks < 1)
        return failure(409, 'checks_not_green', 'The current pull request head needs passing checks.');
      if (candidate.reviewDecision === 'REVIEW_REQUIRED')
        return failure(409, 'merge_blocked', 'GitHub requires approval before merging.');
      if (candidate.reviewDecision === 'CHANGES_REQUESTED')
        return failure(409, 'merge_blocked', 'GitHub reports requested changes that must be resolved before merging.');
      if (candidate.mergeable !== 'MERGEABLE' || candidate.mergeStateStatus !== 'CLEAN' ||
          ![null, 'APPROVED'].includes(candidate.reviewDecision))
        return failure(409, 'merge_blocked', 'GitHub reports that merge requirements are unmet. Check the pull request and branch rules.');
      const methods = [...mergeMethods.keys()].filter((name) => repository[mergeMethods.get(name)] === true);
      if (preview) return [200, { pullRequest: pull.url, title: candidate.title, head, base: candidate.baseRefName, methods }];

      // Settings may have changed while GitHub was checking readiness.
      const method = getMethod();
      if (!methods.includes(method)) return failure(409, 'merge_method_blocked', unavailableMethod(method));
      if (mergeMethod && mergeMethod !== method)
        return failure(409, 'merge_method_blocked', 'Merge method changed. Check Settings → Pull requests and reopen this dialog.');

      let success;
      try {
        const response = await request(api + '/repos/' + pull.repository + '/pulls/' + pull.number + '/merge', {
          method: 'PUT', headers, redirect: 'error', signal,
          body: JSON.stringify({ sha: head, merge_method: method }),
        });
        if (response.status === 409) return staleHead();
        if (response.status === 401)
          return failure(401, 'github_session_rejected', 'GitHub rejected the current session. Sign out of GitHub in the tracker and sign in again.');
        if (response.status === 403)
          return failure(403, 'github_merge_forbidden', 'GitHub refused this merge. Check the account and GitHub App repository permissions and the target branch rules.');
        if (response.status === 404 || response.status === 405 || response.status === 422)
          return failure(409, 'merge_blocked', 'GitHub rejected the merge. Refresh the pull request and check its branch rules.');
        if (!response.ok) return unknownOutcome();
        const { merged, sha } = await response.json();
        if (merged !== true || typeof sha !== 'string' || !oid.test(sha)) return unknownOutcome();
        success = complete('merged', sha);
      } catch {
        return unknownOutcome();
      }
      if (!targets.cleanup) return success;
      try {
        return await cleanup.start(req, authorization, launcher, targets, candidate, success[1]);
      } catch {
        const unknown = 'Could not confirm cleanup.';
        return [200, { ...success[1], cleanup: { branch: unknown, worktree: unknown, chat: unknown } }];
      }
    } finally {
      if (preview) checking--;
      else active.delete(pull.url);
    }
  }
  return { merge, retry: cleanup.retry };
}

module.exports = { createPullRequestMerger, parseMergeRequest };
