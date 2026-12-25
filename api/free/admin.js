const store = require('../../lib/free-store');
const { readJson, sendJson } = require('../../lib/free-http');
const {
  activeSession,
  verifySecondFactor,
  revokeSession,
  validPassword,
  openSession,
  clearSessionCookie,
  sameOrigin,
} = require('../../lib/free-auth');
const { DEFAULT_POLICY, validatePolicy } = require('../../lib/free-policy');
const { syncJob, jobKey, summary, exclusive, exceptions } = require('../../lib/free-jobs');
const { allowRead } = require('../../lib/free-read-guard');
const ops = require('../../lib/free-ops');
const { loadIssuedClients } = require('../../lib/free-registry');
const { createXuiClient } = require('../../lib/xui');
const { requestIp, retryHeaders } = require('../../lib/free-request');
const { clearStatusCache } = require('../../lib/free-service');
const { parseClientEmail } = require('../../lib/free-client-id');
const {
  AdminClientError,
  inspectAdminClient,
  deleteAdminClient,
} = require('../../lib/free-admin-clients');
const {
  InboundPairError,
  listInboundPairs,
  createWsPair,
  deleteWsPair,
} = require('../../lib/free-inbound-pairs');

const LOGIN_LIMIT = Object.freeze({ limit: 8, windowSeconds: 15 * 60 });

function adminReady() {
  return Boolean(process.env.FREE_ADMIN_SECRET && process.env.FREE_ADMIN_SECRET.length >= 32);
}

async function registerWebhook() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const site = process.env.PUBLIC_SITE_URL;
  if (!token || !secret || !site || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    throw new Error('Telegram webhook configuration is incomplete');
  }
  const url = new URL(site);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('PUBLIC_SITE_URL must be HTTPS');
  }
  url.pathname = '/api/free/webhook';
  const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: url.toString(),
      secret_token: secret,
      allowed_updates: ['message'],
      max_connections: 1,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  if (!response.ok || result.ok !== true) throw new Error('Telegram rejected the webhook');
}

async function adminData() {
  const data = {
    authenticated: true,
    configured: false,
    policy: DEFAULT_POLICY,
    inbounds: [],
    issuedCount: null,
    storageUnavailable: false,
  };
  if (!store.configured()) {
    data.storageUnavailable = true;
    return data;
  }
  const [savedPolicy, job] = await store
    .command(['MGET', store.key('policy'), jobKey])
    .then((values) => values.map((x) => JSON.parse(x || 'null')));
  data.job = summary(job);
  data.policy = savedPolicy || DEFAULT_POLICY;
  try {
    validatePolicy(savedPolicy, { allowPastExpiry: true });
    data.configured = true;
  } catch {
    /* policy must be completed before self-service is enabled */
  }
  try {
    const xui = createXuiClient();
    const [inbounds, clients] = await Promise.all([availableInbounds(xui), loadIssuedClients(xui)]);
    data.inbounds = inbounds;
    data.issuedCount = clients.length;
  } catch {
    data.panelUnavailable = true;
  }
  return data;
}

async function availableInbounds(xui) {
  return (await xui.listInboundChoices())
    .filter(
      (inbound) =>
        inbound.enable === true && (inbound.protocol === 'vless' || inbound.protocol === 'vmess'),
    )
    .map(({ id, remark, protocol, port }) => ({ id, remark, protocol, port }));
}

module.exports = async (request, response) => {
  if (!allowRead(request, response, 'admin', 120)) return;
  if (!adminReady()) return sendJson(response, 503, { error: 'Admin is not configured' });
  if (request.method === 'GET') {
    try {
      if (!(await activeSession(request))) return sendJson(response, 200, { authenticated: false });
      const limit = await store.fixedWindowRateLimit('admin-dashboard', 'all', {
        limit: 12,
        windowSeconds: 60,
      });
      if (!limit.allowed) return sendJson(response, 429, { error: 'Busy' }, retryHeaders(limit));
      return sendJson(response, 200, await adminData());
    } catch {
      return sendJson(response, 503, { error: 'Unable to load admin data' });
    }
  }
  if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
  if (!sameOrigin(request)) return sendJson(response, 403, { error: 'Forbidden' });

  let body;
  try {
    body = await readJson(request);
  } catch {
    return sendJson(response, 400, { error: 'Invalid request' });
  }
  if (body.action === 'login') {
    try {
      const limit = await store.fixedWindowRateLimit(
        'admin-login-ip',
        requestIp(request),
        LOGIN_LIMIT,
      );
      if (!limit.allowed)
        return sendJson(response, 429, { error: 'Try again later' }, retryHeaders(limit));
    } catch {
      return sendJson(response, 503, { error: 'Login is temporarily unavailable' });
    }
    if (!validPassword(body.password))
      return sendJson(response, 401, { error: 'Invalid credentials' });
    try {
      const factor = await verifySecondFactor(body.otp);
      if (factor === null) return sendJson(response, 200, { otpRequired: true });
      if (!factor) return sendJson(response, 401, { error: 'Invalid credentials' });
      const cookie = await openSession(request);
      await ops.audit('login');
      return sendJson(response, 200, { authenticated: true }, { 'set-cookie': cookie });
    } catch {
      return sendJson(response, 503, { error: 'Login unavailable' });
    }
  }
  try {
    if (!(await activeSession(request))) return sendJson(response, 401, { error: 'Unauthorized' });
    if (['logout', 'logoutAll'].includes(body.action)) {
      await revokeSession(request, body.action === 'logoutAll');
      await ops.audit(body.action);
      return sendJson(
        response,
        200,
        { authenticated: false },
        { 'set-cookie': clearSessionCookie(request) },
      );
    }
    if (
      [
        'save',
        'registerWebhook',
        'operations',
        'backup',
        'exception',
        'retrySync',
        'pauseSync',
        'setMetadata',
      ].includes(body.action) ||
      (body.action === 'sync' && !body.jobId)
    ) {
      const limit = await store.fixedWindowRateLimit(
        'admin-' + body.action.toLowerCase(),
        'panel',
        { limit: body.action === 'backup' ? 2 : 6, windowSeconds: 60 },
      );
      if (!limit.allowed) return sendJson(response, 429, { error: 'Busy' }, retryHeaders(limit));
    }
    if (body.action === 'operations') return sendJson(response, 200, await ops.overview());
    if (body.action === 'backup') {
      const backup = await ops.backup();
      await ops.audit('backup');
      return sendJson(response, 200, backup);
    }
    if (body.action === 'setMetadata') {
      await ops.setMetadata(body.rows, await availableInbounds(createXuiClient()));
      await ops.audit('setMetadata');
      return sendJson(response, 200, { saved: true });
    }
    if (body.action === 'exception') {
      if (!parseClientEmail(body.email) || typeof body.skip !== 'boolean')
        throw new Error('Invalid client');
      await exclusive(async () => {
        const row = await createXuiClient().getClient(body.email);
        if (
          !require('../../lib/free-provision').isManagedRow(row) ||
          row.client.email !== body.email
        )
          throw new Error('Invalid client');
        await store.command(
          body.skip ? ['HSET', exceptions, body.email, '1'] : ['HDEL', exceptions, body.email],
        );
      });
      await ops.audit('exception', body.email);
      return sendJson(response, 200, { skip: body.skip });
    }
    if (['inspectClient', 'deleteClient'].includes(body.action)) {
      const limit = await store.fixedWindowRateLimit('admin-client-management', 'panel', {
        limit: 20,
        windowSeconds: 60,
      });
      if (!limit.allowed)
        return sendJson(
          response,
          429,
          { error: 'Thao tác quá nhanh. Vui lòng thử lại sau.', code: 'ADMIN_CLIENT' },
          retryHeaders(limit),
        );
      const xui = createXuiClient();
      const result =
        body.action === 'inspectClient'
          ? await inspectAdminClient(body.clientId, xui)
          : await exclusive(() => deleteAdminClient(body.clientId, body.confirmation, xui));
      if (body.action === 'inspectClient') {
        const email = result.clients.at(-1)?.client.email;
        result.skip = Boolean(email && Number(await store.command(['HEXISTS', exceptions, email])));
        return sendJson(response, 200, ops.safeInspection(result));
      }
      await ops.audit(body.action, result.base);
      return sendJson(response, 200, result);
    }
    if (['inboundPairs', 'createWsPair', 'deleteWsPair'].includes(body.action)) {
      const limit = await store.fixedWindowRateLimit(
        body.action === 'inboundPairs' ? 'admin-inbound-read' : 'admin-inbound-write',
        'panel',
        {
          limit: body.action === 'inboundPairs' ? 60 : 20,
          windowSeconds: 60,
        },
      );
      if (!limit.allowed)
        return sendJson(
          response,
          429,
          { error: 'Thao tác quá nhanh. Vui lòng thử lại sau.' },
          retryHeaders(limit),
        );
      const xui = createXuiClient();
      if (body.action === 'inboundPairs') {
        return sendJson(response, 200, { rows: await listInboundPairs(xui) });
      }
      const result =
        body.action === 'createWsPair'
          ? await createWsPair(body.sourceId, body.port, xui)
          : await exclusive(() => deleteWsPair(body.sourceId, xui));
      clearStatusCache();
      if (result.created && result.ws?.nodeId) {
        const nodes = await xui.listNodes().catch(() => null);
        const node = nodes?.find((item) => item.id === result.ws.nodeId);
        if (!node || node.online === false || node.status === 'offline' || node.status === 'error')
          result.warning = 'Đã tạo WS nhưng chưa xác nhận được trạng thái node trên panel.';
      }
      await ops.audit(body.action, String(Number(body.sourceId)));
      return sendJson(response, 200, result);
    }
    if (body.action === 'save') {
      const policy = validatePolicy(body.policy);
      const xui = createXuiClient();
      const inbounds = await availableInbounds(xui);
      const available = new Set(inbounds.map((inbound) => inbound.id));
      if (policy.inboundIds.some((id) => !available.has(id))) {
        return sendJson(response, 400, { error: 'One or more inbounds are unavailable' });
      }
      await exclusive(async () => {
        await store.command([
          'EVAL',
          `redis.call('SET',KEYS[1],ARGV[1]); return redis.call('DEL',KEYS[2])`,
          2,
          store.key('policy'),
          jobKey,
          JSON.stringify(policy),
        ]);
      });
      await ops.audit('save');
      clearStatusCache();
      return sendJson(response, 200, { saved: true, policy });
    }
    if (['sync', 'pauseSync', 'retrySync'].includes(body.action)) {
      if (body.action !== 'sync' && !body.jobId) throw new Error('Invalid sync job');
      const result = await syncJob(createXuiClient(), body);
      if (!body.jobId || body.action !== 'sync') await ops.audit(body.action);
      return sendJson(response, 200, result);
    }
    if (body.action === 'clientStatus') {
      const refresh = await store.command([
        'SET',
        store.key('admin:refresh-count'),
        '1',
        'NX',
        'EX',
        120,
      ]);
      const issuedCount =
        refresh === 'OK'
          ? (await loadIssuedClients(createXuiClient())).length
          : await store.countIssuedEmails();
      return sendJson(response, 200, { issuedCount });
    }
    if (body.action === 'registerWebhook') {
      await registerWebhook();
      await ops.audit('registerWebhook');
      return sendJson(response, 200, { registered: true });
    }
    return sendJson(response, 400, { error: 'Unknown action' });
  } catch (error) {
    if (error.code === 'SYNC_BUSY')
      return sendJson(response, 409, { error: 'Sync busy' }, { 'retry-after': '5' });
    if (error instanceof AdminClientError)
      return sendJson(response, error.status, { error: error.message, code: 'ADMIN_CLIENT' });
    if (error instanceof InboundPairError)
      return sendJson(response, error.status, { error: error.message, code: 'INBOUND_PAIR' });
    console.error('[free-web] admin action failed', error.code || error.name || 'Error');
    const validation =
      error.message?.startsWith('Invalid ') ||
      error.message?.startsWith('Select ') ||
      error.message?.startsWith('Traffic ') ||
      error.message?.startsWith('Expiry ') ||
      error.message?.startsWith('Subscription ');
    return sendJson(response, validation ? 400 : 502, {
      error: validation ? error.message : 'Admin action failed',
    });
  }
};
