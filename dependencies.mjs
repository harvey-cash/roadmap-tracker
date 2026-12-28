// Measure the actual wrapped rows rather than assuming one row per wave.
// A collapsed wave's disclosure serves as the endpoint for its hidden cards.
export function routeDependencies(plot, wires, issues, svg) {
  const edges = [];
  wires.replaceChildren();
  const bounds = plot.getBoundingClientRect();
  const mobile = getComputedStyle(plot).getPropertyValue('--columns').trim() === '1';
  const boxes = new Map(issues.map(({ id, btn, disclosure }) => {
    const collapsed = disclosure?.getAttribute('aria-expanded') === 'false';
    const anchor = collapsed ? disclosure : btn;
    return [id, { box: anchor.getBoundingClientRect(), collapsed }];
  }));
  for (const issue of issues) {
    const { box: to, collapsed } = boxes.get(issue.id);
    const inputs = issue.visible.slice().sort((a, b) => boxes.get(a).box.left - boxes.get(b).box.left);
    inputs.forEach((id, index) => {
      const source = boxes.get(id);
      const from = source.box;
      const spread = index - (inputs.length - 1) / 2;
      const lane = 3 + ((issue.number + index) % 5) * 3;
      let path, tip;
      if (mobile || collapsed || source.collapsed) {
        const x = to.left - bounds.left - 5;
        const y = to.top - bounds.top + to.height / 2 + spread * Math.min(6, (to.height - 12) / inputs.length);
        const startX = from.left - bounds.left;
        const startY = from.top - bounds.top + from.height / 2;
        // A wrapped desktop card may have a sibling to its left.
        const start = mobile || source.collapsed
          ? 'M' + startX + ' ' + startY
          : 'M' + (startX + from.width / 2) + ' ' + (from.bottom - bounds.top) + ' v6';
        if (mobile || collapsed) {
          path = start + ' H' + lane + ' V' + y + ' H' + x;
          tip = 'M' + x + ' ' + y + ' m-1 -3 5 3 -5 3Z';
        } else {
          const endX = x + 5 + to.width / 2;
          const endY = to.top - bounds.top - 5;
          path = start + ' H' + lane + ' V' + (endY - 4) + ' H' + endX + ' V' + endY;
          tip = 'M' + endX + ' ' + endY + ' m-3 -1 3 5 3 -5Z';
        }
      } else {
        const x = to.left - bounds.left + to.width / 2 + spread * Math.min(13, (to.width - 16) / inputs.length);
        const y = to.top - bounds.top - 5;
        const startX = from.left - bounds.left + from.width / 2;
        const startY = from.bottom - bounds.top;
        // Use the side lane for long hops and in-progress cards beside or above their blockers.
        const direct = y > startY && y - startY < 70;
        const turn = direct ? '' : ' H' + lane + ' V' + (y - 4);
        path = 'M' + startX + ' ' + startY + ' v6' + turn + ' H' + x + ' V' + y;
        tip = 'M' + x + ' ' + y + ' m-3 -1 3 5 3 -5Z';
      }
      const node = svg('g', wires, { 'data-from': id, 'data-to': issue.id });
      svg('path', node, { d: path });
      svg('path', node, { class: 'wing', d: tip });
      edges.push({ node, from: id, to: issue.id });
    });
  }
  return edges;
}
