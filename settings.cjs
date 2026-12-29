const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { dirname } = require('node:path');
const { parseIssueUrl } = require('./roadmaps.cjs');
const { definitions, isCodexDefaults, isSettingValue } = require('./settings.mjs');

function entries(object) {
  if (!object || typeof object !== 'object' || Array.isArray(object))
    throw Error('Invalid tracker settings');
  return Object.entries(object);
}

function checkValues(values, override = false) {
  for (const [name, value] of entries(values)) {
    const definition = definitions.get(name);
    if (!definition || (override && !definition.issueScope) ||
        !isSettingValue(definition, value))
      throw Error('Invalid tracker setting: ' + name);
  }
}

function loadSettings(path) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { defaults: {}, overrides: {} };
    throw Error('Could not load tracker settings', { cause: error });
  }
  checkValues(data?.defaults);
  if (Object.hasOwn(data, 'codexDefaults') && !isCodexDefaults(data.codexDefaults))
    throw Error('Invalid Codex defaults');
  if (Object.hasOwn(data, 'codexOverrides')) {
    for (const [url, values] of entries(data.codexOverrides)) {
      if (parseIssueUrl(url)?.url !== url || !isCodexDefaults(values))
        throw Error('Invalid Codex issue override');
    }
  }
  for (const [url, values] of entries(data.overrides)) {
    if (parseIssueUrl(url)?.url !== url) throw Error('Invalid tracker settings issue URL');
    checkValues(values, true);
  }
  return data;
}

function openSettings(path) {
  let data = loadSettings(path);
  let pending = Promise.resolve();

  function get(name, issueScope, url) {
    const definition = definitions.get(name);
    const trackerDefault = data.defaults[name] ?? definition.initial;
    const override = definition.issueScope === issueScope ? data.overrides[url]?.[name] ?? null : null;
    return { trackerDefault, override, effective: override ?? trackerDefault };
  }

  function update(patch) {
    // Serialize patches so concurrent edits start from the latest committed file.
    const write = pending.then(async () => {
      const next = structuredClone(data);
      patch(next);
      await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await fs.writeFile(path + '.tmp', JSON.stringify(next) + '\n', { mode: 0o600 });
      await fs.rename(path + '.tmp', path);
      data = next;
    });
    pending = write.catch(() => {});
    return write;
  }

  function save(name, value, url) {
    return update((next) => {
      if (!url) {
        next.defaults[name] = value;
      } else if (value === null) {
        if (next.overrides[url]) {
          delete next.overrides[url][name];
          if (Object.keys(next.overrides[url]).length === 0) delete next.overrides[url];
        }
      } else {
        (next.overrides[url] ??= {})[name] = value;
      }
    });
  }

  function getCodexDefaults() {
    return { model: null, reasoningEffort: null, ...data.codexDefaults };
  }

  function getCodexSettings(url) {
    const trackerDefault = getCodexDefaults();
    const override = data.codexOverrides?.[url] ?? { model: null, reasoningEffort: null };
    const effective = {
      model: override.model ?? trackerDefault.model,
      reasoningEffort: override.reasoningEffort ?? trackerDefault.reasoningEffort,
    };
    return { trackerDefault, override, effective };
  }

  function saveCodexSettings(values, url) {
    return update((next) => {
      if (!url) next.codexDefaults = values;
      else if (values.model === null && values.reasoningEffort === null)
        delete next.codexOverrides?.[url];
      else (next.codexOverrides ??= {})[url] = values;
    });
  }

  return { get, save, getCodexDefaults, getCodexSettings, saveCodexSettings };
}

module.exports = { openSettings };
