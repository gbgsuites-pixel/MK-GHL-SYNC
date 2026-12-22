const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

process.env.CLIENTS_CONFIG_JSON = JSON.stringify({
  clients: [{
    clientName: 'Test Client',
    consultantNum: 'T00001',
    password: 'test-password',
    ghlApiToken: 'test-token',
    ghlLocationId: 'test-location',
    ghlCustomFields: {},
  }],
  _serverConfig: {},
});
process.env.SCHEDULE_CONFIG_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mk-ghl-app-')), 'schedule.json');
process.env.API_SECRET_KEY = 'test-admin-key';
process.env.APP_SESSION_SECRET = 'test-session-secret';
process.env.ADMIN_LOCATION_ID = 'ADMIN_LOC';
delete process.env.SCHEDULE_ENABLED;

const { decryptUserData, encryptUserData } = require('../src/ghlApp/sso');
const { issueAppSession, verifyAppSession, viewForLocation } = require('../src/ghlApp/appSession');
const webhooks = require('../src/ghlApp/webhooks');
const oauth = require('../src/ghlApp/oauth');
const syncQueue = require('../src/scheduler/syncQueue');
const { contactProblem, syncProblem } = require('../src/ghlApp/friendly');
const { _waitUntilIdle } = require('../src/scheduler/cron');

test('GHL user data decrypts with the shared secret only', () => {
  const user = { userId: 'u1', companyId: 'c1', role: 'admin', activeLocation: 'LOC123', userName: 'Pat' };
  const encrypted = encryptUserData(user, 'shared-secret');
  assert.deepEqual(decryptUserData(encrypted, 'shared-secret'), user);
  assert.throws(() => decryptUserData(encrypted, 'wrong-secret'), { code: 'SSO_INVALID' });
  assert.throws(() => decryptUserData('not-encrypted-data-at-all', 'shared-secret'), { code: 'SSO_INVALID' });
  assert.throws(() => decryptUserData(encrypted, ''), { code: 'SSO_NOT_CONFIGURED' });
});

test('app sessions are bound to a location and cannot be altered', () => {
  const session = issueAppSession({ locationId: 'LOC123', userId: 'u1', view: 'client' });
  const payload = verifyAppSession(session.token);
  assert.equal(payload.loc, 'LOC123');
  assert.equal(payload.view, 'client');

  // Swapping in another location breaks the signature.
  const [body, sig] = session.token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), loc: 'OTHER', view: 'admin' })).toString('base64url');
  assert.equal(verifyAppSession(`${forged}.${sig}`), null);

  // Expired after two hours.
  assert.equal(verifyAppSession(session.token, Date.now() + 3 * 60 * 60 * 1000), null);
  assert.equal(viewForLocation('ADMIN_LOC'), 'admin');
  assert.equal(viewForLocation('LOC123'), 'client');
});

test('webhook signatures are checked against the GHL Ed25519 key', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const body = Buffer.from(JSON.stringify({ type: 'INSTALL', locationId: 'LOC1' }));
  const signature = crypto.sign(null, body, privateKey).toString('base64');
  const kid = 'abcdEFGH1234_-xy';
  const noLookup = async () => null;

  // Key looked up by key ID
  assert.equal(await webhooks.verifySignature(body, signature, kid, { keys: [], fetchKey: async (k) => (k === kid ? pem : null) }), true);
  // Known key, no key ID
  assert.equal(await webhooks.verifySignature(body, signature, undefined, { keys: [pem], fetchKey: noLookup }), true);
  // Lookup fails: falls back to known keys
  assert.equal(await webhooks.verifySignature(body, signature, kid, { keys: [pem], fetchKey: async () => { throw new Error('down'); } }), true);
  // Tampered body, missing signature, unknown key
  assert.equal(await webhooks.verifySignature(Buffer.from('{"type":"UNINSTALL"}'), signature, kid, { keys: [pem], fetchKey: noLookup }), false);
  assert.equal(await webhooks.verifySignature(body, '', kid, { keys: [pem], fetchKey: noLookup }), false);
  assert.equal(await webhooks.verifySignature(body, signature, kid, { keys: [], fetchKey: noLookup }), false);
  // The built-in GHL key does not accept a signature from another key
  assert.equal(await webhooks.verifySignature(body, signature, undefined, { fetchKey: noLookup }), false);
});

test('tokens refresh shortly before they expire', () => {
  const soon = { tokenExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString() };
  const later = { tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() };
  assert.equal(oauth._needsRefresh(soon), true);
  assert.equal(oauth._needsRefresh(later), false);
});

test('Sync Now cooldown blocks repeat requests but not retries after a failure', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const recent = { status: 'completed', requestedAt: '2026-12-23T11:30:00Z' };
  assert.equal(syncQueue.cooldownUntil(recent, now, 60), '2026-12-23T12:30:00.000Z');
  assert.equal(syncQueue.cooldownUntil({ ...recent, status: 'failed' }, now, 60), null);
  assert.equal(syncQueue.cooldownUntil({ status: 'completed', requestedAt: '2026-12-23T10:00:00Z' }, now, 60), null);
});

function fakeQueueStore() {
  const items = [];
  let n = 0;
  return {
    items,
    async insertQueueItem({ clientId, locationId, source }) {
      const item = { id: `q${++n}`, clientId, locationId, source, status: 'queued', requestedAt: new Date(Date.now() + n).toISOString() };
      items.push(item);
      return item;
    },
    async updateQueueItem(id, patch) {
      const item = items.find(i => i.id === id);
      Object.assign(item, patch);
      return item;
    },
    async listQueueItems({ statuses = ['queued', 'running'] } = {}) {
      return items.filter(i => statuses.includes(i.status)).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
    },
    async latestQueueItemForClient(clientId) {
      return items.filter(i => i.clientId === clientId && i.status !== 'cancelled').sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))[0] || null;
    },
    async requeueInterrupted() {},
  };
}

test('Sync Now runs queued syncs one at a time and waits for a running sync', async () => {
  const store = fakeQueueStore();
  const clients = {
    a: { id: 'a', clientName: 'A', status: 'active', locationId: 'LA' },
    b: { id: 'b', clientName: 'B', status: 'active', locationId: 'LB' },
  };
  let busy = true; // the nightly sync is running
  let concurrent = 0;
  let maxConcurrent = 0;
  const ran = [];
  syncQueue._setDeps({
    store,
    getClientById: (id) => clients[id],
    isRunning: () => busy,
    runSync: async (client) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise(r => setTimeout(r, 5));
      concurrent--;
      ran.push(client.id);
      return { results: [{ status: client.id === 'b' ? 'blocked' : 'completed', error: 'Mary Kay login failed' }] };
    },
  });

  const first = await syncQueue.enqueue(clients.a);
  const second = await syncQueue.enqueue(clients.b);
  assert.equal(first.item.status, 'queued');
  assert.equal(second.position, 3, 'behind the running nightly sync and client A');
  assert.deepEqual(ran, [], 'nothing runs while another sync is running');

  // A second click while waiting returns the same request.
  const again = await syncQueue.enqueue(clients.a);
  assert.equal(again.item.id, first.item.id);
  assert.equal(store.items.length, 2);

  busy = false;
  await syncQueue._work();
  assert.deepEqual(ran, ['a', 'b']);
  assert.equal(maxConcurrent, 1);
  assert.equal(store.items[0].status, 'completed');
  assert.equal(store.items[1].status, 'failed');

  // A completed sync starts the cooldown for client requests.
  await assert.rejects(syncQueue.enqueue(clients.a), { code: 'SYNC_NOW_COOLDOWN' });
  // A client without a working login cannot queue.
  await assert.rejects(syncQueue.enqueue({ ...clients.b, status: 'invalid' }), { code: 'CLIENT_NOT_ACTIVE' });
});

test('nightly sync waits for a running Sync Now instead of skipping', async () => {
  let checks = 0;
  const waited = await _waitUntilIdle(() => ++checks < 3, 1, 1000);
  assert.ok(waited >= 0);
  assert.equal(checks, 3);
});

test('client page messages are in plain words', () => {
  assert.match(contactProblem({ firstName: 'Ann', lastName: 'Lee', error: 'email must be an email' }).reason, /email address is not valid/);
  assert.equal(syncProblem('MK_LOGIN_REJECTED').kind, 'login');
  assert.equal(syncProblem('MK_SITE_UNAVAILABLE').kind, 'site');
});

test('connection state: missing login, failed login, fixed login', () => {
  const { _connectionState: state } = require('../src/api/appRoutes');
  assert.equal(state(null), 'not_connected');
  assert.equal(state({ status: 'active', lastSyncStatus: 'completed' }), 'connected');
  const failed = { status: 'active', lastSyncStatus: 'blocked', lastSyncAt: '2026-12-02T06:30:00Z', lastSyncStats: { errorCode: 'MK_LOGIN_REJECTED' } };
  assert.equal(state(failed), 'login_failed');
  assert.equal(state({ ...failed, lastValidationAt: '2026-12-02T09:00:00Z' }), 'connected');
  assert.equal(state({ status: 'invalid', validationErrorCode: 'MK_LOGIN_REJECTED' }), 'login_failed');
});

function request(server, method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body)); else req.end();
  });
}

test('admin endpoints accept the GHL admin view but not a client view', async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/', require('../src/api/routes'));
  app.use('/', require('../src/api/appRoutes'));
  const server = app.listen(0);
  try {
    const admin = issueAppSession({ locationId: 'ADMIN_LOC', view: 'admin' }).token;
    const client = issueAppSession({ locationId: 'LOC123', view: 'client' }).token;
    assert.equal((await request(server, 'GET', '/api/config/schedule', { Authorization: `Bearer ${admin}` })).status, 200);
    assert.equal((await request(server, 'GET', '/api/config/schedule', { Authorization: `Bearer ${client}` })).status, 401);
    assert.equal((await request(server, 'GET', '/api/config/schedule', { 'x-api-key': 'test-admin-key' })).status, 200);

    // Client page API needs a session; with one, an unknown location is "not connected".
    assert.equal((await request(server, 'GET', '/api/app/status')).status, 401);
    const status = await request(server, 'GET', '/api/app/status', { Authorization: `Bearer ${client}` });
    assert.equal(status.status, 200);
    assert.equal(status.body.connection, 'not_connected');
    assert.equal(status.body.view, 'client');

    // Session exchange refuses data not encrypted with the app secret.
    process.env.GHL_APP_SHARED_SECRET = 'shared-secret';
    const bad = await request(server, 'POST', '/api/app/session', { 'Content-Type': 'application/json' }, { encryptedData: encryptUserData({ activeLocation: 'X' }, 'other') });
    assert.equal(bad.status, 401);
    const good = await request(server, 'POST', '/api/app/session', { 'Content-Type': 'application/json' }, { encryptedData: encryptUserData({ activeLocation: 'ADMIN_LOC', userId: 'u' }, 'shared-secret') });
    assert.equal(good.status, 200);
    assert.equal(good.body.view, 'admin');
  } finally {
    server.close();
  }
});

test('client page shows live progress of its own sync', () => {
  const { _liveProgress: live } = require('../src/api/appRoutes');
  const progress = require('../src/scheduler/progress');
  const me = { clientName: 'Pat' };
  assert.equal(live(me, null), null, 'no run going');
  assert.equal(live(me, { status: 'completed', clients: [] }), null, 'run finished');

  progress.startExecution(3);
  progress.updatePhase('Sonya', 'fetching_data', {});
  let state = progress.getProgressStream();
  assert.equal(state.status, 'running', 'run status survives the first client starting');
  assert.equal(state.totalClients, 3);
  assert.deepEqual(live(me, state), { stage: 'waiting', accountsDone: 0, accountsTotal: 3, startedAt: state.startTime });

  progress.completeClient('Sonya', {}, { errors: [] });
  progress.updatePhase('Pat', 'fetching_data', {});
  state = progress.getProgressStream();
  assert.equal(state.clients.length, 2, 'earlier clients are kept');
  assert.equal(live(me, state).stage, 'fetching');
  assert.equal(live(me, state).accountsDone, 1);

  progress.updatePhase('Pat', 'data_fetched', { totalContacts: 200, consultants: 40, customers: 160 });
  assert.equal(live(me, progress.getProgressStream()).stage, 'preparing');
  assert.equal(live(me, progress.getProgressStream()).remaining, 200);

  progress.updatePhase('Pat', 'ghl_sync', {});
  progress.updateGhlProgress('Pat', 100, 200, 95, 3, 2);
  const sending = live(me, progress.getProgressStream());
  assert.equal(sending.stage, 'sending');
  assert.equal(sending.done, 100);
  assert.equal(sending.remaining, 100);
  assert.equal(sending.synced, 95);
  assert.equal(sending.skipped, 3);
  assert.equal(sending.failed, 2);
  assert.equal(sending.percentage, 50);
  assert.deepEqual(sending.found, { consultants: 40, customers: 160 });

  progress.completeClient('Pat', {}, { errors: [] });
  assert.equal(live(me, progress.getProgressStream()), null, 'finished: page shows the last sync instead');
  progress.completeExecution({ status: 'completed' });
});
