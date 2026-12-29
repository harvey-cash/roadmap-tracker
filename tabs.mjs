const storageKey = 'roadmap-tracker:tabs:v1';

function restore(registered) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved?.open) && saved.open.every((url) => typeof url === 'string')) {
      const open = [...new Set(saved.open.filter((url) => registered.includes(url)))];
      const names = new Map();
      for (const url of registered) {
        const name = saved.names?.[url];
        if (typeof name === 'string' && name.trim()) names.set(url, name.trim().slice(0, 60));
      }
      return { open, names, active: open.includes(saved.active) ? saved.active : open[0] };
    }
  } catch {
    // Invalid or disabled storage must not prevent using the current window.
  }
  return { open: [...registered], active: registered[0], names: new Map() };
}

export function roadmapLabel(url) {
  return new URL(url).pathname.slice(1).replace('/issues/', ' #');
}

const get = (id) => document.getElementById(id);
function button(parent, text, action) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = text;
  control.addEventListener('click', action);
  parent.append(control);
  return control;
}

export function createTabs(registered, requested, change, register) {
  const nav = get('roadmaps');
  const menu = get('tab-menu');
  const touchLayout = matchMedia('(max-width: 560px), (any-pointer: coarse)');
  const manager = get('tab-dialog');
  const list = get('tab-list');
  const rename = get('rename-dialog');
  const input = get('tab-name');
  const picker = get('registered-list');
  const { open, names, active: initial } = restore(registered);
  let active = initial;
  let editing;
  let dragged;
  let menuTarget;
  const badges = new Map();
  const title = (url) => names.get(url) || roadmapLabel(url);
  const tab = (url) => nav.children[open.indexOf(url)]?.firstElementChild;
  const boardUrl = (url) => url ? '/?' + new URLSearchParams({ roadmap: url }) : '/';

  function badge(node, url) {
    const { needs, stale, working } = badges.get(url) ?? {};
    const unknown = needs === undefined;
    node.hidden = needs === 0;
    node.textContent = unknown ? '…' : node.hidden ? '' : needs + (stale ? '?' : '');
    node.className = needs ? 'badge amber' : 'badge';
    node.title = unknown ? 'Attention count unavailable' :
      (stale ? 'Saved count · ' : '') + needs + ' need your attention';
    node.previousElementSibling.hidden = !working;
    node.parentElement.setAttribute('aria-label', title(url) + (working ? ' · Codex working' : '') + ' · ' + node.title);
  }

  function label(node, url) {
    node.dataset.board = url;
    node.title = roadmapLabel(url);
    const name = document.createElement('span');
    node.append(name);
    if (node.tagName === 'A' && !names.has(url)) {
      const [, , repo, , number] = new URL(url).pathname.split('/');
      name.textContent = repo;
      const suffix = document.createElement('span');
      suffix.textContent = '#' + number;
      suffix.className = 'tab-number';
      node.append(suffix);
    } else name.textContent = title(url);
    if (open.includes(url)) {
      const spinner = document.createElement('span');
      spinner.className = 'codex-working';
      spinner.title = 'Codex working';
      const count = document.createElement('span');
      node.append(spinner, count);
      badge(count, url);
    }
    if (url === active) node.setAttribute('aria-current', 'page');
  }

  function paint(focus) {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ active, open, names: Object.fromEntries(names) }));
    } catch {
      // Keep session state in memory.
    }
    dismissMenu();
    dragged = null;
    nav.replaceChildren();
    for (const url of open) {
      const group = document.createElement('div');
      group.className = 'roadmap-tab';
      const item = document.createElement('a');
      item.setAttribute('aria-haspopup', 'menu');
      group.append(item);
      const remove = button(group, '×', () => close(url));
      remove.hidden = touchLayout.matches;
      remove.title = 'Close ' + title(url);
      remove.setAttribute('aria-label', remove.title);
      group.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        showMenu(url, event.clientX, event.clientY);
      });
      item.href = boardUrl(url);
      label(item, url);
      item.addEventListener('click', (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        activate(url);
      });
      item.addEventListener('dragstart', (event) => {
        dragged = url;
        event.dataTransfer.effectAllowed = 'move';
      });
      item.addEventListener('dragend', () => {
        dragged = null;
        nav.querySelector('[data-drop]')?.removeAttribute('data-drop');
      });
      group.addEventListener('dragover', (event) => {
        if (!dragged || dragged === url) return;
        event.preventDefault();
        group.dataset.drop = open.indexOf(dragged) < open.indexOf(url) ? 'after' : 'before';
      });
      group.addEventListener('dragleave', (event) => {
        if (!group.contains(event.relatedTarget)) delete group.dataset.drop;
      });
      group.addEventListener('drop', (event) => {
        event.preventDefault();
        if (dragged) move(dragged, open.indexOf(url));
      });
      nav.append(group);
    }
    nav.hidden = false;
    if (focus) tab(focus)?.focus({ preventScroll: true });
    reveal(focus || active);
    if (manager.open) manage(focus);
  }

  function reveal(url) {
    const item = tab(url)?.parentElement;
    if (!item) return;
    const { left, right } = item.getBoundingClientRect();
    const bounds = nav.getBoundingClientRect();
    if (right > bounds.right) nav.scrollLeft += right - bounds.right;
    if (left < bounds.left) nav.scrollLeft -= bounds.left - left;
  }

  function activate(url, startup = false) {
    if (url && !open.includes(url)) open.push(url);
    active = url;
    manager.close();
    if (!startup) history.replaceState(null, '', boardUrl(url));
    paint(startup ? null : url);
    change(active, open, startup);
  }

  function close(url) {
    const index = open.indexOf(url);
    open.splice(index, 1);
    const next = open[index] ?? open[index - 1];
    if (url === active) {
      active = next;
      history.replaceState(null, '', boardUrl(active));
    }
    if (!next) manager.close();
    paint(next);
    change(active, open);
    if (!next) get('manage-tabs').focus();
  }

  function move(url, index) {
    if (index < 0 || index >= open.length) return;
    open.splice(open.indexOf(url), 1);
    open.splice(index, 0, url);
    paint(url);
  }

  function edit(url) {
    editing = url;
    input.value = title(url);
    rename.showModal();
    input.select();
  }
  get('cancel-rename').onclick = () => rename.close();
  get('rename-form').onsubmit = (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (value) names.set(editing, value);
    else names.delete(editing);
    rename.close();
    paint(editing);
  };

  function focusTab(url) {
    tab(url).focus({ preventScroll: true });
    reveal(url);
  }

  function dismissMenu(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    if (restoreFocus) focusTab(menuTarget);
    menuTarget = null;
  }

  function showMenu(url, x, y) {
    menuTarget = url;
    menu.setAttribute('aria-label', title(url));
    menu.replaceChildren();
    function action(text, run, disabled = false) {
      const control = button(menu, text, () => {
        dismissMenu(true);
        run();
      });
      control.setAttribute('role', 'menuitem');
      control.tabIndex = -1;
      control.disabled = disabled;
    }
    const index = open.indexOf(url);
    action('Rename', () => edit(url));
    action('Move left', () => move(url, index - 1), index === 0);
    action('Move right', () => move(url, index + 1), index === open.length - 1);
    action('Close', () => close(url));
    menu.hidden = false;
    menu.style.left = Math.max(0, Math.min(x, document.documentElement.clientWidth - menu.offsetWidth)) + 'px';
    menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight)) + 'px';
    menu.firstElementChild.focus();
  }

  // Keep Escape available even after a click on a disabled item or menu padding.
  menu.addEventListener('mousedown', (event) => event.preventDefault());
  menu.addEventListener('keydown', (event) => {
    const items = [...menu.querySelectorAll(':enabled')];
    const index = items.indexOf(event.target);
    event.stopPropagation();
    if (event.key === 'Tab') return dismissMenu(true);
    if (event.key === 'Escape') dismissMenu(true);
    else if (event.key === 'Home') items[0].focus();
    else if (event.key === 'End') items.at(-1).focus();
    else if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
    else if (event.key === 'ArrowUp') items.at(index - 1).focus();
    else return;
    event.preventDefault();
  });
  document.addEventListener('focusin', (event) => {
    if (!menu.contains(event.target)) dismissMenu();
  });
  document.addEventListener('click', (event) => {
    if (!menu.contains(event.target)) dismissMenu(true);
  });
  window.addEventListener('resize', () => dismissMenu(true));
  touchLayout.addEventListener('change', () => {
    dismissMenu(true);
    for (const remove of nav.querySelectorAll('button')) {
      if (document.activeElement === remove) remove.previousElementSibling.focus();
      remove.hidden = touchLayout.matches;
    }
    if (manager.open) {
      manage();
      if (!touchLayout.matches) get('close-tabs').focus();
    }
    revealCurrent();
  });

  nav.addEventListener('keydown', (event) => {
    const url = event.target.dataset.board;
    if (!url || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = open.indexOf(url);
    const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const { left, bottom } = event.target.getBoundingClientRect();
      showMenu(url, left, bottom);
    } else if (direction && event.shiftKey) move(url, index + direction);
    else if (direction) focusTab(open[(index + direction + open.length) % open.length]);
    else if (event.key === 'Home') focusTab(open[0]);
    else if (event.key === 'End') focusTab(open.at(-1));
    else if (event.key === ' ') activate(url);
    else if (event.key === 'Delete') close(url);
    else if (event.key === 'F2') edit(url);
    else return; // Enter activates links natively.
    event.preventDefault();
  });
  function revealCurrent() {
    const focused = document.activeElement.closest('.roadmap-tab');
    reveal(focused?.firstElementChild.dataset.board ?? menuTarget ?? active);
  }
  new ResizeObserver(revealCurrent).observe(nav);

  function registeredList(parent, urls, heading) {
    if (!urls.length) return;
    const title = document.createElement('h3');
    title.textContent = heading;
    parent.append(title);
    for (const url of urls) {
      const item = button(parent, '', () => {
        get('roadmap-dialog').close();
        activate(url);
      });
      label(item, url);
      if (!open.includes(url)) item.append('Reopen');
    }
  }

  function manage(focus = active) {
    list.replaceChildren();
    for (const [index, url] of open.entries()) {
      const row = document.createElement('div');
      list.append(row);
      label(button(row, '', () => activate(url)), url);
      if (!touchLayout.matches) continue;
      const more = button(row, '•••', () => manage(focus === url ? null : url));
      more.setAttribute('aria-label', 'Manage ' + title(url));
      more.setAttribute('aria-expanded', String(focus === url));
      if (focus === url) {
        const actions = document.createElement('div');
        actions.className = 'tab-actions';
        list.append(actions);
        button(actions, '← Left', () => move(url, index - 1)).disabled = index === 0;
        button(actions, 'Right →', () => move(url, index + 1)).disabled = index === open.length - 1;
        button(actions, 'Rename', () => edit(url));
        button(actions, 'Close tab', () => close(url));
        more.focus();
      }
    }
    registeredList(list, registered.filter((url) => !open.includes(url)), 'Registered roadmaps · Closed');
    if (!focus) get('close-tabs').focus();
  }

  get('manage-tabs').onclick = get('reopen').onclick = () => {
    manage();
    manager.showModal();
  };
  get('close-tabs').onclick = () => manager.close();
  get('register-tab').onclick = get('empty-register').onclick = () => {
    manager.close();
    register();
  };
  get('add-roadmap').onclick = () => {
    picker.replaceChildren();
    registeredList(picker, registered, 'Registered roadmaps');
    register();
  };

  return {
    start() {
      activate(registered.includes(requested) ? requested : active, true);
    },
    add(url) {
      if (!registered.includes(url)) registered.push(url);
      activate(url);
    },
    setBadge(url, needs, stale, working) {
      const last = badges.get(url);
      if (last && last.needs === needs && last.stale === stale && last.working === working) return;
      badges.set(url, { needs, stale, working });
      for (const count of document.querySelectorAll('[data-board] > .badge'))
        if (count.parentElement.dataset.board === url) badge(count, url);
      revealCurrent();
    },
  };
}
