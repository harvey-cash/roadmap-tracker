const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createReleaseAttribution } = require('./release-attribution.cjs');
const approvalLabel = 'human-review-required';
const limit = { children: 200, blockedBy: 100, labels: 100, closedByPullRequestsReferences: 100 };
const pageSize = 25;
const batchSize = 16;
const repositoryFields = 'nameWithOwner visibility';
const fields = 'id number title state stateReason repository{' + repositoryFields + '}';
const pullFields =
  'number state isDraft headRefOid headRefName headRepository{nameWithOwner} baseRefName repository{' + repositoryFields + '} baseRepository{' + repositoryFields +
  '} mergeCommit{oid} commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}';
const releaseReaders = new WeakMap();
const selection = {
  blockedBy: fields,
  labels: 'name',
  closedByPullRequestsReferences: pullFields,
  subIssues: 'id',
};

function connection(name, cursor) {
  const args = ['first:' + pageSize];
  if (cursor) args.push('after:' + JSON.stringify(cursor));
  if (name === 'closedByPullRequestsReferences') args.push('includeClosedPrs:true');
  return `${name}(${args.join(',')}){totalCount pageInfo{hasNextPage endCursor} nodes{${selection[name]}}}`;
}

function appendPage(acc, page, max) {
  if (
    !page ||
    !Number.isInteger(page.totalCount) ||
    !Array.isArray(page.nodes) ||
    !page.pageInfo ||
    page.nodes.some((node) => !node)
  )
    throw Error('Incomplete GitHub response');
  if (page.totalCount > max) throw Error('Roadmap exceeds tracker limit (' + max + ')');
  if (acc.total !== undefined && page.totalCount !== acc.total)
    throw Error('Roadmap changed during pagination');
  acc.total = page.totalCount;
  acc.nodes.push(...page.nodes);
  if (page.pageInfo.hasNextPage) {
    if (
      !page.nodes.length ||
      !page.pageInfo.endCursor ||
      acc.seen.has(page.pageInfo.endCursor) ||
      acc.nodes.length >= acc.total
    )
      throw Error('Incomplete GitHub pagination');
    acc.cursor = page.pageInfo.endCursor;
    acc.seen.add(acc.cursor);
  } else {
    if (acc.nodes.length !== acc.total) throw Error('Incomplete GitHub pagination');
    acc.cursor = null;
  }
}

function accumulator() {
  return { nodes: [], seen: new Set(), cursor: null };
}

function issueKey(issue, repository) {
  const repo = issue.repository.nameWithOwner;
  return repo.toLowerCase() === repository ? String(issue.number) : repo.toLowerCase() + '#' + issue.number;
}

function done(issue) {
  return issue.state === 'CLOSED' && issue.stateReason !== 'NOT_PLANNED';
}

function pullView(pull) {
  const commit = pull.commits?.nodes[0]?.commit;
  return {
    number: pull.number,
    path: '/' + pull.repository.nameWithOwner + '/pull/' + pull.number,
    head: pull.headRefOid,
    base: pull.baseRefName,
    stage: pull.isDraft ? 'Draft' : 'In review',
    ci: !pull.headRefOid || commit?.oid !== pull.headRefOid
      ? 'UNKNOWN' : commit?.statusCheckRollup?.state ?? 'No checks',
  };
}

function status(issue, labels, pulls) {
  pulls.sort((a, b) => b.number - a.number);
  const merged = pulls.find((p) => p.state === 'MERGED');
  const reviewRequired = issue.state !== 'CLOSED' && labels.includes(approvalLabel);
  const open = pulls.filter((p) => p.state === 'OPEN').map(pullView);
  if (merged || done(issue)) {
    return {
      status: 'done',
      reviewRequired,
      open,
      pull: merged && pullView(merged),
    };
  }
  if (open.length) return { status: 'pr', reviewRequired, open, pull: open[0] };
  if (issue.state === 'CLOSED') return { status: 'todo', reviewRequired, open, cancelled: true };
  return { status: labels.includes('in-progress') ? 'doing' : 'todo', reviewRequired, open };
}

function issueView(issue, repository) {
  return {
    id: issueKey(issue, repository),
    number: issue.number,
    title: issue.title,
    path: '/' + issue.repository.nameWithOwner + '/issues/' + issue.number,
  };
}

async function request(query, signal) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
  delete env.TRACKER_GITHUB_AUTH_CLIENT_SECRET;
  const { stdout } = await promisify(execFile)(
    process.env.TRACKER_GH || 'gh',
    ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + query],
    { signal, maxBuffer: 8 * 1024 * 1024, env },
  );
  const { data, errors } = JSON.parse(stdout);
  if (!data || errors?.length) throw Error('Incomplete GitHub response');
  return data;
}

function repositoryField({ owner, name }) {
  return 'repository(owner:' + JSON.stringify(owner) + ',name:' + JSON.stringify(name) + ')';
}

async function lookupIssue(roadmap, graphql = request) {
  const { repository } = await graphql(
    '{' + repositoryField(roadmap) + '{' + repositoryFields +
      ' issueOrPullRequest(number:' + roadmap.number + '){__typename ... on Issue{number state}}}}',
    AbortSignal.timeout(10000),
  );
  return repository;
}

async function listRepositoryIssues(repo, cursor, graphql = request) {
  const after = cursor ? ',after:' + JSON.stringify(cursor) : '';
  const { repository } = await graphql(
    `{${repositoryField(repo)}{${repositoryFields} issues(first:${pageSize}${after},` +
      'orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title state} pageInfo{hasNextPage endCursor}}}}',
    AbortSignal.timeout(10000),
  );
  return repository;
}

async function read(roadmap, graphql = request, canShare, runPulls) {
  const { number, path, repository } = roadmap;
  const signal = AbortSignal.timeout(40000);
  let requests = 0;
  const get = (query) => {
    if (++requests > 50) throw Error('Roadmap exceeds tracker query limit');
    return graphql(query, signal);
  };
  const children = accumulator();
  let title;
  do {
    const { repository: repo } = await get(
      `{${repositoryField(roadmap)}{${repositoryFields} issue(number:${number}){title ${connection('subIssues', children.cursor)}}}}`,
    );
    if (!repo?.issue) throw Error('Roadmap unavailable on GitHub');
    if (canShare && (repo.nameWithOwner?.toLowerCase() !== repository || !canShare(repo)))
      throw Error('Roadmap repository is unavailable to this tracker');
    title = repo.issue.title;
    appendPage(children, repo.issue.subIssues, limit.children);
  } while (children.cursor);
  const ids = children.nodes.map((n) => n.id);
  if (new Set(ids).size !== ids.length) throw Error('Duplicated GitHub children');

  const items = [];
  const names = ['blockedBy', 'labels', 'closedByPullRequestsReferences'];
  const pages = [];
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    const { nodes } = await get(
      `{nodes(ids:${JSON.stringify(batch)}){... on Issue{${fields} body ${names.map((name) => connection(name)).join(' ')}}}}`,
    );
    if (nodes?.length !== batch.length) throw Error('Incomplete GitHub children');
    for (const [index, node] of nodes.entries()) {
      if (node?.id !== batch[index]) throw Error('Incomplete GitHub child');
      if (canShare && !canShare(node.repository)) continue;
      const item = { node, connections: {} };
      for (const name of names) {
        const acc = accumulator();
        appendPage(acc, node[name], limit[name]);
        item.connections[name] = acc;
        if (acc.cursor) pages.push({ id: node.id, name, acc });
      }
      items.push(item);
    }
  }

  while (pages.length) {
    const batch = pages.splice(0, batchSize);
    const result = await get(
      `{${batch
        .map(
          ({ id, name, acc }, i) =>
            `p${i}:node(id:${JSON.stringify(id)}){... on Issue{${connection(name, acc.cursor)}}}`,
        )
        .join(' ')}}`,
    );
    for (const [index, page] of batch.entries()) {
      appendPage(page.acc, result['p' + index]?.[page.name], limit[page.name]);
      if (page.acc.cursor) pages.push(page);
    }
  }

  const selected = new Set(items.map(({ node }) => issueKey(node, repository)));
  const external = new Map();
  let edgeCount = 0;
  const releasePulls = new Map();
  const issues = items.map(({ node, connections }) => {
    const issue = issueView(node, repository);
    const blockers = canShare
      ? connections.blockedBy.nodes.filter((blocker) => canShare(blocker.repository))
      : connections.blockedBy.nodes;
    edgeCount += blockers.length;
    if (edgeCount > 2000) throw Error('Roadmap exceeds tracker dependency limit (2000)');
    const after = blockers.map((blocker) => {
      const key = issueKey(blocker, repository);
      if (!selected.has(key))
        external.set(key, {
          ...issueView(blocker, repository),
          closed: blocker.state === 'CLOSED',
          status: done(blocker) ? 'done' : 'todo',
          cancelled: blocker.stateReason === 'NOT_PLANNED',
        });
      return key;
    });
    if (new Set(after).size !== after.length) throw Error('Duplicated GitHub blockers');
    const labels = connections.labels.nodes.map((label) => label.name).sort();
    const pulls = canShare
      ? connections.closedByPullRequestsReferences.nodes.filter((pull) => canShare(pull.repository))
      : connections.closedByPullRequestsReferences.nodes;
    // Keep branch and fork identity out of the serialized board.
    if (runPulls && node.state === 'OPEN' && pulls.length === connections.closedByPullRequestsReferences.nodes.length &&
        pulls.every((pull) => pull.headRefName && pull.baseRefName && ['OPEN', 'CLOSED', 'MERGED'].includes(pull.state)))
      runPulls.set('https://github.com' + issue.path.toLowerCase(),
        pulls.filter((pull) => pull.headRefName?.startsWith('codex/issue-')));
    if (pulls.length) releasePulls.set(issue.id, pulls);
    return {
      ...issue,
      body: node.body ?? '',
      closed: node.state === 'CLOSED',
      after: after.sort(),
      labels,
      ...status(node, labels, pulls),
    };
  });
  issues.sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  let releaseAttributions = {};
  if (releasePulls.size) {
    if (!releaseReaders.has(graphql)) releaseReaders.set(graphql, createReleaseAttribution());
    const releaseSignal = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
    let releaseRequests = 0;
    const getRelease = async (query) => {
      if (releaseSignal.aborted || releaseRequests >= 20 || requests >= 50) return;
      releaseRequests++;
      requests++;
      try {
        return await graphql(query, releaseSignal);
      } catch {
        // Core board data remains valid if release evidence is unavailable.
      }
    };
    releaseAttributions = await releaseReaders.get(graphql)(releasePulls, getRelease, canShare);
  }
  return {
    number,
    path,
    title,
    issues,
    releaseAttributions,
    external: [...external.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

module.exports = { listRepositoryIssues, lookupIssue, read, status };
