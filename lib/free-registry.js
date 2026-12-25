const store = require('./free-store');
const { isManagedRow } = require('./free-provision');
const { compareClientEmails } = require('./free-client-id');

async function loadIssuedClients(xui, deps = store) {
  const snapshotAt = Date.now();
  const observed = await deps.listIssuedEmails();
  const rows = await xui.listClients();
  const byEmail = new Map();
  for (const item of rows) {
    const row = item?.client ? item : { client: item, inboundIds: item?.inboundIds };
    if (typeof row.client?.email !== 'string' || !row.client.email) {
      throw new Error('Invalid panel client list');
    }
    if (isManagedRow(row)) byEmail.set(row.client.email, row);
  }
  const emails = [...byEmail.keys()].sort(compareClientEmails);
  const seen = new Set(observed);
  if (emails.length !== seen.size || emails.some((email) => !seen.has(email)))
    await deps.reconcileIssuedEmails(emails, observed, snapshotAt);
  return emails.map((email) => byEmail.get(email));
}

module.exports = { loadIssuedClients };
