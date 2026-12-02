import { openUpdate } from '../lib/inbox-crypto.mjs';
import { telegramApi, toolResult } from '../lib/poll-telegram.mjs';
import { isToken, open } from '../lib/vault.mjs';

const replyWindowMs = 24 * 60 * 60 * 1000;
const freshInboxMs = 90_000;
const leaseMs = 30_000;
const validId = id => Number.isSafeInteger(id) && id > 0;
const fail = error => toolResult({ error }, true);

export async function senderStatus({ DB }, user) {
  const state = await DB.prepare('SELECT enabled, start_seq AS startSeq, started_at AS startedAt FROM telegram_send_state WHERE user_id=?').bind(user).first();
  return { enabled: state?.enabled === 1, startSeq: state?.startSeq ?? 0, startedAt: state?.startedAt ?? null };
}

export async function controlSender(runtime, user, action, now = Date.now()) {
  if (action === 'pause') {
    await runtime.DB.prepare('UPDATE telegram_send_state SET enabled=0 WHERE user_id=?').bind(user).run();
  } else {
    if (!runtime.config.telegram?.replyChatIds.length) return fail('reply_chats_not_configured');
    await runtime.DB.prepare(`
      INSERT INTO telegram_send_state (user_id, enabled, start_seq, started_at)
      VALUES (?, 1, (SELECT COALESCE(MAX(seq), 0) FROM telegram_inbox WHERE user_id=?), ?)
      ON CONFLICT(user_id) DO UPDATE SET enabled=1, start_seq=excluded.start_seq, started_at=excluded.started_at
      WHERE telegram_send_state.enabled=0
    `).bind(user, user, now).run();
  }
  return toolResult(await senderStatus(runtime, user));
}

async function telegramToken({ config, store }, user) {
  const record = await store.get(user);
  if (!record) throw Error('token_not_configured');
  const token = await open(config.master, user, record);
  if (!isToken(token)) throw Error('credential_unavailable');
  return token;
}

async function checkConnection(token, { connectionId, ownerUserId }, transport) {
  const connection = await telegramApi(token, 'getBusinessConnection', { business_connection_id: connectionId }, transport);
  if (connection?.id !== connectionId || connection.user?.id !== ownerUserId || connection.user.is_bot !== false ||
      connection.is_enabled !== true || connection.rights?.can_reply !== true) throw Error('business_connection_not_authorized');
}

export async function verifyBusinessConnection(runtime, user, transport) {
  if (!runtime.config.telegram) return fail('business_connection_not_configured');
  try {
    const token = await telegramToken(runtime, user);
    await checkConnection(token, runtime.config.telegram, transport);
    return toolResult({ verified: true, canReply: true });
  } catch {
    return fail('business_connection_not_verified');
  }
}

async function target(runtime, user, inboxSeq, now) {
  const { DB, config, polls } = runtime;
  const settings = config.telegram;
  if (!settings?.replyChatIds.length) return { error: 'reply_chats_not_configured' };
  const sender = await senderStatus(runtime, user);
  if (!sender.enabled) return { error: 'sender_paused' };
  if (inboxSeq <= sender.startSeq) return { error: 'before_sender_activation' };
  const receiver = await polls.status(user);
  if (!receiver.enabled || receiver.pausedReason || receiver.leaseUntil > now ||
      receiver.lastSuccess === null || receiver.lastSuccess < now - freshInboxMs || receiver.lastBatchCount !== 0) {
    return { error: 'inbox_not_fresh_or_drained' };
  }

  const { count, size } = await DB.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(length(ciphertext)), 0) AS size
    FROM telegram_inbox WHERE user_id=? AND seq BETWEEN ? AND ?
  `).bind(user, inboxSeq, receiver.latestSeq).first();
  if (count > 500 || size > 1_000_000) return { error: 'context_too_large' };
  const { results: rows } = await DB.prepare(`
    SELECT seq, update_id AS updateId, version, iv, ciphertext FROM telegram_inbox
    WHERE user_id=? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT 501
  `).bind(user, inboxSeq, receiver.latestSeq).all();
  if (rows.length !== count || rows[0]?.seq !== inboxSeq) return { error: 'message_not_found' };
  const first = await openUpdate(config.master, user, rows[0]);
  const message = first.business_message;
  const chatId = message?.chat?.id;
  if (!validId(message?.message_id) || message.business_connection_id !== settings.connectionId ||
      message.chat?.type !== 'private' || chatId === settings.ownerUserId ||
      !settings.replyChatIds.includes(chatId) || message.from?.id !== chatId || message.from?.is_bot !== false ||
      typeof message.text !== 'string' || !message.text.trim() ||
      first.edited_business_message || first.deleted_business_messages || first.business_connection) {
    return { error: 'reply_target_out_of_scope' };
  }
  const messageAt = message.date * 1000;
  if (!Number.isSafeInteger(messageAt) || messageAt < sender.startedAt ||
      messageAt > now + 30_000 || now - messageAt >= replyWindowMs) return { error: 'message_outside_reply_window' };

  for (const row of rows.slice(1)) {
    const update = await openUpdate(config.master, user, row);
    const related = [update.business_message, update.edited_business_message, update.deleted_business_messages]
      .some(event => event?.business_connection_id === settings.connectionId && event.chat?.id === chatId);
    if (related || update.business_connection?.id === settings.connectionId) return { error: 'context_has_changed' };
  }

  const prior = await DB.prepare(`
    SELECT state FROM telegram_send_attempt WHERE user_id=?
      AND (seq=? OR (connection_id=? AND chat_id=? AND reply_message_id=?))
  `).bind(user, inboxSeq, settings.connectionId, chatId, message.message_id).first();
  if (prior) return { error: prior.state === 'sent' ? 'reply_already_sent' : 'prior_send_uncertain' };
  return { messageId: message.message_id, chatId, throughSeq: receiver.latestSeq, senderStartedAt: sender.startedAt, receptionAt: receiver.lastSuccess };
}

export async function readReplyTarget(runtime, user, inboxSeq, now = Date.now()) {
  const { error, messageId, chatId, throughSeq } = await target(runtime, user, inboxSeq, now);
  return error ? fail(error) : toolResult({ inboxSeq, messageId, chatId, throughSeq });
}

export async function sendReply(runtime, user, args, transport, clock = Date.now) {
  const { DB, config, polls } = runtime;
  const picked = await target(runtime, user, args.inboxSeq, clock());
  if (picked.error) return fail(picked.error);
  if (args.expectedMessageId !== picked.messageId || args.expectedThroughSeq !== picked.throughSeq) return fail('approval_target_changed');

  let token;
  try {
    token = await telegramToken(runtime, user);
    await checkConnection(token, config.telegram, transport);
  } catch {
    return fail('business_connection_not_verified');
  }

  const now = clock();
  const lease = await DB.prepare(`
    UPDATE telegram_poll_state SET fence=fence+1, lease_until=?
    WHERE user_id=? AND enabled=1 AND paused_reason IS NULL AND lease_until<=?
      AND last_success=? AND last_success>=? AND last_batch_count=0
      AND (SELECT COALESCE(MAX(seq), 0) FROM telegram_inbox WHERE user_id=?)=?
    RETURNING fence
  `).bind(now + leaseMs, user, now, picked.receptionAt, now - freshInboxMs, user, picked.throughSeq).first();
  if (!lease) return fail('approval_context_changed');

  try {
    // This state is durable before transport. It survives a crash or an ambiguous response.
    const claim = await DB.prepare(`
      INSERT OR IGNORE INTO telegram_send_attempt
        (user_id, seq, connection_id, chat_id, reply_message_id, state, created_at)
      SELECT ?, ?, ?, ?, ?, 'uncertain', ?
      WHERE EXISTS (SELECT 1 FROM telegram_poll_state WHERE user_id=? AND enabled=1 AND fence=? AND lease_until>?)
        AND EXISTS (SELECT 1 FROM telegram_send_state WHERE user_id=? AND enabled=1 AND started_at=?)
    `).bind(user, args.inboxSeq, config.telegram.connectionId, picked.chatId, picked.messageId, now,
      user, lease.fence, clock(), user, picked.senderStartedAt).run();
    if (claim.meta.changes !== 1) return fail('reply_already_attempted_or_paused');

    try {
      const sent = await telegramApi(token, 'sendMessage', {
        business_connection_id: config.telegram.connectionId,
        chat_id: picked.chatId,
        text: args.text,
        reply_parameters: { message_id: picked.messageId, allow_sending_without_reply: false },
      }, transport);
      if (!validId(sent?.message_id) || sent.chat?.id !== picked.chatId) return fail('send_outcome_uncertain');
      const updated = await DB.prepare('UPDATE telegram_send_attempt SET state=\'sent\', sent_message_id=? WHERE user_id=? AND seq=?')
        .bind(sent.message_id, user, args.inboxSeq).run();
      if (updated.meta.changes !== 1) return fail('send_outcome_uncertain');
      return toolResult({ state: 'sent', messageId: sent.message_id });
    } catch {
      return fail('send_outcome_uncertain');
    }
  } finally {
    try { await polls.release(user, lease.fence); } catch { /* The bounded lease expires on its own. */ }
  }
}
