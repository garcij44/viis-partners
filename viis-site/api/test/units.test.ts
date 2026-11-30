import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ACK_WINDOW_MS, admitAck, formatWindow, parseWindow } from '../src/lib/ackBudget';
import { ConfigError, loadConfig } from '../src/lib/config';
import { isReservedHost } from '../src/lib/spam';

describe('isReservedHost', () => {
  for (const host of ['example.com', 'a.b.example.net', 'example.org', 'EXAMPLE.COM', 'example.com.', 'x.test', 'x.example', 'x.invalid', 'x.localhost', 'localhost']) {
    it(`flags ${host}`, () => assert.equal(isReservedHost(host), true));
  }
  for (const host of ['notexample.com', 'example.co', 'example.com.au', 'testexample.org', 'test.com', 'invalid.io', 'example.community']) {
    it(`passes ${host}`, () => assert.equal(isReservedHost(host), false));
  }
});

describe('admitAck', () => {
  const now = 10 * ACK_WINDOW_MS;
  it('admits into an empty window', () => assert.deepEqual(admitAck([], now, 1), [now]));
  it('refuses a full window', () => assert.equal(admitAck([now - 1, now - 2], now, 2), null));
  it('drops sends exactly one hour old', () => assert.deepEqual(admitAck([now - ACK_WINDOW_MS], now, 1), [now]));
  it('keeps sends just inside the hour', () => assert.equal(admitAck([now - ACK_WINDOW_MS + 1], now, 1), null));
  it('never stores more than the cap', () => assert.equal(admitAck([1, 2, now - 5, now - 4], now, 3)!.length, 3));
});

describe('window encoding', () => {
  it('round-trips', () => assert.deepEqual(parseWindow(formatWindow([1, 2, 3])), [1, 2, 3]));
  it('reads empty as empty', () => assert.deepEqual(parseWindow(''), []));
  it('ignores junk entries', () => assert.deepEqual(parseWindow('5,abc,,-1,1.5,7'), [5, 7]));
  it('ignores a non-string', () => assert.deepEqual(parseWindow(42), []));
});

describe('loadConfig ACK_LIMIT_PER_HOUR', () => {
  const base = {
    LEADS_TABLE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
    MAIL_TRANSPORT: 'log',
    TURNSTILE_SECRET_KEY: '0x4AAAAAAAnot-a-real-secret',
  };
  it('defaults to 3 with no warning', () => {
    const config = loadConfig(base);
    assert.equal(config.ackPerHour, 3);
    assert.deepEqual(config.warnings, []);
  });
  it('reads the setting', () => assert.equal(loadConfig({ ...base, ACK_LIMIT_PER_HOUR: ' 25 ' }).ackPerHour, 25));
  for (const bad of ['0', '-3', 'ten', '2.5', '10abc', '1001']) {
    it(`falls back to 3 and warns on ${JSON.stringify(bad)} instead of failing every lead`, () => {
      const config = loadConfig({ ...base, ACK_LIMIT_PER_HOUR: bad });
      assert.equal(config.ackPerHour, 3);
      assert.match(config.warnings[0]!, /ACK_LIMIT_PER_HOUR/);
    });
  }
  it('leaves RATE_LIMIT_PER_HOUR parsing as it was', () => {
    assert.equal(loadConfig({ ...base, RATE_LIMIT_PER_HOUR: '5/hour' }).ratePerHour, 5);
    assert.throws(() => loadConfig({ ...base, RATE_LIMIT_PER_HOUR: '0' }), ConfigError);
  });
});

describe('client mirror', () => {
  // npm test runs from api/; the browser script lives in the site's public/.
  const pattern = (path: string): string | undefined =>
    readFileSync(resolve(process.cwd(), path), 'utf8').match(/const LINK_LIKE = (\/.+\/[a-z]*);/)?.[1];
  it('public/scripts/audit.js uses the same link pattern as validate.ts', () => {
    const server = pattern('src/lib/validate.ts');
    assert.ok(server);
    assert.equal(pattern('../public/scripts/audit.js'), server);
  });
});
