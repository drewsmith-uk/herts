// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Conversation } from '../shared/core';
let useConversationList: typeof import('../src/useConversationList').useConversationList;

const mocks = vi.hoisted(() => ({ api: vi.fn(), read: vi.fn(), put: vi.fn(), app: { online: true, connectionVersion: 0 } }));
vi.mock('../src/data', () => ({ api: mocks.api, db: { kv: {
  bulkGet: async (keys: string[]) => {
    const rows = await mocks.read('conversations:');
    return keys.map(key => rows.find((row: { key: string }) => row.key === key));
  },
  where: () => ({ startsWith: (prefix: string) => ({ toArray: () => mocks.read(prefix) }) }), put: mocks.put } }, useApp: () => mocks.app }));
const conversation = (key: string, updatedAt = 1): Conversation => ({ key, id: key, aliases: [key], title: key, preview: '', source: 'desktop', updatedAt });
const page = (conversations: Conversation[], hasMore = false) => ({ conversations, hasMore });
const key = (query = '', offset = 0, showAll = false, filters = '') => `conversations:plugins:${filters}:${showAll}:${query}:${offset}`;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let root: Root, records: Map<string, any>, result: ReturnType<typeof useConversationList>;
let input: Parameters<typeof useConversationList>[0], version: string;
function Harness() { result = useConversationList(input, version); return null; }
const render = () => act(async () => { root.render(createElement(Harness)); });
const request = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
beforeEach(async () => {
  vi.resetModules();
  ({ useConversationList } = await import('../src/useConversationList'));
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.resetAllMocks();
  records = new Map(); input = { query: '', showAll: false, filterKey: '', offset: 0 }; version = '1';
  mocks.app.online = true; mocks.app.connectionVersion = 0;
  mocks.read.mockImplementation(async (prefix: string) => [...records].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })));
  mocks.put.mockImplementation(async ({ key, value }) => { records.set(key, value); });
  mocks.api.mockImplementation(() => new Promise(() => {}));
  root = createRoot(document.createElement('div'));
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('refreshes visible results without interrupting slow requests or clearing rows', async () => {
  mocks.api.mockResolvedValueOnce(page([conversation('saved')]));
  await render(); await request();
  const response = deferred<ReturnType<typeof page>>();
  mocks.api.mockReturnValueOnce(response.promise);
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  await request();
  expect(mocks.api).toHaveBeenCalledTimes(2);
  expect(result.rows.map(c => c.key)).toEqual(['saved']);
  expect(result.busy).toBe(true);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(30000);
  });
  expect(mocks.api).toHaveBeenCalledTimes(2);
  expect(mocks.api.mock.calls[1][4].aborted).toBe(false);
  await act(async () => response.resolve(page([conversation('changed')])));
  expect(result.rows.map(c => c.key)).toEqual(['changed']);
  expect(result.busy).toBe(false);
});

it('pauses polling while hidden or offline and refreshes once on visibility or focus', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  mocks.api.mockResolvedValue(page([conversation('saved')]));
  await render(); await request();
  hidden.mockReturnValue(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(mocks.api).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await request();
  expect(mocks.api).toHaveBeenCalledTimes(2);
  online.mockReturnValue(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); window.dispatchEvent(new Event('focus')); });
  await request();
  expect(mocks.api).toHaveBeenCalledTimes(2);
  online.mockReturnValue(true);
  await act(async () => window.dispatchEvent(new Event('focus')));
  await request();
  expect(mocks.api).toHaveBeenCalledTimes(3);
  await act(async () => root.unmount());
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); window.dispatchEvent(new Event('focus')); });
  expect(mocks.api).toHaveBeenCalledTimes(3);
});

it('shows saved pages before requesting, then replaces them with the authoritative result including an empty list', async () => {
  records.set(key(), page([conversation('saved')], true));
  const response = deferred<ReturnType<typeof page>>(); mocks.api.mockReturnValueOnce(response.promise);
  await render();
  expect(result.rows.map(c => c.key)).toEqual(['saved']); expect(result.busy).toBe(true); expect(mocks.api).not.toHaveBeenCalled();
  await request(); expect(result.rows[0].key).toBe('saved');
  await act(async () => response.resolve(page([])));
  expect(result).toMatchObject({ rows: [], busy: false, cached: false, more: false, error: '' });
  expect(records.get(key()).conversations).toEqual([]);
});

it('searches saved titles, previews and messages, preferring the newest duplicate', async () => {
  records.set('conversations:old', page([conversation('old', 1), { ...conversation('title', 2), title: 'Needle title' }, { ...conversation('preview', 3), preview: 'Needle preview' }]));
  records.set('conversations:new', page([{ ...conversation('old', 4), title: 'Newest title' }]));
  records.set('history:old:latest:0', { messages: [{ role: 'assistant', content: 'Needle in older history' }] });
  records.set('conversations:broken', { conversations: [null, { key: 'broken' }] });
  input.query = 'NEEDLE'; await render();
  expect(result.rows.map(c => c.key)).toEqual(['old', 'preview', 'title']);
  expect(result.rows[0].title).toBe('Newest title'); expect(result.busy).toBe(true);
});

it('restores only the selected cached page range and respects an exact empty result', async () => {
  records.set(key(), page([conversation('first')], true));
  records.set(key('', 50), page([conversation('second')], true));
  records.set(key('', 100), page([conversation('third')]));
  input.offset = 50; await render(); expect(result.rows.map(c => c.key)).toEqual(['first', 'second']);
  records.set(key('absent'), page([])); input.query = 'absent'; input.offset = 0; await render();
  expect(result.rows).toEqual([]);
});

it('ignores a cache read that completes after the server response', async () => {
  const cache = deferred<any[]>(); mocks.read.mockReturnValueOnce(cache.promise);
  mocks.api.mockResolvedValueOnce(page([conversation('fresh')]));
  await render(); await request(); expect(result.rows[0].key).toBe('fresh');
  await act(async () => cache.resolve([{ key: key(), value: page([conversation('stale')]) }]));
  expect(result.rows[0].key).toBe('fresh'); expect(result.cached).toBe(false);
});

it('ignores late cache and network results after changing search or filters, and aborts on unmount', async () => {
  const oldCache = deferred<any[]>(), oldResponse = deferred<ReturnType<typeof page>>();
  mocks.read.mockReturnValueOnce(oldCache.promise); mocks.api.mockReturnValueOnce(oldResponse.promise);
  input.query = 'old'; await render(); await request();
  const oldSignal: AbortSignal = mocks.api.mock.calls[0][4];
  input.query = 'new'; mocks.api.mockResolvedValueOnce(page([conversation('new')]));
  await render(); expect(result.rows).toEqual([]); expect(oldSignal.aborted).toBe(true); await request();
  await act(async () => { oldCache.resolve([{ key: key('old'), value: page([conversation('old')]) }]); oldResponse.resolve(page([conversation('old')])); });
  expect(result.rows.map(c => c.key)).toEqual(['new']); expect(records.has(key('old'))).toBe(false);
  const filteredCache = deferred<any[]>(); mocks.read.mockReturnValueOnce(filteredCache.promise);
  input.filterKey = 'tasks:active'; await render(); expect(result.rows.map(c => c.key)).toEqual(['new']); await request();
  const signal: AbortSignal = mocks.api.mock.calls.at(-1)![4];
  await act(async () => root.unmount()); expect(signal.aborted).toBe(true);
  await act(async () => filteredCache.resolve([]));
});

it('loads from the network when cache reads and writes fail', async () => {
  mocks.read.mockRejectedValue(new Error('Storage unavailable')); mocks.put.mockRejectedValue(new Error('Storage unavailable'));
  mocks.api.mockResolvedValueOnce(page([conversation('fresh')]));
  await render(); expect(result.rows).toEqual([]); expect(result.busy).toBe(true); await request();
  expect(result).toMatchObject({ busy: false, cached: false, error: '' }); expect(result.rows[0].key).toBe('fresh');
});

it('keeps displayed rows on failed refresh and retries successfully', async () => {
  mocks.api.mockResolvedValueOnce(page([conversation('saved')])); await render(); await request();
  mocks.read.mockRejectedValue(new Error('Storage unavailable')); mocks.api.mockRejectedValueOnce(new Error('Offline'));
  version = '2'; await render(); expect(result.rows[0].key).toBe('saved'); await request();
  expect(result).toMatchObject({ busy: false, cached: true, more: false, error: 'Offline' }); expect(result.rows[0].key).toBe('saved');
  mocks.api.mockResolvedValueOnce(page([conversation('recovered')]));
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  await request();
  expect(result.rows[0].key).toBe('recovered'); expect(result.cached).toBe(false);
});

it('keeps newer displayed rows when a failed refresh finds an older partial cache', async () => {
  mocks.api.mockResolvedValueOnce(page([conversation('newest', 3), conversation('retained', 2)]));
  await render(); await request();
  records.set(key(), page([{ ...conversation('newest', 1), title: 'Stale title' }]));
  mocks.api.mockRejectedValueOnce(new Error('Offline')); version = '2';
  await render(); await request();
  expect(result.rows.map(c => c.key)).toEqual(['newest', 'retained']);
  expect(result.rows[0].title).toBe('newest'); expect(result.cached).toBe(true);
});

it('keeps displayed metadata on timestamp ties after failure and accepts recovered server metadata', async () => {
  const displayed = { ...conversation('saved', 3), title: 'Renamed conversation', extensions: { tasks: { title: 'Updated task' } } };
  mocks.api.mockResolvedValueOnce(page([displayed]));
  await render(); await request();
  records.set(key('', 0, false, 'tasks:linked'), page([
    { ...displayed, title: 'Old conversation title', extensions: { tasks: { title: 'Old task' } } },
    conversation('cached-only', 2),
  ]));
  mocks.api.mockRejectedValueOnce(new Error('Offline')); version = '2';
  await render(); await request();
  expect(result.rows).toEqual([displayed, conversation('cached-only', 2)]);
  expect(result).toMatchObject({ busy: false, cached: true, error: 'Offline' });
  const recovered = { ...displayed, title: 'Server rename', extensions: { tasks: { title: 'Server task' } } };
  mocks.api.mockResolvedValueOnce(page([recovered]));
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  await request();
  expect(result.rows).toEqual([recovered]); expect(result.cached).toBe(false);
});

it('refreshes all loaded rows from one snapshot and replaces cached pages after reordering or removal', async () => {
  const original = Array.from({ length: 120 }, (_, i) => conversation(`row-${i}`));
  mocks.api.mockResolvedValueOnce(page(original.slice(0, 50), true)); await render(); await request();
  input.offset = 50;
  const second = deferred<ReturnType<typeof page>>();
  mocks.api.mockReturnValueOnce(second.promise);
  await render(); await request(); expect(result.rows).toEqual(original.slice(0, 50)); expect(result.busy).toBe(true);
  expect(mocks.api).toHaveBeenCalledTimes(2);
  const params = new URL(mocks.api.mock.calls[1][0], 'https://fixture.invalid').searchParams;
  expect(params.get('offset')).toBe('0'); expect(params.get('limit')).toBe('100');
  const reordered = [original[119], ...original.slice(0, 99)];
  await act(async () => second.resolve(page(reordered, true)));
  expect(result.rows).toEqual(reordered); expect(result.more).toBe(true);
  expect(records.get(key()).conversations).toEqual(reordered.slice(0, 50));
  expect(records.get(key('', 50)).conversations).toEqual(reordered.slice(50));
  version = '2'; mocks.api.mockResolvedValueOnce(page([original[119]]));
  await render(); await request();
  expect(result.rows).toEqual([original[119]]); expect(result.more).toBe(false);
  expect(records.get(key()).hasMore).toBe(false);
  expect(records.get(key('', 50))).toMatchObject({ conversations: [], hasMore: false });
});

it('keeps rows while plugin filters load and ignores the obsolete response', async () => {
  input.filterKey = 'reading:linked';
  records.set(key('', 0, false, input.filterKey), page([conversation('saved')]));
  const oldResponse = deferred<ReturnType<typeof page>>();
  mocks.api.mockReturnValueOnce(oldResponse.promise);
  await render(); await request();
  const cache = deferred<any[]>(), response = deferred<ReturnType<typeof page>>();
  mocks.read.mockReturnValueOnce(cache.promise);
  mocks.api.mockReturnValueOnce(response.promise);
  input.filterKey = 'tasks:linked,reading:linked';
  await render();
  expect(result.rows.map(c => c.key)).toEqual(['saved']);
  await request();
  await act(async () => oldResponse.resolve(page([conversation('obsolete')])));
  expect(result.rows.map(c => c.key)).toEqual(['saved']);
  await act(async () => cache.resolve([]));
  expect(result.rows.map(c => c.key)).toEqual(['saved']);
  await act(async () => response.resolve(page([conversation('fresh')])));
  expect(result.rows.map(c => c.key)).toEqual(['fresh']);
});

it('restores rows on remount before storage or network reads finish', async () => {
  mocks.api.mockResolvedValueOnce(page([conversation('saved')]));
  await render(); await request();
  await act(async () => root.unmount());
  mocks.read.mockImplementation(() => new Promise(() => {}));
  mocks.api.mockImplementation(() => new Promise(() => {}));
  root = createRoot(document.createElement('div'));
  await render();
  expect(result.rows.map(c => c.key)).toEqual(['saved']);
  expect(result.busy).toBe(true);
});

it('requests immediately on entry and delays only changed searches', async () => {
  await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(mocks.api).toHaveBeenCalledTimes(1);
  input.query = 'changed'; await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(249); });
  expect(mocks.api).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(mocks.api).toHaveBeenCalledTimes(2);
});
