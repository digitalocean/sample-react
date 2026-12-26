const { createHash, randomUUID, randomInt } = require('node:crypto');
const { mysqlOptions } = require('./lol.cjs');
const { allMarkets, gameDescription } = require('../src/features/bets/markets');
const { chatId } = require('./telegram.cjs');
const { createWebhookDelivery } = require('./webhook-delivery.cjs');
const { sanitizeWebhookDiagnostic } = require('./webhook-diagnostics.cjs');
const { easternInstant } = require('../src/features/bets/scheduleTime');
const invalid = message => Object.assign(new Error(message), { status: 400 });
function text(value, max = 200, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw invalid('Invalid or missing draft field.');
  return value.trim();
}
function manualInstructions(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) {
    throw invalid('Enter bet instructions of up to 2,000 characters.');
  }
  return value.trim();
}
function normalizeGame(raw) {
  if (!raw || !['lol', 'hockey'].includes(raw.sport)) throw invalid('Select a supported game.');
  const game = { sport: raw.sport };
  for (const key of ['match_id', 'game_id']) game[key] = text(raw[key] == null ? '' : String(raw[key]), 100);
  if (!game.match_id && !game.game_id) throw invalid('This game has no match or game ID.');
  for (const key of ['team_a', 'team_b', 'league', 'begin_at']) game[key] = text(raw[key], 200, true);
  if (!Number.isFinite(Date.parse(game.begin_at.replace(' ', 'T')))) throw invalid('Invalid game start time.');
  if (game.sport === 'hockey') {
    for (const key of ['winoddsfulltime', 'away_winoddsfulltime']) game[key] = Number.isFinite(raw[key]) && Math.abs(raw[key]) >= 100 ? raw[key] : null;
    for (const period of ['full_game', 'reg_time']) for (const direction of ['o', 'u']) for (let line = 4; line <= 8; line += 0.5) {
      const key = `${period}_${direction}${line}`;
      game[key] = Number.isFinite(raw[key]) && Math.abs(raw[key]) >= 100 ? raw[key] : null;
    }
    for (const key of ['reg_time_home_win_prob', 'reg_time_draw_prob', 'reg_time_away_win_prob']) game[key] = Number.isFinite(raw[key]) && raw[key] >= 0 && raw[key] <= 1 ? raw[key] : null;
    for (const key of ['goalie_team', 'goalie_opp']) game[key] = text(raw[key] == null ? '' : String(raw[key]), 200);
    game.publishedAt = text(raw.publishedAt, 100);
    return game;
  }
  game.series_format = ['BO1', 'BO3', 'BO5'].includes(raw.series_format) ? raw.series_format : null;
  for (const key of ['xgb_map1', 'bo3_price', 'bo5_price']) game[key] = Number.isFinite(raw[key]) && Math.abs(raw[key]) >= 100 ? raw[key] : null;
  for (const side of ['a', 'b']) for (const role of ['adc', 'sup', 'mid', 'jun', 'top']) game[`${side}_${role}`] = text(raw[`${side}_${role}`], 200);
  game.publishedAt = text(raw.publishedAt, 100);
  return game;
}
function gameKey(game) {
  if (game.sport === 'hockey') return createHash('sha256').update(JSON.stringify([game.sport, game.match_id || `game:${game.game_id}`, game.team_a, game.team_b, game.goalie_team, game.goalie_opp])).digest('hex');
  return createHash('sha256').update(JSON.stringify([game.sport, game.match_id || `game:${game.game_id}`, game.team_a, game.team_b, ...['a', 'b'].flatMap(side => ['adc', 'sup', 'mid', 'jun', 'top'].map(role => game[`${side}_${role}`]))])).digest('hex');
}
function chooseMarkets(game, ids) {
  const catalog = new Map(allMarkets(game).filter(market => market.available).map(market => [market.id, market]));
  if (!Array.isArray(ids) || !ids.length || ids.length > (game.sport === 'hockey' ? catalog.size : 60) || ids.some(id => typeof id !== 'string')) throw invalid('Select at least one market.');
  return [...new Set(ids)].map(id => {
    const market = catalog.get(id);
    if (!market) throw invalid('A selected market is unavailable for this game.');
    return { id, label: market.label, fair: market.fair ?? null, needsLine: !!market.needsLine, line: market.line || '', playTo: '' };
  });
}
function editDraft(draft, input) {
  if (!Array.isArray(input?.recipients) || input.recipients.length > 100) throw invalid('Invalid partners.');
  const recipients = input.recipients.map(partner => ({ id: text(partner?.id, 100, true), name: text(partner?.name, 200, true), telegramChannel: text(partner?.telegramChannel, 200) }));
  const next = { ...draft, recipients, notes: text(input.notes, 2000) };
  if (draft.manualText) return { ...next, manualText: manualInstructions(input.manualText) };
  if (!Array.isArray(input.markets) || !input.markets.length || input.markets.length > draft.markets.length) throw invalid('Keep at least one market, or remove the card.');
  const current = new Map(draft.markets.map(market => [market.id, market]));
  const seen = new Set();
  const markets = input.markets.map(edit => {
    const existing = current.get(edit?.id);
    if (!existing || seen.has(edit.id)) throw invalid('Invalid or duplicate market.');
    seen.add(edit.id);
    const playTo = text(edit.playTo, 16);
    if (playTo && (!/^[+-]?\d+$/.test(playTo) || Math.abs(Number(playTo)) < 100 || Math.abs(Number(playTo)) > 1000000)) throw invalid(`Enter American odds of +100 or greater, or -100 or lower, for ${existing.label}.`);
    const line = existing.needsLine ? text(edit.line, 16) : existing.line;
    if (existing.needsLine && line && (!/^\d+(?:\.\d+)?$/.test(line) || Number(line) <= 0 || Number(line) > 1000)) throw invalid(`Enter a positive total for ${existing.label}.`);
    return { ...existing, playTo, line };
  });
  return { ...next, markets };
}
function teamPrefix(draft) {
  const side = draft.markets.find(market => /^[ab]:/.test(market.id))?.id[0] || 'a';
  const name = draft.manualText || draft.game[`team_${side}`];
  const letters = name.normalize('NFKD').replace(/[^a-z]/gi, '').toUpperCase().slice(0, 3);
  return (draft.manualText && !letters ? 'MAN' : letters).padEnd(3, 'X');
}
function telegramText(draft, { includeGoalies = false } = {}) {
  const header = `Bet ID: ${draft.betId}`;
  const notes = draft.notes ? ['', `Notes: ${draft.notes}`] : [];
  if (draft.manualText) return [header, '', draft.manualText, ...notes].join('\n');
  for (const market of draft.markets) {
    if (!market.playTo) throw invalid(`Enter a play-to price for ${market.label} before sending.`);
    if (market.needsLine && !market.line) throw invalid(`Enter a total for ${market.label} before sending.`);
  }
  const timestamp = draft.game.begin_at.trim().replace(' ', 'T');
  const start = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? timestamp : `${timestamp}Z`);
  const when = start.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const message = [
    header,
    `${draft.game.team_a} vs ${draft.game.team_b}`,
    `${gameDescription(draft.game, { includeGoalies })} · ${when}`,
    '',
    ...draft.markets.map(market => `• ${market.label}${market.needsLine ? ` ${market.line}` : ''} · Play to ${Number(market.playTo) > 0 ? '+' : ''}${Number(market.playTo)}`),
    ...notes,
  ].join('\n');
  if (!includeGoalies && message.length > 4096) throw invalid('This card exceeds Telegram’s 4,096-character limit. Shorten the notes or remove some markets.');
  return message;
}
function requireIdle(draft) {
  if (draft.deliveries?.some(delivery => delivery.status === 'sending')) throw Object.assign(new Error('A send is in progress or awaiting delivery confirmation. Refresh Sends and check delivery status.'), { status: 409 });
}
function webhookPayload(draft, partner, deliveryId, message, sentAt) {
  const timestamp = draft.game.begin_at?.replace(' ', 'T');
  const start = timestamp ? new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? timestamp : `${timestamp}Z`) : null;
  return { event: 'bet.sent', version: 1, deliveryId, BETID: draft.betId, partnerName: partner.name, sentAt,
    match: draft.manualText ? null : `${draft.game.team_a} vs ${draft.game.team_b}`,
    gameDate: start ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(start) : null,
    sport: draft.game.sport, league: draft.game.league || '', instructions: draft.manualText || message,
    markets: draft.markets.map(({ id, label, line, playTo }) => ({ id, label, line, playTo })), notes: draft.notes };
}
function createSendsService({ env = process.env, createPool, partnersService, sendGroupsService, webhookDelivery = createWebhookDelivery(), now = () => new Date(), clock = Date.now,
  logger = console, makeId = randomUUID, numberStart = () => randomInt(1000) } = {}) {
  let pool;
  let schema;
  async function database() {
    if (!pool) pool = (createPool || require('mysql2/promise').createPool)(mysqlOptions(env));
    if (!schema) schema = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS hub_send_drafts (
      id VARCHAR(36) PRIMARY KEY, game_key CHAR(64) NOT NULL UNIQUE,
      revision INT NOT NULL DEFAULT 1, payload JSON NOT NULL,
      created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      )`);
      // Keep reservations after a card is removed so an old reply cannot identify a new send.
      await pool.query(`CREATE TABLE IF NOT EXISTS hub_send_ids (
        bet_id CHAR(6) PRIMARY KEY, draft_id VARCHAR(36) NOT NULL UNIQUE
      )`);
    })().catch(error => { schema = null; throw error; });
    await schema;
    return pool;
  }
  const decode = row => ({ ...(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload), revision: row.revision });
  async function transaction(work) {
    const db = await database();
    const connection = await db.getConnection();
    try { await connection.beginTransaction(); const result = await work(connection); await connection.commit(); return result; }
    catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }
  async function identify(connection, draft) {
    if (draft.betId) return draft;
    const [[reserved]] = await connection.execute('SELECT bet_id FROM hub_send_ids WHERE draft_id = ?', [draft.id]);
    let betId = reserved?.bet_id;
    const prefix = teamPrefix(draft);
    const start = numberStart();
    for (let offset = 0; !betId && offset < 1000; offset++) {
      const candidate = `${prefix}${String((start + offset) % 1000).padStart(3, '0')}`;
      try {
        await connection.execute('INSERT INTO hub_send_ids (bet_id, draft_id) VALUES (?, ?)', [candidate, draft.id]);
        betId = candidate;
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
      }
    }
    if (!betId) throw Object.assign(new Error(`All 1,000 send IDs for ${prefix} have been used.`), { status: 409 });
    const next = { ...draft, betId };
    // Assigning metadata leaves the editable draft revision intact.
    await connection.execute('UPDATE hub_send_drafts SET payload = ? WHERE id = ?', [JSON.stringify(next), draft.id]);
    return next;
  }
  async function resolveRecipients(recipients) {
    if (!Array.isArray(recipients) || recipients.some(partner => !partner || typeof partner.id !== 'string')) throw invalid('Invalid partners.');
    const partners = partnersService ? await partnersService.list() : null;
    const resolved = recipients.map(recipient => {
      if (!partners) return recipient;
      const partner = partners.find(item => item.id === recipient.id || item.legacyIds?.includes(recipient.id));
      if (!partner) throw invalid('A selected partner no longer exists. Refresh Sends.');
      return { id: partner.id, name: partner.name, telegramChannel: partner.telegramChannel, webhook: partner.webhook };
    });
    if (!resolved.length) throw invalid('Select at least one partner / Telegram group before sending.');
    for (const partner of resolved) {
      try { chatId(partner.telegramChannel); }
      catch { throw invalid(`Add a numeric Telegram chat ID or public @channel for ${partner.name} in Partner Accounting. Invite links cannot receive messages.`); }
    }
    return [...new Map(resolved.map(partner => [partner.id, partner])).values()];
  }
  async function scheduleOptions(input, telegram) {
    if (!telegram) throw invalid('Configure the Telegram bot in DigitalOcean runtime settings first.');
    let scheduledAt;
    try { scheduledAt = easternInstant(input?.scheduledLocal); } catch (error) { throw invalid(error.message); }
    if (Date.parse(scheduledAt) <= now().getTime()) throw invalid('Choose a future send time in Eastern time.');
    const group = input.groupId ? (await sendGroupsService.list()).find(item => item.id === input.groupId) : null;
    if (input.groupId && !group) throw invalid('This send group no longer exists. Refresh Send Groups.');
    if (group && input.groupRevision !== undefined && group.revision !== input.groupRevision) throw Object.assign(new Error('This group changed. Refresh Sends before scheduling.'), { status: 409 });
    let recipients = input.recipients;
    if (group) {
      const partners = await partnersService.list();
      recipients = group.partnerIds.map(partnerId => {
        const partner = partners.find(item => item.id === partnerId);
        if (!partner) throw invalid('A partner in this group no longer exists. Update the group before scheduling.');
        return partner;
      });
    }
    // Validate editable fields before resolving destinations from central records.
    if (!Array.isArray(recipients) || recipients.length > 100) throw invalid('Invalid partners.');
    recipients = await resolveRecipients(recipients);
    return { scheduledAt, group, recipients };
  }
  async function prepareSchedule(connection, id, input, { scheduledAt, group, recipients }, batchId) {
    const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw Object.assign(new Error('This draft no longer exists. Refresh Sends.'), { status: 404 });
    if (input.revision !== row.revision) throw Object.assign(new Error('This draft changed on another screen. Refresh Sends before scheduling.'), { status: 409 });
    const current = await identify(connection, decode(row));
    requireIdle(current);
    const next = editDraft(current, { ...input, recipients });
    telegramText(next);
    const schedules = [...(current.schedules || [])];
    if (schedules.length >= 100) throw invalid('This card already has 100 scheduled sends. Create a new card.');
    if (schedules.some(item => item.status === 'pending' && item.scheduledAt === scheduledAt &&
      JSON.stringify(item.snapshot.recipients.map(partner => partner.id).sort()) === JSON.stringify(recipients.map(partner => partner.id).sort()))) {
      throw Object.assign(new Error('This selection is already scheduled for that time.'), { status: 409 });
    }
    schedules.push({ id: makeId(), ...(batchId ? { batchId } : {}), groupId: group?.id || null, groupName: group?.name || 'Selected partners',
      scheduledAt, status: 'pending', createdAt: now().toISOString(),
      snapshot: { markets: next.markets, manualText: next.manualText, notes: next.notes, recipients: next.recipients } });
    const draft = { ...next, schedules, updatedAt: now().toISOString(), revision: row.revision + 1 };
    return draft;
  }
  const service = {
    async findByBetIds(ids) {
      if (!ids.length) return [];
      const db = await database();
      const [rows] = await db.execute(`SELECT ids.bet_id, ids.draft_id, drafts.payload
        FROM hub_send_ids ids LEFT JOIN hub_send_drafts drafts ON drafts.id = ids.draft_id
        WHERE ids.bet_id IN (${ids.map(() => '?').join(', ')})`, ids);
      return rows.map(row => {
        const context = row.payload == null ? null : typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        if (context?.deliveryRecipients) context.recipients = [...new Map([...context.recipients, ...context.deliveryRecipients]
          .map(partner => [`${partner.id}\n${partner.telegramChannel}`, partner])).values()];
        return { betId: row.bet_id, draftId: row.draft_id, context };
      });
    },
    async list() {
      const db = await database();
      const [rows] = await db.query('SELECT payload, revision FROM hub_send_drafts ORDER BY created_at DESC, id');
      const drafts = [];
      for (const row of rows) {
        const draft = decode(row);
        if (draft.betId) drafts.push(draft);
        else {
          const identified = await transaction(async connection => {
            const [[current]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [draft.id]);
            return current ? identify(connection, decode(current)) : null;
          });
          if (identified) drafts.push(identified);
        }
      }
      return drafts;
    },
    async add(input) {
      if (Object.hasOwn(input ?? {}, 'manualText')) {
        const manualText = manualInstructions(input.manualText);
        const id = makeId();
        const createdAt = now().toISOString();
        const draft = {
          id, manualText, game: { sport: 'other' }, markets: [], notes: '', recipients: [],
          status: 'draft', createdAt, updatedAt: createdAt,
        };
        const key = createHash('sha256').update(`manual:${id}`).digest('hex');
        return transaction(async connection => {
          await connection.execute('INSERT INTO hub_send_drafts (id, game_key, payload) VALUES (?, ?, ?)', [id, key, JSON.stringify(draft)]);
          return identify(connection, { ...draft, revision: 1 });
        });
      }
      const game = normalizeGame(input?.game);
      const selected = chooseMarkets(game, input?.marketIds);
      const key = gameKey(game);
      return transaction(async connection => {
        const draft = { id: makeId(), game, markets: selected, notes: '', recipients: [], status: 'draft', createdAt: now().toISOString(), updatedAt: now().toISOString() };
        await connection.execute('INSERT INTO hub_send_drafts (id, game_key, payload) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE game_key = game_key', [draft.id, key, JSON.stringify(draft)]);
        const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE game_key = ? FOR UPDATE', [key]);
        const existing = await identify(connection, decode(row));
        requireIdle(existing);
        // Existing prices and publication snapshot stay intact when more markets are selected.
        const additions = chooseMarkets(existing.game, input.marketIds).filter(market => !existing.markets.some(old => old.id === market.id));
        if (!additions.length) return existing;
        const next = { ...existing, markets: [...existing.markets, ...additions], updatedAt: now().toISOString(), revision: existing.revision + 1 };
        await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE game_key = ?', [JSON.stringify(next), key]);
        return next;
      });
    },
    async update(id, input) {
      return transaction(async connection => {
        const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw Object.assign(new Error('This draft no longer exists. Refresh Sends.'), { status: 404 });
        if (input?.revision !== row.revision) throw Object.assign(new Error('This draft changed on another screen. Refresh Sends before editing again.'), { status: 409 });
        requireIdle(decode(row));
        const next = { ...editDraft(await identify(connection, decode(row)), input), updatedAt: now().toISOString(), revision: row.revision + 1 };
        await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(next), id]);
        return next;
      });
    },
    async schedule(id, input, telegram) {
      const options = await scheduleOptions(input, telegram);
      return transaction(async connection => {
        const draft = await prepareSchedule(connection, id, input, options);
        await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(draft), id]);
        return draft;
      });
    },
    async scheduleBatch(input, telegram) {
      if (!Array.isArray(input?.drafts) || !input.drafts.length || input.drafts.length > 100 ||
        input.drafts.some(draft => !draft || typeof draft.id !== 'string' || !draft.id || draft.id.length > 36) ||
        new Set(input.drafts.map(draft => draft.id)).size !== input.drafts.length) {
        throw invalid('Select between 1 and 100 different bets to schedule.');
      }
      if (!input.groupId) throw invalid('Choose a send group for this batch.');
      const options = await scheduleOptions(input, telegram);
      const batchId = makeId();
      return transaction(async connection => {
        const drafts = [];
        // Lock cards in a consistent order and validate every snapshot before saving any schedule.
        for (const inputDraft of [...input.drafts].sort((a, b) => a.id.localeCompare(b.id))) {
          try { drafts.push(await prepareSchedule(connection, inputDraft.id, inputDraft, options, batchId)); }
          catch (error) {
            if ([400, 404, 409].includes(error.status)) error.message = `Batch not scheduled (selected bet ${input.drafts.indexOf(inputDraft) + 1}): ${error.message}`;
            throw error;
          }
        }
        for (const draft of drafts) {
          await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(draft), draft.id]);
        }
        return drafts;
      });
    },
    async cancelSchedule(id, input) {
      return transaction(async connection => {
        const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw Object.assign(new Error('This draft no longer exists. Refresh Sends.'), { status: 404 });
        if (input?.revision !== row.revision) throw Object.assign(new Error('This draft changed. Refresh Sends before cancelling.'), { status: 409 });
        const current = decode(row);
        const schedule = current.schedules?.find(item => item.id === input.scheduleId);
        if (schedule?.status !== 'pending') throw Object.assign(new Error('This send has already started or was cancelled. Refresh Sends.'), { status: 409 });
        const draft = { ...current, schedules: current.schedules.map(item => item.id === schedule.id ? { ...item, status: 'cancelled' } : item), revision: row.revision + 1 };
        await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(draft), id]);
        return draft;
      });
    },
    async processDue(telegram) {
      const drafts = await service.list();
      const results = await Promise.allSettled(drafts.map(async draft => {
        // A process can stop after reserving deliveries. Preserve uncertainty
        // rather than sending those messages twice, and unblock later groups.
        if (draft.schedules?.some(item => item.status === 'processing' && now().getTime() - Date.parse(item.lastActivityAt || item.startedAt) > 600000)) {
          await transaction(async connection => {
            const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [draft.id]);
            if (!row) return;
            const current = decode(row);
            const stale = current.schedules.filter(item => item.status === 'processing' && now().getTime() - Date.parse(item.lastActivityAt || item.startedAt) > 600000);
            if (!stale.length) return;
            const keys = new Set(stale.flatMap(item => item.deliveryKeys));
            const deliveries = current.deliveries.map(item => keys.has(item.key) && item.status === 'sending' ? { ...item, status: 'uncertain', error: 'Scheduled delivery was interrupted. Check the partner chat before retrying.' } : item);
            const schedules = current.schedules.map(item => stale.some(old => old.id === item.id) ? { ...item,
              status: deliveries.filter(delivery => item.deliveryKeys.includes(delivery.key)).every(delivery => delivery.status === 'sent') ? 'sent' : 'uncertain', finishedAt: now().toISOString() } : item);
            await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify({ ...current, schedules, deliveries }), draft.id]);
          });
        }
        const due = (draft.schedules || []).filter(item => item.status === 'pending' && Date.parse(item.scheduledAt) <= now().getTime())
          .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
        for (const schedule of due) {
          try { await service.send(draft.id, null, telegram, schedule.id); }
          catch (error) {
            // Busy cards and transient database errors stay queued. Invalid
            // recipients/configuration fail visibly, without retrying every tick.
            if (error.status !== 400) continue;
            await transaction(async connection => {
              const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [draft.id]);
              if (!row) return;
              const current = decode(row);
              const next = { ...current, schedules: current.schedules.map(item => item.id === schedule.id && item.status === 'pending' ? { ...item, status: 'failed', error: error.message } : item) };
              await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(next), draft.id]);
            });
          }
        }
      }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
    async send(id, input, telegram, scheduleId) {
      if (!telegram) throw invalid('Configure the Telegram bot in DigitalOcean runtime settings first.');
      // Reserve delivery in a committed transaction before contacting Telegram. The
      // fingerprint prevents repeat clicks/retries from duplicating confirmed sends.
      const prepared = await transaction(async connection => {
        const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw Object.assign(new Error('This draft no longer exists. Refresh Sends.'), { status: 404 });
        const current = decode(row);
        const schedule = scheduleId && current.schedules?.find(item => item.id === scheduleId);
        if (scheduleId && (schedule?.status !== 'pending' || Date.parse(schedule.scheduledAt) > now().getTime())) return { skip: true, draft: current };
        if (!scheduleId && input?.revision !== row.revision) throw Object.assign(new Error('This draft changed on another screen. Refresh Sends before sending.'), { status: 409 });
        requireIdle(decode(row));
        const identified = await identify(connection, current);
        const next = schedule ? editDraft({ ...identified, ...schedule.snapshot }, schedule.snapshot) : editDraft(identified, input);
        next.recipients = await resolveRecipients(next.recipients);
        const destinations = new Map();
        for (const partner of next.recipients) {
          let channel;
          try { channel = chatId(partner.telegramChannel); }
          catch { throw invalid(`Add a numeric Telegram chat ID or public @channel for ${partner.name} in Partner Accounting. Invite links cannot receive messages.`); }
          destinations.set(channel.toLowerCase(), { name: partner.name, channel });
        }
        const message = telegramText(next);
        // Keep the original hockey delivery key so this formatting change cannot resend an existing delivery.
        const fingerprintText = next.game.sport === 'hockey' ? telegramText(next, { includeGoalies: true }) : message;
        const fingerprint = createHash('sha256').update(fingerprintText).digest('hex');
        const deliveries = [...(next.deliveries || [])];
        const pending = [];
        const deliveryKeys = [];
        for (const { name, channel } of destinations.values()) {
          const key = createHash('sha256').update(`${channel.toLowerCase()}\n${fingerprint}`).digest('hex');
          deliveryKeys.push(key);
          const previous = deliveries.find(delivery => delivery.key === key);
          if (previous?.status === 'sent' || previous?.status === 'uncertain') continue;
          const delivery = { key, name, channel, status: 'sending', attemptedAt: now().toISOString() };
          if (previous) deliveries.splice(deliveries.indexOf(previous), 1, delivery);
          else deliveries.push(delivery);
          pending.push(delivery);
        }
        for (const partner of next.recipients.filter(item => item.webhook?.enabled)) {
          const channel = partner.webhook.url;
          const key = createHash('sha256').update(`webhook\n${partner.id}\n${channel}\n${fingerprint}`).digest('hex');
          deliveryKeys.push(key);
          const previous = deliveries.find(delivery => delivery.key === key);
          if (previous?.status === 'sent') continue;
          const payload = previous?.payload || webhookPayload(next, partner, key, message, now().toISOString());
          const delivery = { key, transport: 'webhook', partnerId: partner.id, name: partner.name, channel, payload,
            attempts: Array.isArray(previous?.attempts) ? previous.attempts : [], status: 'sending', attemptedAt: now().toISOString() };
          if (previous) deliveries.splice(deliveries.indexOf(previous), 1, delivery); else deliveries.push(delivery);
          pending.push(delivery);
        }
        const deliveryRecipients = [...new Map([...(current.deliveryRecipients || []), ...next.recipients]
          .map(partner => [`${partner.id}\n${partner.telegramChannel}`, partner])).values()];
        const draft = { ...(schedule ? current : next), deliveries, deliveryRecipients, updatedAt: now().toISOString(), revision: row.revision + 1,
          ...(schedule ? { schedules: current.schedules.map(item => item.id === schedule.id ? { ...item, status: 'processing', startedAt: now().toISOString(), deliveryKeys } : item) } : {}) };
        await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(draft), id]);
        return { draft, pending, message };
      });
      if (prepared.skip) return prepared.draft;
      let draft = prepared.draft;
      for (const delivery of prepared.pending) {
        const attemptStarted = clock();
        const attemptedAt = now().toISOString();
        let outcome, webhookDiagnostic, webhookStage = 'configuration';
        try {
          if (delivery.transport === 'webhook') {
            const secret = await partnersService?.getWebhookSecret?.(delivery.partnerId, delivery.channel);
            webhookStage = 'request';
            const result = await webhookDelivery.send({ url: delivery.channel, deliveryId: delivery.key, payload: delivery.payload, ...(secret ? { secret } : {}) });
            webhookDiagnostic = result?.diagnostic || { stage: 'complete', code: 'OK' };
            outcome = { status: 'sent', sentAt: now().toISOString(), error: null };
          } else {
            const result = await telegram.sendMessage({ chatId: delivery.channel, text: prepared.message });
            outcome = { status: 'sent', sentAt: now().toISOString(), error: null, messageId: result.message.messageId, ...(result.message.chatId ? { chatId: String(result.message.chatId) } : {}) };
          }
        } catch (error) {
          if (delivery.transport === 'webhook') webhookDiagnostic = error.diagnostic || {
            stage: webhookStage, code: webhookStage === 'configuration' ? 'CONFIGURATION_ERROR' : 'INTERNAL_ERROR' };
          outcome = delivery.transport === 'webhook'
            ? { status: 'failed', error: error.webhookSafe ? error.message : 'Webhook delivery failed. Retry uses the same delivery ID.' }
            : { status: error.deliveryUncertain || !error.telegramSafe ? 'uncertain' : 'failed', error: error.telegramSafe ? error.message : 'Delivery could not be confirmed. Check the partner chat before sending again.' };
        }
        if (delivery.transport === 'webhook') {
          let target;
          try { target = new URL(delivery.channel); } catch { /* Invalid URLs are also saved as failed diagnostic attempts. */ }
          const diagnostic = sanitizeWebhookDiagnostic({ ...webhookDiagnostic, elapsedMs: Math.max(0, clock() - attemptStarted),
            hostname: target?.hostname.replace(/^\[|\]$/g, ''), port: target ? Number(target.port || 443) : undefined });
          const attempt = { attemptedAt, finishedAt: now().toISOString(), status: outcome.status,
            error: outcome.error || null, diagnostic };
          outcome = { ...outcome, attemptedAt, diagnostic, attempts: [...delivery.attempts, attempt].slice(-20) };
          // Log only explicit diagnostic fields: never headers, payloads, URLs,
          // arbitrary exception messages, response bodies, or stack traces.
          try {
            const write = outcome.status === 'sent' ? logger.info || logger.log : logger.error;
            if (typeof write === 'function') write.call(logger, JSON.stringify({ event: `webhook.delivery.${outcome.status}`,
              draftId: id, betId: draft.betId, partnerId: delivery.partnerId, deliveryId: delivery.key,
              attemptedAt: attempt.attemptedAt, finishedAt: attempt.finishedAt, ...diagnostic }));
          } catch { /* Logging must not change whether a delivery result is saved. */ }
        }
        draft = await transaction(async connection => {
          const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
          if (!row) throw Object.assign(new Error('Delivery may have completed. Check Telegram before sending again.'), { status: 409 });
          const current = decode(row);
          const next = { ...current, deliveries: current.deliveries.map(item => item.key === delivery.key ? { ...item, ...outcome } : item), revision: row.revision + 1,
            ...(scheduleId ? { schedules: current.schedules.map(item => item.id === scheduleId ? { ...item, lastActivityAt: now().toISOString() } : item) } : {}) };
          await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(next), id]);
          return next;
        });
      }
      if (scheduleId) draft = await transaction(async connection => {
        const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
        const current = decode(row);
        const schedules = current.schedules.map(item => {
          if (item.id !== scheduleId) return item;
          const outcomes = current.deliveries.filter(delivery => item.deliveryKeys.includes(delivery.key));
          const status = outcomes.every(delivery => delivery.status === 'sent') ? 'sent' : outcomes.some(delivery => ['uncertain', 'sending'].includes(delivery.status)) ? 'uncertain' : 'failed';
          return { ...item, status, finishedAt: now().toISOString() };
        });
        const next = { ...current, schedules, revision: row.revision + 1 };
        await connection.execute('UPDATE hub_send_drafts SET payload = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(next), id]);
        return next;
      });
      return draft;
    },
    async remove(id, revision) {
      if (!Number.isInteger(revision) || revision < 1) throw invalid('Refresh Sends before removing this draft.');
      await transaction(async connection => {
        const [[row]] = await connection.execute('SELECT payload, revision FROM hub_send_drafts WHERE id = ? FOR UPDATE', [id]);
        if (!row || row.revision !== revision) throw Object.assign(new Error('This draft changed or was removed. Refresh Sends.'), { status: 409 });
        requireIdle(decode(row));
        if (decode(row).schedules?.some(item => ['pending', 'processing'].includes(item.status))) throw Object.assign(new Error('Cancel pending scheduled sends before removing this card.'), { status: 409 });
        await connection.execute('DELETE FROM hub_send_drafts WHERE id = ? AND revision = ?', [id, revision]);
      });
    },
    async close() { if (pool) await pool.end(); },
  };
  return service;
}
module.exports = { createSendsService, normalizeGame, chooseMarkets, editDraft, gameKey, teamPrefix, telegramText };
