const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createConfirmsService, sourceId } = require('./confirms.cjs');
const { validateExtraction } = require('./confirm-parser.cjs');
const { columns } = require('./confirm-record.cjs');
const copy = value => structuredClone(value);
const context = { game: { team_a: 'Hanwha Life Esports', team_b: 'Bilibili Gaming', begin_at: '2026-11-05 00:00:00', sport: 'lol', league: 'Worlds', match_id: '123' }, markets: [{ id: 'a:ml', label: 'HLE ML' }], recipients: [{ id: 'trevor', name: 'Trevor', telegramChannel: '-5550868176' }] };
const original = { botId: '1', chatId: '-5550868176', chat: 'trevor_partner', from: 'Trevor', messageId: 10, updateId: 42,
  senderId: '12345', senderName: 'Trevor Britton', senderUsername: 'TrevorBRedSox',
  receivedAt: '2026-11-04T18:17:00.000Z', date: '2026-11-04T18:17:00.000Z', text: 'HAN187 $1 -110 ML', betIds: ['HAN187'], contexts: [{ betId: 'HAN187', context }] };
const extraction = { bets: [{ betId: 'HAN187', team: 'Hanwha Life Esports', bet: 'Moneyline', risk: 1, odds: -110 }], issues: [] };
function fixture(options = {}) {
  let data = { sources: {}, bets: {}, audit: [], receipts: {} };
  let time = new Date('2026-11-04T18:18:00.000Z');
  let messages = [copy(original)];
  let configured = options.configured ?? true;
  let failure;
  let parseCalls = 0;
  let nextId = 0;
  const trace = [];
  async function execute(sql, p = []) {
    trace.push(sql);
    if (failure?.(sql)) throw new Error('private-host password=secret');
    if (sql.includes('GET_LOCK')) return [[{ acquired: options.acquired ?? 1 }]];
    if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
    if (sql.startsWith('SHOW COLUMNS')) return [Object.keys(columns).map(Field => ({ Field }))];
    if (sql.startsWith('SHOW INDEX')) return [[{ Key_name: 'partner_bet_dates' }, { Key_name: 'sender_bet_dates' }]];
    if (sql.startsWith('SELECT b.id, b.payload')) return [[]];
    if (sql.startsWith('UPDATE hub_confirm_bets b JOIN')) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO hub_confirm_sources')) {
      const [id, bot_id, chat_id, message_id, update_id, payload, created_at, updated_at] = p;
      data.sources[id] ||= { id, bot_id, chat_id, message_id, update_id, payload, created_at, updated_at, revision: 1, status: 'pending', attempts: 0, retry_at_ms: 0, lease_until_ms: 0 };
    } else if (sql.startsWith('SELECT * FROM hub_confirm_sources WHERE id')) return [[data.sources[p[0]]].filter(Boolean).map(copy)];
    else if (sql.startsWith('SELECT * FROM hub_confirm_sources WHERE')) return [Object.values(data.sources).filter(row => row.status === 'pending' || row.status === 'error' && row.attempts < 3 && row.retry_at_ms <= p[0] || row.status === 'processing' && row.lease_until_ms <= p[1]).slice(0, 5).map(copy)];
    else if (sql.startsWith('SELECT * FROM hub_confirm_sources ORDER')) {
      const rows = Object.values(data.sources);
      return [(sql.endsWith('LIMIT 100') ? rows.slice(0, 100) : rows).map(copy)];
    }
    else if (sql.startsWith('SELECT b.id, bet_id, partner_id')) {
      assert.match(sql, /WHERE deleted_at IS NULL/);
      const completeOnly = sql.includes('risk IS NOT NULL');
      return [Object.values(data.bets).flatMap(row => {
        const bet = JSON.parse(row.payload);
        if (bet.deletedAt || (completeOnly && (bet.risk == null || bet.odds == null || !bet.game || !bet.bet))) return [];
        return [{ id: row.id, bet_id: bet.betId, partner_id: bet.partnerId, partner_name: bet.partnerName,
          bet_date: bet.betDate, bet_at: bet.betAt, game: bet.game, team: bet.team, bet: bet.bet, sport: bet.sport,
          risk: bet.risk?.toFixed(2) ?? null, odds: bet.odds, grade: bet.grade, league: bet.league,
          partial_return: bet.partialReturn?.toFixed(2) ?? null, pl: bet.pl?.toFixed(2) ?? null, graded_at: bet.gradedAt,
          raw_response: bet.rawResponse, telegram_chat_id: bet.telegramChatId,
          record_payload: row.payload,
          history_source_id: row.source_id,
          chat_username: JSON.parse(data.sources[row.source_id].payload).message.chatUsername }];
      })];
    }
    else if (sql.startsWith('SELECT bet_row_id, payload FROM hub_confirm_history')) return [data.audit.filter(entry => p.includes(entry[0])).map(entry => ({ bet_row_id: entry[1], payload: entry[4] }))];
    else if (sql.startsWith('SELECT * FROM hub_confirm_bets WHERE source_id IN')) return [Object.values(data.bets).filter(row => p.includes(row.source_id)).map(copy)];
    else if (sql.startsWith('SELECT * FROM hub_confirm_bets WHERE source_id')) return [Object.values(data.bets).filter(row => row.source_id === p[0]).map(copy)];
    else if (sql.startsWith('SELECT * FROM hub_confirm_bets WHERE id')) return [[data.bets[p[0]]].filter(Boolean).map(copy)];
    else if (sql.startsWith('INSERT INTO hub_confirm_bets')) {
      const [id, source_id, payload, created_at, updated_at] = p;
      if (data.bets[id]) throw new Error('Duplicate bet row');
      data.bets[id] = { id, source_id, payload, created_at, updated_at, revision: 1 };
    } else if (sql.startsWith('INSERT INTO hub_confirm_notifications')) {
      const [id, bet_row_id, bet_revision, source_id, bot_id, chat_id, kind, payload, created_at, updated_at] = p;
      data.receipts[id] ||= { id, bet_row_id, bet_revision, source_id, bot_id, chat_id, kind, payload, created_at, updated_at, status: 'pending' };
    } else if (sql.startsWith("UPDATE hub_confirm_notifications SET status = 'cancelled'")) {
      for (const receipt of Object.values(data.receipts)) if (receipt.bet_row_id === p[1] && ['pending', 'error'].includes(receipt.status)) receipt.status = 'cancelled';
    } else if (sql.startsWith('SELECT id, bet_row_id')) return [Object.values(data.receipts).filter(row => p.includes(row.source_id)).map(copy)];
    else if (sql.startsWith('INSERT INTO hub_confirm_history')) data.audit.push(copy(p));
    else if (sql.startsWith('UPDATE hub_confirm_bets')) {
      Object.assign(data.bets[p[2]], { payload: p[0], updated_at: p[1], revision: data.bets[p[2]].revision + 1 });
    } else if (sql.startsWith("UPDATE hub_confirm_sources SET status = 'processing'")) {
      const row = data.sources[p[1]];
      if (row.revision !== p[2]) return [{ affectedRows: 0 }];
      Object.assign(row, { status: 'processing', attempts: row.attempts + 1, lease_until_ms: p[0], last_error: null });
    } else if (sql.startsWith("UPDATE hub_confirm_sources SET status = 'error'")) {
      const row = data.sources[p[4]];
      if (row.revision === p[5] && row.status === 'processing') Object.assign(row, { status: 'error', last_error: p[0], retry_at_ms: p[1], attempts: p[2], lease_until_ms: 0, updated_at: p[3] });
    } else if (sql.startsWith('UPDATE hub_confirm_sources SET status = ?')) {
      const row = data.sources[p[3]];
      Object.assign(row, { status: p[0], payload: p[1], updated_at: p[2], revision: row.revision + 1, lease_until_ms: 0, last_error: null });
    } else if (sql.startsWith('UPDATE hub_confirm_sources SET update_id')) {
      const row = data.sources[p[4]];
      Object.assign(row, { update_id: p[0], payload: p[1], status: p[2], updated_at: p[3], revision: row.revision + 1, attempts: 0, retry_at_ms: 0, lease_until_ms: 0, last_error: null });
    } else if (sql.startsWith("UPDATE hub_confirm_sources SET status = 'manual'")) {
      const row = data.sources[p[1]]; Object.assign(row, { status: 'manual', revision: row.revision + 1, updated_at: p[0], last_error: null, lease_until_ms: 0 });
    } else if (sql.startsWith("UPDATE hub_confirm_sources SET status = 'pending'")) {
      const row = data.sources[p[0]]; Object.assign(row, { status: 'pending', revision: row.revision + 1, attempts: 0, retry_at_ms: 0, last_error: null });
    } else if (!sql.startsWith('CREATE')) throw new Error(`Unrecognized SQL: ${sql}`);
    return [{ affectedRows: 1 }];
  }
  const pool = { execute, query: execute, async end() {}, async getConnection() {
    let snapshot;
    return { execute, query: execute, async beginTransaction() { snapshot = copy(data); }, async commit() { snapshot = null; }, async rollback() { if (snapshot) data = snapshot; }, release() {}, destroy() {} };
  } };
  const telegramReceiver = { async readInbox({ forParsing }) {
    assert.equal(forParsing, true);
    if (options.receiverFailure) throw new Error('Telegram inbox unavailable');
    return { messages: messages.filter(message => data.sources[sourceId(message)]?.update_id !== message.updateId).map(copy), receiver: { lastPolledAt: time.toISOString() } };
  } };
  const parser = { configured: () => configured, model: () => 'test-cheap-model', async parse(message) {
    parseCalls++;
    if (options.parse) return options.parse(message);
    return { ...validateExtraction(options.extraction || extraction, message), model: 'test-cheap-model', usage: { inputTokens: 500, outputTokens: 100 } };
  } };
  const makeService = () => createConfirmsService({ env: { LOL_DO_DB_HOST: 'test', LOL_DO_DB_USER: 'test', LOL_DO_DB_PASSWORD: 'test', LOL_DO_DB_NAME: 'test' },
    telegramReceiver, parser, telegramService: options.telegramService, partnersService: options.partnersService, currencyService: options.currencyService, createPool: () => pool, now: () => time, makeId: () => `bet-${++nextId}`, logger: { error() {} },
    sendsService: options.sendsService ?? { async findByBetIds(ids) { return ids.filter(id => ['HAN187', 'BOS145'].includes(id)).map(betId => ({ betId })); } },
  });
  return { service: makeService(), makeService, get data() { return data; }, get parseCalls() { return parseCalls; }, trace,
    setFailure(value) { failure = value; }, setMessages(value) { messages = value; }, setConfigured(value) { configured = value; }, setTime(value) { time = new Date(value); } };
}

test('webhook submissions share AI parsing, reports, raw text, and the configured receipt queue without duplicating retries', async () => {
  const f = fixture({ telegramService: { async getConfig() { return { configured: true, bot: { id: '1' } }; } },
    sendsService: { async findByBetIds(ids) { return ids[0] === 'HAN187' ? [{ betId: 'HAN187', context }] : []; } } });
  f.setMessages([]);
  const partner = { id: 'trevor', name: 'Trevor', telegramChannel: '-5550868176', webhook: { confirmationChannel: '@confirmation_channel' } };
  const input = { submissionId: 'external-fill-1', betId: 'han187', text: 'HAN187 $1 -110 ML', partnerName: ' Trevor ', placedAt: '2026-11-04T18:17:00Z', partnerId: 'attacker' };
  const submitted = await f.service.submitWebhook(partner, input);
  assert.equal(submitted.duplicate, false);
  assert.equal(submitted.status, 'pending');
  assert.equal((await f.makeService().submitWebhook(partner, input)).duplicate, true);
  await assert.rejects(f.service.submitWebhook(partner, { ...input, text: 'HAN187 $200 -110 ML' }), { status: 409 });
  await f.service.tick();
  const { sources } = await f.service.list();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].status, 'parsed');
  assert.equal(sources[0].bets[0].partnerId, 'trevor');
  assert.equal(sources[0].bets[0].partnerName, 'Trevor');
  assert.equal(sources[0].bets[0].bettorName, 'Trevor');
  assert.equal(sources[0].message.from, 'Trevor');
  assert.equal(sources[0].bets[0].telegramMessageId, null);
  assert.equal(sources[0].bets[0].source, 'webhook');
  assert.equal(sources[0].bets[0].rawResponse, input.text);
  const receipt = Object.values(f.data.receipts)[0];
  assert.equal(receipt.chat_id, '@confirmation_channel');
  assert.equal(receipt.bot_id, '1');
  assert.equal(JSON.parse(receipt.payload).text,
    `BetID: HAN187\nMatch: Hanwha Life Esports vs Bilibili Gaming\nBet: Hanwha Life Esports Moneyline\nRisk: $1.00\nOdds: -110\n\nPartner text:\n${input.text}\n\nBet was logged 🎯`);
  assert.equal((await f.service.listReportBets())[0].partnerId, 'trevor');
  assert.equal((await f.service.submitWebhook(partner, input)).status, 'parsed');
  await f.makeService().tick();
  assert.equal(f.parseCalls, 1);
  assert.equal(Object.keys(f.data.bets).length, 1);
  assert.equal(Object.keys(f.data.receipts).length, 1);
});

test('incoming webhook rejects other partner contexts and invalid submissions before queuing AI', async () => {
  const f = fixture({ telegramService: { async getConfig() { return { configured: true, bot: { id: '1' } }; } },
    sendsService: { async findByBetIds() { return [{ betId: 'HAN187', context }]; } } });
  f.setMessages([]);
  const input = { submissionId: 'fill-1', betId: 'HAN187', text: '$1 -110 ML', partnerName: 'Other' };
  const partner = { id: 'outsider', name: 'Other', telegramChannel: '@other_channel' };
  await assert.rejects(f.service.submitWebhook(partner, input), { status: 403 });
  for (const edit of [{ submissionId: '../bad' }, { betId: 'bad' }, { text: '' }, { placedAt: 'yesterday' },
    { partnerName: '' }, { partnerName: undefined }, { partnerName: null }, { partnerName: 'X'.repeat(201) }]) await assert.rejects(f.service.submitWebhook(partner, { ...input, ...edit }), { status: 400 });
  await assert.rejects(f.service.submitWebhook(partner, { ...input, partnerName: 'Trevor' }), { status: 403, message: 'partnerName must match the partner assigned to this webhook key.' });
  await assert.rejects(f.service.submitWebhook(partner, { ...input, partnerName: undefined, bettorName: 'Other' }), { status: 400 });
  assert.equal(Object.keys(f.data.sources).length, 0);
  assert.equal(f.parseCalls, 0);
});

test('simultaneous webhook retries create one durable source and processing continues during Telegram receiver failure', async () => {
  const f = fixture({ receiverFailure: true, telegramService: { async getConfig() { return { configured: true, bot: { id: '1' } }; } },
    sendsService: { async findByBetIds() { return [{ betId: 'HAN187', context }]; } } });
  const partner = { id: 'trevor', name: 'Trevor', telegramChannel: '-5550868176' };
  const input = { submissionId: 'concurrent-fill', betId: 'HAN187', text: 'HAN187 $1 -110 ML', partnerName: 'Trevor' };
  const results = await Promise.all([f.service.submitWebhook(partner, input), f.service.submitWebhook(partner, input)]);
  assert.equal(results.filter(item => !item.duplicate).length, 1);
  assert.equal(new Set(results.map(item => item.sourceId)).size, 1);
  await f.service.tick();
  const { sources, receiver } = await f.service.list();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].status, 'parsed');
  assert.equal(sources[0].bets.length, 1);
  assert.match(receiver.error, /unavailable/);
});

test('imports, parses, and persists multiple bets once across repeated reads and server restarts', async () => {
  const f = fixture({ extraction: { bets: [extraction.bets[0], { ...extraction.bets[0], bet: 'Spread -1.5', risk: 200, odds: 150 }], issues: [] } });
  await f.service.tick();
  const { sources } = await f.service.list();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].status, 'parsed');
  assert.equal(sources[0].bets.length, 2);
  assert.equal(sources[0].partner.id, 'trevor');
  assert.equal(sources[0].message.text, original.text);
  assert.equal(sources[0].bets[0].risk, 1);
  assert.equal(sources[0].bets[0].partnerId, 'trevor');
  assert.equal(sources[0].bets[0].bettorName, 'Trevor Britton');
  assert.equal(sources[0].bets[0].telegramSenderId, '12345');
  assert.equal(sources[0].bets[0].betDate, '2026-11-04');
  assert.equal(sources[0].bets[0].gameAt, '2026-11-05T00:00:00.000Z');
  assert.equal(sources[0].bets[0].createdAt, '2026-11-04T18:18:00.000Z');
  assert.equal(f.data.audit.length, 2);
  assert.equal(Object.keys(f.data.receipts).length, 2);
  const receipt = Object.values(f.data.receipts)[0];
  assert.equal(receipt.chat_id, '-5550868176');
  assert.equal(JSON.parse(receipt.payload).text,
    `BetID: HAN187\nMatch: Hanwha Life Esports vs Bilibili Gaming\nBet: Hanwha Life Esports Moneyline\nRisk: $1.00\nOdds: -110\n\nPartner text:\n${original.text}\n\nBet was logged 🎯`);
  await f.service.tick();
  await f.makeService().tick();
  assert.equal(f.parseCalls, 1);
  assert.equal(Object.keys(f.data.bets).length, 2);
});

test('CAD risk converts once from the received snapshot before receipts, audit, reports, P/L and partner splits', async () => {
  const { currencySnapshot } = require('./currency.cjs');
  const text = 'HAN187 $1000 -110 ML\nCAD$';
  const f = fixture({ extraction: { bets: [{ ...extraction.bets[0], risk: 1000 }], issues: [] },
    partnersService: { async list() { return [{ id: 'trevor', name: 'Trevor', splitPercent: 50 }]; } },
    currencyService: { async snapshot() { throw new Error('Must use the received snapshot, never a later setting.'); } } });
  f.setMessages([{ ...original, text, currencySnapshot: currencySnapshot(text, { cadUsdRate: 0.74, revision: 2 }, original.receivedAt) }]);
  await f.service.tick();
  const [bet] = (await f.service.list()).sources[0].bets;
  assert.equal(bet.risk, 740);
  assert.equal(bet.originalRisk, 1000);
  assert.equal(bet.odds, -110);
  assert.equal(bet.rawResponse, text);
  assert.equal(bet.conversionRate, 0.74);
  const receipt = JSON.parse(Object.values(f.data.receipts)[0].payload).text;
  assert.match(receipt, /Risk: US\$740\.00/);
  assert.match(receipt, /Original risk: CAD\$1,000\.00/);
  assert.match(receipt, /Conversion: 1 CAD = US\$0\.740000/);
  assert.equal(JSON.parse(f.data.audit[0][4]).after.risk, 740);
  const pending = (await f.service.listReportBets())[0];
  assert.equal(pending.stake, 740);
  assert.equal(pending.yourRisk, 370);
  assert.equal(pending.originalRisk, 1000);
  await f.makeService().tick();
  assert.equal(f.parseCalls, 1);
  const graded = await f.service.update(bet.id, { ...bet, grade: 'WIN', conversionRate: 0.99, originalRisk: 99999 });
  assert.equal(graded.risk, 740);
  assert.equal(graded.pl, 672.73);
  assert.equal(graded.originalRisk, 1000);
  assert.equal(graded.conversionRate, 0.74);
  const settled = (await f.service.listReportBets())[0];
  assert.equal(settled.settledProfit, 672.73);
  assert.equal(settled.yourShare, 336.37);
  f.setMessages([{ ...original, text: 'HAN187 CAD$2000 -110 ML', updateId: 43, receivedAt: '2026-11-04T19:00:00.000Z',
    currencySnapshot: currencySnapshot('CAD$', { cadUsdRate: 0.8, revision: 3 }, '2026-11-04T19:00:00.000Z') }]);
  await f.service.tick();
  const editedSource = (await f.service.list()).sources[0];
  assert.equal(editedSource.status, 'review');
  assert.equal(editedSource.bets[0].risk, 740);
  assert.equal(editedSource.bets[0].conversionRate, 0.74);
});

test('CAD conversion stays locked across failed AI attempts and applies to every fill in the tagged message', async () => {
  const { currencySnapshot } = require('./currency.cjs');
  let attempts = 0;
  const f = fixture({ async parse(message) {
    if (!attempts++) throw Object.assign(new Error('Retry'), { confirmSafe: true, retryable: true });
    return validateExtraction({ bets: [{ ...extraction.bets[0], risk: 1000 }, { ...extraction.bets[0], bet: 'Map 1', risk: 50 }], issues: [] }, message);
  } });
  f.setMessages([{ ...original, text: 'HAN187 ML $1000 -110; Map 1 $50 -110 CAD$',
    currencySnapshot: currencySnapshot('CAD$', { cadUsdRate: 0.74, revision: 1 }, original.receivedAt) }]);
  await f.service.tick();
  f.setTime('2026-11-04T18:20:00.000Z');
  await f.makeService().tick();
  assert.deepEqual((await f.service.list()).sources[0].bets.map(bet => bet.risk), [740, 37]);
  assert.equal(f.parseCalls, 2);
});

test('a CAD message without a captured rate never logs unconverted CAD as USD; manual risk is entered in USD', async () => {
  const f = fixture();
  f.setMessages([{ ...original, text: 'HAN187 CAD$1000 -110 ML', currencySnapshot: { conversionRate: null } }]);
  await f.service.tick();
  const [source] = (await f.service.list()).sources;
  assert.match(source.error, /No CAD→USD rate/);
  assert.match(JSON.parse(Object.values(f.data.receipts)[0].payload).text, /USD risk needs manual entry/);
  assert.equal(Object.keys(f.data.bets).length, 0);
  assert.equal(f.parseCalls, 0);
  const manual = await f.service.addManual(source.id, { revision: source.revision });
  const edited = await f.service.update(manual.id, { ...manual, risk: 740, odds: -110 });
  assert.equal(edited.risk, 740);
  assert.equal(edited.complete, true);
});

test('CAD-tagged incoming webhooks use a received rate snapshot and deduplicated retries keep it', async () => {
  const { currencySnapshot } = require('./currency.cjs');
  let rate = 0.74;
  const f = fixture({ telegramService: { async getConfig() { return { configured: true, bot: { id: '1' } }; } },
    extraction: { bets: [{ ...extraction.bets[0], risk: 1000 }], issues: [] },
    currencyService: { async snapshot(text, at) { return currencySnapshot(text, { cadUsdRate: rate, revision: 2 }, at); } },
    sendsService: { async findByBetIds() { return [{ betId: 'HAN187', context }]; } } });
  f.setMessages([]);
  const partner = { id: 'trevor', name: 'Trevor', telegramChannel: '-5550868176' };
  const input = { submissionId: 'cad-fill', betId: 'HAN187', text: 'HAN187 ML CAD$1000 -110', partnerName: 'Trevor' };
  await f.service.submitWebhook(partner, input);
  rate = 0.8;
  assert.equal((await f.service.submitWebhook(partner, input)).duplicate, true);
  await f.service.tick();
  const [bet] = (await f.service.list()).sources[0].bets;
  assert.equal(bet.risk, 740);
  assert.equal(bet.originalRisk, 1000);
  assert.equal(bet.conversionRate, 0.74);
});

test('returns the full reply archive and classifies pending replies by their linked sport', async () => {
  const f = fixture();
  f.setMessages(Array.from({ length: 102 }, (_, index) => ({
    ...original, messageId: original.messageId + index, updateId: original.updateId + index,
  })));
  const { sources } = await f.service.list();
  assert.equal(sources.length, 102);
  assert.deepEqual(sources[101].sports, ['lol']);
  assert.equal(sources[101].status, 'pending');
  assert.equal(f.trace.filter(sql => sql.startsWith('SELECT * FROM hub_confirm_bets WHERE source_id IN')).length, 2);
});

test('existing game totals with blank teams appear in Confirms and reports and can be graded', async () => {
  const f = fixture();
  await f.service.tick();
  const [stored] = Object.values(f.data.bets);
  stored.payload = JSON.stringify({ ...JSON.parse(stored.payload), sport: 'hockey', team: '', bet: 'Over 5.5', complete: false });

  const { sources: [{ bets: [bet] }] } = await f.service.list();
  assert.equal(bet.team, 'Total Goals');
  assert.equal(bet.complete, true);
  assert.equal((await f.service.listReportBets())[0].team, 'Total Goals');
  assert.equal(JSON.parse(stored.payload).team, '');

  const graded = await f.service.update(bet.id, { ...bet, team: '', grade: 'WIN' });
  assert.equal(graded.team, 'Total Goals');
  assert.equal(graded.bet, 'Over 5.5');
  assert.equal(JSON.parse(stored.payload).team, 'Total Goals');
});

test('offers the missing legs for a saved single wager when the original parlay terms match', async () => {
  const f = fixture();
  await f.service.tick();
  const [stored] = Object.values(f.data.bets);
  const fields = JSON.parse(stored.payload);
  const rawResponse = 'HAN187 Moneyline +470 $3000\nParlay with Niagara -1.5 x Boston College Moneyline';
  stored.payload = JSON.stringify({ ...fields, rawResponse, risk: 3000, odds: 470, grade: 'WIN', pl: 14100 });
  const [bet] = (await f.service.list()).sources[0].bets;
  assert.equal(bet.parlayFromReply, 'Parlay: Hanwha Life Esports Moneyline x Niagara -1.5 x Boston College Moneyline');
  assert.equal(JSON.parse(stored.payload).bet, 'Moneyline');
  const edited = await f.service.update(bet.id, { ...bet, bet: bet.parlayFromReply });
  assert.equal(edited.bet, bet.parlayFromReply);
  assert.equal(edited.pl, 14100);
  assert.equal((await f.service.list()).sources[0].bets[0].parlayFromReply, undefined);
  stored.payload = JSON.stringify({ ...fields, rawResponse, risk: 100, odds: 470 });
  assert.equal((await f.service.list()).sources[0].bets[0].parlayFromReply, undefined);
});

test('attribution edits persist in the same row while source identity remains server controlled', async () => {
  const f = fixture(); await f.service.tick();
  const initial = (await f.service.list()).sources[0].bets[0];
  f.setTime('2026-11-05T18:20:00.000Z');
  const edited = await f.service.update(initial.id, { ...initial, bettorName: 'Luke', betDate: '2026-11-03',
    partnerId: 'forged', telegramSenderId: 'forged', rawResponse: 'forged', grade: 'WIN' });
  assert.equal(Object.keys(f.data.bets).length, 1);
  assert.equal(edited.bettorName, 'Luke');
  assert.equal(edited.partnerId, 'trevor');
  assert.equal(edited.telegramSenderId, '12345');
  assert.equal(edited.rawResponse, original.text);
  assert.equal(edited.betDate, '2026-11-03');
  assert.equal(edited.gradedAt, '2026-11-05T18:20:00.000Z');
  f.setTime('2026-11-06T18:20:00.000Z');
  const renamed = await f.service.update(initial.id, { ...edited, bettorName: 'Luke B' });
  assert.equal(renamed.gradedAt, edited.gradedAt);
  const ungraded = await f.service.update(initial.id, { ...renamed, grade: 'UNGRADED' });
  assert.equal(ungraded.gradedAt, null);
  for (const changes of [{ bettorName: '' }, { betDate: '2026-02-30' }]) {
    await assert.rejects(f.service.update(initial.id, { ...ungraded, ...changes }), error => error.status === 400);
  }
});

test('deleting updates the current row and audit, survives restart and Telegram edits, and cannot be re-extracted', async () => {
  const f = fixture(); await f.service.tick();
  const source = (await f.service.list()).sources[0];
  const initial = source.bets[0];
  const graded = await f.service.update(initial.id, { ...initial, grade: 'WIN' });
  await assert.rejects(f.service.remove(initial.id, initial), error => error.status === 409);
  f.setFailure(sql => sql.startsWith('INSERT INTO hub_confirm_history'));
  await assert.rejects(f.service.remove(graded.id, graded));
  assert.equal(JSON.parse(f.data.bets[graded.id].payload).deletedAt, null);
  f.setFailure(null);
  await f.service.remove(graded.id, graded, 'trevor');
  const persisted = JSON.parse(f.data.bets[graded.id].payload);
  assert.ok(persisted.deletedAt);
  assert.equal(persisted.pl, 0.91);
  assert.equal(f.data.audit.at(-1)[2], 'delete');
  await f.makeService().tick();
  f.setMessages([{ ...original, updateId: 43, receivedAt: '2026-11-04T18:30:00.000Z' }]);
  await f.service.tick();
  const after = (await f.service.list()).sources[0];
  assert.equal(after.bets.length, 0);
  assert.equal(after.deletedBetCount, 1);
  assert.equal(after.deletionNotifications.length, 1);
  assert.equal(after.deletionNotifications[0].status, 'pending');
  const deletionReceipt = Object.values(f.data.receipts).find(row => row.kind === 'delete');
  assert.equal(deletionReceipt.chat_id, '-5550868176');
  assert.match(JSON.parse(deletionReceipt.payload).text, /was deleted from the bet log\./);
  assert.ok(Object.values(f.data.receipts).filter(row => row.kind !== 'delete').every(row => row.status === 'cancelled'));
  await assert.rejects(f.service.remove(graded.id, { revision: graded.revision + 1 }), /already deleted/);
  assert.equal(Object.values(f.data.receipts).filter(row => row.kind === 'delete').length, 1);
  assert.equal(f.parseCalls, 1);
  await assert.rejects(f.service.retry(after.id, { revision: after.revision }), /will not replace/);
  await assert.rejects(f.service.update(graded.id, { ...graded, revision: graded.revision + 1 }), /deleted/);
});

test('a deletion receipt queue failure rolls back both deletion and cancellation of prior receipts', async () => {
  const f = fixture(); await f.service.tick();
  const bet = (await f.service.list()).sources[0].bets[0];
  f.setFailure(sql => sql.startsWith('INSERT INTO hub_confirm_notifications'));
  await assert.rejects(f.service.remove(bet.id, bet));
  f.setFailure(null);
  assert.equal((await f.service.list()).sources[0].bets.length, 1);
  assert.equal(Object.values(f.data.receipts)[0].status, 'pending');
  assert.equal(JSON.parse(f.data.bets[bet.id].payload).deletedAt, null);
});

test('editing all six fields and grading persists computed P/L with before/after history and rejects stale revisions', async () => {
  const f = fixture(); await f.service.tick();
  const source = (await f.service.list()).sources[0];
  const initial = source.bets[0];
  const edited = await f.service.update(initial.id, { ...initial, betId: 'BOS145', game: 'Other game', team: 'Other team', bet: 'Spread -1.5', risk: '500', odds: '+150', grade: 'WIN', pl: 999999 }, 'trevor');
  assert.equal(edited.pl, 750);
  assert.equal(edited.revision, 2);
  const gradeReceipt = Object.values(f.data.receipts).find(row => row.kind === 'grade');
  assert.match(JSON.parse(gradeReceipt.payload).text, /was graded WIN with net P\/L of \+\$750.00\./);
  assert.equal((await f.makeService().list()).sources[0].bets[0].game, 'Other game');
  assert.equal(f.data.audit.at(-1)[2], 'grade');
  assert.equal(f.data.audit.at(-1)[3], 'trevor');
  assert.equal(JSON.parse(f.data.audit.at(-1)[4]).before.pl, null);
  await assert.rejects(f.service.update(initial.id, initial), error => error.status === 409);
  const partial = await f.service.update(initial.id, { ...edited, grade: 'PARTRETURN', partialReturn: '-25.50' });
  assert.equal(partial.pl, -25.5);
  await assert.rejects(f.service.update(initial.id, { ...partial, betId: 'BAD999' }), /does not exist/);
});

test('audit failure rolls back the financial edit instead of leaving an unaudited grade', async () => {
  const f = fixture(); await f.service.tick();
  const bet = (await f.service.list()).sources[0].bets[0];
  f.setFailure(sql => sql.startsWith('INSERT INTO hub_confirm_history'));
  await assert.rejects(f.service.update(bet.id, { ...bet, grade: 'LOSS' }));
  f.setFailure(null);
  assert.equal((await f.service.list()).sources[0].bets[0].grade, 'UNGRADED');
});

test('a receipt queue failure rolls back the grade, and unchanged grades do not enqueue more messages', async () => {
  const f = fixture(); await f.service.tick();
  const bet = (await f.service.list()).sources[0].bets[0];
  f.setFailure(sql => sql.startsWith('INSERT INTO hub_confirm_notifications'));
  await assert.rejects(f.service.update(bet.id, { ...bet, grade: 'WIN' }));
  f.setFailure(null);
  assert.equal((await f.service.list()).sources[0].bets[0].grade, 'UNGRADED');
  const graded = await f.service.update(bet.id, { ...bet, grade: 'WIN' });
  const count = Object.keys(f.data.receipts).length;
  await f.service.update(bet.id, { ...graded, bettorName: 'Luke' });
  assert.equal(Object.keys(f.data.receipts).length, count);
});

test('a Telegram edit flags review without overwriting parsed bets, user corrections, or grades', async () => {
  const f = fixture(); await f.service.tick();
  const bet = (await f.service.list()).sources[0].bets[0];
  await f.service.update(bet.id, { ...bet, risk: 500, grade: 'WIN' });
  f.setMessages([{ ...original, updateId: 43, text: 'HAN187 changed message $200', receivedAt: '2026-11-04T18:20:00.000Z' }]);
  await f.service.tick();
  const source = (await f.service.list()).sources[0];
  assert.equal(source.status, 'review');
  assert.match(source.issues[0], /edited/);
  assert.equal(source.bets[0].risk, 500);
  assert.equal(source.bets[0].pl, 454.55);
  assert.equal(source.bets[0].rawResponse, original.text);
  assert.equal(source.message.updateId, 43);
  assert.equal(f.parseCalls, 1);
  await assert.rejects(f.service.retry(source.id, { revision: source.revision }), /will not replace/);
});

test('manual entry works without an AI key and cancels an in-flight extraction without overwriting the human bet', async () => {
  const manual = fixture({ configured: false });
  await manual.service.tick();
  const source = (await manual.service.list()).sources[0];
  assert.equal(manual.parseCalls, 0);
  const added = await manual.service.addManual(source.id, { revision: source.revision });
  assert.equal(added.team, 'Hanwha Life Esports');
  assert.equal(added.odds, null);
  await assert.rejects(manual.service.retry(source.id, { revision: 2 }), /model access key/);
  let finish;
  const f = fixture({ parse: message => new Promise(resolve => { finish = () => resolve(validateExtraction(extraction, message)); }) });
  const work = f.service.tick();
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  const processing = (await f.service.list()).sources[0];
  await f.service.addManual(processing.id, { revision: processing.revision });
  finish(); await work;
  const result = (await f.service.list()).sources[0];
  assert.equal(result.status, 'manual');
  assert.equal(result.bets.length, 1);
  assert.equal(result.bets[0].risk, null);
});

test('manual entry uses the selected eligible Bet ID from a multi-ID reply', async () => {
  const f = fixture({ configured: false });
  const otherContext = { ...context, game: { ...context.game, team_a: 'Boston', team_b: 'Toronto', sport: 'hockey' },
    markets: [{ id: 'a:ml', label: 'Boston ML' }] };
  f.setMessages([{ ...original, betIds: ['HAN187', 'BOS145'], contexts: [...original.contexts, { betId: 'BOS145', context: otherContext }] }]);
  const { sources: [source] } = await f.service.list();
  assert.deepEqual(source.eligibleBetIds, ['HAN187', 'BOS145']);
  await assert.rejects(f.service.addManual(source.id, { revision: source.revision, betId: 'BOS999' }), /unavailable for manual entry/);
  const added = await f.service.addManual(source.id, { revision: source.revision, betId: 'BOS145' });
  assert.deepEqual([added.betId, added.game, added.bet, added.sport], ['BOS145', 'Boston vs Toronto', 'Boston ML', 'hockey']);
});

test('failed parsing queues one actionable Telegram alert across automatic retries, manual retries, and restarts', async () => {
  const f = fixture({ parse: async () => { throw Object.assign(new Error('Private provider response'), { confirmSafe: true, retryable: true }); } });
  await f.service.tick();
  let [source] = (await f.service.list()).sources;
  assert.equal(source.status, 'error');
  assert.equal(source.bets.length, 0);
  assert.equal(source.message.text, original.text);
  assert.equal(source.failureNotifications[0].status, 'pending');
  const [alert] = Object.values(f.data.receipts);
  assert.equal(alert.kind, 'failure');
  assert.equal(alert.bet_row_id, null);
  assert.equal(alert.bot_id, '1');
  assert.equal(alert.chat_id, original.chatId);
  assert.match(JSON.parse(alert.payload).text, /Bet ID: HAN187\n.*couldn't parse.*No bet was logged/);
  assert.doesNotMatch(JSON.parse(alert.payload).text, /Private provider response/);
  f.setTime('2026-11-04T18:20:00.000Z');
  await f.makeService().tick();
  [source] = (await f.service.list()).sources;
  await f.service.retry(source.id, { revision: source.revision });
  await f.service.tick();
  assert.equal(f.parseCalls, 3);
  assert.equal(Object.keys(f.data.receipts).length, 1);
});

test('an empty AI extraction alerts the submitter while successful fills only receive their log receipt', async () => {
  const empty = fixture({ extraction: { bets: [], issues: ['Could not identify a wager.'] } });
  await empty.service.tick();
  const [source] = (await empty.service.list()).sources;
  assert.equal(source.status, 'review');
  assert.equal(source.bets.length, 0);
  assert.deepEqual(Object.values(empty.data.receipts).map(receipt => receipt.kind), ['failure']);
  const success = fixture();
  await success.service.tick();
  assert.deepEqual(Object.values(success.data.receipts).map(receipt => receipt.kind), ['logged']);
});

test('unmatched IDs in configured partner chats alert without AI and a corrected Telegram edit can be parsed', async () => {
  const f = fixture({ configured: false, partnersService: { async list() { return [{ id: 'trevor', name: 'Trevor', telegramChannel: original.chatId }]; } } });
  f.setMessages([{ ...original, text: 'BAD999 ML -110 $100', candidateBetIds: ['BAD999'], betIds: [], contexts: [] }]);
  await f.service.tick();
  await f.makeService().tick();
  let [source] = (await f.service.list()).sources;
  assert.equal(source.status, 'review');
  assert.equal(source.partner.id, 'trevor');
  assert.deepEqual(source.eligibleBetIds, []);
  assert.equal(f.parseCalls, 0);
  const [receipt] = Object.values(f.data.receipts);
  assert.match(JSON.parse(receipt.payload).text, /Bet ID: BAD999\n.*couldn't match.*not logged/);
  assert.equal(Object.keys(f.data.receipts).length, 1);
  f.setConfigured(true);
  f.setMessages([{ ...original, updateId: 43, candidateBetIds: ['HAN187'], receivedAt: '2026-11-04T18:20:00.000Z' }]);
  await f.service.tick();
  [source] = (await f.service.list()).sources;
  assert.equal(source.status, 'parsed');
  assert.equal(source.bets.length, 1);
  assert.equal(JSON.parse(receipt.payload).updateId, 42);
});

test('unknown IDs never notify unrelated chats, bot receipts, or messages without a Bet ID', async () => {
  const f = fixture({ partnersService: { async list() { return [{ id: 'trevor', name: 'Trevor', telegramChannel: '@trevor_partner' }]; } } });
  f.setMessages([
    { ...original, chatId: '-999', chat: 'trevor_partner', candidateBetIds: ['BAD999'], betIds: [], contexts: [] },
    { ...original, chatUsername: 'Trevor_Partner', senderId: '1', candidateBetIds: ['BAD999'], betIds: [], contexts: [] },
    { ...original, chatUsername: 'Trevor_Partner', isOwnBot: true, candidateBetIds: ['BAD999'], betIds: [], contexts: [] },
    { ...original, chatUsername: 'Trevor_Partner', text: 'hello', candidateBetIds: [], betIds: [], contexts: [] },
  ]);
  await f.service.tick();
  assert.equal(Object.keys(f.data.sources).length, 0);
  assert.equal(Object.keys(f.data.receipts).length, 0);
  assert.equal(f.parseCalls, 0);
});

test('mixed matched and unmatched IDs keep valid fills and warn only about unavailable IDs', async () => {
  const f = fixture();
  f.setMessages([{ ...original, candidateBetIds: ['HAN187', 'BAD999'], text: `${original.text}\nBAD999 ML -110 $10` }]);
  await f.service.tick();
  const [source] = (await f.service.list()).sources;
  assert.equal(source.status, 'review');
  assert.equal(source.bets.length, 1);
  const alert = Object.values(f.data.receipts).find(receipt => receipt.kind === 'failure');
  assert.match(JSON.parse(alert.payload).text, /Bet ID: BAD999/);
  assert.doesNotMatch(JSON.parse(alert.payload).text, /HAN187/);
});

test('a failed extraction cannot warn after a manual correction wins', async () => {
  let rejectParse;
  const f = fixture({ parse: () => new Promise((resolve, reject) => { rejectParse = reject; }) });
  const work = f.service.tick();
  while (!rejectParse) await new Promise(resolve => setImmediate(resolve));
  const [processing] = (await f.service.list()).sources;
  await f.service.addManual(processing.id, { revision: processing.revision });
  rejectParse(new Error('Provider failed'));
  await work;
  assert.equal((await f.service.list()).sources[0].status, 'manual');
  assert.equal(Object.keys(f.data.receipts).length, 0);
});

test('a warning queue failure rolls back the error transition and recovers with the processing lease', async () => {
  const f = fixture({ parse: async () => { throw new Error('Provider failed'); } });
  f.setFailure(sql => sql.startsWith('INSERT INTO hub_confirm_notifications'));
  await f.service.tick();
  assert.equal(Object.values(f.data.sources)[0].status, 'processing');
  assert.equal(Object.keys(f.data.receipts).length, 0);
  f.setFailure(null); f.setTime('2026-11-04T18:20:00.000Z');
  await f.service.tick();
  assert.equal(Object.values(f.data.sources)[0].status, 'error');
  assert.equal(Object.keys(f.data.receipts).length, 1);
});

test('retryable failures back off and stop at three attempts; a manual retry can requeue an empty reply', async () => {
  const f = fixture({ parse: async () => { throw Object.assign(new Error('Temporary model outage'), { confirmSafe: true, retryable: true }); } });
  await f.service.tick();
  await f.service.tick();
  assert.equal(f.parseCalls, 1);
  f.setTime('2026-11-04T18:20:00.000Z'); await f.service.tick();
  f.setTime('2026-11-04T18:22:00.000Z'); await f.service.tick();
  f.setTime('2026-11-04T18:24:00.000Z'); await f.service.tick();
  assert.equal(f.parseCalls, 3);
  const source = (await f.service.list()).sources[0];
  assert.equal(source.status, 'error');
  await f.service.retry(source.id, { revision: source.revision });
  await f.service.tick();
  assert.equal(f.parseCalls, 4);
});

test('missing fields create review rows and a competing parser instance makes no paid call', async () => {
  const f = fixture({ extraction: { bets: [{ ...extraction.bets[0], risk: null }], issues: ['Missing risk.'] } });
  await f.service.tick();
  const source = (await f.service.list()).sources[0];
  assert.equal(source.status, 'review');
  assert.equal(source.bets[0].complete, false);
  await assert.rejects(f.service.update(source.bets[0].id, { ...source.bets[0], grade: 'WIN' }), /Complete/);
  const competing = fixture({ acquired: 0 });
  await competing.service.tick();
  assert.equal(competing.parseCalls, 0);
});


test('partner reports read complete fills, reflect grades and omit deleted bets', async () => {
  const f = fixture({ extraction: { bets: [extraction.bets[0], { ...extraction.bets[0], risk: 200, odds: 150 },
    { ...extraction.bets[0], risk: null }], issues: [] } });
  await f.service.tick();
  const pending = await f.service.listReportBets();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map(bet => [bet.betId, bet.partnerId, bet.stake, bet.odds, bet.status, bet.settledProfit]), [
    ['HAN187', 'trevor', 1, -110, 'UNGRADED', null], ['HAN187', 'trevor', 200, 150, 'UNGRADED', null],
  ]);
  assert.notEqual(pending[0].id, pending[1].id);
  assert.equal(pending[0].telegramChatId, undefined);
  const raw = await f.service.listReportBets({ includeIncomplete: true });
  assert.equal(raw.length, 3);
  assert.equal(raw[0].sport, 'lol');
  assert.equal(raw[0].league, 'Worlds');
  assert.equal(raw[0].rawResponse, original.text);
  assert.equal(raw[2].stake, null);
  const [first, second] = (await f.service.list()).sources[0].bets;
  const win = await f.service.update(second.id, { ...second, grade: 'WIN' });
  await f.service.update(first.id, { ...first, grade: 'LOSS' });
  assert.deepEqual((await f.service.listReportBets()).map(bet => bet.settledProfit), [-1, 300]);
  await f.service.remove(win.id, win);
  assert.deepEqual((await f.service.listReportBets()).map(bet => bet.id), [first.id]);
  assert.ok((await f.service.listReportBets({ includeIncomplete: true })).every(bet => bet.id !== win.id));
  assert.equal(f.parseCalls, 1);
});

test('a fill linked to a manual send can be graded and included in partner accounting', async () => {
  const betId = 'CHI145';
  const send = { betId, context: { manualText: 'Chiefs -3.5 vs Broncos. Play to -110.',
    game: { sport: 'other' }, markets: [], recipients: context.recipients } };
  const f = fixture({
    sendsService: { async findByBetIds(ids) { return ids.includes(betId) ? [send] : []; } },
    extraction: { bets: [{ betId, game: 'Chiefs vs Broncos', team: 'Chiefs', bet: 'Chiefs -3.5', risk: 110, odds: -110 }], issues: [] },
  });
  f.setMessages([{ ...original, text: `${betId} $110 -110`, betIds: [betId], contexts: [send] }]);
  await f.service.tick();
  const [source] = (await f.service.list()).sources;
  const [bet] = source.bets;
  assert.equal(source.status, 'parsed');
  assert.equal(bet.gameAt, null);
  assert.equal(bet.partnerId, 'trevor');
  await f.service.update(bet.id, { ...bet, grade: 'WIN' });
  const [report] = await f.service.listReportBets();
  assert.deepEqual([report.betId, report.sport, report.settledProfit], [betId, 'other', 100]);
});

test('partner report applies the current global split to pending and settled historical bets', async () => {
  let splitPercent = 50;
  const f = fixture({
    partnersService: { async list() { return [{ id: 'current-partner', legacyIds: ['trevor'], splitPercent }]; } },
    extraction: { bets: [{ ...extraction.bets[0], risk: 1000, odds: 100 }], issues: [] },
  });
  await f.service.tick();
  const [first] = (await f.service.list()).sources[0].bets;
  const win = await f.service.update(first.id, { ...first, grade: 'WIN' });
  f.setMessages([{ ...original, messageId: 11, updateId: 43 }]);
  await f.service.tick();
  // Simulate an old per-bet override carried over from the previous release.
  const saved = f.data.bets[first.id];
  saved.payload = JSON.stringify({ ...JSON.parse(saved.payload), splitBps: 10000 });
  const [settled, pending] = await f.service.listReportBets();
  assert.deepEqual([settled.splitPercent, settled.stake, settled.settledProfit, settled.yourShare], [50, 1000, 1000, 500]);
  assert.deepEqual([pending.splitPercent, pending.yourRisk, pending.yourShare], [50, 500, null]);
  splitPercent = 12.5;
  const updated = await f.makeService().listReportBets({ includeIncomplete: true });
  assert.deepEqual(updated.map(bet => bet.splitPercent), [12.5, 12.5]);
  assert.deepEqual(updated.map(bet => bet.yourRisk), [125, 125]);
  assert.equal(updated[0].yourShare, 125);
  assert.equal(saved.revision, win.revision);
  const loss = await f.service.update(first.id, { ...win, grade: 'LOSS', risk: 1000.04 });
  assert.equal((await f.service.listReportBets())[0].yourShare, -125.01);
  await f.service.update(first.id, { ...loss, grade: 'PARTRETURN', partialReturn: 70.04 });
  assert.equal((await f.service.listReportBets())[0].yourShare, 8.76);
  splitPercent = 0;
  assert.ok((await f.service.listReportBets()).every(bet => bet.yourRisk === 0));
});

for (const league of ['NCAA (men’s)', 'WJC-20']) {
  test(`Luke report preserves original ${league} fills through voids and resettlements`, () => checkLukeHistory(league));
}

async function checkLukeHistory(league) {
  const { lukeRows } = require('../src/features/luke/lukeAllocation');
  let splitPercent = 50;
  const gameContext = { ...context, game: { ...context.game, sport: 'hockey', league } };
  const f = fixture({ extraction: { bets: [{ ...extraction.bets[0], risk: 10000, odds: -200 }], issues: [] },
    partnersService: { async list() { return [{ id: 'trevor', name: 'Trevor', splitPercent }]; } },
    sendsService: { async findByBetIds() { return [{ betId: 'HAN187', context: gameContext }]; } } });
  f.setMessages([{ ...original, contexts: [{ betId: 'HAN187', context: gameContext }] }]);
  await f.service.tick();
  const [bet] = (await f.service.list()).sources[0].bets;
  const voided = await f.service.update(bet.id, { ...bet, grade: 'VOID', risk: 500, odds: 100 });
  let [reported] = await f.service.listReportBets({ includeOriginal: true, includeIncomplete: true });
  assert.equal(reported.originalStake, 10000);
  assert.equal(reported.originalOdds, -200);
  assert.equal(reported.settledProfit, 0);
  assert.equal(reported.stake, 500);
  assert.equal(lukeRows([reported])[0].lukeRisk, 2250);
  assert.equal(lukeRows([reported])[0].lukeProfit, 0);
  await f.service.update(bet.id, { ...voided, grade: 'PARTRETURN', partialReturn: 1250 });
  [reported] = await f.makeService().listReportBets({ includeOriginal: true, includeIncomplete: true });
  assert.equal(reported.originalStake, 10000);
  assert.equal(reported.originalOdds, -200);
  assert.equal(reported.originalFromHistory, true);
  assert.equal(reported.settledProfit, 1250);
  assert.equal(reported.splitPercent, 50);
  const [row] = lukeRows([reported]);
  assert.equal(row.totalAmount, 5000);
  assert.equal(row.confirmsProfit, 625);
  assert.equal(row.lukeRisk, 2250);
  assert.equal(row.lukeProfit, 281.25);
  splitPercent = 25;
  const [updated] = lukeRows(await f.service.listReportBets({ includeOriginal: true, includeIncomplete: true }));
  assert.equal(updated.totalAmount, 2500);
  assert.equal(updated.confirmsProfit, 312.5);
  assert.equal(updated.lukeRisk, 1125);
  assert.equal(updated.lukeProfit, 140.63);
}

test('orphaned send IDs and Telegram fallback IDs use the saved partner’s chat identity in reports', async () => {
  let registry = [{ id: 'kenny-current', name: 'kenny_partner', telegramChannel: '-5550868176', splitPercent: 50 }];
  const f = fixture({ partnersService: { async list() { return registry; } } });
  const first = { ...original, chat: 'kenny_partner', chatUsername: 'Kenny_Partner' };
  const second = { ...first, updateId: 43, messageId: 11, contexts: [{ betId: 'HAN187',
    context: { ...context, recipients: [], deliveries: [{ chatId: first.chatId }] } }] };
  const unrelated = { ...original, updateId: 44, messageId: 12, chatId: '-5550000000', chat: 'kenny_partner',
    contexts: [{ betId: 'HAN187', context: { ...context, recipients: [], deliveries: [{ chatId: '-5550000000' }] } }] };
  f.setMessages([first, second, unrelated]);
  await f.service.tick();
  const [older, fallback, other] = await f.service.listReportBets();
  for (const bet of [older, fallback]) {
    assert.equal(bet.partnerId, 'kenny-current');
    assert.equal(bet.partnerName, 'kenny_partner');
    assert.equal(bet.yourRisk, 0.50);
  }
  assert.equal(other.partnerId, 'telegram:-5550000000');
  assert.equal(other.yourRisk, 1);
  assert.equal(JSON.parse(f.data.bets[older.id].payload).partnerId, 'trevor');
  assert.equal(JSON.parse(f.data.bets[fallback.id].payload).partnerId, `telegram:${first.chatId}`);

  registry = [{ ...registry[0], telegramChannel: '@kenny_partner' }];
  assert.deepEqual((await f.service.listReportBets({ includeIncomplete: true })).map(bet => bet.partnerId),
    ['kenny-current', 'kenny-current', 'telegram:-5550000000']);
  registry.push({ ...registry[0], id: 'different-partner' });
  assert.equal((await f.service.listReportBets())[0].partnerId, 'trevor');
});
