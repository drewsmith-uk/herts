import webpush from 'web-push';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createApp } from '../server/app';
import { originalSpaceId, type Conversation } from '../shared/model';
import { GatewayError } from '../server/gateway';
const closes: (()=>Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0)) await close(); });
async function fixture(dev = true, incrementalSync?: boolean, archiveActions?: boolean) { const dir = await mkdtemp(join(tmpdir(), 'tasks-test-')); const result = await createApp({ dataDir: dir, origin: 'https://tasks.example:8443', identity: 'owner@example.com', dev, incrementalSync, archiveActions, hermesBase: '', hermesToken: '' }); await result.plugins.activate('tasks');await result.plugins.activate('reading');closes.push(async () => { await result.app.close(); await rm(dir, { recursive: true, force: true }); }); return result; }
describe('private API and upload recovery', () => {
  it.each([true, false])('controls archival independently when incremental sync is %s', async incrementalSync => {
    const { app, store } = await fixture(true, incrementalSync, !incrementalSync);
    const version = store.db.pragma('user_version', { simple: true });
    expect((await app.inject({ url: '/api/v1/diagnostics/archive' })).json()).toMatchObject({ enabled: !incrementalSync, batches: 0 });
    expect((await app.inject({ url: '/api/v1/connection' })).json().activitySync).toBe(incrementalSync);
    expect(store.db.pragma('user_version', { simple: true })).toBe(version);
  });
  it('can disable incremental sync without changing the database schema', async () => {
    const { app, store } = await fixture(true, false), version = store.db.pragma('user_version', { simple: true });
    const response = await app.inject({ url: '/api/v1/state', headers: { 'x-herts-activity-sync': '1' } });
    expect(response.json()).toMatchObject({ activitySync: false, actions: [] });
    expect((await app.inject({ url: '/api/v1/activity-sync' })).statusCode).toBe(503);
    expect(store.db.pragma('user_version', { simple: true })).toBe(version);
  });
  it('offers paged summaries and compact details while preserving older response formats', async () => {
    const { app, store } = await fixture(false), id = randomUUID();
    store.saveContext({ id, title: 'Compact fixture', link: null, aliases: [] });
    for (let i = 0; i < 205; i++) store.saveAction({ id: randomUUID(), taskId: id, kind: 'send', text: `Private history ${i}`, uploadIds: [],
      createdAt: i, updatedAt: i, state: 'finished', receipt: 'accepted', phase: 'complete' });
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com' };
    const compact = { ...headers, 'x-herts-activity-sync': '1' };
    expect((await app.inject({ url: '/api/v1/activity-sync' })).statusCode).toBe(403);
    const summary = await app.inject({ url: '/api/v1/activity-sync', headers });
    expect(summary.statusCode).toBe(200); expect(summary.body).not.toContain('Private history');
    expect(summary.json().changes).toHaveLength(1);
    expect((await app.inject({ url: '/api/v1/activity-sync?limit=201', headers })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/v1/activity-sync?cursor=expired', headers })).json()).toMatchObject({ rebase: true });
    expect((await app.inject({ url: '/api/v1/state', headers })).json().actions).toHaveLength(205);
    expect((await app.inject({ url: '/api/v1/state', headers: compact })).json()).not.toHaveProperty('actions');
    expect((await app.inject({ url: '/api/v1/state?actions=none', headers })).json()).not.toHaveProperty('actions');
    expect((await app.inject({ url: `/api/v1/contexts/${id}/activity`, headers: compact })).json().activity.actions).toHaveLength(1);
    store.notify('compact-fixture', id, 'completion');
    expect((await app.inject({ url: '/api/v1/notifications/compact-fixture?compact=1', headers })).json().destination.activity.actions).toHaveLength(1);
    expect((await app.inject({ url: '/api/v1/notifications/compact-fixture', headers })).json().destination.actions).toHaveLength(205);
  });
  it('reads connection and selected conversation activity without unrelated history or Hermes operations', async () => {
    const { app, store, gateway } = await fixture(false), ids = [randomUUID(), randomUUID()];
    for (const id of ids) {
      store.saveContext({ id, title: 'Synthetic conversation', link: null, aliases: [] });
      store.saveAction({ id: randomUUID(), taskId: id, kind: 'send', text: `Private history for ${id}`, uploadIds: [],
        createdAt: 1, updatedAt: 1, state: 'finished', receipt: 'accepted', phase: 'complete' });
    }
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com' };
    const rpc = vi.spyOn(gateway, 'rpc'), http = vi.spyOn(gateway, 'http');
    for (const url of ['/api/v1/connection', `/api/v1/contexts/${ids[0]}/activity`])
      expect((await app.inject({ url })).statusCode).toBe(403);
    const connection = await app.inject({ url: '/api/v1/connection', headers });
    expect(connection.json()).toMatchObject({ gateway: { online: false, configured: false }, pushKey: expect.any(String) });
    expect(connection.body).not.toContain('Private history');
    const response = await app.inject({ url: `/api/v1/contexts/${ids[0]}/activity`, headers });
    expect(response.json()).toMatchObject({ contextId: ids[0], actions: [{ taskId: ids[0] }] });
    expect(response.body).not.toContain(ids[1]);
    expect(response.json()).not.toHaveProperty('pluginData');
    store.notify('priority-notice', ids[0], 'completion');
    const destination = (await app.inject({ url: '/api/v1/notifications/priority-notice', headers })).json().destination;
    expect(destination.actions).toHaveLength(1);
    expect(destination.actions[0].taskId).toBe(ids[0]);
    expect(destination.pluginData).toEqual({});
    expect((await app.inject({ url: `/api/v1/contexts/${randomUUID()}/activity`, headers })).statusCode).toBe(404);
    expect(rpc).not.toHaveBeenCalled(); expect(http).not.toHaveBeenCalled();
  });
  it('returns the current catalogue when a conversation plugin becomes disabled', async () => {
    const { app, store, plugins } = await fixture(), id = randomUUID();
    store.saveContext({ id, title: 'Synthetic plugin conversation', link: null, aliases: [] });
    const url = `/api/v1/contexts/${id}/activity?pluginId=tasks`;
    expect((await app.inject(url)).json().pluginData.tasks).toBeDefined();
    await plugins.disable('tasks');
    const response = (await app.inject(url)).json();
    expect(response.plugins.entries).toContainEqual(expect.objectContaining({ manifest: expect.objectContaining({ id: 'tasks' }), enabled: false }));
    expect(response.pluginData).toEqual({});
  });
  it('reconnects an unsent legacy context only through an authenticated, current, same-origin request', async () => {
    const { app, store, gateway } = await fixture(false), contextId = randomUUID();
    store.saveContext({ id: contextId, title: 'Saved reading', link: { key: 'missing', storedId: 'missing', title: 'Saved reading', source: 'desktop' }, aliases: ['missing'] });
    store.saveBinding(contextId, { storedId: 'missing', runtimeId: 'missing-runtime', generation: 'original', epoch: gateway.epoch, ready: false, known: false, monitored: false, seq: 0 });
    const action = { id: randomUUID(), taskId: contextId, kind: 'send' as const, text: 'Saved message', uploadIds: [], createdAt: 1, updatedAt: 1, state: 'unknown' as const, receipt: 'unknown' as const, phase: 'setup failed', sendStage: 'preparing' as const };
    store.saveAction(action);
    vi.spyOn(gateway, 'connect').mockResolvedValue();
    vi.spyOn(gateway, 'conversations').mockResolvedValue([]);
    const http = vi.spyOn(gateway, 'http').mockRejectedValue(new GatewayError('Missing', false, 404));
    const rpc = vi.spyOn(gateway, 'rpc').mockRejectedValue(new GatewayError('Missing', false, 4001));
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com', origin: 'https://tasks.example:8443', 'x-herts-request': '1' };
    const url = `/api/v1/contexts/${contextId}/reconnect`;
    expect((await app.inject({ method: 'POST', url, payload: { storedId: 'missing' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: { ...headers, origin: 'https://attacker.example' }, payload: { storedId: 'missing' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers, payload: { storedId: 'stale' } })).statusCode).toBe(409);
    expect(http).not.toHaveBeenCalled(); expect(rpc).not.toHaveBeenCalled();
    const response = await app.inject({ method: 'POST', url, headers, payload: { storedId: 'missing' } });
    expect(response.statusCode).toBe(200);
    expect(response.json().context).toMatchObject({ id: contextId, title: 'Saved reading', link: null });
    expect(store.action(action.id)).toMatchObject({ text: action.text, receipt: 'rejected', sendStage: 'preparing' });
    expect(rpc.mock.calls.map(c => c[0])).toEqual(['session.activate']);
    expect((await app.inject({ method: 'POST', url, headers, payload: { storedId: 'missing' } })).statusCode).toBe(409);
  });
  it('saves and syncs settings without Hermes work and rejects stale or malformed changes', async () => {
    const { app, gateway, store } = await fixture(); const contextId = randomUUID(), headers = { 'x-herts-request': '1' };
    store.saveContext({ id: contextId, title: 'Settings API', link: null, aliases: [] });
    const rpc = vi.spyOn(gateway, 'rpc'), http = vi.spyOn(gateway, 'http');
    const input = { id: randomUUID(), revision: 0, values: { model: { provider: 'configured', id: 'model' }, effort: 'ultra', fast: false, cwd: '/projects/work' } };
    for (let attempt = 0; attempt < 2; attempt++) expect((await app.inject({ method: 'POST', url: '/api/v1/session-defaults', headers, payload: input })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/v1/contexts/${contextId}/settings`, headers, payload: { ...input, id: randomUUID(), values: { effort: 'none' } } })).statusCode).toBe(200);
    const snapshot = (await app.inject({ url: '/api/v1/state', headers: { 'x-herts-plugin-api': '1' } })).json().snapshot;
    expect(snapshot.sessionSettings).toMatchObject({ defaults: { revision: 1, values: input.values }, conversations: { [contextId]: { revision: 1, values: { effort: 'none' } } } });
    expect((await app.inject({ method: 'POST', url: '/api/v1/session-defaults', headers, payload: { ...input, id: randomUUID() } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/v1/session-defaults', headers, payload: { id: randomUUID(), revision: 1, values: { api_key: 'disallowed' } } })).statusCode).toBe(400);
    expect(rpc).not.toHaveBeenCalled(); expect(http).not.toHaveBeenCalled(); expect(store.actions()).toEqual([]);
  });
  it('protects settings reads and writes with private authentication and same-origin controls', async () => {
    const { app, gateway } = await fixture(false); const rpc = vi.spyOn(gateway, 'rpc'), http = vi.spyOn(gateway, 'http');
    for (const url of ['/api/v1/session-settings', '/api/v1/session-directories?path=/projects']) expect((await app.inject(url)).statusCode).toBe(403);
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com', origin: 'https://attacker.example', 'x-herts-request': '1' };
    for (const url of ['/api/v1/session-defaults', `/api/v1/contexts/${randomUUID()}/settings`]) expect((await app.inject({ method: 'POST', url, headers, payload: { id: randomUUID(), revision: 0, values: {} } })).statusCode).toBe(403);
    expect(rpc).not.toHaveBeenCalled(); expect(http).not.toHaveBeenCalled();
  });
  it('renames conversation metadata in its existing profile without resuming or sending', async () => {
    const { app, store, gateway } = await fixture(); const id = randomUUID();
    const link = { key: 'root', storedId: 'tip', title: 'Old name', source: 'telegram' };
    store.saveContext({ id, title: link.title, link, aliases: ['root', 'tip'] });
    gateway.conversation = async () => ({ id: 'tip', key: 'root', title: 'Old name', aliases: ['root', 'tip'], preview: '', source: 'telegram', updatedAt: 1 });
    const http = vi.spyOn(gateway, 'http').mockImplementation(async (path, _body, method) => method === 'PATCH'
      ? { session_id: 'tip', revision: 4, title: 'New name' }
      : path.includes('mutation-snapshot') ? { session_id: 'tip', exists: true, runtime_revision: 3 }
      : { id: 'tip', profile: 'default', title: 'Old name' });
    const rpc = vi.spyOn(gateway, 'rpc');
    const response = await app.inject({ method: 'POST', url: `/api/v1/contexts/${id}/title`, headers: { 'x-herts-request': '1' }, payload: { title: 'New name', baseTitle: 'Old name' } });
    expect(response.statusCode).toBe(200);
    expect(http).toHaveBeenCalledWith('/api/sessions/tip', expect.objectContaining({ profile: 'default', title: 'New name', expected_revision: 3, request_id: expect.any(String) }), 'PATCH');
    expect(rpc).not.toHaveBeenCalled();
    expect(store.context(id)).toMatchObject({ title: 'New name', link: { key: 'root', storedId: 'tip', title: 'New name' } });
    const conflict = await app.inject({ method: 'POST', url: `/api/v1/contexts/${id}/title`, headers: { 'x-herts-request': '1' }, payload: { title: 'Stale rename', baseTitle: 'Old name' } });
    expect(conflict.statusCode).toBe(409); expect(http).toHaveBeenCalledTimes(3);
  });
  it('opens one shared conversation reference without agent work or a task, and reuses it after linking', async () => {
    const { app, store, gateway, articles } = await fixture();
    articles.fetchHtml = async () => { throw new Error('Article unavailable'); };
    const conversation: Conversation = { id: 'latest', key: 'root/with space', aliases: ['older', 'latest', 'root/with space'], title: 'Standalone conversation', preview: '', source: 'telegram', updatedAt: 1 };
    gateway.http = async () => ({ sessions: [ { id: conversation.id, _lineage_root_id: conversation.key, _lineage_ids: conversation.aliases, title: conversation.title, source: conversation.source } ], total: 1 });
    const rpc = vi.spyOn(gateway, 'rpc');
    const headers = { 'x-herts-request': '1' };
    const initialRevision=store.snapshot().revision;
    const open = (id: string) => app.inject({ method: 'POST', url: `/api/v1/conversations/${encodeURIComponent(id)}/context`, headers, payload: {} });
    expect((await app.inject('/api/v1/conversations')).json().total).toBe(1);
    expect(store.contexts()).toEqual([]);
    const responses = await Promise.all([open(conversation.key), open('older')]);
    for (const response of responses) expect(response.statusCode).toBe(200);
    const contextId = responses[0].json().context.id;
    expect(responses[1].json().context.id).toBe(contextId);
    expect(store.contexts()).toHaveLength(1); expect(store.snapshot().revision).toBe(initialRevision+1);
    expect(store.snapshot().tasks).toEqual([]); expect(store.reading().items).toEqual([]);
    expect(store.actions()).toEqual([]); expect(store.bindings()).toEqual([]); expect(rpc).not.toHaveBeenCalled();
    expect((await app.inject('/api/v1/conversations')).json().conversations[0].linkedTaskId).toBeUndefined();
    store.notify('standalone-notice', contextId, 'complete');
    expect((await app.inject('/api/v1/notifications/standalone-notice')).json().route).toBe('/conversation/root%2Fwith%20space');
    const itemId = randomUUID();
    const reading = await app.inject({ method: 'POST', url: '/api/v1/reading/sync', headers, payload: { id: randomUUID(), itemId, contextId: randomUUID(), conversationId: 'older', kind: 'create', url: 'https://example.com/standalone', at: 1 } });
    expect(reading.statusCode).toBe(200); expect(store.reading().items[0].contextId).toBe(contextId);
    expect(store.notificationRoute(contextId)).toBe(`/reading-item/${itemId}`);
    expect((await app.inject('/api/v1/conversations')).json().total).toBe(1);
    const taskId = randomUUID();
    expect((await app.inject({ method: 'POST', url: '/api/v1/conversations/latest/task', headers, payload: { id: randomUUID(), taskId, title: 'Related task', at: 2 } })).statusCode).toBe(200);
    expect(store.task(taskId)?.contextId).toBe(contextId);
    expect((await open('older')).json().context.id).toBe(contextId);
    expect(store.contexts()).toHaveLength(1); expect(store.notificationRoute(contextId)).toBe(`/task/${taskId}`);
    expect((await app.inject('/api/v1/conversations')).json().total).toBe(0);
    expect(store.actions()).toEqual([]); expect(rpc).not.toHaveBeenCalled();
  });
  it('requires private access and a personal conversation before saving a standalone reference', async () => {
    const { app, store, gateway } = await fixture(false);
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com', origin: 'https://tasks.example:8443', 'x-herts-request': '1' };
    const http = vi.spyOn(gateway, 'http').mockResolvedValue({ sessions: [
      { id: 'worker', source: 'worker', title: 'Internal worker' },
      { id: 'test', source: 'desktop', title: 'Test conversation' },
      { id: 'hidden', source: 'telegram', title: 'Hidden internally', hidden: true },
    ], total: 3 });
    const open = (id: string, requestHeaders = headers) => app.inject({ method: 'POST', url: `/api/v1/conversations/${id}/context`, headers: requestHeaders, payload: {} });
    expect((await open('worker', {} as typeof headers)).statusCode).toBe(403);
    expect((await open('worker', { ...headers, origin: 'https://attacker.example' })).statusCode).toBe(403);
    expect(http).not.toHaveBeenCalled();
    for (const id of ['worker', 'test', 'hidden', 'missing']) expect((await open(id)).statusCode).toBe(404);
    expect(store.contexts()).toEqual([]); expect(store.actions()).toEqual([]);
  });
  it('verifies device registration and sends an idempotent test through the private API', async () => {
    const {app,store}=await fixture(),headers={'x-tasks-request':'1'},id=randomUUID();
    const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/api-fixture',keys:{p256dh:'fixture',auth:'fixture'}};
    const send=vi.spyOn(webpush,'sendNotification').mockResolvedValue({statusCode:201,headers:{},body:''});
    try {
      const post=(path:string,payload:any)=>app.inject({method:'POST',url:`/api/v1/notifications${path}`,headers,payload});
      expect((await post('/status',{endpoint:subscription.endpoint})).json()).toMatchObject({registered:false,needsRepair:true});
      expect((await post('/subscribe',subscription)).statusCode).toBe(200);
      const health=(await post('/status',{endpoint:subscription.endpoint})).json();expect(health).toMatchObject({registered:true,needsRepair:false});expect(JSON.stringify(health)).not.toContain('api-fixture');
      expect((await post('/subscribe',{...subscription,endpoint:'https://127.0.0.1/private'})).statusCode).toBe(400);
      expect((await post('/test',{endpoint:'https://fcm.googleapis.com/fcm/send/unknown',id})).statusCode).toBe(409);
      expect((await post('/test',{endpoint:subscription.endpoint,id})).json()).toEqual({id,state:'accepted'});
      await post('/test',{endpoint:subscription.endpoint,id});expect(send).toHaveBeenCalledTimes(1);
      expect((await post(`/tests/${id}/shown`,{})).statusCode).toBe(200);
      expect((await app.inject(`/api/v1/notifications/tests/${id}`)).json()).toMatchObject({id,state:'accepted',shownAt:expect.any(Number)});
      await post('/unsubscribe',{endpoint:subscription.endpoint});expect((await post('/status',{endpoint:subscription.endpoint})).json().registered).toBe(false);expect(store.actions()).toEqual([]);
    }finally{send.mockRestore();}
  });
  it('protects notification registration, tests, status and device acknowledgements with private access and origin checks',async()=>{
    const {app}=await fixture(false),id=randomUUID();
    const headers={host:'tasks.example:8443','tailscale-user-login':'owner@example.com',origin:'https://attacker.example','x-tasks-request':'1'};
    for(const path of ['/subscribe','/status','/test',`/tests/${id}/shown`]){
      expect((await app.inject({method:'POST',url:`/api/v1/notifications${path}`,payload:{}})).statusCode).toBe(403);
      expect((await app.inject({method:'POST',url:`/api/v1/notifications${path}`,headers,payload:{}})).statusCode).toBe(403);
    }
    expect((await app.inject(`/api/v1/notifications/tests/${id}`)).statusCode).toBe(403);
  });
  it('snoozes with Hermes unavailable, validates the choice and routes its reminder back to the task', async () => {
    const {app,store,gateway}=await fixture();let calls=0;gateway.rpc=async()=>{calls++;throw new Error('Hermes is offline');};
    const headers={'x-tasks-request':'1'},at=Date.now(),taskId=randomUUID();
    await app.inject({method:'POST',url:'/api/v1/sync',headers,payload:{id:randomUUID(),taskId,kind:'create',title:'Reminder test',at}});
    const op={id:randomUUID(),taskId,kind:'snooze',baseStatus:'inbox',baseSnoozeId:null,snoozedUntil:at+60_000,at};
    expect((await app.inject({method:'POST',url:'/api/v1/sync',headers,payload:{...op,snoozedUntil:undefined}})).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:'/api/v1/sync',headers,payload:{...op,snoozedUntil:at-1}})).statusCode).toBe(409);
    expect((await app.inject({method:'POST',url:'/api/v1/sync',headers,payload:op})).json().snapshot.tasks[0].status).toBe('snoozed');
    store.wakeSnoozed(at+60_000);
    expect((await app.inject({method:'POST',url:'/api/v1/sync',headers,payload:op})).json().snapshot.tasks[0].status).toBe('inbox');
    const notice=store.db.prepare('SELECT id FROM notices WHERE kind=?').get('reminder') as any;
    expect((await app.inject(`/api/v1/notifications/${encodeURIComponent(notice.id)}`)).json()).toMatchObject({taskId,route:`/task/${taskId}`});
    expect(store.db.prepare('SELECT * FROM notices').all()).toHaveLength(1);expect(calls).toBe(0);
  });
  it('persists spaces with Hermes unavailable and pins conversation conversion to its saved space', async () => {
    const {app,gateway,store}=await fixture(); const headers={'x-tasks-request':'1'},spaceId=randomUUID();
    const create={id:randomUUID(),spaceId,kind:'create',name:'Work',at:1};
    expect((await app.inject({method:'POST',url:'/api/v1/spaces/sync',headers,payload:create})).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/api/v1/spaces/sync',headers,payload:create})).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/api/v1/spaces/sync',headers,payload:{id:randomUUID(),spaceId,kind:'default',baseDefaultSpaceId:originalSpaceId,at:2}})).statusCode).toBe(200);
    const c:Conversation={id:'space-chat',key:'space-chat',aliases:[],title:'Global conversation',preview:'',source:'telegram',updatedAt:1};gateway.conversation=async()=>c;gateway.search=async()=>[c];
    const intent={id:randomUUID(),taskId:randomUUID(),title:'Pinned task',spaceId,at:3};
    const first=await app.inject({method:'POST',url:'/api/v1/conversations/space-chat/task',headers,payload:intent});expect(first.statusCode).toBe(200);
    expect(first.json().snapshot.tasks[0].spaceId).toBe(spaceId);expect(first.json().snapshot.lists.inbox.ids).toEqual([]);
    store.mutateSpace({id:randomUUID(),spaceId:originalSpaceId,kind:'default',baseDefaultSpaceId:spaceId,at:4});
    expect((await app.inject({method:'POST',url:'/api/v1/conversations/space-chat/task',headers,payload:intent})).json().taskId).toBe(intent.taskId);
    expect(store.snapshot().tasks).toHaveLength(1);expect(store.task(intent.taskId)?.spaceId).toBe(spaceId);
    expect((await app.inject('/api/v1/conversations')).json().total).toBe(0);expect((await app.inject('/api/v1/conversations?includeLinked=true')).json().total).toBe(1);
    expect(store.actions()).toEqual([]);
    expect((await app.inject({method:'POST',url:'/api/v1/conversations/space-chat/task',headers,payload:{...intent,id:randomUUID(),taskId:randomUUID(),spaceId:originalSpaceId}})).statusCode).toBe(409);
  });
  it('keeps reading conversations in the general list, independently of task conversion', async () => {
    const { app, gateway, store, articles } = await fixture(); articles.fetchHtml = async () => { throw new Error('Article unavailable'); };
    const c: Conversation = { id: 'tip', key: 'root', title: 'Reading conversation', preview: '', source: 'telegram', updatedAt: 1, aliases: ['root','tip'] };
    gateway.search = async () => [c]; gateway.conversation = async () => c;
    const headers = { 'x-tasks-request': '1' }, op = { id: randomUUID(), itemId: randomUUID(), contextId: randomUUID(), conversationId: c.id, kind: 'create', url: 'https://example.com/article', at: 1 };
    expect((await app.inject({ method: 'POST', url: '/api/v1/reading/sync', headers, payload: op })).statusCode).toBe(200);
    expect(store.snapshot().tasks).toHaveLength(0); expect(store.actions()).toHaveLength(0);
    expect((await app.inject('/api/v1/conversations')).json().total).toBe(1);
    const duplicate = await app.inject({ method: 'POST', url: '/api/v1/reading/sync', headers, payload: { ...op, id: randomUUID(), itemId: randomUUID(), contextId: randomUUID() } });
    expect(duplicate.json().itemId).toBe(op.itemId);
    const conversion = await app.inject({ method: 'POST', url: '/api/v1/conversations/tip/task', headers, payload: { id: randomUUID(), taskId: randomUUID(), title: 'Follow up', at: 2 } });
    expect(conversion.statusCode).toBe(200); expect((await app.inject('/api/v1/conversations')).json().total).toBe(0);
    expect((await app.inject('/api/v1/conversations?includeLinked=true')).json().total).toBe(1);
    expect(store.reading().items).toHaveLength(1); expect(store.reading().items[0].readAt).toBeNull();
  });
  it('combines task and reading links before pagination, including aliases and disabled plugins', async () => {
    const { app, gateway, store, plugins } = await fixture();
    const rows: Conversation[] = Array.from({ length: 55 }, (_, i) => ({ id: `tip-${i}`, key: `root-${i}`, aliases: [`legacy-${i}`], title: `Linked list ${i}`, preview: '', source: 'desktop', updatedAt: 55 - i }));
    gateway.search = async () => rows;
    gateway.conversation = async id => rows.find(c => c.id === id)!;
    const reading = async (input: any) => {
      const response = await app.inject({ method: 'POST', url: '/api/v1/reading/sync', headers: { 'x-herts-request': '1' }, payload: input });
      expect(response.statusCode).toBe(200);
    };
    await reading({ id: randomUUID(), itemId: randomUUID(), kind: 'settings', autoDownload: false, at: 1 });
    for (const i of [0, 1]) {
      const itemId = randomUUID();
      await reading({ id: randomUUID(), itemId, contextId: randomUUID(), conversationId: rows[i].id, kind: 'create', url: `https://example.com/${i}`, at: 2 });
      await reading({ id: randomUUID(), itemId, kind: 'read', read: true, baseReadAt: null, at: 3 });
    }
    for (const i of [1, 2]) store.createLinked({ id: randomUUID(), taskId: randomUUID(), kind: 'create', title: `Task ${i}`, at: 4 }, { key: rows[i].key, storedId: rows[i].id, source: 'desktop', title: rows[i].title });
    // Only an old context alias matches the conversation's latest identity.
    rows[0] = { ...rows[0], id: 'rotated-tip', key: 'rotated-root' };
    const list = async (query: string) => (await app.inject(`/api/v1/conversations?${query}`)).json();
    expect((await list('filters=')).total).toBe(55);
    const first = await list('filters=tasks:linked,reading:linked');
    expect(first.total).toBe(52); expect(first.conversations).toHaveLength(50); expect(first.hasMore).toBe(true);
    expect(first.conversations[0].key).toBe('root-3');
    expect((await list('filters=tasks:linked,reading:linked&offset=50')).conversations.map((c: Conversation) => c.key)).toEqual(['root-53', 'root-54']);
    await plugins.disable('reading');
    expect((await list('filters=tasks:linked,reading:linked')).conversations[0].key).toBe('rotated-root');
    expect((await list('filters=tasks:linked,reading:linked')).total).toBe(53);
    await plugins.activate('reading');
    await plugins.disable('tasks');
    expect((await list('filters=tasks:linked,reading:linked')).conversations[0].key).toBe('root-2');
    await plugins.reset('reading', 'Reading');
    expect((await list('filters=tasks:linked,reading:linked')).total).toBe(55);
    expect(store.actions()).toEqual([]);
  });
  it('requires authenticated, same-origin reading mutations and validates action references', async () => {
    const { app } = await fixture(false);
    expect((await app.inject('/api/v1/reading/00000000-0000-4000-8000-000000000000/article')).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/api/v1/spaces/sync',payload:{}})).statusCode).toBe(403);
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com', origin: 'https://attacker.example', 'x-tasks-request': '1' };
    expect((await app.inject({ method: 'POST', url: '/api/v1/reading/sync', headers, payload: {} })).statusCode).toBe(403);
    headers.origin = 'https://tasks.example:8443';
    expect((await app.inject({ method: 'POST', url: '/api/v1/actions', headers, payload: { id: randomUUID(), kind: 'send', text: 'No context' } })).statusCode).toBe(400);
  });
  it('validates reading-title edits and returns conflicts without calling Hermes', async () => {
    const { app, gateway, store, articles } = await fixture(); let calls = 0;
    gateway.rpc = async () => { calls++; throw new Error('Hermes unavailable'); };
    gateway.http = async () => { calls++; throw new Error('Hermes unavailable'); };
    articles.fetchHtml = async () => { throw new Error('Article unavailable'); };
    const headers = { 'x-tasks-request': '1' }, itemId = randomUUID();
    const post = (payload: any) => app.inject({ method: 'POST', url: '/api/v1/reading/sync', headers, payload });
    await post({ id: randomUUID(), itemId, contextId: randomUUID(), kind: 'create', title: 'Shared title', url: 'https://example.com/rename', at: 1 });
    const op = { id: randomUUID(), itemId, kind: 'title', title: 'Updated title', baseTitle: 'Shared title', at: 2 };
    for (const invalid of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(2001) }, { title: undefined }, { baseTitle: undefined }]) expect((await post({ ...op, ...invalid })).statusCode).toBe(400);
    expect((await post(op)).json().snapshot.reading.items[0].title).toBe('Updated title');
    expect((await post(op)).statusCode).toBe(200);
    const conflict = await post({ ...op, id: randomUUID(), title: 'Stale edit' });
    expect(conflict.statusCode).toBe(409); expect(conflict.json().snapshot.reading.items[0].title).toBe('Updated title');
    expect(store.actions()).toEqual([]); expect(calls).toBe(0);
  });
  it('saves hide/unhide without consulting Hermes, and supports recovery with the same operation ID', async () => {
    const { app, gateway } = await fixture(); let hermesCalls = 0;
    gateway.rpc = async () => { hermesCalls++; throw new Error('Hermes is unavailable'); };
    gateway.http = async () => { hermesCalls++; throw new Error('Hermes is unavailable'); };
    const headers = { 'x-tasks-request': '1' }, payload = { id: randomUUID(), key: 'personal', aliases: ['old-personal'], hidden: true, at: Date.now() };
    const hide = await app.inject({ method: 'POST', url: '/api/v1/conversations/visibility', headers, payload });
    expect(hide.statusCode).toBe(200); expect(hide.json().snapshot.hiddenConversations).toEqual(['personal']);
    const show = await app.inject({ method: 'POST', url: '/api/v1/conversations/visibility', headers, payload: { ...payload, id: randomUUID(), hidden: false } });
    expect(show.json().snapshot.hiddenConversations).toEqual([]);
    const retry = await app.inject({ method: 'POST', url: '/api/v1/conversations/visibility', headers, payload });
    expect(retry.statusCode).toBe(200); expect(retry.json().snapshot).toEqual(show.json().snapshot);
    expect((await app.inject({ method: 'POST', url: '/api/v1/conversations/visibility', headers, payload: { ...payload, hidden: 'false' } })).statusCode).toBe(400);
    expect(hermesCalls).toBe(0);
  });
  it('combines hidden and linked filters before pagination and preserves direct history access', async () => {
    const { app, gateway, store } = await fixture();
    const now = Date.now();
    const rows: Conversation[] = Array.from({ length: 60 }, (_, i) => ({ id: `tip-${i}`, key: `root-${i}`, aliases: [`old-${i}`], title: `Hide needle ${i}`, preview: '', source: 'desktop', updatedAt: now - i }));
    gateway.search = async query => rows.filter(c => c.title.includes(query));
    gateway.history = async id => ({ sessionId: id, messages: [{ id: 1, role: 'assistant', content: 'Still available' }], offset: 0, hasMore: false, fetchedAt: Date.now() });
    for (let i = 0; i < 5; i++) store.setConversationVisibility({ id: randomUUID(), key: `old-${i}`, aliases: [], hidden: true, at: Date.now() });
    for (const i of [0, 5]) store.createLinked({ id: randomUUID(), taskId: randomUUID(), kind: 'create', title: `Task ${i}`, at: Date.now() }, { key: rows[i].key, storedId: rows[i].id, source: 'desktop', title: rows[i].title });
    const first = (await app.inject('/api/v1/conversations')).json();
    expect(first.total).toBe(54); expect(first.conversations).toHaveLength(50); expect(first.hasMore).toBe(true);
    expect(first.conversations[0].key).toBe('root-6');
    const last = (await app.inject('/api/v1/conversations?offset=50')).json();
    expect(last.conversations.map((c: Conversation) => c.key)).toEqual(['root-56', 'root-57', 'root-58', 'root-59']); expect(last.hasMore).toBe(false);
    const range = (await app.inject('/api/v1/conversations?limit=100')).json();
    expect(range.conversations).toEqual([...first.conversations, ...last.conversations]);
    expect(range.hasMore).toBe(false);
    for (const limit of ['0', '-1', '1.5', '100001', 'invalid']) {
      expect((await app.inject(`/api/v1/conversations?limit=${limit}`)).statusCode).toBe(400);
    }
    expect((await app.inject('/api/v1/conversations?includeHidden=true')).json().total).toBe(58);
    expect((await app.inject('/api/v1/conversations?includeLinked=true')).json().total).toBe(55);
    expect((await app.inject('/api/v1/conversations?includeHidden=true&includeLinked=true')).json().total).toBe(60);
    expect((await app.inject('/api/v1/conversations?q=needle%200&includeLinked=true')).json().total).toBe(0);
    expect((await app.inject('/api/v1/conversations?q=needle%200&includeLinked=true&includeHidden=true')).json().conversations[0]).toMatchObject({ key: 'root-0', hidden: true });
    expect((await app.inject('/api/v1/conversations/root-0/history')).json().messages).toHaveLength(1);
  });
  it('hides linked conversations before pagination and search, with an explicit option to include them', async () => {
    const { app, gateway, store } = await fixture();
    const now = Date.now();
    const conversations: Conversation[] = Array.from({ length: 110 }, (_, i) => ({ id: `latest-${i}`, key: `root-${i}`, aliases: [`legacy-${i}`], title: i === 0 ? 'Needle linked only' : `Needle ${i}`, preview: '', source: 'desktop', updatedAt: now - i }));
    const linkedIds: string[] = [];
    for (let i = 0; i < 55; i++) {
      const taskId = randomUUID(); linkedIds.push(taskId);
      const key = i % 4 === 0 ? `root-${i}` : i % 4 === 1 ? `legacy-${i}` : `old-root-${i}`;
      const storedId = i % 4 === 2 ? `latest-${i}` : i % 4 === 3 ? `legacy-${i}` : `old-stored-${i}`;
      store.createLinked({ id: randomUUID(), taskId, kind: 'create', title: `Task ${i}`, at: Date.now() }, { key, storedId, source: 'desktop', title: `Conversation ${i}` });
      if (i === 0) store.mutate({ id: randomUUID(), taskId, kind: 'move', status: 'done', baseStatus: 'inbox', at: Date.now() });
    }
    gateway.search = async query => conversations.filter(c => c.title.toLowerCase().includes(query.toLowerCase()));
    const first = (await app.inject('/api/v1/conversations')).json();
    expect(first.total).toBe(55); expect(first.hasMore).toBe(true);
    expect(first.conversations.map((c: Conversation) => c.key)).toEqual(conversations.slice(55, 105).map(c => c.key));
    const second = (await app.inject('/api/v1/conversations?includeLinked=false&offset=50')).json();
    expect(second.total).toBe(55); expect(second.hasMore).toBe(false);
    expect(second.conversations.map((c: Conversation) => c.key)).toEqual(conversations.slice(105).map(c => c.key));
    const all = (await app.inject('/api/v1/conversations?includeLinked=true')).json();
    expect(all.total).toBe(110); expect(all.hasMore).toBe(true);
    expect(all.conversations.map((c: Conversation) => c.linkedTaskId)).toEqual(linkedIds.slice(0, 50));
    const search = (await app.inject('/api/v1/conversations?q=linked%20only')).json();
    expect(search.conversations).toEqual([]); expect(search.total).toBe(0); expect(search.hasMore).toBe(false);
    const includeSearch = (await app.inject('/api/v1/conversations?q=linked%20only&includeLinked=true')).json();
    expect(includeSearch.total).toBe(1); expect(includeSearch.conversations[0].linkedTaskId).toBe(linkedIds[0]);
    expect((await app.inject('/api/v1/conversations?includeLinked=maybe')).statusCode).toBe(400);
  });
  it('uses the selected history page order for history, media and read-aloud', async () => {
    const {app,gateway}=await fixture(); const orders: (string | undefined)[]=[];
    gateway.history=async (_id,offset,order)=>{ orders.push(order); return {sessionId:'personal',offset,order,hasMore:false,fetchedAt:Date.now(),messages:[{id:1,role:'assistant',content:'Latest response @file:/tmp/latest.pdf'}]}; };
    gateway.http=async()=>({dataUrl:'data:application/pdf;base64,JVBERg=='});
    const headers={'x-tasks-request':'1'}, base={conversationId:'personal',order:'latest',offset:200,index:0};
    expect((await app.inject('/api/v1/conversations/personal/history?order=latest&offset=200')).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/api/v1/media',headers,payload:{...base,path:'/tmp/latest.pdf'}})).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/api/v1/audio/speak',headers,payload:{...base,text:'Latest response @file:/tmp/latest.pdf'}})).statusCode).toBe(200);
    expect(orders).toEqual(['latest','latest','latest']);
    await app.inject('/api/v1/conversations/personal/history'); expect(orders.at(-1)).toBe('oldest');
  });
  it('denies unknown identities and invalid origins', async () => {
    const { app } = await fixture(false);
    expect((await app.inject({ method: 'GET', url: '/api/v1/state' })).statusCode).toBe(403);
    const headers = { host: 'tasks.example:8443', 'tailscale-user-login': 'owner@example.com' };
    expect((await app.inject({ method: 'GET', url: '/api/v1/state', headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/v1/sync', headers: { ...headers, origin: 'https://attacker.example', 'x-tasks-request': '1' }, payload: {} })).statusCode).toBe(403);
  });
  it('persists task changes with Hermes unavailable and rejects invalid titles', async () => {
    const { app } = await fixture(); const headers = { 'x-tasks-request': '1' };
    const op = { id: randomUUID(), taskId: randomUUID(), kind: 'create', title: 'Offline from Hermes', at: Date.now() };
    expect((await app.inject({ method: 'POST', url: '/api/v1/sync', headers, payload: op })).statusCode).toBe(200);
    const state = (await app.inject('/api/v1/state')).json(); expect(state.snapshot.tasks[0].title).toBe(op.title); expect(state.gateway.configured).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/api/v1/sync', headers, payload: { ...op, id: randomUUID(), title: '' } })).statusCode).toBe(400);
  });
  it('resumes uploads at the confirmed offset, verifies bytes and rejects ID reuse', async () => {
    const { app } = await fixture(); const bytes = Buffer.from('preserve this attachment');
    const u = { id: randomUUID(), name: 'notes.txt', type: 'text/plain', size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
    const headers = { 'x-tasks-request': '1' };
    expect((await app.inject({ method: 'POST', url: '/api/v1/uploads', headers, payload: u })).statusCode).toBe(200);
    const put = (offset:number, data:Buffer) => app.inject({ method: 'PUT', url: `/api/v1/uploads/${u.id}?offset=${offset}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: data });
    expect((await put(0, bytes.subarray(0,7))).json().offset).toBe(7);
    expect((await put(0, bytes.subarray(0,7))).json().offset).toBe(7);
    expect((await put(7, bytes.subarray(7))).json().complete).toBe(true);
    expect((await app.inject(`/api/v1/uploads/${u.id}`)).body).toBe(bytes.toString());
    expect((await app.inject({ method: 'POST', url: '/api/v1/uploads', headers, payload: { ...u, name: 'different.txt' } })).statusCode).toBe(409);
  });
  it('does not expose arbitrary existing-task conversation linking or remote credentials', async () => {
    const { app } = await fixture();
    expect((await app.inject({ method: 'POST', url: '/api/v1/tasks/a/link', headers: { 'x-tasks-request': '1' }, payload: {} })).statusCode).toBe(404);
    const state = (await app.inject('/api/v1/state')).json(); expect(JSON.stringify(state)).not.toContain('privateKey'); expect(JSON.stringify(state)).not.toContain('hermesToken');
  });
  it('serves only files referenced in the selected personal message and speaks assistant responses only', async () => {
    const { app, gateway } = await fixture(); const headers = {'x-tasks-request':'1'}; const requests: string[] = [];
    gateway.history = async () => ({sessionId:'personal',offset:0,hasMore:false,fetchedAt:Date.now(),messages:[{id:1,role:'user',content:'My private question'}, {id:2,role:'assistant',content:'Response with MEDIA:/tmp/report.pdf'}]});
    gateway.http = async path => { requests.push(path); return {dataUrl:'data:application/pdf;base64,JVBERg=='}; };
    const body = {conversationId:'personal',offset:0,index:1,path:'/etc/passwd'};
    expect((await app.inject({method:'POST',url:'/api/v1/media',headers,payload:body})).statusCode).toBe(409); expect(requests).toHaveLength(0);
    expect((await app.inject({method:'POST',url:'/api/v1/media',headers,payload:{...body,path:'/tmp/report.pdf'}})).statusCode).toBe(200); expect(requests[0]).toContain('session_id=personal');
    expect((await app.inject({method:'POST',url:'/api/v1/audio/speak',headers,payload:{conversationId:'personal',offset:0,index:0,text:'My private question'}})).statusCode).toBe(409);
    expect((await app.inject({method:'POST',url:'/api/v1/audio/speak',headers,payload:{conversationId:'personal',offset:0,index:1,text:'Arbitrary injected speech'}})).statusCode).toBe(409);
  });
});

describe('conditional reads', () => {
  const compact = { 'x-herts-plugin-api': '1', 'x-herts-activity-sync': '1' };
  it('sends only changed sections and restores a complete state for unknown tokens', async () => {
    const { app, store, plugins } = await fixture();
    const read = async (token = '1') => (await app.inject({ url: '/api/v1/state', headers: { ...compact, 'x-herts-state-sync': token } })).json();
    const first = await read();
    expect(first.plugins.entries.length).toBeGreaterThan(0);
    expect(first.snapshot.contexts).toEqual([]);
    const unchanged = await read(first.stateToken);
    expect(unchanged.snapshot).toEqual({ revision: first.snapshot.revision });
    expect(unchanged.pluginData).toEqual({});
    expect(unchanged.bindings).toBeUndefined();
    expect(unchanged.plugins).toBeUndefined();
    plugins.storage.transaction('tasks', 0, () => {}, tx => tx.put('marker', 'visible'));
    const changed = await read(first.stateToken);
    expect(Object.keys(changed.pluginData)).toEqual(['tasks']);
    expect(changed.pluginData.tasks.records.marker).toBe('visible');
    expect(changed.snapshot.contexts).toBeUndefined();
    store.saveContext({ id: 'without-revision', title: 'Added', aliases: [], link: null });
    const context = await read(changed.stateToken);
    expect(context.snapshot.contexts[0].title).toBe('Added');
    const reset = await read('unrecognised');
    expect(reset.baseToken).toBeUndefined();
    expect(reset.pluginData.reading).toBeDefined();
    expect(reset.snapshot.contexts).toEqual(context.snapshot.contexts);
    const legacy = (await app.inject({ url: '/api/v1/state', headers: compact })).json();
    expect(legacy.pluginData.tasks.records.marker).toBe('visible');
    expect(legacy.snapshot.contexts).toEqual(context.snapshot.contexts);
    expect(legacy.stateToken).toBeUndefined();
  });

  it('shares indexes and paginates after removing linked conversations', async () => {
    const { app, gateway, store, plugins } = await fixture();
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: 'c' + i, profile: 'default', source: 'desktop',
      title: 'Row ' + i, started_at: 1000 - i, _lineage_ids: ['alias-' + i] }));
    const http = vi.spyOn(gateway, 'http').mockResolvedValue({ sessions: rows, total: rows.length });
    const id = randomUUID();
    store.ensureContext({ key: 'alias-0', storedId: 'alias-0', title: 'One', source: 'desktop' }, [], id);
    plugins.storage.transaction('tasks', 0, () => {}, tx => tx.put('state', { tasks: [{ id, contextId: id }] }));
    const contexts = vi.spyOn(store, 'contexts');
    const list = async (filters: string) => (await app.inject({ url: '/api/v1/conversations?limit=50&filters=' + filters })).json();
    const filtered = await list('tasks:linked');
    expect(filtered).toMatchObject({ total: 99, hasMore: true });
    expect(filtered.conversations).toHaveLength(50);
    expect(filtered.conversations[0].id).toBe('c1');
    expect(contexts.mock.calls.length).toBeLessThanOrEqual(5);
    expect((await list('')).conversations[0].linkedTaskId).toBe(id);
    expect(http).toHaveBeenCalledTimes(1);
    gateway.metadata = undefined;
    await list('');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('checks message content, pagination and session identity independently of read time', async () => {
    const { app, gateway } = await fixture();
    const page = { sessionId: 'session', offset: 0, messages: [{ role: 'assistant', content: 'First' }], hasMore: false, fetchedAt: 1 };
    vi.spyOn(gateway, 'history').mockImplementation(async () => page);
    const read = async (token: string) => (await app.inject({ url: '/api/v1/conversations/session/history?order=latest',
      headers: { 'x-herts-history': token } })).json();
    const first = await read('1');
    expect(first.messages).toHaveLength(1);
    page.fetchedAt++;
    expect(await read(first.version)).toEqual({ version: first.version, unchanged: true });
    page.messages[0].content = 'Second';
    const second = await read(first.version);
    expect(second.messages[0].content).toBe('Second');
    page.hasMore = true;
    const more = await read(second.version);
    expect(more.hasMore).toBe(true);
    page.sessionId = 'replacement';
    expect((await read(more.version)).sessionId).toBe('replacement');
  });
});

describe('background plugin work', () => {
  it('does not publish an unchanged roster or repeated error', async () => {
    const { gateway, plugins, store } = await fixture();
    const rpc = vi.spyOn(gateway, 'rpc').mockResolvedValue({ profiles: [{ name: 'default', display_name: 'Hermes' }], bot_mode_protocol: true });
    await plugins.activate('bots');
    const refresh = () => plugins.query('bots', 'roster', {});
    await refresh();
    const changes = vi.fn();
    store.on('change', changes);
    await refresh();
    expect(changes).not.toHaveBeenCalled();
    rpc.mockRejectedValue(new Error('Fixture unavailable'));
    await expect(refresh()).rejects.toThrow();
    await expect(refresh()).rejects.toThrow();
    expect(changes).toHaveBeenCalledTimes(1);
    rpc.mockResolvedValue({ profiles: [{ name: 'default', display_name: 'Hermes' }], bot_mode_protocol: true });
    await refresh();
    expect(changes).toHaveBeenCalledTimes(2);
    expect(plugins.storage.get('bots', 'error')).toBeUndefined();
  });

  it('keeps article bodies out of unrelated changes and reading list edits', async () => {
    const { plugins, store } = await fixture();
    const id = randomUUID();
    const get = vi.spyOn(plugins.storage, 'get');
    const entries = vi.spyOn(plugins.storage, 'entries');
    plugins.storage.transaction('reading', 0, () => {}, tx => {
      tx.put('state', { items: [{ id, url: 'https://example.com/', title: 'First', downloadVersion: 1, offline: 'keep', readAt: null }],
        unread: { ids: [id], version: 1 }, autoDownload: true });
      tx.put('private:article:' + id, { itemId: id, version: 1, html: 'Content'.repeat(5000) });
    });
    store.emit('change', { type: 'gateway', online: true });
    const operationId = randomUUID();
    await plugins.command('reading', { id: operationId, generation: 0, command: 'reading',
      input: { id: operationId, itemId: id, kind: 'title', title: 'Updated', baseTitle: 'First', at: Date.now() } });
    expect(get.mock.calls.filter(([, key]) => key.startsWith('private:article:'))).toHaveLength(0);
    expect(entries).not.toHaveBeenCalled();
    expect(plugins.storage.keys('reading', 'private:article:')).toEqual(['private:article:' + id]);
  });
});
