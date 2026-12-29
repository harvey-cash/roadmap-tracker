const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { dirname } = require('node:path');
const { parseIssueUrl } = require('./roadmaps.cjs');

const maxRecords = 32;
const maxBytes = 256 * 1024;
const statuses = new Set(['starting', 'running', 'awaiting-input', 'unconfirmed', 'completed', 'failed', 'interrupted']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function openRunJournal(path) {
  let pending = Promise.resolve();
  return {
    async read() {
      let file;
      try {
        file = await fs.open(path, 'r');
        const { size } = await file.stat();
        if (size > maxBytes) throw Error('Oversized Codex run journal');
        const records = JSON.parse(await file.readFile('utf8'));
        const ids = new Set();
        if (!Array.isArray(records) || records.length > maxRecords ||
            records.some((run) => {
              if (!run || !uuid.test(run.id) || ids.has(run.id) || !statuses.has(run.status) ||
                  typeof run.issue !== 'string' || parseIssueUrl(run.issue)?.url !== run.issue ||
                  (run.dispatched && typeof run.threadId !== 'string')) return true;
              ids.add(run.id);
              return false;
            }))
          throw Error('Invalid Codex run journal');
        return records;
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      } finally {
        await file?.close();
      }
    },
    write(records) {
      const text = JSON.stringify(records) + '\n';
      const write = pending.then(async () => {
        await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temp = path + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
          await fs.rename(temp, path);
        } finally {
          await fs.unlink(temp).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
          });
        }
      });
      pending = write.catch(() => {});
      return write;
    },
  };
}

module.exports = { maxRecords, openRunJournal };
