import {ModelPicker} from './ModelPicker';
import { SettingsSection, DialogFrame, DialogHeading, FormField } from './ui';
import { useEffect, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { ChevronRight, Folder, RefreshCw, SlidersHorizontal, X } from 'lucide-react';
import type { ConversationContext } from '../shared/conversations';
import { effectiveSettings, emptySettings, efforts, hasSettings, type Effort, type SessionValues, type SettingsView } from '../shared/sessionSettings';
import { api, db, saveSessionChoices, useApp, useSyncedSessionChoices } from './data';
import { useUpdatePreparation, useUpdateWork } from './updateSafety';

const labels: Record<Effort, string> = { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
const cachedView = (view: SettingsView): SettingsView => ({ ...view, source: (view.source === 'live' || view.source === 'current') ? 'saved' : view.source, sources: Object.fromEntries(Object.entries(view.sources || Object.fromEntries(Object.keys(view.current).map(key => [key, (view.source === 'live' || view.source === 'current') ? 'live' : 'saved']))).map(([key, source]) => [key, (source === 'live' || source === 'current') ? 'last-known' : source])) });
type CachedModels = NonNullable<SettingsView['catalogue']> & Pick<SettingsView, 'models'> & { settings?: SessionValues };
const catalogueKey = (profile: string) => `settings-models:${profile}`;

async function cacheSettingsView(key: string, view: SettingsView) {
  await db.transaction('rw', db.kv, async () => {
    if (view.catalogue) {
      const key = catalogueKey(view.catalogue.profile);
      const saved = (await db.kv.get(key))?.value as CachedModels | undefined;
      if (!saved || saved.updatedAt < view.catalogue.updatedAt || (saved.updatedAt === view.catalogue.updatedAt && !saved.settings)) {
        await db.kv.put({ key, value: { ...view.catalogue, models: view.models, settings: view.profile } satisfies CachedModels });
      }
    }
    await db.kv.put({ key, value: view });
  });
}

function useSettingsView(context?: ConversationContext) {
  const contextId = context?.id;
  const state = useApp(), [view, setView] = useState<SettingsView>(), [error, setError] = useState(''), [loading, setLoading] = useState(false);
  const [catalogue, setCatalogue] = useState<CachedModels>();
  const profile = context?.profile || state.gateway.profile || view?.catalogue?.profile;
  useEffect(() => {
    if (!profile) return;
    const subscription = liveQuery(() => db.kv.get(catalogueKey(profile))).subscribe(row => setCatalogue(row?.value));
    return () => subscription.unsubscribe();
  }, [profile]);
  const alive = useRef(true), sequence = useRef(0);
  const refresh = async (force = false) => {
    if (!state.online) return;
    const seq = ++sequence.current; setLoading(true);
    try {
      const query = new URLSearchParams({ ...(contextId ? { contextId } : {}), ...(force ? { refresh: 'true' } : {}) });
      const data: SettingsView = await api(`/session-settings?${query}`, undefined, undefined, 20000);
      if (alive.current && seq === sequence.current) { setView(data); setError(data.error || ''); await cacheSettingsView(`settings-view:${contextId || 'defaults'}`, data); }
      return alive.current && seq === sequence.current ? data : undefined;
    } catch (e) { if (alive.current && seq === sequence.current) { setError((e as Error).message); setView(old => old && cachedView(old)); } }
    finally { if (alive.current && seq === sequence.current) setLoading(false); }
  };
  useEffect(() => {
    alive.current = true; setView(undefined); setError(''); let active = true;
    void db.kv.get(`settings-view:${contextId || 'defaults'}`).then(row => { if (active && row) setView(current => current || cachedView(row.value)); });
    return () => { active = false; alive.current = false; sequence.current++; };
  }, [contextId]);
  const settings = state.snapshot.sessionSettings || emptySettings();
  const change = `${settings.defaults.revision}:${contextId ? settings.conversations[contextId]?.revision || 0 : ''}:${JSON.stringify(state.actions.filter(a => a.taskId === contextId && a.kind === 'send').slice(0, 1).map(a => [a.id, a.receipt, a.state === 'finished' || a.state === 'failed', a.settings]))}`;
  useEffect(() => { void refresh(); }, [contextId, state.online, state.gateway.online, change]);
  const cached = catalogue?.profile === profile ? catalogue : undefined;
  const latest = cached && cached.updatedAt >= (view?.catalogue?.updatedAt ?? 0) ? cached : undefined;
  const pending = contextId ? settings.conversations[contextId] || { revision: 0, values: {} } : view?.pending;
  const merged: SettingsView | undefined = view
    ? { ...(state.online && state.gateway.online ? view : cachedView(view)), models: latest?.models || view.models,
        profile: latest?.settings || view.profile, defaults: settings.defaults, pending: pending || view.pending }
    : context && !context.link && cached && pending
      ? { models: cached.models, profile: cached.settings || {}, defaults: settings.defaults, pending,
          current: {}, source: 'profile', available: false, uncertain: false }
      : undefined;
  return { view: merged, error, loading, refresh };
}

export function SessionSettingsControls({ context, onOpen, onClose, showStatus = true }: { showStatus?: boolean; context: ConversationContext; onOpen: () => void; onClose: () => void }) {
  const state = useApp(), { view, error, loading, refresh } = useSettingsView(context), [editing, setEditing] = useState(false);
  const local = state.settingsPending?.find(p => p.contextId === context.id);
  const settings = state.snapshot.sessionSettings;
  const pendingValues = settings?.conversations[context.id]?.values;
  const values = view ? effectiveSettings(view, !context.link)
    : { ...(!context.link && !context.botChat ? settings?.defaults.values : {}), ...pendingValues };
  const pending = hasSettings(pendingValues), saving = state.actions.some(a => a.taskId === context.id && a.kind === 'send' && a.receipt === 'pending');
  function open() { onOpen(); setEditing(true); if (!loading) void refresh(); }
  const model = values.model?.id || view?.modelName || (context.link ? 'Model unknown' : 'Hermes default');
  const effort = `${values.effort ? labels[values.effort].toLowerCase() : 'effort unknown'}${values.fast === true ? ' · fast' : ''}`;
  const wireEffort = view?.wireEffort && !pending && view.wireEffort !== values.effort ? ` → ${view.wireEffort}` : '';
  const saved = view?.sources ? Object.values(view.sources).some(source => source === 'saved' || source === 'last-known') : view?.source === 'saved';
  const note = pending ? '' : local ? 'Saved on device' : context.link && saved ? 'Last saved' : '';
  return <div className="session-settings-controls">
    <div className="session-settings-summary">
    <button type="button" className="session-settings-button" aria-label={`Conversation settings: ${model} · ${effort}${wireEffort}`} aria-haspopup="dialog" aria-expanded={editing} title={`Conversation settings: ${model} · ${effort}${wireEffort}`} disabled={!view || saving} onClick={open}>
      <SlidersHorizontal size={18} aria-hidden="true"/><span className="session-settings-label"><span className="session-settings-model">{model}</span><span className="session-settings-details"><span aria-hidden="true" className="session-settings-separator">·</span><span className="session-settings-effort">{effort}{wireEffort}</span></span></span>
    </button>
    {showStatus && <span className="session-settings-note session-settings-status" role="status">{note}</span>}
    </div>
    {local?.conflict && <p role="alert" className="inline-error">{local.conflict} <button type="button" className="text-button" onClick={() => void useSyncedSessionChoices(context.id)}>Use synced choices</button><button type="button" className="text-button" onClick={open}>Review choices</button></p>}
    {error && <p className="session-settings-note">{error} <button type="button" className="text-button" disabled={loading} onClick={() => void refresh(true)}>Refresh settings</button></p>}
    {editing && view && <SettingsDialog context={context} latest={view} reload={() => refresh(true)} close={() => { setEditing(false); onClose(); }}/>}
  </div>;
}

export function NewConversationDefaults() {
  const state = useApp(), { view, error, loading, refresh } = useSettingsView(), [editing, setEditing] = useState(false);
  const defaults = state.snapshot.sessionSettings?.defaults.values || {}, local = state.settingsPending?.find(p => !p.contextId);
  function open() { setEditing(true); if (!loading) void refresh(); }
  return <SettingsSection className="conversation-defaults" title={<button className="settings-defaults-trigger" aria-label="Edit conversation defaults" disabled={!view} onClick={open}><span>Conversation defaults<span className="settings-defaults-value">{defaults.model?.id || 'Hermes default'} · {defaults.effort ? labels[defaults.effort] : 'Default effort'}{defaults.fast !== undefined ? ` · Fast mode ${defaults.fast ? 'on' : 'off'}` : ''}</span></span><ChevronRight size={18}/></button>}>
    {local && <p className="subtle-note">Saved on this device until synced.</p>}
    {local?.conflict && <p role="alert" className="inline-error">{local.conflict} <button className="text-button" onClick={() => void useSyncedSessionChoices()}>Use synced defaults</button></p>}
    {error && <p className="inline-error">{error} <button className="text-button" disabled={loading} onClick={() => void refresh(true)}>Refresh settings</button></p>}
    {editing && view && <SettingsDialog latest={view} reload={() => refresh(true)} close={() => setEditing(false)}/>}
  </SettingsSection>;
}

function SettingsDialog({ context, latest, reload, close }: { context?: ConversationContext; latest: SettingsView; reload: () => Promise<SettingsView | undefined>; close: () => void }) {
  const state = useApp(), [view, setView] = useState(latest);
  const defaults = !context, [values, setValues] = useState<SessionValues>(structuredClone(defaults ? latest.defaults.values : latest.pending.values));
  const [revision, setRevision] = useState(defaults ? latest.defaults.revision : latest.pending.revision);
  const [reviewed, setReviewed] = useState(false);
  const [search, setSearch] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [browsing, setBrowsing] = useState(false);
  const [folder, setFolder] = useState<{ path: string; parent: string | null; directories: { name: string; path: string }[] }>();
  const work = useUpdateWork(); useUpdatePreparation({ blocked: () => 'Finish or cancel the conversation settings dialog before updating.' });
  const inherited = defaults ? latest.profile : context.link ? view.current : { ...latest.profile, ...latest.defaults.values };
  const effective = { ...inherited, ...values }, choice = effective.model;
  const selected = latest.models.find(m => m.id === choice?.id && m.provider === choice?.provider);
  const unsupported = values.effort !== undefined && (selected?.reasoning !== true || (values.effort === 'none' && selected.canDisableReasoning === false))
    ? 'This model does not support that effort choice. Use its existing/default effort or choose another model.'
    : effective.fast === true && selected?.fast !== true ? 'Fast mode is unavailable for this model. Choose Off or a model that supports it.' : '';
  const set = <K extends keyof SessionValues>(key: K, value: SessionValues[K]) => setValues(old => { const next = { ...old }; if (value === undefined) delete next[key]; else next[key] = value; return next; });
  async function browse(path?: string) {
    setBusy(true); setError('');
    try { setFolder(await api(`/session-directories?${new URLSearchParams({ ...(path ? { path } : {}), ...(context?.id ? { contextId: context.id } : {}) })}`, undefined, undefined, 20000)); setBrowsing(true); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function save(next = values) {
    if (busy) return; setBusy(true); setError('');
    try {
      let selectedValues = { ...next };
      if (next.cwd !== undefined) { if (next.cwd.trim()) selectedValues.cwd = next.cwd.trim(); else delete selectedValues.cwd; }
      if (selectedValues.cwd && state.online && state.gateway.online) {
        const result = await api(`/session-directories?${new URLSearchParams({ path: selectedValues.cwd, ...(context?.id ? { contextId: context.id } : {}) })}`, undefined, undefined, 20000);
        selectedValues = { ...selectedValues, cwd: result.path };
      }
      if (view.uncertain && !reviewed) throw new Error('Refresh the current settings before saving reviewed choices.');
      await saveSessionChoices(context?.id, revision, selectedValues, context?.link ? view.current : undefined, view.uncertain && reviewed);
      close();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function refreshView() {
    setBusy(true); setError('');
    try { const next = await reload(); if (next) { setView(next); setRevision(defaults ? next.defaults.revision : next.pending.revision); setReviewed(next.available && (next.source !== 'unknown' || !!next.current.model)); } else setError('Settings could not be refreshed. Try again.'); }
    finally { setBusy(false); }
  }
  const inheritedSource = (key: keyof SessionValues) => context?.link ? 'Current session setting' : !defaults && latest.defaults.values[key] !== undefined ? 'Herts default' : 'Hermes default';
  const inheritLabel = (key: keyof SessionValues) => context?.link ? 'Keep current session setting' : `Use ${inheritedSource(key)}`;
  return <DialogFrame className="session-settings-dialog form-dialog" size="wide" aria-labelledby="session-settings-title" close={close} busy={busy}>
    <form onSubmit={event => { event.preventDefault(); void work(save()); }}>
      <DialogHeading id="session-settings-title" close={close} busy={busy}>{defaults ? 'New conversation defaults' : 'Conversation settings'}</DialogHeading>
      <div className="form-dialog-body">
      {view.uncertain && <p role="alert" className="error-banner">An earlier settings change is unconfirmed. Refresh and review the current values. Applying reviewed choices allows them to be tried again only when you next press Send.</p>}
      <ModelPicker models={latest.models} value={values.model} onChange={value=>set('model',value)} search={search} setSearch={setSearch} disabled={busy} ariaLabel="Conversation model" inheritedLabel={`${inheritLabel('model')}${inherited.model?.id || (context?.link && view.modelName) ? ` (${inherited.model?.id || view.modelName})` : ' (model unknown)'}`}/>
      {values.model && <button type="button" className="text-button settings-inherit" disabled={busy} onClick={() => set('model', undefined)}>{inheritLabel('model')}</button>}
      <div className="session-settings-grid"><FormField label="Reasoning effort"><select aria-label="Reasoning effort" value={values.effort ?? ''} disabled={busy} onChange={e => set('effort', e.target.value ? e.target.value as Effort : undefined)}>
        <option value="">{inheritLabel('effort')}{inherited.effort ? ` (${labels[inherited.effort]})` : ' (effort unknown)'}</option>
        {efforts.map(e => <option key={e} value={e} disabled={selected?.reasoning !== true || (e === 'none' && selected.canDisableReasoning === false)}>{labels[e]}</option>)}
      </select></FormField><FormField label="Fast mode"><select aria-label="Fast mode" disabled={busy} value={values.fast === undefined ? '' : String(values.fast)} onChange={e => set('fast', e.target.value === '' ? undefined : e.target.value === 'true')}>
        <option value="">{inheritLabel('fast')}{inherited.fast === undefined ? ' (unknown)' : ` (${inherited.fast ? 'On' : 'Off'})`}</option><option value="false">Off</option><option value="true" disabled={selected?.fast !== true}>On</option>
      </select></FormField></div>
      <FormField label="Working folder on Hermes"><input aria-label="Working folder" value={values.cwd ?? inherited.cwd ?? ''} disabled={busy} onChange={e => set('cwd', e.target.value)} placeholder="Full path on the Hermes server"/></FormField>
      <div className="session-folder-actions">{(defaults || values.cwd === undefined) && <p className="subtle-note">{values.cwd !== undefined ? 'Herts default' : inheritedSource('cwd')}</p>}
      <div className="button-row"><button type="button" disabled={busy || !state.online || !state.gateway.online} onClick={() => void work(browse(effective.cwd))}><Folder size={16}/> Browse folders</button>{values.cwd && <button type="button" className="text-button" disabled={busy} onClick={() => set('cwd', undefined)}>{inheritLabel('cwd')}</button>}</div></div>
      {browsing && folder && <div className="session-folder-browser"><div className="settings-path">{folder.path}</div><div className="button-row">{folder.parent && <button type="button" disabled={busy} onClick={() => void work(browse(folder.parent!))}>Parent folder</button>}<button type="button" disabled={busy} onClick={() => { set('cwd', folder.path); setBrowsing(false); }}>Use this folder</button><button type="button" disabled={busy} onClick={() => setBrowsing(false)}>Close browser</button></div><ul>{folder.directories.map(dir => <li key={dir.path}><button type="button" disabled={busy} onClick={() => void work(browse(dir.path))}><Folder size={16}/>{dir.name}</button></li>)}</ul>{!folder.directories.length && <p>No subfolders.</p>}</div>}
      {((defaults && hasSettings(values)) || (!defaults && hasSettings(view.pending.values))) && <div className="session-reset-actions">
        {!defaults && <button type="button" className="text-button" disabled={busy} onClick={() => void work(save({}))}>Discard pending changes</button>}
        {defaults && <button type="button" className="text-button" disabled={busy} onClick={() => setValues({})}>Use Hermes defaults for all</button>}
      </div>}
      {unsupported && <p role="alert" className="inline-error">{unsupported}</p>}
      {view.error && <p className="subtle-note">{view.error}</p>}
      {!state.online && <p className="subtle-note">Choices are saved on this device until synced.</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      </div>
      <div className="session-dialog-actions form-dialog-footer"><button type="button" className="text-button" aria-label="Refresh current settings" disabled={busy || !state.online} onClick={() => void work(refreshView())}><RefreshCw size={15}/> Refresh<span className="session-refresh-detail"> current settings</span></button>
        <div className="button-row"><button type="button" disabled={busy} onClick={close}>Cancel</button><button className="primary-button" disabled={busy || !!unsupported || (view.uncertain && !reviewed)}>{busy ? 'Saving…' : defaults ? 'Save defaults' : view.uncertain ? 'Save reviewed choices' : 'Apply'}</button></div>
      </div>
    </form>
  </DialogFrame>;
}
