const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const approvalLabel = 'human-review-required';
const limit = { children: 200, blockedBy: 100, labels: 100, closedByPullRequestsReferences: 100 };
const pageSize = 25;
const batchSize = 16;
const fields = 'id number title state stateReason repository{nameWithOwner}';
const pullFields =
  'number state isDraft repository{nameWithOwner} commits(last:1){nodes{commit{statusCheckRollup{state}}}}';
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
  return {
    number: pull.number,
    path: '/' + pull.repository.nameWithOwner + '/pull/' + pull.number,
    stage: pull.isDraft ? 'Draft' : 'In review',
    ci: pull.commits?.nodes[0]?.commit.statusCheckRollup?.state ?? 'No checks',
  };
}

function status(issue, labels, pulls) {
  pulls.sort((a, b) => b.number - a.number);
  const merged = pulls.find((p) => p.state === 'MERGED');
  const reviewRequired = labels.includes(approvalLabel);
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
  const { stdout } = await promisify(execFile)(
    process.env.TRACKER_GH || 'gh',
    ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + query],
    { signal, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } },
  );
  const { data, errors } = JSON.parse(stdout);
  if (!data || errors?.length) throw Error('Incomplete GitHub response');
  return data;
}

async function read(roadmap, graphql = request) {
  const { owner, name, number, path, repository } = roadmap;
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
      `{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){issue(number:${number}){title ${connection('subIssues', children.cursor)}}}}`,
    );
    if (!repo?.issue) throw Error('Roadmap unavailable on GitHub');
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
      `{nodes(ids:${JSON.stringify(batch)}){... on Issue{${fields} ${names.map((name) => connection(name)).join(' ')}}}}`,
    );
    if (nodes?.length !== batch.length) throw Error('Incomplete GitHub children');
    for (const [index, node] of nodes.entries()) {
      if (node?.id !== batch[index]) throw Error('Incomplete GitHub child');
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
  const issues = items.map(({ node, connections }) => {
    const issue = issueView(node, repository);
    const blockers = connections.blockedBy.nodes;
    edgeCount += blockers.length;
    if (edgeCount > 2000) throw Error('Roadmap exceeds tracker dependency limit (2000)');
    const after = blockers.map((blocker) => {
      const key = issueKey(blocker, repository);
      if (!selected.has(key))
        external.set(key, {
          ...issueView(blocker, repository),
          status: done(blocker) ? 'done' : 'todo',
          cancelled: blocker.stateReason === 'NOT_PLANNED',
        });
      return key;
    });
    if (new Set(after).size !== after.length) throw Error('Duplicated GitHub blockers');
    const labels = connections.labels.nodes.map((label) => label.name).sort();
    const pulls = connections.closedByPullRequestsReferences.nodes;
    return {
      ...issue,
      after: after.sort(),
      labels,
      ...status(node, labels, pulls),
    };
  });
  issues.sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  return {
    number,
    path,
    title,
    issues,
    external: [...external.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

module.exports = { read, status };
