/**
 * POST /api/audit — the free site audit request.
 *
 * Order of operations, and why: the Turnstile token is verified before
 * anything else, and without a valid one nothing is stored or sent (fail
 * closed). Then the honeypot (bots get a success and nothing else
 * happens), validation, rate limit, then certain spam (a
 * reserved test domain) is stored flagged and answered as a success with
 * no email. A real lead is written to the table before any email is
 * attempted, because the log is the record and email is the notification.
 * The acknowledgement goes out only while the global hourly budget allows;
 * the owner is always notified. The visitor sees success if the lead
 * landed anywhere; a 500 only when it landed nowhere.
 */
import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { loadConfig, type Config } from '../lib/config';
import { TableLeadStore, type LeadRecord, type LeadStore } from '../lib/leadLog';
import { attempt, logError, logEvent } from '../lib/logging';
import { AcsMailer, LogMailer, type Mailer } from '../lib/mail';
import { clientIp, hashEmail, hashIp, hourBucket, readForm, UNKNOWN_IP } from '../lib/request';
import { CONTACT, failure, invalid, NOT_VERIFIED, RATE_LIMITED, SERVER_ERROR, success, wantsJson } from '../lib/respond';
import { spamReasonOf, type SpamReason } from '../lib/spam';
import { ackHoldNote, ackMessage, hostOf, notifyMessage, type AckHold } from '../lib/templates';
import { TOKEN_FIELD, verifyToken, type HumanCheck } from '../lib/turnstile';
import { fieldsFrom, isHoneypotTripped, oneLine, sourceFrom, validateLead, type Lead, type LeadSource } from '../lib/validate';

export interface Deps {
  config: Config;
  store: LeadStore;
  mailer: Mailer;
  now: () => Date;
  /** Cloudflare siteverify in production; `ip` is null when unknown. */
  verifyHuman: (token: string, ip: string | null) => Promise<HumanCheck>;
}

interface Outcome {
  saved: boolean;
  notified: boolean;
}

async function overLimit(deps: Deps, context: InvocationContext, ip: string): Promise<boolean> {
  if (ip === UNKNOWN_IP) {
    // WHY fail open: with no address every visitor would share one bucket
    // and the sixth submission of the hour would lock the form for all.
    logEvent(context, 'audit.rate.skipped', { reason: 'no client address' });
    return false;
  }
  const key = `${hashIp(ip)}-${hourBucket(deps.now())}`;
  try {
    const count = await deps.store.incrementRate(key);
    return count > deps.config.ratePerHour;
  } catch (error: unknown) {
    logError(context, 'audit.rate', error);
    return false;
  }
}

interface Submission {
  lead: Lead;
  source: LeadSource;
  ip: string;
}

function recordOf(deps: Deps, submission: Submission, request: HttpRequest): LeadRecord {
  const { lead, source, ip } = submission;
  return {
    ...lead,
    ...source,
    receivedAt: deps.now().toISOString(),
    ipHash: hashIp(ip),
    userAgent: oneLine(request.headers.get('user-agent') ?? '').slice(0, 200),
  };
}

/** Stored for the record, never mailed, the stranger's address hashed. The caller answers with a plain success. */
async function quarantine(deps: Deps, context: InvocationContext, record: LeadRecord, reason: SpamReason): Promise<void> {
  const { email, ...rest } = record;
  const spam = { ...rest, emailHash: hashEmail(email), spamReason: reason };
  const saved = await attempt(context, 'audit.store', () => deps.store.saveSpam(spam));
  logEvent(context, 'audit.spam', { reason, host: hostOf(record.website), saved, ipHash: record.ipHash.slice(0, 12) });
}

/** Null when the acknowledgement may go out; otherwise why it is held. */
async function ackHold(deps: Deps, context: InvocationContext): Promise<AckHold | null> {
  try {
    return (await deps.store.reserveAck(deps.now(), deps.config.ackPerHour)) ? null : 'capped';
  } catch (error: unknown) {
    // WHY fail closed, unlike the per-address limit: a held acknowledgement
    // costs one reply by hand; an unmetered one risks the sending domain.
    logError(context, 'audit.ack.budget', error);
    return 'unavailable';
  }
}

async function capture(deps: Deps, context: InvocationContext, record: LeadRecord): Promise<Outcome> {
  const log = (line: string): void => context.log(line);
  // WHY in parallel: both hit the table. When it is down, the notification
  // (then the lead's only record) waits for one round of retries, not two.
  const [saved, hold] = await Promise.all([
    attempt(context, 'audit.store', () => deps.store.saveLead(record)),
    ackHold(deps, context),
  ]);
  const holdNote = hold ? ackHoldNote(hold, deps.config.ackPerHour) : undefined;
  const notify = notifyMessage(record, deps.config.notifyTo, holdNote);
  const [notified, acknowledged] = await Promise.all([
    attempt(context, 'audit.notify', () => deps.mailer.send(notify, log)),
    hold ? false : attempt(context, 'audit.ack', () => deps.mailer.send(ackMessage(record, deps.config.notifyTo), log)),
  ]);
  logEvent(context, 'audit.received', {
    host: hostOf(record.website),
    source: record.utmSource,
    saved,
    notified,
    acknowledged,
    ackHeld: hold,
    ipHash: record.ipHash.slice(0, 12),
  });
  return { saved, notified };
}

async function isHuman(deps: Deps, context: InvocationContext, form: FormData, request: HttpRequest): Promise<boolean> {
  const token = form.get(TOKEN_FIELD);
  const ip = clientIp(request);
  let check: HumanCheck;
  try {
    check = await deps.verifyHuman(typeof token === 'string' ? token : '', ip === UNKNOWN_IP ? null : ip);
  } catch (error: unknown) {
    logError(context, 'audit.turnstile', error);
    return false;
  }
  if (!check.ok) logEvent(context, 'audit.blocked', { reason: check.reason });
  return check.ok;
}

export function createHandler(getDeps: () => Deps) {
  return async function handleAudit(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    const asJson = wantsJson(request);
    let deps: Deps;
    try {
      deps = getDeps();
    } catch (error: unknown) {
      logError(context, 'audit.config', error);
      return failure(asJson, 500, SERVER_ERROR);
    }
    for (const warning of deps.config.warnings) logEvent(context, 'audit.config.warning', { warning });
    const form = await readForm(request);
    if (!form) return failure(asJson, 400, `The form could not be read. Try again, or email ${CONTACT}.`);
    if (!(await isHuman(deps, context, form, request))) return failure(asJson, 403, NOT_VERIFIED);
    if (isHoneypotTripped(form)) {
      logEvent(context, 'audit.dropped', { reason: 'honeypot' });
      return success(asJson, deps.config.thanksPath);
    }
    const result = validateLead(fieldsFrom(form));
    if (!result.ok) return invalid(asJson, result.errors);
    const ip = clientIp(request);
    if (await overLimit(deps, context, ip)) return failure(asJson, 429, RATE_LIMITED);
    const { source, dropped } = sourceFrom(form);
    if (dropped.length > 0) logEvent(context, 'audit.source.dropped', { tags: dropped });
    const record = recordOf(deps, { lead: result.lead, source, ip }, request);
    const spam = spamReasonOf(result.lead);
    if (spam) {
      await quarantine(deps, context, record, spam);
      return success(asJson, deps.config.thanksPath);
    }
    const outcome = await capture(deps, context, record);
    if (!outcome.saved && !outcome.notified) return failure(asJson, 500, SERVER_ERROR);
    return success(asJson, deps.config.thanksPath);
  };
}

let cached: Deps | undefined;

/** Built on first use, so a configuration error is reported per request rather than crashing the worker at load. */
function productionDeps(): Deps {
  if (!cached) {
    const config = loadConfig();
    cached = {
      config,
      store: new TableLeadStore(config.tableConnectionString, config.tableName),
      mailer: config.mailTransport === 'log' ? new LogMailer() : new AcsMailer(config.mailConnectionString, config.mailFrom),
      now: () => new Date(),
      verifyHuman: (token, ip) => verifyToken(token, ip, config.turnstileSecret),
    };
  }
  return cached;
}

app.http('audit', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'audit',
  handler: createHandler(productionDeps),
});
