const { timingSafeEqual } = require('node:crypto');
const { sendJson } = require('../../lib/free-http');
const store = require('../../lib/free-store');
const { maintenance } = require('../../lib/free-ops');
const { createXuiClient } = require('../../lib/xui');
module.exports = async (request, response) => {
  const secret = process.env.CRON_SECRET;
  if (request.method !== 'GET' || !secret || secret.length < 32) return sendJson(response, 404, {});
  const supplied = Buffer.from(request.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return sendJson(response, 403, {});
  try {
    if (
      (await store.command(['SET', store.key('maintenance:lock'), '1', 'EX', 1800, 'NX'])) !== 'OK'
    )
      return sendJson(response, 200, { skipped: true });
    await maintenance(createXuiClient());
    return sendJson(response, 200, { ok: true });
  } catch {
    return sendJson(response, 503, { ok: false });
  }
};
