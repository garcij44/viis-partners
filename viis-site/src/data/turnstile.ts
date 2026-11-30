/**
 * Cloudflare Turnstile on the audit form. The site key is public by design:
 * it ships in every page that renders the widget. The secret that pairs
 * with it lives only in the TURNSTILE_SECRET_KEY application setting on the
 * static web app and never in this repo.
 *
 * The widget's mode (Managed) is set on the widget in the Cloudflare
 * dashboard, not here.
 */

/** Cloudflare's published always-pass test key. Works on any hostname. */
export const TURNSTILE_TEST_SITE_KEY = '1x00000000000000000000AA';

/**
 * The production widget's site key. It holds the test key until the
 * production widget exists; the README's Turnstile section says where the
 * real one comes from. The secret must change at the same time: a real key
 * with the test secret (or the reverse) rejects every visitor.
 */
export const TURNSTILE_SITE_KEY = TURNSTILE_TEST_SITE_KEY;

/** Must match TURNSTILE_ACTION in api/src/lib/turnstile.ts (a test checks it). */
export const TURNSTILE_ACTION = 'audit_form';

/**
 * WHY the test key in development: a production key only works on the
 * hostnames listed on the widget, and localhost should not be one of them.
 */
export const turnstileSiteKey = (dev: boolean): string => (dev ? TURNSTILE_TEST_SITE_KEY : TURNSTILE_SITE_KEY);
