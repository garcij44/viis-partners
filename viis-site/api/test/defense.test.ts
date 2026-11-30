import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../src/functions/audit';
import { formRequest, makeContext, makeDeps, testConfig, validFields, type TestDeps } from './fakes';

const run = (deps: TestDeps, request = formRequest(validFields)) => {
  const { context, lines } = makeContext();
  return { lines, response: createHandler(() => deps)(request, context) };
};

const headerOf = (headers: unknown, name: string): string | undefined =>
  headers && typeof headers === 'object' ? (headers as Record<string, string>)[name] : undefined;

const OWNER = testConfig.notifyTo;

describe('reserved test domains', () => {
  const reserved = [
    'https://example.com/',
    'example.net',
    'http://example.org/page',
    'shop.example.com',
    'WWW.EXAMPLE.ORG',
    'site.test',
    'my.example',
    'nowhere.invalid',
    'app.localhost',
  ];
  for (const website of reserved) {
    it(`answers ${website} as a success, stores it flagged, and sends nothing`, async () => {
      const deps = makeDeps();
      const { lines, response } = run(deps, formRequest({ ...validFields, website }));
      const res = await response;
      assert.equal(res.status, 200);
      assert.deepEqual(res.jsonBody, { ok: true });
      assert.equal(deps.mailer.sent.length, 0);
      assert.equal(deps.store.leads.length, 0);
      assert.equal(deps.store.spam.length, 1);
      assert.equal(deps.store.spam[0]!.spamReason, 'reserved-domain');
      assert.deepEqual(deps.store.ackWindow, [], 'spam must not spend the acknowledgement budget');
      const event = JSON.parse(lines.find((line) => line.includes('"audit.spam"'))!);
      assert.equal(event.reason, 'reserved-domain');
      assert.equal(event.saved, true);
    });
  }

  it('gives a navigation submit the same redirect a real lead gets', async () => {
    const deps = makeDeps();
    const res = await run(deps, formRequest({ ...validFields, website: 'example.com' }, { json: false })).response;
    assert.equal(res.status, 303);
    assert.equal(headerOf(res.headers, 'Location'), '/thanks/');
    assert.equal(deps.mailer.sent.length, 0);
  });

  it('still answers success when the flagged row cannot be stored', async () => {
    const deps = makeDeps();
    deps.store.failSave = true;
    const res = await run(deps, formRequest({ ...validFields, website: 'example.com' })).response;
    assert.deepEqual(res.jsonBody, { ok: true });
    assert.equal(deps.mailer.sent.length, 0);
  });

  for (const website of ['notexample.com', 'example.co.uk', 'example.com.au', 'test-site.com', 'testing.dev']) {
    it(`treats ${website} as a real lead`, async () => {
      const deps = makeDeps();
      assert.equal((await run(deps, formRequest({ ...validFields, website })).response).status, 200);
      assert.equal(deps.store.spam.length, 0);
      assert.equal(deps.store.leads.length, 1);
      assert.equal(deps.mailer.sent.length, 2);
    });
  }
});

describe('name and business', () => {
  const linkLike = [
    'http://x.co',
    'HTTPS stuff',
    'Visit www.shop',
    'a@b',
    'buy cheap.pills',
    'Acme://x',
    'ex\u3002com',
    'exa\u00ADmple.c\u200Bom',
    'see 203.0.113.9',
  ];
  for (const value of linkLike) {
    for (const field of ['name', 'business'] as const) {
      it(`rejects ${field} ${JSON.stringify(value)} and sends nothing`, async () => {
        const deps = makeDeps();
        const res = await run(deps, formRequest({ ...validFields, [field]: value })).response;
        assert.equal(res.status, 400);
        const errors = (res.jsonBody as { errors: Record<string, string> }).errors;
        assert.match(errors[field]!, /no web or email address/);
        assert.equal(deps.store.leads.length, 0);
        assert.equal(deps.mailer.sent.length, 0);
      });
    }
  }

  for (const value of ["Mary-Jane O'Neil", 'A.J. Smith', 'Smith & Sons, Inc.', 'Café Noël', 'St. John Dental']) {
    it(`accepts ${JSON.stringify(value)}`, async () => {
      const deps = makeDeps();
      const res = await run(deps, formRequest({ ...validFields, name: value, business: value })).response;
      assert.equal(res.status, 200);
    });
  }

  it('accepts 80 characters and rejects 81', async () => {
    assert.equal((await run(makeDeps(), formRequest({ ...validFields, name: 'a'.repeat(80), business: 'b'.repeat(80) })).response).status, 200);
    for (const field of ['name', 'business'] as const) {
      const res = await run(makeDeps(), formRequest({ ...validFields, [field]: 'a'.repeat(81) })).response;
      assert.equal(res.status, 400);
      assert.equal((res.jsonBody as { errors: Record<string, string> }).errors[field], 'Keep this under 80 characters.');
    }
  });

  it('puts nothing submitted in the acknowledgement', async () => {
    const deps = makeDeps();
    await run(deps).response;
    const ack = deps.mailer.sent.find((m) => m.to === validFields.email)!;
    assert.match(ack.text, /^Hi there,\n/);
    for (const value of [validFields.name, 'Ada', validFields.business, 'lovelacedental', validFields.note]) {
      assert.ok(!ack.text.includes(value), `ack text carries ${value}`);
      assert.ok(!ack.html.includes(value), `ack html carries ${value}`);
    }
  });
});

describe('acknowledgement circuit breaker', () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 30, 5, minutes));

  const submitAt = async (deps: TestDeps, minutes: number, n: number) => {
    deps.now = () => at(minutes);
    const res = await run(deps, formRequest(validFields, { ip: `198.51.100.${n}` })).response;
    assert.equal(res.status, 200);
    assert.deepEqual(res.jsonBody, { ok: true });
    const sent = deps.mailer.sent.splice(0);
    return { notify: sent.find((m) => m.to === OWNER)!, acked: sent.some((m) => m.to === validFields.email) };
  };

  it('allows three acknowledgements an hour across all addresses by default', async () => {
    const deps = makeDeps();
    assert.equal(deps.config.ackPerHour, 3);
    for (let i = 0; i < 3; i += 1) assert.equal((await submitAt(deps, i, i)).acked, true);
    const over = await submitAt(deps, 3, 3);
    assert.equal(over.acked, false);
    assert.equal(deps.store.leads.length, 4, 'the lead is logged even over the cap');
  });

  it('over the cap, notifies the owner and says the acknowledgement was held', async () => {
    const deps = makeDeps();
    deps.config = { ...deps.config, ackPerHour: 1 };
    await submitAt(deps, 0, 1);
    const { notify, acked } = await submitAt(deps, 1, 2);
    assert.equal(acked, false);
    assert.match(notify.subject, /^Audit request, reply by hand: /);
    assert.match(notify.text, /No acknowledgement was sent\. The cap of 1 acknowledgements per hour was reached\. Reply to them by hand\./);
    assert.match(notify.html, /No acknowledgement was sent/);
    assert.equal(notify.replyTo, validFields.email);
  });

  it('counts a rolling hour, not a clock hour', async () => {
    const deps = makeDeps();
    deps.config = { ...deps.config, ackPerHour: 2 };
    assert.equal((await submitAt(deps, 0, 1)).acked, true);
    assert.equal((await submitAt(deps, 20, 2)).acked, true);
    assert.equal((await submitAt(deps, 40, 3)).acked, false);
    assert.equal((await submitAt(deps, 61, 4)).acked, true, 'the 05:00 send has left the window');
    assert.equal((await submitAt(deps, 62, 5)).acked, false, 'the 05:20 send is still inside it');
  });

  it('holds the acknowledgement when the counter cannot be read, and says why', async () => {
    const deps = makeDeps();
    deps.store.failAck = true;
    const { notify, acked } = await submitAt(deps, 0, 1);
    assert.equal(acked, false);
    assert.match(notify.text, /The acknowledgement counter in the lead table could not be checked\. Reply to them by hand\./);
  });

  it('still notifies, with no acknowledgement, when the whole table is down', async () => {
    const deps = makeDeps();
    deps.store.failSave = true;
    deps.store.failAck = true;
    const { notify, acked } = await submitAt(deps, 0, 1);
    assert.equal(acked, false);
    assert.match(notify.subject, /reply by hand/);
  });

  it('sends a normal notification with no hold note under the cap', async () => {
    const deps = makeDeps();
    const { notify, acked } = await submitAt(deps, 0, 1);
    assert.equal(acked, true);
    assert.match(notify.subject, /^Audit request: /);
    assert.doesNotMatch(notify.text, /No acknowledgement/);
  });
});
