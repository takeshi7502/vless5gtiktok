const { createCipheriv, randomBytes, createHash } = require('node:crypto');
const tls = require('node:tls');
const store = require('./free-store');
const { key } = store;
const { createCache } = require('./free-cache');
const { telegramAdminIds, sendTelegramMessage } = require('./telegram');
const { keys } = require('./free-inbound-pairs');
const { loadIssuedClients } = require('./free-registry');
const cache = createCache({ maxEntries: 1, ttlMs: 60000 });

async function audit(action, target = '') {
  try {
    await store.command([
      'EVAL',
      `redis.call("LPUSH",KEYS[1],ARGV[1]); redis.call("LTRIM",KEYS[1],0,199); return redis.call("EXPIRE",KEYS[1],2592000)`,
      1,
      key('audit'),
      JSON.stringify({ action, target, at: Date.now() }),
    ]);
  } catch {
    console.error('[free-web] audit unavailable');
  }
}

function safeInspection({ redisKeys, clients, ...result }) {
  const fields = [
    'email',
    'comment',
    'tgId',
    'group',
    'enable',
    'totalGB',
    'expiryTime',
    'limitIp',
    'limitHwid',
    'reset',
    'resetDay',
    'resetMax',
    'trafficReset',
    'trafficResetDay',
  ];
  return {
    ...result,
    redisCount: redisKeys.length,
    clients: clients.map((row) => {
      const usage = Object.hasOwn(row, 'traffic') ? row.traffic : row.client.traffic;
      return {
        client: Object.fromEntries(fields.map((field) => [field, row.client[field]])),
        inboundIds: row.inboundIds ?? row.client.inboundIds,
        traffic: usage && { up: usage.up, down: usage.down },
      };
    }),
  };
}

async function setMetadata(rows, inbounds) {
  if (!Array.isArray(rows) || rows.length > 250) throw new Error('Invalid metadata');
  const names = new Set();
  const saved = rows.map((row) => {
    const inbound = inbounds.find((item) => item.id === row?.id);
    const name = inbound?.remark?.trim();
    if (
      !name ||
      names.has(name) ||
      typeof row.note !== 'string' ||
      row.note.length > 150 ||
      /https?:\/\/|:\/\//i.test(name + row.note)
    )
      throw new Error('Invalid metadata');
    names.add(name);
    return {
      id: inbound.id,
      name,
      warp: row.warp === true,
      adblock: row.adblock === true,
      note: row.note.trim(),
    };
  });
  await store.command(['SET', key('metadata'), JSON.stringify(saved)]);
  cache.clear();
}
async function publicMetadata() {
  if (!store.configured()) return [];
  return cache.get('metadata', async () => {
    try {
      return JSON.parse((await store.command(['GET', key('metadata')])) || '[]').map(
        ({ name, warp, adblock, note }) => ({ name, warp, adblock, note }),
      );
    } catch {
      return [];
    }
  });
}
async function overview() {
  const [events, last, failures, metadata] = await store.command([
    'EVAL',
    `return {redis.call("LRANGE",KEYS[1],0,19),redis.call("GET",KEYS[2]) or "null",redis.call("HLEN",KEYS[3]),redis.call("GET",KEYS[4]) or "[]"}`,
    4,
    key('audit'),
    key('health'),
    key('allocation:failures'),
    key('metadata'),
  ]);
  return {
    events: events.map((x) => JSON.parse(x)),
    health: JSON.parse(last),
    failures,
    metadata: JSON.parse(metadata),
    mode: require('./free-service').siteMode(),
    backupEnabled: hasBackupKey(),
  };
}

function hasBackupKey() {
  return /^[0-9a-f]{64}$/i.test(process.env.FREE_BACKUP_KEY || '');
}
async function backup() {
  if (!hasBackupKey()) throw new Error('Invalid backup key');
  const prefix = key('');
  const records = await store.scanClientRecords(null, true);
  const names = [
    'policy',
    'registration',
    'counter',
    'metadata',
    'generations',
    'sync:exceptions',
    'revoked-emails',
    keys().pairs.slice(prefix.length),
    'issued-emails',
    'deletions',
  ];
  const state = await store.command([
    'EVAL',
    `
    local result={}
    for i,k in ipairs(KEYS) do
      if i<=4 then result[i]=redis.call("GET",k) or ""
      elseif i==7 or i==9 then result[i]=redis.call("SMEMBERS",k)
      else result[i]=redis.call("HGETALL",k) end
    end
    return result`,
    names.length,
    ...names.map(key),
  ]);
  const data = {
    at: Date.now(),
    state: Object.fromEntries(names.map((name, i) => [name, state[i]])),
    records: Object.fromEntries([...records].filter(([name]) => !name.startsWith(key('claim:')))),
  };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(process.env.FREE_BACKUP_KEY, 'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return {
    version: 1,
    at: data.at,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  };
}

function certificateDays(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:') return null;
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: url.hostname,
      servername: url.hostname,
      port: Number(url.port) || 443,
      rejectUnauthorized: true,
    });
    const finish = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 4500);
    socket.once('error', () => finish(null));
    socket.once('secureConnect', () => {
      const expiry = Date.parse(socket.getPeerCertificate()?.valid_to);
      finish(Number.isFinite(expiry) ? Math.floor((expiry - Date.now()) / 86400000) : null);
    });
  });
}

async function maintenance(xui) {
  const health = { at: Date.now(), issues: [], backedUp: false };
  const { issues } = health;
  const checks = await Promise.allSettled([
    loadIssuedClients(xui),
    xui.listNodes(),
    certificateDays(process.env.XUI_ACCESS_URL),
    process.env.FREE_PUBLIC_SUBSCRIPTION_URL
      ? certificateDays(process.env.FREE_PUBLIC_SUBSCRIPTION_URL)
      : Promise.resolve(undefined),
  ]);
  if (checks[0].status === 'fulfilled') {
    health.clients = checks[0].value.length;
    if (Number(await store.command(['HLEN', key('allocation:failures')])) > 0)
      issues.push('Có lượt cấp client cần kiểm tra');
  } else issues.push('Không đọc được danh sách client');
  if (checks[1].status === 'fulfilled') {
    const nodes = checks[1].value;
    health.nodes = nodes.length;
    for (const node of nodes)
      if (
        node.enable !== false &&
        (node.online === false || node.status === 'offline' || node.status === 'error')
      )
        issues.push('Node #' + Number(node.id) + ' mất kết nối');
  } else issues.push('Không đọc được trạng thái node');
  for (const [i, name] of [
    [2, 'panel'],
    [3, 'subscription'],
  ]) {
    const days = checks[i].value;
    if (checks[i].status === 'rejected' || days === null)
      issues.push('Không xác thực được TLS ' + name);
    else if (days !== undefined && days <= 14) issues.push('TLS ' + name + ' sắp hết hạn');
  }
  if (hasBackupKey()) {
    try {
      const data = await backup();
      const date = new Date().toISOString().slice(0, 10);
      await store.command(['SET', key('backup:' + date), JSON.stringify(data), 'EX', 604800]);
      health.backedUp = true;
    } catch {
      issues.push('Sao lưu thất bại');
    }
  }
  const { flushNewUserNotifications } = require('./free-notifications');
  for (let i = 0; i < 3; i++) if (!(await flushNewUserNotifications())) break;
  const { syncJob } = require('./free-jobs');
  try {
    if (checks[0].status === 'fulfilled') await syncJob(xui, { action: 'continueSync' });
  } catch (err) {
    if (err.code !== 'SYNC_BUSY') issues.push('Đồng bộ bị gián đoạn');
  }
  await store.command(['SET', key('health'), JSON.stringify(health), 'EX', 604800]);
  if (issues.length) {
    const fingerprint = createHash('sha256').update(issues.sort().join('\n')).digest('hex');
    for (const admin of telegramAdminIds().slice(0, 3)) {
      const id = key('alert:' + admin + ':' + fingerprint);
      if ((await store.command(['SET', id, '1', 'EX', 172800, 'NX'])) === 'OK') {
        const sent = await sendTelegramMessage(
          admin,
          '⚠️ Kiểm tra hệ thống\n' + issues.slice(0, 10).join('\n'),
          { timeoutMs: 3000 },
        );
        if (!sent.sent) await store.command(['DEL', id]);
      }
    }
  }
  return health;
}
module.exports = {
  audit,
  safeInspection,
  overview,
  backup,
  maintenance,
  publicMetadata,
  setMetadata,
};
