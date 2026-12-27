import { maxIssuesPerWave } from './settings.mjs';

export function isWaveComplete(cards) {
  return cards.length > 0 && cards.every((issue) => issue.closed === true);
}

export function schedule(issues, external, waveLimit = maxIssuesPerWave.initial) {
  const byId = new Map(
    issues.map((issue) => [
      issue.id,
      {
        ...issue,
        next: [],
        parents: [],
        ancestors: new Set(),
      },
    ]),
  );
  const outside = new Map(external.map((issue) => [issue.id, issue]));
  for (const issue of byId.values()) {
    for (const id of issue.after) {
      const parent = byId.get(id);
      if (parent) {
        parent.next.push(issue.id);
        issue.parents.push(id);
      }
    }
  }
  const unplaced = new Set(byId.keys());
  const waves = [];
  while (unplaced.size) {
    const row = [...unplaced]
      .filter((id) => byId.get(id).parents.every((parent) => !unplaced.has(parent)))
      .slice(0, waveLimit);
    if (!row.length) break;
    const wave = waves.length + 1;
    const cards = row.map((id) => {
      const issue = byId.get(id);
      const ancestorsOfParents = new Set(
        issue.parents.flatMap((parent) => [...byId.get(parent).ancestors]),
      );
      issue.visible = issue.parents.filter((parent) => !ancestorsOfParents.has(parent));
      issue.ancestors = new Set([...issue.after, ...ancestorsOfParents]);
      issue.waiting = [...issue.ancestors].filter((parent) => {
        const dependency = byId.get(parent) || outside.get(parent);
        return dependency?.status !== 'done' || dependency.reviewRequired;
      });
      issue.ready =
        issue.status === 'todo' && !issue.cancelled && !issue.reviewRequired && !issue.waiting.length;
      issue.wave = wave;
      unplaced.delete(id);
      return issue;
    });
    waves.push(cards);
  }

  // Separate members of cycles from their downstream consumers.
  const unscheduled = [...unplaced].map((id) => {
    const issue = byId.get(id);
    const visited = new Set();
    const queue = [...issue.parents];
    while (queue.length) {
      const parent = queue.pop();
      if (parent === issue.id) {
        issue.cycle = true;
        break;
      }
      if (!unplaced.has(parent) || visited.has(parent)) continue;
      visited.add(parent);
      queue.push(...byId.get(parent).parents);
    }
    issue.visible = [];
    issue.waiting = issue.parents.filter((parent) => unplaced.has(parent));
    issue.ready = false;
    return issue;
  });
  return { waves, unscheduled, byId, outside };
}
