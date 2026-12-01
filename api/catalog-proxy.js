const https = require('node:https');
const { pipeline } = require('node:stream');
const { clientIp, signHeaders, unavailable } = require('../lib/rate-limit');
const { isCatalogRequest } = require('../lib/catalog-scope');
const { logCatalogFailure } = require('../lib/catalog-diagnostics');

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);
const ROUTING_QUERY_KEYS = new Set(['__catalog_path', 'catalogPath']);
const IDENTITY_HEADERS = new Set([
  'forwarded', 'x-real-ip', 'x-client-ip', 'client-ip', 'true-client-ip',
  'cf-connecting-ip', 'fastly-client-ip', 'x-cluster-client-ip',
  'x-envoy-external-address',
]);

function filterHeaders(headers) {
  const blocked = new Set(HOP_HEADERS);
  for (const token of String(headers.connection || '').toLowerCase().split(',')) {
    blocked.add(token.trim());
  }
  const result = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (value === undefined || blocked.has(name) || name === 'host' ||
        IDENTITY_HEADERS.has(name) || /^x-(?:rate-limit-|forwarded-|vercel-|amzn-)/.test(name)) continue;
    result[name] = value;
  }
  return result;
}

function requestTarget(req) {
  const queryAt = req.url.indexOf('?');
  const pathname = queryAt < 0 ? req.url : req.url.slice(0, queryAt);
  const rawQuery = queryAt < 0 ? '' : req.url.slice(queryAt + 1);
  // Vercel may expose either the browser URL or the internal rewrite URL.
  // Captured rewrite parameters are not product filters. Vercel can expose
  // real search parameters in req.query even when req.url contains only the
  // internal destination. Preserve raw values and append only missing keys.
  const queryParts = rawQuery ? rawQuery.split('&').filter((entry) =>
    !ROUTING_QUERY_KEYS.has(decodeURIComponent(entry.split('=', 1)[0].replace(/\+/g, ' ')))) : [];
  const present = new Set(new URLSearchParams(queryParts.join('&')).keys());
  for (const [name, value] of Object.entries(req.query || {})) {
    if (ROUTING_QUERY_KEYS.has(name) || present.has(name) || value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item !== 'string') throw new Error('Invalid query parameter');
      queryParts.push(`${encodeURIComponent(name)}=${encodeURIComponent(item)}`);
    }
  }
  const query = queryParts.join('&');
  if (pathname !== '/api/catalog-proxy') {
    return backendTarget(pathname + (query ? `?${query}` : ''));
  }
  const values = new URLSearchParams(rawQuery).getAll('__catalog_path');
  const metadata = values.length ? (values.length === 1 ? values[0] : null)
    : req.query && req.query.__catalog_path;
  if (typeof metadata !== 'string') throw new Error('Missing catalog route');
  let rawPath;
  if (/^\/(?:cs|cyclops_search)\/(?:categories|manufacturers|search)$/.test(metadata) ||
      metadata === '/inventory/quantities') {
    rawPath = metadata;
  } else {
    const match = metadata.match(/^(\/(?:cs|cyclops_search)\/(?:category|part)\/)(.+)$/);
    if (!match) throw new Error('Invalid catalog route');
    rawPath = match[1] + encodeURIComponent(match[2]);
  }
  return backendTarget(`/api${rawPath}${query ? `?${query}` : ''}`);
}

function backendTarget(url) {
  // Keep the encoded path unchanged for both the wire and the signature.
  // Only the query and the API Gateway stage are excluded from the signature.
  if (typeof url !== 'string' || !url.startsWith('/api/') ||
      /[^\x21-\x7e]|#|\\/.test(url) || /%(?![0-9a-f]{2})/i.test(url)) {
    throw new Error('Invalid API path');
  }
  const queryAt = url.indexOf('?');
  const pathname = queryAt < 0 ? url : url.slice(0, queryAt);
  const query = queryAt < 0 ? '' : url.slice(queryAt);
  const rawPath = pathname.slice(4);
  if (decodeURIComponent(rawPath).split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('Invalid API path');
  }
  const locator = /^\/(?:cs|cyclops_search)(?:\/|$)/.test(rawPath);
  return {
    hostname: locator
      ? 'obkg1pw61g.execute-api.us-west-2.amazonaws.com'
      : 'e1hygwwcle.execute-api.us-west-2.amazonaws.com',
    path: `${locator ? '/prod' : '/dev'}${rawPath}${query}`,
    rawPath,
  };
}

function publicLocation(value, target) {
  if (typeof value !== 'string') return value;
  try {
    const url = new URL(value, `https://${target.hostname}${target.path}`);
    const stage = target.hostname.startsWith('obkg1pw61g.') ? '/prod' : '/dev';
    if (url.protocol === 'https:' && url.hostname === target.hostname &&
        (url.pathname === stage || url.pathname.startsWith(`${stage}/`))) {
      return `/api${url.pathname.slice(stage.length)}${url.search}${url.hash}`;
    }
  } catch {
    // Leave unrelated upstream redirect semantics unchanged.
  }
  return value;
}

function createProxy(request = https.request) {
  return async function proxy(req, res) {
    const startedAt = Date.now();
    const logFailure = (phase, error, response) => logCatalogFailure({
      route: 'catalog-proxy', phase, startedAt, error,
      upstreamStatus: response?.statusCode,
      upstreamRequestId: response?.headers?.['apigw-requestid'] ||
        response?.headers?.['x-amzn-requestid'],
    });
    let target;
    try {
      target = requestTarget(req);
    } catch {
      return unavailable(res, 400, 'Invalid API path');
    }
    const protectedRequest = isCatalogRequest(req.method, target.rawPath);
    let headers;
    try {
      headers = {
        ...filterHeaders(req.headers),
        ...(protectedRequest
          ? signHeaders({ ip: clientIp(req), method: req.method, rawPath: target.rawPath })
          : {}),
      };
    } catch (error) {
      logFailure('signing', error);
      return unavailable(res);
    }
    // Unrelated requests do not depend on the signing secret or inherit
    // catalog-specific cache overrides.
    if (protectedRequest) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('CDN-Cache-Control', 'no-store');
      res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    }
    try {
      await new Promise((resolve) => {
        const upstream = request({
          hostname: target.hostname,
          path: target.path,
          method: req.method,
          headers,
        }, (response) => {
          if (response.statusCode >= 500 || response.statusCode === 429) {
            logFailure('upstream', undefined, response);
          }
          res.statusCode = response.statusCode;
          for (const [name, value] of Object.entries(filterHeaders(response.headers))) {
            if (!protectedRequest || !['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control'].includes(name)) {
              res.setHeader(name, name === 'location' ? publicLocation(value, target) : value);
            }
          }
          pipeline(response, res, () => resolve());
        });
        upstream.setTimeout(29000, () => upstream.destroy(new Error('Upstream timeout')));
        upstream.on('error', (error) => {
          logFailure('transport', error);
          if (!res.headersSent) unavailable(res);
          else res.destroy();
          resolve();
        });
        req.on('aborted', () => upstream.destroy());
        // Forward the raw stream rather than serializing Vercel's parsed body.
        pipeline(req, upstream, () => {});
      });
    } catch (error) {
      logFailure('transport', error);
      if (!res.headersSent) unavailable(res);
      else res.destroy();
    }
  };
}

module.exports = createProxy();
module.exports.createProxy = createProxy;
module.exports.backendTarget = backendTarget;
module.exports.requestTarget = requestTarget;
module.exports.filterHeaders = filterHeaders;
module.exports.publicLocation = publicLocation;
