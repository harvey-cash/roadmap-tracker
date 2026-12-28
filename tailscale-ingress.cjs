const http = require('node:http');
const { realpath, stat } = require('node:fs/promises');
const { dirname, resolve } = require('node:path');

function createTailscaleIngress({ socketPath, users }, host, handle) {
  const origin = typeof host === 'string' && URL.parse('https://' + host);
  if (!origin || origin.origin !== 'https://' + host)
    throw Error('Configure TRACKER_HOST with the exact Tailscale Serve hostname and port');
  if (typeof socketPath !== 'string' || resolve(socketPath) !== socketPath ||
      socketPath.includes('\0') || Buffer.byteLength(socketPath) > 103)
    throw Error('Configure TRACKER_CODEX_TAILSCALE_SOCKET with an absolute Unix socket path');
  if (!Array.isArray(users) || !users.length ||
      users.some((user) => typeof user !== 'string' || !/^[!-~]{1,320}$/.test(user) || user.includes(',')))
    throw Error('Configure TRACKER_CODEX_TAILSCALE_USERS with exact Tailscale login names');
  const allowed = new Set(users);

  const server = http.createServer((req, res) => {
    const {
      host: backend, 'x-forwarded-host': forwardedHost, 'x-forwarded-proto': proto,
      'tailscale-user-login': login, 'tailscale-funnel-request': funnel,
    } = req.headersDistinct;
    // Serve's Unix proxy rewrites Host to localhost and sets the forwarded host and scheme.
    if (backend?.length !== 1 || backend[0] !== 'localhost' ||
        forwardedHost?.length !== 1 || forwardedHost[0] !== host ||
        proto?.length !== 1 || proto[0] !== 'https' || funnel) {
      res.writeHead(403, { 'Cache-Control': 'no-store' });
      return res.end();
    }
    req.headers.host = host;
    return handle(req, res, login?.length === 1 && allowed.has(login[0]));
  });
  server.maxConnections = 64;

  return {
    async listen() {
      const parent = dirname(socketPath);
      const directory = await stat(parent);
      if (!directory.isDirectory() || directory.uid !== process.getuid?.() ||
          (directory.mode & 0o777) !== 0o700 || await realpath(parent) !== parent)
        throw Error('The Codex Tailscale socket needs a private (0700) directory owned by the tracker');
      await new Promise((accept, reject) => {
        server.once('error', reject);
        server.listen({ path: socketPath }, () => {
          server.off('error', reject);
          accept();
        });
      });
    },
    close: () => server.close(),
  };
}

module.exports = { createTailscaleIngress };
