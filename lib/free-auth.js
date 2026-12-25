const { randomInt, createHash, randomBytes, createHmac, timingSafeEqual } = require('node:crypto');

const COOKIE_NAME = 'free_web_admin';
const SESSION_SECONDS = 12 * 60 * 60;

function secret() {
  const value = process.env.FREE_ADMIN_SECRET;
  if (!value || value.length < 32) throw new Error('Admin secret is not configured');
  return value;
}

function equal(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function validPassword(password) {
  return typeof password === 'string' && equal(password, secret());
}

function signature(value) {
  const signingKey = process.env.FREE_SESSION_SECRET || secret();
  if (signingKey.length < 32) throw new Error('Session secret is too short');
  return createHmac('sha256', signingKey).update(`admin-session:${value}`).digest('base64url');
}

function secureAttribute(request) {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(request?.headers?.host || '') ? '' : '; Secure';
}

function sessionCookie(request, id = randomBytes(24).toString('base64url')) {
  const expires = String(Math.floor(Date.now() / 1000) + SESSION_SECONDS);
  const data = expires + '.' + id;
  const value = data + '.' + signature(data);
  return `${COOKIE_NAME}=${value}; Path=/api/free/admin; Max-Age=${SESSION_SECONDS}; HttpOnly${secureAttribute(request)}; SameSite=Strict`;
}

function clearSessionCookie(request) {
  return `${COOKIE_NAME}=; Path=/api/free/admin; Max-Age=0; HttpOnly${secureAttribute(request)}; SameSite=Strict`;
}

function authenticated(request) {
  const cookie = String(request.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`));
  if (!cookie) return false;
  const value = cookie.slice(COOKIE_NAME.length + 1);
  const [expires, id, mac, extra] = value.split('.');
  if (extra !== undefined || !/^\d{10}$/.test(expires) || !mac) return false;
  if (Number(expires) <= Math.floor(Date.now() / 1000)) return false;
  return /^[\w-]{32}$/.test(id) && equal(mac, signature(expires + '.' + id));
}

const store = require('./free-store');
const prefix = 'free-web:v1:admin:';
function sessionKey(request) {
  const value = request.headers.cookie
    .split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith(COOKIE_NAME + '='));
  return prefix + 'session:' + value.split('.')[1];
}
async function openSession(request) {
  const id = randomBytes(24).toString('base64url');
  await store.command([
    'EVAL',
    `return redis.call('SET', KEYS[1], redis.call('GET',KEYS[2]) or '0', 'EX',ARGV[1])`,
    2,
    prefix + 'session:' + id,
    prefix + 'epoch',
    SESSION_SECONDS,
  ]);
  return sessionCookie(request, id);
}
async function activeSession(request) {
  if (!authenticated(request)) return false;
  const [epoch, global] = await store.command(['MGET', sessionKey(request), prefix + 'epoch']);
  return epoch !== null && epoch === (global || '0');
}
async function revokeSession(request, all = false) {
  if (all) await store.command(['SET', prefix + 'epoch', randomBytes(16).toString('hex')]);
  else await store.command(['DEL', sessionKey(request)]);
}
function claimProof(secret) {
  return createHash('sha256')
    .update('claim:' + secret)
    .digest('base64url');
}
function newClaim(request) {
  const secret = randomBytes(32).toString('base64url');
  const token = claimProof(secret);
  return {
    token,
    cookie: `fw_${token}=${secret}; Path=/api/free; Max-Age=300; HttpOnly${secureAttribute(request)}; SameSite=Strict`,
  };
}
function claimToken(request) {
  const token = request.headers?.['x-free-web-claim'];
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return '';
  const cookie = String(request.headers.cookie || '')
    .split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith('fw_' + token + '='));
  return cookie && equal(token, claimProof(cookie.slice(('fw_' + token + '=').length)))
    ? token
    : '';
}
async function verifySecondFactor(input) {
  const admin = process.env.FREE_ADMIN_OTP_CHAT_ID;
  if (!admin) return true;
  const { telegramAdminIds, sendTelegramMessage } = require('./telegram');
  if (!telegramAdminIds().includes(admin)) throw new Error('Invalid OTP recipient');
  const otpKey = prefix + 'otp';
  if (!input) {
    const code = String(randomInt(100000, 1000000));
    if (
      (await store.command(['SET', otpKey, signature('otp:' + code), 'NX', 'EX', 180])) === 'OK'
    ) {
      const sent = await sendTelegramMessage(
        admin,
        'Mã đăng nhập quản trị web: ' + code + '. Hiệu lực 3 phút. Không chia sẻ mã này.',
      );
      if (!sent.sent) throw new Error('OTP delivery failed');
    }
    return null;
  }
  if (!/^\d{6}$/.test(input)) return false;
  const attempts = await store.fixedWindowRateLimit('admin-otp', 'all', {
    limit: 5,
    windowSeconds: 180,
  });
  if (!attempts.allowed) return false;
  return (
    Number(
      await store.command([
        'EVAL',
        `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0`,
        1,
        otpKey,
        signature('otp:' + input),
      ]),
    ) === 1
  );
}

function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  try {
    const url = new URL(origin);
    const host = request.headers.host;
    const loopback = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host || '');
    return (
      url.host === host && (url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
    );
  } catch {
    return false;
  }
}

module.exports = {
  verifySecondFactor,
  activeSession,
  openSession,
  revokeSession,
  newClaim,
  claimToken,
  validPassword,
  sessionCookie,
  clearSessionCookie,
  authenticated,
  sameOrigin,
};
