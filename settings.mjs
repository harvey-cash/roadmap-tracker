export const maxIssuesPerWave = { initial: 5, min: 1, max: 10, issueScope: 'roadmap' };

export const definitions = new Map([['maxIssuesPerWave', maxIssuesPerWave]]);

export const codexReasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

export function isCodexDefaults(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { model, reasoningEffort } = value;
  return (model === null || (typeof model === 'string' &&
    /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model))) &&
    (reasoningEffort === null || codexReasoningEfforts.includes(reasoningEffort));
}

export function isSettingValue(definition, value) {
  return Number.isInteger(value) && value >= definition.min && value <= definition.max;
}
