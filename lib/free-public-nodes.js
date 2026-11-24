const { createCache } = require('./free-cache');
const { fetchSubscription } = require('./free-subscription');

const cache = createCache({ maxEntries: 1, ttlMs: 60_000 });
const nodeLink = /^(vless|vmess|trojan|ss|hysteria2?|tuic):\/\/\S/im;
const maxNodes = 128;

function decodeLabel(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function labelFromLink(link) {
  const fragment = link.indexOf('#');
  if (fragment !== -1) return decodeLabel(link.slice(fragment + 1).replace(/\+/g, ' '));
  if (!/^vmess:\/\//i.test(link)) return '';
  try {
    const { ps } = JSON.parse(Buffer.from(link.slice(8), 'base64').toString('utf8'));
    return typeof ps === 'string' ? ps : '';
  } catch {
    return '';
  }
}

function extractNodeNames(body, source) {
  const text = body.toString('utf8').trim();
  const content = nodeLink.test(text) ? text : Buffer.from(text, 'base64').toString('utf8');
  const token = decodeLabel(source.pathname.split('/').filter(Boolean).at(-1) || '');
  const secrets = [token, ...source.searchParams.values()].filter(Boolean);
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => nodeLink.test(line))
    .slice(0, maxNodes)
    .map((link, index) => {
      const label = labelFromLink(link)
        .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
        .trim();
      const decodedLabel = decodeLabel(label);
      if (
        !label ||
        /:\/\/|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.test(decodedLabel) ||
        secrets.some(
          (secret) =>
            decodedLabel === secret || (secret.length >= 8 && decodedLabel.includes(secret)),
        )
      )
        return `Node ${index + 1}`;
      return label.slice(0, 160);
    });
}

async function publicNodeNames() {
  const value = process.env.FREE_PUBLIC_SUBSCRIPTION_URL?.trim();
  if (!value) return [];
  return cache.get(value, async () => {
    try {
      const source = new URL(value);
      if (source.protocol !== 'https:' || source.username || source.password || source.hash)
        return null;
      const { body } = await fetchSubscription(source, 5_000);
      const names = extractNodeNames(body, source);
      return names.length ? names : null;
    } catch {
      // Cache failed reads briefly as well. Neither the source nor upstream errors are public.
      return null;
    }
  });
}

module.exports = { publicNodeNames };
