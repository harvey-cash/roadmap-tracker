export const maxIssuesPerWave = { initial: 5, min: 1, max: 10, issueScope: 'roadmap' };

export const definitions = new Map([['maxIssuesPerWave', maxIssuesPerWave]]);

export function isSettingValue(definition, value) {
  return Number.isInteger(value) && value >= definition.min && value <= definition.max;
}
