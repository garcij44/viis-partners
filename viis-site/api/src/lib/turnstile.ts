/**
 * Cloudflare Turnstile, the first gate on /api/audit. The widget on the
 * form puts a single-use token in the POST; this module asks Cloudflare
 * whether the token is genuine, was issued on our hostname, and was issued
 * for this form's action. Anything short of a clear yes is a no: a missing
 * token, a rejection, a timeout, or a reply we cannot parse.
 *
 * SECURITY: the secret is sent to Cloudflare in the request body and goes
 * nowhere else. Results carry reasons and Cloudflare error codes, never
 * the secret or the token.
 */
import { z } from 'zod';

/** Must match TURNSTILE_ACTION in src/data/turnstile.ts (a test checks it). */
export const TURNSTILE_ACTION = 'audit_form';
export const TURNSTILE_HOSTNAMES: readonly string[] = ['viispartners.com', 'www.viispartners.com'];
export const TOKEN_FIELD = 'cf-turnstile-response';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// Cloudflare documents 2048 characters as the maximum token length.
const TOKEN_MAX = 2048;
// WHY 8 seconds: well inside the managed function's time limit, and a
// verification that slow fails closed rather than holding the visitor.
const TIMEOUT_MS = 8000;

// Cloudflare's published dummy secrets. Siteverify answers them with hostname
// "example.com" and no action, whoever asks, so the hostname and action
// checks cannot apply; they exist for local development and tests only.
const TEST_SECRETS: ReadonlySet<string> = new Set([
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
]);

export const isTestSecret = (secret: string): boolean => TEST_SECRETS.has(secret);

export type HumanCheck = { ok: true } | { ok: false; reason: string };

const SiteverifySchema = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
  'error-codes': z.array(z.string()).optional(),
});

export type SiteverifyResult = z.infer<typeof SiteverifySchema>;

/** Decides a parsed siteverify reply. Pure, so every branch is tested directly. */
export function judge(result: SiteverifyResult, testSecret: boolean): HumanCheck {
  if (!result.success) {
    const codes = result['error-codes'] ?? [];
    return { ok: false, reason: `rejected:${codes.length > 0 ? codes.join('+') : 'none'}` };
  }
  if (testSecret) return { ok: true };
  if (!result.hostname || !TURNSTILE_HOSTNAMES.includes(result.hostname)) return { ok: false, reason: 'hostname' };
  if (result.action !== TURNSTILE_ACTION) return { ok: false, reason: 'action' };
  return { ok: true };
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

async function siteverify(body: URLSearchParams, fetchImpl: FetchLike): Promise<SiteverifyResult | string> {
  let response: Response;
  try {
    response = await fetchImpl(SITEVERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error: unknown) {
    return `unreachable:${errorName(error)}`;
  }
  if (!response.ok) return `http-${response.status}`;
  try {
    const parsed = SiteverifySchema.safeParse(await response.json());
    return parsed.success ? parsed.data : 'bad-response';
  } catch {
    return 'bad-response';
  }
}

/** `ip` is passed on to Cloudflare when known; it is optional to siteverify. */
export async function verifyToken(
  token: string,
  ip: string | null,
  secret: string,
  fetchImpl: FetchLike = fetch,
): Promise<HumanCheck> {
  if (!token) return { ok: false, reason: 'missing-token' };
  if (token.length > TOKEN_MAX) return { ok: false, reason: 'token-too-long' };
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set('remoteip', ip);
  const result = await siteverify(body, fetchImpl);
  return typeof result === 'string' ? { ok: false, reason: result } : judge(result, isTestSecret(secret));
}
