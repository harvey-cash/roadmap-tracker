import { maxIssuesPerWave } from './settings.mjs';

export function isWaveComplete(cards) {
  return cards.length > 0 && cards.every((issue) => issue.closed === true);
}

function placeWaves(byId, waveLimit, previous) {
  const planned = new Map();
  const locked = new Map();
  const order = new Map([...byId.keys()].map((id, index) => [id, index]));
  for (const [wave, ids] of previous) {
    const members = ids.map((id) => byId.get(id)).filter(Boolean);
    for (const issue of members) planned.set(issue.id, wave);
    if (isWaveComplete(members)) locked.set(wave, members.map((issue) => issue.id));
  }

  for (;;) {
    const unplaced = new Set(byId.keys());
    const reserved = new Set([...locked.values()].flat());
    const remainingLocks = new Map(locked);
    const eligible = (id) => byId.get(id).parents.every((parent) => !unplaced.has(parent));
    const rows = [];
    let invalidWave;
    for (let wave = 1; unplaced.size; wave++) {
      let row = remainingLocks.get(wave);
      if (row) {
        if (!row.every(eligible)) {
          invalidWave = wave;
          break;
        }
        remainingLocks.delete(wave);
      } else {
        const priority = (id) => {
          const previousWave = planned.get(id);
          if (previousWave === undefined) return 1;
          return previousWave <= wave ? 0 : 2;
        };
        row = [...unplaced]
          .filter((id) => !reserved.has(id) && eligible(id))
          .sort((a, b) => priority(a) - priority(b))
          .slice(0, waveLimit)
          .sort((a, b) => order.get(a) - order.get(b));
      }
      if (!row.length) {
        const next = remainingLocks.keys().next().value;
        if (next === undefined) break;
        // A removed row can leave a gap before the next completed wave.
        wave = next - 1;
        continue;
      }
      rows.push([wave, row]);
      for (const id of row) unplaced.delete(id);
    }
    if (invalidWave === undefined) return { rows, unplaced };
    // Replay after releasing an impossible placement so formerly reserved issues can backfill.
    locked.delete(invalidWave);
  }
}

// Older saved snapshots can still carry active approval flags on closed issues.
function withoutClosedApproval(issue) {
  return issue.closed === true && issue.reviewRequired ? { ...issue, reviewRequired: false } : issue;
}

export function schedule(issues, external, waveLimit = maxIssuesPerWave.initial, previous = []) {
  const byId = new Map(
    issues.map((issue) => [
      issue.id,
      {
        ...withoutClosedApproval(issue),
        next: [],
        parents: [],
        ancestors: new Set(),
      },
    ]),
  );
  const outside = new Map(external.map((issue) => [issue.id, withoutClosedApproval(issue)]));
  for (const issue of byId.values()) {
    for (const id of issue.after) {
      const parent = byId.get(id);
      if (parent) {
        parent.next.push(issue.id);
        issue.parents.push(id);
      }
    }
  }
  const isBlocking = (id) => {
    const dependency = byId.get(id) || outside.get(id);
    return dependency?.status !== 'done' || dependency.reviewRequired;
  };
  const { rows, unplaced } = placeWaves(byId, waveLimit, previous);
  const waves = rows.map(([wave, row]) =>
    row.map((id) => {
      const issue = byId.get(id);
      const ancestorsOfParents = new Set(
        issue.parents.flatMap((parent) => [...byId.get(parent).ancestors]),
      );
      issue.visible = issue.parents.filter((parent) => !ancestorsOfParents.has(parent));
      issue.ancestors = new Set([...issue.after, ...ancestorsOfParents]);
      issue.waiting = [...issue.ancestors].filter(isBlocking);
      issue.ready =
        issue.status === 'todo' && !issue.cancelled && !issue.reviewRequired && !issue.waiting.length;
      issue.wave = wave;
      return issue;
    }),
  );

  // Separate members of cycles from their downstream consumers.
  const unscheduled = [...unplaced].map((id) => {
    const issue = byId.get(id);
    // A cycle prevents placement even when its dependencies have finished.
    // Iterating the growing set visits each prerequisite once, including external ones.
    issue.ancestors = new Set(issue.after);
    for (const parent of issue.ancestors) {
      const dependency = byId.get(parent);
      if (dependency) for (const ancestor of dependency.after) issue.ancestors.add(ancestor);
    }
    if (issue.ancestors.delete(id)) issue.cycle = true;
    issue.visible = [];
    issue.waiting = [...issue.ancestors].filter(isBlocking);
    issue.ready = false;
    return issue;
  });
  return { waves, unscheduled, byId, outside };
}
