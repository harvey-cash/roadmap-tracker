const http = require('node:http');
const { chmod } = require('node:fs/promises');
const { join } = require('node:path');
const { WebSocketServer } = require('ws');

async function appServerFixture(t, dir, { threadStarted, turnStarted, turnInterrupted, listModels } = {}) {
  const socketPath = join(dir, 'app-server.sock');
  const server = http.createServer();
  const web = new WebSocketServer({ server });
  const threads = new Map();
  const requests = [];
  const turns = [];
  let nextThread = 0;
  let nextTurn = 0;

  web.on('connection', (socket) => {
    socket.on('error', () => {});
    socket.on('message', (data) => {
      const item = JSON.parse(data.toString());
      requests.push(item);
      const { id, method, params } = item;
      const reply = (result) => socket.send(JSON.stringify({ id, result }));
      const reject = (code = -32602, data) =>
        socket.send(JSON.stringify({ id, error: { code, message: 'fixture error', data } }));
      switch (method) {
        case 'initialize': return reply({});
        case 'initialized': return;
        case 'config/read': return reply({ config: { mcp_servers: { example: {} } } });
        case 'skills/list': return reply({ data: [{ cwd: params.cwds[0], skills: [] }] });
        case 'thread/resume': {
          const thread = threads.get(params.threadId);
          if (!thread) return reject();
          return reply({ thread, cwd: thread.cwd, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
        }
        case 'model/list':
          if (!listModels) return reject(-32601);
          return listModels({ params, reply, reject });
        case 'thread/start': {
          const thread = { id: 'thread-' + ++nextThread, cwd: params.cwd, ephemeral: false, turns: [] };
          const result = { thread, cwd: params.cwd, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' };
          if (threadStarted?.(result, params, reject) === false) return;
          threads.set(thread.id, thread);
          return reply(result);
        }
        case 'thread/name/set':
          threads.get(params.threadId).name = params.name;
          return reply({});
        case 'turn/start': {
          const thread = threads.get(params.threadId);
          const turn = {
            id: 'turn-' + ++nextTurn, status: 'inProgress',
            items: [{ id: 'message-' + nextTurn, type: 'userMessage', clientId: params.clientUserMessageId }],
          };
          function accept() {
            thread.turns.push(turn);
            turns.push({ thread, turn, params });
          }
          if (turnStarted?.({ params, turn, thread, socket, reply, reject, accept }) === false) return;
          accept();
          return reply({ turn });
        }
        case 'turn/interrupt': {
          const turn = threads.get(params.threadId)?.turns.at(-1);
          if (!turn || turn.id !== params.turnId || turn.status !== 'inProgress') return reject();
          if (turnInterrupted?.({ turn, reply, reject }) === false) return;
          turn.status = 'interrupted';
          return reply({});
        }
        case 'thread/read': {
          const thread = threads.get(params.threadId);
          if (!thread?.status) return reject(-32601);
          return reply({ thread: { id: thread.id, preview: 'private question?', status: thread.status } });
        }
        case 'thread/turns/list': {
          const thread = threads.get(params.threadId);
          if (!thread) return reject();
          const ordered = params.sortDirection === 'desc' ? thread.turns.toReversed() : thread.turns;
          return reply({ data: ordered.slice(0, params.limit).map((turn) => ({
            ...turn, items: params.itemsView === 'notLoaded' ? [] : turn.items,
          })) });
        }
        default: return reject(-32601);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  t.after(async () => {
    for (const socket of web.clients) socket.terminate();
    await new Promise((resolve) => web.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    socketPath, requests, turns,
    forgetThread(id) { threads.delete(id); },
    finish(index, status = 'completed') {
      const { thread, turn } = turns[index];
      turn.status = status;
      for (const socket of web.clients) socket.send(JSON.stringify({
        method: 'turn/completed', params: { threadId: thread.id, turn },
      }));
    },
    forgetConnection() {
      for (const socket of web.clients) socket.terminate();
    },
    async waitForTurns(count) {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (turns.length === count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw Error('App Server fixture did not receive expected turns');
    },
  };
}

module.exports = { appServerFixture };
