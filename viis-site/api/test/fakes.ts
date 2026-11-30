import { HttpRequest, InvocationContext } from '@azure/functions';
import { admitAck } from '../src/lib/ackBudget';
import type { Config } from '../src/lib/config';
import type { LeadRecord, LeadStore, SpamRecord } from '../src/lib/leadLog';
import type { HumanCheck } from '../src/lib/turnstile';
import type { Mailer, Message } from '../src/lib/mail';
import type { Deps } from '../src/functions/audit';

export class MemoryStore implements LeadStore {
  leads: LeadRecord[] = [];
  spam: SpamRecord[] = [];
  counts = new Map<string, number>();
  ackWindow: number[] = [];
  failSave = false;
  failRate = false;
  failAck = false;
  async saveLead(lead: LeadRecord): Promise<void> {
    if (this.failSave) throw new Error('table unavailable');
    this.leads.push(lead);
  }
  async saveSpam(record: SpamRecord): Promise<void> {
    if (this.failSave) throw new Error('table unavailable');
    this.spam.push(record);
  }
  async incrementRate(key: string): Promise<number> {
    if (this.failRate) throw new Error('table unavailable');
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return next;
  }
  async reserveAck(now: Date, cap: number): Promise<boolean> {
    if (this.failAck) throw new Error('table unavailable');
    const next = admitAck(this.ackWindow, now.getTime(), cap);
    if (next) this.ackWindow = next;
    return next !== null;
  }
}

export class MemoryMailer implements Mailer {
  sent: Message[] = [];
  fail = false;
  async send(message: Message): Promise<void> {
    if (this.fail) throw new Error('mail unavailable');
    this.sent.push(message);
  }
}

export const testConfig: Config = {
  tableConnectionString: 'UseDevelopmentStorage=true',
  tableName: 'leads',
  mailTransport: 'log',
  mailConnectionString: '',
  mailFrom: 'audit@test.local',
  notifyTo: 'owner@test.local',
  ratePerHour: 5,
  ackPerHour: 3,
  turnstileSecret: 'not-a-real-secret',
  thanksPath: '/thanks/',
  warnings: [],
};

export const VALID_TOKEN = 'valid-turnstile-token';

/** Passes VALID_TOKEN only, and records what it was asked. */
export class FakeVerifier {
  calls: Array<{ token: string; ip: string | null }> = [];
  fail: Error | null = null;
  verify = async (token: string, ip: string | null): Promise<HumanCheck> => {
    this.calls.push({ token, ip });
    if (this.fail) throw this.fail;
    return token === VALID_TOKEN ? { ok: true } : { ok: false, reason: 'rejected:invalid-input-response' };
  };
}

export interface TestDeps extends Deps {
  store: MemoryStore;
  mailer: MemoryMailer;
  verifier: FakeVerifier;
}

export function makeDeps(): TestDeps {
  const verifier = new FakeVerifier();
  return {
    config: testConfig,
    store: new MemoryStore(),
    mailer: new MemoryMailer(),
    now: () => new Date('2026-09-05T12:00:00Z'),
    verifier,
    verifyHuman: verifier.verify,
  };
}

export const validFields = {
  name: 'Ada Lovelace',
  business: 'Lovelace Dental',
  email: 'ada@example.com',
  website: 'lovelacedental.com',
  note: 'Forms stopped arriving in June.',
};

interface RequestOptions {
  json?: boolean;
  ip?: string | null;
  /** Defaults to VALID_TOKEN; null sends no token field at all. */
  token?: string | null;
}

export function formRequest(fields: Record<string, string>, options: RequestOptions = {}): HttpRequest {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    'user-agent': 'test-agent',
  };
  if (options.ip !== null) headers['x-forwarded-for'] = options.ip ?? '203.0.113.7';
  const token = options.token === undefined ? VALID_TOKEN : options.token;
  const body = token === null ? fields : { ...fields, 'cf-turnstile-response': token };
  if (options.json !== false) headers.accept = 'application/json';
  return new HttpRequest({
    method: 'POST',
    url: 'http://localhost:7071/api/audit',
    headers,
    body: { string: new URLSearchParams(body).toString() },
  });
}

export function makeContext(): { context: InvocationContext; lines: string[] } {
  const lines: string[] = [];
  const context = new InvocationContext({
    functionName: 'audit',
    invocationId: 'test',
    logHandler: (_level, ...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    },
  });
  return { context, lines };
}
