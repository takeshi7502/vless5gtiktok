const { sendJson } = require('../../lib/free-http');
const { serviceStatus } = require('../../lib/free-service');
const { allowRead } = require('../../lib/free-read-guard');
const { publicNodeNames } = require('../../lib/free-public-nodes');

const statusCache = require('../../lib/free-cache').createCache({ maxEntries: 1, ttlMs: 5000 });
module.exports = async (request, response) => {
  if (request.method !== 'GET') return sendJson(response, 405, { error: 'Method not allowed' });
  const query = new URLSearchParams(request.url?.split('?')[1]);
  if (query.get('view') === 'nodes') {
    if (!allowRead(request, response, 'public-nodes')) return;
    const [nodes, metadata] = await Promise.all([
      publicNodeNames(),
      require('../../lib/free-ops').publicMetadata(),
    ]);
    if (!nodes) return sendJson(response, 502, { error: 'Node list unavailable' });
    return sendJson(
      response,
      200,
      { nodes, metadata },
      {
        'cache-control': 'public, max-age=0, s-maxage=60',
      },
    );
  }
  if (!allowRead(request, response, 'public')) return;
  const status = await statusCache.get('public', () => serviceStatus());
  return sendJson(
    response,
    200,
    status,
    status.ready
      ? {
          'cache-control': 'public, max-age=0, s-maxage=15',
        }
      : {},
  );
};
