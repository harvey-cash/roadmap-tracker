const { lstat, realpath } = require('node:fs/promises');
const { join } = require('node:path');

const result = (message, retryable = false) => ({ message, retryable });

async function removeWorktree({ worktree, branch }, head, { git, root }) {
  const unmanaged = result('Skipped because the managed worktree could not be verified.');
  const info = await lstat(worktree).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return result('Already absent.');
  if (!info.isDirectory() || await realpath(worktree) !== worktree) return unmanaged;

  // Require the configured checkout to own this exact registration. Never
  // pass a branch or relative suffix to Git's worktree selector.
  const checkout = await root();
  const list = await git(checkout, ['worktree', 'list', '--porcelain', '-z']);
  const entry = list.split('\0\0').find((record) => record.startsWith('worktree ' + worktree + '\0'));
  const fields = entry?.split('\0');
  if (!fields?.includes('branch refs/heads/' + branch) || fields.some((field) => field.startsWith('locked')) ||
      await git(worktree, ['rev-parse', '--show-toplevel']) !== worktree ||
      await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !==
        await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) return unmanaged;

  const tip = await git(worktree, ['rev-parse', '--verify', 'HEAD']);
  if (!fields.includes('HEAD ' + tip)) return unmanaged;
  if (await git(worktree, ['--no-replace-objects', 'rev-list', '-1', tip, '--not', head]))
    return result('Skipped because local commits are outside the merged head history.', true);

  // Git removal alone can discard ignored files. Also decline indexes with
  // skip-worktree or assume-unchanged entries that could hide local edits.
  const files = await git(worktree, ['ls-files', '-v', '-z']);
  if (files.split('\0').some((file) => file && !file.startsWith('H ')) ||
      await git(worktree, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--ignored',
        '--untracked-files=all', '--ignore-submodules=none']))
    return result('Skipped because local changes or untracked files may be present.', true);

  if (await git(worktree, ['symbolic-ref', 'HEAD']) !== 'refs/heads/' + branch ||
      await git(worktree, ['rev-parse', '--verify', 'HEAD']) !== tip) return unmanaged;
  await git(checkout, ['worktree', 'remove', '--', worktree]);
  return result('Removed.');
}

async function checkChat(run, { runs, connect }, completed) {
  const { threadId } = run;
  const unknown = { chat: result('Skipped because there is no unique matching chat.') };
  if (typeof threadId !== 'string' || !/^[a-z\d_-]{1,128}$/i.test(threadId) ||
      runs.some((other) => other !== run && other.threadId === threadId)) return unknown;
  if (!connect) return { chat: result('Skipped because Codex App Server is disabled.') };
  const client = await connect();
  try {
    const { thread } = await client.request('thread/read', { threadId, includeTurns: false })
      .catch((error) => {
        if (error.code === -32600 && !error.refusedAdmission) return {};
        throw error;
      });
    if (thread?.id !== threadId || thread.cwd !== run.worktree || thread.ephemeral !== false) return unknown;
    if (!['idle', 'notLoaded'].includes(thread.status?.type))
      return { chat: result('Skipped because the chat may still be active.', true) };
    // A failed archive does not invalidate the activity check.
    const chat = completed || await archiveChat(client, run)
      .catch(() => result('Could not archive the chat.', true));
    return { chat, idle: true };
  } finally {
    client.close();
  }
}

async function archiveChat(client, { threadId, worktree }) {
  try {
    await client.request('thread/archive', { threadId });
    return result('Archived.');
  } catch (error) {
    // A previous archive may have succeeded despite a lost acknowledgement.
    // thread/read also returns archived threads, so confirm exact membership.
    if (error.code !== -32600 || error.refusedAdmission) throw error;
    const { data } = await client.request('thread/list', {
      includedThreadIds: [threadId], archived: true, modelProviders: [], limit: 1,
    });
    if (data?.[0]?.id === threadId && data[0].cwd === worktree) return result('Already archived.');
    throw error;
  }
}

async function cleanLocalRun({ issue, pull, branch, head }, previous = {}, context) {
  const { runs, runsDir } = context;
  const keep = (action) => previous[action]?.retryable === false && previous[action];
  const skip = (message, retryable) => ({
    worktree: keep('worktree') || result(message, retryable),
    chat: keep('chat') || result(message, retryable),
  });
  const matches = runs.filter((run) => run.branch === branch);
  const [run] = matches;
  if (matches.length !== 1 || issue.repository !== pull.repository || run.issue !== issue.url ||
      branch !== `codex/issue-${issue.number}-${run.id}` || !run.dispatched ||
      !run.worktree || runs.some((other) => other !== run && other.worktree === run.worktree) ||
      run.worktree !== join(await realpath(runsDir), run.id))
    return skip('Skipped because there is no unique matching Codex run.');
  if (!['completed', 'failed', 'interrupted'].includes(run.status))
    return skip('Skipped because the Codex run may still be active.', true);

  // Desktop can reopen a chat after an earlier archive. Verify activity
  // on every worktree attempt, but never repeat a completed archive.
  if (keep('chat') && keep('worktree')) return previous;
  const { chat, idle } = await checkChat(run, context, keep('chat'))
    .catch(() => ({ chat: result('Could not verify chat activity.', true) }));
  if (!idle) return {
    chat: keep('chat') || chat,
    worktree: keep('worktree') || result('Skipped because chat inactivity could not be verified.', chat.retryable),
  };
  const worktree = keep('worktree') || await removeWorktree(run, head, context)
    .catch(() => result('Could not verify or remove the worktree.', true));
  return { worktree, chat };
}

module.exports = { cleanLocalRun };
