import { ComposerTextPreview } from './ComposerTextPreview';
import { createPortal } from 'react-dom';
import { cleanLocalFiles } from './fileRetention';
import { attachmentSize } from './attachmentStorage';
import { liveQuery } from 'dexie';
import { useEffect, useLayoutEffect, useRef, useState, useId, type ReactNode } from 'react';
import { ChevronDown, LoaderCircle, Mic, Paperclip, Send, X } from 'lucide-react';
import type { Action } from '../shared/core';
import type { ConversationContext } from '../shared/conversations';
import { addFile, createLocalConversation, db, getState, replaceDraftVersion, saveConversationDraft, submit, useApp, type Draft, type LocalFile } from './data';
import { copySavedMessage } from './savedMessages';
import { SavedMessages } from './SavedMessages';
import { SubmissionRecovery } from './SubmissionRecovery';
import { SessionSettingsControls } from './SessionSettings';
import { Voice } from './Voice';
import { useDraftPersistence, useUpdatePreparation } from './updateSafety';

export const composerCapabilities = { taskCapture: true, captureLayout: true, transformDraft: true, textPreview: true, settingsFields: true } as const;

export function ComposerPlaceholder({ capture = false, inputLabel = 'Message Hermes' }: { capture?: boolean; inputLabel?: string }) {
  return <div className={`composer-wrap composer-loading ${capture ? 'composer-docked composer-capture is-collapsed' : 'composer-entry is-expanded'}`} aria-busy="true" role="status" aria-label="Opening draft">
    {!capture && <div className="composer-settings-row"><span className="composer-loading-settings">Opening draft…</span></div>}
    <div className="composer">
      <textarea aria-label={inputLabel} placeholder={`${inputLabel}…`} disabled rows={3}/>
      <div className="composer-tools"><div className="button-row">
        <button type="button" className="icon-button" aria-label="Attach files" disabled><Paperclip size={20}/></button>
        <div className="voice-control"><button type="button" className="icon-button" aria-label="Dictate" disabled><Mic size={19}/></button></div>
      </div></div>
    </div>
  </div>;
}

export interface MessageComposerProps {
  context: ConversationContext;
  initialText?: string;
  canSend?: boolean;
  docked?: boolean;
  capture?: boolean;
  settingsFields?: ReactNode;
  quietStatus?: boolean;
  fields?: ReactNode | ((draft: Draft) => ReactNode);
  persist?: (draft: Draft) => Promise<unknown>;
  textPreview?: (text: string) => ReactNode;
  textPreviewHint?: string;
  transformDraft?: (draft: Draft) => Draft;
  prepare?: (draft: Draft) => Promise<void>;
  saveLabel?: string;
  primaryAction?: 'send' | 'save';
  inputLabel?: string;
  sendLabel?: string;
  destination?: string;
  agentOptions?: boolean;
  allowSaveEmpty?: boolean;
  onSaved?: () => void | Promise<void>;
  onSending?: () => void;
  onSubmissionChange?: (draft: Draft | undefined) => void;
  onSent?: () => void | Promise<void>;
  owner?: string;
  voiceOwner?: string;
  recordRequest?: string;
  savedMessagesHost?: HTMLElement | null;
  recoveryInHistory?: boolean;
}
export function MessageComposer({ context, initialText = '', canSend = true, docked = false, capture = false, fields, settingsFields, quietStatus = false, persist, textPreview, textPreviewHint, transformDraft, prepare, saveLabel, primaryAction = 'send', inputLabel, sendLabel = 'Send', destination, agentOptions = false, allowSaveEmpty = false, onSaved, onSending, onSubmissionChange, onSent, owner, voiceOwner, recordRequest, savedMessagesHost, recoveryInHistory = false }: MessageComposerProps) {
  const state = useApp(), [draft, setDraft] = useState<Draft>({ id: context.id, text: initialText, files: [] });
  const [files, setFiles] = useState<LocalFile[]>([]), [loaded, setLoaded] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [dirty, setDirty] = useState(false);
  const [recording, setRecording] = useState(false), [expanded, setExpanded] = useState(!docked), [settingsOpen, setSettingsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null), input = useRef<HTMLInputElement>(null), root = useRef<HTMLDivElement>(null);
  const previewHintId = useId();
  const focusAfterSave = useRef(false);
  const reconciled = useRef(new Set<string>());
  const recovery = useRef<{ id: string; draft: Draft } | undefined>(undefined);
  const draftRef = useRef(draft), working = useRef(false), attaching = useRef(false), voiceBusy = useRef(false), write = useRef(0);
  const ensure = async () => { if (!getState().snapshot.contexts.some(c => c.id === context.id)) await createLocalConversation(context.title, context.id); };
  const persistDraft = async (next: Draft) => { if (persist) return persist(next); await saveConversationDraft(next); await ensure(); };
  const saveDraft = useDraftPersistence({ put: persistDraft });
  useUpdatePreparation({ blocked: () => working.current || attaching.current ? 'Wait for your message or attachment to finish saving before updating.' : undefined });
  useEffect(() => {
    const subscription = liveQuery(() => db.drafts.get(context.id)).subscribe({ next: value => {
      if (!dirty) { const next = value || { id: context.id, text: initialText, files: [] }; setDraft(next); draftRef.current = next; }
      setLoaded(true);
    }, error: () => setError('Your draft could not be opened. Reload to try again.') });
    return () => subscription.unsubscribe();
  }, [context.id, dirty]);
  useEffect(() => { let alive = true; void db.files.bulkGet(draft.files).then(rows => { if (alive) setFiles(rows.filter(Boolean) as LocalFile[]); }); return () => { alive = false; }; }, [draft.files.join(',')]);
  useLayoutEffect(() => { const el = textarea.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 156)}px`; }, [draft.text, expanded]);
  useLayoutEffect(() => {
    // Restoring a saved message disables the editor while it is saved. Focus
    // only after React has committed the enabled editor, including on slow devices.
    if (focusAfterSave.current && loaded && !busy && expanded) {
      focusAfterSave.current = false; textarea.current?.focus({ preventScroll: true });
    }
  });
  const pendingWrite = useRef<Promise<unknown> | undefined>(undefined);
  async function update(value: Draft) {
    const next = { ...value, version: crypto.randomUUID() };
    const removed = draftRef.current.files.filter(id => !next.files.includes(id));
    const sequence = ++write.current; draftRef.current = next; setDraft(next); setDirty(true); setNotice('');
    try { pendingWrite.current = saveDraft(next); await pendingWrite.current; if (sequence === write.current) setDirty(false); }
    catch { setError('Could not save your draft. Keep this page open until device storage is available.'); throw new Error('Draft storage unavailable'); }
    // Cleanup must not turn a successfully saved message into a failed send.
    if (removed.length) void cleanLocalFiles(removed).catch(() => {});
  }
  function open(focus = true) { focusAfterSave.current = focus; setExpanded(true); }
  async function attach(selected: FileList | null) {
    if (!selected || working.current || attaching.current) return;
    attaching.current = true; setBusy(true); setError(''); open(false);
    try { const ids = []; for (const file of Array.from(selected)) ids.push(await addFile(file, file.name, owner)); await update({ ...draftRef.current, files: [...draftRef.current.files, ...ids], submissionId: undefined }); }
    catch (e) { setError((e as Error).message); }
    finally { attaching.current = false; setBusy(false); if (input.current) input.current.value = ''; }
  }
  const uncertain = state.localSubmissions.some(s => s.taskId === context.id);
  useEffect(() => { if (!recoveryInHistory && uncertain && !busy) setExpanded(true); }, [uncertain, busy, recoveryInHistory]);
  const currentRun = state.activitySummaries[context.id]?.main || state.actions.find(a => !a.cancelled && a.taskId === context.id && ['send', 'continue'].includes(a.kind));
  const running = currentRun && !state.bindings[context.id]?.unavailable && !['finished', 'failed', 'ready', 'unknown'].includes(currentRun.state);
  const savingAllowed = loaded && !recording && !busy && !uncertain && !settingsOpen;
  const primarySend = primaryAction !== 'save' || !saveLabel;
  const allowed = !running && loaded && !recording && !busy && !uncertain && canSend && state.online && state.gateway.online;
  async function finishSubmission(sent: Draft, accepted: boolean, action?: Action) {
    const clear = accepted && (!action || action.text === sent.text && JSON.stringify(action.uploadIds) === JSON.stringify(sent.files));
    const next = clear ? { id: sent.id, text: '', files: [], version: crypto.randomUUID() } : { ...sent, submissionId: undefined };
    if (!await replaceDraftVersion(sent, next)) return;
    if (clear) {
      if (sent.files.length) void cleanLocalFiles(sent.files).catch(() => {});
      setExpanded(false);
      await onSent?.();
    }
  }
  async function commit(send: boolean) {
    if (working.current || attaching.current || voiceBusy.current || settingsOpen || !savingAllowed || (send && (!allowed || document.hidden))) return;
    const current = draftRef.current; if (!current.text.trim() && !current.files.length && (send || !allowSaveEmpty)) return;
    working.current = true; setBusy(true); setError('');
    let submitted: (Draft & { submissionId: string }) | undefined;
    try {
      await pendingWrite.current;
      let transformed = transformDraft?.(current) || current;
      if (!current.version && !await db.drafts.get(current.id)) {
        await update(transformed);
        transformed = draftRef.current;
      } else if (transformed !== current) {
        transformed = { ...transformed, version: crypto.randomUUID() };
        if (!await replaceDraftVersion(current, transformed)) throw new Error('The draft changed. Check it before continuing.');
      }
      submitted = send ? { ...transformed, submissionId: crypto.randomUUID() } : undefined;
      if (submitted) {
        setSubmitting(true); onSubmissionChange?.(submitted); onSending?.();
        if (onSubmissionChange) setExpanded(false);
      }
      if (!persist) await ensure();
      await prepare?.(transformed);
      if (submitted) {
        const id = submitted.submissionId;
        if (!await replaceDraftVersion(transformed, submitted)) throw new Error('The draft changed. Check it before sending.');
        recovery.current = { id, draft: submitted };
        await submit({ id, contextId: context.id, kind: 'send', text: transformed.text, uploadIds: transformed.files });
        recovery.current = undefined;
        reconciled.current.add(id);
        await finishSubmission(submitted, true);
      } else { await onSaved?.(); setNotice('Saved. Your message has not been sent.'); }
    } catch (e) {
      const submissionId = submitted?.submissionId;
      const unconfirmed = submissionId && getState().localSubmissions.some(s => s.id === submissionId);
      setError(unconfirmed ? '' : (e as Error).message);
      if (!unconfirmed) open(false);
    }
    finally { working.current = false; setBusy(false); setSubmitting(false); if (submitted) onSubmissionChange?.(undefined); }
  }
  // A lost HTTP reply can be followed by a confirmed receipt over the event stream.
  // Finish this same send; never repeat it or leave its text ready to send twice.
  useEffect(() => {
    const pending = recovery.current || (loaded && draft.submissionId ? { id: draft.submissionId, draft } : undefined);
    if (!pending || working.current || reconciled.current.has(pending.id)) return;
    const action = state.actions.find(a => a.id === pending.id);
    if (action?.receipt === 'rejected') { recovery.current = undefined; reconciled.current.add(pending.id); void finishSubmission(pending.draft, false).catch(e => setError(e.message)); return; }
    if (action?.receipt !== 'accepted') return;
    recovery.current = undefined; reconciled.current.add(pending.id); working.current = true; setBusy(true);
    void (async () => {
      await finishSubmission(pending.draft, true, action);
      setError('');
    })().catch(e => setError((e as Error).message)).finally(() => { working.current = false; setBusy(false); });
  }, [state.actions, busy, loaded, draft.submissionId]);
  async function restore(action: Action) {
    if (working.current || attaching.current || voiceBusy.current) return;
    working.current = true; setBusy(true); setError('');
    try { const next = await copySavedMessage(action, draftRef.current); setDraft(next); draftRef.current = next; open(); setNotice('Added to your draft.'); }
    catch (e) { setError((e as Error).message); }
    finally { working.current = false; setBusy(false); }
  }
  const hasDraft = !!draft.text.trim() || !!draft.files.length;
  const secondarySave = saveLabel && primarySend && <button type="button" disabled={!savingAllowed || (!hasDraft && !allowSaveEmpty)} onClick={() => void commit(false)}>{saveLabel}</button>;
  const draftStatus = submitting || uncertain ? '' : dirty ? 'Saving draft…' : !state.online ? 'Offline. Your draft stays on this device.' : !state.gateway.online ? 'Hermes is unavailable. Your draft is saved.' : hasDraft && !quietStatus ? 'Draft saved on this device · Not sent' : '';
  const showingSubmission = submitting && !!onSubmissionChange;
  const preview = !showingSubmission && textPreview?.(draft.text);
  const hasPreview = preview != null && preview !== false;
  const editor = <textarea ref={textarea} aria-describedby={hasPreview && textPreviewHint ? previewHintId : undefined} onFocus={() => setExpanded(true)} aria-label={inputLabel || `Message ${context.botChat ? context.title : 'Hermes'}`} placeholder={inputLabel ? `${inputLabel}…` : `Message ${context.botChat ? context.title : 'Hermes'}…`} value={showingSubmission ? '' : draft.text} disabled={!loaded || busy} onChange={event => { void update({ ...draftRef.current, text: event.target.value, submissionId: undefined }).catch(() => {}); }} rows={3} onKeyDown={event => { if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void commit(primarySend); } }}/>;
  return <div ref={root} className={`composer-wrap ${docked ? 'composer-docked' : 'composer-entry'} ${capture ? 'composer-capture' : ''} ${expanded ? 'is-expanded' : 'is-collapsed'}`}>
    <div className="composer-expanded">
      <div className={`composer-settings-row ${settingsFields ? 'has-settings-fields' : ''}`}>{agentOptions ? <details className="agent-options"><summary>Agent options</summary><SessionSettingsControls showStatus={!settingsFields} context={context} onOpen={() => { void ensure(); setSettingsOpen(true); }} onClose={() => setSettingsOpen(false)}/></details> : <SessionSettingsControls showStatus={!settingsFields} context={context} onOpen={() => { void ensure(); setSettingsOpen(true); }} onClose={() => setSettingsOpen(false)}/>}{settingsFields && <fieldset className="composer-settings-fields" disabled={!loaded || busy || uncertain}>{settingsFields}</fieldset>}{docked && <button className="icon-button composer-collapse" aria-label="Collapse message box" onClick={() => { textarea.current?.blur(); setExpanded(false); }}><ChevronDown size={20}/></button>}</div>
      {destination && <p className="capture-destination">{destination}</p>}<fieldset className="composer-fields" disabled={!loaded || busy || uncertain}>{typeof fields === 'function' ? fields(draft) : fields}</fieldset>
    </div>
    <form className="composer" onSubmit={event => { event.preventDefault(); void commit(primarySend); }}>
      {textPreview ? <div className={`composer-text-input ${hasPreview ? 'has-text-preview' : ''}`}>{editor}{hasPreview && <ComposerTextPreview textarea={textarea}>{preview}</ComposerTextPreview>}</div> : editor}
      {hasPreview && textPreviewHint && <p id={previewHintId} className="composer-preview-hint">{textPreviewHint}</p>}
      {!showingSubmission && files.length > 0 && <div className="attachment-list">{files.map(file => <span className="attachment" key={file.id}><Paperclip size={13}/>{file.name}<small>{Math.ceil(attachmentSize(file.blob) / 1024)} KB</small><button type="button" className="icon-button" aria-label={`Remove ${file.name}`} disabled={busy} onClick={() => void update({ ...draftRef.current, files: draftRef.current.files.filter(id => id !== file.id), submissionId: undefined }).catch(() => {})}><X size={14}/></button></span>)}</div>}
      <div className="composer-tools"><div className="button-row"><button type="button" className="icon-button" aria-label="Attach files" disabled={!loaded || busy} onClick={() => { open(false); input.current?.click(); }}><Paperclip size={20}/></button><input type="file" ref={input} hidden multiple onChange={event => void attach(event.target.files)}/><Voice owner={voiceOwner || `chat:${context.id}`} disabled={busy || !loaded} startRequest={recordRequest} onModeChange={mode => { voiceBusy.current = mode !== 'idle'; setRecording(mode !== 'idle'); if (mode !== 'idle') open(false); }} onRecording={() => persistDraft(draftRef.current)} onTranscript={text => update({ ...draftRef.current, text: [draftRef.current.text, text].filter(Boolean).join('\n'), submissionId: undefined }).then(() => { open(false); })}/></div>
        <div className="composer-submit">{secondarySave}<button type={primarySend ? 'submit' : 'button'} className={primarySend ? 'primary-button send-button' : 'send-button'} disabled={!allowed || !hasDraft} onClick={primarySend ? undefined : () => void commit(true)}>{busy ? <LoaderCircle size={16} className="spin"/> : <Send size={16}/>} {sendLabel}</button>{!primarySend && <button type="submit" className="primary-button" disabled={!savingAllowed || (!hasDraft && !allowSaveEmpty)}>{saveLabel}</button>}</div>
      </div>
    </form>
    {(error || notice || (uncertain && !submitting && !recoveryInHistory) || draftStatus) && <div className="composer-expanded">
      {error && <p className="inline-error" role="alert">{error}</p>}{notice && <p className="subtle-note" role="status">{notice}</p>}
      {uncertain && !submitting && !recoveryInHistory && state.localSubmissions.filter(s => s.taskId === context.id).map(s => <SubmissionRecovery key={s.id} id={s.id}/>)}
      {draftStatus && <p className="composer-note" role="status">{draftStatus}</p>}
    </div>}
    {savedMessagesHost ? createPortal(<SavedMessages contextId={context.id} disabled={!loaded || busy} onCopy={restore}/>, savedMessagesHost) : <SavedMessages contextId={context.id} disabled={!loaded || busy} onCopy={restore}/>}
  </div>;
}
