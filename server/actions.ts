import { parseConversationRef } from '../shared/conversations.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canReconnectUnsentConversation, Conflict, type Action, type Binding } from '../shared/core.js';
import { Store } from './store.js';
import { Gateway, GatewayError } from './gateway.js';
import { cleanConversationTitle } from '../shared/conversationTitles.js';
import { SessionSettings } from './sessionSettings.js';
import { obsoletePreviewWarning } from './promptRequests.js';
import { RecoveryQueue } from './recoveryQueue.js';

export interface ActionInput { voice?: import('../shared/voice.js').VoiceSend; id: string; taskId?: string; contextId?: string; kind: Action['kind']; text?: string; answers?: Record<string, string>; uploadIds?: string[]; targetId?: string; generation?: string; approvalId?: string; settingsRevision?: number; defaultsRevision?: number; settingsConfirmation?: string }
const activeStates = new Set(['preparing', 'running', 'awaiting_input', 'stopping']);
const missingRuntime = (error: unknown): error is GatewayError => error instanceof GatewayError && !error.uncertain && (error.reason === 'not_found' || (!error.reason && error.code === 4001));
const unavailableSessionMessage = 'The previous Hermes session is no longer available. Check the conversation history before sending another message.';
export function controlBusy(control: any): boolean {
  if (!control || typeof control !== 'object') return true;
  return ['goal', 'loop', 'heartbeat'].some(k => control[k] && ['active', 'running', 'pending', 'queued', 'waiting'].includes(String(control[k].status)));
}
export class Actions {
  readonly settings: SessionSettings;
  dispatching = new Set<string>();
  polling = new Set<string>(); timers = new Set<NodeJS.Timeout>(); interval: NodeJS.Timeout;
  private recovery = new RecoveryQueue();
  private connectionVersion = 0;
  private recovering = new Map<string, { generation: string; events: Map<number, any>; overflow: boolean }>();
  private replays = new Map<string, Promise<void>>();
  readonly recoveryStats = { attempts: 0, failures: 0, completed: 0, overflow: 0 };
  constructor(public store: Store, public gateway: Gateway, public uploadDir: string) {
    this.settings = new SessionSettings(store, gateway);
    for (const a of store.actions()) {
      const stalePreviewWarning = a.promptWarning === obsoletePreviewWarning;
      if (stalePreviewWarning) delete a.promptWarning;
      const staleReconnectMessage = a.error === 'Ready to reconnect here. Use a saved message or write a new one, then Send.';
      if (staleReconnectMessage) { a.error = 'Your message was not sent. You can send it again here.'; a.phase = 'message not sent'; }
      if (a.receipt === 'pending') { if (a.state === 'preparing') a.state = 'unknown'; a.receipt = 'unknown'; a.error = a.sendStage === 'preparing' ? 'Herts restarted during conversation preparation. Your message was not sent; it remains saved.' : 'Herts restarted before this operation was confirmed. Review the saved submission and conversation history.'; store.saveAction(a); }
      else if (stalePreviewWarning || staleReconnectMessage) store.saveAction(a);
    }
    gateway.on('event', e => { this.event(e); });
    gateway.on('prompts', sid => this.promptsChanged(sid));
    gateway.on('compatibility', () => store.emit('change', { type: 'gateway' }));
    gateway.on('disconnected', () => {
      this.connectionVersion++; this.recovery.connected(false);
      for (const [id, b] of store.bindings()) { b.ready = false; b.recoveryPending = true; store.saveBinding(id, b); }
      store.emit('change', { type: 'gateway', online: false });
    });
    gateway.on('connected', () => { void this.reconnect(); store.emit('change', { type: 'gateway', online: true }); });
    this.interval = setInterval(() => { if (gateway.online) for (const [taskId, b] of store.bindings()) if (b.monitored && b.epoch === gateway.epoch) {
      if (b.recoveryPending) void this.scheduleRecovery(taskId, b); else void this.reconcile(taskId);
    } }, 4000);
  }
  main(taskId: string): Action | undefined { return this.store.activity.main(this.store.context(taskId)?.id || taskId); }
  cancelUndispatched(input: ActionInput): { cancelled: boolean; action: Action } {
    return this.store.db.transaction(() => {
      const prior = this.store.receipt(input.id, input);
      if (prior) return { cancelled: false, action: this.store.action(input.id)! };
      if (!this.store.context(input.contextId || input.taskId || '')) throw new Conflict('Sync this item before resolving the submission.');
      const action: Action = { id: input.id, taskId: this.store.context(input.contextId || input.taskId || '')!.id, contextId: this.store.context(input.contextId || input.taskId || '')!.id, kind: input.kind, text: input.text || '', uploadIds: input.uploadIds || [], createdAt: Date.now(), updatedAt: Date.now(), state: 'failed', phase: 'cancelled before sending', receipt: 'rejected', cancelled: true };
      this.store.saveReceipt(input.id, input, { id: input.id }); this.store.saveAction(action);
      return { cancelled: true, action };
    })();
  }
  start(input: ActionInput): Action {
    const prior = this.store.receipt(input.id, input); if (prior) return this.store.action(input.id)!;
    const task = this.store.context(input.contextId || input.taskId || ''); if (!task) throw new Conflict('Sync this item before sending.');
    if (input.voice) {
      if (!task.link) throw new Conflict('Calls require a linked conversation.');
      if (this.store.actions(task.id).some(action => action.voice?.callId === input.voice!.callId && action.voice?.delegationId === input.voice!.delegationId))
        throw new Conflict('This spoken request already has a submission. Check the conversation before sending again.');
    }
    const main = this.main(task.id), binding = this.store.binding(task.id);
    if (['send', 'continue'].includes(input.kind)) {
      if (main && activeStates.has(main.state)) throw new Conflict('Work is already active. Use its approval or stop controls.');
      if (input.kind === 'send' && this.store.actions(task.id).some(a => a.kind === 'send' && a.receipt === 'unknown' && a.sendStage !== 'preparing' && this.store.sameSavedMessage(a, input.text || '', input.uploadIds || []))) throw new Conflict('An identical message has an uncertain outcome. Check its saved submission and conversation history before repeating it.');
      if (input.kind === 'continue' && !task.link) throw new Conflict('No confirmed conversation exists to continue.');
      if (input.kind === 'send' && !task.link && main?.receipt === 'unknown') throw new Conflict('Conversation creation is uncertain. It will not be repeated automatically.');
      let total = 0;
      for (const id of input.uploadIds || []) { const u = this.store.upload(id); if (!u?.complete) throw new Conflict('Wait for every attachment to finish uploading.'); total += u.size; }
      if (total > 100 * 1024 * 1024) throw new Conflict('Attachments exceed 100 MiB per message.');
    } else {
      if (!main || !binding || binding.unavailable || !this.gateway.online || binding.epoch !== this.gateway.epoch || input.generation !== binding.generation || input.targetId !== main.id) throw new Conflict('This control is stale. Refresh the conversation.');
    }
    const action: Action = { id: input.id, taskId: task.id, contextId: task.id, kind: input.kind, ...(input.voice ? { voice: input.voice } : {}), text: input.text || '', ...(input.answers ? { answers: input.answers } : {}), uploadIds: input.uploadIds || [], createdAt: Date.now(), updatedAt: Date.now(), state: 'preparing', phase: 'saved', receipt: 'pending', targetId: input.targetId, approvalId: input.approvalId, ...(input.kind === 'send' ? { sendStage: 'preparing' as const } : {}) };
    this.store.db.transaction(() => {
      if (input.kind === 'send') action.settings = this.settings.freeze(task.id, input);
      if (!['send', 'continue'].includes(input.kind)) {
        const key = `${input.generation}:${input.targetId}:${input.kind === 'stop' ? 'stop' : input.approvalId}`;
        if (this.store.db.prepare('SELECT key FROM control_receipts WHERE key=?').get(key)) throw new Conflict('This control was already submitted. Check its existing receipt.');
        this.store.db.prepare('INSERT INTO control_receipts VALUES (?,?)').run(key, input.id);
      }
      if (input.kind === 'stop' && main?.sendStage === 'preparing') { main.cancelSend = true; this.store.saveAction(main); }
      this.store.saveReceipt(input.id, input, { id: input.id }); this.store.saveAction(action);
    })();
    // Existing links can become new sessions during recovery. Preserve the
    // Send-time defaults revision, including for older clients that omit it,
    // without changing the original input stored in the idempotency receipt.
    const dispatchInput = { ...input, defaultsRevision: input.defaultsRevision ?? this.store.sessionSettings().defaults.revision };
    void this.dispatch(action, dispatchInput).catch(error => {
      const current = this.store.action(action.id)!;
      current.state = 'unknown'; current.receipt = 'unknown'; current.error = 'Operation could not be confirmed. Review the conversation.'; this.store.saveAction(current);
      console.error('action handler failed', error instanceof Error ? error.name : 'unknown');
    });
    return action;
  }
  async step(a: Action, phase: string, method: string, params: any) {
    Object.assign(a, this.store.action(a.id), { phase }); this.store.saveAction(a);
    const intent = method === 'prompt.submit' ? a.id : `${a.id}:${phase}`;
    if (method === 'prompt.submit' && this.gateway.protocol === 'hermes-gateway-v1') { a.submissionId = intent; this.store.saveAction(a); }
    return this.gateway.rpc(method, params, method === 'session.resume' ? 180_000 : 60_000, intent);
  }
  async dispatch(a: Action, input: ActionInput) {
    const profile = this.store.context(a.taskId)?.profile || this.gateway.profile;
    return this.gateway.withProfile ? this.gateway.withProfile(profile, () => this.dispatchScoped(a, input)) : this.dispatchScoped(a, input);
  }
  private async dispatchScoped(a: Action, input: ActionInput) {
    this.dispatching.add(a.id);
    let dispatched = false;
    let controlBinding: Binding | undefined;
    try {
      await this.gateway.connect();
      let task = this.store.context(a.taskId)!;
      // Older Herts versions may have created the session before its duplicate
      // placeholder title was rejected. Reuse that session on a deliberate Send.
      const repairTitle = this.store.actions(task.id).some(prior => prior.id !== a.id && prior.kind === 'send' && prior.sendStage === 'preparing' && prior.receipt === 'rejected' && /Title .*already in use/.test(prior.error || ''))
        && !this.store.archive.hasContext(task.id) && !this.store.actions(task.id).some(prior => prior.kind === 'send' && prior.receipt === 'accepted');
      let b = this.store.binding(a.taskId);
      if (a.kind === 'send' && task.link && b?.ready && b.epoch === this.gateway.epoch) {
        try { await this.verifyBinding(b); }
        catch (error) {
          if (!missingRuntime(error) && !(error instanceof GatewayError && error.code === 404)) throw error;
          b.ready = false; // An idle runtime can have been reaped since its last readiness check.
        }
      }
      if (a.kind === 'continue' || (a.kind === 'send' && task.link && (!b?.ready || b.epoch !== this.gateway.epoch))) {
        let c;
        try { c = await this.gateway.conversation(task.link!.storedId); } catch (error) {
          if (!(error instanceof GatewayError) || error.uncertain || error.code !== 404) throw error;
          // Refresh aliases before treating a cached lookup as a missing session.
          this.gateway.metadata = undefined;
          try { c = await this.gateway.conversation(task.link!.storedId); }
          catch (freshError) {
            if (!(freshError instanceof GatewayError) || freshError.uncertain || freshError.code !== 404) throw freshError;
            if (b && b.epoch === this.gateway.epoch && b.known && b.storedId === task.link!.storedId) {
              try {
                await this.verifyBinding(b);
                c = { id: b.storedId, aliases: [task.link!.key, b.storedId] };
              } catch (runtimeError) { if (!missingRuntime(runtimeError)) throw runtimeError; }
            }
            if (!c) {
              if (a.kind !== 'send' || !await this.recoverUnsentCreation(a, input, b))
                throw new GatewayError('The linked Hermes session could not be found. Your saved messages are still available.', false, 404);
              task = this.store.context(a.taskId)!;
              b = undefined;
            }
          }
        }
        if (c) {
          this.checkSendNotCancelled(a.id);
          const previous = b; dispatched = true;
          const r = await this.step(a, 'preparing conversation', 'session.resume', { session_id: c.id, profile: this.gateway.profile, source: 'desktop', lazy: false, defer_history: false, omit_messages: true, eager_build: true });
          if (!r.session_id || !r.session_key || (r.info?.profile_name !== undefined && r.info.profile_name !== this.gateway.profile) || (!c.aliases.includes(r.session_key) && r.session_key !== c.id)) throw new GatewayError('The resumed conversation identity could not be verified.', true);
          b = { profile: this.gateway.profile, runtimeId: r.session_id, storedId: r.session_key, epoch: this.gateway.epoch, generation: randomUUID(), seq: previous && previous.runtimeId === r.session_id && previous.epoch === this.gateway.epoch ? previous.seq : 0, ready: false, monitored: true, known: !!(r.messages_omitted && typeof r.running === 'boolean' && ['idle', 'working', 'waiting', 'starting'].includes(r.status)) || !!(r.messages_omitted && Object.hasOwn(r, 'inflight') && r.resumed) || !!(previous?.known && previous.runtimeId === r.session_id && previous.epoch === this.gateway.epoch) };
          if (r.remote) { b.remote = r.remote; b.seq = r.remote.sequence; }
          Object.assign(a, this.store.action(a.id)); a.binding = b;
          if (a.kind === 'continue') { a.receipt = 'accepted'; a.state = r.auto_continue || r.running ? 'running' : 'preparing'; }
          a.phase = r.auto_continue ? 'recovering interrupted work' : 'preparing conversation';
          this.store.saveBinding(task.id, b); this.store.saveAction(a);
          await this.replay(task.id, b, a.kind === 'send');
          if (a.kind === 'continue') return;
        }
      }
      if (a.kind === 'send') {
        if (!task.link) {
          await this.settings.beforeCreate(a);
          dispatched = true;
          const r = await this.step(a, 'creating conversation', 'session.create', { profile: this.gateway.profile, source: 'desktop', close_on_disconnect: false, ...this.settings.createParams(a) });
          if (!r.session_id || !r.stored_session_id || r.info?.profile_name !== this.gateway.profile) throw new GatewayError('Conversation creation identity is not confirmed.', true);
          b = { profile: this.gateway.profile, runtimeId: r.session_id, storedId: r.stored_session_id, epoch: this.gateway.epoch, generation: randomUUID(), seq: 0, ready: false, monitored: true, known: true };
          if (r.remote) { b.remote = r.remote; b.seq = r.remote.sequence; }
          this.store.db.transaction(() => {
            this.store.linkNew(task.id, { profile: this.gateway.profile, key: r.stored_session_id, storedId: r.stored_session_id, title: task.title, source: 'desktop' });
            this.store.saveBinding(task.id, b!);
            Object.assign(a, this.store.action(a.id));
            a.createdSession = { runtimeId: b!.runtimeId, storedId: b!.storedId, epoch: b!.epoch };
            this.store.saveAction(a);
          })();
          this.gateway.metadata = undefined;
        }
        if (!b || b.epoch !== this.gateway.epoch) throw new GatewayError('Conversation preparation was interrupted. Your message was not sent.');
        if (!task.link || repairTitle) await this.nameConversation(a, b, task.title);
        b = this.store.binding(task.id)!;
        a.binding = b;
        const live = await this.checkSendable(b, !!task.link && !a.settings);
        this.settings.observe(task.id, live.info, b);
        await this.settings.apply(a, b, live, async () => { this.checkSendNotCancelled(a.id); const live = await this.checkSendable(b!, false); this.checkSendNotCancelled(a.id); return live; }, (phase, method, params) => this.step(a, phase, method, params));
        b.ready = false; this.store.saveBinding(task.id, b);
        let text = a.text;
        for (const uploadId of a.uploadIds) {
          this.checkSendNotCancelled(a.id);
          const u = this.store.upload(uploadId)!; const bytes = await readFile(join(this.uploadDir, uploadId));
          dispatched = true;
          // Desktop's file attachment primitive stages bytes without modifying the next-turn image queue.
          // This makes a lost attachment receipt recoverable without leaking an old image into a later send.
          const result = await this.step(a, `attaching ${u.name}`, 'file.attach', { session_id: b.runtimeId, data_url: `data:${u.type};base64,${bytes.toString('base64')}`, name: u.name });
          if (typeof result.ref_text !== 'string' || !result.ref_text.startsWith('@file:')) throw new GatewayError('Attachment reference was not confirmed.', true);
          text += `\n${result.ref_text}`;
        }
        this.checkSendNotCancelled(a.id);
        if (a.settings) { await this.checkSendable(b, false); this.checkSendNotCancelled(a.id); }
        Object.assign(a, this.store.action(a.id), { sendStage: 'submitting', terminal: undefined, turnStarted: false, awaitingTurn: false, liveText: '' });
        this.store.saveAction(a); dispatched = true;
        const result = await this.step(a, 'submitting message', 'prompt.submit', { session_id: b.runtimeId, text, ...(a.voice ? { surface: 'voice-live', voice_context: a.voice.context } : {}) });
        const updated = this.store.action(a.id)!;
        if (result.admission_id) { updated.admissionId = result.admission_id; updated.remoteOutcome = result.outcome; }
        updated.receipt = 'accepted'; updated.sendStage = 'submitted'; updated.phase = result.status || 'accepted';
        updated.awaitingTurn = result.status === 'queued' && !updated.turnStarted;
        if (updated.awaitingTurn || (result.status === 'streaming' && !updated.turnStarted && updated.terminal !== 'error')) updated.terminal = undefined;
        if (updated.state === 'preparing') updated.state = 'running'; this.store.saveAction(updated);
        this.gateway.metadata = undefined; return;
      }
      b = this.store.binding(a.taskId)!;
      controlBinding = b;
      const execution = b.remote?.executionGeneration;
      await this.verifyBinding(b);
      if (execution !== undefined && execution !== b.remote?.executionGeneration) throw new GatewayError('The running work changed. Refresh before using this control.');
      if (b.generation !== input.generation || this.main(a.taskId)?.id !== input.targetId) throw new GatewayError('Control no longer matches the active work.');
      a.binding = b;
      if (this.gateway.promptProtocol === 'requests' && ['approve', 'deny', 'clarify'].includes(a.kind)) {
        const prompt = this.gateway.prompts.list(b.runtimeId).find(p => p.id === a.approvalId);
        if (!prompt) throw new GatewayError('This prompt is no longer pending.');
        let result: { choice?: 'once' | 'deny'; answer?: string; answers?: Record<string, string> };
        if (a.kind === 'clarify') {
          if (prompt.method !== 'clarify') throw new GatewayError('This control does not match the pending question.');
          if (prompt.params.questions?.length) {
            const answers = { ...a.answers, ...prompt.params.answers };
            const keys = prompt.params.questions.map(q => q.qid);
            if (Object.keys(answers).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(prompt.params.answers || {}, key) && !answers[key]?.trim())) throw new GatewayError('Answer each pending question before sending.');
            result = { answers };
          } else {
            if (!a.text.trim()) throw new GatewayError('An answer is required.');
            result = { answer: a.text };
          }
        } else {
          if (prompt.method !== 'approval') throw new GatewayError('This control does not match the pending approval.');
          const choice = a.kind === 'approve' ? 'once' : 'deny';
          if (prompt.params.choices && !prompt.params.choices.includes(choice)) throw new GatewayError('Hermes does not allow this approval choice.');
          result = { choice };
        }
        a.phase = 'answering Hermes'; this.store.saveAction(a); dispatched = true;
        await this.gateway.answerPrompt(b.runtimeId, prompt.id, result);
        a.receipt = 'accepted'; a.state = 'finished'; a.phase = a.kind === 'clarify' ? 'answer confirmed' : 'decision confirmed';
      } else if (a.kind === 'approve' || a.kind === 'deny') {
        const pending = await this.gateway.rpc('approval.pending', { session_id: b.runtimeId });
        if (!pending.approvals?.some((p: any) => p.request_id === a.approvalId)) throw new GatewayError('This approval is no longer pending.');
        dispatched = true;
        const result = await this.step(a, 'responding to approval', 'approval.respond', { session_id: b.runtimeId, request_id: a.approvalId, choice: a.kind === 'approve' ? 'once' : 'deny', all: false });
        a.receipt = 'accepted'; a.state = 'finished'; a.phase = result.resolved === 1 ? 'decision confirmed' : 'no longer pending';
      } else if (a.kind === 'clarify') {
        const live = await this.gateway.rpc('session.activate', { session_id: b.runtimeId, omit_messages: true });
        if (!live.pending_clarify || live.pending_clarify.request_id !== a.approvalId) throw new GatewayError('This question is no longer pending.');
        dispatched = true;
        await this.step(a, 'answering question', 'clarify.respond', { session_id: b.runtimeId, request_id: a.approvalId, answer: a.text });
        a.receipt = 'accepted'; a.state = 'finished'; a.phase = 'answer confirmed';
      } else {
        dispatched = true;
        await this.step(a, 'requesting stop', 'session.interrupt', { session_id: b.runtimeId });
        a.receipt = 'accepted'; a.state = 'stopping'; a.phase = 'stop requested';
        const main = this.main(a.taskId); if (main && activeStates.has(main.state)) { main.state = 'stopping'; this.store.saveAction(main); }
      }
      this.store.saveAction(a); await this.reconcile(a.taskId);
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Operation failed');
      const retired = missingRuntime(error) && !!controlBinding && this.retireMissingRuntime(a.taskId, controlBinding);
      const current = this.store.action(a.id) || a;
      const uncertain = error instanceof GatewayError ? error.uncertain : dispatched;
      current.receipt = uncertain ? 'unknown' : 'rejected'; current.state = uncertain ? 'unknown' : 'failed'; current.error = retired ? unavailableSessionMessage : err.message;
      if (error instanceof GatewayError && error.code !== undefined) current.errorCode = error.code;
      if (current.sendStage === 'preparing') current.error += ' Your message was not sent; it remains saved.';
      this.store.saveAction(current);
      if (!dispatched) this.store.db.prepare('DELETE FROM control_receipts WHERE action_id=?').run(a.id);
      const b = this.store.binding(a.taskId); if (b && (!controlBinding || b.generation === controlBinding.generation)) { b.ready = false; this.store.saveBinding(a.taskId, b); }
      if (!retired) this.store.notify(`${a.id}:failure`, a.taskId, 'failure');
    } finally {
      this.dispatching.delete(a.id);
      if (this.store.binding(a.taskId)) await this.reconcile(a.taskId);
    }
  }
  checkSendNotCancelled(id: string) {
    if (this.store.action(id)?.cancelSend) throw new GatewayError('Sending was cancelled by your stop request.');
  }
  async reconnectUnsentConversation(contextId: string, storedId: string): Promise<import('../shared/conversations.js').ConversationContext> {
    const ownerContext = this.store.context(contextId);
    if (ownerContext?.botChat) throw new Conflict('Open this bot from Bots to resolve its permanent chat.');
    if (ownerContext?.profile && this.gateway.withProfile && ownerContext.profile !== this.gateway.profile) return this.gateway.withProfile(ownerContext.profile, () => this.reconnectUnsentConversation(contextId, storedId));
    await this.gateway.connect();
    const epoch = this.gateway.epoch, observed = this.store.binding(contextId);
    const eligible = () => {
      const context = this.store.context(contextId), binding = this.store.binding(contextId);
      if (this.gateway.epoch !== epoch || !observed || binding?.generation !== observed.generation || binding.storedId !== storedId ||
          context?.id !== contextId || context.link?.storedId !== storedId || context.link.key !== storedId || context.aliases.some(id => id !== storedId) ||
          this.store.archive.hasContext(contextId) || !canReconnectUnsentConversation(this.store.actions(contextId)))
        throw new Conflict('This conversation has changed or a message may have been submitted. Refresh and review it before reconnecting.');
      return context;
    };
    eligible();
    // Compatibility for older installed clients. Current clients recover as
    // part of Send and no longer expose this separate operation.
    const conversations = await this.gateway.conversations(true);
    if (conversations.some(c => c.id === storedId || c.key === storedId || c.aliases.includes(storedId)) ||
        !await this.sessionIsMissing(observed!))
      throw new Conflict('The Hermes conversation is still available. Refresh and try sending again.');
    const context = this.store.db.transaction(() => {
      const current = eligible();
      const next = this.store.saveContext({ ...current, link: null, aliases: [] });
      this.store.db.prepare('DELETE FROM context_aliases WHERE context_id=?').run(contextId);
      this.store.deleteBinding(contextId);
      this.store.updateLegacyLinks(contextId, null);
      for (const action of this.store.actions(contextId)) {
        action.state = 'failed'; action.receipt = 'rejected'; action.phase = 'message not sent';
        action.error = 'Your message was not sent. You can send it again here.';
        delete action.errorCode;
        this.store.saveAction(action);
      }
      this.store.bumpRevision();
      return next;
    })();
    this.gateway.metadata = undefined;
    this.store.emit('change', { type: 'contexts' });
    return context;
  }
  private async sessionIsMissing(session: Pick<Binding, 'storedId' | 'runtimeId'>): Promise<boolean> {
    try {
      await this.gateway.http(`/api/sessions/${encodeURIComponent(parseConversationRef(session.storedId).id)}?profile=${encodeURIComponent(this.gateway.profile)}`);
      return false;
    } catch (error) { if (!(error instanceof GatewayError) || error.uncertain || error.code !== 404) throw error; }
    try {
      await this.gateway.rpc('session.activate', { session_id: session.runtimeId, omit_messages: true });
      return false;
    } catch (error) { if (!missingRuntime(error)) throw error; }
    return true;
  }
  private async recoverUnsentCreation(a: Action, input: ActionInput, observed?: Binding): Promise<boolean> {
    if (this.store.context(a.taskId)?.botChat) return false;
    const epoch = this.gateway.epoch;
    const eligible = () => {
      const context = this.store.context(a.taskId), attempts = this.store.actions(a.taskId);
      const priorAttempts = attempts.filter(prior => prior.id !== a.id);
      const created = priorAttempts.find(prior => prior.createdSession?.storedId === context?.link?.storedId)?.createdSession || observed;
      // Older versions did not record creation provenance. Their binding plus
      // a complete ledger of attempts stopped before submission is sufficient
      // on an explicit Send, provided both backend identities are now missing.
      if (this.store.archive.hasContext(a.taskId) || this.gateway.epoch !== epoch || !priorAttempts.length || !created || !observed || observed.runtimeId !== created.runtimeId || observed.storedId !== created.storedId || observed.epoch !== created.epoch ||
          context?.link?.storedId !== created.storedId ||
          context?.link?.key !== created.storedId || context.aliases.some(id => id !== created.storedId) ||
          this.store.binding(a.taskId)?.generation !== observed.generation ||
          attempts.some(prior => prior.kind !== 'send' || prior.sendStage !== 'preparing' || prior.receipt === 'accepted' || prior.turnStarted || prior.terminal || prior.liveText ||
            (prior.id !== a.id && (!['failed', 'unknown'].includes(prior.state) || !['rejected', 'unknown'].includes(prior.receipt))))) return;
      return { context, created };
    };
    const candidate = eligible();
    if (!candidate) return false;
    // A list/ownership 404 alone does not establish that the stored session is
    // gone. Require the profile-scoped detail endpoint and runtime to agree.
    if (!await this.sessionIsMissing(candidate.created)) return false;
    this.checkSendNotCancelled(a.id);
    const recovered = this.store.db.transaction(() => {
      const current = eligible();
      if (!current || current.created.storedId !== candidate.created.storedId) return false;
      this.store.saveContext({ ...current.context, link: null, aliases: [] });
      this.store.db.prepare('DELETE FROM context_aliases WHERE context_id=?').run(a.taskId);
      this.store.deleteBinding(a.taskId);
      this.store.updateLegacyLinks(a.taskId, null);
      Object.assign(a, this.store.action(a.id));
      a.settings = this.settings.freeze(a.taskId, input);
      this.store.saveAction(a);
      this.store.bumpRevision();
      return true;
    })();
    if (recovered) { this.gateway.metadata = undefined; this.store.emit('change', { type: 'contexts' }); }
    return recovered;
  }
  async nameConversation(a: Action, b: Binding, requested: string) {
    const base = cleanConversationTitle(requested === 'New conversation' ? a.text.trim() || requested : requested) || 'New conversation';
    for (let attempt = 0; attempt < 100; attempt++) {
      const suffix = attempt ? ` (${attempt + 1})` : '';
      const title = [...base].slice(0, 100 - suffix.length).join('').trimEnd() + suffix;
      this.checkSendNotCancelled(a.id);
      if (this.gateway.protocol === 'hermes-gateway-v1') {
        const found = await this.gateway.rpc('session.list', { title, include_hidden: true, limit: 200 });
        if (!Array.isArray(found.sessions)) throw new GatewayError('Conversation titles could not be checked. Your message remains saved.');
        if (found.sessions.some((row: any) => (row.resolved_id || row.session_id || row.id) !== parseConversationRef(b.storedId).id)) continue;
      }
      try {
        const result = await this.step(a, 'saving conversation', 'session.title', { session_id: b.runtimeId, title });
        if (result.title !== title || result.pending) throw new GatewayError('The conversation title could not be confirmed. Your message remains saved.', true);
        const context = this.store.context(a.taskId)!;
        this.store.saveContext({ ...context, title, link: context.link ? { ...context.link, title } : null });
        this.store.bumpRevision(); this.store.emit('change', { type: 'contexts' }); this.gateway.metadata = undefined;
        return;
      } catch (error) {
        // Only retry a confirmed title collision, on the SAME session. A lost
        // response must never create another session or submit another prompt.
        if (!(error instanceof GatewayError) || error.uncertain || error.code !== 4022 || !/^Title .*already in use by session /.test(error.message)) throw error;
      }
    }
    throw new GatewayError('Choose a different conversation title before sending.');
  }
  async verifyBinding(b: Binding, persistRemote = true): Promise<any> {
    if (b.profile && this.gateway.withProfile && b.profile !== this.gateway.profile) return this.gateway.withProfile(b.profile, () => this.verifyBinding(b, persistRemote));
    if (b.epoch !== this.gateway.epoch) throw new GatewayError('Hermes restarted. Sending your next message will prepare this conversation again.');
    const live = await this.gateway.rpc('session.activate', { session_id: b.runtimeId, omit_messages: true });
    if (live.session_id !== b.runtimeId || (live.info?.profile_name !== undefined && live.info.profile_name !== this.gateway.profile) || !live.session_key) throw new GatewayError('Execution identity could not be verified.');
    if (live.session_key !== b.storedId) {
      const c = await this.gateway.conversation(b.storedId);
      if (!c.aliases.includes(live.session_key)) { this.gateway.metadata = undefined; const fresh = await this.gateway.conversation(b.storedId); if (!fresh.aliases.includes(live.session_key)) throw new GatewayError('Conversation changed unexpectedly.'); }
      b.storedId = live.session_key;
    }
    const owner = this.store.bindings().find(([, saved]) => saved.generation === b.generation)?.[0];
    if (live.remote) { b.remote = live.remote; b.seq = live.remote.sequence; if (owner && persistRemote) this.store.saveBinding(owner, b); }
    if (owner) this.settings.observe(owner, live.info, b);
    return live;
  }
  async checkSendable(b: Binding, allowBusy = false, attempt = 0): Promise<any> {
    const startSeq = b.seq;
    const live = await this.verifyBinding(b);
    const pending = await this.gateway.rpc('approval.pending', { session_id: b.runtimeId });
    const ctl = await this.gateway.rpc('session.control.read', { session_id: b.runtimeId });
    const current = this.store.bindings().find(([, binding]) => binding.generation === b.generation)?.[1];
    if (current && allowBusy) Object.assign(b, current);
    if (current && !allowBusy && startSeq !== current.seq && attempt < 3) { Object.assign(b, current); return this.checkSendable(b, allowBusy, attempt + 1); }
    if (!current || !b.known || typeof live.running !== 'boolean' || !Array.isArray(pending.approvals) || !ctl.control || (!allowBusy && (live.running || live.inflight || live.queued || live.pending_clarify || pending.approvals.length || controlBusy(ctl.control) || startSeq !== current.seq))) throw new GatewayError('Hermes execution state could not be confirmed.');
    return live;
  }
  private retireMissingRuntime(taskId: string, observed: Binding): boolean {
    const binding = this.store.binding(taskId);
    // A late reply for an old runtime must not invalidate a newly resumed one.
    if (!binding || binding.generation !== observed.generation || binding.runtimeId !== observed.runtimeId || binding.epoch !== observed.epoch || binding.epoch !== this.gateway.epoch) return false;
    Object.assign(binding, { ready: false, known: false, monitored: false, unavailable: true });
    this.store.saveBinding(taskId, binding);
    const current = this.main(taskId);
    if (current && !this.dispatching.has(current.id) && (!current.binding || current.binding.generation === binding.generation) && (activeStates.has(current.state) || current.state === 'unknown')) {
      current.approvals = []; delete current.clarification; delete current.promptWarning;
      // Missing runtime is not proof that a Stop succeeded or work completed.
      // Use terminal evidence already received, retaining the submission receipt.
      if (current.terminal && !current.awaitingTurn) {
        current.state = current.terminal === 'error' ? 'failed' : 'finished';
        current.phase = current.terminal === 'interrupted' ? 'stopped' : current.terminal;
      } else {
        current.state = 'unknown'; current.phase = 'session unavailable'; current.error = unavailableSessionMessage;
      }
      this.store.saveAction(current);
      for (const stop of this.store.actions(taskId).filter(a => a.targetId === current.id && a.kind === 'stop' && a.receipt === 'accepted' && a.state === 'stopping')) {
        stop.state = current.terminal && !current.awaitingTurn ? 'finished' : 'unknown';
        stop.phase = stop.state === 'finished' ? 'work ended' : 'stop outcome unconfirmed';
        this.store.saveAction(stop);
      }
    }
    this.refreshObsoleteRecovery(taskId, binding);
    this.store.emit('change', { type: 'binding' });
    return true;
  }
  private refreshObsoleteRecovery(taskId: string, binding: Binding) {
    // An obsolete connection still blocks archival when an operation has an unknown outcome.
    binding.recoveryPending = this.store.actions(taskId).some(action => this.dispatching.has(action.id) ||
      activeStates.has(action.state) || action.state === 'unknown' || ['pending', 'unknown'].includes(action.receipt) ||
      !!action.settings?.inFlight || !!(action.settings?.confirmation && !action.settings.confirmedModel));
    this.store.saveBinding(taskId, binding);
  }
  async reconcile(taskId: string) {
    const profile = this.store.context(taskId)?.profile || this.gateway.profile;
    return this.gateway.withProfile ? this.gateway.withProfile(profile, () => this.reconcileScoped(taskId)) : this.reconcileScoped(taskId);
  }
  private async reconcileScoped(taskId: string) {
    if (this.polling.has(taskId)) return false; this.polling.add(taskId);
    let observed: Binding | undefined;
    try {
      const b = this.store.binding(taskId), a = this.main(taskId); if (!b || !a) return true;
      if (b.unavailable || b.epoch !== this.gateway.epoch) {
        if (b.unavailable || this.gateway.online && this.gateway.protocol !== 'hermes-gateway-v1') this.refreshObsoleteRecovery(taskId, b);
        return true;
      }
      if (b.recoveryPending) return false;
      if (this.dispatching.has(a.id) || (a.state === 'preparing' && a.kind === 'send')) return false;
      observed = b;
      const seq = b.seq;
      const live = await this.verifyBinding(b, false);
      if (this.gateway.protocol === 'hermes-gateway-v1') return await this.reconcileCanonical(taskId, b, a, live);
      const pending = await this.gateway.rpc('approval.pending', { session_id: b.runtimeId });
      const ctl = await this.gateway.rpc('session.control.read', { session_id: b.runtimeId });
      const latestBinding = this.store.binding(taskId)!;
      if (!latestBinding || latestBinding.generation !== b.generation || latestBinding.seq !== seq) return false;
      this.store.atomic(() => this.applyStandalone(taskId, b, a, live, pending, ctl));
      return true;
    } catch (error) {
      if (observed && missingRuntime(error) && this.retireMissingRuntime(taskId, observed)) return;
      const b = this.store.binding(taskId); if (b && observed && b.generation === observed.generation) { b.ready = false; this.store.saveBinding(taskId, b); }
      return false;
    }
    finally { this.polling.delete(taskId); }
  }
  private applyStandalone(taskId: string, b: Binding, a: Action, live: any, pending: any, ctl: any) {
      const current = this.store.action(a.id)!;
      if (this.main(taskId)?.id !== a.id || this.dispatching.has(a.id)) return;
      if (this.gateway.promptProtocol === 'requests') this.projectPrompts(current, b);
      else { current.approvals = Array.isArray(pending.approvals) ? pending.approvals : undefined; current.clarification = live.pending_clarify; }
      if (!current.approvals) throw new GatewayError('Pending approvals could not be read.');
      if (current.approvals.length || current.clarification) {
        current.state = 'awaiting_input'; current.phase = current.approvals.length ? 'approval needed' : 'question from Hermes';
        for (const approval of current.approvals) this.store.notify(`${b.generation}:${approval.request_id}`, taskId, 'approval');
        if (current.clarification) this.store.notify(`${b.generation}:${current.clarification.request_id}`, taskId, 'approval');
      } else if (live.running || live.inflight || live.queued || controlBusy(ctl.control)) { if (current.state !== 'stopping') { current.state = 'running'; if (['approval needed', 'question from Hermes'].includes(current.phase)) current.phase = 'working'; } }
      else if (live.running === false && b.known) {
        const stops = this.store.actions(taskId).filter(x => x.targetId === current.id && x.kind === 'stop' && x.receipt === 'accepted' && x.state === 'stopping');
        if ((current.cancelSend || current.awaitingTurn) && stops.length) { current.terminal = 'interrupted'; current.awaitingTurn = false; }
        if (current.terminal && !current.awaitingTurn) { for (const stop of stops) { stop.state = 'finished'; stop.phase = 'work stopped'; this.store.saveAction(stop); } current.state = current.terminal === 'error' ? 'failed' : 'finished'; current.phase = current.terminal === 'interrupted' ? 'stopped' : current.terminal; b.ready = true; this.store.notify(`${current.id}:${current.terminal}`, taskId, current.state === 'failed' ? 'failure' : 'completion'); }
        else if (current.kind === 'continue' && current.phase !== 'recovering interrupted work') { current.state = 'ready'; current.phase = 'ready to send'; b.ready = true; }
        else if (current.sendStage === 'preparing' && current.receipt !== 'pending') { current.state = current.receipt === 'unknown' ? 'unknown' : 'failed'; current.phase = 'message not sent'; b.ready = true; }
      }
      if (!b.known && live.running === false && !current.approvals.length) { current.state = 'unknown'; current.error = 'Current execution state is unconfirmed. Check the saved submission and history; no request will be repeated.'; }
      this.store.saveBinding(taskId, b);
      if (JSON.stringify({ ...current, updatedAt: 0 }) !== JSON.stringify({ ...a, updatedAt: 0 })) this.store.saveAction(current);
  }
  private async reconcileCanonical(taskId: string, b: Binding, action: Action, live: any, observed = b) {
    if (!b.remote) return false;
    const connection = this.connectionVersion;
    const pending = Array.isArray(live.pending) ? live.pending : [];
    const older = this.store.actions(taskId).filter(prior => prior.id !== action.id && prior.kind === 'send' && prior.submissionId &&
      prior.binding?.storedId === b.storedId && !['finished', 'failed'].includes(prior.state));
    const recovered = await Promise.all(older.map(async prior => {
      const row = prior.admissionId ? await this.gateway.rpc('prompt.receipt', { session_id: b.runtimeId, admission_id: prior.admissionId })
        : pending.find((item: any) => item.input_id === prior.submissionId);
      return { prior, receipt: row && this.gateway.canonical.receipt(row, this.gateway.canonical.state(b.runtimeId)!, prior.admissionId) };
    }));
    let receipt = action.admissionId ? await this.gateway.rpc('prompt.receipt', { session_id: b.runtimeId, admission_id: action.admissionId })
      : action.submissionId ? pending.find((row: any) => row.input_id === action.submissionId) : undefined;
    if (receipt) receipt = this.gateway.canonical.receipt(receipt, this.gateway.canonical.state(b.runtimeId)!, action.admissionId);
    const current = this.store.action(action.id), binding = this.store.binding(taskId);
    const remote = this.gateway.canonical.state(b.runtimeId)?.remote;
    const buffered = this.recovering.get(taskId);
    if (buffered?.overflow) {
      buffered.events.clear(); buffered.overflow = false;
      throw new GatewayError('Execution recovery needs another snapshot.');
    }
    if (connection !== this.connectionVersion || !this.sameBinding(taskId, observed) || b.epoch !== this.gateway.epoch ||
        !current || this.main(taskId)?.id !== action.id || this.dispatching.has(action.id) ||
        (binding?.remote?.replayEpoch === b.remote.replayEpoch && (binding?.observedSeq || binding?.seq || 0) > b.seq) ||
        [...(buffered?.events.keys() || [])].some(sequence => sequence > b.seq) || remote?.sequence !== b.seq ||
        remote?.replayEpoch !== b.remote.replayEpoch || remote?.revision !== b.remote.revision) return false;
    this.store.atomic(() => {
    for (const { prior, receipt } of recovered) {
      if (!receipt) continue;
      const saved = this.store.action(prior.id);
      if (!saved || saved.submissionId !== prior.submissionId) continue;
      saved.admissionId = receipt.admission_id; saved.receipt = 'accepted'; saved.sendStage = 'submitted'; saved.remoteOutcome = receipt.outcome;
      if (receipt.status === 'terminal' && ['completed', 'failed', 'cancelled', 'interrupted'].includes(receipt.outcome || '')) {
        saved.terminal = receipt.outcome === 'completed' ? 'complete' : receipt.outcome === 'failed' ? 'error' : 'interrupted';
        saved.state = saved.terminal === 'error' ? 'failed' : 'finished'; saved.phase = saved.terminal === 'interrupted' ? 'stopped' : saved.terminal;
        saved.awaitingTurn = false; delete saved.error;
        this.store.notify(`${saved.id}:${saved.terminal}`, taskId, saved.state === 'failed' ? 'failure' : 'completion');
      }
      if (JSON.stringify({ ...saved, updatedAt: 0 }) !== JSON.stringify({ ...prior, updatedAt: 0 })) this.store.saveAction(saved);
    }
    this.projectPrompts(current, b);
    for (const prompt of [...(current.approvals || []), ...(current.clarification ? [current.clarification] : [])])
      this.store.notify(`${b.generation}:${prompt.request_id}`, taskId, 'approval');
    if (receipt) {
      current.admissionId = receipt.admission_id; current.remoteOutcome = receipt.outcome;
      current.receipt = 'accepted'; current.sendStage = 'submitted';
      if (receipt.status === 'terminal' && ['completed', 'failed', 'cancelled', 'interrupted'].includes(receipt.outcome || '')) {
        current.awaitingTurn = false;
        current.terminal = receipt.outcome === 'failed' ? 'error' : ['cancelled', 'interrupted'].includes(receipt.outcome || '') ? 'interrupted' : 'complete';
        current.state = current.terminal === 'error' ? 'failed' : 'finished';
        current.phase = current.terminal === 'interrupted' ? 'stopped' : current.terminal;
        delete current.error;
        this.store.notify(`${current.id}:${current.terminal}`, taskId, current.state === 'failed' ? 'failure' : 'completion');
        for (const stop of this.store.actions(taskId).filter(a => a.kind === 'stop' && a.targetId === current.id && a.state === 'stopping')) {
          stop.state = 'finished'; stop.phase = 'work ended'; this.store.saveAction(stop);
        }
      } else if (['unknown', 'terminal'].includes(receipt.status)) {
        current.state = 'unknown'; current.phase = 'outcome unconfirmed';
        current.error = 'Hermes cannot confirm this work. Review its history before sending again.';
      } else {
        delete current.error;
        current.awaitingTurn = receipt.status === 'queued'; current.turnStarted = receipt.status === 'started';
        const waiting = current.approvals?.length || current.clarification;
        current.state = waiting ? 'awaiting_input' : current.state === 'stopping' ? 'stopping' : 'running';
        current.phase = waiting ? current.approvals?.length ? 'approval needed' : 'question from Hermes' : receipt.status === 'queued' ? 'queued' : 'working';
      }
    } else if (current.submissionId && current.receipt === 'unknown') {
      current.state = 'unknown'; current.phase = 'submission unconfirmed';
    } else if (current.kind === 'continue') {
      current.state = live.running ? 'running' : 'ready'; current.phase = live.running ? 'working' : 'ready to send';
    }
    b.recoveryPending = false;
    b.ready = !live.running && !pending.length && !current.approvals?.length && !current.clarification;
    this.store.saveBinding(taskId, b);
    if (JSON.stringify({ ...current, updatedAt: 0 }) !== JSON.stringify({ ...action, updatedAt: 0 })) this.store.saveAction(current);
    });
    this.recovering.delete(taskId);
    return true;
  }
  private projectPrompts(action: Action, binding: Binding) {
    const requests = this.gateway.prompts.list(binding.runtimeId);
    action.approvals = requests.filter(p => p.method === 'approval').map(p => ({ ...p.params, request_id: p.id }));
    const question = requests.find(p => p.method === 'clarify');
    action.clarification = question ? { ...question.params, request_id: question.id } : undefined;
    action.promptWarning = this.gateway.prompts.warning(binding.runtimeId);
  }
  private promptsChanged(runtimeId: string) {
    for (const [taskId, b] of this.store.bindings()) {
      if (b.unavailable || b.runtimeId !== runtimeId || b.epoch !== this.gateway.epoch) continue;
      const a = this.main(taskId); if (!a) continue;
      this.projectPrompts(a, b);
      if (a.approvals?.length || a.clarification) {
        if (!(a.kind === 'send' && a.sendStage === 'preparing')) { a.state = 'awaiting_input'; a.phase = a.approvals?.length ? 'approval needed' : 'question from Hermes'; }
        for (const prompt of [...(a.approvals || []), ...(a.clarification ? [a.clarification] : [])]) this.store.notify(`${b.generation}:${prompt.request_id}`, taskId, 'approval');
      } else if (a.state === 'awaiting_input') { a.state = 'running'; a.phase = 'working'; }
      this.store.saveAction(a);
    }
  }
  event(event: any, replayingContext?: string) {
    if (event.type === 'sessions.changed') this.gateway.metadata = undefined;
    if (!event.session_id) return;
    if (event.type === 'session.replay_gap' && this.gateway.protocol === 'hermes-gateway-v1') {
      for (const [id, b] of this.store.bindings()) if (b.runtimeId === event.session_id && b.epoch === this.gateway.epoch) void this.reconcile(id);
      return;
    }
    for (const [taskId, b] of this.store.bindings()) {
      if (replayingContext && replayingContext !== taskId) continue;
      if (b.unavailable || b.runtimeId !== event.session_id || b.epoch !== this.gateway.epoch || !Number.isInteger(event.seq) || event.seq <= b.seq) continue;
      if (event.profile && event.profile !== (b.profile || this.gateway.profile)) continue;
      b.observedSeq = Math.max(b.observedSeq || b.seq, event.seq);
      const recovery = this.recovering.get(taskId);
      if (!replayingContext && recovery?.generation === b.generation) {
        if (recovery.events.size < 512) recovery.events.set(event.seq, event);
        else if (!recovery.events.has(event.seq)) { recovery.overflow = true; this.recoveryStats.overflow++; }
        this.store.saveBinding(taskId, b);
        continue;
      }
      this.store.atomic(() => {
      if (event.type === 'session.info') this.settings.observe(taskId, event.payload, b);
      const a = this.main(taskId); if (!a) return;
      b.seq = event.seq;
      if (event.remote) {
        b.remote = event.remote; this.store.saveBinding(taskId, b);
        const admission = event.admission_id || event.payload?.admission_id;
        if (!a.admissionId || admission !== a.admissionId) return;
      }
      const p = event.payload || {};
      const preparingSend = a.kind === 'send' && a.sendStage === 'preparing';
      if (event.type === 'message.start') { b.ready = false; if (!preparingSend) { a.turnStarted = true; a.awaitingTurn = false; a.state = 'running'; a.phase = 'working'; a.terminal = undefined; } a.liveText = ''; }
      if (event.type === 'message.delta') a.liveText = (a.liveText || '') + (p.text || p.delta || '');
      if (event.type === 'message.complete') { if (!preparingSend && !a.awaitingTurn) a.terminal = p.status || 'complete'; a.liveText = p.text || a.liveText; b.known = true; }
      if (event.type === 'approval.request') { if (!preparingSend) a.state = 'awaiting_input'; a.approvals = [...(a.approvals || []).filter(x => x.request_id !== p.request_id), p]; this.store.notify(`${b.generation}:${p.request_id}`, taskId, 'approval'); }
      if (event.type === 'tool.start' && !preparingSend) a.phase = p.name || p.tool || 'using a tool';
      if (event.type === 'status.update' && !preparingSend) a.phase = p.text || a.phase;
      if (event.type === 'error' && !preparingSend) { a.error = typeof p.message === 'string' ? p.message : 'Hermes reported an execution failure.'; a.terminal = 'error'; a.awaitingTurn = false; }
      this.store.saveBinding(taskId, b);
      this.store.saveAction(a);
      });
      if (['session.info', 'message.complete', 'error', 'approval.resolved', 'session.control.update'].includes(event.type)) {
        const timer = setTimeout(() => { this.timers.delete(timer); void this.reconcile(taskId); }, 150); this.timers.add(timer);
      }
    }
  }
  replay(taskId: string, b: Binding, freshSend = false): Promise<void> {
    const key = `${taskId}:${b.generation}`;
    const previous = this.replays.get(key); if (previous) return previous;
    const work = this.replayScoped(taskId, b, freshSend).finally(() => { this.replays.delete(key); });
    this.replays.set(key, work); return work;
  }
  private async replayScoped(taskId: string, b: Binding, freshSend: boolean) {
    const connection = this.connectionVersion;
    let buffered = this.recovering.get(taskId);
    if (buffered?.generation !== b.generation) {
      buffered = { generation: b.generation, events: new Map(), overflow: false }; this.recovering.set(taskId, buffered);
    }
    b.recoveryPending = true; this.store.saveBinding(taskId, b);
    const result = await this.gateway.rpc('session.events.since', { session_id: b.runtimeId, last_seen: b.seq, ...(b.remote ? { replay_epoch: b.remote.replayEpoch } : {}) });
    if (connection !== this.connectionVersion || !this.sameBinding(taskId, b)) return;
    if (buffered.overflow) {
      buffered.events.clear(); buffered.overflow = false;
      throw new GatewayError('Execution replay needs another read.');
    }
    if (this.gateway.protocol === 'hermes-gateway-v1') {
      this.store.atomic(() => {
        for (const event of [...buffered.events.values()].sort((a, b) => a.seq - b.seq)) this.event(event, taskId);
        const current = this.store.binding(taskId)!;
        if (result.remote) { current.remote = result.remote; current.seq = Math.max(current.seq, result.remote.sequence); }
        current.recoveryPending = false; this.store.saveBinding(taskId, current);
      });
      this.recovering.delete(taskId);
      return;
    }
    if (result.epoch !== b.epoch || result.truncated || (result.latest_seq < b.seq)) {
      // A new, deliberate Send can start observing from the current event boundary. Missing
      // earlier events must not be attributed to this message or change any previous receipt.
      if (freshSend && result.epoch === b.epoch && Number.isInteger(result.latest_seq) && result.latest_seq >= 0) {
        b.seq = Math.max(result.latest_seq, this.store.binding(taskId)?.seq || 0); b.recoveryPending = false;
        this.store.saveBinding(taskId, b); this.recovering.delete(taskId); return;
      }
      b.ready = false; b.known = false; this.store.saveBinding(taskId, b);
      const a = this.main(taskId); if (a) { a.state = 'unknown'; a.error = 'Some execution events are unavailable. Refresh history and review before continuing.'; this.store.saveAction(a); }
      throw new GatewayError('Execution replay is incomplete.');
    }
    let confirmation: { action: Action; live: any; pending: any; control: any } | undefined;
    const action = !freshSend ? this.main(taskId) : undefined;
    if (action && !this.dispatching.has(action.id)) {
      const lastBuffered = Math.max(b.seq, ...buffered.events.keys());
      const live = await this.verifyBinding(b, false);
      const pending = await this.gateway.rpc('approval.pending', { session_id: b.runtimeId });
      const control = await this.gateway.rpc('session.control.read', { session_id: b.runtimeId });
      if (connection !== this.connectionVersion || !this.sameBinding(taskId, b) || this.main(taskId)?.id !== action.id) return;
      if (buffered.overflow || lastBuffered !== Math.max(b.seq, ...buffered.events.keys())) {
        if (buffered.overflow) { buffered.events.clear(); buffered.overflow = false; }
        throw new GatewayError('Execution recovery needs another state read.');
      }
      confirmation = { action, live, pending, control };
    }
    this.store.atomic(() => {
      const events = new Map<number, any>();
      for (const event of [...(result.events || []), ...buffered.events.values()]) events.set(event.seq, event);
      for (const event of [...events.values()].sort((a, b) => a.seq - b.seq)) this.event(event, taskId);
      const current = this.store.binding(taskId)!;
      current.recoveryPending = false; this.store.saveBinding(taskId, current);
      if (confirmation) this.applyStandalone(taskId, current, confirmation.action, confirmation.live, confirmation.pending, confirmation.control);
    });
    this.recovering.delete(taskId);
  }
  private sameBinding(taskId: string, observed: Binding) {
    const current = this.store.binding(taskId);
    return !!current && !current.unavailable && current.generation === observed.generation &&
      current.runtimeId === observed.runtimeId && current.epoch === observed.epoch &&
      (current.profile || this.gateway.profile) === (observed.profile || this.gateway.profile);
  }
  private scheduleRecovery(taskId: string, observed: Binding) {
    const current = this.store.binding(taskId);
    if (!current || current.unavailable || current.generation !== observed.generation) return Promise.resolve();
    current.recoveryPending = true; this.store.saveBinding(taskId, current);
    if (this.recovering.get(taskId)?.generation !== current.generation)
      this.recovering.set(taskId, { generation: current.generation, events: new Map(), overflow: false });
    const action = this.main(taskId);
    return this.recovery.enqueue(`${taskId}:${current.generation}`, async () => {
      if (!this.sameBinding(taskId, observed)) return true;
      if (!this.gateway.online) return false;
      if (this.dispatching.size && [...this.dispatching].some(id => this.store.action(id)?.taskId === taskId)) return false;
      const connection = this.connectionVersion;
      const run = async () => {
        this.recoveryStats.attempts++;
        let b = this.store.binding(taskId)!;
        try {
          if (this.gateway.protocol === 'hermes-gateway-v1') {
            const live = await this.gateway.rpc('session.resume', { session_id: b.storedId, profile: b.profile || this.gateway.profile, omit_messages: true });
            if (connection !== this.connectionVersion || !this.sameBinding(taskId, b)) return false;
            if (live.stored_session_id !== b.storedId || !live.remote) throw new GatewayError('Conversation identity could not be verified.');
            const recovered = { ...b, runtimeId: live.session_id, epoch: this.gateway.epoch, remote: live.remote,
              seq: live.remote.sequence, observedSeq: live.remote.sequence, ready: false, known: true };
            const main = this.main(taskId);
            if (!main || !await this.reconcileCanonical(taskId, recovered, main, live, b))
              throw new GatewayError('Recovered execution state is not confirmed.');
            this.recoveryStats.completed++; return true;
          } else {
            if (b.epoch !== this.gateway.epoch) return true;
            await this.replay(taskId, b);
          }
          if (connection !== this.connectionVersion) return false;
          if (!this.sameBinding(taskId, b)) return true;
          const reconciled = await this.reconcile(taskId);
          if (reconciled === false) throw new GatewayError('Recovered execution state is not confirmed.');
          b = this.store.binding(taskId)!;
          b.recoveryPending = false; this.store.saveBinding(taskId, b);
          this.recoveryStats.completed++; return true;
        } catch (error) {
          if (connection !== this.connectionVersion || !this.sameBinding(taskId, b)) return false;
          if (missingRuntime(error) && this.retireMissingRuntime(taskId, b)) { this.recovering.delete(taskId); return true; }
          const current = this.store.binding(taskId)!;
          current.ready = false; current.recoveryPending = true; this.store.saveBinding(taskId, current);
          this.recoveryStats.failures++; return false;
        }
      };
      const profile = current.profile || this.gateway.profile;
      return this.gateway.withProfile ? this.gateway.withProfile(profile, run) : run();
    }, action && activeStates.has(action.state) ? 1 : 0);
  }
  async reconnect() {
    this.recovery.connected(true);
    const pending: Promise<void>[] = [];
    const priorities = new Map(this.store.bindings().map(([id]) => [id, Number(activeStates.has(this.main(id)?.state || 'ready'))]));
    const bindings = this.store.bindings().sort(([left], [right]) => priorities.get(right)! - priorities.get(left)!);
    for (const [taskId, b] of bindings) {
      if (b.unavailable) { this.refreshObsoleteRecovery(taskId, b); continue; }
      if (this.gateway.protocol !== 'hermes-gateway-v1' && b.epoch !== this.gateway.epoch) {
        b.ready = false; b.known = false;
        const a = this.main(taskId);
        if (a && activeStates.has(a.state)) {
          a.state = 'unknown'; a.error = 'Hermes restarted. Review the available history. Sending a new message will prepare this conversation again; the previous message will not be resent.';
          this.store.saveAction(a);
        }
        this.refreshObsoleteRecovery(taskId, b);
        continue;
      }
      pending.push(this.scheduleRecovery(taskId, b));
    }
    await Promise.all(pending);
  }
  close() { clearInterval(this.interval); this.recovery.close(); this.timers.forEach(clearTimeout); }
}
