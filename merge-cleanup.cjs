const { randomUUID } = require('node:crypto');
const { parseRepositoryUrl } = require('./roadmaps.cjs');

const api = 'https://api.github.com';
const inspectRef = `
  query($repository: ID!, $ref: String!) {
    node(id: $repository) {
      ... on Repository {
        nameWithOwner defaultBranchRef { name } ref(qualifiedName: $ref) { target { oid } }
      }
    }
  }
`;
// updateRefs checks beforeOid atomically, including on deletes (zero afterOid).
const deleteRef = `
  mutation($input: UpdateRefsInput!) {
    updateRefs(input: $input) { clientMutationId }
  }
`;

const done = (message) => ({ message, retryable: false });
const failed = (message) => ({ message, retryable: true });

async function cleanBranch(request, auth, req, authorization, { source, branch, head, sameRepository }) {
  if (!source) return done('Skipped because the source repository is unavailable.');
  if (branch === source.defaultBranchRef?.name) return done('Skipped the default branch.');
  const repo = parseRepositoryUrl('https://github.com/' + source.nameWithOwner);
  if (!repo || !branch || typeof source.id !== 'string' || !source.id) return done('Skipped an unverified branch.');
  if (!sameRepository) {
    const access = await auth.forkAccess(req, repo.repository, authorization);
    if (access === 'denied') return done('Skipped a fork without operator access.');
    if (access !== 'allowed') return failed('Could not verify operator access to the fork.');
  }
  const signal = AbortSignal.timeout(10000);
  const headers = {
    Authorization: 'Bearer ' + authorization.token,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2026-03-10',
  };
  async function graphql(query, variables) {
    const response = await request(api + '/graphql', {
      method: 'POST', headers, signal, redirect: 'error', body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw Error();
    const { data, errors } = await response.json();
    if (!data || errors?.length) throw Error();
    return data;
  }

  const ref = 'refs/heads/' + branch;
  const { node } = await graphql(inspectRef, { repository: source.id, ref });
  if (node?.nameWithOwner?.toLowerCase() !== repo.repository || !node.defaultBranchRef?.name)
    return failed('Could not verify the source repository.');
  if (node.ref === null) return done('Already deleted.');
  if (node.defaultBranchRef.name === branch) return done('Skipped the default branch.');
  if (node.ref?.target?.oid !== head) return done('Skipped a branch that changed.');

  if (!auth.isCurrentMergeSession(req, authorization)) return failed('Sign in again to retry.');
  const response = await request(api + '/repos/' + repo.repository + '/branches/' + encodeURIComponent(branch),
    { headers, signal, redirect: 'error' });
  if (!response.ok) throw Error();
  const live = await response.json();
  if (live.name !== branch || live.commit?.sha !== head) return done('Skipped a branch that changed.');
  if (live.protected !== false) return done('Skipped a protected or unverified branch.');
  if (!auth.isCurrentMergeSession(req, authorization)) return failed('Sign in again to retry.');
  const { updateRefs } = await graphql(deleteRef, { input: {
    repositoryId: source.id,
    refUpdates: [{ name: ref, beforeOid: head, afterOid: '0'.repeat(40) }],
  } });
  if (!updateRefs) throw Error();
  return done('Deleted.');
}

async function cleanLocal(launcher, job) {
  const { worktree, chat } = job.actions;
  if (worktree && !worktree.retryable && chat && !chat.retryable) return { worktree, chat };
  if (!launcher || !job.targets.sameRepository || !job.targets.branch) {
    const skip = done('Skipped because no authorized tracker launcher is available for this head.');
    return { worktree: worktree ?? skip, chat: chat ?? skip };
  }
  try {
    return await launcher.cleanup(job.targets, { worktree, chat });
  } catch {
    const error = failed('Could not complete cleanup.');
    return {
      worktree: worktree && !worktree.retryable ? worktree : error,
      chat: chat && !chat.retryable ? chat : error,
    };
  }
}

function createCleanup(auth, request, active) {
  // Store only server-confirmed targets and outcomes. Never retain tokens or accept
  // client-supplied refs, paths or chat identifiers on a retry.
  const jobs = new Map();
  const prune = () => {
    for (const [id, job] of jobs) if (job.expires <= Date.now()) jobs.delete(id);
  };

  async function run(req, authorization, launcher, job) {
    const previous = job.actions.branch;
    const [branch, local] = await Promise.all([
      previous && !previous.retryable ? previous :
        cleanBranch(request, auth, req, authorization, job.targets)
          .catch(() => failed('Could not confirm branch deletion.')),
      cleanLocal(launcher, job),
    ]);
    job.actions = { branch, ...local };
    return report(job);
  }

  function report(job) {
    const actions = Object.entries(job.actions);
    const cleanup = Object.fromEntries(actions.map(([key, value]) => [key, value.message]));
    const result = { ...job.result, cleanup };
    if (actions.some(([, value]) => value.retryable)) {
      prune();
      jobs.set(job.id, job);
      if (jobs.size > 100) jobs.delete(jobs.keys().next().value);
      result.cleanupId = job.id;
    } else jobs.delete(job.id);
    return [200, result];
  }

  function start(req, authorization, launcher, targets, candidate, result) {
    const source = candidate.headRepository;
    const sameRepository = typeof source?.nameWithOwner === 'string' &&
      source.nameWithOwner.toLowerCase() === targets.pull.repository;
    const branch = typeof candidate.headRefName === 'string' &&
      !['.', '..'].includes(candidate.headRefName) && candidate.headRefName;
    const job = {
      id: randomUUID(), expires: Date.now() + 3600000, userId: authorization.userId,
      targets: { ...targets, source, sameRepository, branch },
      result, actions: {},
    };
    if (!auth.isCurrentMergeSession(req, authorization)) {
      const expired = failed('Sign in again to retry.');
      job.actions = { branch: expired, worktree: expired, chat: expired };
      return report(job);
    }
    return run(req, authorization, launcher, job);
  }

  async function retry(req, body, launcher) {
    prune();
    const job = body && Object.keys(body).length === 1 && jobs.get(body.cleanupId);
    if (!job) return [404, { code: 'cleanup_missing', error: 'Cleanup retry is unavailable or expired.' }];
    const { pull } = job.targets;
    const authorization = await auth.authorizeMerge(req, pull.repository);
    if (!authorization || authorization.userId !== job.userId || !auth.isCurrentMergeSession(req, authorization))
      return [403, { code: 'unauthorized', error: 'Sign in with the original authorized merge account.' }];
    if (active.has(pull.url) || active.size >= 4 || !jobs.has(job.id) || job.expires <= Date.now())
      return [409, { code: 'merge_busy', error: 'Cleanup is busy or already complete.' }];
    active.add(pull.url);
    try {
      return await run(req, authorization, launcher, job);
    } finally {
      active.delete(pull.url);
    }
  }

  return { start, retry };
}

module.exports = { createCleanup };
