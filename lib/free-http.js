function sendJson(response, status, data, extraHeaders = {}) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  for (const [name, value] of Object.entries(extraHeaders)) response.setHeader(name, value);
  response.end(JSON.stringify(data));
}

async function readJson(request, maxBytes = 64 * 1024) {
  const value = await parseBody(request, maxBytes);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid body');
  return value;
}
async function parseBody(request, maxBytes) {
  if (Buffer.isBuffer(request.body)) {
    if (request.body.length > maxBytes) throw new Error('Request too large');
    return JSON.parse(request.body.toString('utf8'));
  }
  if (request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body)) {
    if (Buffer.byteLength(JSON.stringify(request.body)) > maxBytes)
      throw new Error('Request too large');
    return request.body;
  }
  if (typeof request.body === 'string') {
    if (Buffer.byteLength(request.body) > maxBytes) throw new Error('Request too large');
    return JSON.parse(request.body);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

module.exports = { sendJson, readJson };
