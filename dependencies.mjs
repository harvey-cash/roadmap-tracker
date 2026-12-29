// Route only between displayed cards. A collapsed history has no visible
// endpoints, and routing all its dependencies to one disclosure obscures it.
export function routeDependencies(plot, wires, issues, svg) {
  const edges = [];
  wires.replaceChildren();
  const bounds = plot.getBoundingClientRect();
  const boxes = new Map();
  for (const { id, btn } of issues) {
    const box = btn.getBoundingClientRect();
    if (box.width) boxes.set(id, box);
  }
  for (const issue of issues) {
    const to = boxes.get(issue.id);
    if (!to) continue;
    const inputs = issue.visible.filter((id) => boxes.has(id))
      .sort((a, b) => boxes.get(a).left - boxes.get(b).left);
    inputs.forEach((id, index) => {
      const from = boxes.get(id);
      const spread = index - (inputs.length - 1) / 2;
      const x = to.left - bounds.left + to.width / 2 + spread * Math.min(13, (to.width - 16) / inputs.length);
      const y = to.top - bounds.top - 5;
      const startX = from.left - bounds.left + from.width / 2;
      const startY = from.bottom - bounds.top;
      const node = svg('g', wires, { 'data-from': id, 'data-to': issue.id });
      let path = 'M' + startX + ' ' + startY + ' v6';
      // Long hops and reversed blockers share the nearest gutter. Keep
      // horizontal segments in the gaps above and below the card rows.
      if (y <= startY || y - startY >= 70) {
        const lane = startX + x > bounds.width ? bounds.width - 10 : 10;
        path += ' H' + lane + ' V' + (y - 4);
        node.classList.add('detour');
      }
      svg('path', node, { d: path + ' H' + x + ' V' + y });
      svg('path', node, { class: 'wing', d: 'M' + x + ' ' + y + ' m-3 -1 3 5 3 -5Z' });
      edges.push({ node, from: id, to: issue.id });
    });
  }
  return edges;
}
