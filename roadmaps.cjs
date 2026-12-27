function parseIssueUrl(value) {
  const match = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})\/issues\/([1-9]\d{0,9})\/?$/i.exec(value);
  if (!match || Number(match[3]) > 2147483647) return null;
  const [, owner, name, issue] = match;
  if (name === '.' || name === '..') return null;
  const repository = (owner + '/' + name).toLowerCase();
  const path = '/' + repository + '/issues/' + issue;
  return { owner, name, repository, number: Number(issue), path, url: 'https://github.com' + path };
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

module.exports = { loadRoadmaps, parseIssueUrl };
