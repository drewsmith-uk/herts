import { SettingsSection, DialogFrame, FormField, ButtonLink } from '@herts/plugin-api/client';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Layers, Plus, Trash2 } from 'lucide-react';
import { liveQuery } from '@herts/plugin-api/client';
import { useDndContext, useDroppable } from '@dnd-kit/core';
import { originalSpaceId, spaceName, spacePath, type Space } from './model';
import { db, useApp, createSpace, renameSpace, deleteSpace, setDefaultSpace, rememberSpace, resolveSpaceConflict, type PendingSpace } from './data';
import { taskSpaceId } from './model';
import { TaskDropLink, useTaskInteractions } from './TaskDragging';
import { useUpdatePreparation } from '@herts/plugin-api/client';
export function useTaskDestination(conversationId?: string) {
    const state = useApp(), [saved, setSaved] = useState<{
        conversationId: string;
        spaceId?: string;
    }>();
    useEffect(() => {
        if (!conversationId)
            return;
        const query = liveQuery(() => db.kv.get(`link-intent:${conversationId}`)).subscribe(row => setSaved({ conversationId, spaceId: row ? row.value.spaceId || originalSpaceId : undefined }));
        return () => query.unsubscribe();
    }, [conversationId]);
    return (saved?.conversationId === conversationId ? saved?.spaceId : undefined) || state.snapshot.defaultSpaceId || originalSpaceId;
}
export function SpaceSwitcher({ spaceId, label = 'Viewing space' }: {
    spaceId: string;
    label?: string;
}) {
    const state = useApp();
    return <label className="space-switcher"><span>SPACE</span><select aria-label={label} value={spaceId} onChange={e => { rememberSpace(e.target.value); location.hash = spacePath(e.target.value); }}>{state.snapshot.spaces?.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}</select></label>;
}
function SpaceScrollSurface() {
    const id = 'space-tabs-scroll-surface';
    const { setNodeRef, over } = useDroppable({ id, data: { kind: 'scroll-surface' } });
    const { measureDroppableContainers } = useDndContext();
    const overTabs = over?.id === id || String(over?.id).startsWith('task-list:spaces:');
    // Measure the tab strip after entry, even if the pointer stops at the edge.
    useEffect(() => {
        if (overTabs) measureDroppableContainers([id]);
    }, [overTabs, measureDroppableContainers]);
    return <span ref={setNodeRef} className="space-scroll-surface" aria-hidden="true"/>;
}
export function SpaceTabs({ spaceId }: {
    spaceId: string;
}) {
    const { snapshot } = useApp(), { activeTask } = useTaskInteractions();
    const tabs = useRef<HTMLElement>(null), [creating, setCreating] = useState(false);
    useLayoutEffect(() => {
        const container = tabs.current, selected = container?.querySelector<HTMLElement>('[aria-current="page"]');
        if (!container || !selected)
            return;
        // Reveal the selected space on direct links and after creation, without
        // scrolling the document or undoing a manual scroll during dragging.
        const bounds = container.getBoundingClientRect(), item = selected.getBoundingClientRect();
        if (item.left < bounds.left)
            container.scrollLeft += item.left - bounds.left - 4;
        else if (item.right > bounds.right)
            container.scrollLeft += item.right - bounds.right + 4;
    }, [spaceId, snapshot.spaces?.map(space => space.name).join('\n')]);
    return <><div className="task-space-bar"><nav ref={tabs} className="space-tabs" aria-label="Task spaces" data-task-drop-scroll>
    <SpaceScrollSurface/>
    {snapshot.spaces?.map(space => <TaskDropLink key={space.id} surface="spaces" status="inbox" spaceId={space.id} className={`space-tab ${space.id === spaceId ? 'active' : ''}`} current={space.id === spaceId} destinationLabel={`${space.name} Inbox`} title={space.name}><span>{space.name}</span></TaskDropLink>)}
    <button className="space-add" aria-label="Create space" title="Create space" disabled={!!activeTask} onClick={() => setCreating(true)}><Plus size={20}/></button>
  </nav></div>{creating && <CreateSpaceDialog close={() => setCreating(false)}/>}</>;
}
function CreateSpaceDialog({ close }: {
    close: () => void;
}) {
    const { online } = useApp();
    const [name, setName] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    async function save(event: FormEvent) {
        event.preventDefault();
        if (busy || !name.trim())
            return;
        setBusy(true);
        setError('');
        try {
            const id = await createSpace(name);
            close();
            rememberSpace(id);
            location.hash = spacePath(id);
        }
        catch (e) {
            setError((e as Error).message);
            setBusy(false);
        }
    }
    return <DialogFrame className="space-dialog" aria-labelledby="create-space-heading" close={close} busy={busy} dismissOnBackdrop><form onSubmit={save}>
    <h2 id="create-space-heading"><Layers size={21}/>Create space</h2>
    <FormField label="Space name"><input aria-label="New space name" placeholder="e.g. Work" value={name} onChange={event => setName(event.target.value)} maxLength={80} required disabled={busy}/></FormField>
    {!online && <p>Saved on this device and synced when you reconnect.</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="button-row"><button type="button" disabled={busy} onClick={close}>Cancel</button><button className="primary-button" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create space'}</button></div>
  </form></DialogFrame>;
}
export function SpaceSettings() {
    const defaultForm = useId(), [pendingDefault, setPendingDefault] = useState<string>();
    const state = useApp(), [name, setName] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    useUpdatePreparation({ blocked: () => pendingDefault ? 'Wait for the default space change before updating.' : name || busy ? 'Save or clear the new space name before updating.' : undefined });
    async function makeDefault(id: string) {
      if (pendingDefault || id === state.snapshot.defaultSpaceId) return;
      setPendingDefault(id); setError('');
      try { await setDefaultSpace(id); } catch (error) { setError((error as Error).message); } finally { setPendingDefault(undefined); }
    }
    async function add(e: FormEvent) {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
            await createSpace(name);
            setName('');
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    return <SettingsSection className="spaces-settings" title="Task spaces" icon={<Layers size={22}/>}>

    <form id={defaultForm} hidden/>
    <div className="space-management-list">{state.snapshot.spaces?.map(space => <SpaceName key={space.id} space={space} defaultForm={defaultForm} isDefault={space.id === (pendingDefault || state.snapshot.defaultSpaceId)} defaultBusy={!!pendingDefault} makeDefault={() => makeDefault(space.id)}/>)}</div>
    <form className="new-space-form" onSubmit={add}><FormField label="New space"><input aria-label="New space name" placeholder="e.g. Work" value={name} onChange={e => setName(e.target.value)} maxLength={80} disabled={busy}/></FormField><button disabled={busy || !name.trim()}><Plus size={16}/> Create space</button></form>
    {error && <p role="alert" className="inline-error">{error}</p>}
  </SettingsSection>;
}
function SpaceName({ space, defaultForm, isDefault, defaultBusy, makeDefault }: {
    space: Space;
    defaultForm: string;
    isDefault: boolean;
    defaultBusy: boolean;
    makeDefault(): Promise<void>;
}) {
    const { snapshot } = useApp();
    const [name, setName] = useState(space.name), [error, setError] = useState(''), [busy, setBusy] = useState(false), [deleting, setDeleting] = useState(false);
    const hasTasks = snapshot.tasks.some(task => taskSpaceId(task) === space.id);
    useUpdatePreparation({ blocked: () => name !== space.name || busy ? 'Save the space name before updating.' : undefined });
    const previousName = useRef(space.name);
    useEffect(() => { const previous = previousName.current; previousName.current = space.name; setName(current => current === previous ? space.name : current); }, [space.name]);
    async function save(e: FormEvent) { e.preventDefault(); setBusy(true); setError(''); try {
        await renameSpace(space.id, name);
    }
    catch (e) {
        setError((e as Error).message);
    }
    finally {
        setBusy(false);
    } }
    return <div className="space-management-block" data-space-id={space.id}><form className="space-name-form" onSubmit={save}>
      <input aria-label={`Name of ${space.name} space`} value={name} disabled={busy} onChange={e => setName(e.target.value)} maxLength={80}/>
      <div className="space-actions"><label className="space-default"><input type="radio" form={defaultForm} name="default-space" value={space.id} checked={isDefault} disabled={busy || defaultBusy} aria-label={`Default space: ${space.name}`} onChange={() => void makeDefault()}/>{isDefault ? 'Default space' : 'Set as default'}</label>
      <div className="button-row"><button disabled={busy || !name.trim() || name.trim() === space.name}>Rename</button><ButtonLink href={`#${spacePath(space.id)}`}>Open</ButtonLink>
      {!isDefault && <button type="button" className="quiet-button danger-button" disabled={busy || hasTasks || name !== space.name} onClick={() => setDeleting(true)} aria-label={`Delete ${space.name} space`}><Trash2 size={15}/></button>}</div></div>
    </form>
    {isDefault && <p className="subtle-note">Choose another default space before deleting this space.</p>}
    {!isDefault && hasTasks && <p className="subtle-note">Move all tasks out first, including Done and Snoozed items.</p>}
    {error && <p role="alert" className="inline-error">{error}</p>}{deleting && <DeleteSpaceDialog space={space} close={() => setDeleting(false)}/>}</div>;
}
function DeleteSpaceDialog({ space, close }: { space: Space; close: () => void }) {
    const { snapshot, online } = useApp();
    const [busy, setBusy] = useState(false), [error, setError] = useState('');
    async function remove(event: FormEvent) {
        event.preventDefault(); if (busy) return; setBusy(true); setError('');
        try { await deleteSpace(space.id); close(); }
        catch (e) { setError((e as Error).message); setBusy(false); }
    }
    return <DialogFrame className="space-dialog" aria-labelledby="delete-space-heading" close={close} busy={busy}><form onSubmit={remove}>
      <h2 id="delete-space-heading">Delete “{space.name}”?</h2><p>This removes the empty space and its list tabs. You can create a new space again later.</p>
      {snapshot.defaultSpaceId === space.id && <p>Choose another default space before deleting this space.</p>}
      {!online && <p>The deletion will sync when you reconnect. If another device has added tasks, the space will be kept.</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="button-row"><button type="button" disabled={busy} onClick={close}>Cancel</button><button className="danger-button" disabled={busy}>{busy ? 'Deleting…' : 'Delete space'}</button></div>
    </form></DialogFrame>;
}
export function SpaceConflict({ pending }: {
    pending: PendingSpace;
}) {
    const state = useApp(), [name, setName] = useState(pending.op.name || ''), [error, setError] = useState('');
    useUpdatePreparation({ blocked: () => name !== (pending.op.name || '') ? 'Save your choice of space name before updating.' : undefined });
    const creating = pending.op.kind === 'create';
    const resolve = (keep: boolean) => { setError(''); void resolveSpaceConflict(pending.id, keep, ['default', 'delete'].includes(pending.op.kind) ? undefined : name).catch(e => setError(e.message)); };
    if (pending.op.kind === 'delete') return <div className="conflict-banner"><strong>The space could not be deleted</strong><p>{pending.conflict}</p><div className="button-row"><button onClick={() => resolve(true)}>Try deleting again</button><button onClick={() => resolve(false)}>Keep space</button></div>{error && <p role="alert">{error}</p>}</div>;
    return <div className="conflict-banner"><strong>A space change needs your choice</strong><p>{pending.conflict}</p>
    {pending.op.kind === 'default' ? <><p>Your default: {spaceName(state.snapshot, pending.op.spaceId)}</p><p>Synced default: {spaceName(state.remote, state.remote.defaultSpaceId)}</p></> : <><label>Space name<input aria-label="Resolve space name" value={name} onChange={e => setName(e.target.value)} maxLength={80}/></label>{!creating && <p>Synced name: {spaceName(state.remote, pending.op.spaceId)}</p>}</>}
    {creating && <p>Choose another name to keep this space and its saved tasks.</p>}
    <div className="button-row"><button onClick={() => resolve(true)} disabled={pending.op.kind !== 'default' && !name.trim()}>{creating ? 'Retry with this name' : 'Keep my change'}</button>{!creating && <button onClick={() => resolve(false)}>Use synced version</button>}</div>{error && <p role="alert" className="inline-error">{error}</p>}
  </div>;
}
