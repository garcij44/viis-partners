import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createHandler } from '../src/functions/audit';
import { ConfigError, loadConfig } from '../src/lib/config';
import { hashEmail } from '../src/lib/request';
import { TURNSTILE_ACTION, verifyToken, type FetchLike } from '../src/lib/turnstile';
import { formRequest, makeContext, makeDeps, validFields, type TestDeps } from './fakes';

const run = (deps: TestDeps, request = formRequest(validFields)) => {
  const { context, lines } = makeContext();
  return { lines, response: createHandler(() => deps)(request, context) };
};

const SECRET = '0x4AAAAAAAsecret-under-test';

interface Captured {
  url?: string;
  init?: RequestInit;
}

const reply = (body: unknown, status = 200, captured: Captured = {}): FetchLike =>
  async (url, init) => {
    captured.url = url;
    captured.init = init;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };

const good = { success: true, hostname: 'viispartners.com', action: TURNSTILE_ACTION, 'error-codes': [] };

describe('verifyToken', () => {
  it('posts the secret, token and address to siteverify as a form', async () => {
    const captured: Captured = {};
    assert.deepEqual(await verifyToken('tok', '203.0.113.7', SECRET, reply(good, 200, captured)), { ok: true });
    assert.equal(captured.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(captured.init?.method, 'POST');
    assert.ok(captured.init?.signal, 'a timeout signal is attached');
    const body = captured.init?.body as URLSearchParams;
    assert.deepEqual(Object.fromEntries(body), { secret: SECRET, response: 'tok', remoteip: '203.0.113.7' });
  });

  it('omits remoteip when the address is unknown', async () => {
    const captured: Captured = {};
    await verifyToken('tok', null, SECRET, reply(good, 200, captured));
    assert.equal((captured.init?.body as URLSearchParams).has('remoteip'), false);
  });

  it('accepts www.viispartners.com', async () =>
    assert.deepEqual(await verifyToken('tok', null, SECRET, reply({ ...good, hostname: 'www.viispartners.com' })), { ok: true }));

  const cases: Array<[string, FetchLike, string]> = [
    ['another hostname', reply({ ...good, hostname: 'evil.example' }), 'hostname'],
    ['a look-alike hostname', reply({ ...good, hostname: 'viispartners.com.evil.example' }), 'hostname'],
    ['no hostname', reply({ success: true, action: TURNSTILE_ACTION }), 'hostname'],
    ['another action', reply({ ...good, action: 'login' }), 'action'],
    ['no action', reply({ success: true, hostname: 'viispartners.com' }), 'action'],
    ['a rejection', reply({ success: false, 'error-codes': ['timeout-or-duplicate'] }), 'rejected:timeout-or-duplicate'],
    ['a rejection without codes', reply({ success: false }), 'rejected:none'],
    ['a server error', reply('oops', 500), 'http-500'],
    ['a body that is not JSON', reply('<html>'), 'bad-response'],
    ['JSON of the wrong shape', reply({ success: 'yes' }), 'bad-response'],
    ['a network failure', async () => { throw new TypeError('fetch failed'); }, 'unreachable:TypeError'],
    ['a timeout', async () => { throw new DOMException('timed out', 'TimeoutError'); }, 'unreachable:TimeoutError'],
  ];
  for (const [label, fetchImpl, reason] of cases) {
    it(`fails closed on ${label}`, async () => {
      const result = await verifyToken('tok', null, SECRET, fetchImpl);
      assert.deepEqual(result, { ok: false, reason });
      assert.ok(!JSON.stringify(result).includes(SECRET));
    });
  }

  it('never calls Cloudflare without a token', async () => {
    let called = false;
    const result = await verifyToken('', null, SECRET, async () => { called = true; return new Response('{}'); });
    assert.deepEqual(result, { ok: false, reason: 'missing-token' });
    assert.equal(called, false);
  });

  it('refuses a token over 2048 characters without calling Cloudflare', async () => {
    let called = false;
    const fetchImpl: FetchLike = async () => { called = true; return new Response('{}'); };
    assert.deepEqual(await verifyToken('t'.repeat(2049), null, SECRET, fetchImpl), { ok: false, reason: 'token-too-long' });
    assert.equal(called, false);
  });

  it("accepts Cloudflare's test reply (example.com, no action) only with a test secret", async () => {
    const testReply = reply({ success: true, hostname: 'example.com', 'error-codes': [] });
    assert.deepEqual(await verifyToken('XXXX.DUMMY.TOKEN.XXXX', null, '1x0000000000000000000000000000000AA', testReply), { ok: true });
    assert.deepEqual(await verifyToken('XXXX.DUMMY.TOKEN.XXXX', null, SECRET, testReply), { ok: false, reason: 'hostname' });
  });
});

describe('POST /api/audit verification gate', () => {
  const assertNothingHappened = (deps: TestDeps) => {
    assert.equal(deps.store.leads.length + deps.store.spam.length, 0, 'nothing stored');
    assert.equal(deps.mailer.sent.length, 0, 'nothing sent');
    assert.equal(deps.store.counts.size, 0, 'rate counter untouched');
    assert.deepEqual(deps.store.ackWindow, []);
  };

  for (const [label, token] of [['no token', null], ['an empty token', ''], ['a rejected token', 'forged']] as const) {
    it(`refuses ${label} with a plain error naming the public address`, async () => {
      const deps = makeDeps();
      const { lines, response } = run(deps, formRequest(validFields, { token }));
      const res = await response;
      assert.equal(res.status, 403);
      const body = res.jsonBody as { ok: boolean; message: string };
      assert.equal(body.ok, false);
      assert.match(body.message, /hello@viispartners\.com/);
      assertNothingHappened(deps);
      assert.ok(lines.some((line) => line.includes('"audit.blocked"')));
    });
  }

  it('answers a navigation submit without a token with an HTML page naming the public address', async () => {
    const deps = makeDeps();
    const res = await run(deps, formRequest(validFields, { json: false, token: null })).response;
    assert.equal(res.status, 403);
    assert.match(String(res.body), /hello@viispartners\.com/);
    assertNothingHappened(deps);
  });

  it('fails closed when the verifier itself throws', async () => {
    const deps = makeDeps();
    deps.verifier.fail = new Error('boom');
    assert.equal((await run(deps).response).status, 403);
    assertNothingHappened(deps);
  });

  it('runs before the honeypot, so a bot without a token gets no disguised success', async () => {
    const deps = makeDeps();
    const res = await run(deps, formRequest({ ...validFields, botcheck: 'on' }, { token: 'forged' })).response;
    assert.equal(res.status, 403);
  });

  it('runs before validation and the reserved-domain check', async () => {
    const deps = makeDeps();
    assert.equal((await run(deps, formRequest({ ...validFields, email: 'nope' }, { token: null })).response).status, 403);
    assert.equal((await run(deps, formRequest({ ...validFields, website: 'example.com' }, { token: null })).response).status, 403);
    assertNothingHappened(deps);
  });

  it('passes the token and the client address to the verifier', async () => {
    const deps = makeDeps();
    await run(deps, formRequest(validFields, { ip: '198.51.100.4' })).response;
    await run(deps, formRequest(validFields, { ip: null })).response;
    assert.deepEqual(deps.verifier.calls, [
      { token: 'valid-turnstile-token', ip: '198.51.100.4' },
      { token: 'valid-turnstile-token', ip: null },
    ]);
  });

  it('never writes the secret to the log, even on the real verification path', async () => {
    const deps = makeDeps();
    deps.config = { ...deps.config, turnstileSecret: SECRET };
    deps.verifyHuman = (token, ip) => verifyToken(token, ip, SECRET, reply({ success: false, 'error-codes': ['invalid-input-secret'] }));
    const { lines, response } = run(deps);
    assert.equal((await response).status, 403);
    assert.ok(lines.length > 0);
    for (const line of lines) assert.ok(!line.includes(SECRET), `secret in log line: ${line}`);
  });
});

describe('spam rows keep no plain email address', () => {
  it('stores only a hash of the address, the same scheme as the IP', async () => {
    const deps = makeDeps();
    await run(deps, formRequest({ ...validFields, email: '  Stranger@Gmail.com ', website: 'example.com' })).response;
    const row = deps.store.spam[0]!;
    assert.equal('email' in row, false);
    assert.equal(row.emailHash, hashEmail('stranger@gmail.com'));
    assert.match(row.emailHash, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(row).toLowerCase().includes('stranger@gmail.com'));
  });
});

describe('TURNSTILE_SECRET_KEY', () => {
  const base = { LEADS_TABLE_CONNECTION_STRING: 'UseDevelopmentStorage=true', MAIL_TRANSPORT: 'log' };
  it('is required', () =>
    assert.throws(() => loadConfig(base), (error: unknown) => error instanceof ConfigError && /TURNSTILE_SECRET_KEY/.test(error.message)));
  it('warns, without quoting it, when a Cloudflare test secret is configured', () => {
    const config = loadConfig({ ...base, TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' });
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0]!, /test key/);
    assert.ok(!config.warnings[0]!.includes('1x0000'));
  });
  it('refuses a test secret when real mail is configured', () =>
    assert.throws(
      () =>
        loadConfig({
          ...base,
          MAIL_TRANSPORT: 'acs',
          MAIL_CONNECTION_STRING: 'endpoint=https://x/;accesskey=y',
          MAIL_FROM: 'DoNotReply@x',
          TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
        }),
      (error: unknown) => error instanceof ConfigError && /test key/.test(error.message) && !error.message.includes('1x0000'),
    ));
  it('does not warn for a production-shaped secret', () =>
    assert.deepEqual(loadConfig({ ...base, TURNSTILE_SECRET_KEY: SECRET }).warnings, []));
});

describe('site mirror', () => {
  it('src/data/turnstile.ts names the same action the API checks', () => {
    const source = readFileSync(resolve(process.cwd(), '../src/data/turnstile.ts'), 'utf8');
    assert.equal(source.match(/export const TURNSTILE_ACTION = '([^']+)';/)?.[1], TURNSTILE_ACTION);
  });
});
