# VIIS Partners — website

Single-page brochure site for VIIS Partners. Astro 7, static output, no
client-side framework, no runtime third-party requests. Deploys to Azure Static
Web Apps.

Design authority is split in two, and both are enforced, not aspirational:
[`docs/VIIS-Site-Brief.md`](./docs/VIIS-Site-Brief.md) for intent and structure,
[`src/styles/tokens.css`](./src/styles/tokens.css) for every built value. Where they
disagree, `tokens.css` wins. Read both before touching anything visual.

---

## Local setup

```sh
npm install
cp .env.example .env      # then edit values (all are safe/public — see below)
npm run dev               # http://localhost:4321
```

Requires Node >= 22.12.

## Commands

| Command           | Does                                              |
| ----------------- | ------------------------------------------------- |
| `npm run dev`     | Dev server with HMR                               |
| `npm run build`   | Production build to `dist/` (also compiles types) |
| `npm run preview` | Serve the built `dist/` locally                   |
| `npm run check`   | `astro check` — type + template diagnostics       |

There is no unit-test suite (a static brochure site); `npm run check` plus
`npm run build` are the CI gates. See "Verification" below for how the form and
security headers were validated.

## Environment variables

The site inlines **no** environment variables at build time. Every setting
belongs to the API and is read at request time from the Static Web App's
application settings (Azure Portal → the static web app → Settings →
Environment variables, or `az staticwebapp appsettings set`).

| Setting                          | Required | Purpose                                                                                       |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `LEADS_TABLE_CONNECTION_STRING`  | Yes      | Azure Storage account connection string. Leads and rate-limit counters are written to a table. |
| `LEADS_TABLE_NAME`               | No       | Table name. Default `leads`. Created on first use.                                            |
| `MAIL_CONNECTION_STRING`         | Yes      | Azure Communication Services connection string, used for both emails.                        |
| `MAIL_FROM`                      | Yes      | A verified sender address on the ACS Email domain, e.g. `DoNotReply@<domain>`.               |
| `MAIL_NOTIFY_TO`                 | No       | Where new-lead notifications go. Default `jgarcia@viispartners.com`.                         |
| `MAIL_TRANSPORT`                 | No       | `acs` (default) or `log`. `log` writes emails to the function log instead of sending; local use only. |
| `RATE_LIMIT_PER_HOUR`            | No       | Submissions accepted per client address per hour. Default `5`.                               |
| `ACK_LIMIT_PER_HOUR`             | No       | Acknowledgement emails sent across all visitors in any rolling hour. Default `3`, max `1000`; an unusable value falls back to `3` and logs `audit.config.warning`. Over the cap, leads are still stored and notified, with no acknowledgement. |
| `TURNSTILE_SECRET_KEY`           | Yes      | The Cloudflare Turnstile widget's secret key. Lives only here: never in the repo, never logged. Locally, Cloudflare's test secret (see `api/local.settings.example.json`), which logs `audit.config.warning`. |

Names avoid the prefixes Static Web Apps reserves (`APPSETTING_`, `AZURE_FUNCTION_`,
`FUNCTIONS_`, `WEBSITE_`, `AzureWeb`, …). Missing required settings make every
request return 500 with a `audit.config` log line rather than dropping leads
quietly. See [`api/local.settings.example.json`](./api/local.settings.example.json).

---

### Analytics variables

Two optional build-time variables, read by `src/layouts/Layout.astro`:

| Variable | Effect when set |
|---|---|
| `PUBLIC_GA_MEASUREMENT_ID` | Renders `/scripts/analytics.js` with the ID, which loads GA4's `gtag.js` after the page has loaded, reports page views, and sends a `generate_lead` event when an audit request is accepted (fetch path) or when `/thanks/` loads (no-JS path). No form data travels with the event. |
| `PUBLIC_GOOGLE_SITE_VERIFICATION` | Renders the `google-site-verification` meta tag for Search Console. **Not used: Search Console is verified by DNS record** (decided 2026-09-06). The variable stays available as a fallback; leave it unset. |

Unset, the build ships no analytics script and no verification tag. Set them in the GitHub Actions build step's `env` (from repository variables), not in a committed `.env`. Mark `generate_lead` as a key event in the GA4 property so it reports as a conversion.


## Form architecture

The audit form is the primary conversion point (brief §2.8). Three layers,
degrading safely:

1. **Markup** — a plain `<form method="post" action="/api/audit">` with a
   Cloudflare Turnstile widget. Turnstile needs JavaScript, so with JS off no
   token is sent and the function refuses the request (`403`, a small HTML page
   naming hello@viispartners.com). A `<noscript>` line in the form says so up
   front. This is the accepted cost of failing closed.
2. **Enhancement** — [`public/scripts/audit.js`](./public/scripts/audit.js), a
   static same-origin module (the CSP allows it with no hash or nonce), adds
   inline validation and inline states. It sets `form.noValidate` at runtime so
   its inline errors own the presentation instead of browser bubbles. It waits
   for Turnstile's token before sending and resets the widget after any refused
   submit (tokens are single-use). It never judges a visitor itself, and every
   refusal is shown with the email fallback. An earlier form on this site
   discarded real leads behind a fake confirmation.
3. **Backend** — [`api/`](./api), a managed Azure Function on the Static Web
   App, same origin. Cloudflare's siteverify is the only third party it calls.

### Field contract

Five fields and nothing else — every extra field costs conversions. Turnstile
adds `cf-turnstile-response`, a hidden token the visitor never sees.

| Field                          | Name       | Required | Cap | Server normalisation                                  |
| ------------------------------ | ---------- | -------- | --- | ----------------------------------------------------- |
| Name                           | `name`     | Yes      | 80  | one line; no URL, `http`, `www.`, `@`, or bare host   |
| Business name                  | `business` | Yes      | 80  | one line; no URL, `http`, `www.`, `@`, or bare host   |
| Email                          | `email`    | Yes      | 200 | one line, shape-checked, never verified               |
| Website URL                    | `website`  | Yes      | 200 | `https://` added if missing; must be http(s) with a dotted host; canonical URL stored |
| What's bothering you about it? | `note`     | No       | 300 | one line                                              |

Plus `botcheck`, a visually hidden honeypot **checkbox** (never autofilled,
unlike a text input). Any value means spam: the function answers as if it
succeeded and stores nothing. "One line" means control characters are stripped
and whitespace collapsed, so nothing submitted can inject a mail header or a log
line.

### What the function does

`POST /api/audit`, in this order:

1. Read the form body, then verify the Turnstile token with Cloudflare's
   siteverify (8-second timeout): `success` must be true, `hostname` must be
   `viispartners.com` or `www.viispartners.com`, and `action` must be
   `audit_form`. Anything else (no token, a rejection, a timeout, an
   unparseable reply) → log `audit.blocked` with the reason, `403` with a plain
   message naming hello@viispartners.com, nothing stored, nothing sent. With
   one of Cloudflare's test secrets the hostname and action checks are skipped,
   because Cloudflare answers those with `example.com` and no action.
2. Honeypot ticked → log `audit.dropped`, respond success.
3. Validate with zod; on failure `400` with one message per field.
4. Rate limit: the client address (`x-forwarded-for`) is hashed and counted per
   hour in the table; over the limit → `429`. No address → the limit is skipped
   and logged, so one missing header cannot lock the form for everyone.
5. Reserved test domain as the website (`example.com`, `.net`, `.org` and their
   subdomains; the `.test`, `.example`, `.invalid`, `.localhost` TLDs) → store
   the row with `spam: true`, `spamReason`, `status: 'spam'`, and `emailHash`
   in place of the email (the address belongs to a stranger the bot typed in;
   hashed like the IP), log `audit.spam`,
   send **no** email, and answer exactly as a success. Nobody is notified, so
   review them in Storage Browser with the filter `status eq 'spam'`.
6. Write the lead to the table (partition `lead-YYYY-MM`, newest first).
7. Take a slot in the global acknowledgement window (`ack`/`window` entity:
   send times in the last rolling hour, written under its ETag; checked in
   parallel with step 6). Full, unreadable, or still contended after three
   writes → no acknowledgement; the notification says so and its subject
   starts `Audit request, reply by hand`. This fails closed, unlike step 4.
8. Send the notification to `MAIL_NOTIFY_TO` (reply-to the visitor) and, when
   step 7 allowed it, the acknowledgement to the visitor (reply-to
   `MAIL_NOTIFY_TO`), in parallel. The acknowledgement is fixed text ("Hi
   there,"): nothing submitted appears in it, so nobody can put their own words
   or links in mail from our domain.
9. `200 {"ok":true}` if the lead landed anywhere; `500` only if the table **and**
   the notification both failed. A fetch submit (`Accept: application/json`)
   gets JSON; a plain submit gets a redirect or a small HTML page.

Logs are structured JSON (`audit.blocked`, `audit.turnstile`, `audit.received`, `audit.dropped`, `audit.spam`,
`audit.store`, `audit.notify`, `audit.ack`, `audit.ack.budget`, `audit.rate`,
`audit.config`, `audit.config.warning`). They carry the
website hostname and a hash prefix, never a name or email. Logs need
Application Insights enabled on the static web app to be visible.

### Local development

```sh
cd viis-site/api
cp local.settings.example.json local.settings.json   # MAIL_TRANSPORT=log, Azurite storage
npm install
npx azurite --silent --location /tmp/azurite &        # table storage emulator
npm start                                              # builds, then func start on :7071
```

Then `swa start ../dist --api-location . ` from `api/`, or `swa start http://localhost:4321 --api-location .`
against the Astro dev server, serves the site with `/api` proxied. Azure Functions
Core Tools (`func`) must be installed. `npm test` runs the handler against
in-memory fakes and needs no emulator.

---

## Configure the form for production

Three Azure resources, one Cloudflare Turnstile widget, and eight settings. Nothing in this repo contains a
credential; every value below is created in Azure and pasted into the static
web app's application settings.

1. **Storage account** (the lead log). Any general-purpose v2 account in
   `rg-viis-prod`; Table service is on by default.
   `az storage account show-connection-string -g rg-viis-prod -n <account> -o tsv`
   → `LEADS_TABLE_CONNECTION_STRING`.
2. **Azure Communication Services** with an **Email Communication Service** and a
   sender domain. Fastest: the Azure-managed domain, which gives a
   `DoNotReply@<guid>.azurecomm.net` sender. Better: connect `viispartners.com`
   as a custom domain and add the TXT (verification + SPF) and two CNAME (DKIM)
   records ACS shows — the acknowledgement then comes from the brand's own
   domain with authenticated mail, which is the thing the audit itself checks.
   `az communication list-key -g rg-viis-prod -n <acs> --query primaryConnectionString -o tsv`
   → `MAIL_CONNECTION_STRING`; the sender address → `MAIL_FROM`.
3. **Application settings** on `swa-viis-site`:
   ```sh
   az staticwebapp appsettings set -n swa-viis-site -g rg-viis-prod --setting-names \
     LEADS_TABLE_CONNECTION_STRING='<from step 1>' \
     MAIL_CONNECTION_STRING='<from step 2>' \
     MAIL_FROM='DoNotReply@<domain>' \
     MAIL_NOTIFY_TO='jgarcia@viispartners.com'
   ```
   `TURNSTILE_SECRET_KEY` is set on its own, in the portal, so it never lands in
   shell history; see "Cloudflare Turnstile" below.
   `MAIL_TRANSPORT`, `LEADS_TABLE_NAME`, `RATE_LIMIT_PER_HOUR`, and
   `ACK_LIMIT_PER_HOUR` keep their defaults unless there is a reason.
4. **Application Insights** on the static web app, so `audit.*` log lines are
   readable. Without it the function logs nowhere.
5. Deploy (merge to `main`; the workflow builds `viis-site/api` as the managed
   API on Node 22) and submit the form once. Confirm: a row in the `leads`
   table, a notification in the inbox, an acknowledgement at the address you
   submitted.

### Cloudflare Turnstile

The widget is created in the Cloudflare dashboard (Turnstile → Add widget):
mode **Managed**, hostnames `viispartners.com` and `www.viispartners.com` only
(no `localhost`; development uses Cloudflare's test key automatically).

| Key        | Public? | Where it goes |
| ---------- | ------- | ------------- |
| Site key   | Yes     | `TURNSTILE_SITE_KEY` in [`src/data/turnstile.ts`](./src/data/turnstile.ts), committed. |
| Secret key | No      | `TURNSTILE_SECRET_KEY` application setting on `swa-viis-site`. Nowhere else. |

Change both together. A production site key with a test secret, or the reverse,
rejects every visitor (fail closed; `audit.blocked` with
`rejected:invalid-input-response`). A test secret alongside real mail
(`MAIL_TRANSPORT` `acs`) is refused outright as a configuration error (`500`,
`audit.config`), because a test secret would let any bot through. The action name, `audit_form`, is set in
`src/data/turnstile.ts` and checked in `api/src/lib/turnstile.ts`; a test keeps
them equal. Pull-request staging URLs are not on the widget's hostname list, so
the form refuses submissions there by design.

Managed functions cannot use managed identity or Key Vault references, so the
connection strings live in application settings. Rotate them there.

---

## Security controls

- **Security headers + CSP** — [`public/staticwebapp.config.json`](./public/staticwebapp.config.json),
  applied by Azure SWA to every page response: `default-src 'self'`, no
  `'unsafe-inline'` for script or style (every asset is an external same-origin
  file), `connect-src 'self'`, `form-action 'self'`, `frame-ancestors 'none'`,
  `object-src 'none'`, `upgrade-insecure-requests`. The one outside origin for
  scripts and frames is `https://challenges.cloudflare.com` (Turnstile), plus
  Google Analytics where enabled; HSTS, `nosniff`,
  `X-Frame-Options: DENY`, a strict `Referrer-Policy`, a restrictive
  `Permissions-Policy`, COOP and CORP `same-origin`. Global headers do not
  apply to API responses, so the function sets its own on every response.
- **Server-side validation** — zod at the API boundary; every field normalised
  to one line and capped; the website URL parsed and canonicalised; unknown
  fields never reach the schema.
- **Rate limiting** — per hashed client address per hour, in the table, plus a
  global rolling-hour cap on acknowledgement emails (`ACK_LIMIT_PER_HOUR`) so an
  address-rotating bot cannot make the domain mail strangers at volume.
- **Cloudflare Turnstile** verified server-side before anything else runs:
  success, hostname, and action. Fails closed.
- **Honeypot** evaluated server-side only; bots receive a success and nothing
  is stored or sent.
- **No secrets in the client, none in the repo** — the API reads connection
  strings from application settings; `local.settings.json` is git-ignored.
- **No PII in logs** — hostnames and hash prefixes only.
- **Output encoding** — every submitted value is HTML-escaped before it appears
  in an email or an HTML response.
- **One third party in the lead path, and it never sees the lead** — storage
  and mail are Azure services in the same subscription. Cloudflare's siteverify
  receives only the token, the secret, and the visitor's address.

### CSP note

If you add any external resource (a booking embed, a font, an analytics tag)
you must widen the CSP in `staticwebapp.config.json` to name its exact origins.
Do not add `'unsafe-inline'`. Prefer external same-origin files, as
`audit.js` is, so the strict policy holds.

---

The policy admits Google's analytics origins, exactly as Google documents for `gtag.js`:

- `script-src https://*.googletagmanager.com` — the tag itself.
- `img-src https://*.google-analytics.com https://*.googletagmanager.com` — the pixel fallback the tag uses when `fetch`/beacon is unavailable.
- `connect-src https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com` — the collection endpoints, including the regional ones.

`style-src` stays `'self'` with no `'unsafe-inline'`: the loader is an external same-origin script and there is no inline snippet, so nothing else was loosened.


## Third-party services

**None in the browser.** No analytics, no tag manager, no chat widget, no
cookie banner, no CDN fonts. Server-side, the API uses two Azure services in
the same subscription: Azure Table Storage (lead log) and Azure Communication
Services Email (notification and acknowledgement). Any addition must be listed
here with what data it receives and why.

---

## Deployment

- **Host:** Azure Static Web Apps, `swa-viis-site` in `rg-viis-prod`. Workflow:
  `.github/workflows/azure-static-web-apps-salmon-coast-018dde90f.yml`
  (`app_location: viis-site`, `api_location: viis-site/api`, `output_location: dist`).
- **API runtime:** `node:22`, set in `staticwebapp.config.json` → `platform.apiRuntime`.
  The API is TypeScript; the deploy builds it with `npm run build`.
- **Preview URL:** https://salmon-coast-018dde90f.7.azurestaticapps.net
- **Production domain:** `viispartners.com`.
- PRs get an SWA preview environment; merges deploy production. Roll back by
  reverting the merge.

### Share image

`public/og-image.svg` is the editable source of the 1200×630 social card;
`public/og-image.png` is the rasterized version the meta tags reference. To
regenerate the PNG after editing the SVG, render it at 1200×630 with the site's
self-hosted fonts loaded and overwrite `og-image.png`.

---

## Launch checklist

Form / backend (blocking):
- [ ] Create the storage account and ACS resources; set the four application
      settings (see "Configure the form for production").
- [ ] Enable Application Insights on the static web app.
- [ ] Submit the form once in production; confirm the table row, the
      notification, and the acknowledgement.
- [ ] Connect `viispartners.com` as the ACS sender domain and publish its SPF
      and DKIM records, so the acknowledgement is authenticated mail.

Platform:
- [ ] Confirm security headers are live (`curl -I https://viispartners.com`).
- [ ] Add form-delivery monitoring (an alert on `audit.store` or `audit.notify`
      errors in Application Insights).
- [ ] **After this branch merges**, add `.gitattributes` with `* text=auto eol=lf`
      and renormalise, as its own commit. `main` is currently CRLF.
- [ ] Decide whether any privacy-conscious, cookieless analytics is wanted
      (none is installed; adding one requires a CSP update and a note here).

---

## Known limitations

- **Rate limiting is per address behind the SWA proxy.** It relies on
  `x-forwarded-for`; when absent the limit is skipped (and logged) rather than
  shared by everyone.
- **The rate counter is read-then-write.** Two simultaneous requests can both
  count as the same number. Accepted at this volume.
- **Email delivery is fire-and-forget.** The function returns once ACS accepts
  the message; a later delivery failure appears in ACS metrics, not in the
  function log.
- **Service pages** (`/websites`, `/foundations`, `/search`, `/automation`) are
  linked from the method section and do not exist until build step 7.
