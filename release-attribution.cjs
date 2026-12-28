const { parseRepositoryUrl } = require('./roadmaps.cjs');

const releasePageSize = 50;
const releaseLimit = 200;
const comparisonBatchSize = 16;
const catalogLifetime = 5 * 60 * 1000;
const semver = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;
const commitOid = /^[a-f0-9]{40}$/;

function isSemVer(tag) {
  if (typeof tag !== 'string' || tag !== tag.trim()) return false;
  const match = semver.exec(tag);
  return Boolean(match && !match[4]?.split('.').some((part) => /^0\d+$/.test(part)));
}

function repositoryName(repository) {
  const name = repository?.nameWithOwner;
  if (typeof name === 'string') return parseRepositoryUrl('https://github.com/' + name)?.repository;
}

function repositoryQuery(slug, fields) {
  const [owner, name] = slug.split('/');
  return `{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${fields}}}`;
}

function save(cache, key, value, limit) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
}

async function readCatalog(slug, get, canShare) {
  const releases = [];
  const seen = new Set();
  const tags = new Set();
  let cursor;
  let total;
  let count = 0;

  for (let page = 0; page < releaseLimit / releasePageSize; page++) {
    const after = cursor ? ',after:' + JSON.stringify(cursor) : '';
    const fields = 'nameWithOwner visibility releases(first:' + releasePageSize + after +
      ',orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor}' +
      ' nodes{tagName isDraft publishedAt tagCommit{oid}}}';
    const { repository } = await get(repositoryQuery(slug, fields)) ?? {};
    const connection = repository?.releases;
    if (repositoryName(repository) !== slug || (canShare && !canShare(repository)) ||
        !Number.isInteger(connection?.totalCount) || connection.totalCount > releaseLimit ||
        (total !== undefined && connection.totalCount !== total) ||
        !Array.isArray(connection.nodes) || connection.nodes.length > releasePageSize ||
        typeof connection.pageInfo?.hasNextPage !== 'boolean') return;

    total = connection.totalCount;
    count += connection.nodes.length;
    if (count > total) return;
    for (const node of connection.nodes) {
      if (!node || typeof node.tagName !== 'string' || typeof node.isDraft !== 'boolean') return;
      if (node.isDraft || !isSemVer(node.tagName)) continue;
      if (typeof node.publishedAt !== 'string') return;
      const published = Date.parse(node.publishedAt);
      if (!Number.isFinite(published) || tags.has(node.tagName)) return;
      tags.add(node.tagName);
      releases.push({
        tag: node.tagName,
        publishedAt: node.publishedAt,
        oid: commitOid.test(node.tagCommit?.oid) ? node.tagCommit.oid : null,
        published,
      });
    }

    if (!connection.pageInfo.hasNextPage) {
      if (count !== total) return;
      releases.sort((a, b) => a.published - b.published || a.tag.localeCompare(b.tag));
      return { repository, releases };
    }
    cursor = connection.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 512 ||
        seen.has(cursor) || count >= total) return;
    seen.add(cursor);
  }
}

function compareMembership(comparison, releaseOid, mergeOid) {
  if (comparison?.baseTarget?.oid !== releaseOid || comparison?.headTarget?.oid !== mergeOid)
    return;
  const { status, aheadBy, behindBy } = comparison;
  if (!Number.isInteger(aheadBy) || !Number.isInteger(behindBy) || aheadBy < 0 || behindBy < 0)
    return;
  if ((status === 'IDENTICAL' && !aheadBy && !behindBy) ||
      (status === 'BEHIND' && !aheadBy && behindBy > 0)) return true;
  if ((status === 'AHEAD' && aheadBy > 0 && !behindBy) ||
      (status === 'DIVERGED' && aheadBy > 0 && behindBy > 0)) return false;
}

function createReleaseAttribution() {
  const catalogs = new Map();
  const comparisons = new Map();

  async function getCatalog(slug, get, canShare) {
    const cached = catalogs.get(slug);
    if (cached && Date.now() - cached.at < catalogLifetime &&
        (!canShare || canShare(cached.repository))) return cached;
    const catalog = await readCatalog(slug, get, canShare);
    if (catalog) {
      const entry = { ...catalog, at: Date.now() };
      save(catalogs, slug, entry, 64);
      return entry;
    }
  }

  async function findRelease(slug, releases, mergeOid, get, canShare) {
    const key = (release) => slug + ':' + release.oid + ':' + mergeOid;
    const member = (release) => release.oid === mergeOid || comparisons.get(key(release));

    for (let index = 0; index < releases.length; index += comparisonBatchSize) {
      const batch = releases.slice(index, index + comparisonBatchSize);
      const pending = [];
      for (const release of batch) {
        if (!release.oid || member(release) === true) break;
        if (member(release) === undefined) pending.push(release);
      }
      if (pending.length) {
        const fields = pending.map(({ tag }, i) =>
          `t${i}:ref(qualifiedName:${JSON.stringify('refs/tags/' + tag)}){` +
          `compare(headRef:${JSON.stringify(mergeOid)}){` +
          'status aheadBy behindBy baseTarget{oid} headTarget{oid}}}',
        ).join(' ');
        const { repository } = await get(repositoryQuery(slug, 'nameWithOwner visibility ' + fields)) ?? {};
        if (repositoryName(repository) !== slug || (canShare && !canShare(repository)))
          return { state: 'unknown' };
        for (const [i, release] of pending.entries()) {
          const contains = compareMembership(repository['t' + i]?.compare, release.oid, mergeOid);
          if (contains !== undefined) save(comparisons, key(release), contains, 8192);
        }
      }
      for (const release of batch) {
        if (member(release) === undefined) return { state: 'unknown' };
        if (member(release)) {
          const { tag, publishedAt } = release;
          return {
            state: 'released',
            release: {
              repository: slug,
              tag,
              publishedAt,
              url: 'https://github.com/' + slug + '/releases/tag/' + encodeURIComponent(tag),
            },
          };
        }
      }
    }
    return { state: 'unreleased' };
  }

  return async (byIssue, get, canShare) => {
    const result = Object.create(null);
    const perRefreshCatalog = new Map();
    const perRefreshPull = new Map();

    for (const [id, pulls] of byIssue) {
      result[id] = [];
      for (const pull of pulls) {
        const repository = repositoryName(pull.repository);
        if (!repository || !Number.isSafeInteger(pull.number) || pull.number < 1) continue;

        const key = repository + '#' + pull.number;
        let entry = perRefreshPull.get(key);
        if (!entry) {
          const base = repositoryName(pull.baseRepository);
          const oid = pull.mergeCommit?.oid;
          let status = { state: pull.state === 'MERGED' ? 'unknown' : 'unmerged' };
          let evidence;
          if (pull.state === 'MERGED' && base && commitOid.test(oid) &&
              (!canShare || canShare(pull.baseRepository))) {
            evidence = { baseRepository: base, mergeOid: oid };
            if (!perRefreshCatalog.has(base))
              perRefreshCatalog.set(base, await getCatalog(base, get, canShare));
            const catalog = perRefreshCatalog.get(base);
            if (catalog) status = await findRelease(base, catalog.releases, oid, get, canShare);
          }
          entry = { repository, number: pull.number, ...evidence, ...status };
          perRefreshPull.set(key, entry);
        }
        result[id].push(entry);
      }
    }
    return result;
  };
}

function retainReleasedAttributions(current, previous) {
  if (!current || !previous) return current;
  const key = ({ repository, number }) => repository + '#' + number;
  return Object.fromEntries(Object.entries(current).map(([id, changes]) => {
    const known = Array.isArray(previous[id]) ? previous[id] : [];
    const shipped = new Map(known.filter((change) => change?.state === 'released').map((change) => [key(change), change]));
    return [id, changes.map((change) => {
      if (change.state !== 'unknown' || !commitOid.test(change.mergeOid)) return change;
      const saved = shipped.get(key(change));
      // New evidence only has a merge OID for a currently visible, linked, merged PR.
      if (saved?.mergeOid !== change.mergeOid || saved.release?.repository !== change.baseRepository) return change;
      return { ...change, state: 'released', release: saved.release };
    })];
  }));
}

module.exports = { createReleaseAttribution, retainReleasedAttributions };
