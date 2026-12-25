const store = require('../../lib/free-store');
const { sendJson } = require('../../lib/free-http');
const { sameOrigin, newClaim, claimToken } = require('../../lib/free-auth');
const { serviceStatus } = require('../../lib/free-service');
const { requestIp, retryHeaders } = require('../../lib/free-request');
const { allowRead } = require('../../lib/free-read-guard');

module.exports = async (request, response) => {
  if (request.method === 'GET') {
    if (!allowRead(request, response, 'claim-status', 600)) return;
    try {
      const result = await store.readWebClaimLimited(claimToken(request), requestIp(request), {
        scope: 'claim-status',
        ipLimit: 600,
        tokenLimit: 90,
      });
      if (!result.allowed)
        return sendJson(response, 429, { error: 'Try again later' }, retryHeaders(result));
      return sendJson(response, 200, result.claim, { 'referrer-policy': 'no-referrer' });
    } catch {
      return sendJson(response, 503, { error: 'Service is unavailable' });
    }
  }
  if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
  if (!sameOrigin(request)) return sendJson(response, 403, { error: 'Forbidden' });
  if (!allowRead(request, response, 'claim-create', 30)) return;

  try {
    const status = await serviceStatus({ forClaim: true });
    if (!status.ready) return sendJson(response, 503, { error: 'Service is unavailable' });
    if (status.registrationOpen === false)
      return sendJson(response, 403, { code: 'REGISTRATION_PAUSED' });
    const { token, cookie } = newClaim(request);
    await store.issueWebClaim(token, requestIp(request));
    return sendJson(
      response,
      200,
      { token, botUsername: status.botUsername, expiresIn: 5 * 60 },
      {
        'set-cookie': cookie,
        'referrer-policy': 'no-referrer',
      },
    );
  } catch (error) {
    if (error.code === 'CLAIM_LIMIT')
      return sendJson(response, error.status, { error: 'Try again later' }, retryHeaders(error));
    if (error.code === 'REGISTRATION_PAUSED') return sendJson(response, 403, { code: error.code });
    return sendJson(response, 503, { error: 'Service is unavailable' });
  }
};
