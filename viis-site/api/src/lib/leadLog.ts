/**
 * The lead log, the rate-limit counters, and the acknowledgement window,
 * all in one Azure Table.
 *
 * Leads are partitioned by month with an inverted-time row key so the
 * newest sits first when the table is browsed. Rate counters live in a
 * single 'rate' partition keyed by hashed IP and hour bucket; the
 * read-then-write race is accepted at this volume. The acknowledgement
 * window is one entity, 'ack'/'window', written under its ETag so two
 * invocations can never both take the last slot.
 */
import { TableClient } from '@azure/data-tables';
import { randomUUID } from 'node:crypto';
import { admitAck, formatWindow, parseWindow } from './ackBudget';
import type { SpamReason } from './spam';
import type { Lead, LeadSource } from './validate';

export interface LeadRecord extends Lead, LeadSource {
  receivedAt: string;
  ipHash: string;
  userAgent: string;
}

/**
 * A submission kept for the record but never treated as a lead. The email
 * address belongs to a stranger the bot typed in, so only its hash is
 * kept; the type has no `email`, so the plain address cannot be stored.
 */
export interface SpamRecord extends Omit<LeadRecord, 'email'> {
  emailHash: string;
  spamReason: SpamReason;
}

export interface LeadStore {
  saveLead(lead: LeadRecord): Promise<void>;
  saveSpam(record: SpamRecord): Promise<void>;
  /** Increments the counter for `key` and returns the new count. */
  incrementRate(key: string): Promise<number>;
  /**
   * Takes one slot in the rolling-hour acknowledgement window. False when
   * `cap` acknowledgements already went out in the last hour.
   */
  reserveAck(now: Date, cap: number): Promise<boolean>;
}

interface RateEntity {
  partitionKey: string;
  rowKey: string;
  count: number;
}

interface AckWindowEntity {
  partitionKey: string;
  rowKey: string;
  sentAt: string;
}

const ACK_KEY = { partitionKey: 'ack', rowKey: 'window' } as const;
const ACK_WRITE_ATTEMPTS = 3;

const statusOf = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && 'statusCode' in error
    ? Number((error as { statusCode: unknown }).statusCode)
    : undefined;

/** Larger timestamps sort first: the newest lead tops the table. */
const invertedMillis = (iso: string): string =>
  String(Number.MAX_SAFE_INTEGER - new Date(iso).getTime()).padStart(16, '0');

export class TableLeadStore implements LeadStore {
  private readonly client: TableClient;
  private ready: Promise<void> | undefined;

  constructor(connectionString: string, tableName: string) {
    // WHY allowInsecureConnection: Azurite serves plain http on 127.0.0.1;
    // a real account string is https and unaffected.
    const local = /UseDevelopmentStorage=true|127\.0\.0\.1|localhost/i.test(connectionString);
    this.client = TableClient.fromConnectionString(connectionString, tableName, {
      allowInsecureConnection: local,
    });
  }

  private ensureTable(): Promise<void> {
    this.ready ??= this.client.createTable().catch((error: unknown) => {
      this.ready = undefined;
      if (statusOf(error) !== 409) throw error;
    });
    return this.ready;
  }

  saveLead(lead: LeadRecord): Promise<void> {
    return this.write(lead.receivedAt, { ...lead, status: 'new' });
  }

  saveSpam(record: SpamRecord): Promise<void> {
    return this.write(record.receivedAt, { ...record, spam: true, status: 'spam' });
  }

  private async write(receivedAt: string, fields: Record<string, unknown>): Promise<void> {
    await this.ensureTable();
    await this.client.createEntity({
      partitionKey: `lead-${receivedAt.slice(0, 7)}`,
      rowKey: `${invertedMillis(receivedAt)}-${randomUUID()}`,
      ...fields,
    });
  }

  async incrementRate(key: string): Promise<number> {
    await this.ensureTable();
    let count = 0;
    try {
      const entity = await this.client.getEntity<RateEntity>('rate', key);
      count = Number(entity.count) || 0;
    } catch (error: unknown) {
      if (statusOf(error) !== 404) throw error;
    }
    count += 1;
    await this.client.upsertEntity<RateEntity>({ partitionKey: 'rate', rowKey: key, count }, 'Replace');
    return count;
  }

  async reserveAck(now: Date, cap: number): Promise<boolean> {
    await this.ensureTable();
    for (let attempt = 0; attempt < ACK_WRITE_ATTEMPTS; attempt += 1) {
      const current = await this.readAckWindow();
      const next = admitAck(current.sent, now.getTime(), cap);
      if (!next) return false;
      if (await this.writeAckWindow(next, current.etag)) return true;
    }
    throw new Error('Acknowledgement window stayed contended; holding this acknowledgement.');
  }

  private async readAckWindow(): Promise<{ sent: number[]; etag?: string }> {
    try {
      const entity = await this.client.getEntity<AckWindowEntity>(ACK_KEY.partitionKey, ACK_KEY.rowKey);
      return { sent: parseWindow(entity.sentAt), etag: entity.etag };
    } catch (error: unknown) {
      if (statusOf(error) !== 404) throw error;
      return { sent: [] };
    }
  }

  /** False when another invocation wrote first: 412 on update, 409 on create. */
  private async writeAckWindow(sent: number[], etag: string | undefined): Promise<boolean> {
    const entity: AckWindowEntity = { ...ACK_KEY, sentAt: formatWindow(sent) };
    try {
      if (etag) await this.client.updateEntity(entity, 'Replace', { etag });
      else await this.client.createEntity(entity);
      return true;
    } catch (error: unknown) {
      const status = statusOf(error);
      if (status === 409 || status === 412) return false;
      throw error;
    }
  }
}
