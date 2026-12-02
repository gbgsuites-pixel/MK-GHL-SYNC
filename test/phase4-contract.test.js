const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Tests must not depend on the gitignored local config/clients.json (CI has
// none). Supply a minimal in-memory client config and an isolated schedule path.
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
process.env.SCHEDULE_CONFIG_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'mk-ghl-test-')),
  'schedule.json'
);
delete process.env.SCHEDULE_ENABLED;

const {
  encryptSecrets,
  decryptSecrets,
  safeManagedClient,
} = require('../src/security/clientSecrets');
const {
  normalizeCustomFields,
  customFieldMap,
} = require('../src/core/ghlAdmin');
const {
  PROTECTED_CUSTOM_FIELDS,
  compareProtectedFieldMapping,
  hasCompleteProtectedFieldMapping,
  missingProtectedFieldNames,
  inspectProtectedFieldSource,
} = require('../src/core/protectedFields');
const { buildCustomFieldsPayload } = require('../src/sync/ghlSync');
const config = require('../src/core/config');
const { _withSessionLock } = require('../src/sessions/sessionManager');
const cronScheduler = require('../src/scheduler/cron');

const originalEncryptionKey = process.env.CLIENT_SECRET_ENCRYPTION_KEY;

test.after(() => {
  if (originalEncryptionKey === undefined) delete process.env.CLIENT_SECRET_ENCRYPTION_KEY;
  else process.env.CLIENT_SECRET_ENCRYPTION_KEY = originalEncryptionKey;
});

test('managed client secrets round-trip without plaintext persistence', () => {
  process.env.CLIENT_SECRET_ENCRYPTION_KEY = 'phase4-test-encryption-key';
  const secrets = { password: 'fixture-password', ghlApiToken: 'fixture-token' };
  const encrypted = encryptSecrets(secrets);
  assert.ok(encrypted.startsWith('v1.'));
  assert.equal(encrypted.includes(secrets.password), false);
  assert.deepEqual(decryptSecrets(encrypted), secrets);
  assert.equal(safeManagedClient({ client_name: 'Fixture', consultant_num: 'Z02587' }).password, undefined);
});

test('custom-field normalization returns a stable name-to-ID map', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '../src/core/ghlAdmin.js'), 'utf8');
  assert.match(adminSource, /version: "v3", model: "contact"/);
  assert.match(adminSource, /version: "2021-07-28", model: "contact"/);
  assert.match(adminSource, /customFields\?model=\$\{variant\.model\}/);
  const fields = normalizeCustomFields({ customFields: [
    { id: 'field-career', name: '  Career   Level ' },
    { id: 'field-wholesale', name: 'Current Wholesale' },
  ] });
  assert.deepEqual(customFieldMap(fields), {
    'Career Level': 'field-career',
    'Current Wholesale': 'field-wholesale',
  });
});

test('custom-field normalization supports nested responses and field keys', () => {
  const fields = normalizeCustomFields({ data: { customFields: [
    { id: 'field-activity', fieldKey: 'contact.Activity Status', model: 'contact' },
  ] } });
  assert.deepEqual(customFieldMap(fields), { 'Activity Status': 'field-activity' });
});

test('onboarding can identify incomplete protected-field mappings before storage', () => {
  const incomplete = { 'Activity Status': 'field-activity' };
  assert.equal(hasCompleteProtectedFieldMapping(incomplete), false);
  assert.deepEqual(missingProtectedFieldNames(incomplete), PROTECTED_CUSTOM_FIELDS.slice(1));
});

test('managed client routes support GHL onboarding and permanent removal', () => {
  const routes = fs.readFileSync(path.join(__dirname, '../src/api/routes.js'), 'utf8');
  assert.match(routes, /fetchLocationCustomFields\(\s*input\.ghlApiToken/);
  assert.match(routes, /customFieldMap\(customFields\)/);
  assert.match(routes, /input\.ghlCustomFields = customFieldsMap/);
  assert.match(routes, /GHL_PROTECTED_FIELDS_MISSING/);
  assert.match(routes, /completeMappingFromSameLocation/);
  assert.match(routes, /router\.delete\("\/api\/v1\/clients\/\:id\/permanent"/);
  assert.match(routes, /supabase\.deleteManagedClient\(req\.params\.id\)/);
});

test('protected fields block mapping drift and detect an interrupted source field', () => {
  const stored = Object.fromEntries(PROTECTED_CUSTOM_FIELDS.map((name) => [name, `stored-${name}`]));
  assert.equal(hasCompleteProtectedFieldMapping(stored), true);
  const live = { ...stored, 'Activity Status': 'live-activity-status' };
  const mapping = compareProtectedFieldMapping(stored, live);
  assert.equal(mapping.ok, false);
  assert.equal(mapping.changedIds[0].fieldName, 'Activity Status');

  const contacts = PROTECTED_CUSTOM_FIELDS.map((fieldName) => ({ customFields: { [fieldName]: fieldName === 'Current Wholesale' ? undefined : 'current' } }));
  // Mid-month: an emptied sales field is still treated as an interruption.
  const source = inspectProtectedFieldSource(contacts, {
    protectedFields: { 'Current Wholesale': { providedCount: 5 } },
  }, { now: new Date('2026-12-16T12:00:00Z') });
  assert.equal(source.ok, false);
  assert.match(source.alerts[0], /Current Wholesale/);
});

test('month start: emptied sales fields warn instead of blocking', () => {
  const { MONTHLY_SALES_FIELDS } = require('../src/core/protectedFields');
  const contacts = [{ customFields: { 'Career Level': 'Ruby', 'Activity Status': 'Active', 'Client Last Order': '2026-11-20' } }];
  const previous = { protectedFields: Object.fromEntries(MONTHLY_SALES_FIELDS.map((f) => [f, { providedCount: 19 }])) };

  // 00:30 on Dec 1 in Chicago is 06:30 UTC on Dec 2: the nightly run that blocked.
  const firstNight = inspectProtectedFieldSource(contacts, previous, { now: new Date('2026-12-02T06:30:00Z') });
  assert.equal(firstNight.ok, true);
  assert.deepEqual(firstNight.alerts, []);
  assert.equal(firstNight.warnings.length, 1);
  assert.match(firstNight.warnings[0], /New month: Current Wholesale/);
  assert.match(firstNight.warnings[0], /Reset to \$0 wholesale/);
  assert.equal(firstNight.protectedFields['Current Wholesale'].monthStartReset, true);
  assert.equal(firstNight.protectedFields['Current Wholesale'].interrupted, false);

  // Day 6 in Chicago: outside the grace window, so it blocks again.
  const later = inspectProtectedFieldSource(contacts, previous, { now: new Date('2026-12-06T18:00:00Z') });
  assert.equal(later.ok, false);
  assert.equal(later.alerts.length, MONTHLY_SALES_FIELDS.length);
});

test('month start never exempts non-sales protected fields', () => {
  const contacts = [{ customFields: { 'Current Wholesale': '120' } }];
  const source = inspectProtectedFieldSource(contacts, {
    protectedFields: { 'Career Level': { providedCount: 64 } },
  }, { now: new Date('2026-12-02T06:30:00Z') });
  assert.equal(source.ok, false);
  assert.match(source.alerts[0], /Career Level/);
});

test('managed client hydration accepts serialized JSONB values', () => {
  const { parseJsonObject } = require('../src/security/clientSecrets');
  assert.deepEqual(parseJsonObject('{"Activity Status":"field-activity"}'), {
    'Activity Status': 'field-activity',
  });
});

test('GHL payload keeps only mapped non-empty custom fields', () => {
  const payload = buildCustomFieldsPayload({
    customFields: {
      'Career Level': 'Ruby',
      'Current Wholesale': '',
      'Unknown Field': 'do-not-send',
    },
  }, {
    'Career Level': 'field-career',
    'Current Wholesale': 'field-wholesale',
  });
  assert.deepEqual(payload, [{ id: 'field-career', field_value: 'Ruby' }]);
});

test('active-client selection excludes paused and disconnected records', () => {
  config.setManagedClients([
    { id: 'active', consultantNum: 'A1', status: 'active' },
    { id: 'paused', consultantNum: 'B1', status: 'paused' },
    { id: 'disconnected', consultantNum: 'C1', status: 'disconnected' },
  ]);
  assert.deepEqual(config.getActiveClients().map(client => client.id), ['active']);
});

test('blocked clients are appended to execution state once', () => {
  const orchestrator = fs.readFileSync(path.join(__dirname, '../src/scheduler/orchestrator.js'), 'utf8');
  assert.equal((orchestrator.match(/currentExecution\.clients\.push\(clientEntry\)/g) || []).length, 1);
  assert.equal((orchestrator.match(/results\.push\(clientEntry\)/g) || []).length, 1);
});

test('same-consultant session operations are serialized', async () => {
  const events = [];
  const first = _withSessionLock('Z02587', async () => {
    events.push('first:start');
    await new Promise(resolve => setTimeout(resolve, 20));
    events.push('first:end');
    return 'first';
  });
  const second = _withSessionLock('Z02587', async () => {
    events.push('second:start');
    events.push('second:end');
    return 'second';
  });
  assert.equal(await first, 'first');
  assert.equal(await second, 'second');
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('cron start is idempotent for the configured schedule', () => {
  cronScheduler.stopCron();
  cronScheduler.startCron();
  const first = cronScheduler.getActiveSchedule();
  cronScheduler.startCron();
  const second = cronScheduler.getActiveSchedule();
  assert.deepEqual(second, first);
  cronScheduler.stopCron();
  assert.equal(cronScheduler.isRunning(), false);
});

test('schedule defaults to enabled when nothing has been persisted', () => {
  config.setDurableSchedule(null);
  const schedule = config.getScheduleConfig();
  assert.equal(schedule.enabled, true);
  assert.equal(schedule.cron, '30 0 * * *');
  assert.equal(schedule.timezone, 'America/Chicago');
});

test('durable schedule overrides defaults and survives a lost local file', async () => {
  const saved = [];
  config.setDurableScheduleStore({ save: async (value) => { saved.push(value); } });
  try {
    const next = await config.persistSchedule({ enabled: false, cron: '0 6 * * *' });
    assert.equal(next.enabled, false);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], next);

    // Simulate a Render restart: local file gone, durable value reloaded.
    fs.rmSync(process.env.SCHEDULE_CONFIG_PATH, { force: true });
    config.setDurableSchedule(saved[0]);
    assert.equal(config.getScheduleConfig().enabled, false);
    assert.equal(config.getScheduleConfig().cron, '0 6 * * *');
  } finally {
    config.setDurableScheduleStore(null);
    config.setDurableSchedule(null);
  }
});

test('a failed durable save is surfaced instead of reported as saved', async () => {
  config.setDurableScheduleStore({ save: async () => { throw new Error('settings table missing'); } });
  try {
    await assert.rejects(config.persistSchedule({ enabled: true }), /settings table missing/);
  } finally {
    config.setDurableScheduleStore(null);
  }
});

test('blocked sync keeps the previous protected-field baseline', async () => {
  const supabase = require('../src/core/supabase');
  const { _persistManagedClientSyncResult } = require('../src/scheduler/orchestrator');
  const original = supabase.updateManagedClient;
  const writes = [];
  supabase.updateManagedClient = async (id, patch) => { writes.push(patch); return {}; };
  try {
    const baseline = { 'Career Level': { providedCount: 40 } };
    const client = { id: 'c1', clientName: 'C', lastSyncStats: { protectedFields: baseline } };

    await _persistManagedClientSyncResult(client, 'blocked', {
      message: 'Mary Kay login failed', stats: { blocked: true, errorCode: 'MK_SITE_UNAVAILABLE' },
    });
    assert.deepEqual(writes[0].lastSyncStats.protectedFields, baseline);
    assert.equal(writes[0].lastSyncStats.errorCode, 'MK_SITE_UNAVAILABLE');
    // The cached client object is refreshed in place.
    assert.equal(client.lastSyncStatus, 'blocked');

    const fresh = { 'Career Level': { providedCount: 42 } };
    await _persistManagedClientSyncResult(client, 'completed', {
      stats: { protectedFieldStats: fresh },
    });
    assert.deepEqual(writes[1].lastSyncStats.protectedFields, fresh);
  } finally {
    supabase.updateManagedClient = original;
  }
});

test('country values are converted to ISO codes GHL accepts', () => {
  const { normalizeCountry } = require('../src/utils/dataHelpers');
  assert.equal(normalizeCountry('USA'), 'US');
  assert.equal(normalizeCountry('United States'), 'US');
  assert.equal(normalizeCountry('united states of america'), 'US');
  assert.equal(normalizeCountry('us'), 'US');
  assert.equal(normalizeCountry('Canada'), 'CA');
  assert.equal(normalizeCountry('Puerto Rico'), 'PR');
  assert.equal(normalizeCountry('Not A Country'), '');
  assert.equal(normalizeCountry(''), '');
});

test('GHL requests retry timeouts and 5xx but not client errors', async () => {
  process.env.GHL_RETRY_DELAY_MS = '1';
  const { _requestWithRetry } = require('../src/sync/ghlSync');

  let calls = 0;
  const recovered = await _requestWithRetry(async () => {
    calls++;
    if (calls === 1) throw new Error('timeout of 30000ms exceeded');
    if (calls === 2) return { status: 503, headers: {} };
    return { status: 200, headers: {} };
  });
  assert.equal(recovered.response.status, 200);
  assert.equal(recovered.attempts, 3);

  calls = 0;
  const rejected = await _requestWithRetry(async () => { calls++; return { status: 422, headers: {} }; });
  assert.equal(rejected.response.status, 422);
  assert.equal(calls, 1);
});

test('field names match across emoji, case and spacing; plain names win', () => {
  const { fieldIdMap, resolveFieldId } = require('../src/core/protectedFields');
  const map = fieldIdMap({
    'Needed for Emerald 🔒': 'from-decorated',
    'Needed for Emerald': 'from-plain',
    'Career  Level 🔒': 'career-id',
  });
  assert.equal(map['needed for emerald'], 'from-plain');
  assert.equal(resolveFieldId({ 'Career Level 🔒': 'career-id' }, 'Career Level'), 'career-id');

  // A stored decorated name that differs from the live plain ID is detected.
  const check = compareProtectedFieldMapping(
    Object.fromEntries(PROTECTED_CUSTOM_FIELDS.map((name) => [`${name} 🔒`, `id-${name}`])),
    Object.fromEntries(PROTECTED_CUSTOM_FIELDS.map((name) => [name, `id-${name}`]))
  );
  assert.equal(check.ok, true);

  const payload = buildCustomFieldsPayload(
    { customFields: { 'Career Level': 'Ruby' } },
    { 'Career Level 🔒': 'career-id' }
  );
  assert.deepEqual(payload, [{ id: 'career-id', field_value: 'Ruby' }]);
});

test('consultants without orders this month start at $0 and full Star goals', () => {
  const { applyMonthlySalesDefaults, STAR_TIER_TARGETS } = require('../src/core/protectedFields');
  const contacts = [
    { tags: ['Consultant'], customFields: { 'Career Level': 'Ruby', 'Current Wholesale': '', 'Needed for Sapphire': '' } },
    { tags: ['Consultant'], customFields: { 'Current Wholesale': 650, 'Needed for Sapphire': 1150, 'Needed for Ruby': 1750, 'Needed for Diamond': 2350, 'Needed for Emerald': 2950, 'Needed for Pearl': 4150 } },
    { tags: ['Client'], customFields: { 'Client Last Order': '11/20/2026', 'Current Wholesale': '' } },
  ];

  assert.equal(applyMonthlySalesDefaults(contacts), 1);

  const fresh = contacts[0].customFields;
  assert.equal(fresh['Current Wholesale'], 0);
  for (const [field, target] of Object.entries(STAR_TIER_TARGETS)) assert.equal(fresh[field], target);
  assert.equal(fresh['Needed for Sapphire'], 1800);
  assert.equal(fresh['Needed for Pearl'], 4800);

  // Consultants with orders keep Mary Kay's numbers; customers get no sales fields.
  assert.equal(contacts[1].customFields['Current Wholesale'], 650);
  assert.equal(contacts[1].customFields['Needed for Sapphire'], 1150);
  assert.equal(contacts[2].customFields['Current Wholesale'], '');
  assert.equal(contacts[2].customFields['Needed for Sapphire'], undefined);

  // 0 is sent to GHL, not skipped as empty.
  const { buildCustomFieldsPayload } = require('../src/sync/ghlSync');
  if (typeof buildCustomFieldsPayload === 'function') {
    const payload = buildCustomFieldsPayload(contacts[0], { 'Current Wholesale': 'cw', 'Needed for Sapphire': 'ns' });
    assert.deepEqual(payload.find((p) => p.id === 'cw'), { id: 'cw', field_value: '0' });
    assert.deepEqual(payload.find((p) => p.id === 'ns'), { id: 'ns', field_value: '1800' });
  }
});
