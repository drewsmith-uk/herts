import { test, expect, type Page } from '@playwright/test';

const editor = (page: Page) => page.getByLabel('Message Hermes', { exact: true });
const headers = { 'x-herts-request': '1' };

test.describe('conversation recovery', () => {
  test.use({ serviceWorkers: 'block' });

  test('a late first event stream catches a visibility change after the initial state read', async ({ page, request }) => {
    const key = crypto.randomUUID(), title = 'Delayed stream ' + key;
    const setHidden = async (hidden: boolean) => {
      const data = { id: crypto.randomUUID(), key, aliases: [key], hidden, at: Date.now() };
      expect((await request.post('/api/v1/conversations/visibility', { headers, data })).ok()).toBe(true);
    };
    await request.post('/__test/conversation-message', { headers, data: { id: key, title, text: 'Ready' } });
    await setHidden(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/v1/events', async route => { await gate; await route.continue(); });
    try {
      await page.goto('/#/conversations');
      await page.getByLabel('Show all').check();
      await page.getByLabel('Search conversations').fill(title);
      const item = page.locator(`[data-conversation-key="${key}"]`);
      const badge = item.locator('.hidden-item-badge');
      await expect(badge).toHaveText('Hidden');
      await setHidden(false);
      release();
      await expect(badge).toHaveCount(0);
      await expect(item).toBeVisible();
    } finally { release(); await page.unrouteAll({ behavior: 'wait' }); }
  });

  for (const same of [true, false]) test('a receipt preserves a second window draft ' + (same ? 'with identical text' : 'with an attachment'), async ({ page, context, request }) => {
    const id = crypto.randomUUID(), route = '/#/conversation/' + id;
    await request.post('/__test/conversation-message', { headers, data: { id, title: 'Draft test', text: 'Ready' } });
    const other = await context.newPage();
    await page.goto(route);
    await expect(editor(page)).toBeEnabled();
    await other.goto(route);
    await expect(editor(other)).toBeEnabled();
    await page.bringToFront();
    let release!: () => void, sends = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/v1/actions', async route => { sends++; await gate; await route.continue(); });
    try {
      await editor(page).fill('Same text');
      await expect(editor(other)).toHaveValue('Same text');
      await page.locator('.send-button').click();
      await expect.poll(() => sends).toBe(1);
      await other.bringToFront();
      const text = same ? 'Same text' : 'Follow-up';
      await editor(other).fill('Second draft');
      await editor(other).fill(text);
      if (!same) await other.locator('.composer input[type=file]').setInputFiles({
        name: 'follow-up.txt', mimeType: 'text/plain', buffer: Buffer.from('Keep this file'),
      });
      await expect.poll(() => other.evaluate(async text => {
        const db = (window as any).__HERTS_PLUGIN_RUNTIME__.sdk.conversationDrafts;
        const draft = (await db.toArray()).find((d: any) => d.text === text && !d.submissionId);
        return draft?.files.length;
      }, text)).toBe(same ? 0 : 1);
      release();
      await expect(editor(page)).toBeEnabled();
      await expect(editor(page)).toHaveValue(text);
      await other.reload();
      await expect(editor(other)).toHaveValue(text);
      if (!same) await expect(other.locator('.attachment')).toContainText('follow-up.txt');
      expect(sends).toBe(1);
    } finally { release(); await page.unrouteAll({ behavior: 'wait' }); }
  });

  test('visible idle history updates without a focus event', async ({ page, request }) => {
    const id = crypto.randomUUID();
    const append = (text: string) => request.post('/__test/conversation-message', { headers, data: { id, title: 'From desktop', text } });
    await append('First message');
    await page.goto('/#/conversation/' + id);
    await expect(page.locator('.history')).toContainText('First message');
    await expect(editor(page)).toBeEnabled();
    await editor(page).fill('Keep typing');
    await append('External update');
    await expect(page.locator('.history')).toContainText('External update', { timeout: 22000 });
    await expect(editor(page)).toHaveValue('Keep typing');
  });

  test('a full device cache does not hide a successful history read', async ({ page }) => {
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (this.name === 'kv' && value.key.startsWith('history:')) throw new DOMException('Full', 'QuotaExceededError');
        return put.call(this, value, ...args);
      };
    });
    await page.goto('/#/conversation/existing');
    await expect(page.locator('.history')).toContainText('Help me plan a trip.');
    await expect(editor(page)).toBeEnabled();
  });

  test('a browser that rejects file objects retains the attachment bytes through reload and send', async ({ page }) => {
    await page.addInitScript(() => {
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (value, ...args) {
        if (this.name === 'files' && value.blob instanceof Blob)
          throw new DOMException('Error preparing Blob/File data to be stored in object store', 'UnknownError');
        return add.call(this, value, ...args);
      };
    });
    const bytes = Buffer.from([0, 1, 128, 254, 255]);
    await page.goto('/#/new');
    await editor(page).fill('Keep the attached file.');
    await page.locator('.composer input[type=file]').setInputFiles({
      name: 'data.bin', mimeType: 'application/octet-stream', buffer: bytes,
    });
    await expect(page.getByRole('button', { name: 'Remove data.bin' })).toBeVisible();
    await page.reload();
    await expect(page.locator('.attachment')).toContainText('1 KB');
    const upload = page.waitForRequest(request => request.method() === 'PUT' && request.url().includes('/uploads/'));
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await upload).postDataBuffer()).toEqual(bytes);
    await expect(page.locator('.conversation-panel')).toHaveAttribute('data-phase', 'complete');
  });

  test('a delayed optional plugin does not delay the preferred home screen', async ({ page }) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/_plugins/reading/*/client.js', async route => { await gate; await route.continue(); });
    try {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(page.getByLabel('Add a task', { exact: true })).toBeVisible({ timeout: 10000 });
    } finally { release(); await page.unrouteAll({ behavior: 'wait' }); }
  });
});

test('the installed app keeps drafts accessible during temporary server outages', async ({ page, context }) => {
  await page.goto('/#/new');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await editor(page).fill('Recover my message');
  await expect(page).toHaveURL(/#\/draft\//);
  await expect(page.locator('.composer-note')).toContainText('Draft saved');
  let status = 503;
  await context.route('**/*', async route => {
    const req = route.request();
    if (req.serviceWorker() && new URL(req.url()).pathname === '/') return route.fulfill({ status, body: 'Unavailable' });
    return route.continue();
  });
  try {
    expect((await page.reload())?.status()).toBe(200);
    await expect(editor(page)).toHaveValue('Recover my message');
    status = 403;
    expect((await page.reload())?.status()).toBe(403);
  } finally { await context.unrouteAll({ behavior: 'wait' }); }
});
