const { readFileSync } = require('node:fs');

function parseRepositoryUrl(value) {
  const match = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})\/?$/i.exec(value);
  if (!match) return null;
  const [, owner, name] = match;
  if (name === '.' || name === '..') return null;
  const repository = (owner + '/' + name).toLowerCase();
  return { owner, name, repository, url: 'https://github.com/' + repository };
}

function parseIssueUrl(value) {
  const match = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/issues\/([1-9]\d{0,9})\/?$/i.exec(value);
  if (!match || Number(match[2]) > 2147483647) return null;
  const repo = parseRepositoryUrl(match[1]);
  if (!repo) return null;
  const issuePath = '/issues/' + match[2];
  return { ...repo, number: Number(match[2]), path: '/' + repo.repository + issuePath, url: repo.url + issuePath };
}

function loadRoadmaps(values) {
  if (values.length === 0 || values.length > 12) throw Error('Configure 1–12 roadmap issue URLs');
  const entries = new Map();
  for (const value of values) {
    const roadmap = parseIssueUrl(value);
    if (!roadmap || entries.has(roadmap.url)) throw Error('Use distinct GitHub issue URLs');
    entries.set(roadmap.url, roadmap);
  }
  return entries;
}

function loadRegistrations(path) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw Error('Could not load the tracker roadmap registry', { cause: error });
  }
  if (!Array.isArray(data)) throw Error('Invalid tracker roadmap registry');
  const registrations = new Map();
  for (const entry of data) {
    const roadmap = typeof entry?.url === 'string' && parseIssueUrl(entry.url);
    if (!roadmap || typeof entry.restricted !== 'boolean' || registrations.has(roadmap.url))
      throw Error('Invalid tracker roadmap registry entry');
    registrations.set(roadmap.url, { ...roadmap, restricted: entry.restricted });
  }
  return registrations;
}

module.exports = { loadRegistrations, loadRoadmaps, parseIssueUrl, parseRepositoryUrl };
