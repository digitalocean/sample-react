const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createWebhookDelivery } = require('./webhook-delivery.cjs');
const { createSendsService, normalizeGame, chooseMarkets, editDraft, gameKey, teamPrefix, telegramText } = require('./sends.cjs');
const { marketGroups, allMarkets } = require('../src/features/bets/markets');
const env = { LOL_DO_DB_HOST: 'db.example', LOL_DO_DB_USER: 'reader', LOL_DO_DB_PASSWORD: 'test-only', LOL_DO_DB_NAME: 'defaultdb' };
const game = { sport: 'lol', match_id: '11', game_id: '101', team_a: 'Alpha', team_b: 'Bravo', league: 'LCK', begin_at: '2026-11-05 19:00:00', series_format: 'BO3', xgb_map1: -150, bo3_price: -184, bo5_price: -215, a_adc: 'ADC', publishedAt: '2026-11-04 12:00:00' };

function database() {
  const rows = new Map();
  const reservations = new Map();
  let schemaCount = 0;
  const pool = {
    async query(sql) {
      if (sql.startsWith('CREATE')) { schemaCount++; return []; }
      return [[...rows.values()].map(row => ({ ...row }))];
    },
    async execute(sql, params) {
      if (sql.includes('hub_send_ids')) {
        if (sql.includes('LEFT JOIN hub_send_drafts')) return [[...reservations].filter(([betId]) => params.includes(betId)).map(([bet_id, draft_id]) => ({
          bet_id, draft_id, payload: [...rows.values()].find(row => row.id === draft_id)?.payload ?? null,
        }))];
        if (sql.startsWith('SELECT')) return [[...reservations].filter(([, id]) => id === params[0]).map(([bet_id]) => ({ bet_id }))];
        if (reservations.has(params[0]) || [...reservations.values()].includes(params[1])) throw Object.assign(new Error('Duplicate ID'), { code: 'ER_DUP_ENTRY' });
        reservations.set(params[0], params[1]);
        return [{}];
      }
      if (sql.startsWith('INSERT')) {
        const [id, key, payload] = params;
        if (!rows.has(key)) rows.set(key, { id, key, payload, revision: 1 });
        return [{}];
      }
      if (sql.startsWith('SELECT')) {
        const row = sql.includes('game_key') ? rows.get(params[0]) : [...rows.values()].find(item => item.id === params[0]);
        return [[...(row ? [{ ...row }] : [])]];
      }
      if (sql.startsWith('UPDATE')) {
        const [payload, id] = params;
        const row = sql.includes('WHERE game_key') ? rows.get(id) : [...rows.values()].find(item => item.id === id);
        row.payload = payload;
        if (sql.includes('revision = revision + 1')) row.revision++;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('DELETE')) {
        const row = [...rows.values()].find(item => item.id === params[0] && item.revision === params[1]);
        if (row) rows.delete(row.key);
        return [{ affectedRows: row ? 1 : 0 }];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    async getConnection() { return { execute: pool.execute, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} }; },
  };
  return { pool, rows, reservations, get schemaCount() { return schemaCount; } };
}

test('Eastern scheduling handles winter, summer, invalid dates, and daylight saving transitions', () => {
  const { easternInstant } = require('../src/features/bets/scheduleTime');
  assert.equal(easternInstant('2026-12-11T17:00'), '2026-12-11T22:00:00.000Z');
  assert.equal(easternInstant('2026-07-11T17:30'), '2026-07-11T21:30:00.000Z');
  for (const value of ['2026-03-08T02:30', '2026-02-30T17:00', '2026-12-11T25:00', '']) assert.throws(() => easternInstant(value));
  assert.throws(() => easternInstant('2026-11-01T01:30'), /twice/);
});

function scheduledSetup() {
  const db = database(); let id = 0;
  let time = new Date('2026-12-11T20:00:00Z');
  const partners = [{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }, { id: 'alex', name: 'Alex', telegramChannel: '-100456' }];
  const groups = [{ id: 'early', name: 'Early', partnerIds: ['sam'] }, { id: 'late', name: 'Late', partnerIds: ['alex'] }];
  const sent = [];
  const telegram = { async sendMessage(message) { sent.push(message); return { message: { messageId: sent.length, chatId: message.chatId } }; } };
  const options = { env, createPool: () => db.pool, makeId: () => `id-${++id}`, now: () => time,
    partnersService: { list: async () => partners }, sendGroupsService: { list: async () => groups } };
  return { db, options, partners, groups, sent, telegram, service: createSendsService(options), at(value) { time = new Date(value); } };
}

test('batch scheduling freezes all selected bets for one group and time and delivers after restart', async () => {
  const setup = scheduledSetup(); const { service, telegram } = setup;
  const manual = await service.add({ manualText: 'Chiefs -3.5 at -110' });
  const model = await service.add({ game, marketIds: ['a:ml'] });
  const untouched = await service.add({ manualText: 'Leave this bet alone' });
  const input = { groupId: 'early', scheduledLocal: '2026-12-11T17:00', drafts: [
    { ...manual, manualText: 'Chiefs -3.5 at -105', notes: 'Manual edit' },
    { ...model, markets: model.markets.map(market => ({ ...market, playTo: '-120' })), notes: 'Model edit' },
  ] };
  const drafts = await service.scheduleBatch(input, telegram);
  assert.equal(drafts.length, 2);
  assert.equal(new Set(drafts.map(draft => draft.schedules[0].batchId)).size, 1);
  assert.ok(drafts[0].schedules[0].batchId);
  for (const draft of drafts) {
    assert.equal(draft.revision, 2);
    assert.equal(draft.schedules[0].scheduledAt, '2026-12-11T22:00:00.000Z');
    assert.deepEqual(draft.schedules[0].snapshot.recipients.map(partner => partner.id), ['sam']);
  }
  assert.equal((await service.list()).find(draft => draft.id === untouched.id).revision, 1);
  assert.equal(setup.sent.length, 0);
  const queuedManual = drafts.find(draft => draft.id === manual.id);
  await service.update(manual.id, { ...queuedManual, manualText: 'Changed after scheduling' });
  setup.groups[0].partnerIds = ['alex'];
  const restarted = createSendsService(setup.options);
  setup.at('2026-12-11T21:59:59Z'); await restarted.processDue(telegram);
  assert.equal(setup.sent.length, 0);
  setup.at('2026-12-11T22:00:00Z'); await restarted.processDue(telegram); await restarted.processDue(telegram);
  assert.equal(setup.sent.length, 2);
  assert.ok(setup.sent.every(message => message.chatId === '-100123'));
  assert.ok(setup.sent.some(message => message.text.includes('Chiefs -3.5 at -105')));
  assert.ok(setup.sent.some(message => message.text.includes('Alpha ML · Play to -120')));
  assert.ok(setup.sent.every(message => !message.text.includes('Changed after scheduling')));
  for (const draft of (await service.list()).filter(draft => draft.id !== untouched.id)) assert.equal(draft.schedules[0].status, 'sent');
});

test('a bad selection, stale bet, incomplete bet, duplicate schedule, or changed group queues none of a batch', async () => {
  const setup = scheduledSetup(); const { service, telegram } = setup;
  setup.groups[0].revision = 1;
  const first = await service.add({ manualText: 'First bet -110' });
  const second = await service.add({ game, marketIds: ['a:ml'] });
  const complete = { ...second, markets: second.markets.map(market => ({ ...market, playTo: '-110' })) };
  const input = { groupId: 'early', groupRevision: 1, scheduledLocal: '2026-12-11T17:00', drafts: [first, complete] };
  const before = await service.list();
  for (const override of [
    { drafts: [] }, { drafts: [first, first] }, { drafts: Array(101).fill(first) }, { drafts: [null] },
    { groupId: '' }, { groupId: 'missing' }, { groupRevision: 0 },
    { scheduledLocal: '2026-12-11T14:00' }, { drafts: [first, second] },
    { drafts: [first, { ...complete, revision: 0 }] }, { drafts: [first, { ...complete, id: 'missing' }] },
  ]) {
    await assert.rejects(service.scheduleBatch({ ...input, ...override }, telegram), error => [400, 404, 409].includes(error.status));
    assert.deepEqual(await service.list(), before);
  }
  await assert.rejects(service.scheduleBatch(input, null), /Configure the Telegram bot/);
  const scheduledSecond = await service.schedule(second.id, { ...complete, ...input }, telegram);
  const beforeDuplicate = await service.list();
  await assert.rejects(service.scheduleBatch({ ...input, drafts: [first, scheduledSecond] }, telegram), /already scheduled/);
  assert.deepEqual(await service.list(), beforeDuplicate);
  const scheduled = await service.scheduleBatch({ ...input, scheduledLocal: '2026-12-11T17:30', drafts: [first, scheduledSecond] }, telegram);
  assert.equal(scheduled.length, 2);
  assert.equal(setup.sent.length, 0);
});

test('a database write failure rolls back every schedule in the batch', async () => {
  const setup = scheduledSetup(); const { service, telegram, db } = setup;
  const first = await service.add({ manualText: 'First bet -110' });
  const second = await service.add({ manualText: 'Second bet -110' });
  const before = await service.list();
  const originalConnection = db.pool.getConnection;
  let writes = 0, rolledBack = false, released = false;
  db.pool.getConnection = async () => {
    const connection = await originalConnection();
    const snapshot = [...db.rows.entries()].map(([key, value]) => [key, { ...value }]);
    return { ...connection,
      async execute(sql, params) {
        if (sql.startsWith('UPDATE') && ++writes === 2) throw new Error('Database write failed');
        return connection.execute(sql, params);
      },
      async rollback() { rolledBack = true; db.rows.clear(); for (const [key, value] of snapshot) db.rows.set(key, value); },
      release() { released = true; },
    };
  };
  await assert.rejects(service.scheduleBatch({ groupId: 'early', scheduledLocal: '2026-12-11T17:00', drafts: [first, second] }, telegram), /Database write failed/);
  assert.equal(writes, 2);
  assert.equal(rolledBack, true);
  assert.equal(released, true);
  assert.deepEqual(await service.list(), before);
  assert.equal(setup.sent.length, 0);
});

test('two groups send at separate Eastern times after restart and retain frozen content and reply attribution', async () => {
  const setup = scheduledSetup(); const { telegram, service, sent, groups } = setup;
  let draft = await service.add({ manualText: 'Original bet -110' });
  draft = await service.schedule(draft.id, { ...draft, groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram);
  draft = await service.schedule(draft.id, { ...draft, groupId: 'late', scheduledLocal: '2026-12-11T17:30' }, telegram);
  assert.equal(draft.schedules.length, 2);
  draft = await service.update(draft.id, { ...draft, manualText: 'Changed later -105', notes: 'Unscheduled note' });
  groups[0].partnerIds = ['alex']; // Later group edits cannot redirect the queue.
  const restarted = createSendsService(setup.options);
  setup.at('2026-12-11T21:59:59Z'); await restarted.processDue(telegram); assert.equal(sent.length, 0);
  setup.at('2026-12-11T22:00:00Z'); await restarted.processDue(telegram);
  assert.equal(sent.length, 1); assert.equal(sent[0].chatId, '-100123'); assert.match(sent[0].text, /Original bet/);
  assert.doesNotMatch(sent[0].text, /Changed later|Unscheduled note/);
  setup.at('2026-12-11T22:30:00Z'); await restarted.processDue(telegram); await restarted.processDue(telegram);
  assert.equal(sent.length, 2); assert.equal(sent[1].chatId, '-100456');
  const [saved] = await restarted.list();
  assert.deepEqual(saved.schedules.map(item => item.status), ['sent', 'sent']);
  assert.equal(saved.manualText, 'Changed later -105');
  const [context] = await restarted.findByBetIds([draft.betId]);
  assert.deepEqual(new Set(context.context.recipients.map(partner => partner.id)), new Set(['sam', 'alex']));
});

test('scheduled market snapshots still send when their markets are removed from the editable card', async () => {
  const setup = scheduledSetup(); const { service, telegram } = setup;
  let draft = await service.add({ game, marketIds: ['a:ml', 'b:map:1'] });
  draft = await service.schedule(draft.id, { ...draft, markets: draft.markets.map(market => ({ ...market, playTo: '-110' })), groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram);
  await service.update(draft.id, { ...draft, markets: [draft.markets[1]] });
  setup.at('2026-12-11T22:00:00Z'); await service.processDue(telegram);
  assert.match(setup.sent[0].text, /Alpha ML/);
  assert.equal((await service.list())[0].markets.length, 1);
});

test('scheduling rejects stale/past/incomplete sends, prevents deletion and duplicates, and cancellation survives restart', async () => {
  const setup = scheduledSetup(); const { service, telegram } = setup;
  const original = await service.add({ manualText: 'Bet -110' });
  for (const input of [{ ...original, scheduledLocal: '2026-12-11T14:00', groupId: 'early' },
    { ...original, scheduledLocal: '2026-12-11T17:00' },
    { ...original, scheduledLocal: '2026-12-11T17:00', groupId: 'missing' }]) await assert.rejects(service.schedule(original.id, input, telegram), { status: 400 });
  let draft = await service.schedule(original.id, { ...original, groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram);
  await assert.rejects(service.schedule(original.id, { ...original, groupId: 'late', scheduledLocal: '2026-12-11T17:30' }, telegram), { status: 409 });
  await assert.rejects(service.schedule(draft.id, { ...draft, groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram), /already scheduled/);
  await assert.rejects(service.remove(draft.id, draft.revision), /Cancel pending/);
  await assert.rejects(service.cancelSchedule(draft.id, { revision: 1, scheduleId: draft.schedules[0].id }), { status: 409 });
  draft = await service.cancelSchedule(draft.id, { revision: draft.revision, scheduleId: draft.schedules[0].id });
  setup.at('2026-12-12T00:00:00Z'); await createSendsService(setup.options).processDue(telegram);
  assert.equal(setup.sent.length, 0);
  await service.remove(draft.id, draft.revision);
});

test('scheduled failures are visible and overlapping groups skip confirmed or uncertain deliveries', async () => {
  const setup = scheduledSetup(); const { service } = setup;
  setup.groups[1].partnerIds = ['sam', 'alex'];
  let calls = 0;
  const telegram = { async sendMessage() { calls++; throw Object.assign(new Error('Timed out'), { deliveryUncertain: true }); } };
  let draft = await service.add({ manualText: 'Bet -110' });
  draft = await service.schedule(draft.id, { ...draft, groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram);
  await service.schedule(draft.id, { ...draft, groupId: 'late', scheduledLocal: '2026-12-11T17:30' }, telegram);
  setup.at('2026-12-11T22:00:00Z'); await service.processDue(telegram);
  assert.equal((await service.list())[0].schedules[0].status, 'uncertain');
  setup.at('2026-12-11T22:30:00Z'); await service.processDue(telegram);
  assert.equal(calls, 2); // Sam is never retried by the later overlapping group.
  assert.equal((await service.list())[0].schedules[1].status, 'uncertain');
});

test('interrupted reservations recover conservatively and allow later groups to send', async () => {
  const setup = scheduledSetup(); const { service, telegram } = setup;
  let draft = await service.add({ manualText: 'Bet -110' });
  draft = await service.schedule(draft.id, { ...draft, groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram);
  draft = await service.schedule(draft.id, { ...draft, groupId: 'late', scheduledLocal: '2026-12-11T17:30' }, telegram);
  const row = [...setup.db.rows.values()][0];
  const snapshot = JSON.parse(row.payload);
  snapshot.schedules[0] = { ...snapshot.schedules[0], status: 'processing', startedAt: '2026-12-11T22:00:00Z', deliveryKeys: ['interrupted'] };
  snapshot.deliveries = [{ key: 'interrupted', name: 'Sam', channel: '-100123', status: 'sending' }];
  row.payload = JSON.stringify(snapshot);
  setup.at('2026-12-11T22:30:00Z'); await createSendsService(setup.options).processDue(telegram);
  const [saved] = await service.list();
  assert.equal(saved.schedules[0].status, 'uncertain');
  assert.equal(saved.deliveries[0].status, 'uncertain');
  assert.equal(saved.schedules[1].status, 'sent');
  assert.equal(setup.sent.length, 1); assert.equal(setup.sent[0].chatId, '-100456');
});

test('another worker cannot claim a scheduled send that has already reserved its deliveries', async () => {
  const setup = scheduledSetup(); const { service } = setup;
  let begin, finish, calls = 0;
  const started = new Promise(resolve => { begin = resolve; });
  const telegram = { async sendMessage() { calls++; begin(); await new Promise(resolve => { finish = resolve; }); return { message: { messageId: 1 } }; } };
  let draft = await service.add({ manualText: 'Bet -110' });
  draft = await service.schedule(draft.id, { ...draft, groupId: 'early', scheduledLocal: '2026-12-11T17:00' }, telegram);
  setup.at('2026-12-11T22:00:00Z');
  const running = service.processDue(telegram); await started;
  await createSendsService(setup.options).processDue(telegram);
  assert.equal(calls, 1);
  const [processing] = await service.list();
  await assert.rejects(service.cancelSchedule(draft.id, { revision: processing.revision, scheduleId: draft.schedules[0].id }), /already started/);
  finish(); await running;
  assert.equal((await service.list())[0].schedules[0].status, 'sent');
});

test('markets cover both teams and match totals while respecting format and missing model fairs', () => {
  const groups = marketGroups(game);
  assert.equal(groups.length, 3);
  assert.equal(allMarkets(game).length, 52);
  const get = id => allMarkets(game).find(market => market.id === id);
  assert.equal(get('b:ml').fair, 184);
  assert.equal(get('a:handicap:-1.5').available, true);
  assert.equal(get('a:handicap:-2.5').available, false);
  assert.equal(get('a:map:4').available, false);
  assert.equal(get('a:kills:over:3').needsLine, true);
  assert.equal(get('a:kills:over:3').fair, undefined);
  assert.equal(allMarkets({ ...game, series_format: 'BO1' }).find(market => market.id === 'match:maps:over').available, false);
  assert.equal(allMarkets({ ...game, series_format: 'BO5' }).find(market => market.id === 'a:handicap:-2.5').available, true);
});

test('incoming messages can resolve reserved IDs and retain their send context independently of draft deletion', async () => {
  const db = database();
  const service = createSendsService({ env, createPool: () => db.pool, makeId: () => 'draft', numberStart: () => 145 });
  const draft = await service.add({ game, marketIds: ['a:ml'] });
  const results = await service.findByBetIds(['ALP145', 'BAD999']);
  assert.equal(results.length, 1);
  assert.equal(results[0].betId, draft.betId);
  assert.equal(results[0].draftId, draft.id);
  assert.equal(results[0].context.game.team_a, 'Alpha');
  await service.remove(draft.id, draft.revision);
  assert.deepEqual(await service.findByBetIds(['ALP145']), [{ betId: 'ALP145', draftId: 'draft', context: null }]);
  assert.deepEqual(await service.findByBetIds([]), []);
});

test('validates market choices, American odds, and independently editable total lines', () => {
  const normalized = normalizeGame(game);
  assert.throws(() => chooseMarkets(normalized, []), /Select at least/);
  assert.throws(() => chooseMarkets(normalized, ['a:map:5']), /unavailable/);
  assert.throws(() => chooseMarkets(normalized, ['arbitrary']), /unavailable/);
  assert.equal(chooseMarkets(normalized, ['a:ml', 'a:ml']).length, 1);
  const draft = { game: normalized, markets: chooseMarkets(normalized, ['a:ml', 'match:kills:over:1']) };
  const input = { markets: draft.markets.map(market => ({ ...market, playTo: '-110', line: market.needsLine ? '25.5' : '' })), notes: '', recipients: [] };
  assert.equal(editDraft(draft, input).markets[1].line, '25.5');
  for (const price of ['-50', '0', '3.5', '+99', 'abc', '1e3']) assert.throws(() => editDraft(draft, { ...input, markets: [{ ...input.markets[0], playTo: price }] }), /American odds/);
  assert.throws(() => editDraft(draft, { ...input, markets: [{ ...input.markets[1], line: '-1' }] }), /positive total/);
  assert.throws(() => editDraft(draft, { ...input, markets: [] }), /at least one/);
  assert.throws(() => editDraft(draft, { ...input, markets: [input.markets[0], input.markets[0]] }), /duplicate/);
  assert.throws(() => normalizeGame({ ...game, sport: 'football' }), /supported game/);
});

test('persistent queue merges market selections without replacing saved prices or game snapshots', async () => {
  const db = database(); let id = 0;
  const options = { env, createPool: () => db.pool, makeId: () => String(++id) };
  const service = createSendsService(options);
  const first = await service.add({ game, marketIds: ['a:ml'] });
  assert.equal(first.revision, 1);
  assert.match(first.betId, /^ALP\d{3}$/);
  const saved = await service.update(first.id, { ...first, markets: [{ ...first.markets[0], playTo: '-160' }], notes: 'Send when ready', recipients: [{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }] });
  assert.equal(saved.revision, 2);
  const merged = await service.add({ game: { ...game, xgb_map1: -200, bo3_price: -250, publishedAt: 'new publication' }, marketIds: ['a:ml', 'b:map:1'] });
  assert.equal(merged.id, first.id);
  assert.equal(merged.betId, first.betId);
  assert.equal(merged.markets.length, 2);
  assert.equal(merged.markets[0].playTo, '-160');
  assert.equal(merged.game.publishedAt, game.publishedAt);
  assert.equal(merged.markets[1].fair, 150);
  assert.equal(merged.recipients[0].name, 'Sam');
  const again = await service.add({ game, marketIds: ['a:ml'] });
  assert.equal(again.revision, merged.revision);
  assert.equal(db.schemaCount, 2);
  const restarted = createSendsService(options);
  assert.equal((await restarted.list())[0].id, first.id);
  assert.equal((await restarted.list())[0].betId, first.betId);
  await service.add({ game: { ...game, a_adc: 'Different ADC' }, marketIds: ['a:ml'] });
  assert.equal((await service.list()).length, 2);
  assert.notEqual(gameKey(normalizeGame(game)), gameKey(normalizeGame({ ...game, a_adc: 'Different ADC' })));
});

test('send IDs use the selected team, handle short names, and remain reserved after deletion', async () => {
  const db = database(); let id = 0;
  const service = createSendsService({ env, createPool: () => db.pool, makeId: () => String(++id), numberStart: () => 999 });
  assert.equal(teamPrefix({ game: { team_a: 'Karmine Corp' }, markets: [{ id: 'match:maps:over' }] }), 'KAR');
  assert.equal(teamPrefix({ game: { team_b: 'T1' }, markets: [{ id: 'b:ml' }] }), 'TXX');
  assert.equal(teamPrefix({ game: { team_a: 'Équipe' }, markets: [] }), 'EQU');
  const first = await service.add({ game, marketIds: ['b:ml'] });
  assert.equal(first.betId, 'BRA999');
  const second = await service.add({ game: { ...game, match_id: '12' }, marketIds: ['b:ml'] });
  assert.equal(second.betId, 'BRA000');
  const edited = await service.update(first.id, { ...first, betId: 'BAD123' });
  assert.equal(edited.betId, 'BRA999');
  await service.remove(first.id, edited.revision);
  const third = await service.add({ game, marketIds: ['b:ml'] });
  assert.equal(third.betId, 'BRA001');
});

test('existing cards receive a persisted ID on load without changing prices or revision', async () => {
  const db = database();
  const legacy = { id: 'legacy', game: normalizeGame(game), markets: chooseMarkets(game, ['a:ml']), notes: 'Keep me', recipients: [] };
  legacy.markets[0].playTo = '-110';
  db.rows.set('old-key', { id: legacy.id, key: 'old-key', payload: JSON.stringify(legacy), revision: 7 });
  const service = createSendsService({ env, createPool: () => db.pool, numberStart: () => 7 });
  const [draft] = await service.list();
  assert.equal(draft.betId, 'ALP007');
  assert.equal(draft.revision, 7);
  assert.equal(draft.markets[0].playTo, '-110');
  assert.equal(draft.notes, 'Keep me');
  assert.equal(JSON.parse(db.rows.get('old-key').payload).betId, 'ALP007');
  assert.equal((await service.list())[0].betId, 'ALP007');
});

test('exhausted prefixes return a clear error instead of reusing IDs', async () => {
  const db = database();
  for (let number = 0; number < 1000; number++) db.reservations.set(`ALP${String(number).padStart(3, '0')}`, `old-${number}`);
  const service = createSendsService({ env, createPool: () => db.pool });
  await assert.rejects(service.add({ game, marketIds: ['a:ml'] }), { status: 409, message: 'All 1,000 send IDs for ALP have been used.' });
});

test('stale edits and removals are rejected and missing storage never pretends to save', async () => {
  const db = database();
  const service = createSendsService({ env, createPool: () => db.pool });
  const first = await service.add({ game, marketIds: ['a:ml'] });
  const saved = await service.update(first.id, first);
  await assert.rejects(service.update(first.id, first), { status: 409 });
  await assert.rejects(service.remove(first.id, first.revision), { status: 409 });
  assert.equal((await service.list()).length, 1);
  await service.remove(first.id, saved.revision);
  assert.equal((await service.list()).length, 0);
  await assert.rejects(createSendsService({ env: {} }).list(), { code: 'DB_NOT_CONFIGURED' });
});

async function readySend(marketIds = ['a:ml', 'match:kills:over:1'], options = {}) {
  const db = database();
  const service = createSendsService({ env, createPool: () => db.pool, numberStart: () => 145, logger: { info() {}, error() {} }, ...options });
  const draft = await service.add({ game, marketIds });
  return { service, draft: { ...draft, markets: draft.markets.map(market => ({ ...market, playTo: '+150', line: market.needsLine ? '25.5' : market.line })), notes: 'Line might move', recipients: [{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }] } };
}

test('a send uses saved partner webhooks, isolates failures, and retries the same webhook ID without resending Telegram', async () => {
  const partner = { id: 'sam', name: 'Sam', telegramChannel: '-100123', webhook: { enabled: true, url: 'https://partner.example/bets' } };
  const webhookCalls = [], telegramCalls = [];
  let failWebhook = true;
  const { service, draft } = await readySend(['a:ml'], { partnersService: { async list() { return [partner]; }, async getWebhookSecret(id, url) {
    assert.equal(id, partner.id); assert.equal(url, partner.webhook.url); return 'test-only-outgoing-secret';
  } },
    webhookDelivery: { async send(input) { webhookCalls.push(input); if (failWebhook) throw new Error('private-host password=secret'); } } });
  const telegram = { async sendMessage(input) { telegramCalls.push(input); return { message: { messageId: 1 } }; } };
  draft.recipients[0].webhook = { enabled: true, url: 'https://attacker.example' };
  const first = await service.send(draft.id, draft, telegram);
  assert.deepEqual(first.deliveries.map(item => item.status), ['sent', 'failed']);
  assert.equal(webhookCalls[0].url, partner.webhook.url);
  assert.equal(webhookCalls[0].secret, 'test-only-outgoing-secret');
  assert.doesNotMatch(JSON.stringify(first), /test-only-outgoing-secret/);
  assert.doesNotMatch(JSON.stringify(await service.list()), /test-only-outgoing-secret/);
  assert.equal(webhookCalls[0].payload.BETID, draft.betId);
  assert.equal(webhookCalls[0].payload.partnerName, partner.name);
  assert.equal(Object.hasOwn(webhookCalls[0].payload, 'partnerId'), false);
  assert.equal(Object.hasOwn(webhookCalls[0].payload, 'betId'), false);
  assert.equal(Object.hasOwn(webhookCalls[0].payload, 'text'), false);
  assert.equal(webhookCalls[0].payload.instructions, telegramCalls[0].text);
  assert.equal(webhookCalls[0].payload.gameDate, '2026-11-05');
  assert.equal(webhookCalls[0].payload.markets[0].fair, undefined);
  assert.doesNotMatch(first.deliveries[1].error, /secret|private-host/);
  failWebhook = false;
  const second = await service.send(first.id, first, telegram);
  assert.equal(telegramCalls.length, 1);
  assert.equal(webhookCalls.length, 2);
  assert.deepEqual(webhookCalls[1], webhookCalls[0]);
  assert.deepEqual(second.deliveries.map(item => item.status), ['sent', 'sent']);
  await service.send(second.id, second, telegram);
  assert.equal(webhookCalls.length, 2);
});

test('retrying a failed webhook uses the latest saved secret while keeping its delivery ID and payload', async () => {
  const partner = { id: 'sam', name: 'Sam', telegramChannel: '-100123', webhook: { enabled: true, url: 'https://partner.example/bets' } };
  let secret = 'test-only-original', telegramCalls = 0;
  const calls = [];
  const { service, draft } = await readySend(['a:ml'], { partnersService: { async list() { return [partner]; }, async getWebhookSecret() { return secret; } },
    webhookDelivery: { async send(input) { calls.push(input); if (calls.length === 1) throw Object.assign(new Error('Unauthorized'), { webhookSafe: true }); } } });
  const telegram = { async sendMessage() { telegramCalls++; return { message: { messageId: 1 } }; } };
  const first = await service.send(draft.id, draft, telegram);
  secret = 'test-only-replacement';
  const second = await service.send(first.id, first, telegram);
  assert.equal(calls[0].secret, 'test-only-original');
  assert.equal(calls[1].secret, 'test-only-replacement');
  assert.equal(calls[0].deliveryId, calls[1].deliveryId);
  assert.deepEqual(calls[0].payload, calls[1].payload);
  assert.equal(telegramCalls, 1);
  assert.doesNotMatch(JSON.stringify(second), /test-only-original|test-only-replacement/);
});

test('webhook failures and successful retries keep diagnostic history across reloads and emit safe structured logs', async () => {
  const partner = { id: 'sam', name: 'Sam', telegramChannel: '-100123', webhook: { enabled: true, url: 'https://partner.example/private-path?token=test-only-query-secret' } };
  const logs = [];
  let failDns = true, telegramCalls = 0;
  const delivery = createWebhookDelivery({ lookup: async () => {
    if (failDns) throw Object.assign(new Error('private-host password=test-only-header-secret'), { code: 'ENOTFOUND', errno: -3008, syscall: 'getaddrinfo' });
    return [{ address: '8.8.8.8', family: 4 }];
  }, request(url, options, callback) {
    const req = new EventEmitter(); req.destroy = () => {};
    req.end = () => callback({ statusCode: 204, destroy() {} }); return req;
  } });
  const { service, draft } = await readySend(['a:ml'], { webhookDelivery: delivery,
    partnersService: { async list() { return [partner]; }, async getWebhookSecret() { return 'test-only-header-secret'; } },
    logger: { error(line) { logs.push(JSON.parse(line)); }, info(line) { logs.push(JSON.parse(line)); } } });
  const telegram = { async sendMessage() { telegramCalls++; return { message: { messageId: 1 } }; } };
  const first = await service.send(draft.id, draft, telegram);
  const failure = first.deliveries.find(item => item.transport === 'webhook');
  assert.equal(failure.diagnostic.stage, 'dns');
  assert.equal(failure.diagnostic.code, 'ENOTFOUND');
  assert.equal(failure.diagnostic.errno, -3008);
  assert.equal(failure.attempts.length, 1);
  assert.equal((await service.list())[0].deliveries.find(item => item.transport === 'webhook').attempts[0].diagnostic.syscall, 'getaddrinfo');
  failDns = false;
  const second = await service.send(first.id, first, telegram);
  const success = second.deliveries.find(item => item.transport === 'webhook');
  assert.deepEqual(success.attempts.map(attempt => attempt.status), ['failed', 'sent']);
  assert.equal(success.attempts[0].diagnostic.code, 'ENOTFOUND');
  assert.equal(success.attempts[1].diagnostic.httpStatus, 204);
  assert.equal(success.diagnostic.code, 'OK');
  assert.equal(success.error, null);
  assert.equal(telegramCalls, 1);
  assert.deepEqual(logs.map(log => log.event), ['webhook.delivery.failed', 'webhook.delivery.sent']);
  assert.equal(logs[0].betId, draft.betId);
  assert.equal(logs[0].hostname, 'partner.example');
  assert.equal(logs[0].deliveryId, failure.key);
  assert.doesNotMatch(JSON.stringify(logs), /private-host|password|test-only-header-secret|test-only-query-secret|private-path|Line might move|instructions/);
  await service.send(second.id, second, telegram);
  assert.equal(logs.length, 2);
  assert.equal((await service.list())[0].deliveries.find(item => item.transport === 'webhook').attempts.length, 2);
});

test('retains the latest 20 webhook attempts and logging failures do not prevent saving delivery errors', async () => {
  const partner = { id: 'sam', name: 'Sam', telegramChannel: '-100123', webhook: { enabled: true, url: 'https://partner.example/bets' } };
  const { service, draft } = await readySend(['a:ml'], { partnersService: { async list() { return [partner]; } },
    webhookDelivery: { async send() { throw Object.assign(new Error('Lookup failed'), { webhookSafe: true, diagnostic: {
      stage: 'dns', code: 'EAI_AGAIN', headers: { 'X-Webhook-Secret': 'test-only-secret' }, body: 'private bet data' } }); } },
    logger: { error() { throw new Error('Logger unavailable'); } } });
  const telegram = { async sendMessage() { return { message: { messageId: 1 } }; } };
  let current = draft;
  for (let index = 0; index < 23; index++) current = await service.send(current.id, current, telegram);
  const webhook = current.deliveries.find(item => item.transport === 'webhook');
  assert.equal(webhook.status, 'failed');
  assert.equal(webhook.attempts.length, 20);
  assert.doesNotMatch(JSON.stringify(webhook.attempts), /test-only-secret|private bet data|headers/);
});

test('secret-loading failures are logged as configuration errors before making a webhook request', async () => {
  const logs = [];
  let called = false;
  const partner = { id: 'sam', name: 'Sam', telegramChannel: '-100123', webhook: { enabled: true, url: 'https://partner.example/bets' } };
  const { service, draft } = await readySend(['a:ml'], { partnersService: { async list() { return [partner]; }, async getWebhookSecret() { throw new Error('password=private-secret'); } },
    webhookDelivery: { async send() { called = true; } }, logger: { error(line) { logs.push(line); } } });
  const sent = await service.send(draft.id, draft, { async sendMessage() { return { message: { messageId: 1 } }; } });
  assert.equal(called, false);
  const webhook = sent.deliveries.find(item => item.transport === 'webhook');
  assert.equal(webhook.diagnostic.stage, 'configuration');
  assert.equal(webhook.diagnostic.code, 'CONFIGURATION_ERROR');
  assert.doesNotMatch(JSON.stringify({ logs, sent }), /password|private-secret/);
});

test('successful webhook delivery continues after Telegram rejection and disabled partners receive no webhook', async () => {
  const partner = { id: 'sam', name: 'Sam', telegramChannel: '-100123', webhook: { enabled: true, url: 'https://partner.example/bets' } };
  let calls = 0;
  const { service, draft } = await readySend(['a:ml'], { partnersService: { async list() { return [partner]; } }, webhookDelivery: { async send() { calls++; } } });
  const telegram = { async sendMessage() { throw Object.assign(new Error('Rejected'), { telegramSafe: true }); } };
  const sent = await service.send(draft.id, draft, telegram);
  assert.deepEqual(sent.deliveries.map(item => item.status), ['failed', 'sent']);
  assert.equal(calls, 1);
  partner.webhook.enabled = false;
  await service.send(sent.id, sent, telegram);
  assert.equal(calls, 1);
});

test('manual drafts reserve independent Bet IDs and reuse partner delivery and retry handling', async () => {
  const db = database();
  const service = createSendsService({ env, createPool: () => db.pool, numberStart: () => 145 });
  const manualText = 'Chiefs -3.5\nPlay to -110.';
  await assert.rejects(service.add({ manualText: '   ' }), /Enter bet instructions/);
  await assert.rejects(service.add({ manualText: 'X'.repeat(2001) }), /Enter bet instructions/);
  const draft = await service.add({ manualText });
  const other = await service.add({ manualText });
  assert.equal(draft.betId, 'CHI145');
  assert.equal(other.betId, 'CHI146');
  assert.deepEqual(draft.game, { sport: 'other' });
  assert.deepEqual(draft.markets, []);
  const recipients = [{ id: 'sam', name: 'Sam', telegramChannel: '-100123' }];
  const edited = await service.update(draft.id, { ...draft, manualText: 'Chiefs -3.5\nPlay to -105.', recipients });
  const calls = [];
  const telegram = { async sendMessage(input) { calls.push(input); return { message: { messageId: 42, chatId: '-100123' } }; } };
  await assert.rejects(service.send(edited.id, { ...edited, manualText: ' ' }, telegram), /Enter bet instructions/);
  const sent = await service.send(edited.id, edited, telegram);
  assert.equal(sent.betId, draft.betId);
  assert.deepEqual(calls, [{ chatId: '-100123', text: 'Bet ID: CHI145\n\nChiefs -3.5\nPlay to -105.' }]);
  assert.equal(sent.deliveries[0].status, 'sent');
  await service.send(sent.id, sent, telegram);
  assert.equal(calls.length, 1);
  const [linked] = await service.findByBetIds([sent.betId]);
  assert.equal(linked.context.manualText, edited.manualText);
  assert.deepEqual(linked.context.recipients, recipients);
});

test('sending saves edits, formats the bet ID/markets/notes, deduplicates destinations and reloads persisted delivery', async () => {
  const { service, draft } = await readySend();
  const calls = [];
  const telegram = { async sendMessage(input) { calls.push(input); return { message: { messageId: 42, chatId: '-100123' } }; } };
  draft.recipients.push({ id: 'same-channel', name: 'Same group', telegramChannel: '-100123' });
  const sent = await service.send(draft.id, draft, telegram);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chatId, '-100123');
  assert.match(calls[0].text, /Bet ID: ALP145/);
  assert.match(calls[0].text, /Alpha vs Bravo/);
  assert.match(calls[0].text, /2:00 PM EST/);
  assert.match(calls[0].text, /Alpha ML · Play to \+150/);
  assert.match(calls[0].text, /Kill total over · Map 1 25.5 · Play to \+150/);
  assert.match(calls[0].text, /Notes: Line might move/);
  assert.equal(sent.deliveries[0].status, 'sent');
  assert.equal(sent.deliveries[0].messageId, 42);
  assert.equal(sent.deliveries[0].chatId, '-100123');
  assert.equal((await service.list())[0].notes, draft.notes);
  const again = await service.send(sent.id, (await service.list())[0], telegram);
  assert.equal(calls.length, 1);
  await service.send(again.id, { ...again, notes: 'Updated price guidance' }, telegram);
  assert.equal(calls.length, 2);
});

test('send validation rejects incomplete fields and invalid destinations before any Telegram delivery', async () => {
  const { service, draft } = await readySend();
  let calls = 0;
  const telegram = { async sendMessage() { calls++; } };
  await assert.rejects(service.send(draft.id, { ...draft, recipients: [] }, telegram), /Select at least/);
  await assert.rejects(service.send(draft.id, { ...draft, recipients: [...draft.recipients, { id: 'bad', name: 'Bad group', telegramChannel: 'https:\/\/t.me\/+invite' }] }, telegram), /Bad group/);
  await assert.rejects(service.send(draft.id, { ...draft, markets: draft.markets.map(market => ({ ...market, playTo: '' })) }, telegram), /play-to price/);
  await assert.rejects(service.send(draft.id, { ...draft, markets: draft.markets.map(market => ({ ...market, line: '' })) }, telegram), /Enter a total/);
  await assert.rejects(service.send(draft.id, { ...draft, markets: draft.markets.map(market => ({ ...market, playTo: '-50' })) }, telegram), /American odds/);
  await assert.rejects(service.send(draft.id, { ...draft, revision: 0 }, telegram), { status: 409 });
  assert.equal(calls, 0);
});

test('partial failures retry only rejected channels and keep confirmed channels delivered', async () => {
  const { service, draft } = await readySend();
  draft.recipients.push({ id: 'second', name: 'Second', telegramChannel: '@second' });
  const calls = [];
  let fail = true;
  const telegram = { async sendMessage(input) {
    calls.push(input.chatId);
    if (input.chatId === '@second' && fail) throw Object.assign(new Error('Bot cannot post.'), { telegramSafe: true });
    return { message: { messageId: 42 } };
  } };
  const partial = await service.send(draft.id, draft, telegram);
  assert.deepEqual(partial.deliveries.map(item => item.status), ['sent', 'failed']);
  fail = false;
  const sent = await service.send(partial.id, partial, telegram);
  assert.deepEqual(calls, ['-100123', '@second', '@second']);
  assert.deepEqual(sent.deliveries.map(item => item.status), ['sent', 'sent']);
});

test('unconfirmed deliveries are persisted and skipped on retries without leaking raw errors', async () => {
  const { service, draft } = await readySend();
  let calls = 0;
  const telegram = { async sendMessage() { calls++; throw new Error('private-host password=secret'); } };
  const uncertain = await service.send(draft.id, draft, telegram);
  assert.equal(uncertain.deliveries[0].status, 'uncertain');
  assert.doesNotMatch(uncertain.deliveries[0].error, /secret|private-host/);
  await service.send(uncertain.id, uncertain, telegram);
  assert.equal(calls, 1);
});

test('a committed in-flight send blocks concurrent sending, editing, merging and deletion', async () => {
  const { service, draft } = await readySend();
  let finish;
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const telegram = { async sendMessage() { started(); return new Promise(resolve => { finish = () => resolve({ message: { messageId: 1 } }); }); } };
  const sending = service.send(draft.id, draft, telegram);
  await entered;
  const current = (await service.list())[0];
  await assert.rejects(service.send(current.id, current, telegram), /in progress/);
  await assert.rejects(service.update(current.id, current), /in progress/);
  await assert.rejects(service.remove(current.id, current.revision), /in progress/);
  await assert.rejects(service.add({ game, marketIds: ['b:ml'] }), /in progress/);
  finish();
  assert.equal((await sending).deliveries[0].status, 'sent');
});


test('hockey markets preserve period rules, goalie scenarios, fair prices, and persisted selections', async () => {
  const hockey = { sport: 'hockey', game_id: 'h1', team_a: 'Boston Bruins', team_b: 'Toronto', league: 'NHL', begin_at: '2026-11-05T01:00:00+0300', goalie_team: 'Home goalie', goalie_opp: 'Away goalie', winoddsfulltime: -150, away_winoddsfulltime: 150, 'full_game_o5.5': -110, reg_time_home_win_prob: 0.45, reg_time_draw_prob: 0.25, reg_time_away_win_prob: 0.30 };
  const normalized = normalizeGame(hockey);
  const markets = allMarkets(normalized);
  assert.equal(markets.length, 67);
  assert.equal(new Set(markets.map(market => market.id)).size, 67);
  for (const side of ['a', 'b']) for (const line of [-5.5, -4.5, -3.5, -2.5, -1.5, -0.5, 0.5, 1.5, 2.5, 3.5, 4.5, 5.5]) assert.ok(markets.some(market => market.id === `${side}:handicap:${line}`));
  assert.equal(markets.find(market => market.id === 'match:goals:full:over:5.5').fair, -110);
  assert.equal(markets.find(market => market.id === 'match:goals:reg:over:5.5').fair, null);
  assert.equal(markets.find(market => market.id === 'match:1x2:draw').fair, 300);
  assert.equal(markets.find(market => market.id === 'a:ml:reg').fair, -150);
  assert.equal(markets.find(market => market.id === 'a:1x2').fair, 122);
  const selected = chooseMarkets(normalized, markets.map(market => market.id));
  assert.equal(selected.length, 67);
  assert.deepEqual(editDraft({ game: normalized, markets: selected }, { recipients: [], markets: selected }).markets, selected);
  assert.throws(() => chooseMarkets(normalized, ['a:map:1']), /unavailable/);
  assert.notEqual(gameKey(normalized), gameKey(normalizeGame({ ...hockey, goalie_team: 'Another goalie' })));
  const db = database(); let id = 0;
  const service = createSendsService({ env, createPool: () => db.pool, makeId: () => `hockey-${++id}`, numberStart: () => 145 });
  const first = await service.add({ game: hockey, marketIds: ['b:ml', 'match:goals:reg:under:4', 'match:1x2:draw', 'a:ml:reg'] });
  assert.equal(first.betId, 'TOR145');
  const saved = await service.update(first.id, { ...first, recipients: [], notes: '', markets: first.markets.map(market => ({ ...market, playTo: '+150' })) });
  const merged = await service.add({ game: { ...hockey, away_winoddsfulltime: 180 }, marketIds: ['a:handicap:-3.5'] });
  assert.equal(merged.id, saved.id);
  assert.equal(merged.markets[0].fair, 150);
  assert.equal(merged.markets[0].playTo, '+150');
  assert.equal((await service.list())[0].game.sport, 'hockey');
  const message = telegramText(saved);
  assert.equal(message.split('\n')[2], 'Hockey · NHL · Nov 4, 5:00 PM EST');
  assert.match(message, /Total goals under 4 \(regulation only\)/);
  assert.match(message, /ML \(regulation only, draw = void\)/);
  assert.doesNotMatch(message, /League of Legends|Format unknown/);

  const channel = '-100123';
  const legacyText = message.replace('Hockey · NHL', 'Hockey · NHL · Home goalie: Home goalie · Away goalie: Away goalie');
  const fingerprint = createHash('sha256').update(legacyText).digest('hex');
  const key = createHash('sha256').update(`${channel}\n${fingerprint}`).digest('hex');
  const row = db.rows.get(gameKey(normalized));
  row.payload = JSON.stringify({ ...JSON.parse(row.payload), deliveries: [{ key, channel, status: 'sent' }] });
  const recipients = [{ id: 'sam', name: 'Sam', telegramChannel: channel }];
  const calls = [];
  const telegram = { async sendMessage(input) { calls.push(input); return { message: { messageId: 42 } }; } };
  const retried = await service.send(merged.id, { ...saved, revision: merged.revision, recipients }, telegram);
  assert.equal(calls.length, 0);
  await service.send(merged.id, { ...retried, notes: 'Updated price guidance' }, telegram);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].text, /Home goalie|Away goalie/);
});
