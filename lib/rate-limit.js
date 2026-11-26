const { createHmac } = require('node:crypto');
const { isIP } = require('node:net');

function validIp(value) {
  return typeof value === 'string' && value === value.trim() &&
    !value.includes('%') && isIP(value) !== 0;
}

function clientIp(req, env = process.env) {
  // Vercel overwrites this header; never trust other forwarded-IP headers.
  // https://vercel.com/docs/headers/request-headers#x-vercel-forwarded-for
  const localVercel = env.VERCEL_ENV === 'development';
  const deployed = !localVercel && (env.VERCEL === '1' ||
    env.VERCEL_ENV === 'production' || env.VERCEL_ENV === 'preview');
  if (!deployed && env.NODE_ENV === 'production' && !localVercel) {
    throw new Error('Trusted identity unavailable');
  }
  const ip = deployed
    ? req.headers['x-vercel-forwarded-for']
    : req.socket && req.socket.remoteAddress;
  if (!validIp(ip)) throw new Error('Trusted identity unavailable');
  return ip;
}

function signHeaders({ ip, kind = 'client', method, rawPath, timestamp = Math.floor(Date.now() / 1000) },
  secret = process.env.RATE_LIMIT_SIGNING_SECRET) {
  if (typeof secret !== 'string' || secret.trim().length < 32) {
    throw new Error('Signing configuration unavailable');
  }
  if (!validIp(ip) || !['client', 'prerender'].includes(kind) ||
      !Number.isSafeInteger(timestamp) || !/^[A-Za-z]+$/.test(method) ||
      typeof rawPath !== 'string' || !rawPath.startsWith('/') || /[?#\r\n]/.test(rawPath)) {
    throw new Error('Invalid signing input');
  }
  const upperMethod = method.toUpperCase();
  if (kind === 'prerender' &&
      (upperMethod !== 'GET' || !/^\/(?:cs\/part|cyclops_search\/part|parts)\/.+/.test(rawPath))) {
    throw new Error('Invalid prerender signing scope');
  }
  const payload = [timestamp, kind, ip, upperMethod, rawPath].join('\n');
  return {
    'x-rate-limit-ip': ip,
    'x-rate-limit-timestamp': String(timestamp),
    'x-rate-limit-kind': kind,
    'x-rate-limit-signature': createHmac('sha256', secret).update(payload).digest('hex'),
  };
}

function unavailable(res, status = 503, message = 'Service temporarily unavailable') {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
  if (status === 503) res.setHeader('Retry-After', '30');
  res.statusCode = status;
  res.end(message);
}

module.exports = { clientIp, signHeaders, unavailable };
