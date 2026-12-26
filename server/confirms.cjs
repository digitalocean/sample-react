const { createHash, randomUUID } = require('node:crypto');
const { mysqlOptions } = require('./lol.cjs');
const { confirmationTeam, normalizeFields } = require('../src/features/bets/confirmationFields');
const { fullSplitBps, splitToBps, splitAmount } = require('../src/features/partners/split');
const { createConfirmParser, eligibleContexts, partnerFor, defaultFields, savedParlayDescription } = require('./confirm-parser.cjs');
const { recordMetadata, migrateRecords, iso } = require('./confirm-record.cjs');
const { createConfirmNotifications } = require('./confirm-notifications.cjs');
const { isLukeHockeyBet } = require('../src/features/luke/lukeAllocation');
const { originalFill } = require('./original-fill.cjs');
const { chatId } = require('./telegram.cjs');
const { requireCurrencyRate, convertExtractedRisk, conversionFields } = require('./currency.cjs');
const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
const fail = (message, status = 400) => Object.assign(new Error(message), { status, confirmSafe: true });
const sourceId = message => createHash('sha256').update(JSON.stringify([String(message.botId), String(message.chatId), String(message.messageId)])).digest('hex');

function reportSplit(bps, risk, profit) {
  return { splitPercent: bps / 100, yourRisk: splitAmount(risk, bps), yourShare: splitAmount(profit, bps) };
}

function createConfirmsService({ env = process.env, telegramReceiver, sendsService, telegramService, partnersService, currencyService,
  parser = createConfirmParser({ env, readImages: message => telegramReceiver.readImages(message) }),
  createPool, now = () => new Date(), makeId = randomUUID, logger = console } = {}) {
  let pool, schema, timer, pending, notificationTimer, notificationPending;
  let stopping = false;
  let workerError = null;
  let inboxError = null;
  const notifications = createConfirmNotifications({ telegramService, now, logger });
  async function database() {
    if (!pool) pool = (createPool || require('mysql2/promise').createPool)(mysqlOptions(env));
    if (!schema) schema = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS hub_confirm_sources (
        id CHAR(64) PRIMARY KEY, bot_id BIGINT NULL, chat_id BIGINT NULL, message_id BIGINT NULL,
        update_id BIGINT NULL, revision INT NOT NULL DEFAULT 1, status VARCHAR(16) NOT NULL,
        payload JSON NOT NULL, attempts INT NOT NULL DEFAULT 0, retry_at_ms BIGINT NOT NULL DEFAULT 0,
        lease_until_ms BIGINT NOT NULL DEFAULT 0, last_error TEXT NULL,
        created_at VARCHAR(24) NOT NULL, updated_at VARCHAR(24) NOT NULL,
        UNIQUE KEY telegram_message (bot_id, chat_id, message_id), INDEX pending_sources (status, retry_at_ms)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const [sourceColumns] = await pool.query('SHOW COLUMNS FROM hub_confirm_sources');
      if (sourceColumns.some(column => ['bot_id', 'chat_id', 'message_id', 'update_id'].includes(column.Field) && column.Null === 'NO')) {
        await pool.query('ALTER TABLE hub_confirm_sources MODIFY bot_id BIGINT NULL, MODIFY chat_id BIGINT NULL, MODIFY message_id BIGINT NULL, MODIFY update_id BIGINT NULL');
      }
      await pool.query(`CREATE TABLE IF NOT EXISTS hub_confirm_bets (
        id VARCHAR(36) PRIMARY KEY, source_id CHAR(64) NOT NULL, revision INT NOT NULL DEFAULT 1,
        payload JSON NOT NULL, created_at VARCHAR(24) NOT NULL, updated_at VARCHAR(24) NOT NULL,
        INDEX source_bets (source_id, created_at, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await pool.query(`CREATE TABLE IF NOT EXISTS hub_confirm_history (
        id BIGINT AUTO_INCREMENT PRIMARY KEY, source_id CHAR(64) NOT NULL, bet_row_id VARCHAR(36) NULL,
        action VARCHAR(32) NOT NULL, actor VARCHAR(200) NOT NULL, payload JSON NOT NULL, created_at VARCHAR(24) NOT NULL,
        INDEX source_history (source_id, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await migrateRecords(pool);
      await notifications.ensure(pool);
    })().catch(error => { schema = null; throw error; });
    await schema;
    return pool;
  }
  async function transaction(work) {
    const db = await database();
    const connection = await db.getConnection();
    try { await connection.beginTransaction(); const result = await work(connection); await connection.commit(); return result; }
    catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }
  async function history(db, source, bet, action, before, after, actor = 'system') {
    await db.execute('INSERT INTO hub_confirm_history (source_id, bet_row_id, action, actor, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [source, bet, action, actor, JSON.stringify({ before, after }), now().toISOString()]);
  }
  async function sync() {
    await database();
    let inbox, partners;
    try {
      partners = await partnersService?.list() ?? [];
      inbox = await telegramReceiver.readInbox({ forParsing: true, partnerChannels: partners.map(partner => partner.telegramChannel) });
    }
    catch (error) {
      // Driver messages may contain credentials, SQL, or reply text. Keep only
      // the diagnostic code so an inbox failure can be traced in server logs.
      const code = /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'UNKNOWN';
      if (inboxError !== code) logger.error(`Telegram confirmation inbox unavailable (${code}).`);
      inboxError = code;
      return { error: error.telegramSafe ? error.message : 'Telegram receiving is unavailable. Saved submissions remain available.' };
    }
    inboxError = null;
    for (const message of inbox.messages) {
      if (message.isOwnBot || (message.senderId != null && String(message.senderId) === String(message.botId))) continue;
      const contexts = eligibleContexts(message);
      const channels = [String(message.chatId), message.chatUsername ? `@${message.chatUsername.toLowerCase()}` : ''];
      const partner = contexts.length ? partnerFor(message, contexts) : partners.find(partner => partner.telegramChannel && channels.includes(partner.telegramChannel.toLowerCase()));
      if (!contexts.length && (!partner || !(message.candidateBetIds || message.betIds)?.length)) continue;
      const id = sourceId(message);
      const at = now().toISOString();
      await transaction(async connection => {
        const payload = { message, partner: { id: partner.id, name: partner.name, chatId: String(message.chatId) }, issues: [] };
        const unmatchedIssue = 'The Bet ID could not be matched to a bet sent to this partner chat. Check the ID before entering the bet.';
        await connection.execute(`INSERT INTO hub_confirm_sources
          (id, bot_id, chat_id, message_id, update_id, status, payload, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
        [id, message.botId, message.chatId, message.messageId, message.updateId, JSON.stringify(payload), at, at]);
        const [[row]] = await connection.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [id]);
        if (Number(row.update_id) === Number(message.updateId)) {
          if (!contexts.length && row.status === 'pending') {
            payload.issues = [unmatchedIssue];
            await connection.execute('UPDATE hub_confirm_sources SET status = ?, payload = ?, revision = revision + 1, lease_until_ms = 0, last_error = NULL, updated_at = ? WHERE id = ?',
              ['review', JSON.stringify(payload), at, id]);
            await notifications.enqueueFailure(connection, id, row.revision + 1, payload, 'unmatched');
          }
          return;
        }
        const previous = decode(row.payload);
        // A stale concurrent sync must never restore an older edit.
        if (previous.message.receivedAt > message.receivedAt || (previous.message.receivedAt === message.receivedAt && previous.message.updateId > message.updateId)) return;
        const [bets] = await connection.execute('SELECT * FROM hub_confirm_bets WHERE source_id = ?', [id]);
        payload.issues = bets.length ? ['Telegram reply edited. Existing bets and grades were kept; review them against the latest raw reply.'] : [];
        if (!contexts.length && !bets.length) payload.issues.push(unmatchedIssue);
        await connection.execute(`UPDATE hub_confirm_sources SET update_id = ?, payload = ?, status = ?, revision = revision + 1,
          attempts = 0, retry_at_ms = 0, lease_until_ms = 0, last_error = NULL, updated_at = ? WHERE id = ?`,
        [message.updateId, JSON.stringify(payload), bets.length || !contexts.length ? 'review' : 'pending', at, id]);
        if (!contexts.length && !bets.length) await notifications.enqueueFailure(connection, id, row.revision + 1, payload, 'unmatched');
        await history(connection, id, null, 'telegram_edit', previous, payload);
      });
    }
    return inbox.receiver;
  }
  async function insertBet(connection, source, fields, actor) {
    const id = makeId();
    const at = now().toISOString();
    const [[origin]] = await connection.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [source]);
    if (actor === 'AI') fields = convertExtractedRisk(fields, decode(origin.payload).message);
    fields = { ...fields, ...recordMetadata(decode(origin.payload), fields, at) };
    await connection.execute('INSERT INTO hub_confirm_bets (id, source_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [id, source, JSON.stringify(fields), at, at]);
    await history(connection, source, id, actor === 'AI' ? 'ai_extract' : 'manual_add', null, fields, actor);
    if (actor === 'AI') await notifications.enqueue(connection, source, id, 1, 'logged', fields);
    return { id, sourceId: source, revision: 1, createdAt: at, updatedAt: at, ...fields };
  }
  async function runWorker() {
    let connection, locked = false;
    try {
      await sync();
      if (!parser.configured() || env.DO_INFERENCE_ENABLED === 'false' || stopping) return;
      const db = await database();
      connection = await db.getConnection();
      const [[lock]] = await connection.execute("SELECT GET_LOCK('betting-hub:confirm-parser', 0) AS acquired");
      if (Number(lock.acquired) !== 1) return;
      locked = true;
      // Bound paid work per pass. Stale processing leases recover after a crash.
      const [sources] = await connection.execute(`SELECT * FROM hub_confirm_sources WHERE
        (status = 'pending' OR (status = 'error' AND attempts < 3 AND retry_at_ms <= ?) OR (status = 'processing' AND lease_until_ms <= ?))
        ORDER BY created_at, id LIMIT 5`, [now().getTime(), now().getTime()]);
      for (const source of sources) {
        if (stopping) break;
        const [claimed] = await connection.execute("UPDATE hub_confirm_sources SET status = 'processing', attempts = attempts + 1, lease_until_ms = ?, last_error = NULL WHERE id = ? AND revision = ?",
          [now().getTime() + 60000, source.id, source.revision]);
        if (!claimed.affectedRows) continue;
        try {
          const message = decode(source.payload).message;
          requireCurrencyRate(message);
          const result = await parser.parse(message);
          await transaction(async tx => {
            const [[current]] = await tx.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [source.id]);
            const [existing] = await tx.execute('SELECT * FROM hub_confirm_bets WHERE source_id = ?', [source.id]);
            // Human corrections/additions and newer Telegram edits always win.
            if (current.revision !== source.revision || current.status !== 'processing' || existing.length) return;
            for (const fields of result.bets) await insertBet(tx, source.id, fields, 'AI');
            const payload = { ...decode(current.payload), issues: result.issues, model: result.model, usage: result.usage };
            const matched = new Set(eligibleContexts(payload.message).map(item => item.betId));
            const unmatched = (payload.message.candidateBetIds || payload.message.betIds || []).filter(id => !matched.has(id));
            if (unmatched.length) payload.issues = [...payload.issues, `Bet ID not available for this partner chat: ${unmatched.join(', ')}.`];
            const status = !result.bets.length || payload.issues.length || result.bets.some(bet => !bet.complete) ? 'review' : 'parsed';
            await tx.execute('UPDATE hub_confirm_sources SET status = ?, payload = ?, revision = revision + 1, lease_until_ms = 0, last_error = NULL, updated_at = ? WHERE id = ?',
              [status, JSON.stringify(payload), now().toISOString(), source.id]);
            if (!result.bets.length) await notifications.enqueueFailure(tx, source.id, source.revision + 1, payload, 'parse');
            else if (unmatched.length) await notifications.enqueueFailure(tx, source.id, source.revision + 1, payload, 'unmatched', unmatched);
          });
        } catch (error) {
          const message = error.confirmSafe ? error.message : 'AI extraction could not be saved. The raw reply is preserved.';
          await transaction(async tx => {
            const [[current]] = await tx.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [source.id]);
            if (current.revision !== source.revision || current.status !== 'processing') return;
            await tx.execute(`UPDATE hub_confirm_sources SET status = 'error', last_error = ?, retry_at_ms = ?,
              attempts = ?, lease_until_ms = 0, updated_at = ? WHERE id = ? AND revision = ? AND status = 'processing'`,
            [message, now().getTime() + 60000, error.retryable ? Number(source.attempts) + 1 : 3, now().toISOString(), source.id, source.revision]);
            await notifications.enqueueFailure(tx, source.id, source.revision, decode(current.payload), error.currencySafe ? 'currency' : 'parse');
          });
        }
      }
      workerError = null;
    } catch {
      const message = 'Confirmation processing is unavailable. Saved Telegram replies remain preserved.';
      if (workerError !== message) logger.error(message);
      workerError = message;
    } finally {
      if (connection) {
        let reusable = true;
        if (locked) {
          try { await connection.execute("SELECT RELEASE_LOCK('betting-hub:confirm-parser')"); }
          catch { reusable = false; connection.destroy(); }
        }
        if (reusable) connection.release();
      }
    }
  }
  function notificationTick() {
    if (stopping || !telegramService) return Promise.resolve();
    if (!notificationPending) notificationPending = (async () => {
      try { await notifications.flush(await database()); } catch { /* The next scheduled pass retries storage access. */ }
    })().finally(() => { notificationPending = null; });
    return notificationPending;
  }
  function tick() {
    if (stopping) return Promise.resolve();
    if (!pending) pending = (async () => {
      await runWorker();
      await notificationTick();
    })().finally(() => { pending = null; });
    return pending;
  }
  return {
    tick,
    async submitWebhook(partner, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          typeof input.submissionId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(input.submissionId) ||
          typeof input.betId !== 'string' || !/^[A-Z]{3}\d{3}$/i.test(input.betId) ||
          typeof input.text !== 'string' || !input.text.trim() || input.text.length > 16000) {
        throw fail('Provide submissionId (1–100 letters, numbers, _, ., :, or -), betId, and text (up to 16,000 characters).');
      }
      if (typeof input.partnerName !== 'string' || !input.partnerName.trim() || input.partnerName.length > 200) throw fail('Provide partnerName exactly as saved on the Partners page (1–200 characters).');
      if (input.partnerName.trim() !== partner.name) throw fail('partnerName must match the partner assigned to this webhook key.', 403);
      if (input.placedAt !== undefined && (typeof input.placedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(input.placedAt) || !iso(input.placedAt))) throw fail('placedAt must be an ISO timestamp with a timezone.');
      const submission = { submissionId: input.submissionId, betId: input.betId.toUpperCase(), text: input.text.trim(),
        partnerName: partner.name, placedAt: input.placedAt ? iso(input.placedAt) : null };
      const id = createHash('sha256').update(JSON.stringify(['webhook', partner.id, submission.submissionId])).digest('hex');
      const requestHash = createHash('sha256').update(JSON.stringify(submission)).digest('hex');
      const receipt = row => {
        const payload = decode(row.payload);
        if (payload.requestHash !== requestHash) throw fail('This submissionId was already used with different bet details.', 409);
        return { sourceId: id, submissionId: submission.submissionId, status: row.status, duplicate: true };
      };
      const db = await database();
      const [[existing]] = await db.execute('SELECT * FROM hub_confirm_sources WHERE id = ?', [id]);
      if (existing) return receipt(existing);
      const [send] = await sendsService.findByBetIds([submission.betId]);
      const recipient = send?.context?.recipients?.find(item => item.id === partner.id || partner.legacyIds?.includes(item.id));
      if (!recipient) throw fail('This BetID is not available for this partner.', 403);
      const config = await telegramService?.getConfig();
      if (!config?.configured || !config.bot?.id) throw fail('Configure the Telegram bot before accepting webhook submissions.', 503);
      let notificationChatId;
      try { notificationChatId = chatId(partner.webhook?.confirmationChannel || partner.telegramChannel); }
      catch { throw fail('Configure a valid Telegram confirmation channel for this partner.', 503); }
      const at = now().toISOString();
      // Preserve the archived send while resolving a legacy partner alias once.
      const context = { ...send.context, recipients: send.context.recipients.map(item => item === recipient ? { ...item, id: partner.id, name: partner.name } : item) };
      const message = { source: 'webhook', submissionId: submission.submissionId, partnerId: partner.id,
        chat: partner.name, from: partner.name, senderName: partner.name,
        date: submission.placedAt || at, receivedAt: at, text: submission.text,
        betIds: [submission.betId], contexts: [{ ...send, context }] };
      // Webhook confirmations share the same USD accounting and receipt path.
      message.currencySnapshot = await currencyService?.snapshot(message.text, at) ?? null;
      const payload = { message, partner: { id: partner.id, name: partner.name }, issues: [], requestHash,
        ingestionId: randomUUID(), notificationBotId: String(config.bot.id), notificationChatId };
      return transaction(async connection => {
        await connection.execute(`INSERT INTO hub_confirm_sources
          (id, bot_id, chat_id, message_id, update_id, status, payload, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
        [id, null, null, null, null, JSON.stringify(payload), at, at]);
        const [[row]] = await connection.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [id]);
        const result = receipt(row);
        return { ...result, duplicate: decode(row.payload).ingestionId !== payload.ingestionId };
      });
    },
    start() {
      if (timer) return;
      stopping = false;
      timer = setInterval(() => { void tick(); }, 10000); timer.unref?.();
      // Grade receipts must not wait behind a slow batch of LLM requests.
      notificationTimer = setInterval(() => { void notificationTick(); }, 10000); notificationTimer.unref?.();
      void tick(); void notificationTick();
    },
    async listReportBets({ includeIncomplete = false, includeOriginal = false } = {}) {
      const db = await database();
      const [[rows], partners] = await Promise.all([db.query(`SELECT b.id, bet_id, partner_id, partner_name, bet_date, bet_at,
        game, team, bet, sport, league, risk, odds, grade, partial_return, pl, graded_at, raw_response,
        b.payload AS record_payload, ${includeOriginal ? 'b.source_id AS history_source_id,' : ''}
        COALESCE(b.telegram_chat_id, CAST(s.chat_id AS CHAR)) AS telegram_chat_id,
        JSON_UNQUOTE(JSON_EXTRACT(s.payload, '$.message.chatUsername')) AS chat_username
        FROM hub_confirm_bets b LEFT JOIN hub_confirm_sources s ON s.id = b.source_id
        WHERE deleted_at IS NULL${includeIncomplete ? '' : ` AND risk IS NOT NULL AND odds IS NOT NULL
          AND game <> '' AND bet <> ''`}
        ORDER BY bet_date DESC, bet_at DESC, b.id`), partnersService?.list() ?? []]);
      const historyByBet = new Map();
      if (includeOriginal) {
        const ids = [...new Set(rows.filter(isLukeHockeyBet).map(row => row.history_source_id))];
        for (let offset = 0; offset < ids.length; offset += 100) {
          const batch = ids.slice(offset, offset + 100);
          const [history] = await db.execute(`SELECT bet_row_id, payload FROM hub_confirm_history
            WHERE source_id IN (${batch.map(() => '?').join(', ')}) ORDER BY id`, batch);
          for (const entry of history) {
            if (!historyByBet.has(entry.bet_row_id)) historyByBet.set(entry.bet_row_id, []);
            historyByBet.get(entry.bet_row_id).push(entry);
          }
        }
      }
      const byId = new Map();
      const byChannel = new Map();
      const addUnique = (index, key, partner) => {
        if (!key) return;
        if (!index.has(key)) index.set(key, partner);
        else if (index.get(key)?.id !== partner.id) index.set(key, null);
      };
      for (const partner of partners) {
        for (const alias of partner.legacyIds ?? []) byId.set(alias, partner);
        addUnique(byChannel, partner.telegramChannel?.toLowerCase(), partner);
      }
      for (const partner of partners) byId.set(partner.id, partner);
      // Recover orphaned send IDs using Telegram's chat identity. Display names
      // can be shared by unrelated chats and are never used to assign balances.
      const resolve = row => {
        const direct = byId.get(row.partner_id);
        if (direct) return direct;
        if (byChannel.has(row.telegram_chat_id)) return byChannel.get(row.telegram_chat_id);
        return row.chat_username ? byChannel.get(`@${row.chat_username.toLowerCase()}`) : undefined;
      };
      return rows.map(row => {
        const stake = row.risk === null ? null : Number(row.risk);
        const settledProfit = row.pl === null ? null : Number(row.pl);
        const partner = resolve(row);
        return {
          id: row.id, betId: row.bet_id, partnerId: partner?.id ?? row.partner_id, partnerName: partner?.name ?? row.partner_name,
          betDate: row.bet_date, placedAt: row.bet_at, event: row.game, selection: row.bet, team: confirmationTeam(row.team, row.bet, row.sport),
          sport: row.sport, league: row.league, stake, odds: row.odds,
          status: row.grade, partialReturn: row.partial_return === null ? null : Number(row.partial_return),
          settledProfit, gradedAt: row.graded_at, rawResponse: row.raw_response || '',
          ...conversionFields(decode(row.record_payload)),
          ...(includeOriginal ? originalFill(decode(row.record_payload), historyByBet.get(row.id)) : {}),
          ...reportSplit(splitToBps(partner?.splitPercent) ?? fullSplitBps, stake, settledProfit),
        };
      }).filter(bet => includeIncomplete || bet.team);
    },
    async list() {
      const receiver = await sync();
      const db = await database();
      const [rows] = await db.query('SELECT * FROM hub_confirm_sources ORDER BY updated_at DESC, id');
      const sources = [];
      // Bound each IN query while allowing the date filter to reach the full history.
      for (let offset = 0; offset < rows.length; offset += 100) {
        const batch = rows.slice(offset, offset + 100);
        const ids = batch.map(row => row.id);
        const placeholders = ids.map(() => '?').join(', ');
        const [bets] = await db.execute(`SELECT * FROM hub_confirm_bets WHERE source_id IN (${placeholders}) ORDER BY created_at, id`, ids);
        const [receipts] = await db.execute(`SELECT id, bet_row_id, kind, status, last_error, updated_at FROM hub_confirm_notifications
          WHERE source_id IN (${placeholders}) ORDER BY created_at, bet_revision, id`, ids);
        for (const row of batch) {
          const payload = decode(row.payload);
          const savedBets = bets.filter(bet => bet.source_id === row.id).map(bet => {
            const fields = decode(bet.payload);
            const team = confirmationTeam(fields.team, fields.bet, fields.sport);
            const complete = fields.complete || !!(team && team !== fields.team && fields.game && fields.bet
              && fields.risk != null && fields.odds != null);
            return { ...bet, fields: { ...fields, team, complete } };
          });
          const byBet = new Map(savedBets.map(bet => [bet.id, bet.fields]));
          const contexts = eligibleContexts(payload.message);
          const originalBet = savedBets.length === 1 && savedBets[0].fields;
          const parlayFromReply = originalBet && !originalBet.deletedAt ? savedParlayDescription(payload.message,
            contexts.find(item => item.betId === originalBet.betId)?.context, originalBet) : undefined;
          const sports = [...new Set(contexts.map(item => item.context.game.sport).filter(Boolean))];
          sources.push({ id: row.id, revision: row.revision, status: row.status, ...payload, sports, eligibleBetIds: contexts.map(item => item.betId),
            error: row.last_error, deletedBetCount: savedBets.filter(bet => bet.fields.deletedAt).length,
            failureNotifications: receipts.filter(receipt => receipt.kind === 'failure').map(receipt => ({ id: receipt.id,
              status: receipt.status, error: receipt.last_error, updatedAt: receipt.updated_at })),
            deletionNotifications: receipts.filter(receipt => receipt.kind === 'delete' && byBet.has(receipt.bet_row_id))
              .map(receipt => ({ id: receipt.id, kind: receipt.kind, status: receipt.status, error: receipt.last_error, updatedAt: receipt.updated_at,
                betId: byBet.get(receipt.bet_row_id).betId })),
            bets: savedBets.filter(bet => !bet.fields.deletedAt).map(bet => ({ id: bet.id, sourceId: row.id,
              revision: bet.revision, createdAt: bet.created_at, updatedAt: bet.updated_at, ...bet.fields,
              ...(parlayFromReply ? { parlayFromReply } : {}),
              notifications: receipts.filter(receipt => receipt.bet_row_id === bet.id).map(receipt => ({ id: receipt.id, kind: receipt.kind, status: receipt.status, error: receipt.last_error, updatedAt: receipt.updated_at })) })) });
        }
      }
      return { sources,
      receiver, parser: { configured: parser.configured(), enabled: env.DO_INFERENCE_ENABLED !== 'false', model: parser.model(), error: workerError } };
    },
    async update(id, input, actor = 'app') {
      if (!Number.isInteger(input?.revision)) throw fail('Refresh Confirms before saving.');
      return transaction(async connection => {
        const [[row]] = await connection.execute('SELECT * FROM hub_confirm_bets WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw fail('This bet no longer exists. Refresh Confirms.', 404);
        if (row.revision !== input.revision) throw fail('This bet changed on another screen. Refresh Confirms before saving.', 409);
        const before = decode(row.payload);
        if (before.deletedAt) throw fail('This bet was deleted. Refresh Confirms.', 409);
        const betId = typeof input.betId === 'string' ? input.betId.trim().toUpperCase() : '';
        const [send] = await sendsService.findByBetIds([betId]);
        let fields = normalizeFields(input, send?.context?.game?.sport ?? before.sport);
        if (!send) throw fail('This Bet ID does not exist in Sends.');
        const at = now().toISOString();
        const [[source]] = await connection.execute('SELECT * FROM hub_confirm_sources WHERE id = ?', [row.source_id]);
        const metadata = recordMetadata(decode(source.payload), fields, at);
        const game = send.context?.game;
        // Only the bettor's display name and bet date are editable attribution.
        const bettorName = input.bettorName === undefined ? before.bettorName : input.bettorName;
        if (typeof bettorName !== 'string' || !bettorName.trim() || bettorName.trim().length > 200) throw fail('Enter the person who placed this bet (maximum 200 characters).');
        const betDate = input.betDate === undefined ? before.betDate : input.betDate;
        if (typeof betDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(betDate) || !Number.isFinite(Date.parse(`${betDate}T00:00:00Z`)) || new Date(`${betDate}T00:00:00Z`).toISOString().slice(0, 10) !== betDate) throw fail('Enter a valid bet date.');
        const regraded = before.grade !== fields.grade || before.pl !== fields.pl || before.partialReturn !== fields.partialReturn;
        fields = { ...before, ...fields, bettorName: bettorName.trim(), betDate,
          // Correcting the Bet ID also corrects game metadata from that send.
          ...(before.betId !== fields.betId ? { gameAt: game ? iso(game.begin_at) : metadata.gameAt,
            gameId: game?.match_id || game?.game_id || metadata.gameId, sport: game?.sport || metadata.sport, league: game?.league || metadata.league } : {}),
          gradedAt: fields.grade === 'UNGRADED' ? null : regraded ? at : before.gradedAt };
        await connection.execute('UPDATE hub_confirm_bets SET payload = ?, revision = revision + 1, updated_at = ? WHERE id = ?', [JSON.stringify(fields), now().toISOString(), id]);
        await history(connection, row.source_id, id, before.grade !== fields.grade || before.pl !== fields.pl ? 'grade' : 'edit', before, fields, actor);
        if (regraded) await notifications.enqueue(connection, row.source_id, id, row.revision + 1, 'grade', fields);
        return { id, sourceId: row.source_id, revision: row.revision + 1, createdAt: row.created_at, updatedAt: at, ...fields };
      });
    },
    async remove(id, input, actor = 'app') {
      if (!Number.isInteger(input?.revision)) throw fail('Refresh Confirms before deleting.');
      return transaction(async connection => {
        const [[row]] = await connection.execute('SELECT * FROM hub_confirm_bets WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw fail('This bet no longer exists. Refresh Confirms.', 404);
        if (row.revision !== input.revision) throw fail('This bet changed on another screen. Refresh Confirms before deleting.', 409);
        const before = decode(row.payload);
        if (before.deletedAt) throw fail('This bet was already deleted. Refresh Confirms.', 409);
        const at = now().toISOString();
        const after = { ...before, deletedAt: at };
        await connection.execute('UPDATE hub_confirm_bets SET payload = ?, revision = revision + 1, updated_at = ? WHERE id = ?', [JSON.stringify(after), at, id]);
        await history(connection, row.source_id, id, 'delete', before, after, actor);
        await connection.execute("UPDATE hub_confirm_notifications SET status = 'cancelled', updated_at = ? WHERE bet_row_id = ? AND status IN ('pending', 'error')", [at, id]);
        const notification = await notifications.enqueue(connection, row.source_id, id, row.revision + 1, 'delete', after);
        return { id, sourceId: row.source_id, revision: row.revision + 1, deletedAt: at, notification };
      });
    },
    async addManual(id, input, actor = 'app') {
      return transaction(async connection => {
        const [[row]] = await connection.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw fail('This reply no longer exists. Refresh Confirms.', 404);
        if (row.revision !== input?.revision) throw fail('This reply changed. Refresh Confirms before adding a bet.', 409);
        const { message } = decode(row.payload);
        const context = eligibleContexts(message).find(item => item.betId === input.betId);
        if (input.betId !== undefined && !context) throw fail('This Bet ID is unavailable for manual entry from this reply.');
        const fields = normalizeFields(defaultFields(message, context));
        const bet = await insertBet(connection, id, fields, actor);
        await connection.execute("UPDATE hub_confirm_sources SET status = 'manual', revision = revision + 1, lease_until_ms = 0, last_error = NULL, updated_at = ? WHERE id = ?", [now().toISOString(), id]);
        return bet;
      });
    },
    async retry(id, input) {
      if (!parser.configured()) throw fail('Add the DigitalOcean model access key in server settings to enable AI parsing.', 503);
      await transaction(async connection => {
        const [[row]] = await connection.execute('SELECT * FROM hub_confirm_sources WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw fail('This reply no longer exists. Refresh Confirms.', 404);
        const [bets] = await connection.execute('SELECT * FROM hub_confirm_bets WHERE source_id = ?', [id]);
        if (row.revision !== input?.revision || row.status === 'processing') throw fail('This reply changed or is being parsed. Refresh Confirms.', 409);
        if (bets.length) throw fail('Edit the existing bets. AI will not replace saved bets or grades.', 409);
        await connection.execute("UPDATE hub_confirm_sources SET status = 'pending', attempts = 0, retry_at_ms = 0, last_error = NULL, revision = revision + 1 WHERE id = ?", [id]);
      });
      return { queued: true };
    },
    async close() { stopping = true; clearInterval(timer); clearInterval(notificationTimer); timer = null;
      await Promise.all([pending, notificationPending]); if (pool) await pool.end(); },
  };
}
module.exports = { createConfirmsService, sourceId };
