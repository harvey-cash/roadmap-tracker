/* global document, location, history, scrollY, scrollTo, innerHeight, window, ResizeObserver, getComputedStyle */
import { attention, noteRun, reviewPull } from './attention.mjs';
import { routeDependencies } from './dependencies.mjs';
import { issueDescription, sheetControls } from './sheet.mjs';
import { isWaveComplete, schedule } from './waves.mjs';
import { codexReasoningEfforts, maxIssuesPerWave } from './settings.mjs';
import { addCodexAction } from './codex-card.mjs';
import { createMergeActions } from './merge-card.mjs';
import { createTabs, roadmapLabel } from './tabs.mjs';
import { snapshots, stale } from './snapshots.mjs';

let roadmap;
let storageKey;
const content = document.getElementById('content');
const sync = document.getElementById('sync');
const addMergeActions = createMergeActions(update, requestSettings, showGitHubAuth);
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
  warning: 'M8 1.5 15 14H1ZM8 6v3m0 2.5v.1',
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

const contexts = new Map();
const filters = { needs: 'Needs you', ready: 'Ready', active: 'Active' };
let selected, expanded, openedWaves, historyOpen, filter, scrollPosition;

function restoreBoard() {
  observer?.disconnect();
  outsideClickController?.abort();
  let state = contexts.get(storageKey);
  try {
    state ??= JSON.parse(sessionStorage.getItem(storageKey));
  } catch {
    // Keep ephemeral contexts working when storage is blocked.
  }
  selected = typeof state?.selected === 'string' ? state.selected : null;
  expanded = state?.expanded === true;
  filter = Object.hasOwn(filters, state?.filter) ? state.filter : null;
  historyOpen = state?.historyOpen === true;
  openedWaves = new Set(Array.isArray(state?.opened) ? state.opened.filter(Number.isInteger) : []);
  scrollPosition = state?.y;
}

function save() {
  if (!storageKey || !content.querySelector('#plot')) return;
  const state = { selected, expanded, filter, historyOpen, opened: [...openedWaves], y: scrollY };
  contexts.set(storageKey, state);
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Storage can be unavailable in private browsing.
  }
}
history.scrollRestoration = 'manual';
window.addEventListener('pagehide', save);

// Move only interactive cards. Keep release references, completion and saved
// wave history tied to the dependency schedule.
function boardRows(plan, attributions) {
  const waves = plan.waves.map((cards) => ({
    cards, wave: cards[0].wave, ...releaseGroups(cards, attributions),
  }));
  const current = waves.find(({ cards }) => !isWaveComplete(cards));
  const held = releaseGroups(plan.unscheduled);
  let moved = 0;
  if (current) {
    for (const row of [...waves, held]) {
      if (row === current) continue;
      row.remaining = row.remaining.filter((entry) => {
        if (entry.issue.closed || entry.issue.status !== 'doing') return true;
        moved++;
        entry.issue.displayWave = current.wave;
        current.remaining.push(entry);
        return false;
      });
    }
  }
  return {
    waves: waves.filter((row) => row.remaining.length || row.releases.length),
    current, moved,
    held: held.remaining,
  };
}

function render(snapshot, waveLimit) {
  const plan = schedule(
    snapshot.issues, snapshot.external, waveLimit, snapshot.waveHistory,
  );
  const { byId, outside } = plan;
  const { waves, current, moved, held } = boardRows(plan, snapshot.releaseAttributions);
  const all = [...byId.values()];
  const reference = (id) => byId.get(id) || outside.get(id);
  const name = (item) =>
    item ? (item.id === String(item.number) ? '#' + item.number : item.id) : '';
  const owner = (issue) => (issue.reviewRequired ? 'Approval required' : 'No approval required');
  const beforeFocus = document.activeElement;
  const focusedIssue = beforeFocus?.dataset.issue;
  const focusedRelease = beforeFocus?.dataset.releaseFocus;
  const focusedDescription = beforeFocus?.matches('#info .description a') && beforeFocus.href;
  const focusedControl = content.contains(beforeFocus) && beforeFocus.id;
  const detailScroll = content.querySelector('#info')?.scrollTop ?? 0;
  const top = content.querySelector('#plot') ? scrollY : scrollPosition;
  outsideClickController?.abort();
  outsideClickController = new AbortController();
  const { signal } = outsideClickController;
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
    waves.length + ' waves · ' + all.length + ' issues · Max ' + waveLimit + ' per wave' +
      (current && current.cards.length + moved > waveLimit ? ' + in-progress cards' : ''),
  );

  const counters = element('div', content, 'counters');
  const buttons = new Map();
  for (const [type, title] of Object.entries(filters)) {
    const button = element('button', counters, type, title + ' ');
    button.id = 'filter-' + type;
    const count = element('b', button);
    button.onclick = () => {
      filter = filter === type ? null : type;
      applyFilter();
      layout();
      save();
    };
    buttons.set(type, { button, count });
  }
  const noResults = element('p', content, 'no-results', 'No matching issues.');
  noResults.setAttribute('role', 'status');
  function applyFilter() {
    for (const [type, { button, count }] of buttons) {
      button.setAttribute('aria-pressed', String(type === filter));
      count.textContent = all.filter((issue) => issue.presentation[type]).length;
    }
    rows.classList.toggle('filtered', !!filter);
    for (const issue of all) issue.outer.hidden = !!filter && !issue.presentation[filter];
    noResults.hidden = !filter || all.some((issue) => !issue.outer.hidden);
    if (byId.get(hovered)?.outer.hidden) hovered = null;
    if (byId.get(selected)?.outer.hidden) choose(null, true);
  }
  if (!all.length) element('p', content, 'notice', 'No sub-issues on GitHub.');
  else if (all.every((issue) => issue.closed)) element('p', content, 'notice', 'All issues closed.');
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
  const announcement = element('div', content, 'sr-only');
  announcement.setAttribute('aria-live', 'polite');
  const info = element('section', plot);
  info.id = 'info';
  info.tabIndex = 0;
  info.hidden = true;
  info.setAttribute('aria-label', 'Issue details');
  let edges = [];
  let hovered = null;

  function issueStateText(issue) {
    if (issue.cycle) return 'Dependency cycle';
    if (!issue.wave) return 'Depends on a cycle';
    if (issue.cancelled) return 'Closed without completion';
    if (issue.presentation.ready) return 'Ready to start';
    return '';
  }

  function blockers(issue) {
    return issue.closed || issue.cancelled ? [] : issue.waiting;
  }

  function primaryPull(issue) {
    return reviewPull(issue) ?? issue.open[0];
  }

  function activityLabel(issue) {
    if (issue.status === 'todo' || (issue.status === 'done' && !issue.closed)) return '';
    return labels[issue.status];
  }

  const currentWaveIndex = waves.indexOf(current);
  const past = current ? waves.slice(0, currentWaveIndex) : waves;
  let historyPanel, historyButton;
  function showHistory(open) {
    historyOpen = open;
    historyPanel.hidden = !open;
    historyButton.setAttribute('aria-expanded', String(open));
  }
  if (past.length > 1) {
    historyButton = element('button', rows, 'history-toggle', past.length + ' completed waves');
    historyButton.id = 'history-toggle';
    historyPanel = element('div', rows, 'history-panel');
    historyPanel.id = 'completed-waves';
    historyButton.setAttribute('aria-controls', historyPanel.id);
    showHistory(historyOpen || past.some(({ cards }) => cards.some((issue) => issue.id === selected)));
    historyButton.onclick = () => {
      if (selected && historyPanel.contains(byId.get(selected)?.btn)) choose(null, true);
      showHistory(!historyOpen);
      layout();
      save();
    };
  }

  function makeRow(group) {
    const { cards, wave, releases, remaining } = group;
    let divider;
    if (group === current) divider = 'Current wave';
    else if (currentWaveIndex >= 0 && group === waves[currentWaveIndex + 1]) divider = 'Future waves';
    else if (group === waves[0]) divider = 'Past waves';
    const parent = historyPanel && past.includes(group) ? historyPanel : rows;
    if (divider) element('h2', parent, 'wave-divider', divider);

    const row = element('div', parent, 'r');
    row.dataset.wave = wave || 'unscheduled';
    const title = element('h2', row, 'wave');
    const complete = wave && isWaveComplete(cards);
    const heading = complete ? element('button', title) : title;
    const body = element('div', row, 'wave-cards');
    title.setAttribute('aria-label', wave
      ? 'Wave ' + String(wave).padStart(2, '0') + (complete ? ' Completed' : '')
      : 'Held');
    if (complete) {
      heading.id = 'wave-' + wave;
      heading.dataset.summary = cards.length + (cards.length === 1 ? ' issue' : ' issues');
      for (const issue of cards) issue.disclosure = heading;
      const setOpen = (open) => {
        body.hidden = !open;
        heading.setAttribute('aria-expanded', String(open));
        if (open) openedWaves.add(wave);
        else openedWaves.delete(wave);
      };
      setOpen(openedWaves.has(wave) || cards.some((issue) => issue.id === selected));
      heading.onclick = () => {
        if (!body.hidden && cards.some((issue) => issue.id === selected)) choose(null, true);
        setOpen(body.hidden);
        layout();
        save();
      };
    }
    if (wave) {
      element('span', heading, '', 'Wave');
      element('span', heading, 'num', String(wave).padStart(2, '0'));
      if (complete) element('span', heading, 'wave-complete', 'Completed');
    } else {
      element('span', heading, '', 'Held');
    }
    if (!releases.length) {
      makeTrack(body, remaining);
      return;
    }
    const groups = element('div', body, 'release-groups');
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
      const warning = waiting.length && issue.status === 'doing' ? 'In progress while blocked' : '';
      const pull = primaryPull(issue);
      const indicators = pull ? [
        ...(issue.open.length > 1 ? [['neutral', 'PR #' + pull.number]] : []),
        pull.stage === 'Draft' ? ['neutral', 'Draft'] : ['neutral', 'In review'],
        checkStates.get(pull.ci) ?? ['neutral', pull.ci ? 'Checks unknown' : 'No checks'],
      ] : [];
      const releaseFacts = changes.map((change) =>
        issueChangeName(issue, change) + ' · ' + releaseStates[change.state]);
      const outer = element('div', track, 'item');
      const btn = element('button', outer, 'node');
      btn.type = 'button';
      btn.dataset.issue = issue.id;
      btn.dataset.s = issue.status;
      btn.setAttribute('aria-controls', 'info');
      btn.setAttribute('aria-expanded', 'false');
      const meta = element('span', btn, 'meta');
      icon(meta, issue.status);
      element('span', meta, '', name(issue));
      const status = element('span', meta);
      element('span', btn, 'label', issue.title);
      const reason = element('span', btn, 'reason');
      issue.updateStatus = () => {
        const state = issue.presentation = attention(issue);
        const category = Object.keys(filters).find((type) => state[type]);
        btn.dataset.state = category ?? issue.status;
        status.className = 'state ' + (category ?? '');
        status.classList.toggle('ready-tag', state.ready);
        status.textContent = state.label;
        reason.textContent = state.reasons.filter((text) => !indicators.some(([, title]) => title === text)).join(' · ');
        btn.setAttribute('aria-label', [
          name(issue), issue.title, state.label, ...state.reasons, activityLabel(issue), owner(issue),
          issueStateText(issue), warning, blockerSummary, ...indicators.map(([, text]) => text), ...releaseFacts,
        ].filter(Boolean).join('. '));
      };
      issue.updateStatus();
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
      if (blockerSummary) {
        const summary = element('span', btn, 'warning blockers');
        if (warning) {
          const alarm = icon(summary, 'warning');
          alarm.setAttribute('role', 'img');
          alarm.setAttribute('aria-label', warning);
          alarm.title = warning;
        }
        summary.append(blockerSummary);
      }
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

  waves.forEach(makeRow);
  if (held.length) {
    element('p', rows, 'warning', 'Dependency cycles prevent scheduling the issues below.');
    for (let i = 0; i < held.length; i += waveLimit)
      makeRow({ releases: [], remaining: held.slice(i, i + waveLimit) });
  }

  applyFilter();
  window.addEventListener('attentionchange', () => {
    for (const issue of all) issue.updateStatus();
    applyFilter();
    layout();
    if (selected) showStatus(byId.get(selected));
  }, { signal });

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
    highlight(hovered ?? selected);
  }

  function refs(title, ids, empty) {
    const row = element('div', info, 'refs');
    element('span', row, '', title);
    if (!ids.length) element('span', row, '', empty);
    for (const id of ids) {
      const item = reference(id);
      if (!item) continue;
      const ref = element('div', row, 'reference');
      if (byId.has(id)) {
        const jump = element('button', ref, '', name(item));
        jump.setAttribute('aria-label', 'Show ' + name(item) + ' on board');
        jump.onclick = () => {
          if (item.outer.hidden) {
            filter = null;
            applyFilter();
          }
          if (historyPanel?.contains(item.btn)) showHistory(true);
          if (item.disclosure?.getAttribute('aria-expanded') === 'false') item.disclosure.click();
          else layout();
          choose(id, true);
        };
      }
      const a = link(ref, '', item.path);
      a.title = 'View issue on GitHub';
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

  function showStatus(issue) {
    const { label, reasons, actions = [] } = issue.presentation;
    const text = [label, ...reasons, ...actions].join(' · ');
    const status = info.querySelector('.sheet-status');
    if (status.textContent !== text) {
      status.textContent = text;
      status.classList.toggle('needs', issue.presentation.needs);
      announcement.textContent = name(issue) + ' · ' + text;
    }
  }

  function keepVisible() {
    if (!selected || !info.isConnected) return;
    const card = byId.get(selected).btn;
    const { top, bottom } = card.getBoundingClientRect();
    const limit = info.getBoundingClientRect().top - 12;
    const offset = document.querySelector('.roadmap-bar')?.offsetHeight + 12 || 12;
    if (top < offset || bottom > limit)
      scrollTo(0, scrollY + Math.min(top - offset, bottom - limit));
  }

  let updateCodex;
  window.addEventListener('runsnapshot', ({ detail }) => {
    const path = byId.get(selected)?.path.toLowerCase();
    if (detail.accepted.has(path)) updateCodex?.(detail.accepted.get(path), detail.authorized);
  }, { signal });

  function closeSheet() {
    const card = byId.get(selected)?.btn;
    choose(null, true);
    card?.focus();
  }

  const preview = new ResizeObserver(() => {
    const description = info.querySelector('.description');
    if (!description) return;
    const clipped = !expanded && description.scrollHeight > description.clientHeight;
    info.querySelector('.more-description').hidden = !clipped;
    const bottom = description.getBoundingClientRect().bottom;
    for (const link of description.querySelectorAll('a')) {
      const hidden = clipped && link.getBoundingClientRect().bottom > bottom;
      if (hidden && link === document.activeElement) info.focus({ preventScroll: true });
      link.inert = hidden;
    }
  });
  signal.addEventListener('abort', () => preview.disconnect());

  function choose(id, userAction = false) {
    preview.disconnect();
    byId.get(selected)?.btn.setAttribute('aria-expanded', 'false');
    const issue = byId.get(id);
    selected = issue?.id ?? null;
    if (userAction) {
      hovered = null;
      expanded = false;
    }
    info.hidden = !issue;
    updateCodex = undefined;
    info.replaceChildren();
    highlight(selected ?? hovered);
    if (issue) {
      issue.btn.setAttribute('aria-expanded', 'true');
      const setExpanded = sheetControls(info, element, expanded, (open) => {
        expanded = open;
        if (userAction || info.querySelector('#detail-link')) save();
      }, closeSheet);
      const head = element('div', info, 'ih');
      element('span', head, 'sheet-status');
      showStatus(issue);
      const heading = element('h3', head);
      const issueLink = link(heading, name(issue) + ' · ' + issue.title + ' ↗', issue.path);
      issueLink.id = 'detail-link';
      issueLink.title = 'View issue on GitHub';
      const description = issueDescription(info, element, issue.body);
      preview.observe(description);
      const facts = element('div', info, 'facts');
      icon(facts, issue.status);
      if (activityLabel(issue)) element('span', facts, '', activityLabel(issue));
      element(
        'span',
        facts,
        '',
        issue.displayWave || issue.wave ? 'Wave ' + (issue.displayWave ?? issue.wave) : issueStateText(issue),
      );
      if (issue.pull && issue.status === 'done')
        link(facts, 'Merged PR #' + issue.pull.number, issue.pull.path);
      const role = element('div', info, 'facts full');
      icon(role, issue.reviewRequired ? 'you' : 'agent');
      element('span', role, '', owner(issue));
      if (issue.reviewRequired) element('p', info, '', issue.waiting.length
        ? 'Human approval after blockers clear.' : 'Human approval is outstanding.');
      if (issue.cancelled || !issue.wave)
        element('p', info, 'warning', issueStateText(issue));
      const primary = primaryPull(issue);
      const pullRows = issue.open.map((pull) => {
        const row = element('div', info, pull === primary ? 'facts pr' : 'facts pr full');
        link(row, 'PR #' + pull.number, pull.path);
        const [tone, checks] = checkStates.get(pull.ci) ?? ['neutral', 'Checks unknown'];
        element('span', row, 'pr-indicator', pull.stage + ' · ' + checks).dataset.tone = tone;
        return { row, pull };
      });
      addMergeActions(pullRows, 'https://github.com' + snapshot.path, issueLink.href, element, () => {});
      const waiting = blockers(issue);
      if (waiting.length) refs('Blocked by', waiting, '');
      const prerequisites = issue.after.filter((id) => !waiting.includes(id));
      const internal = prerequisites.filter((id) => byId.has(id));
      const external = prerequisites.filter((id) => outside.has(id));
      if (internal.length || !waiting.length) refs('Requires', internal, 'No internal prerequisites');
      if (external.length) refs('External', external, '');
      refs('Required by', issue.next, 'No dependants');
      const actions = element('div', info, 'sheet-actions');
      const launch = element('div', actions, 'launch' + (waiting.length || primary || issue.reviewRequired ? ' full' : ''));
      if (!issue.closed && !issue.cancelled)
        updateCodex = addCodexAction(launch, element, issueLink.href, 'https://github.com' + snapshot.path,
          (run, read) => noteRun(issue.path, run, read), issue.presentation.run);
      if (primary) {
        link(actions, (reviewPull(issue) ? 'Review PR' : 'View PR') + ' on GitHub ↗', primary.path);
      } else if (waiting.length) {
        const inspect = element('button', actions, '', 'Inspect blockers');
        inspect.onclick = () => {
          setExpanded(true);
          info.querySelector('.refs :is(button, a)')?.focus();
        };
      } else {
        link(actions, 'View issue on GitHub ↗', issue.path);
      }
      const details = element('div', info, 'full');
      const changes = snapshot.releaseAttributions?.[issue.id] ?? [];
      if (changes.length) {
        element('h4', details, 'release-detail', 'Release status');
        for (const change of changes) {
          const row = element('div', details, 'facts');
          releaseLink(row, issueChangeName(issue, change), '/' + change.repository + '/pull/' + change.number,
            ['detail', issue.id, change.repository, change.number]);
          element('span', row, '',
            change.release ? 'Released in ' + change.release.tag : releaseStates[change.state]);
        }
      }
      if (issue.labels.length) element('p', details, '', 'Labels · ' + issue.labels.join(', '));
      if (userAction) {
        issueLink.focus({ preventScroll: true });
        keepVisible();
      }
    }
    if (userAction) save();
  }

  header.addEventListener('click', () => choose(null, true));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selected && !document.querySelector('dialog[open]')) closeSheet();
  }, { signal });

  function layout() {
    edges = routeDependencies(plot, wires, all, svg);
    highlight(hovered ?? selected);
  }

  choose(selected);
  layout();
  observer?.disconnect();
  observer = new ResizeObserver(layout);
  observer.observe(rows);
  info.scrollTop = detailScroll;
  let restoreFocus = byId.get(focusedIssue)?.btn;
  if (focusedControl) restoreFocus = document.getElementById(focusedControl);
  else if (focusedRelease)
    restoreFocus = [...content.querySelectorAll('[data-release-focus]')]
      .find((link) => link.dataset.releaseFocus === focusedRelease);
  else if (focusedDescription && selected)
    restoreFocus = [...info.querySelectorAll('.description a')].find((link) => link.href === focusedDescription) ?? info;
  restoreFocus?.focus({ preventScroll: true });
  if (Number.isFinite(top)) scrollTo(0, top);
  else {
    const current = rows.querySelector('.r:has(.wave-cards:not([hidden]))');
    if (current && current.getBoundingClientRect().top > innerHeight / 2)
      current.scrollIntoView({ block: 'start' });
  }
}

let observer;
let outsideClickController;
let tabs;
let snapshot;
let waveLimit;
const refreshButton = document.getElementById('refresh');
const freshness = document.getElementById('freshness');
const feed = snapshots(showSnapshot, (...args) => tabs.setBadge(...args));

function boardEndpoint(path) {
  const endpoint = new URL(path, location.href);
  if (roadmap) endpoint.searchParams.set('roadmap', roadmap);
  return endpoint;
}

function update() {
  feed.refresh();
}

function showSnapshot(entry) {
  const saved = stale(entry);
  sync.textContent = [
    entry.warning,
    entry.refreshing ? 'Checking GitHub…' : '',
    Number.isFinite(Date.parse(entry.at))
      ? (saved ? 'Saved snapshot · ' : 'Last sync · ') + new Date(entry.at).toLocaleString()
      : entry.roadmap ? 'Snapshot time unavailable' : '',
  ].filter(Boolean).join(' · ') || 'Waiting for GitHub…';
  sync.classList.toggle('busy', entry.refreshing);
  refreshButton.disabled = entry.refreshing;
  if (entry.roadmap && (snapshot !== entry.roadmap || waveLimit !== entry.waveLimit)) {
    snapshot = entry.roadmap;
    waveLimit = entry.waveLimit;
    render(snapshot, waveLimit);
  }
}

function switchBoard(url, open, startup) {
  if (roadmap !== url || !url) {
    save();
    roadmap = url;
    storageKey = url && 'roadmap-tracker:context:v1:' + url;
    snapshot = null;
    content.replaceChildren();
    restoreBoard();
    document.getElementById('empty-tabs').hidden = Boolean(url);
    document.getElementById('roadmap-override-form').hidden = !url;
    freshness.hidden = !url;
    refreshButton.disabled = true;
    sync.classList.add('busy');
    sync.textContent = 'Checking GitHub…';
    document.title = url ? roadmapLabel(url) : 'Roadmap tracker';
    showGitHubAuth();
  }
  const reload = startup && performance.getEntriesByType('navigation')[0]?.type === 'reload';
  feed.select(url, open, reload);
}

async function showRoadmaps() {
  refreshButton.disabled = true;
  refreshButton.textContent = 'Refresh';
  sync.classList.add('busy');
  sync.textContent = 'Loading roadmaps…';
  const controls = document.querySelectorAll('.roadmap-bar button');
  for (const button of controls) button.disabled = true;
  try {
    const response = await fetch('/roadmaps', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error();
    const urls = await response.json();
    const build = response.headers.get('X-Tracker-Build');
    if (build) document.getElementById('build-sha').textContent = build;
    const requested = new URL(location.href).searchParams.get('roadmap')?.toLowerCase().replace(/\/$/, '');
    tabs = createTabs(urls, requested, switchBoard, () => dialog.showModal());
    tabs.start();
    for (const button of controls) button.disabled = false;
  } catch {
    sync.classList.remove('busy');
    sync.textContent = 'Cannot load registered roadmaps. Check your connection and permissions.';
    refreshButton.textContent = 'Retry';
    refreshButton.disabled = false;
  }
}

refreshButton.onclick = () => {
  if (!tabs) return showRoadmaps();
  feed.refresh(true);
};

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

let authRevision = 0;
async function showGitHubAuth() {
  const revision = ++authRevision;
  githubSignIn.hidden = githubSignOut.hidden = true;
  githubAuthStatus.textContent = 'Checking GitHub access…';
  const page = new URL(location.href);
  const failed = page.searchParams.has('github-auth');
  if (failed) {
    page.searchParams.delete('github-auth');
    history.replaceState(history.state, '', page);
  }
  try {
    const state = await githubAuthRequest('status');
    if (revision !== authRevision) return;
    githubSignIn.hidden = !state.available || Boolean(state.login);
    githubSignOut.hidden = !state.login;
    if (failed) githubAuthStatus.textContent = 'GitHub sign-in was unsuccessful.';
    else if (state.login) {
      const status = state.authorized ? 'authorized for this repository' :
        state.unavailable ? 'authorization unavailable' : 'read-only on this repository';
      githubAuthStatus.textContent = 'GitHub · ' + state.login + ' · ' + status;
    } else githubAuthStatus.textContent = state.available ? 'GitHub · Signed out' : 'GitHub · Read-only';
    if (!failed) return state;
  } catch {
    if (revision !== authRevision) return;
    githubAuthStatus.textContent = failed ? 'GitHub sign-in was unsuccessful.' : 'GitHub permissions unavailable.';
  }
  if (failed && !settingsDialog.open) openSettings(false);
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
      dialog.close();
      tabs.add(data.url);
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

cancelRoadmap.addEventListener('click', () => dialog.close());
cancelRepository.addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', (event) => {
  if (addingRoadmap) event.preventDefault();
});
dialog.addEventListener('close', () => {
  addingRoadmap = false;
  saveRoadmap.disabled = cancelRoadmap.disabled = browseRoadmap.disabled = false;
  input.readOnly = repositoryInput.readOnly = backToIssue.disabled = cancelRepository.disabled = false;
  saveRoadmap.textContent = 'Add roadmap';
  document.getElementById('registered-list').replaceChildren();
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
const codexModelStatus = document.getElementById('codex-model-status');
const retryCodexModels = document.getElementById('retry-codex-models');
const codexEffort = document.getElementById('codex-reasoning-effort');
const cleanupDefault = document.getElementById('cleanup-default');
const sharedFields = settingsDialog.querySelectorAll('fieldset:not(#codex-settings-form fieldset)');
let loadedSettings;
let loadedCodexSettings;
let modelCatalog;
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
  for (const field of sharedFields) field.disabled = busy || !loadedSettings;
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

function showCodexModels(selected) {
  const { models, loading, error } = modelCatalog;
  const saved = loadedCodexSettings.model;
  const missing = saved && !models.some(({ model }) => model === saved);
  codexModel.replaceChildren(new Option('Inherit from Codex', ''));
  if (missing) codexModel.add(new Option(saved + ' (saved)', saved));
  for (const { model, displayName } of models)
    codexModel.add(new Option(displayName, model));
  if (selected && selected !== saved && !models.some(({ model }) => model === selected))
    codexModel.add(new Option(selected + ' (not listed)', selected));
  codexModel.value = selected;
  codexModel.disabled = loading;
  codexModelStatus.textContent = loading ? 'Loading Codex models…' :
    error || (missing ? 'The saved model is no longer listed.' : '');
  retryCodexModels.hidden = loading || !codexModelStatus.textContent;
}

async function loadCodexModels(selected) {
  const catalog = modelCatalog = { models: [], loading: true };
  showCodexModels(selected);
  try {
    const response = await fetch('/codex-models', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error();
    const { models } = await response.json();
    if (!models.length) catalog.error = 'Codex returned no available models.';
    catalog.models = models;
  } catch {
    catalog.error = 'Could not load Codex models.';
  }
  // The operator can close and reopen Settings while discovery is in flight.
  if (catalog !== modelCatalog) return;
  catalog.loading = false;
  showCodexModels(codexModel.value);
}

retryCodexModels.addEventListener('click', () => loadCodexModels(codexModel.value));

function showCodexSettings(defaults) {
  loadedCodexSettings = defaults;
  if (!defaults) {
    modelCatalog = null;
    codexModel.replaceChildren();
    codexModelStatus.textContent = '';
    retryCodexModels.hidden = true;
  } else if (modelCatalog) {
    showCodexModels(defaults.model ?? '');
  } else {
    loadCodexModels(defaults.model ?? '');
  }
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
  if (!changedScope || changedScope === 'cleanup' || cleanupDefault.checked === loadedSettings?.cleanupAfterMerge)
    cleanupDefault.checked = data.cleanupAfterMerge;
  const previous = loadedSettings?.maxIssuesPerWave;
  const { trackerDefault, override, effective } = data.maxIssuesPerWave;
  const overrideValue = override === null ? '' : String(override);
  if (!changedScope || changedScope === 'tracker' || defaultLimit.value === String(previous?.trackerDefault))
    defaultLimit.value = trackerDefault;
  if (!changedScope || changedScope === 'roadmap' || overrideLimit.value === String(previous?.override ?? ''))
    overrideLimit.value = overrideValue;
  overrideLimit.placeholder = trackerDefault;
  inheritance.textContent = override === null ?
    `Inherited from tracker default (${effective}).` : `Roadmap override in use (${effective}).`;
  settingsRoadmap.textContent = 'Roadmap · ' + roadmapLabel(data.roadmap);
  clearOverride.disabled = override === null;
  loadedSettings = data;
}

document.getElementById('open-settings').addEventListener('click', () => openSettings(true));
async function openSettings(checkAuth) {
  loadedSettings = null;
  showCodexSettings(null);
  codexSettingsStatus.textContent = '';
  defaultLimit.value = overrideLimit.value = overrideLimit.placeholder = '';
  inheritance.textContent = '';
  settingsRoadmap.textContent = 'This roadmap';
  settingsStatus.textContent = 'Loading settings…';
  settingsDialog.showModal();
  if (checkAuth) showGitHubAuth();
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
}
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
    const data = await requestSettings(scope === 'cleanup'
      ? { name: 'cleanupAfterMerge', scope: 'tracker', value }
      : { name: 'maxIssuesPerWave', scope, value });
    showSettings(data, scope);
    if (scope !== 'cleanup') feed.settings(data.maxIssuesPerWave.effective);
    settingsStatus.textContent = 'Settings saved.';
  } catch (error) {
    settingsStatus.textContent = error.name === 'TimeoutError' ? 'Could not reach the tracker.' : error.message;
  } finally {
    setSettingsBusy(false);
    (focus.disabled ? overrideLimit : focus).focus();
  }
}

document.getElementById('cleanup-settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveSettings('cleanup', cleanupDefault.checked);
});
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
    model: codexModel.value || null,
    reasoningEffort: codexEffort.value || null,
  });
});
document.getElementById('reset-codex-defaults').addEventListener('click', () =>
  saveCodexSettings({ model: null, reasoningEffort: null }));

showRoadmaps();
