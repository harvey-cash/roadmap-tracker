import { beginRunRead, codexWorking, counts, noteRuns } from './attention.mjs';
import { maxIssuesPerWave } from './settings.mjs';

const minute = 60000;

export function stale(entry) {
  const time = Date.parse(entry.at);
  return Boolean(entry.warning) || !Number.isFinite(time) || Date.now() - time > 2 * minute;
}

// One foreground request and one rotating background request. Keep the large
// payloads bounded like the server cache, retaining only counts and open issue paths for older tabs.
export function snapshots(show, badge) {
  const cache = new Map();
  const pending = new Map();
  let active;
  let open = [];
  let timer;
  let settingsRevision = 0;
  let activeLimit;
  let followUp;

  function updateBadge(url, entry) {
    if (entry.roadmap) entry.needs = counts(entry.roadmap, entry.waveLimit).needs;
    const issues = entry.roadmap?.issues ?? entry.openIssues ?? [];
    entry.codexWorking = issues.some(codexWorking);
    badge(url, entry.needs, stale(entry), entry.codexWorking);
  }

  function publish(url, entry) {
    updateBadge(url, entry);
    if (url === active) show(entry);
  }

  function store(url, entry) {
    cache.delete(url);
    cache.set(url, entry);
    const payloads = [...cache].filter(([key, value]) => key !== active && value.roadmap);
    if (payloads.length >= 12) {
      const [, oldest] = payloads[0];
      // Keep expiry and sheet updates working after the full board is evicted.
      oldest.openIssues = oldest.roadmap.issues
        .filter((issue) => !issue.closed && !issue.cancelled).map(({ path }) => ({ path }));
      delete oldest.roadmap;
      delete oldest.version;
    }
    publish(url, entry);
  }

  async function read(url, force = false) {
    const background = url !== active;
    const controller = new AbortController();
    pending.set(url, controller);
    const revision = settingsRevision;
    const runRead = beginRunRead();
    const previous = cache.get(url);
    const query = new URLSearchParams({ roadmap: url });
    if (previous?.version) query.set('version', previous.version);
    if (background) query.set('background', '1');
    let data;
    let accessLost = false;
    try {
      const response = await fetch('/snapshot?' + query, {
        headers: { 'X-Tracker-Runs': '1', ...(force ? { 'X-Tracker-Refresh': '1' } : {}) },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(background ? 10000 : 45000)]),
      });
      if ([401, 403].includes(response.status)) {
        accessLost = true;
        data = { warning: 'Access denied · Check permissions in Settings' };
      } else {
        data = await response.json();
        if (data.roadmap && data.roadmap.path !== new URL(url).pathname) throw Error('Unexpected board');
        // A pending or failed read without a snapshot cannot establish revocation.
        accessLost = response.ok && Boolean(data.roadmap || data.version) && !Array.isArray(data.runs);
      }
    } catch {
      data = { warning: 'Tracker unavailable · retrying' };
    }
    if (controller.signal.aborted) return;
    pending.delete(url);
    const { runs, ...board } = data;
    const entry = {
      ...previous,
      openIssues: board.roadmap ? undefined : previous?.openIssues,
      warning: '',
      refreshing: false,
      waveLimit: previous?.waveLimit ?? maxIssuesPerWave.initial,
      ...board,
      chatAvailable: board.refreshing && !board.roadmap && !previous?.roadmap ? undefined : board.chatAvailable === true,
      next: Date.now() + (data.refreshing ? 2000 : minute),
    };
    if (!background && revision !== settingsRevision) entry.waveLimit = activeLimit;
    // Give an in-progress read one quick follow-up, then rejoin the queue.
    if (background && entry.refreshing && !previous?.refreshing) followUp = url;
    const pendingSnapshot = board.refreshing && !board.roadmap && !board.version && !runs;
    if (accessLost || (entry.roadmap && !pendingSnapshot))
      noteRuns(entry.roadmap?.issues ?? [], runs, runRead, accessLost);
    store(url, entry);
    if (!background) timer = setTimeout(refresh, data.refreshing ? 2000 : minute);
  }

  function cancel(url) {
    pending.get(url)?.abort();
    pending.delete(url);
  }

  function refresh(force = false) {
    if (!active) return;
    clearTimeout(timer);
    cancel(active);
    if (force) show({ ...cache.get(active), warning: '', refreshing: true });
    read(active, force);
  }

  function select(url, tabs, force = false) {
    open = tabs;
    for (const key of pending.keys())
      if (!tabs.includes(key) || (key === url && active !== url)) cancel(key);
    if (active === url) return;
    clearTimeout(timer);
    cancel(active);
    active = url;
    if (!active) return;
    const saved = cache.get(active);
    if (saved) publish(active, saved);
    refresh(force);
  }

  // A fixed tick bounds traffic independently of the number of open boards.
  // Prefer a due follow-up before beginning another cold snapshot.
  setInterval(() => {
    if (!active || document.hidden) return;
    for (const [url, entry] of cache)
      if (open.includes(url) && stale(entry)) badge(url, entry.needs, true, entry.codexWorking);
    if (pending.size) return;
    const due = open.filter((url) => url !== active && (cache.get(url)?.next ?? 0) <= Date.now());
    const target = due.includes(followUp) ? followUp :
      due.sort((a, b) => (cache.get(a)?.next ?? 0) - (cache.get(b)?.next ?? 0))[0];
    followUp = undefined;
    if (target) read(target);
  }, 5000);

  window.addEventListener('attentionchange', () => {
    for (const [url, entry] of cache) updateBadge(url, entry);
  });

  return {
    select, refresh,
    settings(limit) {
      activeLimit = limit;
      settingsRevision++;
      const entry = cache.get(active);
      if (entry) {
        entry.waveLimit = limit;
        publish(active, entry);
      }
    },
  };
}
