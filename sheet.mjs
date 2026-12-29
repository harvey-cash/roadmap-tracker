import MarkdownIt from './markdown-it.mjs';

// Keep raw HTML inert and never fetch embedded images from an issue.
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true }).disable(['image', 'table']);
markdown.validateLink = (href) => /^https?:\/\//i.test(href) && URL.canParse(href);

export function issueDescription(info, element, body) {
  const description = element('div', info, 'description');
  if (body?.trim()) {
    description.innerHTML = markdown.render(body);
    for (const link of description.querySelectorAll('a')) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  } else {
    description.textContent = body == null ? 'Description unavailable' : 'No description provided';
    description.classList.add('empty');
  }
  return description;
}

// Keep the scrollable body independent from the drag target and sticky controls.
export function sheetControls(info, element, expanded, onChange, close) {
  const controls = element('div', info, 'sheet-controls');
  const toggle = element('button', controls, 'sheet-toggle');
  toggle.id = 'detail-toggle';
  const more = element('span', controls, 'more-description', 'More text');
  more.hidden = true;
  const dismiss = element('button', controls, '', '×');
  dismiss.id = 'detail-close';
  dismiss.setAttribute('aria-label', 'Close issue details');
  dismiss.onclick = close;
  function set(open) {
    expanded = open;
    info.classList.toggle('expanded', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Collapse' : 'Expand';
    info.scrollTop = 0;
    onChange(open);
  }
  set(expanded);
  let start;
  let dragged = false;
  toggle.onpointerdown = (event) => {
    if (!event.isPrimary) return;
    dragged = false;
    start = event.clientY;
    toggle.setPointerCapture(event.pointerId);
  };
  toggle.onpointercancel = () => { start = undefined; };
  toggle.onpointerup = (event) => {
    if (start === undefined || !event.isPrimary) return;
    const delta = event.clientY - start;
    start = undefined;
    if (Math.abs(delta) < 28) return;
    dragged = true;
    if (delta > 0 && !expanded) close();
    else set(delta < 0);
  };
  toggle.onclick = (event) => {
    if (!dragged || event.detail === 0) set(!expanded);
    dragged = false;
  };
  return set;
}
