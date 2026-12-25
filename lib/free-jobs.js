const { randomUUID, createHash } = require('node:crypto');
const store = require('./free-store');
const { loadIssuedClients } = require('./free-registry');
const { diff, applyBatch, BATCH_SIZE } = require('./free-sync');
const { validatePolicy } = require('./free-policy');
const { key } = store;
const jobKey = key('sync:job');
const lockKey = key('sync:lock');
const exceptions = key('sync:exceptions');

async function exclusive(fn, deps = store) {
  const owner = randomUUID();
  if ((await deps.command(['SET', lockKey, owner, 'NX', 'EX', 120])) !== 'OK')
    throw Object.assign(new Error('Busy'), { code: 'SYNC_BUSY' });
  try {
    return await fn(owner);
  } finally {
    await deps
      .command([
        'EVAL',
        `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0`,
        1,
        lockKey,
        owner,
      ])
      .catch(() => {});
  }
}

async function metadata(emails, deps) {
  const map = new Map();
  for (let offset = 0; offset < emails.length; offset += 400) {
    const part = emails.slice(offset, offset + 400);
    const data = await deps.command([
      'EVAL',
      `
      local rows={}
      for _,email in ipairs(ARGV) do
        table.insert(rows,{redis.call('GET',KEYS[1]..email) or '',redis.call('GET',KEYS[2]..email) or '',redis.call('HEXISTS',KEYS[3],email)+redis.call('SISMEMBER',KEYS[4],email)+redis.call('HEXISTS',KEYS[5],string.match(email,'^(#%d+)'))})
      end
      return rows`,
      5,
      key('issued-at:'),
      key('expiry-settings:'),
      exceptions,
      key('revoked-emails'),
      key('deletions'),
      ...part,
    ]);
    if (data.length !== part.length) throw new Error('Invalid sync metadata');
    data.forEach(([at, settings, skip], i) =>
      map.set(part[i], { issuedAt: Number(at), settings, skip: Number(skip) > 0 }),
    );
  }
  return map;
}

async function plan(policy, xui, deps) {
  const rows = await loadIssuedClients(xui, deps);
  const meta = await metadata(
    rows.map((row) => row.client.email),
    deps,
  );
  const queue = [];
  for (const row of rows) {
    const { email, enable } = row.client;
    const data = meta.get(email);
    if (data.skip || enable === false) continue;
    const { changed } = diff(row, policy, data.issuedAt, data.settings);
    const ids = row.inboundIds;
    if (
      changed ||
      !Array.isArray(ids) ||
      ids.length !== policy.inboundIds.length ||
      !policy.inboundIds.every((id) => ids.includes(id))
    )
      queue.push(email);
  }
  return { total: rows.length, queue };
}

function summary(job) {
  if (!job) return null;
  const { id, processed, total, updated, errors, paused } = job;
  return {
    id,
    processed,
    total,
    updated,
    errors,
    paused,
    cursor: processed,
    done: job.queue.length === 0,
  };
}

// Stop issuing calls from the rest of a batch after a transport or service failure.
// User-specific validation errors stay local to the affected client.
function guardedPanel(xui) {
  let stopped = false;
  const panel = {};
  for (const method of ['getClient', 'updateClient', 'bulkAttach', 'bulkDetach']) {
    panel[method] = async (...args) => {
      if (stopped) throw new Error('Panel cooldown');
      try {
        return await xui[method](...args);
      } catch (error) {
        if (
          ['TIMEOUT', 'NETWORK_ERROR', 'INVALID_RESPONSE'].includes(error.code) ||
          [401, 403, 429].includes(error.status) ||
          error.status >= 500
        )
          stopped = true;
        throw error;
      }
    };
  }
  return { panel, stopped: () => stopped };
}

async function syncJob(xui, body = {}, deps = store) {
  return exclusive(async (owner) => {
    const [raw, saved] = await deps.command(['MGET', key('policy'), jobKey]);
    const revision = createHash('sha256')
      .update(raw || '')
      .digest('hex');
    let job = JSON.parse(saved || 'null');
    if (
      body.action === 'continueSync' &&
      (!job || job.paused || !job.queue.length || job.revision !== revision)
    )
      return null;
    const policy = validatePolicy(JSON.parse(raw), { allowPastExpiry: true });
    if (body.action === 'retrySync' && (!job?.errors.length || job.queue.length))
      throw new Error('Invalid sync retry');
    if (body.jobId && (job?.id !== body.jobId || job.revision !== revision))
      throw new Error('Invalid sync job');
    if (body.action === 'pauseSync' && job && body.jobId === job.id) job.paused = true;
    else {
      if (
        body.action === 'retrySync' &&
        job?.errors.length &&
        body.jobId === job.id &&
        !job.queue.length
      ) {
        job = {
          id: randomUUID(),
          revision,
          queue: job.errors,
          total: job.errors.length,
          errors: [],
          updated: 0,
          processed: 0,
          paused: false,
        };
      } else if (!body.jobId && (!job?.queue.length || job.revision !== revision)) {
        const { total, queue } = await plan(policy, xui, deps);
        job = {
          id: randomUUID(),
          revision,
          queue,
          total,
          processed: total - queue.length,
          updated: 0,
          errors: [],
          paused: false,
        };
      }
      if (!job) throw new Error('Invalid sync job');
      if (body.jobId && body.action === 'sync' && body.cursor !== job.processed)
        return { ...summary(job), issuedCount: await deps.countIssuedEmails() };
      if (job.paused && !body.resume) return summary(job);
      job.paused = false;
      if (job.queue.length) {
        const batch = job.queue.splice(0, BATCH_SIZE);
        const meta = await metadata(batch, deps);
        const { panel, stopped } = guardedPanel(xui);
        const result = await applyBatch(batch, policy, panel, deps, meta);
        if (stopped() && job.queue.length) job.paused = true;
        job.errors.push(...result.errors);
        job.processed += batch.length;
        job.updated += result.updated;
      }
    }
    const written = await deps.command([
      'EVAL',
      `if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
      redis.call('SET',KEYS[3],ARGV[3],'EX',86400*3)
      return 1+redis.call('SCARD',KEYS[4])`,
      4,
      lockKey,
      key('policy'),
      jobKey,
      key('issued-emails'),
      owner,
      raw,
      JSON.stringify(job),
    ]);
    if (!Number(written)) throw new Error('Sync interrupted');
    return { ...summary(job), issuedCount: Number(written) - 1 };
  }, deps);
}
module.exports = { syncJob, plan, summary, exclusive, jobKey, exceptions };
