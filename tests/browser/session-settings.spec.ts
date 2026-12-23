import { pageAction } from './composer-helpers';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
const state = async (request: APIRequestContext) => (await request.get('/api/v1/state', { headers: { 'x-herts-plugin-api': '1' } })).json();
// A reused fixture socket can reset; retry only this read-only observation.
const writes = async (request: APIRequestContext): Promise<{ method: string; params: any }[]> => ((await (await request.get('http://127.0.0.1:8791/call-details', { maxRetries: 2 })).json()) as any[]).filter(c => ['session.create', 'session.resume', 'config.set', 'session.cwd.set', 'prompt.submit'].includes(c.method));
const model = (id: string) => JSON.stringify({ id, provider: 'configured' });
const settingsButton = (page: Page) => page.getByRole('button', { name: /^Conversation settings:/, includeHidden: true });
// Click waits for the saved draft to load and enable the editor; focus() does not.
async function open(page: Page) { await page.getByLabel(/^(Message Hermes|Add a task)$/).click(); await settingsButton(page).click(); await expect(page.getByRole('dialog')).toBeVisible(); }
async function setDefaults(request: APIRequestContext, values = {}) { const revision = (await state(request)).snapshot.sessionSettings.defaults.revision; expect((await request.post('/api/v1/session-defaults', { headers: { 'x-herts-request': '1' }, data: { id: crypto.randomUUID(), revision, values } })).ok()).toBe(true); }
test.afterEach(async ({ request }) => { await setDefaults(request); });

test('a shared Reading link offers the refreshed provider model on first open', async ({ page, request }) => {
  const before = await writes(request);
  const link = 'https://example.com/first-reading-share';
  await page.goto(`/share?text=${encodeURIComponent(link)}`);
  await page.getByRole('button', { name: 'Reading', exact: true }).click();
  await open(page);
  const picker = page.getByLabel('Conversation model', { exact: true });
  await picker.selectOption({ label: 'gpt-6.2-sol' });
  await expect(picker).toHaveValue(JSON.stringify({ id: 'gpt-6.2-sol', provider: 'openai-codex' }));
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByLabel('Message Hermes', { exact: true })).toHaveValue(link);
  expect(await writes(request)).toEqual(before);
});

test('a shared Reading draft can use cached settings and send while the settings read is pending', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/settings');
  await page.getByRole('button', { name: 'Edit conversation defaults' }).click();
  await expect(page.getByLabel('Conversation model', { exact: true }).locator('option:checked')).toContainText('profile-model');
  await setDefaults(request, { model: { id: 'chosen-model', provider: 'configured' } });

  const before = await writes(request);
  const link = 'https://example.com/reading-reference/' + 'travel-plan-and-accessibility/'.repeat(5);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/session-settings?*', async route => {
    await hold;
    await route.continue();
  });
  const settingsRead = page.waitForRequest(request => request.url().includes('/session-settings?contextId='));
  try {
    await page.goto(`/share?text=${encodeURIComponent(link)}`);
    await page.getByRole('button', { name: 'Reading', exact: true }).click();
    const editor = page.getByLabel('Message Hermes', { exact: true });
    await expect(editor).toHaveValue(link);
    await settingsRead;
    const button = settingsButton(page);
    await expect(button).toContainText('chosen-model');
    await expect(button.locator('.session-settings-effort')).toHaveText('medium');
    await page.screenshot({ path: test.info().outputPath('reading-settings-pending.png') });
    await open(page);
    await expect(page.getByLabel('Conversation model', { exact: true }).getByRole('option', { name: 'gpt-6.2-sol', exact: true })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
    await expect(editor).toHaveValue(link);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(async () => (await writes(request)).slice(before.length).map(call => call.method)).toEqual(['session.create', 'prompt.submit']);
    const [create, submit] = (await writes(request)).slice(before.length);
    expect(create.params).toMatchObject({ model: 'chosen-model', provider: 'configured' });
    expect(submit.params.text).toBe(link);
    await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase', 'complete');
  } finally { release(); }
});

test('Settings, shared Reading and new conversations use the latest model list for the profile', async ({ page, context, request }) => {
  const before = await writes(request);
  const reading = await context.newPage(), conversation = await context.newPage();
  await reading.setViewportSize({ width: 390, height: 844 });
  await page.setViewportSize({ width: 1280, height: 844 });
  const picker = (tab: Page) => tab.getByLabel('Conversation model', { exact: true });
  const provider = 'openai-codex', id = 'gpt-6.2-sol';
  const option = { id, provider, providerName: 'ChatGPT/Codex', available: true, reasoning: true };
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let delayReading = false;
  await context.route('**/api/v1/session-settings?*', async route => {
    const tab = route.request().frame().page();
    const response = await route.fetch(), view = await response.json();
    const updatedAt = tab === conversation ? 2 : 1;
    if (tab === reading && delayReading) await delayed;
    await route.fulfill({ json: { ...view, catalogue: { profile: 'default', updatedAt },
      models: [...view.models.filter((m: { provider: string }) => m.provider !== provider), ...(updatedAt === 2 ? [option] : [])] } });
  });
  await page.goto('/#/settings');
  await page.getByRole('button', { name: 'Edit conversation defaults' }).click();
  await picker(page).selectOption(model('chosen-model'));
  await page.getByRole('searchbox', { name: 'Find a model', exact: true }).fill(id);
  await expect(picker(page).getByRole('option', { name: id, exact: true })).toHaveCount(0);

  const link = 'https://example.com/catalogue-review';
  await reading.goto(`/share?text=${encodeURIComponent(link)}`);
  await reading.getByRole('button', { name: 'Reading', exact: true }).click();
  await open(reading);
  const refreshReply = reading.waitForResponse(r => r.url().includes('/session-settings?') && r.url().includes('refresh=true'));
  delayReading = true;
  await reading.getByRole('button', { name: 'Refresh current settings' }).click();
  try {
    await conversation.goto('/#/new');
    await open(conversation);
    for (const tab of [conversation, page, reading]) {
      const group = picker(tab).locator('optgroup[label="ChatGPT/Codex"]');
      await expect(group.locator('option')).toHaveText([id]);
    }
    await expect(picker(page)).toHaveValue(model('chosen-model'));
    await expect(page.getByRole('searchbox', { name: 'Find a model', exact: true })).toHaveValue(id);
  } finally { release(); }
  await refreshReply;
  for (const tab of [reading, conversation, page]) {
    await picker(tab).selectOption({ label: id });
    await expect(picker(tab)).toHaveValue(JSON.stringify({ id, provider }));
  }
  await reading.screenshot({ path: 'test-results/catalogue-reading-390.png' });
  await page.screenshot({ path: 'test-results/catalogue-settings-1280.png' });
  await reading.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(reading.getByLabel('Message Hermes', { exact: true })).toHaveValue(link);
  expect(await writes(request)).toEqual(before);
});

for (const width of [390, 1280]) test(`stages actual conversation settings without work until Send at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 844 });
  await setDefaults(request, { model: { provider: 'configured', id: 'chosen-model' }, effort: 'ultra' });
  const before = await writes(request);
  await page.goto(`/#/conversation/settings-${width}`);
  await expect(settingsButton(page)).toContainText('existing-model');
  await expect(page.locator('.session-settings-effort')).toHaveText('high');
  await expect(page.locator('.session-settings-controls button')).toHaveCount(1);
  await page.getByLabel(/^(Message Hermes|Add a task)$/).focus();
  expect((await settingsButton(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: `test-results/session-settings-button-${width}.png`, fullPage: true });
  await open(page);
  await expect(page.getByLabel('Conversation model', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Conversation model', { exact: true }).locator('option:checked')).toHaveText('Keep current session setting (existing-model)');
  await expect(page.getByLabel('Reasoning effort', { exact: true }).locator('option:checked')).toHaveText('Keep current session setting (High)');
  await expect(page.getByLabel('Working folder', { exact: true })).toHaveValue('/projects/existing');
  await page.getByLabel('Conversation model', { exact: true }).selectOption(model('chosen-model'));
  await page.getByLabel('Reasoning effort', { exact: true }).selectOption('ultra');
  await page.getByLabel('Fast mode', { exact: true }).selectOption('true');
  await page.getByRole('button', { name: 'Browse folders', exact: true }).click();
  await page.getByRole('button', { name: 'Parent folder', exact: true }).click();
  await expect(page.getByText('private.txt', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'work', exact: true }).click();
  await page.getByRole('button', { name: 'Use this folder', exact: true }).click();
  await expect(page.getByRole('dialog')).not.toContainText(/Applies on next Send|Changes apply on your next Send|Applying settings/);
  await page.screenshot({ path: `test-results/session-settings-${width}.png`, fullPage: true });
  await page.getByRole('button', { name: 'Apply', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.session-settings-status')).toHaveText('');
  await expect(page.locator('.session-settings-controls')).not.toContainText(/Applies on next Send|Applying settings/);
  await page.screenshot({ path: `test-results/session-settings-staged-${width}.png`, fullPage: true });
  expect(await writes(request)).toEqual(before);
  await page.reload();
  await expect(settingsButton(page)).toContainText('chosen-model');
  await expect(page.locator('.session-settings-effort')).toHaveText('ultra · fast');
  expect(await writes(request)).toEqual(before);
  await page.getByLabel(/^(Message Hermes|Add a task)$/).fill(`Send using selected settings ${width}`);
  await page.getByRole('button', { name: /^(Send|Send to Hermes)$/, exact: true }).click();
  await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase','complete');
  const sent = (await writes(request)).slice(before.length);
  expect(sent.at(-1)?.method).toBe('prompt.submit');
  expect(sent.filter(c => c.method === 'config.set').map(c => c.params.key)).toEqual(['model', 'reasoning', 'fast']);
  expect(sent.find(c => c.method === 'config.set' && c.params.key === 'model')?.params.value).toBe('chosen-model --provider configured --session');
  expect(sent.find(c => c.method === 'session.cwd.set')?.params.cwd).toBe('/projects/work');
  await expect(page.locator('.session-settings-controls > .session-settings-note')).toHaveCount(0);
  await open(page);
  await expect(page.getByLabel('Conversation model', { exact: true }).locator('option:checked')).toHaveText('Keep current session setting (chosen-model)');
  await expect(page.getByLabel('Reasoning effort', { exact: true }).locator('option:checked')).toHaveText('Keep current session setting (Ultra)');
  await expect(page.getByLabel('Fast mode', { exact: true }).locator('option:checked')).toHaveText('Keep current session setting (On)');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByLabel(/^(Message Hermes|Add a task)$/).fill(`Another message ${width}`); await page.getByRole('button', { name: /^(Send|Send to Hermes)$/, exact: true }).click();
  await expect.poll(async () => (await writes(request)).slice(before.length + sent.length).map(c => c.method)).toEqual(['prompt.submit']);
  await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase','complete');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('General Settings defaults apply to new conversations with a per-conversation override', async ({ page, request }) => {
  const before = await writes(request);
  await page.goto('/#/settings'); await page.getByRole('button', { name: 'Edit conversation defaults' }).click();
  await expect(page.getByLabel('Conversation model', { exact: true }).locator('option:checked')).toHaveText('Use Hermes default (profile-model)');
  await page.getByLabel('Conversation model', { exact: true }).selectOption(model('chosen-model'));
  await page.getByLabel('Reasoning effort', { exact: true }).selectOption('ultra');
  await page.getByLabel('Working folder', { exact: true }).fill('/projects/work');
  await page.getByRole('button', { name: 'Save defaults', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await writes(request)).toEqual(before);
  await page.reload(); await expect(page.locator('.settings-card').filter({ has: page.getByRole('button', { name: 'Edit conversation defaults' }) })).toContainText('chosen-model');
  await page.goto('/#/new');
  await expect(settingsButton(page)).toContainText('chosen-model');
  await open(page); await page.getByLabel('Reasoning effort', { exact: true }).selectOption('low'); await page.getByRole('button', { name: 'Apply', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByLabel(/^(Message Hermes|Add a task)$/).fill('Use my new conversation defaults'); await page.getByRole('button', { name: /^(Send|Send to Hermes)$/, exact: true }).click();
  await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase','complete');
  const sent = (await writes(request)).slice(before.length); expect(sent.find(c => c.method === 'session.create')?.params).toMatchObject({ model: 'chosen-model', provider: 'configured', reasoning_effort: 'low', cwd: '/projects/work' });
});

test('new conversation fields distinguish Herts overrides from Hermes defaults even when values match', async ({ page, request }) => {
  await setDefaults(request, { model: { provider: 'configured', id: 'profile-model' }, fast: false });
  const before = await writes(request);
  await page.goto('/#/new'); await open(page);
  const modelSelect = page.getByLabel('Conversation model', { exact: true });
  await expect(modelSelect.locator('option:checked')).toHaveText('Use Herts default (profile-model)');
  await expect(page.getByLabel('Reasoning effort', { exact: true }).locator('option:checked')).toHaveText('Use Hermes default (Medium)');
  await expect(page.getByLabel('Fast mode', { exact: true }).locator('option:checked')).toHaveText('Use Herts default (Off)');
  await expect(page.getByRole('dialog').getByText('Hermes default', { exact: true })).toBeVisible();
  await modelSelect.selectOption(model('chosen-model'));
  await modelSelect.selectOption('');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(settingsButton(page)).toContainText('profile-model');
  await expect(page.locator('.session-settings-controls')).not.toContainText('Applies on next Send');
  await expect(page.locator('.session-settings-controls')).not.toContainText('New conversation defaults');
  expect(await writes(request)).toEqual(before);
});

test('pending choices follow the same conversation through Reading and Tasks', async ({ page, request }) => {
  const before = await writes(request);
  await page.goto('/#/conversation/settings-shared'); await open(page);
  await page.getByLabel('Reasoning effort', { exact: true }).selectOption('low'); await page.getByRole('button', { name: 'Apply', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save to reading list: https://example.com/settings-shared', exact: true }).click();
  await page.getByRole('button', { name: 'Open reading item: https://example.com/settings-shared', exact: true }).click();
  await expect(page.locator('.session-settings-effort')).toHaveText('low');
  await page.goto('/#/conversation/settings-shared'); await (await pageAction(page, 'button', 'Make a task')).click();
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  await expect(page).toHaveURL(/#\/task\//);
  await expect(page.locator('.session-settings-effort')).toHaveText('low');
  await expect(page.locator('.session-settings-status')).toHaveText('');
  await expect(page.locator('.session-settings-controls')).not.toContainText(/Applies on next Send|Applying settings/);
  expect(await writes(request)).toEqual(before);
});

test('offline choices survive reload and sync before the deliberate Send', async ({ page, context, request }) => {
  const before = await writes(request);
  await page.goto('/#/conversation/settings-offline'); await expect(settingsButton(page)).toBeEnabled();
  await page.evaluate(() => navigator.serviceWorker.ready); await page.reload();
  await expect(settingsButton(page)).toContainText('existing-model');
  await context.setOffline(true); await open(page); await page.getByLabel('Reasoning effort', { exact: true }).selectOption('low');
  await page.getByRole('button', { name: 'Apply', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0); await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload(); await expect(page.locator('.session-settings-effort')).toHaveText('low');
  await context.setOffline(false); await page.getByLabel(/^(Message Hermes|Add a task)$/).fill('Use settings saved offline'); await expect(page.getByRole('button', { name: /^(Send|Send to Hermes)$/, exact: true })).toBeEnabled();
  expect(await writes(request)).toEqual(before); await page.getByRole('button', { name: /^(Send|Send to Hermes)$/, exact: true }).click();
  await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase','complete');
  expect((await writes(request)).slice(before.length).filter(c => c.method === 'config.set').map(c => c.params.value)).toEqual(['low']);
});

test('Hermes model confirmation retains the message and requires explicit acceptance', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const before = await writes(request);
  await page.goto('/#/conversation/settings-confirm'); await open(page);
  await page.getByLabel('Conversation model', { exact: true }).selectOption(model('confirm-model')); await page.getByRole('button', { name: 'Apply', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByLabel(/^(Message Hermes|Add a task)$/).fill('Wait for model confirmation'); await page.getByRole('button', { name: /^(Send|Send to Hermes)$/, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Switch and send saved message', exact: true })).toBeInViewport();
  expect((await writes(request)).slice(before.length).filter(c => c.method === 'prompt.submit')).toEqual([]);
  await page.reload(); await page.getByRole('button', { name: 'Switch and send saved message', exact: true }).click();
  await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase','complete');
  expect((await writes(request)).slice(before.length).filter(c => c.method === 'prompt.submit')).toHaveLength(1);
});


test('a concurrent settings edit requires review instead of overwriting the other device', async ({ page, request }) => {
  await page.goto('/#/new'); await open(page);
  // The standalone draft is registered only on Send; use defaults for a real
  // two-device conflict without starting any Hermes conversation.
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.goto('/#/settings'); await page.getByRole('button', { name: 'Edit conversation defaults' }).click();
  await page.getByLabel('Reasoning effort', { exact: true }).selectOption('low');
  await setDefaults(request, { effort: 'high' });
  await page.getByRole('button', { name: 'Save defaults', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('changed on another device');
  expect((await state(request)).snapshot.sessionSettings.defaults.values).toEqual({ effort: 'high' });
  await page.getByRole('button', { name: 'Refresh current settings', exact: true }).click();
  await page.getByRole('button', { name: 'Save defaults', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await state(request)).snapshot.sessionSettings.defaults.values).toEqual({ effort: 'low' });
});


test('a late dictation transcript never starts an automatic send while choosing settings', async ({ page, request }) => {
  await page.goto('/#/new'); await expect(settingsButton(page)).toBeEnabled();
  const before = await writes(request); let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/audio/transcribe', async route => { await delayed; await route.continue(); });
  await page.getByRole('button', { name: 'Dictate', exact: true }).click(); await page.waitForTimeout(1200);
  await page.getByRole('button', { name: 'Stop recording and transcribe', exact: true }).click();
  await open(page); release();
  await expect(page.getByLabel(/^(Message Hermes|Add a task)$/)).toHaveValue('Please draft a packing list.');
  await expect(page.locator('.countdown')).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.waitForTimeout(5500);
  expect(await writes(request)).toEqual(before);
  await expect(page.getByLabel(/^(Message Hermes|Add a task)$/)).toHaveValue('Please draft a packing list.');
});

for (const width of [390, 1280]) test(`partial session settings retain the model and draft at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 844 });
  const before = await writes(request);
  let failed = false;
  await page.route('**/api/v1/session-settings?*', async route => {
    if (failed) return route.fulfill({ status: 503, json: { error: 'Settings connection failed.' } });
    const response = await route.fetch(), view = await response.json();
    await route.fulfill({ json: { ...view, current: { cwd: '/projects/old' }, modelName: 'organisation/long-model-name-with-version-and-reasoning', sources: { model: 'saved', cwd: 'saved' }, source: 'unknown' } });
  });
  await page.goto(`/#/conversation/settings-${width}`);
  await expect(settingsButton(page)).toContainText('organisation/long-model-name');
  await expect(settingsButton(page)).toContainText('effort unknown');
  await expect(page.locator('.session-settings-note').first()).toHaveText('Last saved');
  const editor = page.getByLabel(/^(Message Hermes|Add a task)$/);
  await editor.fill('Keep this draft while settings refresh.');
  await open(page);
  await expect(page.getByLabel('Conversation model', { exact: true }).locator('option:checked')).toContainText('organisation/long-model-name');
  await page.getByLabel('Conversation model', { exact: true }).selectOption(model('chosen-model'));
  await page.getByLabel('Reasoning effort', { exact: true }).selectOption('low');
  failed = true;
  await page.getByRole('button', { name: 'Refresh current settings', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Settings could not be refreshed. Try again.');
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();
  await expect(page.getByLabel('Reasoning effort', { exact: true })).toHaveValue('low');
  await expect(page.getByLabel('Conversation model', { exact: true })).toHaveValue(model('chosen-model'));
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor).toHaveValue('Keep this draft while settings refresh.');
  await expect(settingsButton(page)).toBeFocused();
  await expect(page.getByRole('button', { name: 'Refresh settings', exact: true })).toBeVisible();
  failed = false;
  await page.getByRole('button', { name: 'Refresh settings', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Refresh settings', exact: true })).toHaveCount(0);
  const box = await settingsButton(page).boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `test-results/session-settings-partial-${width}.png`, fullPage: true });
  expect(await writes(request)).toEqual(before);
});


test('older cached settings remain available when an online reload cannot read settings', async ({ page }) => {
  let failed = false;
  await page.route('**/api/v1/session-settings?*', async route => {
    if (failed) return route.fulfill({ status: 503, json: { error: 'Settings connection failed.' } });
    const response = await route.fetch(), view = await response.json();
    const { sources, ...olderView } = view;
    await route.fulfill({ json: { ...olderView, source: 'live' } });
  });
  await page.goto('/#/conversation/settings-offline');
  await expect(settingsButton(page)).toContainText('existing-model');
  await page.getByLabel(/^(Message Hermes|Add a task)$/).fill('Keep this draft after a failed settings read.');
  failed = true;
  await page.reload();
  await expect(settingsButton(page)).toContainText('existing-model');
  await expect(page.locator('.session-settings-note').first()).toHaveText('Last saved');
  await expect(page.getByRole('button', { name: 'Refresh settings', exact: true })).toBeVisible();
  await expect(page.getByLabel(/^(Message Hermes|Add a task)$/)).toHaveValue('Keep this draft after a failed settings read.');
  await open(page);
  await expect(page.getByLabel('Conversation model', { exact: true }).locator('option:checked')).toContainText('existing-model');
  await page.keyboard.press('Escape');
});

for (const width of [320, 390, 1280]) test(`settings status does not move the composer at ${width}px`, async ({ page, context }) => {
  await page.setViewportSize({ width, height: 700 });
  await page.route('**/api/v1/session-settings?*', async route => {
    const response = await route.fetch(), view = await response.json();
    await route.fulfill({ json: { ...view, source: 'live', sources: { model: 'live', effort: 'live' } } });
  });
  await page.goto('/#/conversation/settings-offline');
  const editor = page.getByLabel(/^(Message Hermes|Add a task)$/);
  await expect(settingsButton(page)).toContainText('existing-model');
  await editor.fill('Keep this draft while the status changes.');
  const status = page.locator('.session-settings-status');
  await expect(status).toHaveText('');
  const before = await editor.boundingBox(), buttonBefore = await settingsButton(page).boundingBox();
  await context.setOffline(true);
  await expect(status).toHaveText('Last saved');
  expect(await editor.boundingBox()).toEqual(before);
  expect(await settingsButton(page).boundingBox()).toEqual(buttonBefore);
  const label = (await status.boundingBox())!;
  expect(label.x).toBeGreaterThanOrEqual(buttonBefore!.x + buttonBefore!.width);
  expect(label.x + label.width).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `test-results/session-settings-inline-${width}.png`, fullPage: true });
  await context.setOffline(false);
  await expect(status).toHaveText('');
  expect(await editor.boundingBox()).toEqual(before);
  await expect(editor).toHaveValue('Keep this draft while the status changes.');
});

for (const action of ['apply', 'discard']) test(`reviews uncertain settings without effort metadata before ${action}`, async ({ page, request }) => {
  let uncertain = false, available = true;
  await page.route('**/api/v1/session-settings?*', async route => {
    const response = await route.fetch(), view = await response.json();
    if (!uncertain) return route.fulfill({ json: view });
    const { effort, ...current } = view.current;
    await route.fulfill({ json: { ...view, current, uncertain, available, source: 'unknown', sources: { model: 'saved' }, models: view.models.map((model: any) => ({ ...model, reasoning: false })) } });
  });
  await page.goto(`/#/conversation/settings-recovery-${action}`);
  await open(page);
  await page.getByLabel('Working folder', { exact: true }).fill('/projects/work');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  uncertain = true;
  await page.reload();
  const editor = page.getByLabel(/^(Message Hermes|Add a task)$/);
  await editor.fill('Keep this draft during settings recovery.');
  const before = await writes(request);
  await open(page);
  await expect(page.getByRole('button', { name: 'Discard pending changes', exact: true })).toBeVisible();
  const save = page.getByRole('button', { name: 'Save reviewed choices', exact: true });
  await expect(save).toBeDisabled();
  available = false;
  await page.getByRole('button', { name: 'Refresh current settings', exact: true }).click();
  await expect(save).toBeDisabled();
  available = true;
  await page.getByRole('button', { name: 'Refresh current settings', exact: true }).click();
  await expect(save).toBeEnabled();
  const saved = page.waitForRequest(req => req.method() === 'POST' && /\/contexts\/[^/]+\/settings$/.test(req.url()));
  await (action === 'apply' ? save : page.getByRole('button', { name: 'Discard pending changes', exact: true })).click();
  expect((await saved).postDataJSON().reviewed).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor).toHaveValue('Keep this draft during settings recovery.');
  expect(await writes(request)).toEqual(before);
});

for (const width of [390, 1280]) test(`current settings refresh preserves drafts through failure at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 844 });
  const before = await writes(request);
  let failed = false;
  await page.route('**/api/v1/session-settings?*', async route => {
    if (failed) return route.fulfill({ status: 503, json: { error: 'Settings connection failed.' } });
    const response = await route.fetch(), view = await response.json();
    await route.fulfill({ json: { ...view, source: 'current', sources: { model: 'current', effort: 'current', fast: 'current', cwd: 'current' } } });
  });
  await page.goto('/#/conversation/settings-offline');
  await expect(settingsButton(page)).toContainText('existing-model');
  await expect(page.locator('.session-settings-status')).toHaveText('');
  const editor = page.getByLabel(/^(Message Hermes|Add a task)$/);
  await editor.fill('Preserve this draft during a settings refresh.');
  await page.screenshot({ path: `test-results/settings-current-${width}.png`, fullPage: true });
  await open(page);
  failed = true;
  await page.getByRole('button', { name: 'Refresh current settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Settings could not be refreshed. Try again.');
  await expect(page.getByRole('button', { name: 'Refresh current settings', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.session-settings-status')).toHaveText('Last saved');
  await expect(editor).toHaveValue('Preserve this draft during a settings refresh.');
  await page.screenshot({ path: `test-results/settings-current-failed-${width}.png`, fullPage: true });
  failed = false;
  await page.getByRole('button', { name: 'Refresh settings', exact: true }).click();
  await expect(page.locator('.session-settings-status')).toHaveText('');
  await expect(editor).toHaveValue('Preserve this draft during a settings refresh.');
  expect(await writes(request)).toEqual(before);
});
