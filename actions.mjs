const glyphs = {
  warning: 'M8 1.5 15 14H1ZM8 6v3m0 2.5v.1',
  todo: 'M5 8a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  doing: 'M8 2.5a5.5 5.5 0 1 1-5.5 5.5',
  pr: 'M4 4v8m8-1V6a2 2 0 0 0-2-2H8m2-2L8 4l2 2M2.5 4a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0m8 8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0',
  done: 'm3 8 3 3 7-7',
  you: 'M8 2 14 8 8 14 2 8Z',
  agent: 'M8 2v3m0 6v3M2 8h3m6 0h3M5 5h6v6H5Z',
  start: 'M4 2.5 13 8 4 13.5Z',
  stop: 'M3 3h10v10H3Z',
  shield: 'M8 1.5 14 4v4q0 4-6 6.5Q2 12 2 8V4Z M8 5v3m0 2v.1',
  merge: 'M4 5v6m0-6c0 4 4 5 6.5 5M2.5 3.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0m0 9a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M10.5 10a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0',
  refresh: 'M14 2v4h-4m4 0a6 6 0 1 0-.5 5',
  external: 'M9 2h5v5M14 2 7 9M6 3H2v11h11v-4',
  settings: 'M2 5h2m4 0h6M2 11h6m4 0h2M4 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0m4 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  cancel: 'M3 3l10 10M13 3 3 13',
  clear: 'M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4m2-4v4',
};

export function svg(tag, parent, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  parent.append(node);
  return node;
}

export function addIcon(parent, key) {
  const shape = svg('svg', parent, {
    width: 16,
    height: 16,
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
  parent.prepend(shape);
}

export function action(control, key, tone = 'secondary') {
  control.classList.add('action', tone);
  addIcon(control, key);
  return control;
}
