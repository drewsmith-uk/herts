import { useEffect, useRef, useState } from 'react';
import { messageText, type Conversation } from '../shared/core';
import { api, db, useApp } from './data';

interface Selection { query: string; showAll: boolean; filterKey: string; offset: number }
interface Page { conversations: Conversation[]; hasMore: boolean }
interface Result {
  selection: string;
  rows: Conversation[];
  busy: boolean;
  cached: boolean;
  more: boolean;
  error: string;
}
const memory = new Map<string, Result>();
const cacheKey = ({ query, showAll, filterKey }: Selection, offset: number) => `conversations:plugins:${filterKey}:${showAll}:${query}:${offset}`;
const offsets = (offset: number) => Array.from({ length: offset / 50 + 1 }, (_, i) => i * 50);
const isConversation = (c: any): c is Conversation => !!c && ['key', 'id', 'title', 'preview', 'source'].every(key => typeof c[key] === 'string') && Number.isFinite(c.updatedAt) && Array.isArray(c.aliases) && c.aliases.every((id: unknown) => typeof id === 'string');
function unique(rows: Conversation[]) {
  const found = new Map<string, Conversation>();
  for (const row of rows) if (!found.has(row.key) || found.get(row.key)!.updatedAt < row.updatedAt) found.set(row.key, row);
  return [...found.values()];
}
function pageRows(pages: Page[]) {
  const last = pages.findIndex(page => !page.hasMore);
  return unique((last < 0 ? pages : pages.slice(0, last + 1)).flatMap(page => page.conversations));
}

async function savedConversations(selection: Selection, fallback = false) {
  const keys = offsets(selection.offset).map(offset => cacheKey(selection, offset));
  const pages = (await db.kv.bulkGet(keys)).map(row => row?.value as Page | undefined);
  const exact = pages.filter((page): page is Page => !!page).map(page => ({ ...page, conversations: page.conversations.filter(isConversation) }));
  // Keep an empty result for the selected query instead of adding rows from other cached lists.
  if (!fallback && exact.length) return pageRows(exact);
  const lists = (await db.kv.where('key').startsWith('conversations:').toArray())
    .filter(row => Array.isArray(row.value?.conversations));
  const known = new Set(pageRows(exact).map(c => c.key));
  const all = unique(lists.flatMap(row => row.value.conversations).filter(isConversation));
  const query = selection.query.toLowerCase();
  const histories = query ? await db.kv.where('key').startsWith('history:').toArray() : [];
  return all.filter(c => !query || known.has(c.key) || `${c.title} ${c.preview} ${histories
    .filter(entry => c.aliases.some(id => entry.key.startsWith(`history:${id}:`)))
    .flatMap(entry => Array.isArray(entry.value?.messages) ? entry.value.messages : [])
    .filter(message => !!message && typeof message === 'object')
    .map(messageText).join(' ')}`.toLowerCase().includes(query))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function useConversationList({ query, showAll, filterKey, offset }: Selection, version: string) {
  const { online, connectionVersion } = useApp();
  // The screen applies current plugin filters to these rows.
  // Plugin readiness must not clear the current search while its replacement loads.
  const selection = JSON.stringify([query, showAll]);
  const [retry, setRetry] = useState(0);
  const memoryKey = JSON.stringify([query, showAll, filterKey, offset]);
  const last = useRef<{ key: string; page: Page; version: string } | undefined>(undefined);
  const force = useRef(false);
  const previousQuery = useRef(query);
  const [result, setResult] = useState<Result>(() => ({ ...(memory.get(memoryKey) || { selection, rows: [], more: false }), busy: true, cached: false, error: '' }));
  useEffect(() => {
    if (result.selection !== selection) return;
    memory.set(memoryKey, result);
    if (memory.size > 20) memory.delete(memory.keys().next().value!);
  }, [memoryKey, selection, result]);
  useEffect(() => {
    let alive = true, settled = false;
    const controller = new AbortController();
    const current = { query, showAll, filterKey, offset };
    setResult(old => ({ selection, rows: old.selection === selection ? old.rows : memory.get(memoryKey)?.rows || [], busy: true, cached: false, more: false, error: '' }));
    const delay = previousQuery.current === query ? 0 : 250;
    previousQuery.current = query;
    // Read cached rows before the request delay ends.
    // Keep existing rows during refresh and pagination. Never replace a server response with a late cache read.
    void savedConversations(current).then(rows => {
      if (alive && !settled) setResult(old => old.rows.length ? old : { ...old, rows, cached: true });
    }).catch(() => { /* Storage is optional; continue loading from the server. */ });
    const timer = setTimeout(() => {
      const fresh = force.current; force.current = false;
      const prior = last.current?.key === memoryKey && !fresh ? last.current : undefined;
      void api(`/conversations?q=${encodeURIComponent(query)}&offset=0&limit=${offset + 50}&includeLinked=true&includeHidden=${showAll}&filters=${encodeURIComponent(filterKey)}${fresh ? "&fresh=1" : ""}`, undefined, 'GET', 45000, controller.signal, false,
        { 'X-Herts-List': prior?.version || '1' }).then((response: Page & { version?: string; unchanged?: boolean }) => {
        if (!alive) return;
        const value = response.unchanged && prior && prior.version === response.version ? prior.page : response;
        if (!Array.isArray(value.conversations) || !value.conversations.every(isConversation)) throw new Error('Refresh the conversation list.');
        last.current = response.version ? { key: memoryKey, page: value, version: response.version } : undefined;
        if (!response.unchanged) void Promise.all(offsets(offset).map(start => db.kv.put({
          key: cacheKey(current, start),
          value: { conversations: value.conversations.slice(start, start + 50), hasMore: value.conversations.length > start + 50 || value.hasMore, query },
        }).catch(() => {})));
        settled = true;
        if (alive) setResult({ selection, rows: unique(value.conversations), busy: false, cached: false, more: value.hasMore, error: '' });
      }).catch(async (error: Error) => {
        settled = true;
        const saved = await savedConversations(current, true).catch(() => []);
        if (alive) setResult(old => {
          const rows = unique([...old.rows, ...saved]).sort((a, b) => b.updatedAt - a.updatedAt);
          return { selection, rows, busy: false, cached: true, more: false, error: error.message };
        });
      });
    }, delay);
    return () => { alive = false; controller.abort(); clearTimeout(timer); };
  }, [selection, query, showAll, filterKey, offset, version, connectionVersion, retry]);
  const current = result.selection === selection;
  const busy = !current || result.busy, cached = current && result.cached, error = current ? result.error : '';
  useEffect(() => {
    if (busy || !online) return;
    let requested = false;
    const refreshVisible = () => {
      if (requested || document.hidden || !navigator.onLine) return;
      requested = true;
      setRetry(n => n + 1);
    };
    const timer = setInterval(refreshVisible, cached || error ? 8000 : 15000);
    window.addEventListener('focus', refreshVisible);
    window.addEventListener('herts-history', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      window.removeEventListener('herts-history', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [busy, cached, error, online]);
  return { rows: current ? result.rows : [], busy, cached, error, more: current && result.more, refresh: () => { force.current = true; setRetry(value => value + 1); } };
}
