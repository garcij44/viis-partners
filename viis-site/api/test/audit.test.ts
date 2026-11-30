import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HttpRequest } from '@azure/functions';
import { createHandler } from '../src/functions/audit';
import { ConfigError } from '../src/lib/config';
import { formRequest, makeContext, makeDeps, validFields, type TestDeps } from './fakes';

const run = (deps: TestDeps = makeDeps(), request = formRequest(validFields)) => {
  const { context, lines } = makeContext();
  return { deps, lines, response: createHandler(() => deps)(request, context) };
};

const headerOf = (headers: unknown, name: string): string | undefined =>
  headers && typeof headers === 'object' ? (headers as Record<string, string>)[name] : undefined;

describe('POST /api/audit', () => {
  it('stores the lead, notifies the owner, and acknowledges the visitor', async () => {
    const { deps, response } = run();
    const res = await response;
    assert.equal(res.status, 200);
    assert.deepEqual(res.jsonBody, { ok: true });
    assert.equal(deps.store.leads.length, 1);
    const lead = deps.store.leads[0]!;
    assert.equal(lead.website, 'https://lovelacedental.com/');
    assert.equal(lead.ipHash.length, 32);
    assert.equal(deps.mailer.sent.length, 2);
    assert.deepEqual(deps.mailer.sent.map((m) => m.to).sort(), ['ada@example.com', 'owner@test.local']);
    const notify = deps.mailer.sent.find((m) => m.to === 'owner@test.local')!;
    assert.equal(notify.replyTo, 'ada@example.com');
    assert.match(notify.subject, /Lovelace Dental \(lovelacedental\.com\)/);
    const ack = deps.mailer.sent.find((m) => m.to === 'ada@example.com')!;
    assert.equal(ack.replyTo, 'owner@test.local');
    assert.match(ack.text, /three business days/);
  });

  it('answers a navigation submit with a redirect to the thanks page', async () => {
    const res = await run(makeDeps(), formRequest(validFields, { json: false })).response;
    assert.equal(res.status, 303);
    assert.equal(headerOf(res.headers, 'Location'), '/thanks/');
  });

  it('drops a tripped honeypot silently', async () => {
    const { deps, lines, response } = run(makeDeps(), formRequest({ ...validFields, botcheck: 'on' }));
    assert.equal((await response).status, 200);
    assert.equal(deps.store.leads.length, 0);
    assert.equal(deps.mailer.sent.length, 0);
    assert.ok(lines.some((line) => line.includes('"audit.dropped"')));
  });

  it('rejects invalid fields with one message per field', async () => {
    const res = await run(makeDeps(), formRequest({ ...validFields, name: '  ', email: 'not-an-email', website: 'just words' })).response;
    assert.equal(res.status, 400);
    const body = res.jsonBody as { ok: boolean; errors: Record<string, string> };
    assert.equal(body.ok, false);
    assert.deepEqual(Object.keys(body.errors).sort(), ['email', 'name', 'website']);
    assert.equal(body.errors.name, 'Enter your name.');
  });

  it('renders validation errors as HTML on a navigation submit', async () => {
    const res = await run(makeDeps(), formRequest({ ...validFields, email: 'nope' }, { json: false })).response;
    assert.equal(res.status, 400);
    assert.match(String(res.body), /Enter a valid email address\./);
    assert.match(headerOf(res.headers, 'Content-Type') ?? '', /text\/html/);
  });

  it('accepts a full URL and treats the note as optional', async () => {
    const { deps, response } = run(makeDeps(), formRequest({ ...validFields, website: 'https://www.example.co.uk/path', note: '' }));
    assert.equal((await response).status, 200);
    assert.equal(deps.store.leads[0]!.website, 'https://www.example.co.uk/path');
    assert.equal(deps.store.leads[0]!.note, '');
  });

  it('flattens control characters so nothing submitted can break a header', async () => {
    const { deps, response } = run(makeDeps(), formRequest({ ...validFields, business: 'Evil\r\nBcc: attacker' }));
    assert.equal((await response).status, 200);
    assert.equal(deps.store.leads[0]!.business, 'Evil Bcc: attacker');
  });

  it('escapes submitted values in the HTML email', async () => {
    const { deps, response } = run(makeDeps(), formRequest({ ...validFields, name: '<script>x</script>' }));
    assert.equal((await response).status, 200);
    const notify = deps.mailer.sent.find((m) => m.to === 'owner@test.local')!;
    assert.ok(notify.html.includes('&lt;script&gt;'));
    assert.ok(!notify.html.includes('<script>'));
  });

  it('rate-limits the sixth submission from one address in an hour', async () => {
    const deps = makeDeps();
    for (let i = 0; i < 5; i += 1) assert.equal((await run(deps).response).status, 200);
    assert.equal((await run(deps).response).status, 429);
    assert.equal((await run(deps, formRequest(validFields, { ip: '198.51.100.9' })).response).status, 200);
  });

  it('still succeeds when the table is down but the notification went out', async () => {
    const deps = makeDeps();
    deps.store.failSave = true;
    assert.equal((await run(deps).response).status, 200);
    assert.equal(deps.mailer.sent.length, 2);
  });

  it('fails loudly when the lead landed nowhere', async () => {
    const deps = makeDeps();
    deps.store.failSave = true;
    deps.mailer.fail = true;
    const res = await run(deps).response;
    assert.equal(res.status, 500);
    const body = res.jsonBody as { ok: boolean; message: string };
    assert.equal(body.ok, false);
    assert.match(body.message, /hello@viispartners\.com/);
  });

  it('names the public address, never the notify inbox, when the form cannot be read', async () => {
    const { context } = makeContext();
    const request = new HttpRequest({
      method: 'POST',
      url: 'http://localhost:7071/api/audit',
      headers: { 'content-type': 'multipart/form-data', accept: 'application/json' },
      body: { string: 'not multipart' },
    });
    const res = await createHandler(() => makeDeps())(request, context);
    assert.equal(res.status, 400);
    const message = (res.jsonBody as { message: string }).message;
    assert.match(message, /hello@viispartners\.com/);
    assert.doesNotMatch(message, /owner@test\.local/);
  });

  it('reports a configuration error instead of pretending', async () => {
    const { context } = makeContext();
    const handler = createHandler(() => {
      throw new ConfigError('Missing application settings: MAIL_FROM');
    });
    assert.equal((await handler(formRequest(validFields), context)).status, 500);
  });

  it('records campaign tags and names them in the notification only', async () => {
    const tags = { utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'fall_audit-2026' };
    const { deps, response } = run(makeDeps(), formRequest({ ...validFields, ...tags }));
    assert.equal((await response).status, 200);
    const lead = deps.store.leads[0]!;
    assert.equal(lead.utmSource, 'linkedin');
    assert.equal(lead.utmMedium, 'social');
    assert.equal(lead.utmCampaign, 'fall_audit-2026');
    const notify = deps.mailer.sent.find((m) => m.to === 'owner@test.local')!;
    assert.match(notify.text, /^Source: linkedin, medium social, campaign fall_audit-2026$/m);
    assert.ok(notify.html.includes('<th align="left" style="padding:4px 12px 4px 0">Source</th>'));
    const ack = deps.mailer.sent.find((m) => m.to === 'ada@example.com')!;
    assert.doesNotMatch(ack.text, /linkedin|Source/);
  });

  it('lowercases mixed-case tags before recording them', async () => {
    const tags = { utm_source: 'LinkedIn', utm_medium: 'Social', utm_campaign: 'FALL-Audit' };
    const { deps, response } = run(makeDeps(), formRequest({ ...validFields, ...tags }));
    assert.equal((await response).status, 200);
    const lead = deps.store.leads[0]!;
    assert.deepEqual([lead.utmSource, lead.utmMedium, lead.utmCampaign], ['linkedin', 'social', 'fall-audit']);
    const notify = deps.mailer.sent.find((m) => m.to === 'owner@test.local')!;
    assert.match(notify.text, /^Source: linkedin, medium social, campaign fall-audit$/m);
  });

  it('records an untagged lead as direct', async () => {
    const { deps, response } = run();
    assert.equal((await response).status, 200);
    const lead = deps.store.leads[0]!;
    assert.deepEqual([lead.utmSource, lead.utmMedium, lead.utmCampaign], ['direct', '', '']);
    const notify = deps.mailer.sent.find((m) => m.to === 'owner@test.local')!;
    assert.match(notify.text, /^Source: direct$/m);
  });

  it('drops malformed tags silently and keeps the valid ones', async () => {
    const tags = { utm_source: 'Google Ads', utm_medium: 'email', utm_campaign: 'x'.repeat(61) };
    const { deps, lines, response } = run(makeDeps(), formRequest({ ...validFields, ...tags }));
    assert.equal((await response).status, 200);
    const lead = deps.store.leads[0]!;
    assert.deepEqual([lead.utmSource, lead.utmMedium, lead.utmCampaign], ['', 'email', '']);
    const notify = deps.mailer.sent.find((m) => m.to === 'owner@test.local')!;
    assert.match(notify.text, /^Source: \(none\), medium email$/m);
    const dropped = lines.find((line) => line.includes('"audit.source.dropped"'))!;
    assert.deepEqual(JSON.parse(dropped).tags, ['utm_source', 'utm_campaign']);
    assert.ok(!dropped.includes('Google Ads'));
  });

  it('never rejects a lead over its tags, and falls back to direct when all are malformed', async () => {
    const tags = { utm_source: '<script>', utm_medium: 'a b', utm_campaign: 'fall\r\nBcc: x@y.z' };
    const { deps, response } = run(makeDeps(), formRequest({ ...validFields, ...tags }));
    const res = await response;
    assert.equal(res.status, 200);
    assert.deepEqual(res.jsonBody, { ok: true });
    const lead = deps.store.leads[0]!;
    assert.deepEqual([lead.utmSource, lead.utmMedium, lead.utmCampaign], ['direct', '', '']);
  });

  it('fails open on rate limiting when the counter store is down', async () => {
    const deps = makeDeps();
    deps.store.failRate = true;
    assert.equal((await run(deps).response).status, 200);
  });
});
