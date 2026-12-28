/* global document, location, history, scrollY, scrollTo, innerHeight, window, ResizeObserver, getComputedStyle */
import { isWaveComplete, schedule } from './waves.mjs';
import { codexReasoningEfforts, maxIssuesPerWave } from './settings.mjs';
import { addCodexAction } from './codex-card.mjs';
import { createMergeActions } from './merge-card.mjs';

const roadmap = new URL(location.href).searchParams.get('roadmap');
const storageKey = 'roadmap-tracker:' + roadmap;
const content = document.getElementById('content');
const sync = document.getElementById('sync');
const addMergeActions = createMergeActions(update);
const labels = {
  todo: 'Not started',
  doing: 'In progress',
  pr: 'In PR',
  done: 'Complete / merged',
};
const checkStates = new Map([
  ['PENDING', ['running', 'Checks running']],
  ['EXPECTED', ['running', 'Checks expected']],
  ['SUCCESS', ['success', 'Checks passed']],
  ['ERROR', ['failure', 'Checks failed']],
  ['FAILURE', ['failure', 'Checks failed']],
  ['No checks', ['neutral', 'No checks']],
]);
const releaseStates = {
  released: 'Released',
  unreleased: 'Merged · unreleased',
  unmerged: 'Not merged',
  unknown: 'Release unknown',
};
const glyphs = {
  todo: 'M5 8a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  doing: 'M8 2.5a5.5 5.5 0 1 1-5.5 5.5',
  pr: 'M4 4v8m8-1V6a2 2 0 0 0-2-2H8m2-2L8 4l2 2M2.5 4a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0m8 8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0',
  done: 'm3 8 3 3 7-7',
  you: 'M8 2 14 8 8 14 2 8Z',
  agent: 'M8 2v3m0 6v3M2 8h3m6 0h3M5 5h6v6H5Z',
};
function element(tag, parent, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function svg(tag, parent, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  parent.append(node);
  return node;
}

function link(parent, title, path) {
  const anchor = element('a', parent, '', title);
  anchor.href = 'https://github.com' + path;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

function releaseLink(parent, title, path, identity) {
  const anchor = link(parent, title, path);
  anchor.dataset.releaseFocus = JSON.stringify(identity);
  return anchor;
}

function releaseOrder(a, b) {
  return Date.parse(a.release.publishedAt) - Date.parse(b.release.publishedAt) ||
    a.release.repository.localeCompare(b.release.repository) ||
    a.release.tag.localeCompare(b.release.tag);
}

function issueChangeName(issue, change) {
  return issue.path.toLowerCase().startsWith('/' + change.repository + '/issues/')
    ? 'PR #' + change.number
    : 'PR ' + change.repository + '#' + change.number;
}

function releaseGroups(issues, attributions) {
  const groups = new Map();
  const remaining = [];
  for (const issue of issues) {
    const shipped = new Map();
    const pending = [];
    for (const change of attributions?.[issue.id] ?? []) {
      if (change.state !== 'released' || !change.release) {
        pending.push(change);
        continue;
      }
      const { release } = change;
      const key = release.repository + '@' + release.tag;
      if (!groups.has(key)) groups.set(key, { release, entries: [] });
      const group = groups.get(key);
      if (!shipped.has(group)) shipped.set(group, []);
      shipped.get(group).push(change);
    }
    // Keep one interactive card per issue. An open or partially shipped issue stays with the remaining work.
    const primary = issue.closed && !pending.length ? [...shipped.keys()].sort(releaseOrder).at(-1) : null;
    if (!primary) remaining.push({ issue, changes: pending });
    for (const [group, changes] of shipped)
      group.entries.push({ issue, changes, reference: group !== primary });
  }
  return { releases: [...groups.values()].sort(releaseOrder), remaining };
}

function icon(parent, key) {
  const wrap = element('span', parent, labels[key] ? 'mark' : 'sig ' + key);
  wrap.dataset.s = key;
  const shape = svg('svg', wrap, {
    width: 15,
    height: 15,
    viewBox: '0 0 16 16',
    'aria-hidden': 'true',
  });
  svg('path', shape, {
    d: glyphs[key],
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.6,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  return wrap;
}

function saved() {
  try {
    return JSON.parse(sessionStorage.getItem(storageKey)) || {};
  } catch {
    return {};
  }
}

let selected = saved().selected ?? null;
function save() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ selected, y: scrollY }));
  } catch {
    // Storage can be unavailable in private browsing.
  }
}
window.addEventListener('pagehide', save);

function render(snapshot, waveLimit) {
  const { waves, unscheduled, byId, outside } = schedule(
    snapshot.issues, snapshot.external, waveLimit, snapshot.waveHistory,
  );
  const all = [...byId.values()];
  const reference = (id) => byId.get(id) || outside.get(id);
  const name = (item) =>
    item ? (item.id === String(item.number) ? '#' + item.number : item.id) : '';
  const owner = (issue) => (issue.reviewRequired ? 'Approval required' : 'No approval required');
  const ready = all.filter((issue) => issue.ready);
  const active = all.filter((issue) => issue.status === 'doing' || issue.status === 'pr');
  const beforeFocus = document.activeElement;
  const focusedIssue = beforeFocus?.dataset.issue;
  const focusedDetail = beforeFocus?.id === 'detail-link' || beforeFocus?.id === 'detail-close';
  const focusedRelease = beforeFocus?.dataset.releaseFocus;
  const top = content.childElementCount ? scrollY : saved().y;
  content.replaceChildren();

  document.title = snapshot.title + ' · Roadmap #' + snapshot.number;
  const header = element('header', content, 'head');
  const titles = element('div', header);
  const eyebrow = element('div', titles, 'eyebrow');
  link(eyebrow, 'Roadmap #' + snapshot.number, snapshot.path);
  element('h1', titles, '', snapshot.title);
  element(
    'div',
    header,
    'count',
    waves.length + ' waves · ' + all.length + ' issues · Max ' + waveLimit + ' per wave',
  );

  const key = element('div', content);
  key.id = 'key';
  const owners = element('div', content);
  owners.id = 'owners';
  function legend(parent, type, text, count) {
    const entry = element('span', parent, 'legend');
    icon(entry, type);
    element('span', entry, '', text);
    element('b', entry, '', String(count));
  }
  for (const [type, label] of Object.entries(labels))
    legend(key, type, label, all.filter((issue) => issue.status === type).length);
  legend(owners, 'agent', 'No approval required', all.filter((issue) => !issue.reviewRequired).length);
  legend(owners, 'you', 'Your approval', all.filter((issue) => issue.reviewRequired).length);
  const summary = [];
  if (active.length)
    summary.push(
      'Active · ' +
        active
          .map((issue) =>
            [
              name(issue),
              ...issue.open.map((pr) => 'PR #' + pr.number + ' · ' + pr.stage + ' · CI ' + pr.ci),
            ].join(' · '),
          )
          .join(', '),
    );
  if (ready.length) summary.push('Ready now · ' + ready.map(name).join(', '));
  if (all.length && !summary.length)
    summary.push(
      all.every((issue) => issue.status === 'done')
        ? 'All development complete'
        : 'No new starts ready',
    );
  element('span', owners, 'ready', summary.join(' / '));

  if (!all.length) element('p', content, '', 'No sub-issues on GitHub.');
  if (outside.size) {
    const pending = [...outside.values()].filter((issue) => issue.status !== 'done').length;
    element(
      'p',
      content,
      pending ? 'warning' : '',
      outside.size + ' external prerequisites · ' + pending + ' outstanding',
    );
  }

  const plot = element('div', content);
  plot.id = 'plot';
  const wires = svg('svg', plot, { class: 'links', 'aria-hidden': 'true' });
  const rows = element('div', plot);
  const info = element('section', plot);
  info.id = 'info';
  info.hidden = true;
  info.setAttribute('aria-label', 'Issue details');
  let edges = [];
  let hovered = null;

  function issueStateText(issue) {
    if (issue.cycle) return 'Dependency cycle';
    if (!issue.wave) return 'Depends on a cycle';
    if (issue.cancelled) return 'Closed without completion';
    if (issue.ready) return 'Ready to start';
    return labels[issue.status];
  }

  function blockers(issue) {
    return issue.cancelled || issue.status === 'done' ? [] : issue.waiting;
  }

  const currentWaveIndex = waves.findIndex((cards) => !isWaveComplete(cards));
  function makeRow(cards, wave) {
    let divider;
    if (cards === waves[currentWaveIndex]) divider = 'Current wave';
    else if (currentWaveIndex >= 0 && cards === waves[currentWaveIndex + 1]) divider = 'Future waves';
    else if (cards === waves[0]) divider = 'Past waves';
    if (divider) element('h2', rows, 'wave-divider', divider);

    const row = element('div', rows, 'r');
    row.dataset.wave = wave || 'unscheduled';
    const heading = element('h2', row, 'wave');
    if (wave) {
      element('span', heading, '', 'Wave');
      element('span', heading, 'num', String(wave).padStart(2, '0'));
      if (isWaveComplete(cards)) element('span', heading, 'wave-complete', 'Completed');
    } else {
      element('span', heading, '', 'Held');
    }
    const { releases, remaining } = releaseGroups(cards, wave ? snapshot.releaseAttributions : null);
    if (!releases.length) {
      makeTrack(row, remaining);
      return;
    }
    const groups = element('div', row, 'release-groups');
    for (const { release, entries } of releases) {
      const heading = element('h3', groups, 'release-divider');
      const identity = [wave, release.repository, release.tag];
      releaseLink(heading, 'Release ' + release.tag + ' · ' + release.repository,
        '/' + release.repository + '/releases/tag/' + encodeURIComponent(release.tag),
        ['divider', ...identity]);
      makeTrack(groups, entries, identity);
    }
    if (remaining.length) {
      element('h3', groups, 'release-divider release-remaining', 'Remaining work');
      makeTrack(groups, remaining);
    }
  }

  function makeTrack(parent, entries, releaseIdentity) {
    const track = element('div', parent, 'track');
    for (const { issue, changes, reference: releaseReference } of entries) {
      if (releaseReference) {
        const outer = element('div', track, 'item release-reference');
        releaseLink(outer, name(issue) + ' · ' + issue.title, issue.path,
          ['issue', ...releaseIdentity, issue.id]);
        for (const change of changes)
          releaseLink(outer, issueChangeName(issue, change) + ' · Released',
            '/' + change.repository + '/pull/' + change.number,
            ['pull', ...releaseIdentity, issue.id, change.repository, change.number]);
        continue;
      }
      const waiting = blockers(issue);
      const shown = waiting.slice(0, 3).map((id) => {
        const dependency = reference(id);
        return name(dependency) + (dependency?.reviewRequired ? ' (approval)' : '');
      });
      const remaining = waiting.length - shown.length;
      if (remaining) shown.push(remaining + ' more');
      const blockerSummary = shown.length ? 'Blocked by ' + shown.join(' · ') : '';
      const pull = issue.status === 'pr' ? issue.open[0] : null;
      const indicators = pull ? [
        pull.stage === 'Draft' ? ['neutral', 'Draft'] : ['success', 'Ready'],
        checkStates.get(pull.ci) ?? ['neutral', pull.ci ? 'Checks unknown' : 'No checks'],
      ] : [];
      const releaseFacts = changes.map((change) =>
        issueChangeName(issue, change) + ' · ' + releaseStates[change.state]);
      const outer = element('div', track, 'item' + (issue.ready ? ' readyNode' : ''));
      const btn = element('button', outer, 'node');
      btn.type = 'button';
      btn.dataset.issue = issue.id;
      btn.dataset.s = issue.status;
      btn.setAttribute('aria-controls', 'info');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute(
        'aria-label',
        [
          name(issue), issue.title, labels[issue.status], owner(issue), issueStateText(issue),
          blockerSummary, ...indicators.map(([, text]) => text), ...releaseFacts,
        ].filter(Boolean).join('. '),
      );
      const meta = element('span', btn, 'meta');
      icon(meta, issue.status);
      element('span', meta, '', name(issue));
      if (issue.ready) element('span', meta, 'ready-tag', 'Ready to start');
      const role = icon(meta, issue.reviewRequired ? 'you' : 'agent');
      if (issue.reviewRequired) element('span', role, '', 'Review');
      element('span', btn, 'label', issue.title);
      if (indicators.length) {
        const badges = element('span', btn, 'pr-indicators');
        for (const [tone, text] of indicators) {
          const badge = element('span', badges, 'pr-indicator', text);
          badge.dataset.tone = tone;
        }
      }
      if (releaseFacts.length) {
        const badges = element('span', btn, 'release-facts');
        for (const fact of releaseFacts) element('span', badges, '', fact);
      }
      if (!issue.wave || issue.cancelled) element('span', btn, 'warning', issueStateText(issue));
      if (blockerSummary) element('span', btn, 'warning blockers', blockerSummary);
      const prerequisites = issue.after.filter((id) => !waiting.includes(id));
      const internal = prerequisites.filter((id) => byId.has(id));
      const external = prerequisites.filter((id) => outside.has(id));
      if (internal.length)
        element(
          'span',
          btn,
          'mini',
          'After ' + internal.map((id) => name(reference(id))).join(' · '),
        );
      if (external.length)
        element(
          'span',
          btn,
          'warning',
          'External · ' + external.map((id) => name(reference(id))).join(' · '),
        );
      if (issue.labels.length) {
        const tags = element('span', btn, 'issue-labels');
        tags.id = 'issue-labels-' + issue.id;
        btn.setAttribute('aria-describedby', tags.id);
        for (const label of issue.labels) element('span', tags, 'issue-label', label);
      }
      btn.addEventListener('click', () => choose(selected === issue.id ? null : issue.id, true));
      btn.addEventListener('pointerenter', (event) => {
        if (event.pointerType === 'mouse') showHover(issue.id);
      });
      btn.addEventListener('pointerleave', () => showHover(null));
      btn.addEventListener('focus', () => showHover(issue.id));
      btn.addEventListener('blur', () => showHover(null));
      issue.btn = btn;
      issue.outer = outer;
    }
  }

  waves.forEach((cards) => makeRow(cards, cards[0].wave));
  if (unscheduled.length) {
    element('p', rows, 'warning', 'Dependency cycles prevent scheduling the issues below.');
    for (let i = 0; i < unscheduled.length; i += waveLimit)
      makeRow(unscheduled.slice(i, i + waveLimit), null);
  }

  const foot = element('footer', content);
  foot.id = 'foot';
  const caption = element('span', foot);
  const prerequisites = all.reduce((sum, issue) => sum + issue.after.length, 0);

  function highlight(id) {
    const current = byId.get(id);
    for (const issue of all) {
      issue.outer.classList.toggle('high', id === issue.id);
      issue.outer.classList.toggle(
        'near',
        !!current && (current.after.includes(issue.id) || current.next.includes(issue.id)),
      );
    }
    for (const edge of edges) {
      const lit = edge.from === id || edge.to === id;
      edge.node.classList.toggle('lit', lit);
      edge.node.classList.toggle('low', !!current && !lit);
      if (lit) wires.append(edge.node);
    }
  }

  function showHover(id) {
    hovered = id;
    if (!selected) highlight(hovered);
  }

  function refs(title, ids, empty) {
    const row = element('div', info, 'refs');
    element('span', row, '', title);
    if (!ids.length) element('span', row, '', empty);
    for (const id of ids) {
      const item = reference(id);
      if (!item) continue;
      const a = link(row, '', item.path);
      icon(a, item.status);
      element(
        'span',
        a,
        '',
        name(item) +
          ' ' +
          item.title +
          (item.cancelled
            ? ' · Closed without completion'
            : outside.has(id) && item.status !== 'done'
              ? ' · Outstanding'
              : item.reviewRequired
                ? ' · Approval outstanding'
                : ''),
      );
    }
  }

  function position() {
    if (info.hidden) return;
    const bounds = plot.getBoundingClientRect();
    const card = byId.get(selected).btn.getBoundingClientRect();
    const x = (card.left + card.right - info.offsetWidth) / 2 - bounds.left;
    const below = card.bottom - bounds.top + 7;
    const above = card.top - bounds.top - info.offsetHeight - 8;
    info.style.left = Math.max(0, Math.min(bounds.width - info.offsetWidth, x)) + 'px';
    info.style.top =
      (below + info.offsetHeight > bounds.height && above >= 0 ? above : below) + 'px';
  }

  function choose(id, userAction = false) {
    byId.get(selected)?.btn.setAttribute('aria-expanded', 'false');
    const issue = byId.get(id);
    selected = issue?.id ?? null;
    if (userAction) hovered = null;
    info.hidden = !issue;
    info.replaceChildren();
    highlight(selected ?? hovered);
    if (issue) {
      issue.btn.setAttribute('aria-expanded', 'true');
      const head = element('div', info, 'ih');
      const heading = element('h3', head);
      const issueLink = link(heading, name(issue) + ' · ' + issue.title + ' ↗', issue.path);
      issueLink.id = 'detail-link';
      const close = element('button', head, 'close', 'Close');
      close.id = 'detail-close';
      close.type = 'button';
      close.onclick = () => {
        choose(null, true);
        issue.btn.focus({ preventScroll: true });
      };
      const facts = element('div', info, 'facts');
      icon(facts, issue.status);
      element('span', facts, '', labels[issue.status]);
      element(
        'span',
        facts,
        '',
        issue.wave ? 'Wave ' + issue.wave : issueStateText(issue),
      );
      if (issue.pull && issue.status === 'done')
        link(facts, 'Merged PR #' + issue.pull.number, issue.pull.path);
      const role = element('div', info, 'facts');
      icon(role, issue.reviewRequired ? 'you' : 'agent');
      element('span', role, '', owner(issue));
      if (issue.reviewRequired) element('p', info, '', 'Human approval is outstanding.');
      if (issue.cancelled || !issue.wave)
        element('p', info, 'warning', issueStateText(issue));
      const pullRows = issue.open.map((pull) => {
        const row = element('div', info, 'facts');
        link(row, 'PR #' + pull.number, pull.path);
        element('span', row, '', pull.stage + ' · CI ' + pull.ci);
        return { row, pull };
      });
      addMergeActions(pullRows, 'https://github.com' + snapshot.path, issueLink.href, element, position);
      const changes = snapshot.releaseAttributions?.[issue.id] ?? [];
      if (changes.length) {
        element('h4', info, 'release-detail', 'Release status');
        for (const change of changes) {
          const row = element('div', info, 'facts');
          releaseLink(row, issueChangeName(issue, change), '/' + change.repository + '/pull/' + change.number,
            ['detail', issue.id, change.repository, change.number]);
          element('span', row, '',
            change.release ? 'Released in ' + change.release.tag : releaseStates[change.state]);
        }
      }
      if (issue.labels.length) element('p', info, '', 'Labels · ' + issue.labels.join(', '));
      if (!issue.closed && !issue.cancelled)
        addCodexAction(info, element, issueLink.href, 'https://github.com' + snapshot.path, position);
      element('div', info, 'sep');
      const waiting = blockers(issue);
      if (waiting.length) refs('Blocked by', waiting, '');
      const prerequisites = issue.after.filter((id) => !waiting.includes(id));
      const internal = prerequisites.filter((id) => byId.has(id));
      const external = prerequisites.filter((id) => outside.has(id));
      if (internal.length || !waiting.length) refs('Requires', internal, 'No internal prerequisites');
      if (external.length) refs('External', external, '');
      refs('Required by', issue.next, 'No dependants');
      position();
      if (userAction) {
        issueLink.focus({ preventScroll: true });
        if (info.getBoundingClientRect().bottom > innerHeight)
          info.scrollIntoView({ block: 'nearest' });
      }
    }
    if (userAction) save();
  }

  outsideClickController?.abort();
  outsideClickController = new AbortController();
  document.addEventListener(
    'click',
    (event) => {
      if (selected && !info.contains(event.target) && !event.target.closest('.node, #merge-dialog'))
        choose(null, true);
    },
    { signal: outsideClickController.signal },
  );
  plot.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selected) {
      const previous = byId.get(selected);
      choose(null, true);
      previous.btn.focus({ preventScroll: true });
    }
  });

  function layout() {
    position();
    wires.replaceChildren();
    edges = [];
    if (getComputedStyle(wires).display === 'none') {
      caption.textContent = prerequisites + ' prerequisites · See each issue for details';
      return;
    }
    const bounds = plot.getBoundingClientRect();
    const tracks = new Map([...rows.querySelectorAll('.track')].map((track, index) => [
      track, { index, box: track.getBoundingClientRect() },
    ]));
    const track = tracks.values().next().value?.box;
    if (!track) return;
    const boxes = new Map(all.map((issue) => [issue.id, issue.btn.getBoundingClientRect()]));
    const leftLane = track.left - bounds.left;
    const rightLane = track.right - bounds.left;
    for (const issue of all) {
      const to = boxes.get(issue.id);
      const toTrack = tracks.get(issue.outer.parentElement);
      const inputs = issue.visible.slice().sort((a, b) => boxes.get(a).left - boxes.get(b).left);
      inputs.forEach((id, index) => {
        const from = boxes.get(id);
        const parent = byId.get(id);
        const fromTrack = tracks.get(parent.outer.parentElement);
        const x =
          (to.left + to.right) / 2 -
          bounds.left +
          (index - (inputs.length - 1) / 2) * Math.min(13, (to.width - 16) / inputs.length);
        const y = to.top - bounds.top - 5;
        const startX = (from.left + from.right) / 2 - bounds.left;
        const startY = from.bottom - bounds.top;
        const middle = (startY + y) / 2;
        let path = 'M' + startX + ' ' + startY + ' V' + middle + ' H' + x + ' V' + y;
        // Use the side lanes when another card row lies between the endpoints.
        if (toTrack.index - fromTrack.index > 1 || from.bottom < fromTrack.box.bottom || to.top > toTrack.box.top) {
          const laneOffset = ((issue.number + parent.number) % 4) * 3;
          const lane =
            startX + x < leftLane + rightLane ? leftLane - 3 - laneOffset : rightLane + laneOffset;
          path =
            'M' +
            startX +
            ' ' +
            startY +
            ' V' +
            (startY + 7) +
            ' H' +
            lane +
            ' V' +
            (y - 6) +
            ' H' +
            x +
            ' V' +
            y;
        }
        const node = svg('g', wires, { 'data-from': id, 'data-to': issue.id });
        svg('path', node, { d: path });
        svg('path', node, { class: 'wing', d: 'M' + (x - 3.2) + ' ' + (y - 1) + 'h6.4l-3.2 5.1Z' });
        edges.push({ node, from: id, to: issue.id });
      });
    }
    caption.textContent =
      edges.length + ' paths shown · ' + prerequisites + ' prerequisites in issue details';
    highlight(selected ?? hovered);
  }

  choose(selected);
  layout();
  observer?.disconnect();
  observer = new ResizeObserver(layout);
  observer.observe(rows);
  const restoreFocus =
    focusedDetail && selected
      ? document.getElementById(beforeFocus.id)
      : focusedRelease
        ? [...content.querySelectorAll('[data-release-focus]')].find((link) => link.dataset.releaseFocus === focusedRelease)
        : byId.get(focusedIssue)?.btn;
  restoreFocus?.focus({ preventScroll: true });
  if (Number.isFinite(top)) scrollTo(0, top);
}

let observer;
let outsideClickController;
let version;
let lastSync;
let snapshot;
let waveLimit = maxIssuesPerWave.initial;
let settingsWrites = 0;
let updateTimer;
let updating = false;
let updateQueued = false;

function boardEndpoint(path) {
  const endpoint = new URL(path, location.href);
  if (roadmap) endpoint.searchParams.set('roadmap', roadmap);
  return endpoint;
}

async function update() {
  if (updating) {
    updateQueued = true;
    return;
  }
  clearTimeout(updateTimer);
  updating = true;
  let retry = 60000;
  try {
    const endpoint = boardEndpoint('/snapshot');
    if (version) endpoint.searchParams.set('version', version);
    const writesAtRequest = settingsWrites;
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(45000) });
    const data = await response.json();
    const previousLimit = waveLimit;
    if (writesAtRequest === settingsWrites && data.waveLimit !== undefined) waveLimit = data.waveLimit;
    if (data.roadmap) {
      snapshot = data.roadmap;
      version = data.version;
    }
    if (snapshot && (data.roadmap || previousLimit !== waveLimit)) render(snapshot, waveLimit);
    lastSync = data.at || lastSync;
    const stale = lastSync && (data.warning || Date.now() - Date.parse(lastSync) > 120000);
    sync.textContent =
      [
        data.warning,
        data.refreshing ? 'Checking GitHub…' : '',
        lastSync
          ? (stale ? 'Saved snapshot · ' : 'Last sync · ') + new Date(lastSync).toLocaleString()
          : '',
      ]
        .filter(Boolean)
        .join(' · ') || 'Waiting for GitHub…';
    if (data.refreshing) retry = 2000;
  } catch {
    sync.textContent =
      'Tracker unavailable · retrying' +
      (lastSync ? ' · Saved snapshot · ' + new Date(lastSync).toLocaleString() : '');
  }
  updating = false;
  updateTimer = setTimeout(update, updateQueued ? 0 : retry);
  updateQueued = false;
}
function boardUrl(url) {
  return '/?' + new URLSearchParams({ roadmap: url });
}

function roadmapLabel(url) {
  return new URL(url).pathname.slice(1).replace('/issues/', ' #');
}

async function showRoadmaps() {
  const response = await fetch('/roadmaps', { signal: AbortSignal.timeout(10000) });
  const urls = await response.json();
  const nav = document.getElementById('roadmaps');
  for (const url of urls) {
    const item = element('a', nav, '', roadmapLabel(url));
    item.href = boardUrl(url);
    if (url === (roadmap || urls[0])) item.setAttribute('aria-current', 'page');
  }
  nav.hidden = false;
}

const githubSignIn = document.getElementById('github-sign-in');
const githubSignOut = document.getElementById('github-sign-out');
const githubAuthStatus = document.getElementById('github-auth-status');

async function githubAuthRequest(path, method = 'GET') {
  const response = await fetch(boardEndpoint('/github-auth/' + path), {
    method,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error('GitHub authorization is unavailable');
  return response.json();
}

async function showGitHubAuth() {
  const page = new URL(location.href);
  const failed = page.searchParams.has('github-auth');
  if (failed) {
    page.searchParams.delete('github-auth');
    history.replaceState(history.state, '', page);
  }
  try {
    const state = await githubAuthRequest('status');
    githubSignIn.hidden = !state.available || Boolean(state.login);
    githubSignOut.hidden = !state.login;
    if (failed) githubAuthStatus.textContent = 'GitHub sign-in was unsuccessful.';
    else if (state.login) {
      const status = state.authorized ? 'authorized for this repository' :
        state.unavailable ? 'authorization unavailable' : 'read-only on this repository';
      githubAuthStatus.textContent = 'GitHub · ' + state.login + ' · ' + status;
    } else githubAuthStatus.textContent = '';
  } catch {
    if (failed) githubAuthStatus.textContent = 'GitHub sign-in was unsuccessful.';
  }
}

githubSignIn.addEventListener('click', async () => {
  githubSignIn.disabled = true;
  try {
    const { authorize } = await githubAuthRequest('start', 'POST');
    location.assign(authorize);
  } catch {
    githubAuthStatus.textContent = 'Could not start GitHub sign-in. Try again.';
    githubSignIn.disabled = false;
  }
});

githubSignOut.addEventListener('click', async () => {
  githubSignOut.disabled = true;
  try {
    await githubAuthRequest('sign-out', 'POST');
    if (snapshot) render(snapshot, waveLimit);
    githubSignOut.hidden = true;
    githubAuthStatus.textContent = '';
    await showGitHubAuth();
  } catch {
    githubAuthStatus.textContent = 'Could not sign out of GitHub. Try again.';
  } finally {
    githubSignOut.disabled = false;
  }
});
showGitHubAuth();

const dialog = document.getElementById('roadmap-dialog');
const form = document.getElementById('roadmap-form');
const input = document.getElementById('roadmap-url');
const error = document.getElementById('roadmap-error');
const saveRoadmap = document.getElementById('save-roadmap');
const cancelRoadmap = document.getElementById('cancel-roadmap');
const browseRoadmap = document.getElementById('browse-roadmap');
const repositoryBrowser = document.getElementById('repository-browser');
const repositoryForm = document.getElementById('repository-form');
const repositoryInput = document.getElementById('repository-url');
const repositoryStatus = document.getElementById('repository-status');
const repositoryError = document.getElementById('repository-error');
const repositoryIssues = document.getElementById('repository-issues');
const browseRepository = document.getElementById('browse-repository');
const moreIssues = document.getElementById('more-repository-issues');
const backToIssue = document.getElementById('back-to-issue');
const cancelRepository = document.getElementById('cancel-repository');
let addingRoadmap = false;
let repositoryRequest;
let browsedRepository;
let nextIssues;

async function addRoadmap(url) {
  addingRoadmap = true;
  try {
    const response = await fetch('/roadmaps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (response.ok && data.url) {
      location.assign(boardUrl(data.url));
      return '';
    }
    return data.error || 'The tracker is unavailable. Try again in a moment.';
  } catch {
    return 'Could not reach the tracker. Try again in a moment.';
  }
}

function clearRepositoryResults() {
  repositoryRequest?.abort();
  repositoryRequest = null;
  browsedRepository = nextIssues = null;
  browseRepository.disabled = moreIssues.disabled = false;
  repositoryIssues.replaceChildren();
  moreIssues.hidden = true;
  repositoryStatus.textContent = repositoryError.textContent = '';
}

function resetRepositoryBrowser() {
  clearRepositoryResults();
  repositoryForm.reset();
  repositoryBrowser.hidden = true;
  form.hidden = false;
}

document.getElementById('add-roadmap').addEventListener('click', () => dialog.showModal());
cancelRoadmap.addEventListener('click', () => dialog.close());
cancelRepository.addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', (event) => {
  if (addingRoadmap) event.preventDefault();
});
dialog.addEventListener('close', () => {
  form.reset();
  error.textContent = '';
  resetRepositoryBrowser();
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (addingRoadmap) return;
  saveRoadmap.disabled = cancelRoadmap.disabled = browseRoadmap.disabled = true;
  input.readOnly = true;
  saveRoadmap.textContent = 'Checking GitHub…';
  error.textContent = '';
  const failure = await addRoadmap(input.value);
  if (!failure) return;
  error.textContent = failure;
  addingRoadmap = false;
  saveRoadmap.disabled = cancelRoadmap.disabled = browseRoadmap.disabled = false;
  input.readOnly = false;
  saveRoadmap.textContent = 'Add roadmap';
  input.focus();
});

browseRoadmap.addEventListener('click', () => {
  form.hidden = true;
  repositoryBrowser.hidden = false;
  repositoryInput.focus();
});
backToIssue.addEventListener('click', () => {
  resetRepositoryBrowser();
  input.focus();
});

async function selectRepositoryIssue(issue, button) {
  if (addingRoadmap) return;
  // Adding and browsing are separate actions. Keep the selected issue stable during registration.
  repositoryRequest?.abort();
  repositoryRequest = null;
  const buttons = [...repositoryBrowser.querySelectorAll('button')].filter((item) => !item.disabled);
  for (const item of buttons) item.disabled = true;
  repositoryInput.readOnly = true;
  repositoryError.textContent = '';
  repositoryStatus.textContent = 'Adding roadmap…';
  const failure = await addRoadmap(issue.url);
  if (!failure) return;
  addingRoadmap = false;
  repositoryStatus.textContent = '';
  repositoryError.textContent = failure;
  for (const item of buttons) item.disabled = false;
  browseRepository.disabled = moreIssues.disabled = false;
  repositoryInput.readOnly = false;
  button.focus();
}

async function loadRepositoryIssues(cursor) {
  const repository = cursor ? browsedRepository : repositoryInput.value;
  if (!cursor) clearRepositoryResults();
  const controller = new AbortController();
  repositoryRequest = controller;
  const params = new URLSearchParams({ repository });
  if (cursor) params.set('cursor', cursor);
  browseRepository.disabled = moreIssues.disabled = true;
  repositoryError.textContent = '';
  repositoryStatus.textContent = 'Loading repository issues…';
  try {
    const response = await fetch('/repository-issues?' + params, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    const data = await response.json();
    if (repositoryRequest !== controller) return;
    if (!response.ok) {
      repositoryError.textContent = data.error || 'The tracker is unavailable. Try again in a moment.';
      return;
    }
    browsedRepository = repository;
    nextIssues = data.next;
    moreIssues.hidden = !nextIssues;
    for (const issue of data.issues) {
      const row = element('li', repositoryIssues);
      const state = issue.state === 'OPEN' ? 'Open' : 'Closed';
      const button = element('button', row, 'close', `#${issue.number} ${issue.title} · ${state}`);
      button.type = 'button';
      button.addEventListener('click', () => selectRepositoryIssue(issue, button));
    }
  } catch {
    if (repositoryRequest === controller)
      repositoryError.textContent = 'Could not reach the tracker. Try again in a moment.';
  } finally {
    if (repositoryRequest === controller) {
      repositoryRequest = null;
      browseRepository.disabled = moreIssues.disabled = false;
      repositoryStatus.textContent = repositoryError.textContent ? '' :
        repositoryIssues.children.length ? `${repositoryIssues.children.length} issues shown.` : 'This repository has no issues.';
    }
  }
}

repositoryInput.addEventListener('input', clearRepositoryResults);
repositoryForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!addingRoadmap && !repositoryRequest) loadRepositoryIssues();
});
moreIssues.addEventListener('click', () => {
  if (nextIssues && !addingRoadmap && !repositoryRequest) loadRepositoryIssues(nextIssues);
});

const settingsDialog = document.getElementById('settings-dialog');
const settingsStatus = document.getElementById('settings-status');
const settingsRoadmap = document.getElementById('settings-roadmap');
const inheritance = document.getElementById('wave-inheritance');
const defaultLimit = document.getElementById('tracker-wave-limit');
const overrideLimit = document.getElementById('roadmap-wave-limit');
const clearOverride = document.getElementById('clear-override');
const closeSettings = document.getElementById('close-settings');
const codexSettingsForm = document.getElementById('codex-settings-form');
const codexSettingsFields = codexSettingsForm.querySelector('fieldset');
const codexSettingsStatus = document.getElementById('codex-settings-status');
const codexModel = document.getElementById('codex-model');
const codexEffort = document.getElementById('codex-reasoning-effort');
const waveFields = settingsDialog.querySelectorAll('fieldset:not(#codex-settings-form fieldset)');
let loadedSettings;
let loadedCodexSettings;
let settingsBusy = false;

for (const effort of codexReasoningEfforts)
  codexEffort.add(new Option(effort, effort));

for (const field of [defaultLimit, overrideLimit]) {
  field.min = maxIssuesPerWave.min;
  field.max = maxIssuesPerWave.max;
}
document.getElementById('wave-range').textContent =
  `Choose a whole number from ${maxIssuesPerWave.min} to ${maxIssuesPerWave.max}.`;

function setSettingsBusy(busy) {
  settingsBusy = busy;
  for (const field of waveFields) field.disabled = busy || !loadedSettings;
  codexSettingsFields.disabled = busy || !loadedCodexSettings;
  closeSettings.disabled = busy;
}

async function requestSettings(change) {
  const response = await fetch(boardEndpoint('/settings'), {
    method: change ? 'POST' : 'GET',
    headers: change ? { 'Content-Type': 'application/json' } : {},
    body: change ? JSON.stringify(change) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Settings are unavailable. Try again in a moment.');
  return data;
}

async function requestCodexSettings(defaults) {
  const response = await fetch('/codex-settings', {
    method: defaults ? 'POST' : 'GET',
    headers: defaults ? { 'Content-Type': 'application/json' } : {},
    body: defaults ? JSON.stringify(defaults) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (!defaults && [403, 404].includes(response.status)) return null;
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Codex settings are unavailable. Try again.');
  return data;
}

function showCodexSettings(defaults) {
  loadedCodexSettings = defaults;
  codexModel.value = defaults?.model ?? '';
  codexEffort.value = defaults?.reasoningEffort ?? '';
  codexSettingsForm.hidden = !defaults;
}

async function loadCodexSettings() {
  try {
    showCodexSettings(await requestCodexSettings());
  } catch (error) {
    codexSettingsForm.hidden = false;
    codexSettingsStatus.textContent = error.name === 'TimeoutError' ? 'Could not reach the tracker.' : error.message;
  }
}

async function saveCodexSettings(defaults) {
  if (settingsBusy || !loadedCodexSettings) return;
  const focus = document.activeElement;
  setSettingsBusy(true);
  codexSettingsStatus.textContent = 'Saving Codex defaults…';
  try {
    showCodexSettings(await requestCodexSettings(defaults));
    codexSettingsStatus.textContent = 'Codex defaults saved.';
  } catch (error) {
    codexSettingsStatus.textContent = error.name === 'TimeoutError' ? 'Could not reach the tracker.' : error.message;
  } finally {
    setSettingsBusy(false);
    focus.focus();
  }
}

function showSettings(data, changedScope) {
  const previous = loadedSettings?.maxIssuesPerWave;
  const { trackerDefault, override, effective } = data.maxIssuesPerWave;
  const overrideValue = override === null ? '' : String(override);
  if (changedScope !== 'roadmap' || defaultLimit.value === String(previous?.trackerDefault))
    defaultLimit.value = trackerDefault;
  if (changedScope !== 'tracker' || overrideLimit.value === String(previous?.override ?? ''))
    overrideLimit.value = overrideValue;
  overrideLimit.placeholder = trackerDefault;
  inheritance.textContent = override === null ?
    `Inherited from tracker default (${effective}).` : `Roadmap override in use (${effective}).`;
  settingsRoadmap.textContent = 'Roadmap · ' + roadmapLabel(data.roadmap);
  clearOverride.disabled = override === null;
  loadedSettings = data;
}

document.getElementById('open-settings').addEventListener('click', async () => {
  loadedSettings = null;
  showCodexSettings(null);
  codexSettingsStatus.textContent = '';
  defaultLimit.value = overrideLimit.value = overrideLimit.placeholder = '';
  inheritance.textContent = '';
  settingsRoadmap.textContent = 'This roadmap';
  settingsStatus.textContent = 'Loading settings…';
  settingsDialog.showModal();
  setSettingsBusy(true);
  const codexLoading = loadCodexSettings();
  try {
    showSettings(await requestSettings());
    settingsStatus.textContent = '';
  } catch (error) {
    settingsStatus.textContent = error.name === 'TimeoutError' ? 'Could not reach the tracker.' : error.message;
  } finally {
    await codexLoading;
    setSettingsBusy(false);
    closeSettings.focus();
  }
});
closeSettings.addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('cancel', (event) => {
  if (settingsBusy) event.preventDefault();
});

async function saveSettings(scope, value) {
  if (settingsBusy) return;
  const focus = document.activeElement;
  setSettingsBusy(true);
  settingsStatus.textContent = 'Saving settings…';
  try {
    const data = await requestSettings({ name: 'maxIssuesPerWave', scope, value });
    settingsWrites++;
    showSettings(data, scope);
    const nextLimit = data.maxIssuesPerWave.effective;
    if (nextLimit !== waveLimit) {
      waveLimit = nextLimit;
      if (snapshot) render(snapshot, waveLimit);
    }
    settingsStatus.textContent = 'Settings saved.';
  } catch (error) {
    settingsStatus.textContent = error.name === 'TimeoutError' ? 'Could not reach the tracker.' : error.message;
  } finally {
    setSettingsBusy(false);
    (focus.disabled ? overrideLimit : focus).focus();
  }
}

document.getElementById('tracker-default-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveSettings('tracker', defaultLimit.valueAsNumber);
});
document.getElementById('roadmap-override-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveSettings('roadmap', overrideLimit.valueAsNumber);
});
clearOverride.addEventListener('click', () => saveSettings('roadmap', null));
codexSettingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  saveCodexSettings({
    model: codexModel.value.trim() || null,
    reasoningEffort: codexEffort.value || null,
  });
});
document.getElementById('reset-codex-defaults').addEventListener('click', () =>
  saveCodexSettings({ model: null, reasoningEffort: null }));

showRoadmaps().catch(() => {});
update();
