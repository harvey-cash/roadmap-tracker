export const maxIssuesPerWave = { initial: 5, min: 1, max: 10, issueScope: 'roadmap' };

export const mergeMethods = new Map([
  ['merge', 'Merge commit'],
  ['squash', 'Squash and merge'],
  ['rebase', 'Rebase and merge'],
]);

export function unavailableMethod(method) {
  return mergeMethods.get(method) + ' is unavailable here. Change the merge method in Settings → Pull requests.';
}

export const definitions = new Map([
  ['maxIssuesPerWave', maxIssuesPerWave],
  ['mergeMethod', { initial: 'merge', choices: mergeMethods }],
  ['cleanupAfterMerge', { initial: false }],
]);

export const codexReasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

export function isCodexModel(model) {
  return typeof model === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model);
}

export function isCodexDefaults(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { model, reasoningEffort } = value;
  return (model === null || isCodexModel(model)) &&
    (reasoningEffort === null || codexReasoningEfforts.includes(reasoningEffort));
}

export function isSettingValue(definition, value) {
  if (definition.choices) return definition.choices.has(value);
  if (typeof definition.initial === 'boolean') return typeof value === 'boolean';
  return Number.isInteger(value) && value >= definition.min && value <= definition.max;
}
