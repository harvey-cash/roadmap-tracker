const { realpath, stat } = require('node:fs/promises');
const { createConnection } = require('node:net');
const { dirname } = require('node:path');
const { once } = require('node:events');
const WebSocket = require('ws');

const requestTimeout = 5000;

class AppServerResponseError extends Error {
  constructor(error) {
    super('App Server request failed');
    this.code = Number.isInteger(error.code) ? error.code : undefined;
    this.refusedAdmission = this.code === -32001 ||
      (this.code === -32600 && error.data?.reason === 'serverShuttingDown');
  }
}

async function connectAppServer(socketPath, { onEvent, onClose } = {}) {
  const target = await realpath(socketPath);
  const [socketFile, directory] = await Promise.all([stat(target), stat(dirname(target))]);
  const uid = process.getuid();
  if (!socketFile.isSocket() || socketFile.uid !== uid || (socketFile.mode & 0o077) ||
      directory.uid !== uid || (directory.mode & 0o077))
    throw Error('App Server requires a private socket owned by the tracker account');

  const socket = new WebSocket('ws://localhost/', {
    createConnection: () => createConnection({ path: target }),
    handshakeTimeout: requestTimeout,
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
  });
  let nextId = 0;
  let ready = false;
  let closed = false;
  const pending = new Map();

  function close() {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(Error('App Server connection closed'));
    }
    pending.clear();
    socket.terminate();
    if (ready) onClose?.();
  }
  socket.on('error', close);
  socket.on('close', close);
  socket.on('message', (data, binary) => {
    if (binary) return close();
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return close();
    }
    if (!message || typeof message !== 'object') return close();
    if (message.id === undefined && typeof message.method === 'string') {
      onEvent?.(message.method, message.params);
      return;
    }
    // Server requests are for interactive clients. Leave them to Desktop.
    if (message.method) return;
    const request = pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    if (message.error) request.reject(new AppServerResponseError(message.error));
    else if (!Object.hasOwn(message, 'result')) request.reject(Error('App Server response was incomplete'));
    else request.resolve(message.result);
  });

  function send(message) {
    socket.send(JSON.stringify(message), (error) => {
      if (error) close();
    });
  }
  function request(method, params) {
    if (closed) return Promise.reject(Error('App Server connection closed'));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(close, requestTimeout);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  try {
    await once(socket, 'open');
    await request('initialize', {
      clientInfo: { name: 'roadmap_tracker', title: 'Roadmap Tracker', version: '0.1.0' },
      capabilities: null,
    });
    send({ method: 'initialized' });
    ready = true;
    return { request, close };
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = { AppServerResponseError, connectAppServer };
