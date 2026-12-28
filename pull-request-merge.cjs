const { parseIssueUrl, parseRepositoryUrl } = require('./roadmaps.cjs');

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
        number state isDraft headRefOid baseRefName baseRepository { nameWithOwner }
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
  const hasMethod = Object.hasOwn(body, 'mergeMethod');
  if (Object.keys(body).length !== (hasMethod ? 5 : 4) ||
      (hasMethod && !mergeMethods.has(body.mergeMethod)))
    return null;
  const roadmap = parseIssueUrl(body.roadmap);
  const issue = parseIssueUrl(body.issue);
  const match = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pull\/([1-9]\d{0,9})\/?$/i.exec(body.pullRequest);
  const pull = match && parseRepositoryUrl(match[1]);
  if (!roadmap || !issue || !pull || Number(match[2]) > 2147483647) return null;
  const number = Number(match[2]);
  return {
    roadmap, issue,
    pull: { ...pull, number, url: pull.url + '/pull/' + number },
    head: body.head.toLowerCase(), mergeMethod: body.mergeMethod,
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

function createPullRequestMerger(auth, request = fetch) {
  const active = new Set();

  return async (req, targets, canShare = () => true) => {
    const { pull, head, mergeMethod } = targets;
    const authorization = await auth.authorizeMerge(req, pull.repository);
    if (!authorization) return unauthorized();
    if (active.has(pull.url))
      return failure(409, 'merge_in_progress', 'A merge for this pull request is already in progress.');
    if (active.size >= 4)
      return failure(503, 'merge_busy', 'The tracker is busy processing merges. Try again.');

    active.add(pull.url);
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
      if (candidate.headRefOid !== head) return staleHead();
      const complete = (status, mergeCommit) => [
        200, { status, pullRequest: pull.url, head, mergeCommit },
      ];
      if (candidate.state === 'MERGED' && oid.test(candidate.mergeCommit?.oid ?? ''))
        return complete('already_merged', candidate.mergeCommit.oid);
      if (candidate.state !== 'OPEN' || candidate.isDraft !== false)
        return failure(409, 'not_ready', 'The pull request must be open and ready for review.');

      const rollup = candidate.statusCheckRollup;
      const checks = rollup?.contexts?.totalCount;
      if (rollup?.state !== 'SUCCESS' || rollup.commit?.oid !== head ||
          !Number.isInteger(checks) || checks < 1)
        return failure(409, 'checks_not_green', 'The current pull request head needs passing checks.');
      if (candidate.mergeable !== 'MERGEABLE' || candidate.mergeStateStatus !== 'CLEAN' ||
          ![null, 'APPROVED'].includes(candidate.reviewDecision))
        return failure(409, 'merge_blocked', 'GitHub reports that merge requirements are unmet.');
      const method = mergeMethod ?? [...mergeMethods.keys()].find((name) => repository[mergeMethods.get(name)] === true);
      if (!method || repository[mergeMethods.get(method)] !== true)
        return failure(409, 'merge_blocked', 'The requested merge method is unavailable in this repository.');

      try {
        const response = await request(api + '/repos/' + pull.repository + '/pulls/' + pull.number + '/merge', {
          method: 'PUT', headers, redirect: 'error', signal,
          body: JSON.stringify({ sha: head, merge_method: method }),
        });
        if (response.status === 409) return staleHead();
        if (response.status === 401 || response.status === 403) return unauthorized();
        if (response.status === 404 || response.status === 405 || response.status === 422)
          return failure(409, 'merge_blocked', 'GitHub rejected the merge. Refresh the pull request and check its branch rules.');
        if (!response.ok) return unknownOutcome();
        const { merged, sha } = await response.json();
        return merged === true && typeof sha === 'string' && oid.test(sha)
          ? complete('merged', sha)
          : unknownOutcome();
      } catch {
        return unknownOutcome();
      }
    } finally {
      active.delete(pull.url);
    }
  };
}

module.exports = { createPullRequestMerger, parseMergeRequest };
