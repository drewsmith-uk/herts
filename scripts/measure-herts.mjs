// Run with node --import tsx scripts/measure-herts.mjs after the production build.
import { chromium } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { emptyReading } from '../plugins/reading/src/model.ts';
import { emptySnapshot, originalSpaceId } from '../plugins/tasks/src/model.ts';
import { server, rows, store, gateway, plugins } from '../tests/browser-server.ts';

const count = Number(process.env.TRIALS || 20);
const idle = Number(process.env.IDLE_SECONDS ?? 300);
const stableRoster = process.env.STABLE_ROSTER === '1';
const origin = 'http://127.0.0.1:8790';
const stats = { hermes: 0, contexts: 0, articles: 0 };
server.on('request', () => stats.hermes++);
const contexts = store.contexts.bind(store);
store.contexts = () => { stats.contexts++; return contexts(); };
const get = plugins.storage.get.bind(plugins.storage);
plugins.storage.get = (plugin, key) => {
  if (key.startsWith('private:article:')) stats.articles++;
  return get(plugin, key);
};
const report = data => console.log(JSON.stringify(data));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const browser = await chromium.launch({ channel: 'chromium', executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
async function device(mobile) {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
  page.setDefaultTimeout(60000);
  if (mobile) {
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 2000000, uploadThroughput: 500000 });
  }
  await page.addInitScript(() => {
    window.writes = 0;
    for (const method of ['put', 'add', 'delete', 'clear']) {
      const original = IDBObjectStore.prototype[method];
      IDBObjectStore.prototype[method] = function (...args) { window.writes++; return original.apply(this, args); };
    }
  });
  return page;
}
const ms = start => Math.round(performance.now() - start);
const ready = page => page.locator('a[href*="/conversation/existing"]').first().waitFor();
async function trial(mobile, i, peer) {
  const page = await device(mobile);
  const start = performance.now();
  await page.goto(origin + '/#/conversations', { waitUntil: 'domcontentloaded' });
  await ready(page);
  const cold = ms(start);
  await page.evaluate(() => navigator.serviceWorker.ready);
  const reload = performance.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready(page);
  const warm = ms(reload);
  const open = performance.now();
  await page.evaluate(() => { location.hash = '/conversation/existing'; });
  await page.locator('.history .message').first().waitFor();
  await page.getByLabel('Message Hermes', { exact: true }).waitFor();
  const chat = ms(open);
  await page.waitForFunction(() => window.__HERTS_PLUGIN_RUNTIME__.sdk.getCore().gateway.online);
  const id = randomUUID();
  const edit = performance.now();
  await page.evaluate(id => window.__HERTS_PLUGIN_RUNTIME__.sdk.mutatePlugin('tasks', 'task',
    { id, kind: 'create', taskId: id, title: 'Benchmark ' + id, at: Date.now() }, id), id);
  const saved = ms(edit);
  const received = p => p.waitForFunction(id => window.__HERTS_PLUGIN_RUNTIME__.sdk.getCore().pluginRemote.tasks?.records.state.tasks.some(t => t.id === id), id);
  const [ack, remote] = await Promise.all([page, peer].map(async p => { await received(p); return ms(edit); }));
  await page.context().setOffline(true);
  const offlineStart = performance.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.history .message').first().waitFor();
  const offline = ms(offlineStart);
  const reconnectStart = performance.now();
  await page.context().setOffline(false);
  await page.waitForFunction(() => window.__HERTS_PLUGIN_RUNTIME__.sdk.getCore().gateway.online && window.__HERTS_PLUGIN_RUNTIME__.sdk.getCore().online);
  report({ i, mobile, cold, warm, chat, saved, ack, remote, offline, reconnect: ms(reconnectStart) });
  await page.context().close();
}
async function measureIdle() {
  const pages = [];
  for (const route of ['conversations', 'tasks', 'reading', 'conversation/existing']) {
    const page = await device(false);
    await page.goto(origin + '/#/' + route);
    await page.waitForFunction(() => window.__HERTS_PLUGIN_RUNTIME__?.sdk.getCore().gateway.online);
    pages.push({ page, route, requests: {}, bytes: 0 });
  }
  await wait(6000);
  for (const item of pages) {
    const { page, requests } = item;
    await page.evaluate(() => window.writes = 0);
    page.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith('/api/')) requests[path] = (requests[path] || 0) + 1;
    });
    page.on('requestfinished', async req => {
      if (req.url().includes('/api/')) item.bytes += (await req.sizes().catch(() => ({}))).responseBodySize || 0;
    });
  }
  const before = { ...stats };
  await wait(idle * 1000);
  report({ idle, stableRoster, totals: Object.fromEntries(Object.keys(stats).map(key => [key, stats[key] - before[key]])) });
  for (const { page, ...data } of pages) {
    report({ ...data, writes: await page.evaluate(() => window.writes), screen: await page.locator('main').innerText().then(s => s.slice(0, 40)) });
    await page.context().close();
  }
}
try {
  if (stableRoster) {
    const rpc = gateway.rpc.bind(gateway);
    gateway.rpc = async (method, ...args) => {
      const result = await rpc(method, ...args);
      if (method === 'profiles.list') {
        for (const profile of result.profiles) {
          if (profile.canonical_session) profile.canonical_session.last_active = 1700000000;
        }
      }
      return result;
    };
  }
  for (const name of ['bots', 'pinned', 'calls']) await plugins.activate(name);
  for (let i = rows.size; i < 100; i++) rows.set('bench-' + i, { id: 'bench-' + i, title: 'Agenda ' + i, source: 'desktop', started_at: 1700000000 + i, messages: [] });
  gateway.metadata = undefined;
  if (idle) await measureIdle();
  for (const mobile of count ? [false, true] : []) {
    const peer = await device(mobile);
    await peer.goto(origin + '/#/settings');
    await peer.waitForFunction(() => window.__HERTS_PLUGIN_RUNTIME__?.sdk.getCore().gateway.online);
    for (let i = 0; i < count; i++) await trial(mobile, i, peer);
    await peer.context().close();
  }
  const tasks = emptySnapshot(), reading = emptyReading();
  const text = 'A detailed account of the local area. '.repeat(300);
  store.db.transaction(() => {
    for (let i = 0; i < 250; i++) {
      const id = randomUUID(), item = randomUUID(), title = 'Planning for our next meeting ' + i, url = 'https://example.com/' + i;
      for (const key of [id, item]) store.saveContext({ id: key, title, aliases: [], link: null });
      tasks.tasks.push({ id, title, contextId: id, status: 'inbox', previousStatus: 'inbox', spaceId: originalSpaceId, createdAt: Date.now(), updatedAt: Date.now(), completedAt: null, link: null });
      tasks.lists.inbox.ids.push(id);
      reading.items.push({ id: item, contextId: item, url, urlKey: url, title, readAt: null, createdAt: Date.now(), updatedAt: Date.now(), offline: i < 100 ? 'keep' : 'remove', downloadVersion: 1 });
      reading.unread.ids.push(item);
    }
  })();
  plugins.storage.transaction('tasks', 0, () => {}, tx => tx.put('state', tasks));
  plugins.storage.transaction('reading', 0, () => {}, tx => {
    for (const item of reading.items.slice(0, 100)) tx.put('private:article:' + item.id, { itemId: item.id, version: 1, html: text, text, status: 'saved' });
    tx.put('state', reading);
  });
  stats.articles = 0;
  store.emit('change', { type: 'gateway', online: true });
  report({ unrelatedArticleReads: stats.articles });
  const sessions = Array.from({ length: 1000 }, (_, i) => ({ id: 'catalogue-' + i, source: 'desktop', profile: 'default', started_at: 1700000000 + i, title: 'Meeting ' + i }));
  const http = gateway.http.bind(gateway);
  let pages = 0;
  gateway.http = async (path, ...args) => {
    if (!path.startsWith('/api/sessions?')) return http(path, ...args);
    const start = Number(new URL(path, origin).searchParams.get('offset'));
    pages++;
    return { sessions: sessions.slice(start, start + 100), total: sessions.length };
  };
  for (let i = 0; i < count; i++) {
    gateway.metadata = undefined;
    stats.contexts = pages = 0;
    const start = performance.now();
    const response = await fetch(origin + '/api/v1/conversations?limit=50&filters=tasks:linked,reading:linked');
    const result = await response.json();
    if (result.total !== 1000 || result.conversations.length !== 50) throw Error('Incorrect catalogue');
    report({ i, list: ms(start), contexts: stats.contexts, pages });
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  process.kill(process.pid, 'SIGTERM');
}
