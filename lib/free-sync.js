const store = require('./free-store');
const { isManagedRow } = require('./free-provision');
const { managedFields, expirySettings } = require('./free-policy');
const { updatePayload } = require('./free-client-update');
const { loadIssuedClients } = require('./free-registry');
const { parseClientEmail, compareClientEmails } = require('./free-client-id');

const BATCH_SIZE = 20;
const MAX_CONCURRENCY = 4;

function bulkFailures(result, members, successField) {
  if (!result || typeof result !== 'object') return members;
  const succeeded = Array.isArray(result[successField]) ? result[successField] : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  const completed = new Set([...succeeded, ...skipped]);
  return members.filter((email) => !completed.has(email));
}

async function mapWithConcurrency(items, limit, operation) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await operation(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function diff(row, policy, issuedAt, previousSettings) {
  const fields = managedFields(policy, issuedAt || Date.now());
  if (!issuedAt && policy.expiryMode === 'days' && !policy.startAfterFirstUse) {
    fields.expiryTime = row.client.expiryTime;
  }
  const settings = expirySettings(policy);
  const renewing = fields.reset > 0 || fields.resetDay > 0;
  const legacyRenewal =
    !previousSettings &&
    renewing &&
    fields.expiryTime > 0 &&
    row.client.reset === fields.reset &&
    row.client.resetDay === fields.resetDay &&
    row.client.expiryTime >= fields.expiryTime;
  // Activation and renewal advance the panel deadline; unchanged settings must not rewind it.
  if (
    row.client.expiryTime > 0 &&
    (policy.startAfterFirstUse ||
      (renewing && fields.expiryTime !== 0 && previousSettings === settings) ||
      legacyRenewal)
  ) {
    fields.expiryTime = row.client.expiryTime;
  }
  const changed = Object.entries(fields).some(([key, value]) => row.client[key] !== value);

  return { fields, settings, changed };
}

async function inspectClient(email, policy, xui, deps, meta) {
  try {
    if (meta?.skip) return { email, removed: true };
    const row = await xui.getClient(email);
    if (!isManagedRow(row) || row.client.email !== email || !Array.isArray(row.inboundIds))
      throw new Error('Client is no longer managed');
    if (row.client.enable === false) return { email, removed: true };
    const issuedAt = meta ? meta.issuedAt : await deps.readIssuedAt(email);
    const previousSettings = meta ? meta.settings : await deps.readExpirySettings?.(email);
    const { fields, settings, changed } = diff(row, policy, issuedAt, previousSettings);
    if (changed) await xui.updateClient(email, updatePayload(row.client, fields));
    if (previousSettings !== settings) await deps.saveExpirySettings?.(email, settings);

    const current = new Set(row.inboundIds || []);
    const desired = new Set(policy.inboundIds);
    return {
      email,
      updated: changed,
      attachIds: [...desired].filter((id) => !current.has(id)),
      detachIds: [...current].filter((id) => !desired.has(id)),
    };
  } catch (error) {
    if (error.code === 'NOT_FOUND') {
      await deps.removeIssuedEmail(email);
      return { email, removed: true };
    }
    return { email, error: true };
  }
}

function addMemberships(target, ids, email) {
  for (const id of ids) {
    if (!target.has(id)) target.set(id, []);
    target.get(id).push(email);
  }
}

async function syncBatch(policy, xui, cursor = 0, deps = store, afterEmail) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid cursor');
  if (
    afterEmail !== undefined &&
    (typeof afterEmail !== 'string' || !parseClientEmail(afterEmail))
  ) {
    throw new Error('Invalid last email');
  }
  const rows = await loadIssuedClients(xui, deps);
  const emails = rows.map((row) => row.client.email);
  // Continue by identity so a panel deletion between requests cannot skip a client.
  const remaining =
    afterEmail === undefined
      ? emails.slice(cursor)
      : emails.filter((email) => compareClientEmails(email, afterEmail) > 0);
  const batch = remaining.slice(0, BATCH_SIZE);
  const result = await applyBatch(batch, policy, xui, deps);
  const nextCursor = cursor + batch.length;
  return {
    ...result,
    done: batch.length >= remaining.length,
    cursor: nextCursor,
    afterEmail: batch.at(-1) || afterEmail,
    processed: Math.min(nextCursor, emails.length),
    total: emails.length,
  };
}

async function applyBatch(batch, policy, xui, deps, metadata) {
  const inspected = await mapWithConcurrency(batch, MAX_CONCURRENCY, (email) =>
    inspectClient(email, policy, xui, deps, metadata?.get(email)),
  );
  const attach = new Map();
  const detach = new Map();
  const errors = [];
  const updated = new Set();

  for (const item of inspected) {
    if (item.removed) continue;
    if (item.error) {
      errors.push(item.email);
      continue;
    }
    if (item.updated || item.attachIds.length || item.detachIds.length) updated.add(item.email);
    addMemberships(attach, item.attachIds, item.email);
    addMemberships(detach, item.detachIds, item.email);
  }

  for (const [id, members] of attach) {
    try {
      const result = await xui.bulkAttach({ emails: members, inboundIds: [id] });
      errors.push(...bulkFailures(result, members, 'attached'));
    } catch {
      errors.push(...members);
    }
  }
  // Never remove a functioning inbound unless the full replacement is confirmed.
  const needsCheck = inspected.filter(
    (item) => item.detachIds?.length && !errors.includes(item.email),
  );
  const verified = new Map();
  await mapWithConcurrency(needsCheck, MAX_CONCURRENCY, async ({ email }) => {
    try {
      const row = await xui.getClient(email);
      if (
        !isManagedRow(row) ||
        row.client.email !== email ||
        row.client.enable === false ||
        !policy.inboundIds.length ||
        !policy.inboundIds.every((id) => row.inboundIds.includes(id))
      )
        throw new Error('Incomplete replacement');
      verified.set(email, row.inboundIds);
    } catch {
      errors.push(email);
    }
  });
  for (const [id, candidates] of detach) {
    const members = candidates.filter(
      (email) => verified.get(email)?.includes(id) && !errors.includes(email),
    );
    if (!members.length) continue;
    try {
      const result = await xui.bulkDetach({ emails: members, inboundIds: [id] });
      errors.push(...bulkFailures(result, members, 'detached'));
    } catch {
      errors.push(...members);
    }
  }
  for (const email of errors) updated.delete(email);
  return { updated: updated.size, errors: [...new Set(errors)] };
}

module.exports = { BATCH_SIZE, MAX_CONCURRENCY, syncBatch, diff, applyBatch };
