const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { AppServerResponseError } = require('./codex-app-server.cjs');

async function history(client, threadId) {
  const { data } = await client.request('thread/turns/list', {
    threadId, sortDirection: 'desc', limit: 20, itemsView: 'summary',
  });
  const latest = data[0];
  const messages = [];
  for (const turn of data.reverse()) {
    for (const item of turn.items) {
      if (item.type === 'userMessage')
        messages.push({ message: item.content.map((part) => part.text).join('') });
      if (item.type === 'agentMessage') messages.push({ reply: item.text });
    }
  }
  return {
    messages, version: latest?.id ?? '', pending: latest?.status === 'inProgress',
    error: ['failed', 'interrupted'].includes(latest?.status) ? 'Codex turn ' + latest.status + '.' : undefined,
  };
}

function openRoadmapChat({ cacheDir, connect, getSettings }) {
  const busy = new Set();
  // Keep only the thread ID. Old planner threads have incompatible instructions.
  const directory = join(cacheDir, 'chat');
  return async function handle({ operator, roadmap, action }) {
    const key = createHash('sha256').update(JSON.stringify([operator, roadmap.url])).digest('hex');
    const file = join(directory, key);
    if (busy.has(key)) return [409, { error: 'Chat is busy. Reconnect to check the latest turn.' }];
    busy.add(key);
    let client;
    try {
      let threadId;
      try {
        threadId = await fs.readFile(file, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const empty = { messages: [], version: '', pending: false };
      if (!threadId && !action) return [200, empty];
      const connection = await connect(roadmap.repository);
      client = connection.client;
      let state = empty;
      if (threadId) {
        try {
          state = await history(client, threadId);
        } catch (error) {
          if (!(error instanceof AppServerResponseError)) throw error;
          if (action?.fresh && action.version === threadId) {
            await fs.unlink(file);
            return [200, empty];
          }
          return [200, { ...empty, version: threadId, resumeFailed: true }];
        }
      }
      if (!action) return [200, state];
      if (action.version !== state.version || state.pending)
        return [409, { error: 'Chat changed. Reconnect to check the latest turn.' }];
      if (typeof action.message !== 'string' || !action.message.trim())
        return [400, { error: 'Enter a message.' }];

      const { cwd } = connection;
      const { model, reasoningEffort } = getSettings(roadmap.url);
      const options = { cwd, sandbox: 'danger-full-access', approvalPolicy: 'never', model };
      const result = threadId
        ? await client.request('thread/resume', { ...options, threadId, excludeTurns: true })
        : await client.request('thread/start', { ...options, serviceName: 'roadmap-tracker', ephemeral: false });
      if (result.sandbox?.type !== 'dangerFullAccess' || result.approvalPolicy !== 'never' ||
          result.cwd !== cwd || !result.thread?.id || (threadId && result.thread.id !== threadId)) throw Error();
      if (!threadId) {
        threadId = result.thread.id;
        await fs.mkdir(directory, { mode: 0o700, recursive: true });
        await fs.writeFile(file, threadId, { mode: 0o600, flag: 'wx' });
      }
      const { turn } = await client.request('turn/start', {
        threadId, cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' },
        model, effort: reasoningEffort, input: [{ type: 'text', text: action.message }],
      });
      // App Server history can lag behind the accepted turn.
      state.messages.push({ message: action.message });
      return [200, { messages: state.messages, pending: true, version: turn.id }];
    } catch {
      return [503, { error: 'Could not reach Codex. Reconnect to check the latest turn.' }];
    } finally {
      client?.close();
      busy.delete(key);
    }
  };
}

module.exports = { openRoadmapChat };
