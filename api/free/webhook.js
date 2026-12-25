const { randomUUID } = require('node:crypto');
const store = require('../../lib/free-store');
const { readJson, sendJson } = require('../../lib/free-http');
const { subscriptionUrl, validatePolicy } = require('../../lib/free-policy');
const { createXuiClient } = require('../../lib/xui');
const { findIssuedClient, provisionForTelegram } = require('../../lib/free-provision');
const { testPageUrl } = require('../../lib/free-service');
const { flushNewUserNotifications } = require('../../lib/free-notifications');
const {
  isTelegramWebhookSecretValid,
  isTelegramAdmin,
  parsePrivateStartUpdate,
  sendTelegramMessage,
} = require('../../lib/telegram');

const START_LIMIT = Object.freeze({ limit: 2, windowSeconds: 5 * 60 });
const START_GLOBAL_LIMIT = Object.freeze({ limit: 120, windowSeconds: 5 * 60 });
const CLAIM_LIMIT = Object.freeze({ limit: 6, windowSeconds: 10 * 60 });
const CLAIM_GLOBAL_LIMIT = Object.freeze({ limit: 120, windowSeconds: 10 * 60 });

function startMessage() {
  const url = testPageUrl();
  return url
    ? `Bạn chưa xác minh từ trang web. Mở trang này, nhấn “Xác minh Telegram” rồi quay lại để nhận link riêng:\n${url}`
    : 'Trang cấp link chưa sẵn sàng. Vui lòng thử lại sau.';
}

function disabledMessage() {
  return 'Client của bạn hiện đã bị tắt. Vui lòng liên hệ quản trị viên.';
}

function verifiedMessage() {
  return 'Bạn đã xác minh thành công. Quay lại trang web để nhận link subscription riêng. Bạn cũng có thể dùng /start để bot gửi lại link.';
}

function subscriptionMessage(result) {
  return `Link subscription của bạn (${result.email}):\n${result.url}`;
}

async function existingSubscription(telegramUserId) {
  const policy = validatePolicy(await store.readPolicy(), { allowPastExpiry: true });
  const xui = createXuiClient({ subscriptionBaseUrl: policy.subscriptionBaseUrl });
  const { row } = await findIssuedClient(telegramUserId, xui);
  if (!row) return null;
  if (row.client.enable === false) {
    const error = new Error('Client is disabled on the panel');
    error.code = 'CLIENT_DISABLED';
    throw error;
  }
  return {
    email: row.client.email,
    url: subscriptionUrl(policy, row.client.subId),
  };
}

async function ordinaryReply(update) {
  const limit = await store.fixedWindowRateLimit(
    'bot-start-user',
    update.telegramUserId,
    START_LIMIT,
  );
  if (!limit.allowed) return false;
  const globalLimit = await store.fixedWindowRateLimit(
    'bot-start-global',
    'all',
    START_GLOBAL_LIMIT,
  );
  if (!globalLimit.allowed) return false;
  const result = await existingSubscription(update.telegramUserId);
  const message = result
    ? subscriptionMessage(result)
    : (await store.registrationEnabled())
      ? startMessage()
      : pausedMessage();
  const sent = await sendTelegramMessage(update.chatId, message);
  if (!sent.sent) throw new Error('Telegram delivery failed');
  return true;
}

function pausedMessage() {
  return 'Hiện tại trang web đang tạm dừng xác minh đăng ký mới. Vui lòng quay lại sau. Các link đã cấp vẫn sử dụng bình thường.';
}

async function registrationReply(update) {
  const limit = await store.fixedWindowRateLimit('bot-registration-admin', update.telegramUserId, {
    limit: 10,
    windowSeconds: 60,
  });
  if (!limit.allowed) return false;
  const enabled =
    update.enabled === null
      ? await store.registrationEnabled()
      : await store.setRegistrationEnabled(update.enabled, update.updateId);
  const message =
    `Đăng ký xác minh trên web: ${enabled ? 'ĐANG BẬT' : 'ĐANG TẮT'}.\n` +
    'Dùng /dangky on để mở, /dangky off để tạm dừng. Link đã cấp không bị ảnh hưởng.';
  const sent = await sendTelegramMessage(update.chatId, message);
  if (!sent.sent) throw new Error('Telegram delivery failed');
  return true;
}

module.exports = async (request, response) => {
  if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
  if (!isTelegramWebhookSecretValid(request.headers['x-telegram-bot-api-secret-token'])) {
    return sendJson(response, 403, { error: 'Forbidden' });
  }

  let update;
  try {
    update = parsePrivateStartUpdate(await readJson(request));
  } catch {
    return sendJson(response, 400, { error: 'Invalid update' });
  }
  if (!update) return sendJson(response, 200, { ok: true });
  if (
    update.type === 'registration' &&
    (!isTelegramAdmin(update.telegramUserId) || update.updateId === null)
  ) {
    return sendJson(response, 200, { ok: true });
  }

  let updateClaimId = null;
  let webClaimToken = null;
  try {
    if (!store.configured()) throw new Error('Storage is not configured');
    if (update.updateId) {
      updateClaimId = randomUUID();
      const claimed = await store.claimWebhookUpdate(update.updateId, updateClaimId);
      if (!claimed) {
        const done =
          (await store.command(['GET', store.key('webhook:' + update.updateId)])) === 'done';
        return sendJson(response, done ? 200 : 503, { ok: done });
      }
    }

    if (update.type !== 'claim') {
      update.type === 'registration'
        ? await registrationReply(update)
        : await ordinaryReply(update);
      if (updateClaimId) await store.completeWebhookUpdate(update.updateId, updateClaimId);

      return sendJson(response, 200, { ok: true });
    }

    const limit = await store.fixedWindowRateLimit(
      'bot-claim-user',
      update.telegramUserId,
      CLAIM_LIMIT,
    );
    if (!limit.allowed) {
      if (updateClaimId) await store.completeWebhookUpdate(update.updateId, updateClaimId);
      return sendJson(response, 200, { ok: true });
    }
    if (require('../../lib/free-service').siteMode() !== 'telegram')
      throw Object.assign(new Error('Paused'), { code: 'REGISTRATION_PAUSED' });
    const consumed = await store.consumeWebClaim(update.claimToken, update.updateId);
    if (consumed === 'ready') {
      if (!(await sendTelegramMessage(update.chatId, verifiedMessage())).sent)
        throw new Error('Telegram delivery failed');
      await store.completeWebhookUpdate(update.updateId, updateClaimId);
      return sendJson(response, 200, { ok: true });
    }
    if (!consumed) {
      await ordinaryReply(update);
      if (updateClaimId) await store.completeWebhookUpdate(update.updateId, updateClaimId);

      return sendJson(response, 200, { ok: true });
    }

    webClaimToken = update.claimToken;
    const globalLimit = await store.fixedWindowRateLimit(
      'bot-claim-global',
      'all',
      CLAIM_GLOBAL_LIMIT,
    );
    if (!globalLimit.allowed) {
      await store.finishWebClaim(webClaimToken, { state: 'failed' });
      if (updateClaimId) await store.completeWebhookUpdate(update.updateId, updateClaimId);
      return sendJson(response, 200, { ok: true });
    }
    const policy = validatePolicy(await store.readPolicy(), { allowPastExpiry: true });
    const xui = createXuiClient({ subscriptionBaseUrl: policy.subscriptionBaseUrl });
    const result = await provisionForTelegram(
      update.telegramUserId,
      policy,
      xui,
      store,
      update.telegramUsername,
      update.telegramDisplayName,
    );
    const finished = await store.finishWebClaim(webClaimToken, {
      state: 'ready',
      email: result.email,
      url: result.url,
    });
    if (!finished) throw new Error('Verification expired');
    webClaimToken = null;
    const sent = await sendTelegramMessage(update.chatId, verifiedMessage());
    if (!sent.sent) throw new Error('Telegram delivery failed');
    if (updateClaimId) await store.completeWebhookUpdate(update.updateId, updateClaimId);
    if (result.created) await flushNewUserNotifications();
    return sendJson(response, 200, { ok: true });
  } catch (error) {
    console.error('[free-web] bot request failed', error.code || error.name || 'Error');
    const transient =
      error.message === 'Client creation is already in progress' ||
      error.message === 'Telegram delivery failed' ||
      ['TIMEOUT', 'NETWORK_ERROR', 'TimeoutError'].includes(error.code || error.name) ||
      error.status >= 500 ||
      error.status === 429;
    if (transient && updateClaimId) {
      const retry = await store
        .fixedWindowRateLimit('webhook-retry', update.updateId, { limit: 2, windowSeconds: 600 })
        .catch(() => null);
      if (retry?.allowed) {
        await store.releaseWebhookUpdate(update.updateId, updateClaimId).catch(() => {});
        return sendJson(response, 503, { error: 'Retry later' }, { 'retry-after': '5' });
      }
      if (error.message === 'Telegram delivery failed') {
        await store.completeWebhookUpdate(update.updateId, updateClaimId).catch(() => {});
        return sendJson(response, 200, { ok: false });
      }
    }
    if (webClaimToken)
      await store
        .finishWebClaim(webClaimToken, {
          state: error.code === 'CLIENT_DISABLED' ? 'disabled' : 'failed',
        })
        .catch(() => {});
    const message =
      error.code === 'REGISTRATION_PAUSED'
        ? pausedMessage()
        : error.code === 'CLIENT_DISABLED'
          ? disabledMessage()
          : error.code === 'CLIENT_ISSUANCE_CLOSED'
            ? 'Đợt cấp link hiện đã kết thúc. Vui lòng liên hệ quản trị viên.'
            : 'Chưa thể tạo hoặc lấy link lúc này. Vui lòng thử lại sau.';
    const sent = await sendTelegramMessage(update.chatId, message);
    if (sent.sent && updateClaimId)
      await store.completeWebhookUpdate(update.updateId, updateClaimId).catch(() => {});
    if (!sent.sent && updateClaimId)
      await store.releaseWebhookUpdate(update.updateId, updateClaimId).catch(() => {});
    return sendJson(response, sent.sent ? 200 : 503, { ok: false });
  }
};
