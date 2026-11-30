/**
 * Submissions that are certainly not leads, recognised after validation.
 * The handler answers them exactly as it answers a real lead, so a bot
 * learns nothing, then stores the row flagged and sends no email at all.
 */
import type { Lead } from './validate';

export type SpamReason = 'reserved-domain';

// RFC 2606 / RFC 6761: names reserved for documentation and testing. None
// can be a business's real site, so a lead naming one is never a lead.
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'] as const;
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost'] as const;

export function isReservedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if ((RESERVED_TLDS as readonly string[]).includes(tld)) return true;
  return RESERVED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** `lead.website` is already the canonical URL validateLead produced. */
export function spamReasonOf(lead: Lead): SpamReason | null {
  let hostname: string;
  try {
    hostname = new URL(lead.website).hostname;
  } catch {
    return null;
  }
  return isReservedHost(hostname) ? 'reserved-domain' : null;
}
