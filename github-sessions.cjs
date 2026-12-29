const { createCipheriv, createDecipheriv, hkdfSync, randomBytes } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

// One tracker process owns this bounded store. Commit each change before
// returning to the event loop so a restart sees the latest rotation or logout.
function openSessions(directory, { clientSecret, clientId, origin }) {
  const sessions = new Map();
  if (!directory) return { sessions, save() {} };
  const path = join(directory, 'github-sessions.enc');
  const key = hkdfSync('sha256', clientSecret, clientId, 'tracker sessions v1 ' + origin, 32);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let saved;
  try {
    saved = readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (saved) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, saved.subarray(0, 12));
      decipher.setAuthTag(saved.subarray(12, 28));
      const data = Buffer.concat([decipher.update(saved.subarray(28)), decipher.final()]);
      for (const [id, session] of JSON.parse(data)) sessions.set(id, session);
    } catch {
      // A changed app secret or invalid file requires a new sign-in.
      sessions.clear();
      rmSync(path, { force: true });
    }
  }

  function save() {
    if (!sessions.size) return rmSync(path, { force: true });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify([...sessions])), cipher.final()]);
    const temp = path + '.' + iv.toString('hex');
    try {
      writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), body]), { flag: 'wx', mode: 0o600 });
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      // Never restore an old session after a failed revocation or rotation.
      rmSync(path, { force: true });
      throw error;
    }
  }
  return { sessions, save };
}

module.exports = { openSessions };
