const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const { Writable } = require('node:stream');
const { once } = require('node:events');
const { clientIp, signHeaders } = require('../lib/rate-limit');
const { isCatalogRequest } = require('../lib/catalog-scope');
const { backendTarget, requestTarget, filterHeaders, createProxy, publicLocation } = require('../api/catalog-proxy');
const prerender = require('../api/part-prerender');
const secret = 'offline-test-only-signing-key-32-characters';

function env(t, values = {}) {
  for (const [key, value] of Object.entries({
    VERCEL: '1', VERCEL_ENV: 'production', NODE_ENV: 'production',
    RATE_LIMIT_SIGNING_SECRET: secret, ...values,
  })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

function response() {
  const chunks = [];
  const res = new Writable({
    write(chunk, encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
  });
  res.headers = {};
  res.statusCode = 200;
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
  res.send = (body) => res.end(body);
  res.text = () => Buffer.concat(chunks).toString();
  return res;
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

async function call(port, path, method = 'GET', headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('signature matches the exact newline contract, uppercase method, encoded stage-free path', () => {
  const headers = signHeaders({
    timestamp: 1700000000, kind: 'client', ip: '2001:db8::1',
    method: 'post', rawPath: '/cs/part/ab%2Fcd%20ef',
  }, secret);
  const expected = createHmac('sha256', secret)
    .update('1700000000\nclient\n2001:db8::1\nPOST\n/cs/part/ab%2Fcd%20ef').digest('hex');
  assert.equal(headers['x-rate-limit-signature'], expected);
  assert.equal(headers['x-rate-limit-timestamp'], '1700000000');
  assert.equal(headers['x-rate-limit-kind'], 'client');
  assert.equal(headers['x-rate-limit-ip'], '2001:db8::1');
});

test('prerender embedded catalog data cannot break out of script elements', async (t) => {
  env(t);
  const value = '</script><script>alert("catalog")</script>&';
  t.mock.method(fs, 'readFileSync', () => '<html><head><title>Default</title></head></html>');
  t.mock.method(global, 'fetch', async () => ({
    ok: true, status: 200,
    json: async () => ({ part_data: { part_number: value } }),
  }));
  const res = response();
  await prerender({ query: { partId: 'abc' } }, res);
  assert.equal(res.statusCode, 200);
  const scripts = [...res.text().matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 3);
  for (const [, body] of scripts) {
    assert.doesNotMatch(body, /[<>&]/);
    assert.doesNotThrow(() => JSON.parse(body));
  }
  assert.equal(JSON.parse(scripts[2][1]).data.part_data.part_number, value);
});

test('prerender diagnostics distinguish upstream, payload and timeout failures without logging secrets', async (t) => {
  env(t);
  t.mock.method(fs, 'readFileSync', () => '<html><head></head></html>');
  const logs = t.mock.method(console, 'error', () => {});
  for (const [phase, status, error] of [
    ['upstream', 503, null],
    ['decode', 200, new SyntaxError('private upstream body')],
    ['upstream', undefined, Object.assign(new Error('private transport detail'), { name: 'TimeoutError' })],
  ]) {
    const mock = t.mock.method(global, 'fetch', async () => {
      if (status === undefined) throw error;
      return {
        ok: status === 200, status,
        headers: new Headers({ 'apigw-requestid': 'upstream-test-id' }),
        json: async () => { throw error; },
      };
    });
    const res = response();
    await prerender({ query: { partId: 'abc' } }, res);
    assert.equal(res.statusCode, 503);
    const raw = logs.mock.calls.at(-1).arguments[0];
    const record = JSON.parse(raw);
    assert.equal(record.event, 'catalog_failure');
    assert.equal(record.phase, phase);
    assert.equal(record.upstreamStatus, status);
    assert.ok(record.elapsedMs >= 0);
    if (status !== undefined) assert.equal(record.upstreamRequestId, 'upstream-test-id');
    else assert.equal(record.errorType, 'TimeoutError');
    assert.equal(raw.includes(secret), false);
    assert.doesNotMatch(raw, /private|x-rate-limit-signature/);
    mock.mock.restore();
  }
});

test('Vercel captures never become filters and query-object filters/pagination survive', () => {
  for (const prefix of ['cs', 'cyclops_search']) {
    const target = requestTarget({
      url: `/api/catalog-proxy?__catalog_path=/${prefix}/search&catalogPath=search`,
      query: {
        __catalog_path: `/${prefix}/search`, catalogPath: 'search',
        q: 'LM358', category: 'Integrated Circuits', subcategory: 'Linear/Amplifiers',
        manufacturer: 'TI||ST', size: '50', from: '100', package_case: ['SOIC', 'DIP'],
      },
    });
    const url = new URL(`https://${target.hostname}${target.path}`);
    assert.equal(url.pathname, `/prod/${prefix}/search`);
    assert.equal(url.searchParams.get('q'), 'LM358');
    assert.equal(url.searchParams.get('category'), 'Integrated Circuits');
    assert.equal(url.searchParams.get('subcategory'), 'Linear/Amplifiers');
    assert.equal(url.searchParams.get('manufacturer'), 'TI||ST');
    assert.equal(url.searchParams.get('size'), '50');
    assert.equal(url.searchParams.get('from'), '100');
    assert.deepEqual(url.searchParams.getAll('package_case'), ['SOIC', 'DIP']);
    assert.equal(url.searchParams.has('catalogPath'), false);
    assert.equal(url.searchParams.has('__catalog_path'), false);
  }
  const target = requestTarget({
    url: '/api/cs/search?q=A%2BB&manufacturer=TI%7C%7CST&x=1&x=2&catalogPath=search',
    query: { q: 'A+B', manufacturer: 'TI||ST', x: ['1', '2'], size: '25', catalogPath: 'search' },
  });
  assert.equal(target.path, '/prod/cs/search?q=A%2BB&manufacturer=TI%7C%7CST&x=1&x=2&size=25');
});

test('Vercel search query-object handoff reaches the backend without a bogus catalogPath filter', async (t) => {
  env(t);
  const upstreamPort = await listen(t, (req, res) => {
    const url = new URL(req.url, 'http://backend.test');
    const valid = url.searchParams.get('q') === 'LM358' &&
      url.searchParams.get('size') === '1' && url.searchParams.get('from') === '0' &&
      !url.searchParams.has('catalogPath') && !url.searchParams.has('__catalog_path');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ total: valid ? 131 : 0, results: valid ? [{ part_number: 'LM358' }] : [] }));
  });
  const proxy = createProxy((options, callback) =>
    http.request({ ...options, hostname: '127.0.0.1', port: upstreamPort }, callback));
  const port = await listen(t, async (req, res) => {
    req.query = {
      __catalog_path: '/cs/search', catalogPath: 'search', q: 'LM358', size: '1', from: '0',
    };
    req.url = '/api/catalog-proxy?__catalog_path=/cs/search&catalogPath=search';
    await proxy(req, res);
  });
  const result = await call(port, '/api/cs/search?q=LM358&size=1&from=0', 'GET',
    { 'x-vercel-forwarded-for': '203.0.113.8' });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).total, 131);
  assert.equal(JSON.parse(result.body).results[0].part_number, 'LM358');
});

test('named proxy accepts original or rewritten URLs without leaking route metadata', () => {
  for (const prefix of ['cs', 'cyclops_search']) {
    assert.deepEqual(requestTarget({
      url: `/api/${prefix}/search?q=a?b&x=1&x=2&__catalog_path=ignored`,
    }), backendTarget(`/api/${prefix}/search?q=a?b&x=1&x=2`));
    for (const endpoint of ['categories', 'manufacturers', 'search']) {
      const query = new URLSearchParams({ __catalog_path: `/${prefix}/${endpoint}` });
      assert.deepEqual(requestTarget({ url: `/api/catalog-proxy?${query}&q=LM358` }),
        backendTarget(`/api/${prefix}/${endpoint}?q=LM358`));
    }
    const query = new URLSearchParams({ __catalog_path: `/${prefix}/part/a/b c` });
    assert.deepEqual(requestTarget({ url: `/api/catalog-proxy?${query}&pi=a%2Bb%3D` }),
      backendTarget(`/api/${prefix}/part/a%2Fb%20c?pi=a%2Bb%3D`));
  }
  assert.deepEqual(requestTarget({
    url: '/api/catalog-proxy?x=1&x=2',
    query: { __catalog_path: '/inventory/quantities' },
  }), backendTarget('/api/inventory/quantities?x=1&x=2'));
  for (const url of [
    '/api/catalog-proxy', '/api/catalog-proxy?__catalog_path=/user',
    '/api/catalog-proxy?__catalog_path=https://example.test',
    '/api/catalog-proxy?__catalog_path=/cs/search&__catalog_path=/cs/categories',
  ]) assert.throws(() => requestTarget({ url }));
});

test('configured catalog rewrites invoke the named function and sign the backend path', async (t) => {
  env(t);
  const config = JSON.parse(fs.readFileSync(require.resolve('../vercel.json'), 'utf8'));
  const upstreamPort = await listen(t, (req, res) => {
    assert.equal(req.headers['x-rate-limit-kind'], 'client');
    assert.equal(req.url.includes('__catalog_path'), false);
    const [rawPath] = req.url.replace(/^\/(?:prod|dev)/, '').split('?');
    const expected = signHeaders({
      ip: '203.0.113.8', method: req.method, rawPath,
      timestamp: Number(req.headers['x-rate-limit-timestamp']),
    }, secret);
    assert.equal(req.headers['x-rate-limit-signature'], expected['x-rate-limit-signature']);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ path: req.url }));
  });
  const proxy = createProxy((options, callback) =>
    http.request({ ...options, hostname: '127.0.0.1', port: upstreamPort }, callback));
  const port = await listen(t, async (req, res) => {
    const original = new URL(req.url, 'http://localhost');
    const route = config.rewrites.find((candidate) => candidate.destination.startsWith('/api/catalog-proxy') &&
      new RegExp(`^${candidate.source.replace(':catalogPath', '')}$`).test(original.pathname));
    assert.ok(route, original.pathname);
    const capture = original.pathname.match(new RegExp(`^${route.source.replace(':catalogPath', '')}$`));
    const destination = route.destination.replace(':catalogPath', capture[1] ? decodeURIComponent(capture[1]) : '');
    const metadata = destination.slice(destination.indexOf('__catalog_path=') + '__catalog_path='.length);
    const query = new URLSearchParams(original.search);
    query.set('__catalog_path', metadata);
    req.url = `/api/catalog-proxy?${query}`;
    await proxy(req, res);
  });
  for (const [method, path, expected] of [
    ['GET', '/api/cs/categories', '/prod/cs/categories'],
    ['GET', '/api/cs/manufacturers', '/prod/cs/manufacturers'],
    ['GET', '/api/cs/search?q=LM358&size=1', '/prod/cs/search?q=LM358&size=1'],
    ['GET', '/api/cs/part/a%2Fb%20c?pi=a%2Bb%3D', '/prod/cs/part/a%2Fb%20c?pi=a%2Bb%3D'],
    ['GET', '/api/cs/category/Passive/Resistors', '/prod/cs/category/Passive%2FResistors'],
    ['GET', '/api/cyclops_search/search?q=LM358', '/prod/cyclops_search/search?q=LM358'],
    ['POST', '/api/inventory/quantities', '/dev/inventory/quantities'],
  ]) {
    const result = await call(port, path, method, { 'x-vercel-forwarded-for': '203.0.113.8' });
    assert.equal(result.status, 200, path);
    assert.equal(JSON.parse(result.body).path, expected);
  }
});

test('only public catalog routes and the quantity lookup are in scope', () => {
  for (const [method, path] of [
    ['GET', '/cs/search'], ['GET', '/cs/part/A'], ['GET', '/cs/categories'],
    ['GET', '/cs/manufacturers'], ['GET', '/cs/category/Passive/Resistors'],
    ['GET', '/cyclops_search/search'], ['POST', '/inventory/quantities'],
  ]) assert.equal(isCatalogRequest(method, path), true);
  for (const [method, path] of [
    ['GET', '/user'], ['GET', '/cart'], ['GET', '/orders'], ['GET', '/vendor/V1'],
    ['POST', '/componentcrm/v2/contacts'], ['GET', '/admin/users'],
    ['GET', '/pricing'], ['GET', '/cyclops/inventory'], ['GET', '/cyclops/cart'],
    ['GET', '/parts'], ['POST', '/search'], ['POST', '/cs/part/A'], ['GET', '/about'],
  ]) assert.equal(isCatalogRequest(method, path), false);
});

test('non-catalog passthrough needs no identity/secret and preserves upstream caching', async (t) => {
  env(t, { RATE_LIMIT_SIGNING_SECRET: undefined });
  const upstreamPort = await listen(t, (req, res) => {
    assert.equal(req.headers['x-rate-limit-signature'], undefined);
    assert.equal(req.headers.authorization, 'Bearer test');
    res.writeHead(200, { 'cache-control': 'private, max-age=30' });
    res.end('unchanged');
  });
  const port = await listen(t, createProxy((options, callback) =>
    http.request({ ...options, hostname: '127.0.0.1', port: upstreamPort }, callback)));
  for (const path of ['/api/user', '/api/cart', '/api/orders', '/api/cs/overrides']) {
    const result = await call(port, path, 'GET', { authorization: 'Bearer test' });
    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'private, max-age=30');
    assert.equal(result.body.toString(), 'unchanged');
  }
});

test('signer emits current epoch seconds and rejects missing configuration/invalid scope', () => {
  const input = { ip: '127.0.0.1', method: 'GET', rawPath: '/parts/abc' };
  const before = Math.floor(Date.now() / 1000);
  const timestamp = Number(signHeaders(input, secret)['x-rate-limit-timestamp']);
  assert.ok(timestamp >= before && timestamp <= Math.floor(Date.now() / 1000));
  for (const value of ['', ' ', 'x'.repeat(31)]) assert.throws(() => signHeaders(input, value));
  assert.ok(signHeaders(input, 'x'.repeat(32)));
  for (const rawPath of ['/cs/part/abc', '/cyclops_search/part/abc', '/parts/abc']) {
    assert.equal(signHeaders({ ...input, rawPath, kind: 'prerender' }, secret)['x-rate-limit-kind'], 'prerender');
  }
  for (const extra of [
    { kind: 'bot' }, { timestamp: 1.5 }, { method: 'GET\n' },
    { rawPath: '/parts?a=b' }, { ip: '1.1.1.1, 2.2.2.2' },
    { kind: 'prerender', method: 'POST' }, { kind: 'prerender', rawPath: '/parts' },
    { kind: 'prerender', rawPath: '/search' },
  ]) assert.throws(() => signHeaders({ ...input, ...extra }, secret));
});

test('deployed identities accept exactly one IPv4/IPv6 and no forwarded fallback', () => {
  for (const ip of ['203.0.113.9', '2001:db8::1', '::ffff:192.0.2.1']) {
    assert.equal(clientIp({ headers: { 'x-vercel-forwarded-for': ip } }, { VERCEL: '1' }), ip);
  }
  for (const ip of [
    undefined, '', ['1.1.1.1'], '1.1.1.1,2.2.2.2', ' 1.1.1.1',
    '1.1.1.1:123', '[2001:db8::1]', 'fe80::1%en0', '999.1.1.1',
  ]) {
    assert.throws(() => clientIp({
      headers: { 'x-vercel-forwarded-for': ip, 'x-forwarded-for': '1.1.1.1' },
      socket: { remoteAddress: '127.0.0.1' },
    }, { VERCEL: '1' }));
  }
});

test('local mode trusts only socket; production without Vercel fails closed', () => {
  const req = { headers: { 'x-vercel-forwarded-for': '1.1.1.1' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(clientIp(req, { NODE_ENV: 'development' }), '127.0.0.1');
  assert.equal(clientIp(req, {
    VERCEL: '1', VERCEL_ENV: 'development', NODE_ENV: 'production',
  }), '127.0.0.1');
  assert.throws(() => clientIp(req, { NODE_ENV: 'production' }));
});

test('routing preserves encoded paths and query bytes, and removes only /api', () => {
  assert.deepEqual(backendTarget('/api/cs/part/a%2Fb%2520c?x=1&x=2&q=a+b'), {
    hostname: 'obkg1pw61g.execute-api.us-west-2.amazonaws.com',
    path: '/prod/cs/part/a%2Fb%2520c?x=1&x=2&q=a+b',
    rawPath: '/cs/part/a%2Fb%2520c',
  });
  assert.deepEqual(backendTarget('/api/parts?q=%2B'), {
    hostname: 'e1hygwwcle.execute-api.us-west-2.amazonaws.com',
    path: '/dev/parts?q=%2B', rawPath: '/parts',
  });
  for (const path of ['/other', '//evil/api/foo', '/api/a/../b', '/api/%2e%2e/b', '/api/%', '/api/a#b', '/api/a\\b']) {
    assert.throws(() => backendTarget(path));
  }
});

test('gateway redirects stay behind /api rather than exposing upstream URLs', () => {
  const target = backendTarget('/api/cs/part/a');
  assert.equal(publicLocation(`https://${target.hostname}/prod/cs/part/b?q=1`, target), '/api/cs/part/b?q=1');
  assert.equal(publicLocation('/prod/cs/part/b', target), '/api/cs/part/b');
  assert.equal(publicLocation('b', target), '/api/cs/part/b');
  assert.equal(publicLocation('https://example.test/login', target), 'https://example.test/login');
  const search = backendTarget('/api/parts/a');
  assert.equal(publicLocation('/dev/parts/b', search), '/api/parts/b');
});

test('filters spoofed identity, hop-by-hop, and connection-nominated headers', () => {
  assert.deepEqual(filterHeaders({
    host: 'evil', connection: 'keep-alive, x-remove', 'x-remove': 'bad',
    'transfer-encoding': 'chunked', forwarded: 'for=evil',
    'x-forwarded-for': 'evil', 'x-real-ip': 'evil', 'x-vercel-forwarded-for': 'evil',
    'x-rate-limit-ip': 'evil', 'x-rate-limit-kind': 'prerender',
    'x-rate-limit-signature': 'evil', 'x-rate-limit-timestamp': 'evil',
    'cf-connecting-ip': 'evil', authorization: 'Bearer test', origin: 'https://example.test',
    'content-type': 'application/json',
  }), { authorization: 'Bearer test', origin: 'https://example.test', 'content-type': 'application/json' });
});

test('streaming proxy preserves binary body/query, signs authoritative identity, relays status/CORS/cookies', async (t) => {
  env(t);
  let received;
  const upstreamPort = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) };
    res.writeHead(429, {
      'content-type': 'application/octet-stream', 'retry-after': '17',
      'access-control-allow-origin': 'https://example.test',
      'set-cookie': ['a=1; Secure', 'b=2; Secure'], 'cache-control': 'public, max-age=999',
      'x-rate-limit-ip': 'internal', connection: 'close, x-remove', 'x-remove': 'bad',
    });
    res.end(Buffer.from([0, 255, 7]));
  });
  const proxy = createProxy((options, callback) =>
    http.request({ ...options, hostname: '127.0.0.1', port: upstreamPort }, callback));
  const port = await listen(t, proxy);
  const body = Buffer.from([255, 0, 13, 10, 128]);
  const result = await call(port, '/api/inventory/quantities?x=1&x=2', 'POST', {
    'x-vercel-forwarded-for': '203.0.113.8', 'x-forwarded-for': '1.1.1.1',
    'x-rate-limit-kind': 'prerender', 'x-rate-limit-ip': '1.1.1.1',
    'x-rate-limit-signature': 'forged', 'content-type': 'application/octet-stream',
    'content-length': body.length,
  }, body);
  assert.deepEqual(received.body, body);
  assert.equal(received.url, '/dev/inventory/quantities?x=1&x=2');
  assert.equal(received.method, 'POST');
  assert.equal(received.headers['x-forwarded-for'], undefined);
  assert.equal(received.headers['x-vercel-forwarded-for'], undefined);
  const expected = signHeaders({
    ip: '203.0.113.8', method: 'POST', rawPath: '/inventory/quantities',
    timestamp: Number(received.headers['x-rate-limit-timestamp']),
  }, secret);
  for (const [name, value] of Object.entries(expected)) assert.equal(received.headers[name], value);
  assert.equal(result.status, 429);
  assert.equal(result.headers['retry-after'], '17');
  assert.equal(result.headers['access-control-allow-origin'], 'https://example.test');
  assert.deepEqual(result.headers['set-cookie'], ['a=1; Secure', 'b=2; Secure']);
  assert.equal(result.headers['x-remove'], undefined);
  assert.equal(result.headers['x-rate-limit-ip'], undefined);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(result.body, Buffer.from([0, 255, 7]));
});

test('proxy forwards Vercel helpers restored body without reading parsed req.body', { timeout: 5000 }, async (t) => {
  env(t);
  const { PassThrough } = require('node:stream');
  const body = Buffer.from(' { "raw" : "\\u0061", "bytes": true } \n');
  let received;
  const upstreamPort = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks);
    res.end('ok');
  });
  const proxy = createProxy((options, callback) =>
    http.request({ ...options, hostname: '127.0.0.1', port: upstreamPort }, callback));
  const port = await listen(t, async (req, res) => {
    const chunks = [];
    // Reproduce helpers.ts readBody/restoreBody from the official Vercel runtime:
    // https://github.com/vercel/vercel/blob/main/packages/node/src/serverless-functions/helpers.ts
    await new Promise((resolve) => {
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', resolve);
    });
    const restored = new PassThrough();
    const on = restored.on.bind(restored);
    const originalOn = req.on.bind(req);
    req.read = restored.read.bind(restored);
    req.on = req.addListener = (name, callback) =>
      name === 'data' || name === 'end' ? on(name, callback) : originalOn(name, callback);
    restored.write(Buffer.concat(chunks));
    restored.end();
    Object.defineProperty(req, 'body', { get() { throw new Error('Do not access parsed body'); } });
    await proxy(req, res);
  });
  const result = await call(port, '/api/inventory/quantities', 'POST', {
    'x-vercel-forwarded-for': '203.0.113.8',
    'content-type': 'application/json', 'content-length': body.length,
  }, body);
  assert.equal(result.status, 200);
  assert.deepEqual(received, body);
});

test('missing production identity or secret returns no-store 503 before contacting backend', async (t) => {
  env(t);
  let contacted = false;
  const port = await listen(t, createProxy(() => { contacted = true; throw new Error(); }));
  let result = await call(port, '/api/cs/search');
  assert.equal(result.status, 503);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['retry-after'], '30');
  delete process.env.RATE_LIMIT_SIGNING_SECRET;
  result = await call(port, '/api/cs/search', 'GET', { 'x-vercel-forwarded-for': '1.1.1.1' });
  assert.equal(result.status, 503);
  assert.equal(contacted, false);
});

test('upstream network failure and timeout become uncached 503', async (t) => {
  env(t);
  const { PassThrough } = require('node:stream');
  for (const timeout of [false, true]) {
    const port = await listen(t, createProxy(() => {
      const request = new PassThrough();
      request.resume();
      request.setTimeout = (ms, callback) => {
        assert.equal(ms, 29000);
        process.nextTick(() => timeout ? callback() : request.destroy(new Error('offline')));
      };
      return request;
    }));
    const result = await call(port, '/api/cs/search', 'GET', { 'x-vercel-forwarded-for': '1.1.1.1' });
    assert.equal(result.status, 503);
    assert.equal(result.headers['cache-control'], 'no-store');
  }
});

test('HEAD catalog reads are signed; OPTIONS is forwarded without signing', async (t) => {
  env(t);
  const upstreamPort = await listen(t, (req, res) => {
    assert.equal(req.headers['x-rate-limit-kind'], req.method === 'HEAD' ? 'client' : undefined);
    assert.ok(['OPTIONS', 'HEAD'].includes(req.method));
    res.writeHead(204, { 'access-control-allow-methods': 'GET,POST,OPTIONS' });
    res.end();
  });
  const port = await listen(t, createProxy((options, callback) =>
    http.request({ ...options, hostname: '127.0.0.1', port: upstreamPort }, callback)));
  for (const method of ['OPTIONS', 'HEAD']) {
    const result = await call(port, '/api/cs/search', method, { 'x-vercel-forwarded-for': '2001:db8::1' });
    assert.equal(result.status, 204);
    assert.equal(result.body.length, 0);
    assert.equal(result.headers['access-control-allow-methods'], 'GET,POST,OPTIONS');
  }
});

test('prerender signs an encoded stage-free GET, renders success, and caches only valid results', async (t) => {
  env(t);
  t.mock.method(fs, 'readFileSync', () => '<html><head><title>Default</title></head></html>');
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://obkg1pw61g.execute-api.us-west-2.amazonaws.com/prod/cs/part/a%2Fb%20c');
    assert.equal(options.redirect, 'manual');
    const expected = signHeaders({
      ip: '127.0.0.1', kind: 'prerender', method: 'GET', rawPath: '/cs/part/a%2Fb%20c',
      timestamp: Number(options.headers['x-rate-limit-timestamp']),
    }, secret);
    assert.deepEqual(options.headers, expected);
    return { ok: true, status: 200, json: async () => ({ part_data: { part_number: 'ABC', manufacturer: 'Maker' } }) };
  });
  const res = response();
  await prerender({ query: { partId: 'a/b c' } }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.text(), /ABC - Maker/);
  assert.match(res.headers['cache-control'], /s-maxage=3600/);
  assert.match(res.headers['cache-control'], /stale-if-error=86400/);
  const initial = JSON.parse(res.text().match(/id="__PART_DATA__" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(initial.partId, 'a/b c');
  assert.equal(initial.data.part_data.part_number, 'ABC');
  assert.ok(Number.isFinite(initial.fetchedAt));
});

test('prerender backend failures/invalid JSON return no-store 503, actual 404 stays 404', async (t) => {
  env(t);
  t.mock.method(fs, 'readFileSync', () => '<html><head><title>Default</title></head></html>');
  for (const status of [404, 429, 500, 302, 'network', 'json', 'empty']) {
    const mock = t.mock.method(global, 'fetch', async () => {
      if (status === 'network') throw new Error('offline');
      return {
        ok: status === 'json' || status === 'empty', status,
        json: async () => { if (status === 'empty') return {}; throw new Error('invalid JSON'); },
      };
    });
    const res = response();
    await prerender({ query: { partId: 'abc' } }, res);
    assert.equal(res.statusCode, status === 404 ? 404 : 503);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.doesNotMatch(res.text(), /<html>/);
    if (status !== 404) assert.equal(res.headers['retry-after'], '30');
    mock.mock.restore();
  }
});

test('prerender missing secret never fetches and returns no-store 503', async (t) => {
  env(t, { RATE_LIMIT_SIGNING_SECRET: undefined });
  t.mock.method(fs, 'readFileSync', () => '<html></html>');
  const fetchMock = t.mock.method(global, 'fetch', () => { throw new Error('must not fetch'); });
  const res = response();
  await prerender({ query: { partId: 'abc' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('unrelated APIs retain external rewrites while catalog paths reach the signer', () => {
  const config = JSON.parse(fs.readFileSync(require.resolve('../vercel.json'), 'utf8'));
  assert.equal(config.rewrites.find((route) => route.source === '/part/:partId').destination, '/api/part-prerender?partId=:partId');
  assert.ok(config.rewrites.some((route) => route.destination === '/api/contact-download?contactId=:contactId'));
  assert.ok(fs.existsSync(require.resolve('../api/contact-download')));
  assert.ok(config.functions['api/part-prerender.js']);
  assert.ok(config.functions['api/contact-download.js']);
  assert.equal(config.functions['api/catalog-proxy.js'].maxDuration, 40);
  assert.equal(config.functions['api/part-prerender.js'].maxDuration, 40);
  const apiRoutes = config.rewrites.filter((route) => route.source.startsWith('/api/'));
  const matchRoute = (path) => apiRoutes.find((route) => new RegExp(
    `^${route.source.replace(':path*', '(.*)').replace(':path', '').replace(':catalogPath', '')}$`
  ).test(path));
  for (const path of [
    '/api/user', '/api/cart', '/api/orders', '/api/admin/users',
    '/api/vendor/V1', '/api/componentcrm/v2/contacts', '/api/cs/overrides',
    '/api/inventory/upload-url', '/api/batch/status', '/api/parts', '/api/search',
  ]) assert.match(matchRoute(path).destination, /^https:/, path);
  for (const path of [
    '/api/cs/search', '/api/cs/part/a%2Fb', '/api/cs/categories',
    '/api/cs/manufacturers', '/api/cs/category/Passive/Resistors',
    '/api/cyclops_search/search', '/api/inventory/quantities',
  ]) {
    const route = matchRoute(path);
    assert.match(route.destination, /^\/api\/catalog-proxy\?/, path);
    assert.ok(fs.existsSync(require.resolve('../api/catalog-proxy')));
  }
  for (const path of ['/api/part-prerender', '/api/contact-download', '/api/catalog-proxy']) {
    assert.equal(matchRoute(path), undefined, path);
  }
});
