import { undoableAction, subscribeCore, useCore, getCore, pluginLocal, mutatePlugin, resolvePluginOperation, pluginQuery, conversationDrafts, submit, sync, publish, rebuild, type CoreState } from '@herts/plugin-api/client';
import { normalizeUrl, emptyReading, retainsArticle, type ReadingState, type ReadingOp, type ReadingItem, type Article } from './model';
export { sync, publish };
type ArticleSummary = Pick<Article, 'itemId' | 'version' | 'status'> & { available: boolean };
const summary = (article: Article): ArticleSummary => ({ itemId: article.itemId, version: article.version, status: article.status, available: !!article.html });
const copies: Record<string, ArticleSummary> = {}, errors: Record<string, {
    version: number;
    message: string;
}> = {};
const fetching = new Map<string, Promise<Article>>();
let generation = -1;
function adapt(core: CoreState) {
    const nextGeneration = core.plugins.entries.find(e => e.manifest.id === 'reading')?.generation ?? 0;
    if (generation !== nextGeneration) {
        for (const key of Object.keys(copies))
            delete copies[key];
        for (const key of Object.keys(errors))
            delete errors[key];
        generation = nextGeneration;
    }
    const reading = (core.pluginData.reading?.records.state || emptyReading()) as ReadingState;
    return { ...core, snapshot: { ...core.snapshot, reading }, remote: { ...core.remote, reading: (core.pluginRemote.reading?.records.state || emptyReading()) as ReadingState }, readingPending: core.pluginPending.filter(p => p.pluginId === 'reading').map(p => ({ op: p.operation.input as ReadingOp, order: p.order, conflict: p.conflict })), articleCopies: copies, articleDownloads: [...fetching.keys()], articleErrors: { ...errors } };
}
const current = () => adapt(getCore());
export function useApp() { return adapt(useCore()); }
export const db = { get kv() { return pluginLocal('reading').kv; }, get drafts() { return pluginLocal('reading').drafts; }, get articles() { return pluginLocal('reading').articles; } };
export async function mutateReading(op: ReadingOp) { return mutatePlugin('reading', 'reading', op, op.contextId || current().snapshot.reading.items.find(i => i.id === op.itemId)?.contextId); }
export async function addReading(raw: string, title = '', conversationId?: string, entryId?: string) {
    const url = normalizeUrl(raw), state = current(), context = conversationId ? state.snapshot.contexts.find(c => c.aliases.includes(conversationId)) : undefined;
    const cleanTitle = title.trim().slice(0, 2000);
    // A pasted URL in the optional title must not disguise a different link.
    // Validate before creating a draft, queueing a reading item or sending it.
    if (/^https?:\/\/\S+$/i.test(cleanTitle) && normalizeUrl(cleanTitle) !== url)
        throw new Error('The title is a different link. Check the Link field, then clear the title or enter a descriptive title.');
    const prepared = entryId && state.snapshot.reading.items.find(item => item.id === entryId);
    if (prepared) {
        if (prepared.urlKey !== url) throw new Error('This draft has already been saved with a different link. Open the saved item or start a new reading entry for this link.');
        return prepared.id;
    }
    const existing = context && state.snapshot.reading.items.find(i => i.contextId === context.id && i.urlKey === url);
    if (existing)
        return existing.id;
    const pending = conversationId && state.readingPending.find(p => p.op.kind === 'create' && p.op.url === url && (p.op.conversationId === conversationId || context && p.op.contextId === context.id));
    if (pending)
        return pending.op.itemId;
    const itemId = entryId || crypto.randomUUID(), contextId = context?.id || entryId || crypto.randomUUID();
    if (!conversationId && !entryId)
        await conversationDrafts.put({ id: contextId, text: url, files: [] });
    await mutateReading({ id: crypto.randomUUID(), itemId, contextId, kind: 'create', url, title: cleanTitle || url, ...(conversationId ? { conversationId } : {}), at: Date.now() });
    return itemId;
}
export async function readingChange(itemId: string, change: Partial<ReadingOp> & Pick<ReadingOp, 'kind'>) { const state = current(), item = state.snapshot.reading.items.find(i => i.id === itemId); return mutateReading({ id: crypto.randomUUID(), itemId, at: Date.now(), ...change, ...(change.kind === 'title' ? { baseTitle: change.baseTitle ?? item?.title } : {}), ...(change.kind === 'read' ? { baseReadAt: item?.readAt ?? null } : {}), ...(change.kind === 'reorder' ? { listVersion: state.snapshot.reading.unread.version } : {}) }); }
export async function resolveReadingConflict(id: string, keep: boolean) { const state = current(), pending = state.readingPending.find(p => p.op.id === id); if (!pending)
    return; const item = state.remote.reading.items.find(i => i.id === pending.op.itemId); return resolvePluginOperation(id, keep ? { ...pending.op, baseReadAt: item?.readAt ?? null, listVersion: state.remote.reading.unread.version, ...(pending.op.kind === 'title' ? { baseTitle: item?.title } : {}) } : undefined); }
export function getArticle(id: string): Promise<Article> {
    const state = current();
    const version = state.snapshot.reading.items.find(item => item.id === id)?.downloadVersion;
    const key = articleRequestKey(state, id, version);
    const previous = fetching.get(key); if (previous) return previous;
    const request = readArticle(id).catch(error => {
        const latest = current();
        if (articleRequestKey(latest, id, latest.snapshot.reading.items.find(item => item.id === id)?.downloadVersion) === key)
            errors[id] = { version: version!, message: error.message };
        throw error;
    }).finally(() => { fetching.delete(key); publish(); });
    fetching.set(key, request); publish(); return request;
}
export function articleRequestKey(state: ReturnType<typeof adapt>, id: string, version?: number) {
    // A read before confirmation can return the previous article.
    const pending = state.readingPending.find(p => p.op.itemId === id && p.op.kind === 'offline');
    return `${generation}:${pending?.op.id || ''}:${id}:${version}`;
}
async function readArticle(id: string): Promise<Article> {
    const local = pluginLocal('reading'), startGeneration = current().plugins.entries.find(e => e.manifest.id === 'reading')?.generation;
    const cached = await local.articles.get(id).catch(() => undefined);
    const requestedItem = current().snapshot.reading.items.find(item => item.id === id);
    if (cached && cached.version === requestedItem?.downloadVersion && current().plugins.entries.find(e => e.manifest.id === 'reading')?.generation === startGeneration) {
        copies[id] = summary(cached);
        return cached;
    }
    const article = await pluginQuery('reading', 'article', { id }) as Article;
    const state = current(), item = state.snapshot.reading.items.find(i => i.id === id);
    if (state.plugins.entries.find(e => e.manifest.id === 'reading')?.generation !== startGeneration)
        throw new Error('Reading data was reset.');
    if (item?.downloadVersion !== article.version)
        return article;
    if (item && retainsArticle(item, state.snapshot.reading) && item.downloadVersion === article.version && !state.readingPending.some(p => p.op.itemId === id || p.op.kind === 'settings')) {
        try {
            await local.articles.put(article);
            copies[id] = summary(article);
            delete errors[id];
        }
        catch {
            errors[id] = { version: article.version, message: 'Could not save the article on this device. Free some storage and retry the download.' };
        }
    }
    await rebuild();
    return article;
}
export function startReading() {
    let stopped = false, running = false, requested = false;
    let last = '', indexNeeded = true;
    const retryAt = new Map<string, number>();
    async function download() {
        if (stopped || running) return;
        running = true;
        try {
            do {
                requested = false;
                const start = current(), local = db.articles;
                const epoch = generation;
                if (indexNeeded) {
                    const index: ArticleSummary[] = local.summaries ? await local.summaries() : (await local.toArray()).map(summary);
                    if (stopped || epoch !== generation) return;
                    for (const id of Object.keys(copies)) delete copies[id];
                    for (const row of index) copies[row.itemId] = row;
                    indexNeeded = false;
                    publish();
                }
                const reading = start.snapshot.reading;
                const pending = new Set(start.readingPending.map(p => p.op.itemId));
                if (!start.pluginData.reading?.records.state) continue;
                const settingsPending = start.readingPending.some(p => p.op.kind === 'settings');
                const items = new Map(reading.items.map(item => [item.id, item]));
                for (const [id, copy] of Object.entries(copies)) {
                    const item = items.get(id);
                    if (stopped || requested || epoch !== generation) break;
                    if (item?.articleHold || item && retainsArticle(item, reading) && item.downloadVersion === copy.version) continue;
                    const remove = item && (item.readAt !== null || item.offline === 'remove');
                    if (!remove && (pending.has(id) || settingsPending)) continue;
                    if (local.removeVersion) await local.removeVersion(id, copy.version);
                    else await local.delete(id);
                    if (copies[id] === copy) delete copies[id];
                    publish();
                }
                if (!start.online || settingsPending) continue;
                for (const item of reading.items) {
                    if (stopped || requested || epoch !== generation) break;
                    const key = `${item.id}:${item.downloadVersion}`;
                    if (!retainsArticle(item, reading) || pending.has(item.id) || copies[item.id]?.version === item.downloadVersion ||
                        (retryAt.get(key) || 0) > Date.now()) continue;
                    try { await getArticle(item.id); }
                    catch { /* Retry after the connection check. */ }
                    if (!copies[item.id]) retryAt.set(key, Date.now() + 30000);
                }
            } while (requested && !stopped);
        } finally { running = false; }
    }
    function check(force = false) {
        const core = getCore(), data = core.pluginData.reading;
        const key = JSON.stringify([core.online, core.connectionVersion, data?.generation, data?.revision,
            core.pluginPending.filter(p => p.pluginId === 'reading').map(p => [p.id, p.conflict])]);
        if (!force && last === key) return;
        if (force || core.connectionVersion !== connection) {
            retryAt.clear();
            indexNeeded = true;
        }
        connection = core.connectionVersion;
        last = key;
        requested = true;
        void download().catch(() => { indexNeeded = true; });
    }
    let connection = getCore().connectionVersion;
    const stop = subscribeCore(() => check());
    const reconcile = () => { if (!document.hidden) check(true); };
    window.addEventListener('focus', reconcile);
    const timer = setInterval(reconcile, 60000);
    check();
    return () => { stopped = true; stop(); clearInterval(timer); window.removeEventListener('focus', reconcile); };
}

export async function restoreReading(item: ReadingItem, beforeId: string | null) {
    await sync();
    const now = current().snapshot.reading.items.find(row => row.id === item.id);
    if (!now || (now.readAt === null) === (item.readAt === null)) throw new Error('The item changed. Check the reading list.');
    await readingChange(item.id, { kind: 'read', read: item.readAt !== null, restoreReadAt: item.readAt ?? undefined, beforeId });
}

export function changeReadingWithUndo(item: ReadingItem, beforeId: string | null) {
    const articleHold = crypto.randomUUID();
    return undoableAction(`reading:${item.id}`, item.readAt === null ? 'Marked as read.' : 'Marked as unread.',
        () => readingChange(item.id, { kind: 'read', read: item.readAt === null, articleHold }),
        () => restoreReading(item, beforeId),
        () => readingChange(item.id, { kind: 'release', articleHold }));
}
