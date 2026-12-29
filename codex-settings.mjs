import { action } from './actions.mjs';
import { codexReasoningEfforts } from './settings.mjs';

export async function requestCodexSettings(values, endpoint = '/codex-settings') {
  const response = await fetch(endpoint, {
    method: values ? 'POST' : 'GET',
    headers: values ? { 'Content-Type': 'application/json' } : {},
    body: values ? JSON.stringify(values) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (!values && endpoint === '/codex-settings' && [403, 404].includes(response.status)) return null;
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Codex settings are unavailable. Try again.');
  return data;
}

export function codexSelectors(codexModel, codexModelStatus, retryCodexModels, codexEffort) {
  let loadedCodexSettings;
  let modelCatalog;
  let modelLabel;
  for (const effort of codexReasoningEfforts)
    codexEffort.add(new Option(effort, effort));

  function showCodexModels(selected) {
    const { models, loading, error } = modelCatalog;
    const saved = loadedCodexSettings.model;
    const missing = saved && !models.some(({ model }) => model === saved);
    codexModel.replaceChildren(new Option(modelLabel, ''));
    if (missing) codexModel.add(new Option(saved + ' (saved)', saved));
    for (const { model, displayName } of models)
      codexModel.add(new Option(displayName, model));
    if (selected && selected !== saved && !models.some(({ model }) => model === selected))
      codexModel.add(new Option(selected + ' (not listed)', selected));
    codexModel.value = selected;
    codexModel.disabled = loading;
    codexModelStatus.textContent = loading ? 'Loading Codex models…' :
      error || (missing ? 'The saved model is no longer listed.' : '');
    retryCodexModels.hidden = loading || !codexModelStatus.textContent;
  }

  async function loadCodexModels(selected) {
    const catalog = modelCatalog = { models: [], loading: true };
    showCodexModels(selected);
    try {
      const response = await fetch('/codex-models', { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error();
      const { models } = await response.json();
      if (!models.length) catalog.error = 'Codex returned no available models.';
      catalog.models = models;
    } catch {
      catalog.error = 'Could not load Codex models.';
    }
    // The operator can close and reopen Settings while discovery is in flight.
    if (catalog !== modelCatalog) return;
    catalog.loading = false;
    showCodexModels(codexModel.value);
  }

  retryCodexModels.addEventListener('click', () => loadCodexModels(codexModel.value));

  return function showCodexSettings(defaults, inherited) {
    modelLabel = inherited ? 'Inherit · ' + (inherited.model ?? 'Codex') : 'Inherit from Codex';
    if (inherited) codexEffort.options[0].text = 'Inherit · ' + (inherited.reasoningEffort ?? 'Codex');
    loadedCodexSettings = defaults;
    if (!defaults) {
      modelCatalog = null;
      codexModel.replaceChildren();
      codexModelStatus.textContent = '';
      retryCodexModels.hidden = true;
    } else if (modelCatalog) {
      showCodexModels(defaults.model ?? '');
    } else {
      loadCodexModels(defaults.model ?? '');
    }
    codexEffort.value = defaults?.reasoningEffort ?? '';
  };
}

export function describeCodexSettings({ model, reasoningEffort }) {
  return 'Model: ' + (model ?? 'Codex configuration') + ' · Reasoning effort: ' +
    (reasoningEffort ?? 'Codex configuration');
}

export function issueSettingsEditor(section, element, endpoint, close) {
  const form = element('form', section, 'codex-issue-settings');
  form.hidden = true;
  const fields = element('fieldset', form);
  element('legend', fields, '', 'Codex settings for this issue');
  element('p', fields, '', 'Applies to future runs on every roadmap containing this issue.');
  const inherited = element('p', fields);
  const model = element('select', element('label', fields, '', 'Issue model'));
  const modelStatus = element('p', fields);
  modelStatus.setAttribute('aria-live', 'polite');
  const retry = action(element('button', fields, '', 'Retry loading models'), 'refresh');
  retry.type = 'button';
  const effort = element('select', element('label', fields, '', 'Issue reasoning effort'));
  effort.add(new Option('', ''));
  const show = codexSelectors(model, modelStatus, retry, effort);
  const controls = element('div', fields, 'facts');
  action(element('button', controls, '', 'Save overrides'), 'done', 'primary').type = 'submit';
  const clear = action(element('button', controls, '', 'Clear overrides'), 'clear', 'destructive');
  clear.type = 'button';
  const cancel = action(element('button', controls, '', 'Cancel'), 'cancel');
  cancel.type = 'button';
  cancel.onclick = () => close();
  const feedback = element('p', form);
  feedback.setAttribute('aria-live', 'polite');

  async function save(values) {
    if (fields.disabled) return;
    fields.disabled = true;
    feedback.textContent = 'Saving overrides…';
    try {
      await requestCodexSettings(values, endpoint);
      if (!form.hidden) close('Issue settings saved.');
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      fields.disabled = false;
    }
  }
  clear.onclick = () => save({ model: null, reasoningEffort: null });
  form.onsubmit = (event) => {
    event.preventDefault();
    save({ model: model.value || null, reasoningEffort: effort.value || null });
  };
  return {
    open({ trackerDefault, override }) {
      feedback.textContent = '';
      inherited.textContent = 'Inherited · ' + describeCodexSettings(trackerDefault);
      show(override, trackerDefault);
      form.hidden = false;
      fields.tabIndex = -1;
      fields.focus();
    },
    hide() {
      form.hidden = true;
      show(null);
    },
  };
}
