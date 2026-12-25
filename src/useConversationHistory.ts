import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { History } from '../shared/core';
import { api, cacheRead, db, useApp } from './data';
import { isHistory, readHistory } from './historyCache';
import { conversationViewport } from './conversationViewport';
import { foregroundRead } from './foregroundReads';

type Anchor = { key?: string; top: number };
type Memory = { pages: History[]; following: boolean; anchor?: Anchor; top: number };
const memory = new Map<string, Memory>();
const sameTail = (a?: History, b?: History) => !!a && !!b && a.sessionId === b.sessionId && a.hasMore === b.hasMore && JSON.stringify(a.messages) === JSON.stringify(b.messages);

export function useConversationHistory(conversationId: string, version: string | number, liveText?: string, active = false, sendVersion = 0, feedback = '') {
  const { connectionVersion } = useApp(), seenConnection = useRef(connectionVersion);
  const restored = useRef(memory.get(conversationId));
  const [pages, setPages] = useState<History[]>(restored.current?.pages || []), [cached, setCached] = useState(!!restored.current?.pages.length), [busy, setBusy] = useState(false), [error, setError] = useState(''), [newMessages, setNewMessages] = useState(false);
  const root = useRef<HTMLDivElement>(null), end = useRef<HTMLDivElement>(null);
  const currentPages = useRef(pages); currentPages.current = pages;
  const controller = useRef<AbortController | undefined>(undefined), request = useRef(0), loading = useRef(false);
  const following = useRef(restored.current?.following ?? true), readAnchor = useRef<Anchor | undefined>(restored.current?.anchor), pending = useRef<Anchor | 'latest' | undefined>(restored.current?.anchor);
  const buffered = useRef<History[] | undefined>(undefined), seenVersion = useRef(version), initialized = useRef(false), adjusting = useRef<number | undefined>(undefined);
  const held = useRef<{ element: Element; top: number } | undefined>(undefined);
  const revealed = useRef<Element | null>(null);
  const viewport = () => conversationViewport(root.current);
  function anchor(): Anchor | undefined {
    const view = viewport(); if (!view) return;
    const top = view.getBoundingClientRect().top;
    const message = [...(root.current?.querySelectorAll<HTMLElement>('[data-history-message]') || [])].find(el => el.getBoundingClientRect().bottom > top + 8);
    return message ? { key: message.dataset.historyMessage, top: message.getBoundingClientRect().top - top } : undefined;
  }
  function move(top: number) {
    const view = viewport(); if (!view || !view.getClientRects().length || Math.abs(view.scrollTop - top) < 1) return;
    view.scrollTop = top; adjusting.current = view.scrollTop;
  }
  function restore(target?: Anchor) {
    const view = viewport(); if (!view || !target) return;
    const message = [...(root.current?.querySelectorAll<HTMLElement>('[data-history-message]') || [])].find(el => el.dataset.historyMessage === target.key);
    if (message) move(view.scrollTop + message.getBoundingClientRect().top - view.getBoundingClientRect().top - target.top);
  }
  function restoreRevealed() {
    const view = viewport(), element = revealed.current;
    if (!view || !element?.isConnected || !view.contains(element)) { revealed.current = null; return false; }
    move(view.scrollTop + element.getBoundingClientRect().top - view.getBoundingClientRect().top - 12);
    return true;
  }
  function scrollLatest() { const view = viewport(); if (view && currentPages.current.length) move(view.scrollHeight - view.clientHeight); }
  function apply(next: History[], isCached: boolean) {
    pending.current = following.current ? 'latest' : anchor();
    setPages(next); setCached(isCached); buffered.current = undefined; setNewMessages(false);
  }
  useLayoutEffect(() => {
    const target = pending.current; pending.current = undefined;
    // A fetched page can queue a tail jump before the reader scrolls upward.
    // Honour their newer choice when React commits that page.
    // A delayed history update must not hide controls that the user just revealed.
    if (!restoreRevealed()) {
      if (target && target !== 'latest') restore(target); else if (following.current) scrollLatest();
    }
    if (viewport()?.getClientRects().length) readAnchor.current = anchor();
  }, [pages, liveText, feedback]);
  useLayoutEffect(() => {
    if (!sendVersion) return;
    revealed.current = null;
    following.current = true;
    if (buffered.current) apply(buffered.current, cached); else scrollLatest();
  }, [sendVersion]);
  useEffect(() => {
    const view = viewport(); if (!view || !root.current) return;
    let frame = 0;
    const save = () => {
      if (!conversationId || !view.getClientRects().length) return;
      memory.set(conversationId, { pages: currentPages.current, following: following.current, anchor: readAnchor.current, top: view.scrollTop });
      if (memory.size > 20) memory.delete(memory.keys().next().value!);
    };
    const scroll = () => {
      if (!view.getClientRects().length) return;
      // Ignore only the position we set. A wheel scroll can arrive in the same
      // frame and must update the reader's anchor before a resize restores it.
      const adjusted = adjusting.current; adjusting.current = undefined;
      if (adjusted !== undefined && Math.abs(view.scrollTop - adjusted) < 1) return;
      revealed.current = null;
      following.current = view.scrollHeight - view.scrollTop - view.clientHeight < 64;
      readAnchor.current = anchor(); save();
      if (following.current && buffered.current) apply(buffered.current, cached);
    };
    const wheel = (event: WheelEvent) => { revealed.current = null; if (event.deltaY < 0) following.current = false; };
    const position = (event: Event) => {
      const { element, kind } = (event as CustomEvent).detail;
      following.current = false;
      if (kind === 'hold') { revealed.current = null; held.current = { element, top: element.getBoundingClientRect().top }; }
      else if (kind === 'restore' && held.current) { move(view.scrollTop + held.current.element.getBoundingClientRect().top - held.current.top); held.current = undefined; readAnchor.current = anchor(); }
      else if (kind === 'reveal') { pending.current = undefined; revealed.current = element; restoreRevealed(); readAnchor.current = anchor(); }
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { if (!view.getClientRects().length) return; if (!restoreRevealed()) { if (following.current) scrollLatest(); else restore(readAnchor.current); } save(); });
    });
    observer.observe(root.current); observer.observe(view);
    view.addEventListener('scroll', scroll, { passive: true }); view.addEventListener('wheel', wheel, { passive: true }); view.addEventListener('conversation-position', position);
    if (restored.current && !initialized.current) { move(restored.current.top); restore(restored.current.anchor); }
    return () => { save(); cancelAnimationFrame(frame); observer.disconnect(); view.removeEventListener('scroll', scroll); view.removeEventListener('wheel', wheel); view.removeEventListener('conversation-position', position); request.current++; controller.current?.abort(); };
  }, [conversationId]);
  async function fetchPage(offset: number, signal: AbortSignal, priority = false) {
    const previous = offset === 0 && !error ? (buffered.current || currentPages.current).at(-1) : undefined;
    return foregroundRead(() => cacheRead(`history:${conversationId}:latest:${offset}`, async () => {
      const result = await api(`/conversations/${encodeURIComponent(conversationId)}/history?order=latest&offset=${offset}`,
        undefined, 'GET', 45000, signal, false, { 'X-Herts-History': previous?.version || '1' });
      if (signal.aborted) throw signal.reason;
      return result.unchanged && previous?.version && previous.version === result.version ? previous : result;
    }, readHistory, previous), priority);
  }
  async function refreshTail(explicit = false, recover = false) {
    if (!conversationId || document.hidden || (!explicit && !navigator.onLine)) return;
    if (loading.current && !explicit && !recover) return;
    controller.current?.abort(); const control = new AbortController(); controller.current = control;
    const generation = ++request.current; loading.current = true;
    if (explicit) { setBusy(true); setError(''); }
    try {
      const result = await fetchPage(0, control.signal, explicit || recover); if (generation !== request.current) return;
      setError(result.storageError ? 'Free device storage and refresh to save these messages offline.' : '');
      setCached(result.cached);
      if (result.value === buffered.current?.at(-1) || result.value === currentPages.current.at(-1)) return;
      if (sameTail(currentPages.current.at(-1), result.value)) return;
      const next = [result.value], old = currentPages.current;
      // Refresh the loaded window, not just its tail. Fetch through its oldest
      // message so a burst of new replies cannot displace the reader's anchor.
      // Refetching also keeps attachment/read-aloud coordinates current.
      const oldest = old[0]?.messages[0]?.id;
      if ((old.length > 1 || !following.current) && oldest !== undefined && old[0].sessionId === result.value.sessionId) {
        while (next[0].hasMore && !next.some(page => page.messages.some(message => message.id === oldest))) {
          const older = await fetchPage(next.length * 200, control.signal); if (generation !== request.current) return;
          if (older.value.sessionId !== result.value.sessionId || !older.value.messages.length || older.value.messages[0].id === next[0].messages[0]?.id) break;
          next.unshift(older.value);
        }
      }
      if (following.current || !old.length || explicit) apply(next, result.cached);
      else { buffered.current = next; setNewMessages(true); }
    } catch (e) {
      if (generation !== request.current || control.signal.aborted) return;
      if (!currentPages.current.length) {
        const prefix = `history:${conversationId}:`;
        const saved = (await db.kv.where('key').startsWith(prefix).toArray()).filter(row => /^\d+$/.test(row.key.slice(prefix.length))).map(row => row.value).filter(isHistory).sort((a, b) => a.offset - b.offset);
        if (generation !== request.current) return;
        if (saved.length) { apply(saved.map(page => ({ ...page, order: 'oldest', hasMore: false })), true); return; }
      }
      if (explicit || !currentPages.current.length) setError((e as Error).message);
    } finally { if (generation === request.current) { initialized.current = true; loading.current = false; setBusy(false); } }
  }
  async function latest() {
    revealed.current = null;
    following.current = true;
    if (buffered.current) apply(buffered.current, cached); else scrollLatest();
    await refreshTail(true);
  }
  useEffect(() => {
    if (!conversationId) return;
    let alive = true;
    // Read the device copy first; waiting for a failing network request makes the
    // page look empty and forces a second large reposition when history arrives.
    void (async () => {
      if (!currentPages.current.length) {
        const saved = (await db.kv.get(`history:${conversationId}:latest:0`).catch(() => undefined))?.value;
        if (alive && isHistory(saved)) apply([saved], true);
      }
      if (alive) await refreshTail(true);
    })();
    return () => { alive = false; };
  }, [conversationId]);
  useEffect(() => { if (seenConnection.current !== connectionVersion) { seenConnection.current = connectionVersion; void refreshTail(false, true); } }, [conversationId, connectionVersion]);
  useEffect(() => {
    const recover = () => { if (!document.hidden && navigator.onLine) void refreshTail(false, true); };
    window.addEventListener('online', recover); window.addEventListener('pageshow', recover); window.addEventListener('focus', recover);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.removeEventListener('online', recover); window.removeEventListener('pageshow', recover); window.removeEventListener('focus', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [conversationId]);
  useEffect(() => {
    if (seenVersion.current === version) return; seenVersion.current = version;
    const timers = [150, 1500, 4000].map(delay => setTimeout(() => void refreshTail(), delay));
    return () => timers.forEach(clearTimeout);
  }, [conversationId, version]);
  useEffect(() => {
    if (!conversationId) return;
    const check = () => { void refreshTail(); };
    const timer = setInterval(check, active ? 2000 : cached || error ? 8000 : 15000);
    window.addEventListener('herts-history', check);
    return () => { clearInterval(timer); window.removeEventListener('herts-history', check); };
  }, [conversationId, active, cached, error]);
  async function older() {
    const first = currentPages.current[0]; if (loading.current || !first?.hasMore || first.order !== 'latest') return;
    const control = new AbortController(); controller.current = control;
    const generation = ++request.current; loading.current = true; setBusy(true); setError(''); following.current = false;
    try {
      const result = await fetchPage(first.offset + 200, control.signal, true); if (generation !== request.current) return;
      if (result.value.sessionId !== first.sessionId) { loading.current = false; await refreshTail(true); return; }
      pending.current = anchor(); setPages(old => [result.value, ...old]); setCached(result.cached);
    } catch (e) { if (generation === request.current) setError((e as Error).message); }
    finally { if (generation === request.current) { loading.current = false; setBusy(false); } }
  }
  function pauseFollowing() { revealed.current = null; following.current = false; readAnchor.current = anchor(); }
  return { pages, cached, busy, error, setError, newMessages, latest, refresh: () => refreshTail(true), older, root, end, pauseFollowing };
}
