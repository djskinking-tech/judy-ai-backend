# JUDY AI — Football Intelligence

JUDY AI is a Cloudflare Worker-backed football match centre. It provides worldwide fixture discovery, live-score views, pre-match half-time (HT) and full-time (FT) correct-score estimates, and a prediction record that is evaluated after results are available.

> **Prediction disclaimer:** score probabilities are estimates, not guarantees. The current V2.1 model is experimental and must not be described as independently validated. The app reports measured results from its saved prediction history.

## Current capabilities

- Worldwide fixture browsing by date.
- Live-score refresh in the browser.
- Two ranked HT and FT correct-score options with estimated probabilities when sufficient data is available.
- Recent-form, venue-split, sample-size and data-quality diagnostics.
- Provider-listed player availability and lineup status when supplied by Sportmonks.
- Saved predictions, pending/completed result tracking and model-performance metrics.
- Device-local preferences for default match date, automatic fixture loading, live refresh and compact cards.
- Scheduled Cloudflare Worker processing every 15 minutes.
- Retry of failed or insufficient-history automatic prediction attempts after a six-hour cooldown.

## Production architecture

- Runtime: Cloudflare Workers.
- Static frontend: `public/`.
- Worker entry point: `worker.js`.
- Production Wrangler config: `wrangler.jsonc`.
- Prediction/result storage: Cloudflare KV binding `JUDY_PREDICTIONS`.
- Primary football data provider: Sportmonks.

## Required Cloudflare configuration

The Worker expects these bindings/secrets to be configured in the Cloudflare Worker environment:

- `SPORTMONKS_API_TOKEN` — Sportmonks API access.
- `JUDY_PREDICTIONS` — KV namespace binding.
- `HIGHLIGHTLY_API_KEY` — optional/secondary provider binding used by diagnostics and any enabled fallback paths.

Never commit API tokens or passwords to this repository.

## GitHub Actions deployment

The production workflow is `.github/workflows/deploy-production.yml`. It runs after relevant changes are pushed to `main`, and can also be started manually.

Add these **repository Actions secrets** under **Settings → Secrets and variables → Actions**:

1. `CLOUDFLARE_API_TOKEN` — a Cloudflare API token authorized to deploy Workers for the correct account.
2. `CLOUDFLARE_ACCOUNT_ID` — the Cloudflare account ID that owns the Worker and KV namespace.

The workflow intentionally stops before deployment if either secret is missing. The token value must only be entered into GitHub's secret form, never into an issue, commit, or chat.

## Health and diagnostics endpoints

The production Worker exposes:

- `/api/diagnostics` — confirms required provider and KV bindings are present (does not reveal secret values).
- `/api/cron-status` — most recent scheduled run, queue progress, retry counts and recent automatic-prediction errors.
- `/api/tracking` — saved prediction counts, measured metrics and recent records.
- `/api/provider-diagnostics` — provider configuration/diagnostics.
- `/api/predictions` — generate or retrieve a fixture prediction; consult the route implementation for the required fixture query parameters.
- `/api/backtest` — paired historical V1/V2.1 comparison. Use one supported mode: `fixtureIds`, `date=YYYY-MM-DD`, or `auto=1&before=YYYY-MM-DD`. Historical provider requests can be rate-limited.

## Local validation

The GitHub Actions validation workflow checks:

- Worker JavaScript syntax using Node.js 22.
- Production Wrangler JSON configuration syntax.

The repository does not currently include a full automated integration-test suite against live Sportmonks or Cloudflare KV services.

## Known limitations / work still required

- Prediction quality is experimental. Existing tracked results are a small sample and must be expanded through transparent, date-stamped evaluation.
- Sportmonks API credentials and Cloudflare account secrets are private account-level settings; repository code cannot create or recover them.
- Production deployment remains blocked until the two GitHub Actions Cloudflare secrets above are configured.
- User accounts, secure sign-in, change-password and email-based password recovery are not yet implemented. The current preferences are stored locally on each device and are not account-synced.
- No downloadable native Android package is currently produced by this repository; the deployed frontend is a responsive web app.

## Safety and privacy

Do not place API tokens, account passwords, recovery codes or other credentials in source files, commits, logs, issues or chat. Rotate any credential that may have been exposed.
