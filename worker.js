const WEBSITE_ORIGIN = "https://judy-ai-backend-live.djskinking-tech.workers.dev";
function scheduledWorkerOrigin(env) {
  return env.JUDY_WORKER_ORIGIN || WEBSITE_ORIGIN;
}
const CACHE_TTL = 900;

function verifiedOpenLigaCorrection(date, homeTeam) {
  const corrections = [
    { date: "2026-11-25", homeTeam: "sabah", awayTeam: "Barcelona" }
  ];
  const normalise = value => String(value || "").toLowerCase().replace(/\b(fc|cf|afc|sc|ac)\b/g, "").replace(/[^a-z0-9]/g, "");
  return corrections.find(row => row.date === String(date || "") &&
    normalise(row.homeTeam) === normalise(homeTeam)) || null;
}

async function sportmonksRequest(env, path, params = {}, options = {}) {
  const apiUrl = new URL("https://api.sportmonks.com/v3/football/" + path);
  for (const [key, value] of Object.entries(params)) apiUrl.searchParams.set(key, value);
  apiUrl.searchParams.sort();

  const cache = caches.default;
  const cacheKey = new Request("https://judy-ai-cache.example/sportmonks/api-v1/" +
    encodeURIComponent(path) + "?" + apiUrl.searchParams.toString());
  const cached = options.bypassCache ? null : await cache.match(cacheKey);
  if (cached) {
    const body = await cached.json();
    if (body && Object.prototype.hasOwnProperty.call(body, "data")) return body.data;
  }

  const cooldownKey = new Request("https://judy-ai-cache.example/sportmonks/cooldown");
  const cooldown = await cache.match(cooldownKey);
  if (cooldown) {
    const info = await cooldown.json();
    const error = new Error("Sportmonks rate limit cooldown is active; retry later.");
    error.status = 429;
    error.retryAfterSeconds = info.retryAfterSeconds || 60;
    error.details = info;
    throw error;
  }

  apiUrl.searchParams.set("api_token", env.SPORTMONKS_API_TOKEN);
  const response = await fetch(apiUrl.toString(), { headers: { "Accept": "application/json" } });
  const raw = await response.text();
  let body;
  try { body = JSON.parse(raw); }
  catch {
    const error = new Error("Sportmonks returned unreadable data (HTTP " + response.status + ").");
    error.status = response.ok ? 502 : response.status;
    error.details = {
      upstreamHttpStatus: response.status,
      contentType: response.headers.get("Content-Type") || null,
      bodyPreview: raw.slice(0, 300)
    };
    throw error;
  }

  if (!response.ok) {
    const error = new Error("Sportmonks request failed (HTTP " + response.status + ").");
    error.status = response.status;
    error.details = body;
    if (response.status === 429) {
      const headerDelay = Number(response.headers.get("Retry-After"));
      const retryAfterSeconds = Number.isFinite(headerDelay) && headerDelay > 0 ? headerDelay : 60;
      error.retryAfterSeconds = retryAfterSeconds;
      await cache.put(cooldownKey, new Response(JSON.stringify({
        retryAfterSeconds,
        message: "A short cooldown prevents repeated requests while Sportmonks rate limits the account."
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=" + retryAfterSeconds } }));
    }
    throw error;
  }

  // Historical fixture and team-history responses are effectively immutable.
  // Cache them for 30 days; keep fixture detail and date listings fresher.
  const ttl = path === "livescores/inplay" ? 15 :
    (path.startsWith("fixtures/between/") || path.startsWith("fixtures/head-to-head/")) ? 2592000 :
    (/^fixtures\/\d+$/.test(path) ? 21600 : 300);
  if (!options.bypassCache) await cache.put(cacheKey, new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=" + ttl }
  }));
  return body.data;
}



function poissonProb(lambda, goals) {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= goals; i++) p *= lambda / i;
  return p;
}

function topScoreOptions(homeLambda, awayLambda) {
  const options = [];
  for (let home = 0; home <= 8; home++) {
    for (let away = 0; away <= 8; away++) {
      options.push({
        score: home + "-" + away,
        probability: poissonProb(homeLambda, home) * poissonProb(awayLambda, away)
      });
    }
  }
  return options.sort((a, b) => b.probability - a.probability).slice(0, 2)
    .map((item, index) => ({
      rank: index + 1,
      score: item.score,
      probability: Number((item.probability * 100).toFixed(2))
    }));
}

function goalsForAgainst(fixture, teamId, period) {
  const scores = Array.isArray(fixture && fixture.scores) ? fixture.scores : [];
  const normalize = value => String(value || "").toUpperCase().replace(/[\s-]+/g, "_");
  const wanted = normalize(period);
  const aliases = wanted === "1ST_HALF" ? new Set(["1ST_HALF", "FIRST_HALF", "HALF_TIME", "HT"]) :
    wanted === "CURRENT" ? new Set(["CURRENT", "FULL_TIME", "FT"]) : new Set([wanted]);
  const periodRows = scores.filter(row => aliases.has(normalize(row && row.description)));
  const teamRow = periodRows.find(row => Number(row && row.participant_id) === Number(teamId));
  if (!teamRow || !teamRow.score || !Number.isFinite(Number(teamRow.score.goals))) return null;
  // Match the opponent by participant ID. Sportmonks score.participant labels
  // are not consistently present in every fixture response.
  const opponentRow = periodRows.find(row =>
    Number(row && row.participant_id) !== Number(teamId) &&
    row && row.score && Number.isFinite(Number(row.score.goals))
  );
  if (!opponentRow) return null;
  return {
    scored: Number(teamRow.score.goals),
    conceded: Number(opponentRow.score.goals)
  };
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function leagueGoalAverage(forms, leagueId, period, kickoff, minimumFixtures = 6) {
  if (leagueId === null || leagueId === undefined) return { average: null, fixtures: 0, used: false };
  const unique = new Map();
  for (const item of forms) {
    if (Number(item.leagueId) !== Number(leagueId) || !item[period] || !item.fixtureId) continue;
    if (!unique.has(String(item.fixtureId))) unique.set(String(item.fixtureId), item);
  }
  let weightedGoals = 0;
  let totalWeight = 0;
  for (const item of unique.values()) {
    const matchDate = new Date(String(item.date || "").replace(" ", "T") + "Z");
    const ageDays = Number.isNaN(matchDate.getTime()) ? 0 :
      Math.max(0, (kickoff.getTime() - matchDate.getTime()) / 86400000);
    const weight = Math.exp(-Math.LN2 * ageDays / 45);
    weightedGoals += (item[period].scored + item[period].conceded) * weight;
    totalWeight += 2 * weight;
  }
  const fixtures = unique.size;
  const avg = totalWeight ? weightedGoals / totalWeight : null;
  const used = fixtures >= minimumFixtures && Number.isFinite(avg) && avg > 0;
  return { average: used ? avg : null, fixtures, used };
}

function leagueAdjustedExpectedGoals(teamAttack, opponentConceded, leagueAverage, baselineExpectedGoals) {
  if (!Number.isFinite(teamAttack) || !Number.isFinite(opponentConceded) ||
      !Number.isFinite(leagueAverage) || leagueAverage <= 0 ||
      !Number.isFinite(baselineExpectedGoals)) return null;
  const attackStrength = teamAttack / leagueAverage;
  const opponentDefensiveWeakness = opponentConceded / leagueAverage;
  const rawAdjusted = Math.max(0.05, Math.min(4.5,
    leagueAverage * attackStrength * opponentDefensiveWeakness));
  // Shrink the noisy league adjustment 75% toward the proven V1 baseline.
  const blended = baselineExpectedGoals + 0.25 * (rawAdjusted - baselineExpectedGoals);
  return Math.max(0.05, Math.min(4.5, blended));
}

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": WEBSITE_ORIGIN,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

function nairobiDateOffset(days = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const date = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day) + days));
  return date.toISOString().slice(0, 10);
}

// Prefer Sportmonks' absolute Unix timestamp. A timezone-scoped starting_at
// can be a local wall-clock value; appending Z to it shifts kick-off by 3 hours.
function fixtureKickoffMs(fixture) {
  if (!fixture || typeof fixture !== "object") return NaN;
  const timestamp = Number(fixture.starting_at_timestamp);
  if (Number.isFinite(timestamp) && timestamp > 0) return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  const raw = String(fixture.starting_at || "").trim();
  if (!raw) return NaN;
  const value = raw.includes("T") ? raw : raw.replace(" ", "T");
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const parsed = Date.parse(hasZone ? value : value + "Z");
  return Number.isFinite(parsed) ? parsed : NaN;
}

function trackingKey(fixtureId) { return "prediction:" + String(fixtureId); }

async function storePrediction(env, result) {
  if (!env.JUDY_PREDICTIONS) return "storage_not_configured";
  const key = trackingKey(result.fixture.id);
  // Freeze the first pre-kickoff prediction for an unbiased performance record.
  // Refreshing a fixture must never overwrite its original prediction.
  const existing = await env.JUDY_PREDICTIONS.get(key);
  if (existing) {
    // Preserve the original pre-kickoff prediction, but enrich older records
    // that were saved before Match Intelligence was introduced.
    try {
      const record = JSON.parse(existing);
      let changed = false;
      if (record && result.teamIntelligence) {
        const oldRows = [record.teamIntelligence && record.teamIntelligence.home, record.teamIntelligence && record.teamIntelligence.away]
          .flatMap(team => Array.isArray(team && team.lastFive) ? team.lastFive : []);
        const newRows = [result.teamIntelligence.home, result.teamIntelligence.away]
          .flatMap(team => Array.isArray(team && team.lastFive) ? team.lastFive : []);
        const oldEnriched = oldRows.filter(row => row && row.opponentName && row.date).length;
        const newEnriched = newRows.filter(row => row && row.opponentName && row.date).length;
        if (!record.teamIntelligence || newEnriched > oldEnriched) {
          record.teamIntelligence = result.teamIntelligence;
          record.teamIntelligenceAddedAt = new Date().toISOString();
          changed = true;
        }
      }
      if (record && !record.playerWatch && result.playerWatch) {
        record.playerWatch = result.playerWatch;
        record.playerWatchAddedAt = new Date().toISOString();
        changed = true;
      }
      if (changed) await env.JUDY_PREDICTIONS.put(key, JSON.stringify(record));
    } catch {}
    return "already_saved";
  }
  const record = {
    fixtureId: result.fixture.id,
    fixture: result.fixture,
    capturedAt: new Date().toISOString(),
    status: "pending",
    predictions: result.predictions,
    baselineV1: result.baselineV1,
    modelDiagnostics: result.modelDiagnostics,
    teamIntelligence: result.teamIntelligence || null,
    playerWatch: result.playerWatch || null,
    dataQuality: result.dataQuality || null,
    sampleSize: result.sampleSize || null,
    confidence: result.confidence || null,
    experimental: result.experimental === true,
    validationStatus: result.validationStatus || null,
    note: result.note || null,
    actual: null,
    evaluation: null,
    lastCheckedAt: null
  };
  await env.JUDY_PREDICTIONS.put(key, JSON.stringify(record));
  return "saved";
}

async function savedPredictionPayload(env, fixtureId) {
  if (!env.JUDY_PREDICTIONS) return null;
  const raw = await env.JUDY_PREDICTIONS.get(trackingKey(fixtureId));
  if (!raw) return null;
  const record = JSON.parse(raw);
  if (!record || !record.predictions || !record.fixture) return null;
  return {
    app: "JUDY AI",
    success: true,
    historical: true,
    fixture: record.fixture,
    predictions: record.predictions,
    baselineV1: record.baselineV1 || null,
    modelDiagnostics: record.modelDiagnostics || null,
    dataQuality: record.dataQuality || null,
    teamIntelligence: record.teamIntelligence || null,
    playerWatch: record.playerWatch || null,
    sampleSize: record.sampleSize || { home: "—", away: "—" },
    confidence: record.confidence || "Recorded pre-kickoff",
    experimental: record.experimental === true,
    validationStatus: record.validationStatus || null,
    note: record.note || "This is the original prediction saved before kick-off.",
    tracking: { saveStatus: "already_saved", recordStatus: record.status || "pending", actual: record.actual || null, evaluation: record.evaluation || null, completedAt: record.completedAt || null }
  };
}

function isFixtureFinished(fixture) {
  const state = fixture && fixture.state ? fixture.state : {};
  const values = [state.state, state.name, state.short_name, state.developer_name]
    .filter(Boolean).map(value => String(value).toLowerCase());
  return values.some(value =>
    value === "ft" || value === "aet" || value === "ft_pen" ||
    value.includes("full time") || value.includes("finished") ||
    value.includes("after extra time") || value.includes("after penalties")
  );
}

function isHalfTimeReached(fixture) {
  const state = fixture && fixture.state ? fixture.state : {};
  const values = [state.state, state.name, state.short_name, state.developer_name]
    .filter(Boolean).map(value => String(value).toLowerCase().replace(/[\\s-]+/g, "_"));
  return values.some(value =>
    value === "ht" || value === "half_time" || value === "halftime" ||
    value === "2h" || value === "2nd_half" || value === "second_half" ||
    value === "ft" || value === "aet" || value === "ft_pen" ||
    value.includes("half_time") || value.includes("second_half") ||
    value.includes("2nd_half") || value.includes("full_time") ||
    value.includes("finished") || value.includes("after_extra_time") ||
    value.includes("after_penalties")
  );
}

function scoreHits(options, actual) {
  if (!Array.isArray(options) || !actual) return { exact: null, topTwo: null };
  return {
    exact: Boolean(options[0] && options[0].score === actual),
    topTwo: options.some(option => option.score === actual)
  };
}

function evaluateTrackedRecord(record, actualFT, actualHT) {
  const v1FT = scoreHits(record.baselineV1 && record.baselineV1.fullTime && record.baselineV1.fullTime.options, actualFT);
  const v2FT = scoreHits(record.predictions && record.predictions.fullTime && record.predictions.fullTime.options, actualFT);
  const v1HT = scoreHits(record.baselineV1 && record.baselineV1.halfTime && record.baselineV1.halfTime.options, actualHT);
  const v2HT = scoreHits(record.predictions && record.predictions.halfTime && record.predictions.halfTime.options, actualHT);
  return {
    v1: { fullTime: v1FT, halfTime: v1HT },
    v2_1: { fullTime: v2FT, halfTime: v2HT }
  };
}

export default {
  async scheduled(controller, env, ctx) {
    const run = {
      app: "JUDY AI",
      status: "running",
      scheduledTime: controller && controller.scheduledTime ? new Date(controller.scheduledTime).toISOString() : null,
      cron: controller && controller.cron ? controller.cron : null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      predictionsScanned: 0,
      dueFixtures: 0,
      fixturesChecked: 0,
      fixturesCompleted: 0,
      fixturesStillPending: 0,
      errors: [],
      rateLimited: false,
      limitReached: false
    };
    let cursor;
    let stop = false;
    try {
      if (!env.SPORTMONKS_API_TOKEN || !env.JUDY_PREDICTIONS) {
        run.status = "configuration_missing";
        run.errors.push("Sportmonks token or JUDY_PREDICTIONS binding is missing.");
        return;
      }
      // Prepare today's remaining fixtures and tomorrow's fixtures in small batches.
      // Each date has its own persistent cursor so alternating half-hour runs can resume safely.
      run.autoPredictionDates = [];
      run.autoPredictionGenerated = 0;
      run.autoPredictionInsufficientHistory = 0;
      run.autoPredictionFailed = 0;
      const autoDateResults = [];
      // Alternate today's and tomorrow's preparation across half-hour runs to keep
      // each scheduled invocation comfortably below Cloudflare's subrequest ceiling.
      const scheduledDateOffset = new Date().getUTCMinutes() < 30 ? 0 : 1;
      // Both provider queues use this same alternating date so tomorrow is prepared before kick-off.
      for (const dayOffset of [scheduledDateOffset]) {
        const targetDate = nairobiDateOffset(dayOffset);
        const batchKey = "autopregen:" + targetDate;
        let batch = await env.JUDY_PREDICTIONS.get(batchKey);
        batch = batch ? JSON.parse(batch) : null;
        // Refresh the fixture list when the queue is empty or fully processed.
        // This catches fixtures published later in the day without resetting
        // progress or reprocessing IDs already present in the queue.
        const queueNeedsRefresh = !batch || !Array.isArray(batch.fixtureIds) ||
          batch.fixtureIds.length === 0 || Number(batch.nextIndex || 0) >= batch.fixtureIds.length;
        if (queueNeedsRefresh) {
          const fixtureIds = [];
          let pageNumber = 1;
          let pageRows = [];
          do {
            pageRows = await sportmonksRequest(env, "fixtures/date/" + targetDate, {
              include: "participants;league;state", per_page: "50", page: String(pageNumber)
            });
            for (const fixture of Array.isArray(pageRows) ? pageRows : []) {
              const kickoff = fixtureKickoffMs(fixture);
              if (fixture.id && Number.isFinite(kickoff) && kickoff > Date.now()) fixtureIds.push(String(fixture.id));
            }
            pageNumber++;
          } while (Array.isArray(pageRows) && pageRows.length === 50 && pageNumber <= 6);
          const discoveredIds = [...new Set(fixtureIds)];
          if (!batch || !Array.isArray(batch.fixtureIds)) {
            batch = {
              date: targetDate,
              createdAt: new Date().toISOString(),
              fixtureIds: discoveredIds,
              nextIndex: 0,
              generated: 0,
              insufficientHistory: 0,
              failed: 0,
              pageLimitReached: pageNumber > 6 && pageRows.length === 50,
              status: discoveredIds.length ? "in_progress" : "no_upcoming_fixtures"
            };
          } else {
            const knownIds = new Set(batch.fixtureIds.map(String));
            const newIds = discoveredIds.filter(id => !knownIds.has(id));
            batch.fixtureIds = [...batch.fixtureIds.map(String), ...newIds];
            batch.nextIndex = Math.min(Number(batch.nextIndex || 0), batch.fixtureIds.length);
            batch.pageLimitReached = pageNumber > 6 && pageRows.length === 50;
            batch.refreshedAt = new Date().toISOString();
            batch.status = batch.nextIndex < batch.fixtureIds.length ? "in_progress" :
              (batch.fixtureIds.length ? "completed" : "no_upcoming_fixtures");
          }
        }

        const generatedBefore = batch.generated;
        const insufficientBefore = batch.insufficientHistory;
        const failedBefore = batch.failed;
        const endIndex = Math.min(batch.nextIndex + 1, batch.fixtureIds.length);
        for (let index = batch.nextIndex; index < endIndex; index++) {
          const fixtureId = batch.fixtureIds[index];
          let retryCurrent = false;
          try {
            const response = await this.fetch(new Request(
              scheduledWorkerOrigin(env) + "/api/predictions?fixtureId=" + encodeURIComponent(fixtureId),
              { method: "GET" }
            ), env, ctx);
            const result = await response.json();
            if (response.status === 429 || (result && result.providerStatus === 429)) {
              retryCurrent = true;
              run.rateLimited = true;
              run.errors.push("Auto prediction batch for " + targetDate + " paused by Sportmonks rate limiting; it will retry next scheduled run.");
            } else if (response.ok && result && result.success === true && result.predictions) {
              if (result.tracking && result.tracking.saveStatus === "already_saved") {
                // An existing pre-kickoff record is preserved and not counted as a new prediction.
              } else {
                batch.generated++;
              }
            } else if (result && result.status === "insufficient_history") {
              batch.insufficientHistory++;
            } else if (response.status === 409) {
              // Fixture has already kicked off; it is safely excluded.
            } else {
              batch.failed++;
              run.errors.push("Auto prediction " + fixtureId + ": " +
                String(result && (result.error || result.message) || "Prediction unavailable").slice(0, 180));
            }
          } catch (error) {
            retryCurrent = error && error.status === 429;
            if (retryCurrent) run.rateLimited = true;
            else {
              batch.failed++;
              run.errors.push("Auto prediction " + fixtureId + ": " +
                String(error && error.message || error).slice(0, 180));
            }
          }
          if (retryCurrent) break;
          batch.nextIndex = index + 1;
        }
        if (batch.nextIndex >= batch.fixtureIds.length) batch.status = "completed";
        else if (batch.status !== "no_upcoming_fixtures") batch.status = "in_progress";
        batch.updatedAt = new Date().toISOString();
        await env.JUDY_PREDICTIONS.put(batchKey, JSON.stringify(batch));

        const generatedThisRun = batch.generated - generatedBefore;
        const insufficientThisRun = batch.insufficientHistory - insufficientBefore;
        const failedThisRun = batch.failed - failedBefore;
        run.autoPredictionGenerated += generatedThisRun;
        run.autoPredictionInsufficientHistory += insufficientThisRun;
        run.autoPredictionFailed += failedThisRun;
        run.autoPredictionDates.push(targetDate);
        autoDateResults.push({
          date: targetDate,
          fixturesFound: batch.fixtureIds.length,
          generatedTotal: batch.generated,
          insufficientHistoryTotal: batch.insufficientHistory,
          failedTotal: batch.failed,
          status: batch.status,
          nextIndex: batch.nextIndex,
          pageLimitReached: Boolean(batch.pageLimitReached)
        });
        if (run.rateLimited) break;
      }
      // Prepare supported OpenLigaDB fallback fixtures automatically as well.
      // OpenFootball/TheSportsDB fixtures are deliberately excluded because the
      // prediction endpoint does not yet have verified fixture-to-history mapping.
      run.openLigaAutoPredictionGenerated = 0;
      run.openLigaAutoPredictionInsufficientHistory = 0;
      run.openLigaAutoPredictionFailed = 0;
      run.openLigaAutoPredictionByDate = [];
      if (scheduledDateOffset === 1) {
      for (const dayOffset of [scheduledDateOffset]) {
        const targetDate = nairobiDateOffset(dayOffset);
        const batchKey = "autopregen-openliga:" + targetDate;
        let batch = await env.JUDY_PREDICTIONS.get(batchKey);
        batch = batch ? JSON.parse(batch) : { date: targetDate, completedIds: [], createdAt: new Date().toISOString() };
        if (!Array.isArray(batch.completedIds)) batch.completedIds = [];
        let fixtures = [];
        try {
          const matchesResponse = await this.fetch(new Request(
            scheduledWorkerOrigin(env) + "/api/matches?date=" + encodeURIComponent(targetDate),
            { method: "GET" }
          ), env, ctx);
          const matchesResult = await matchesResponse.json();
          if (matchesResponse.ok && matchesResult && Array.isArray(matchesResult.matches)) {
            fixtures = matchesResult.matches.filter(item =>
              item && item.fixtureSource === "OpenLigaDB" &&
              /^openligadb:\d+$/.test(String(item.id || "")) &&
              !["Finished", "Cancelled", "Postponed", "Abandoned"].includes(String(item.status || ""))
            );
          } else {
            run.errors.push("OpenLigaDB auto-preparation for " + targetDate + ": fixture list unavailable.");
          }
        } catch (error) {
          run.errors.push("OpenLigaDB auto-preparation for " + targetDate + ": " +
            String(error && error.message || error).slice(0, 180));
        }
        // Keep the queue moving: process a small group per run and avoid
        // retrying an insufficient-history fixture on every scheduled invocation.
        // A six-hour retry window gives later fixtures a turn while allowing
        // history to improve before a previously ineligible match is reconsidered.
        if (!batch.attemptedAt || typeof batch.attemptedAt !== "object") batch.attemptedAt = {};
        const retryWindowMs = 30 * 60 * 1000;
        const nowMs = Date.now();
        const pending = fixtures.filter(item => {
          const id = String(item.id);
          if (batch.completedIds.includes(id)) return false;
          const lastAttempt = Date.parse(batch.attemptedAt[id] || "");
          return !Number.isFinite(lastAttempt) || nowMs - lastAttempt >= retryWindowMs;
        });
        const selected = pending.slice(0, 1);
        let generated = 0;
        let insufficient = 0;
        let failed = 0;
        for (const fixture of selected) {
          const fixtureId = String(fixture.id);
          try {
            const response = await this.fetch(new Request(
              scheduledWorkerOrigin(env) + "/api/predictions?fixtureId=" + encodeURIComponent(fixtureId),
              { method: "GET" }
            ), env, ctx);
            const result = await response.json();
            if (response.status === 429 || (result && result.providerStatus === 429)) {
              run.rateLimited = true;
              run.errors.push("OpenLigaDB auto-preparation paused by rate limiting; it will retry next scheduled run.");
              break;
            }
            batch.attemptedAt[fixtureId] = new Date().toISOString();
            if (response.ok && result && result.success === true && result.predictions) {
              batch.completedIds.push(fixtureId);
              if (!(result.tracking && result.tracking.saveStatus === "already_saved")) generated++;
            } else if (result && result.status === "insufficient_history") {
              insufficient++;
              // Keep this fixture pending; retry after the cooldown window.
            } else {
              failed++;
              run.errors.push("OpenLigaDB prediction " + fixtureId + ": " +
                String(result && (result.error || result.message) || "Prediction unavailable").slice(0, 160));
            }
          } catch (error) {
            if (error && error.status === 429) run.rateLimited = true;
            else {
              batch.attemptedAt[fixtureId] = new Date().toISOString();
              failed++;
              run.errors.push("OpenLigaDB prediction " + fixtureId + ": " +
                String(error && error.message || error).slice(0, 160));
            }
            if (run.rateLimited) break;
          }
        }
        batch.updatedAt = new Date().toISOString();
        batch.completedIds = [...new Set(batch.completedIds)];
        await env.JUDY_PREDICTIONS.put(batchKey, JSON.stringify(batch));
        run.openLigaAutoPredictionGenerated += generated;
        run.openLigaAutoPredictionInsufficientHistory += insufficient;
        run.openLigaAutoPredictionFailed += failed;
        run.openLigaAutoPredictionByDate.push({
          date: targetDate,
          fixturesFound: fixtures.length,
          generatedThisRun: generated,
          insufficientHistoryThisRun: insufficient,
          failedThisRun: failed,
          completedCount: batch.completedIds.length,
          pendingCount: Math.max(0, fixtures.length - batch.completedIds.length)
        });
        if (run.rateLimited) break;
      }
      }
      run.autoPredictionByDate = autoDateResults;
      run.autoPredictionDate = autoDateResults.length ? autoDateResults[autoDateResults.length - 1].date : null;
      run.autoPredictionFixturesFound = autoDateResults.reduce((sum, item) => sum + item.fixturesFound, 0);
      run.autoPredictionStatus = run.rateLimited ? "paused_rate_limited" :
        (autoDateResults.every(item => item.status === "completed" || item.status === "no_upcoming_fixtures")
          ? "completed" : "in_progress");
      run.autoPredictionNextIndex = autoDateResults.reduce((sum, item) => sum + item.nextIndex, 0);
      run.autoPredictionPageLimitReached = autoDateResults.some(item => item.pageLimitReached);
      do {
        const page = await env.JUDY_PREDICTIONS.list({ prefix: "prediction:", limit: 100, cursor });
        // Rotate the one-fixture-per-run check so an in-progress early key cannot
        // starve later due fixtures on every scheduled invocation.
        const trackingKeys = (page.keys || []).slice().sort((a, b) => a.name.localeCompare(b.name));
        const lastCheckedKey = await env.JUDY_PREDICTIONS.get("tracking:lastCheckedKey");
        let trackingStart = lastCheckedKey ? trackingKeys.findIndex(item => item.name > lastCheckedKey) : 0;
        if (trackingStart < 0) trackingStart = 0;
        const orderedTrackingKeys = trackingKeys.slice(trackingStart).concat(trackingKeys.slice(0, trackingStart));
        for (const key of orderedTrackingKeys) {
          if (run.fixturesChecked >= 1) {
            run.limitReached = true;
            stop = true;
            break;
          }
          run.predictionsScanned++;
          try {
            const raw = await env.JUDY_PREDICTIONS.get(key.name);
            if (!raw) continue;
            const record = JSON.parse(raw);
            if (record.status === "completed") continue;
            if (String(record.fixtureId || "").startsWith("openligadb:")) {
              const fallbackKickoffRaw = String(record.fixture && record.fixture.startingAt || "").replace(" ", "T");
              const fallbackKickoff = new Date(/[zZ]|[+-]\\d{2}:\\d{2}$/.test(fallbackKickoffRaw) ? fallbackKickoffRaw : fallbackKickoffRaw + "Z").getTime();
              if (!Number.isFinite(fallbackKickoff) || fallbackKickoff > Date.now()) continue;
              await env.JUDY_PREDICTIONS.put("tracking:lastCheckedKey", key.name);
              const openId = String(record.fixtureId).split(":")[1];
              const openResponse = await fetch("https://api.openligadb.de/getmatchdata/" + openId, { headers: { "Accept": "application/json" } });
              if (!openResponse.ok) {
                run.errors.push("OpenLigaDB fixture " + openId + " lookup failed (HTTP " + openResponse.status + ").");
                run.fixturesStillPending++;
                continue;
              }
              const openMatch = await openResponse.json();
              record.lastCheckedAt = new Date().toISOString();
              const openResults = Array.isArray(openMatch && openMatch.matchResults) ? openMatch.matchResults : [];
              const htRow = openResults.find(row => String(row.resultTypeKind || "").toLowerCase() === "halftime" || Number(row.resultTypeID) === 1 || /half.?time|halbzeit/i.test(String(row.resultName || "")));
              const ftRow = openResults.find(row => String(row.resultTypeKind || "").toLowerCase() === "after90minutes" || Number(row.resultTypeID) === 2 || /full.?time|endergebnis|endstand/i.test(String(row.resultName || "")));
              const actualHT = htRow && Number.isFinite(Number(htRow.pointsTeam1)) && Number.isFinite(Number(htRow.pointsTeam2)) ? Number(htRow.pointsTeam1) + "-" + Number(htRow.pointsTeam2) : null;
              const actualFT = ftRow && Number.isFinite(Number(ftRow.pointsTeam1)) && Number.isFinite(Number(ftRow.pointsTeam2)) ? Number(ftRow.pointsTeam1) + "-" + Number(ftRow.pointsTeam2) : null;
              record.actual = record.actual || { fullTime: null, halfTime: null };
              if (actualHT) {
                record.actual.halfTime = actualHT;
                record.evaluation = evaluateTrackedRecord(record, record.actual.fullTime || null, actualHT);
              }
              if (openMatch && openMatch.matchIsFinished && actualFT) {
                record.status = "completed";
                record.completedAt = new Date().toISOString();
                record.actual = { fullTime: actualFT, halfTime: actualHT || record.actual.halfTime || null };
                record.evaluation = evaluateTrackedRecord(record, actualFT, record.actual.halfTime);
                run.fixturesCompleted++;
              } else {
                run.fixturesStillPending++;
              }
              await env.JUDY_PREDICTIONS.put(key.name, JSON.stringify(record));
              run.fixturesChecked++;
              continue;
            }
            const kickoffRaw = String(record.fixture && record.fixture.startingAt || "").replace(" ", "T");
            const kickoffTime = new Date(/[zZ]|[+-]\\d{2}:\\d{2}$/.test(kickoffRaw) ? kickoffRaw : kickoffRaw + "Z").getTime();
            if (!Number.isFinite(kickoffTime) || kickoffTime > Date.now()) continue;
            run.dueFixtures++;
            await env.JUDY_PREDICTIONS.put("tracking:lastCheckedKey", key.name);
            const fixture = await sportmonksRequest(env, "fixtures/" + record.fixtureId, {
              include: "participants;scores;state;league"
            }, { bypassCache: true });
            run.fixturesChecked++;
            record.lastCheckedAt = new Date().toISOString();
            const participants = Array.isArray(fixture.participants) ? fixture.participants : [];
            const home = participants.find(p => p.meta && p.meta.location === "home");
            const away = participants.find(p => p.meta && p.meta.location === "away");
            if (!home || !away) {
              run.fixturesStillPending++;
              run.errors.push("Fixture " + record.fixtureId + ": home/away participants missing.");
              await env.JUDY_PREDICTIONS.put(key.name, JSON.stringify(record));
              continue;
            }

            // Capture and evaluate the half-time score as soon as Sportmonks publishes it.
            const homeHT = goalsForAgainst(fixture, home.id, "1ST_HALF");
            const awayHT = goalsForAgainst(fixture, away.id, "1ST_HALF");
            const actualHT = homeHT && awayHT ? homeHT.scored + "-" + awayHT.scored : null;
            record.actual = record.actual || { fullTime: null, halfTime: null };
            // Keep a compact, token-free trace so a missing provider score can be diagnosed.
            record.scoreDiagnostics = {
              checkedAt: new Date().toISOString(),
              state: fixture.state ? {
                state: fixture.state.state || null,
                name: fixture.state.name || null,
                short_name: fixture.state.short_name || null,
                developer_name: fixture.state.developer_name || null
              } : null,
              scoreRows: (Array.isArray(fixture.scores) ? fixture.scores : []).map(row => ({
                description: row.description || null,
                participant_id: row.participant_id || null,
                goals: row.score && row.score.goals !== undefined ? row.score.goals : null
              }))
            };
            const halfTimeReached = isHalfTimeReached(fixture);
            if (!halfTimeReached && record.actual.halfTime) {
              // Sportmonks can expose a live first-half score under 1ST_HALF.
              // Do not treat it as the official half-time result before the break.
              record.actual.halfTime = null;
              record.halfTimeCheckedAt = null;
              record.evaluation = evaluateTrackedRecord(record, record.actual.fullTime || null, null);
            }
            if (actualHT && halfTimeReached) {
              const isNewHT = record.actual.halfTime !== actualHT;
              record.actual.halfTime = actualHT;
              record.halfTimeCheckedAt = record.halfTimeCheckedAt || new Date().toISOString();
              // Recalculate on every check so a previously stored score cannot remain unevaluated.
              record.evaluation = evaluateTrackedRecord(record, record.actual.fullTime || null, actualHT);
              if (isNewHT) run.fixturesHalfTimeEvaluated = (run.fixturesHalfTimeEvaluated || 0) + 1;
            }

            if (!isFixtureFinished(fixture)) {
              run.fixturesStillPending++;
              await env.JUDY_PREDICTIONS.put(key.name, JSON.stringify(record));
              continue;
            }

            const homeFT = goalsForAgainst(fixture, home.id, "CURRENT");
            const awayFT = goalsForAgainst(fixture, away.id, "CURRENT");
            if (!homeFT || !awayFT) {
              run.fixturesStillPending++;
              run.errors.push("Fixture " + record.fixtureId + ": full-time scores unavailable.");
              await env.JUDY_PREDICTIONS.put(key.name, JSON.stringify(record));
              continue;
            }
            const actualFT = homeFT.scored + "-" + awayFT.scored;
            record.status = "completed";
            record.completedAt = new Date().toISOString();
            record.actual = { fullTime: actualFT, halfTime: actualHT || record.actual.halfTime || null };
            record.evaluation = evaluateTrackedRecord(record, actualFT, record.actual.halfTime);
            await env.JUDY_PREDICTIONS.put(key.name, JSON.stringify(record));
            run.fixturesCompleted++;
          } catch (error) {
            if (error && error.status === 429) {
              run.rateLimited = true;
              run.errors.push("Sportmonks rate limit reached; remaining fixtures will retry next run.");
              stop = true;
              break;
            }
            run.errors.push("Fixture " + key.name + ": " + String(error && error.message || error).slice(0, 240));
          }
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor && !stop);
      if (run.status === "running") run.status = run.errors.length ? "completed_with_errors" : "success";
    } catch (error) {
      run.status = "failed";
      run.errors.push(String(error && error.message || error).slice(0, 300));
    } finally {
      run.finishedAt = new Date().toISOString();
      if (env.JUDY_PREDICTIONS) {
        try {
          await env.JUDY_PREDICTIONS.put("cron:latest", JSON.stringify(run));
        } catch (error) {
          console.error("JUDY AI cron diagnostic write failed:", error && error.message || error);
        }
      }
      console.log("JUDY AI cron run:", JSON.stringify(run));
    }
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": WEBSITE_ORIGIN,
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (url.pathname === "/api/cron-status") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.JUDY_PREDICTIONS) return reply({
        app: "JUDY AI", success: false, error: "Prediction storage is not configured"
      }, 503);
      try {
        const raw = await env.JUDY_PREDICTIONS.get("cron:latest");
        return reply({
          app: "JUDY AI",
          success: true,
          mode: "cron_diagnostics",
          message: raw ? "Latest scheduled-run diagnostic found." : "No scheduled-run diagnostic has been recorded yet. Wait for the next hourly trigger.",
          latestRun: raw ? JSON.parse(raw) : null
        });
      } catch (error) {
        return reply({ app: "JUDY AI", success: false, error: "Could not read Cron diagnostics", details: error.message }, 500);
      }
    }

    if (url.pathname === "/api/diagnostics") {
      return reply({
        app: "JUDY AI",
        success: true,
        buildVersion: "preview-tracking-round-robin-2026-11-26-06",
        sportmonksTokenConfigured: Boolean(env.SPORTMONKS_API_TOKEN),
        predictionStorageConfigured: Boolean(env.JUDY_PREDICTIONS),
        availableBindingNames: Object.keys(env)
      });
    }


    if (url.pathname === "/api/head-to-head") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      const fixtureId = url.searchParams.get("fixtureId") || "";
      if (/^openligadb:\d+$/.test(fixtureId)) {
        try {
          const matchId = fixtureId.split(":")[1];
          const fixtureResponse = await fetch("https://api.openligadb.de/getmatchdata/" + matchId, { headers: { "Accept": "application/json" } });
          if (!fixtureResponse.ok) return reply({ app: "JUDY AI", success: false, error: "OpenLigaDB fixture lookup failed.", providerStatus: fixtureResponse.status }, 502);
          const target = await fixtureResponse.json();
          if (!target || !target.team1 || !target.team2) return reply({ app: "JUDY AI", success: false, error: "Fixture team details are unavailable for head-to-head history." }, 404);
          const requestedHome = url.searchParams.get("homeTeam") || "";
          const requestedAway = url.searchParams.get("awayTeam") || "";
          const normalizeTeam = value => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          if ((requestedHome && normalizeTeam(requestedHome) !== normalizeTeam(target.team1.teamName)) ||
              (requestedAway && normalizeTeam(requestedAway) !== normalizeTeam(target.team2.teamName))) {
            return reply({
              app: "JUDY AI", success: false,
              error: "The fallback fixture source lists different teams from the corrected match card. JUDY has withheld head-to-head data to avoid comparing the wrong clubs."
            }, 409);
          }
          const cache = caches.default;
          async function teamHistory(teamName) {
            const key = new Request("https://judy-ai-cache.example/openligadb/team-history/v1/" + encodeURIComponent(String(teamName || "").trim().toLowerCase()));
            const cached = await cache.match(key);
            if (cached) { const body = await cached.json(); return Array.isArray(body) ? body : []; }
            const response = await fetch("https://api.openligadb.de/getmatchesbyteam/" + encodeURIComponent(teamName) + "/20/0", { headers: { "Accept": "application/json" } });
            if (!response.ok) throw new Error("OpenLigaDB team-history request failed (HTTP " + response.status + ").");
            const rows = await response.json();
            await cache.put(key, new Response(JSON.stringify(Array.isArray(rows) ? rows : []), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" } }));
            return Array.isArray(rows) ? rows : [];
          }
          function finalScore(match) {
            const results = Array.isArray(match.matchResults) ? match.matchResults : [];
            const row = results.find(item => {
              const kind = String(item.resultTypeKind || "").toLowerCase(), name = String(item.resultName || "").toLowerCase();
              return kind === "after90minutes" || Number(item.resultTypeID) === 2 || /full.?time|endergebnis|endstand/.test(name);
            });
            if (!row || !Number.isFinite(Number(row.pointsTeam1)) || !Number.isFinite(Number(row.pointsTeam2))) return null;
            return { home: Number(row.pointsTeam1), away: Number(row.pointsTeam2) };
          }
          const [homeRows, awayRows] = await Promise.all([teamHistory(target.team1.teamName), teamHistory(target.team2.teamName)]);
          const awayIds = new Set(awayRows.map(row => Number(row.matchID)));
          const meetings = homeRows.filter(row => row && Number(row.matchID) !== Number(target.matchID) && row.matchIsFinished && awayIds.has(Number(row.matchID)))
            .map(row => {
              const score = finalScore(row);
              if (!score) return null;
              const homeId = Number(row.team1 && row.team1.teamId);
              return {
                id: row.matchID, date: row.matchDateTimeUTC || row.matchDateTime || null,
                competition: row.leagueName || row.leagueShortcut || null,
                homeTeam: row.team1 && row.team1.teamName || "Home",
                awayTeam: row.team2 && row.team2.teamName || "Away",
                homeGoals: score.home, awayGoals: score.away,
                homeTeamPerspective: homeId === Number(target.team1.teamId) ? "home" : "away"
              };
            }).filter(Boolean).sort((a,b) => String(b.date).localeCompare(String(a.date))).slice(0,10);
          const summary = { played: meetings.length, homeTeamWins: 0, draws: 0, awayTeamWins: 0, homeTeamGoals: 0, awayTeamGoals: 0, bothTeamsScored: 0, over25: 0 };
          meetings.forEach(match => {
            const hg = match.homeTeamPerspective === "home" ? match.homeGoals : match.awayGoals;
            const ag = match.homeTeamPerspective === "home" ? match.awayGoals : match.homeGoals;
            summary.homeTeamGoals += hg; summary.awayTeamGoals += ag;
            if (hg > ag) summary.homeTeamWins++; else if (hg < ag) summary.awayTeamWins++; else summary.draws++;
            if (hg > 0 && ag > 0) summary.bothTeamsScored++;
            if (hg + ag > 2) summary.over25++;
          });
          return reply({
            app: "JUDY AI", success: true, mode: "head_to_head",
            fixture: { id: fixtureId, homeTeam: target.team1.teamName, awayTeam: target.team2.teamName },
            summary,
            rates: {
              bothTeamsScored: summary.played ? Math.round(summary.bothTeamsScored / summary.played * 100) : null,
              over25: summary.played ? Math.round(summary.over25 / summary.played * 100) : null,
              averageGoals: summary.played ? Number(((summary.homeTeamGoals + summary.awayTeamGoals) / summary.played).toFixed(2)) : null
            },
            meetings, source: "OpenLigaDB",
            note: "Historical meetings are context, not a guarantee. Only shared completed fixtures with verified full-time scores are counted."
          });
        } catch (error) {
          return reply({ app: "JUDY AI", success: false, error: "Could not load verified OpenLigaDB head-to-head history.", details: error.message || null }, 502);
        }
      }
      if (!env.SPORTMONKS_API_TOKEN) return reply({ app: "JUDY AI", success: false, error: "Sportmonks API token is not configured" }, 500);
      if (!/^\d+$/.test(fixtureId)) return reply({ app: "JUDY AI", success: false, error: "A valid fixtureId is required for head-to-head history." }, 400);
      try {
        const fixtureRows = await sportmonksRequest(env, "fixtures/" + fixtureId, { include: "participants" });
        const fixture = Array.isArray(fixtureRows) ? fixtureRows[0] : fixtureRows;
        const participants = fixture && Array.isArray(fixture.participants) ? fixture.participants : [];
        const home = participants.find(item => item.meta && item.meta.location === "home");
        const away = participants.find(item => item.meta && item.meta.location === "away");
        if (!home || !away || !home.id || !away.id) return reply({ app: "JUDY AI", success: false, error: "Team IDs were not supplied for this fixture; head-to-head history cannot be verified." }, 422);
        const historicalRows = await sportmonksRequest(env, "fixtures/head-to-head/" + encodeURIComponent(home.id) + "/" + encodeURIComponent(away.id), {
          include: "participants;scores;state;league", per_page: "10", page: "1"
        });
        const rows = Array.isArray(historicalRows) ? historicalRows : [];
        const completed = rows.filter(match => {
          const state = match.state || {};
          const label = String(state.short_name || state.state || state.name || "").toLowerCase();
          return ["ft", "aet", "pen", "finished", "ended", "after extra time", "after penalties"].some(term => label === term || label.includes(term));
        }).slice(0, 10);
        function scoreFor(match, teamId) {
          const scores = Array.isArray(match.scores) ? match.scores : [];
          const teamRows = scores.filter(row => Number(row.participant_id) === Number(teamId) && row.score && row.score.goals != null);
          if (!teamRows.length) return null;
          const finalRow = teamRows.find(row => ["CURRENT", "FULL_TIME", "FT"].includes(String(row.description || "").toUpperCase().replace(/[\\s-]+/g, "_")));
          return Number((finalRow || teamRows[teamRows.length - 1]).score.goals);
        }
        const meetings = completed.map(match => {
          const teams = Array.isArray(match.participants) ? match.participants : [];
          const matchHome = teams.find(item => item.meta && item.meta.location === "home");
          const matchAway = teams.find(item => item.meta && item.meta.location === "away");
          const homeId = matchHome && matchHome.id, awayId = matchAway && matchAway.id;
          const homeGoals = homeId == null ? null : scoreFor(match, homeId);
          const awayGoals = awayId == null ? null : scoreFor(match, awayId);
          if (homeGoals == null || awayGoals == null) return null;
          return {
            id: match.id, date: match.starting_at || null,
            competition: match.league && match.league.name || null,
            homeTeam: matchHome && matchHome.name || "Home",
            awayTeam: matchAway && matchAway.name || "Away",
            homeGoals, awayGoals,
            homeTeamPerspective: Number(homeId) === Number(home.id) ? "home" : "away"
          };
        }).filter(Boolean);
        const summary = { played: meetings.length, homeTeamWins: 0, draws: 0, awayTeamWins: 0, homeTeamGoals: 0, awayTeamGoals: 0, bothTeamsScored: 0, over25: 0 };
        meetings.forEach(match => {
          const hg = match.homeTeamPerspective === "home" ? match.homeGoals : match.awayGoals;
          const ag = match.homeTeamPerspective === "home" ? match.awayGoals : match.homeGoals;
          summary.homeTeamGoals += hg; summary.awayTeamGoals += ag;
          if (hg > ag) summary.homeTeamWins++; else if (hg < ag) summary.awayTeamWins++; else summary.draws++;
          if (hg > 0 && ag > 0) summary.bothTeamsScored++;
          if (hg + ag > 2) summary.over25++;
        });
        return reply({
          app: "JUDY AI", success: true, mode: "head_to_head",
          fixture: { id: fixtureId, homeTeam: home.name || "Home", awayTeam: away.name || "Away" },
          summary,
          rates: {
            bothTeamsScored: summary.played ? Math.round(summary.bothTeamsScored / summary.played * 100) : null,
            over25: summary.played ? Math.round(summary.over25 / summary.played * 100) : null,
            averageGoals: summary.played ? Number(((summary.homeTeamGoals + summary.awayTeamGoals) / summary.played).toFixed(2)) : null
          },
          meetings,
          source: "Sportmonks",
          note: "Historical meetings are context, not a guarantee of the next result. Only completed matches with verified scores are counted."
        });
      } catch (error) {
        return reply({
          app: "JUDY AI", success: false,
          error: error && error.status === 429 ? "Head-to-head history is temporarily rate-limited. Please retry shortly." : "Could not load verified head-to-head history.",
          providerStatus: error && error.status || null,
          retryAfterSeconds: error && error.retryAfterSeconds || null
        }, error && error.status === 429 ? 429 : 502);
      }
    }

    if (url.pathname === "/api/live-scores") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.SPORTMONKS_API_TOKEN) return reply({ app: "JUDY AI", success: false, error: "Sportmonks API token is not configured" }, 500);
      const liveCache = caches.default;
      const liveCacheKey = new Request("https://judy-ai-cache.example/live-scores/v1");
      const cachedLive = await liveCache.match(liveCacheKey);
      if (cachedLive) return new Response(cachedLive.body, { status: cachedLive.status, headers: cachedLive.headers });
      try {
        const fixtures = await sportmonksRequest(env, "livescores/inplay", {
          include: "participants;scores;state;events"
        });
        const payload = {
          app: "JUDY AI",
          success: true,
          mode: "live_scores",
          updatedAt: new Date().toISOString(),
          matches: Array.isArray(fixtures) ? fixtures : []
        };
        const response = new Response(JSON.stringify(payload), {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=15" }
        });
        await liveCache.put(liveCacheKey, response.clone());
        return reply(payload);
      } catch (error) {
        return reply({
          app: "JUDY AI", success: false,
          error: error && error.status === 429 ? "Live scores are temporarily rate-limited. Please retry shortly." : "Could not load live scores.",
          providerStatus: error && error.status || null,
          retryAfterSeconds: error && error.retryAfterSeconds || null
        }, error && error.status === 429 ? 429 : 502);
      }
    }

    if (url.pathname === "/api/odds") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.SPORTMONKS_API_TOKEN) return reply({ app: "JUDY AI", success: false, error: "Sportmonks API token is not configured" }, 500);
      const fixtureId = url.searchParams.get("fixtureId");
      if (!fixtureId || !/\d+$/.test(fixtureId)) return reply({ error: "A valid fixtureId is required" }, 400);
      try {
        // Sportmonks documents both the dedicated pre-match odds endpoint and
        // odds as a fixture include. Try the dedicated feed first, then fallback.
        let source = "pre_match_odds_endpoint";
        let rows = await sportmonksRequest(env, "odds/pre-match/fixtures/" + fixtureId, {
          include: "market;bookmaker"
        });
        const extractRows = value => {
          if (Array.isArray(value)) return value;
          if (value && Array.isArray(value.data)) return value.data;
          if (value && value.odds) return extractRows(value.odds);
          if (value && value.data && value.data.odds) return extractRows(value.data.odds);
          return [];
        };
        rows = extractRows(rows);
        if (!rows.length) {
          try {
            const fixture = await sportmonksRequest(env, "fixtures/" + fixtureId, { include: "odds" });
            const fixtureRow = Array.isArray(fixture) ? fixture[0] : fixture;
            const fallbackRows = extractRows(fixtureRow);
            if (fallbackRows.length) {
              rows = fallbackRows;
              source = "fixture_odds_include";
            }
          } catch (fallbackError) {
            // Keep the original endpoint response; a fallback failure should
            // not hide valid information that the primary feed returned.
          }
        }
        const odds = rows.map(row => {
          const market = row.market && row.market.data ? row.market.data : row.market;
          const bookmaker = row.bookmaker && row.bookmaker.data ? row.bookmaker.data : row.bookmaker;
          return {
            fixtureId: row.fixture_id || fixtureId,
            marketId: row.market_id,
            market: row.market_description || market && (market.name || market.description) || "",
            bookmaker: bookmaker && (bookmaker.name || bookmaker.title) || (row.bookmaker_id ? "Bookmaker " + row.bookmaker_id : "Bookmaker"),
            bookmakerId: row.bookmaker_id,
            label: row.label || row.name || row.original_label || "",
            value: row.value,
            total: row.total,
            handicap: row.handicap,
            updatedAt: row.latest_bookmaker_update || row.updated_at || null,
            stopped: row.stopped === true || row.stopped === 1 || row.stopped === "true"
          };
        }).filter(row => row.value != null && Number.isFinite(Number(row.value)) && Number(row.value) > 1 && !row.stopped);
        const updatedAt = odds.map(row => row.updatedAt).filter(Boolean).sort().slice(-1)[0] || null;
        return reply({
          app: "JUDY AI", success: true, mode: "pre_match_odds", fixtureId,
          odds, updatedAt, count: odds.length, source,
          message: odds.length ? "Real bookmaker odds loaded." :
            "Sportmonks returned no pre-match odds for this fixture. This can mean odds are not supplied for this match or the account does not include the odds feed."
        });
      } catch (error) {
        return reply({
          app: "JUDY AI", success: false,
          error: error && error.status === 403 ? "Sportmonks denied access to the bookmaker odds feed. The odds feature must be included in the Sportmonks subscription." :
            error && error.status === 429 ? "Odds are temporarily rate-limited. Please try again shortly." :
            "Could not load bookmaker odds from Sportmonks.",
          providerStatus: error && error.status || null,
          providerMessage: error && error.details && (error.details.message || error.details.error) || null,
          retryAfterSeconds: error && error.retryAfterSeconds || null
        }, error && error.status === 429 ? 429 : error && error.status === 403 ? 403 : 502);
      }
    }

    if (url.pathname === "/api/tracking") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.JUDY_PREDICTIONS) return reply({
        app: "JUDY AI", success: false, error: "Prediction storage is not configured",
        requiredBinding: "JUDY_PREDICTIONS"
      }, 503);
      try {
        const records = [];
        let cursor;
        do {
          const page = await env.JUDY_PREDICTIONS.list({ prefix: "prediction:", limit: 100, cursor });
          for (const key of page.keys || []) {
            const raw = await env.JUDY_PREDICTIONS.get(key.name);
            if (raw) records.push(JSON.parse(raw));
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        records.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
        const completed = records.filter(record => record.status === "completed");
        const metric = (model, period, hitType) => {
          const rows = completed.filter(record => record.evaluation && record.evaluation[model] &&
            record.evaluation[model][period] && record.evaluation[model][period][hitType] !== null);
          const hits = rows.filter(record => record.evaluation[model][period][hitType] === true).length;
          return { hits, total: rows.length, accuracyPercent: rows.length ? Number((hits / rows.length * 100).toFixed(2)) : null };
        };
        return reply({
          app: "JUDY AI", success: true, mode: "prediction_tracking",
          totalPredictions: records.length, pendingPredictions: records.length - completed.length,
          completedPredictions: completed.length,
          metrics: {
            v1: {
              fullTimeExact: metric("v1", "fullTime", "exact"),
              fullTimeTopTwo: metric("v1", "fullTime", "topTwo"),
              halfTimeExact: metric("v1", "halfTime", "exact"),
              halfTimeTopTwo: metric("v1", "halfTime", "topTwo")
            },
            v2_1: {
              fullTimeExact: metric("v2_1", "fullTime", "exact"),
              fullTimeTopTwo: metric("v2_1", "fullTime", "topTwo"),
              halfTimeExact: metric("v2_1", "halfTime", "exact"),
              halfTimeTopTwo: metric("v2_1", "halfTime", "topTwo")
            }
          },
          records
        });
      } catch (error) {
        return reply({ app: "JUDY AI", success: false, error: "Could not read prediction tracking data", details: error.message }, 500);
      }
    }

    if (url.pathname === "/api/backtest") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.SPORTMONKS_API_TOKEN) return reply({ error: "Sportmonks API token is not configured" }, 500);

      let rawIds = (url.searchParams.get("fixtureIds") || "").split(",").map(v => v.trim()).filter(Boolean);
      const dateParam = url.searchParams.get("date");
      const autoMode = url.searchParams.get("auto") === "1";
      const beforeParam = url.searchParams.get("before") || dateParam;
      const lookbackDays = Math.max(1, Math.min(100, Number(url.searchParams.get("lookbackDays") || 30)));
      const limit = Math.max(1, Math.min(5, Number(url.searchParams.get("limit") || 5)));
      const excludedFixtureIds = new Set((url.searchParams.get("excludeFixtureIds") || "")
        .split(",").map(value => value.trim()).filter(value => /^[0-9]+$/.test(value)));
      if (rawIds.length && (dateParam || autoMode || url.searchParams.has("before") || rawIds.length > 5 || rawIds.some(id => !/^[0-9]+$/.test(id)))) {
        return reply({ error: "Use either fixtureIds, date, or auto historical search—not more than one mode." }, 400);
      }
      if (autoMode && (!beforeParam || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(beforeParam))) {
        return reply({ error: "Automatic search requires before=YYYY-MM-DD." }, 400);
      }
      if (!rawIds.length && !autoMode && (!dateParam || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(dateParam))) {
        return reply({ error: "Provide fixtureIds, a past date, or auto=1 with before=YYYY-MM-DD." }, 400);
      }

      async function sportmonks(path, params = {}) {
        return sportmonksRequest(env, path, params);
      }

      function weightedAverage(values, weights) {
        const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
        return totalWeight ? values.reduce((sum, value, index) => sum + value * weights[index], 0) / totalWeight : null;
      }

      function periodAverages(form, key, preferredVenue, kickoff) {
        const venueRows = form.filter(item => item.venue === preferredVenue && item[key]);
        const useVenueSplit = venueRows.length >= 3;
        const selected = useVenueSplit ? venueRows : form.filter(item => item[key]);
        const rows = selected.map(item => {
          const matchDate = new Date(String(item.date || "").replace(" ", "T") + "Z");
          const ageDays = Number.isNaN(matchDate.getTime()) ? 0 :
            Math.max(0, (kickoff.getTime() - matchDate.getTime()) / 86400000);
          return { stats: item[key], weight: Math.exp(-Math.LN2 * ageDays / 45) };
        });
        const weights = rows.map(row => row.weight);
        return {
          scored: weightedAverage(rows.map(row => row.stats.scored), weights),
          conceded: weightedAverage(rows.map(row => row.stats.conceded), weights),
          venueMatches: venueRows.length,
          venueSplitUsed: useVenueSplit
        };
      }

      // V2.2 experimental estimator: use up to 15 prior matches and shrink
      // small venue-only samples toward each team's all-venue baseline.
      // The four-match prior prevents one or two home/away results dominating.
      function periodAveragesV22(form, key, preferredVenue, kickoff) {
        const allRows = form.filter(item => item[key]);
        const venueRows = allRows.filter(item => item.venue === preferredVenue);
        const weightedStats = rows => {
          let scoredTotal = 0, concededTotal = 0, weightTotal = 0;
          for (const item of rows) {
            const matchDate = new Date(String(item.date || "").replace(" ", "T") + "Z");
            const ageDays = Number.isNaN(matchDate.getTime()) ? 0 :
              Math.max(0, (kickoff.getTime() - matchDate.getTime()) / 86400000);
            const weight = Math.exp(-Math.LN2 * ageDays / 45);
            scoredTotal += item[key].scored * weight;
            concededTotal += item[key].conceded * weight;
            weightTotal += weight;
          }
          return {
            scored: weightTotal ? scoredTotal / weightTotal : null,
            conceded: weightTotal ? concededTotal / weightTotal : null
          };
        };
        const all = weightedStats(allRows);
        const venue = weightedStats(venueRows);
        const venueWeight = venueRows.length / (venueRows.length + 4);
        const blend = (venueValue, allValue) => venueValue === null ? allValue :
          allValue === null ? venueValue : venueValue * venueWeight + allValue * (1 - venueWeight);
        return {
          scored: blend(venue.scored, all.scored),
          conceded: blend(venue.conceded, all.conceded),
          matches: allRows.length,
          venueMatches: venueRows.length,
          venueShrinkageWeight: Number(venueWeight.toFixed(3)),
          venueSplitUsed: venueRows.length > 0
        };
      }

      function scoreText(home, away) {
        return home && away ? home.scored + "-" + away.scored : null;
      }

      const tested = [];
      let searchSummary = null;
      try {
        if (!rawIds.length && autoMode) {
          const end = new Date(beforeParam + "T23:59:59Z");
          const start = new Date(end.getTime() - (lookbackDays - 1) * 86400000).toISOString().slice(0, 10);
          // Page through the historical date-range results instead of relying
          // on page 1 only. Some date windows return sparse or unrelated fixtures
          // on the first page, causing false "no eligible fixtures" responses.
          const rangeFixtures = [];
          let rangePage = 1;
          let rangePageRows = [];
          const maxRangePages = 5;
          do {
            rangePageRows = await sportmonks("fixtures/between/" + start + "/" + beforeParam, {
              include: "participants;league;scores;state", per_page: "50", order: "desc", page: String(rangePage)
            });
            if (Array.isArray(rangePageRows)) rangeFixtures.push(...rangePageRows);
            rangePage++;
          } while (Array.isArray(rangePageRows) && rangePageRows.length === 50 && rangePage <= maxRangePages);
          const uniqueRangeFixtures = [...new Map(rangeFixtures.filter(f => f && f.id).map(f => [String(f.id), f])).values()];
          const finished = uniqueRangeFixtures.filter(f => {
            if (excludedFixtureIds.has(String(f.id))) return false;
            const stateName = f.state && String(f.state.name || "").toLowerCase();
            const kickoffTime = fixtureKickoffMs(f);
            const hasFullTimeScore = Array.isArray(f.scores) && f.scores.some(score =>
              (score.description === "CURRENT" || score.description === "2ND_HALF") &&
              score.score && score.score.goals !== null && score.score.goals !== undefined &&
              Number.isFinite(Number(score.score.goals))
            );
            return hasFullTimeScore && Number.isFinite(kickoffTime) &&
              kickoffTime <= end.getTime() &&
              !["not started", "ns", "live", "in play", "1st half", "2nd half", "half-time"].includes(stateName);
          }).sort((a, b) =>
            fixtureKickoffMs(b) -
            fixtureKickoffMs(a)
          );
          rawIds = finished.slice(0, limit).map(f => String(f.id));
          searchSummary = {
            mode: "automatic_date_range",
            from: start,
            through: beforeParam,
            lookbackDays,
            eligibleFixturesFoundAcrossPages: finished.length,
            pagesFetched: Math.min(rangePage - 1, maxRangePages),
            pageLimitReached: rangePage > maxRangePages && Array.isArray(rangePageRows) && rangePageRows.length === 50,
            selectedFixtures: rawIds.length,
            excludedFixtureIdsApplied: excludedFixtureIds.size,
            note: "Searches up to 5 Sportmonks date-range pages (250 fixtures maximum), excludes previously tested fixture IDs when supplied, then backtests the most recent eligible completed fixtures."
          };
        } else if (!rawIds.length) {
          const dayFixtures = await sportmonks("fixtures/date/" + dateParam, {
            include: "participants;league;scores;state", per_page: "50"
          });
          const finished = (Array.isArray(dayFixtures) ? dayFixtures : []).filter(f => {
            const stateName = f.state && String(f.state.name || "").toLowerCase();
            const ft = Array.isArray(f.scores) && f.scores.some(score =>
              (score.description === "CURRENT" || score.description === "2ND_HALF") &&
              score.score && score.score.goals !== null && score.score.goals !== undefined &&
              Number.isFinite(Number(score.score.goals))
            );
            return ft && !["not started", "ns", "live", "in play", "1st half", "2nd half", "half-time"].includes(stateName);
          });
          rawIds = finished.slice(0, limit).map(f => String(f.id));
        }
        if (!rawIds.length) {
          return reply({
            app: "JUDY AI", success: true, mode: "historical_backtest",
            warning: autoMode
              ? "No completed fixtures with full-time score data were found in the requested historical date range."
              : "No completed fixtures with full-time score data were found for this date.",
            search: searchSummary,
            requestedFixtures: 0, testedFixtures: 0, skippedFixtures: [],
            metrics: { fullTimeExactScoreHits: 0, fullTimeExactScoreAccuracyPercent: null,
              fullTimeTopTwoHits: 0, fullTimeTopTwoAccuracyPercent: null,
              halfTimeFixturesWithResults: 0, halfTimeExactScoreHits: 0,
              halfTimeExactScoreAccuracyPercent: null, halfTimeTopTwoHits: 0,
              halfTimeTopTwoAccuracyPercent: null }, results: []
          });
        }
        for (const fixtureId of rawIds) {
          const target = await sportmonks("fixtures/" + fixtureId, {
            include: "participants;league;scores;state"
          });
          if (!target || !Array.isArray(target.participants)) {
            tested.push({ fixtureId, status: "fixture_not_found" });
            continue;
          }
          const homeTeam = target.participants.find(p => p.meta && p.meta.location === "home");
          const awayTeam = target.participants.find(p => p.meta && p.meta.location === "away");
          if (!homeTeam || !awayTeam) {
            tested.push({ fixtureId, status: "team_data_missing" });
            continue;
          }

          const kickoff = new Date(fixtureKickoffMs(target));
          if (Number.isNaN(kickoff.getTime())) {
            tested.push({ fixtureId, status: "invalid_kickoff" });
            continue;
          }
          const endDate = target.starting_at.slice(0, 10);
          const startDate = new Date(kickoff.getTime() - 180 * 86400000).toISOString().slice(0, 10);
          // Keep provider traffic sequential; cached history prevents repeat downloads.
          const homeHistory = await sportmonks("fixtures/between/" + startDate + "/" + endDate + "/" + homeTeam.id, {
            include: "scores;participants;league", per_page: "50", order: "desc"
          });
          const awayHistory = await sportmonks("fixtures/between/" + startDate + "/" + endDate + "/" + awayTeam.id, {
            include: "scores;participants;league", per_page: "50", order: "desc"
          });

          function recentForm(rows, teamId) {
            return (Array.isArray(rows) ? rows : [])
              .filter(f => Number(f.id) !== Number(fixtureId) &&
                fixtureKickoffMs(f) < kickoff.getTime())
              .map(f => {
                const participant = Array.isArray(f.participants)
                  ? f.participants.find(p => Number(p.id) === Number(teamId)) : null;
                return {
                  fixtureId: f.id,
                  leagueId: f.league_id || (f.league && f.league.id) || null,
                  ft: goalsForAgainst(f, teamId, "CURRENT") || goalsForAgainst(f, teamId, "2ND_HALF"),
                  ht: goalsForAgainst(f, teamId, "1ST_HALF"),
                  date: f.starting_at,
                  venue: participant && participant.meta ? participant.meta.location : null
                };
              })
              .filter(f => f.ft)
              .sort((a, b) => String(b.date).localeCompare(String(a.date)))
              .slice(0, 15);
          }

          // Keep V1 and V2.1 on their original 10-match sample for a fair
          // paired comparison. V2.2 alone receives up to 15 prior matches.
          const homeHistory15 = recentForm(homeHistory, homeTeam.id);
          const awayHistory15 = recentForm(awayHistory, awayTeam.id);
          const homeForm = homeHistory15.slice(0, 10);
          const awayForm = awayHistory15.slice(0, 10);
          const homeForm22 = homeHistory15;
          const awayForm22 = awayHistory15;
          if (homeForm.length < 3 || awayForm.length < 3) {
            tested.push({
              fixtureId, match: target.name, status: "insufficient_history",
              sampleSize: { home: homeForm.length, away: awayForm.length },
              v22SampleSize: { home: homeForm22.length, away: awayForm22.length }
            });
            continue;
          }

          const hft = periodAverages(homeForm, "ft", "home", kickoff);
          const aft = periodAverages(awayForm, "ft", "away", kickoff);
          const hht = periodAverages(homeForm, "ht", "home", kickoff);
          const aht = periodAverages(awayForm, "ht", "away", kickoff);
          const expectedGoals = (attack, defence) => Math.max(0.05, Math.min(4.5, (attack + defence) / 2));
          const v1FtHome = expectedGoals(hft.scored, aft.conceded);
          const v1FtAway = expectedGoals(aft.scored, hft.conceded);
          const htReady = hht.scored !== null && aht.scored !== null &&
            hht.conceded !== null && aht.conceded !== null;
          const v1HtHome = htReady ? expectedGoals(hht.scored, aht.conceded) : null;
          const v1HtAway = htReady ? expectedGoals(aht.scored, hht.conceded) : null;
          const leagueId = target.league_id || (target.league && target.league.id);
          const leagueFt = leagueGoalAverage(homeForm.concat(awayForm), leagueId, "ft", kickoff);
          const leagueHt = leagueGoalAverage(homeForm.concat(awayForm), leagueId, "ht", kickoff);
          const v2FtHome = leagueFt.used ? leagueAdjustedExpectedGoals(hft.scored, aft.conceded, leagueFt.average, v1FtHome) : v1FtHome;
          const v2FtAway = leagueFt.used ? leagueAdjustedExpectedGoals(aft.scored, hft.conceded, leagueFt.average, v1FtAway) : v1FtAway;
          const v2HtHome = htReady ? (leagueHt.used ? leagueAdjustedExpectedGoals(hht.scored, aht.conceded, leagueHt.average, v1HtHome) : v1HtHome) : null;
          const v2HtAway = htReady ? (leagueHt.used ? leagueAdjustedExpectedGoals(aht.scored, hht.conceded, leagueHt.average, v1HtAway) : v1HtAway) : null;

          const hft22 = periodAveragesV22(homeForm22, "ft", "home", kickoff);
          const aft22 = periodAveragesV22(awayForm22, "ft", "away", kickoff);
          const hht22 = periodAveragesV22(homeForm22, "ht", "home", kickoff);
          const aht22 = periodAveragesV22(awayForm22, "ht", "away", kickoff);
          const v22BaseFtHome = expectedGoals(hft22.scored, aft22.conceded);
          const v22BaseFtAway = expectedGoals(aft22.scored, hft22.conceded);
          const htReady22 = hht22.scored !== null && hht22.conceded !== null &&
            aht22.scored !== null && aht22.conceded !== null;
          const v22BaseHtHome = htReady22 ? expectedGoals(hht22.scored, aht22.conceded) : null;
          const v22BaseHtAway = htReady22 ? expectedGoals(aht22.scored, hht22.conceded) : null;
          const v22FtHome = leagueFt.used ? leagueAdjustedExpectedGoals(hft22.scored, aft22.conceded, leagueFt.average, v22BaseFtHome) : v22BaseFtHome;
          const v22FtAway = leagueFt.used ? leagueAdjustedExpectedGoals(aft22.scored, hft22.conceded, leagueFt.average, v22BaseFtAway) : v22BaseFtAway;
          const v22HtHome = htReady22 ? (leagueHt.used ? leagueAdjustedExpectedGoals(hht22.scored, aht22.conceded, leagueHt.average, v22BaseHtHome) : v22BaseHtHome) : null;
          const v22HtAway = htReady22 ? (leagueHt.used ? leagueAdjustedExpectedGoals(aht22.scored, hht22.conceded, leagueHt.average, v22BaseHtAway) : v22BaseHtAway) : null;

          const ftOptions = topScoreOptions(v1FtHome, v1FtAway);
          const htOptions = htReady ? topScoreOptions(v1HtHome, v1HtAway) : null;
          const v2FtOptions = topScoreOptions(v2FtHome, v2FtAway);
          const v2HtOptions = htReady ? topScoreOptions(v2HtHome, v2HtAway) : null;
          const v22FtOptions = topScoreOptions(v22FtHome, v22FtAway);
          const v22HtOptions = htReady22 ? topScoreOptions(v22HtHome, v22HtAway) : null;

          const actualHomeFT = goalsForAgainst(target, homeTeam.id, "CURRENT") ||
            goalsForAgainst(target, homeTeam.id, "2ND_HALF");
          const actualAwayFT = goalsForAgainst(target, awayTeam.id, "CURRENT") ||
            goalsForAgainst(target, awayTeam.id, "2ND_HALF");
          const actualHomeHT = goalsForAgainst(target, homeTeam.id, "1ST_HALF");
          const actualAwayHT = goalsForAgainst(target, awayTeam.id, "1ST_HALF");
          const actualFT = scoreText(actualHomeFT, actualAwayFT);
          const actualHT = scoreText(actualHomeHT, actualAwayHT);

          if (!actualFT) {
            tested.push({ fixtureId, match: target.name, status: "actual_result_not_available" });
            continue;
          }
          tested.push({
            fixtureId,
            match: target.name,
            kickoff: target.starting_at,
            league: target.league && target.league.name,
            status: "tested",
            sampleSize: { home: homeForm.length, away: awayForm.length },
            actual: { fullTime: actualFT, halfTime: actualHT },
            predicted: { fullTime: ftOptions, halfTime: htOptions },
            hits: {
              fullTimeExact: ftOptions[0] && ftOptions[0].score === actualFT,
              fullTimeTopTwo: ftOptions.some(option => option.score === actualFT),
              halfTimeExact: actualHT ? Boolean(htOptions && htOptions[0] && htOptions[0].score === actualHT) : null,
              halfTimeTopTwo: actualHT ? Boolean(htOptions && htOptions.some(option => option.score === actualHT)) : null
            },
            comparisonV2_1: {
              predicted: { fullTime: v2FtOptions, halfTime: v2HtOptions },
              hits: {
                fullTimeExact: v2FtOptions[0] && v2FtOptions[0].score === actualFT,
                fullTimeTopTwo: v2FtOptions.some(option => option.score === actualFT),
                halfTimeExact: actualHT ? Boolean(v2HtOptions && v2HtOptions[0] && v2HtOptions[0].score === actualHT) : null,
                halfTimeTopTwo: actualHT ? Boolean(v2HtOptions && v2HtOptions.some(option => option.score === actualHT)) : null
              },
              leagueBaseline: {
                fullTimeAverageGoalsPerTeam: leagueFt.average === null ? null : Number(leagueFt.average.toFixed(3)),
                fullTimeLeagueFixtures: leagueFt.fixtures,
                fullTimeAdjustmentUsed: leagueFt.used,
                halfTimeAverageGoalsPerTeam: leagueHt.average === null ? null : Number(leagueHt.average.toFixed(3)),
                halfTimeLeagueFixtures: leagueHt.fixtures,
                halfTimeAdjustmentUsed: leagueHt.used
              }
            },
            comparisonV2_2: {
              predicted: { fullTime: v22FtOptions, halfTime: v22HtOptions },
              hits: {
                fullTimeExact: v22FtOptions[0] && v22FtOptions[0].score === actualFT,
                fullTimeTopTwo: v22FtOptions.some(option => option.score === actualFT),
                halfTimeExact: actualHT ? Boolean(v22HtOptions && v22HtOptions[0] && v22HtOptions[0].score === actualHT) : null,
                halfTimeTopTwo: actualHT ? Boolean(v22HtOptions && v22HtOptions.some(option => option.score === actualHT)) : null
              },
              diagnostics: {
                baselineRecentMatchesUsed: { home: homeForm.length, away: awayForm.length },
                recentMatchesUsed: { home: homeForm22.length, away: awayForm22.length },
                venueShrinkagePriorMatches: 4,
                homeVenueMatches: hft22.venueMatches,
                awayVenueMatches: aft22.venueMatches,
                homeVenueWeight: hft22.venueShrinkageWeight,
                awayVenueWeight: aft22.venueShrinkageWeight,
                leagueAdjustmentUsed: leagueFt.used
              }
            }
          });
        }

        const completed = tested.filter(item => item.status === "tested");
        const countHits = key => completed.filter(item => item.hits[key] === true).length;
        const rate = hits => completed.length ? Number((hits / completed.length * 100).toFixed(2)) : null;
        const htCompleted = completed.filter(item => item.actual.halfTime);
        const htHits = htCompleted.filter(item => item.hits.halfTimeExact === true).length;
        const htTopTwoHits = htCompleted.filter(item => item.hits.halfTimeTopTwo === true).length;
        const v2Hits = key => completed.filter(item => item.comparisonV2_1 && item.comparisonV2_1.hits[key] === true).length;
        const v2HtHits = htCompleted.filter(item => item.comparisonV2_1 && item.comparisonV2_1.hits.halfTimeExact === true).length;
        const v2HtTopTwoHits = htCompleted.filter(item => item.comparisonV2_1 && item.comparisonV2_1.hits.halfTimeTopTwo === true).length;
        const v22Hits = key => completed.filter(item => item.comparisonV2_2 && item.comparisonV2_2.hits[key] === true).length;
        const v22HtHits = htCompleted.filter(item => item.comparisonV2_2 && item.comparisonV2_2.hits.halfTimeExact === true).length;
        const v22HtTopTwoHits = htCompleted.filter(item => item.comparisonV2_2 && item.comparisonV2_2.hits.halfTimeTopTwo === true).length;
        return reply({
          app: "JUDY AI",
          success: true,
          mode: "historical_backtest_v1_vs_v2",
          engineComparison: "V1 baseline vs V2.1 conservative league-adjusted Poisson vs experimental V2.2 venue-shrunk 15-match model",
          warning: "Experimental paired comparison only. Both models use only matches strictly before each fixture's kickoff. V2 league averages are estimated from recent available fixtures involving the two teams in the same league, not a complete league-wide sample.",
          requestedFixtures: rawIds.length,
          search: searchSummary,
          testedFixtures: completed.length,
          skippedFixtures: tested.filter(item => item.status !== "tested"),
          metricsV1: {
            fullTimeExactScoreHits: countHits("fullTimeExact"),
            fullTimeExactScoreAccuracyPercent: rate(countHits("fullTimeExact")),
            fullTimeTopTwoHits: countHits("fullTimeTopTwo"),
            fullTimeTopTwoAccuracyPercent: rate(countHits("fullTimeTopTwo")),
            halfTimeFixturesWithResults: htCompleted.length,
            halfTimeExactScoreHits: htHits,
            halfTimeExactScoreAccuracyPercent: htCompleted.length ? Number((htHits / htCompleted.length * 100).toFixed(2)) : null,
            halfTimeTopTwoHits: htTopTwoHits,
            halfTimeTopTwoAccuracyPercent: htCompleted.length ? Number((htTopTwoHits / htCompleted.length * 100).toFixed(2)) : null
          },
          metricsV2: {
            fullTimeExactScoreHits: v2Hits("fullTimeExact"),
            fullTimeExactScoreAccuracyPercent: rate(v2Hits("fullTimeExact")),
            fullTimeTopTwoHits: v2Hits("fullTimeTopTwo"),
            fullTimeTopTwoAccuracyPercent: rate(v2Hits("fullTimeTopTwo")),
            halfTimeFixturesWithResults: htCompleted.length,
            halfTimeExactScoreHits: v2HtHits,
            halfTimeExactScoreAccuracyPercent: htCompleted.length ? Number((v2HtHits / htCompleted.length * 100).toFixed(2)) : null,
            halfTimeTopTwoHits: v2HtTopTwoHits,
            halfTimeTopTwoAccuracyPercent: htCompleted.length ? Number((v2HtTopTwoHits / htCompleted.length * 100).toFixed(2)) : null
          },
          metricsV2_2: {
            fullTimeExactScoreHits: v22Hits("fullTimeExact"),
            fullTimeExactScoreAccuracyPercent: rate(v22Hits("fullTimeExact")),
            fullTimeTopTwoHits: v22Hits("fullTimeTopTwo"),
            fullTimeTopTwoAccuracyPercent: rate(v22Hits("fullTimeTopTwo")),
            halfTimeFixturesWithResults: htCompleted.length,
            halfTimeExactScoreHits: v22HtHits,
            halfTimeExactScoreAccuracyPercent: htCompleted.length ? Number((v22HtHits / htCompleted.length * 100).toFixed(2)) : null,
            halfTimeTopTwoHits: v22HtTopTwoHits,
            halfTimeTopTwoAccuracyPercent: htCompleted.length ? Number((v22HtTopTwoHits / htCompleted.length * 100).toFixed(2)) : null
          },
          results: completed
        });
      } catch (error) {
        return reply({
          error: error.message || "Historical backtest failed",
          providerStatus: error.status || null,
          retryAfterSeconds: error.retryAfterSeconds || null,
          details: error.details || null
        }, error.status || 502);
      }
    }

    if (url.pathname === "/api/predictions/saved") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.JUDY_PREDICTIONS) return reply({ app: "JUDY AI", success: true, predictions: {}, message: "Prediction storage is not configured." });
      const rawIds = (url.searchParams.get("fixtureIds") || "").split(",").filter(Boolean);
      const fixtureIds = [...new Set(rawIds)].filter(id => /^\d+$/.test(id) || /^openligadb:\d+$/.test(id)).slice(0, 80);
      if (!fixtureIds.length) return reply({ error: "Provide one or more valid fixtureIds." }, 400);
      const entries = await Promise.all(fixtureIds.map(async id => [id, await savedPredictionPayload(env, id)]));
      const predictions = {};
      for (const [id, saved] of entries) if (saved) predictions[id] = saved;
      return reply({ app: "JUDY AI", success: true, mode: "saved_predictions", predictions, requested: fixtureIds.length, found: Object.keys(predictions).length });
    }

    if (url.pathname === "/api/predictions") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      const fixtureId = url.searchParams.get("fixtureId") || "";

      // OpenLigaDB fixtures use their own IDs. Build a transparent fallback
      // prediction from recent completed team matches; never pass these IDs to Sportmonks.
      if (/^openligadb:\d+$/.test(fixtureId)) {
        try {
          const saved = await savedPredictionPayload(env, fixtureId);
          if (saved && saved.fixture) {
            const savedKickoff = new Date(String(saved.fixture.startingAt || "").replace(" ", "T"));
            const savedDate = Number.isNaN(savedKickoff.getTime()) ? "" :
              new Date(savedKickoff.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
            const savedCorrection = verifiedOpenLigaCorrection(savedDate, saved.fixture.homeTeam);
            if (savedCorrection && String(saved.fixture.awayTeam || "") !== savedCorrection.awayTeam) {
              return reply({
                app: "JUDY AI", success: false, status: "fixture_mapping_conflict",
                error: "Saved prediction withheld: its original fixture teams conflict with the verified fixture. JUDY will not display a prediction for the wrong opponent.",
                fixtureId, savedHome: saved.fixture.homeTeam, savedAway: saved.fixture.awayTeam,
                verifiedAway: savedCorrection.awayTeam, source: "OpenLigaDB"
              }, 409);
            }
          }
          const savedTeams = saved && saved.teamIntelligence
            ? [saved.teamIntelligence.home, saved.teamIntelligence.away] : [];
          const savedRows = savedTeams.flatMap(team => Array.isArray(team && team.lastFive) ? team.lastFive : []);
          const savedHistoryComplete = savedRows.length > 0 &&
            savedRows.every(row => row && row.opponentName && row.date) &&
            savedTeams.every(team => team && team.wins != null && team.draws != null &&
              team.losses != null && team.averageGoalsFor != null && team.averageGoalsAgainst != null);
          if (saved && savedHistoryComplete) return reply(saved);
          const matchId = fixtureId.split(":")[1];
          const fixtureResponse = await fetch("https://api.openligadb.de/getmatchdata/" + matchId, {
            headers: { "Accept": "application/json" }
          });
          if (!fixtureResponse.ok) return reply({ success: false, error: "OpenLigaDB fixture lookup failed.", providerStatus: fixtureResponse.status }, 502);
          const target = await fixtureResponse.json();
          if (!target || !target.team1 || !target.team2) return reply({ success: false, error: "OpenLigaDB fixture or team data was not found." }, 404);
          const kickoffText = target.matchDateTimeUTC || target.matchDateTime;
          const kickoff = kickoffText ? new Date(String(kickoffText).replace(" ", "T")) : null;
          if (!kickoff || Number.isNaN(kickoff.getTime())) return reply({ success: false, error: "Fixture kick-off time is unavailable; prediction withheld." }, 422);
          const nairobiDate = new Date(kickoff.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
          const verifiedCorrection = verifiedOpenLigaCorrection(nairobiDate, target.team1.teamName);
          if (verifiedCorrection && String(target.team2.teamName || "") !== verifiedCorrection.awayTeam) {
            return reply({
              app: "JUDY AI", success: false, status: "fixture_mapping_conflict",
              error: "Prediction withheld: the fixture provider's opponent conflicts with the independently verified fixture. JUDY will not analyse the wrong team.",
              fixtureId, providerHome: target.team1.teamName, providerAway: target.team2.teamName,
              verifiedAway: verifiedCorrection.awayTeam, source: "OpenLigaDB"
            }, 409);
          }
          if (target.matchIsFinished || kickoff.getTime() <= Date.now()) {
            return reply({ success: false, error: "This match has started or finished. JUDY only creates new predictions before kick-off.", fixtureId }, 409);
          }

          const cache = caches.default;
          async function teamHistory(teamName) {
            const safeName = String(teamName || "").trim();
            const cacheKey = new Request("https://judy-ai-cache.example/openligadb/team-history/v1/" + encodeURIComponent(safeName.toLowerCase()));
            const cached = await cache.match(cacheKey);
            if (cached) {
              const body = await cached.json();
              return Array.isArray(body) ? body : [];
            }
            const endpoint = "https://api.openligadb.de/getmatchesbyteam/" + encodeURIComponent(safeName) + "/20/0";
            const response = await fetch(endpoint, { headers: { "Accept": "application/json" } });
            if (!response.ok) throw new Error("OpenLigaDB team-history request failed (HTTP " + response.status + ").");
            const body = await response.json();
            const rows = Array.isArray(body) ? body : [];
            await cache.put(cacheKey, new Response(JSON.stringify(rows), {
              headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
            }));
            return rows;
          }
          const [homeRows, awayRows] = await Promise.all([
            teamHistory(target.team1.teamName),
            teamHistory(target.team2.teamName)
          ]);
          function resultFor(match, period) {
            const rows = Array.isArray(match && match.matchResults) ? match.matchResults : [];
            const found = rows.find(row => {
              const kind = String(row && row.resultTypeKind || "").toLowerCase();
              const name = String(row && row.resultName || "").toLowerCase();
              const id = Number(row && row.resultTypeID);
              return period === "ht"
                ? kind === "halftime" || id === 1 || /half.?time|halbzeit/.test(name)
                : kind === "after90minutes" || id === 2 || /full.?time|endergebnis|endstand/.test(name);
            });
            if (!found || !Number.isFinite(Number(found.pointsTeam1)) || !Number.isFinite(Number(found.pointsTeam2))) return null;
            return { home: Number(found.pointsTeam1), away: Number(found.pointsTeam2) };
          }
          function formFor(rows, team, side) {
            const teamId = Number(team.teamId);
            return (Array.isArray(rows) ? rows : []).filter(match => {
              if (!match || Number(match.matchID) === Number(target.matchID) || !match.matchIsFinished) return false;
              const when = new Date(String(match.matchDateTimeUTC || match.matchDateTime || "").replace(" ", "T"));
              if (Number.isNaN(when.getTime()) || when.getTime() >= kickoff.getTime()) return false;
              const matchHasTeam = Number((match.team1 && match.team1.teamId) || 0) === teamId ||
                Number((match.team2 && match.team2.teamId) || 0) === teamId;
              return matchHasTeam;
            }).map(match => {
              const isHome = Number(match.team1 && match.team1.teamId) === teamId;
              const ft = resultFor(match, "ft");
              const ht = resultFor(match, "ht");
              if (!ft) return null;
              const when = match.matchDateTimeUTC || match.matchDateTime;
              const team1Name = match.team1 && match.team1.teamName || null;
              const team2Name = match.team2 && match.team2.teamName || null;
              return {
                fixtureId: match.matchID,
                date: when,
                venue: isHome ? "home" : "away",
                teamName: isHome ? team1Name : team2Name,
                opponentName: isHome ? team2Name : team1Name,
                opponentGoals: isHome ? ft.away : ft.home,
                ft: { scored: isHome ? ft.home : ft.away, conceded: isHome ? ft.away : ft.home },
                ht: ht ? { scored: isHome ? ht.home : ht.away, conceded: isHome ? ht.away : ht.home } : null
              };
            }).filter(Boolean).sort((a,b) => String(b.date).localeCompare(String(a.date))).slice(0,10);
          }
          const homeForm = formFor(homeRows, target.team1, "home");
          const awayForm = formFor(awayRows, target.team2, "away");
          if (homeForm.length < 3 || awayForm.length < 3) return reply({
            app: "JUDY AI", success: false, status: "insufficient_history",
            message: "Not enough verified completed OpenLigaDB results for both teams. At least 3 matches per team are required.",
            fixtureId, sampleSize: { home: homeForm.length, away: awayForm.length }, minimumRequired: 3,
            dataSource: "OpenLigaDB"
          });
          function weightedPeriod(form, key, venue) {
            const venueRows = form.filter(row => row.venue === venue && row[key]);
            const selected = venueRows.length >= 3 ? venueRows : form.filter(row => row[key]);
            const weighted = field => {
              let total = 0, weightTotal = 0;
              for (const row of selected) {
                const date = new Date(String(row.date || "").replace(" ", "T"));
                const ageDays = Number.isNaN(date.getTime()) ? 0 : Math.max(0, (kickoff.getTime() - date.getTime()) / 86400000);
                const weight = Math.exp(-Math.LN2 * ageDays / 45);
                total += row[key][field] * weight;
                weightTotal += weight;
              }
              return weightTotal ? total / weightTotal : null;
            };
            return { scored: weighted("scored"), conceded: weighted("conceded"), matches: selected.length, venueMatches: venueRows.length, venueSplitUsed: venueRows.length >= 3 };
          }
          const hft = weightedPeriod(homeForm, "ft", "home");
          const aft = weightedPeriod(awayForm, "ft", "away");
          const hht = weightedPeriod(homeForm, "ht", "home");
          const aht = weightedPeriod(awayForm, "ht", "away");
          const expected = (attack, defence) => Math.max(0.05, Math.min(4.5, (attack + defence) / 2));
          const ftHome = expected(hft.scored, aft.conceded);
          const ftAway = expected(aft.scored, hft.conceded);
          const htReady = hht.matches >= 3 && aht.matches >= 3 &&
            hht.scored !== null && hht.conceded !== null && aht.scored !== null && aht.conceded !== null;
          const htHome = htReady ? expected(hht.scored, aht.conceded) : null;
          const htAway = htReady ? expected(aht.scored, hht.conceded) : null;
          const recentBlock = (form, name, preferredVenue) => {
            const venueRows = form.filter(row => row.venue === preferredVenue);
            const selected = venueRows.length >= 2 ? venueRows : form;
            const wins = selected.filter(row => row.ft.scored > row.ft.conceded).length;
            const draws = selected.filter(row => row.ft.scored === row.ft.conceded).length;
            const losses = selected.filter(row => row.ft.scored < row.ft.conceded).length;
            const avg = values => values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)) : null;
            return {
              team: name, matchesAnalysed: form.length,
              venueSplit: venueRows.length >= 2 ? preferredVenue : "all",
              venueMatches: selected.length, wins, draws, losses,
              averageGoalsFor: avg(selected.map(row => row.ft.scored)),
              averageGoalsAgainst: avg(selected.map(row => row.ft.conceded)),
              lastFive: form.slice(0,5).map(row => ({
                date: row.date, venue: row.venue, teamName: row.teamName || name,
                opponentName: row.opponentName || null,
                goalsFor: row.ft.scored, goalsAgainst: row.ft.conceded,
                opponentGoals: row.opponentGoals == null ? row.ft.conceded : row.opponentGoals,
                outcome: row.ft.scored > row.ft.conceded ? "W" : row.ft.scored < row.ft.conceded ? "L" : "D"
              }))
            };
          };
          const firstHalfHomeCount = homeForm.filter(row => row.ht).length;
        const firstHalfAwayCount = awayForm.filter(row => row.ht).length;
        const confidence = Math.min(homeForm.length, awayForm.length) >= 10 &&
          hft.venueMatches >= 3 && aft.venueMatches >= 3 &&
          firstHalfHomeCount >= 6 && firstHalfAwayCount >= 6 ? "Moderate" : "Low";
          const result = {
            app: "JUDY AI", success: true, experimental: true,
            validationStatus: "OpenLigaDB fallback model; not yet independently validated",
            provider: "OpenLigaDB recent team results",
            fixture: {
              id: fixtureId, name: target.team1.teamName + " vs " + target.team2.teamName,
              startingAt: kickoff.toISOString(), league: target.leagueName || "Football",
              homeTeam: target.team1.teamName, awayTeam: target.team2.teamName,
              fixtureSource: "OpenLigaDB"
            },
            sampleSize: { home: homeForm.length, away: awayForm.length },
            dataQuality: {
              historyWindowDays: 180,
              recentMatchesUsed: { home: homeForm.length, away: awayForm.length },
              sampleTargets: { recentMatchesPerTeam: 10, firstHalfMatchesPerTeam: 6, venueMatchesPerTeam: 3 },
              firstHalfMatchesAvailable: { home: firstHalfHomeCount, away: firstHalfAwayCount },
              venueSpecificMatches: { homeTeamAtHome: hft.venueMatches, awayTeamAway: aft.venueMatches },
              confidenceLevel: confidence,
              warnings: [
                "Community-maintained OpenLigaDB history may be incomplete or delayed.",
                ...(Math.min(homeForm.length, awayForm.length) < 10 ? ["Recent-form target is 10 matches per team; the available sample is smaller."] : []),
                ...((hft.venueMatches < 3 || aft.venueMatches < 3) ? ["At least one home/away venue sample has fewer than 3 matches; all-venue results are used."] : []),
                ...((firstHalfHomeCount < 6 || firstHalfAwayCount < 6) ? ["At least one team has fewer than 6 verified first-half results."] : []),
                ...(!htReady ? ["Half-time score history is incomplete; HT predictions are withheld."] : []),
                "Player availability, injuries and confirmed lineups are not supplied by this model."
              ],
              interpretation: "Confidence describes the size of the available historical sample, not the chance of a correct score."
            },
            teamIntelligence: {
              home: recentBlock(homeForm, target.team1.teamName, "home"),
              away: recentBlock(awayForm, target.team2.teamName, "away"),
              source: "OpenLigaDB completed team matches",
              limitations: ["No verified injury, suspension or lineup feed is connected."]
            },
            playerWatch: {
              status: "limited", absences: [],
              lineups: { status: "not_available", label: "Not available", home: [], away: [] },
              source: "No player availability feed connected",
              note: "No player availability or lineup information is inferred."
            },
            confidence,
            predictions: {
              halfTime: htReady ? { method: "Recency-weighted Poisson from completed OpenLigaDB first-half results", expectedGoals: { home: Number(htHome.toFixed(2)), away: Number(htAway.toFixed(2)) }, options: topScoreOptions(htHome, htAway) } : null,
              fullTime: { method: "Recency-weighted Poisson from completed OpenLigaDB full-time results", expectedGoals: { home: Number(ftHome.toFixed(2)), away: Number(ftAway.toFixed(2)) }, options: topScoreOptions(ftHome, ftAway) }
            },
            note: "Experimental fallback estimates from community-maintained match history. Not guaranteed. No bookmaker odds are included."
          };
          let trackingSaveStatus = "storage_not_configured";
          if (env.JUDY_PREDICTIONS) {
            try { trackingSaveStatus = await storePrediction(env, result); }
            catch { trackingSaveStatus = "save_failed"; }
          }
          // Keep the originally saved pre-kickoff prediction unchanged while
          // allowing incomplete historical team intelligence to be enriched.
          if (saved) {
            result.predictions = saved.predictions;
            result.baselineV1 = saved.baselineV1 || result.baselineV1;
            result.fixture = saved.fixture || result.fixture;
          }
          result.tracking = { saveStatus: trackingSaveStatus };
          return reply(result);
        } catch (error) {
          return reply({ app: "JUDY AI", success: false, error: error.message || "OpenLigaDB prediction failed." }, 502);
        }
      }

      if (!env.SPORTMONKS_API_TOKEN) return reply({ error: "Sportmonks API token is not configured" }, 500);
      if (!fixtureId || !/\d+$/.test(fixtureId)) return reply({ error: "A valid fixtureId is required" }, 400);
      if (!fixtureId || !/^\d+$/.test(fixtureId)) {
        return reply({ error: "A valid fixtureId is required" }, 400);
      }

      const cache = caches.default;
      const cacheKey = new Request("https://judy-ai-cache.example/sportmonks/predictions/v5/" + fixtureId);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedResult = await cached.clone().json();
        const cachedKickoff = new Date(String(cachedResult.fixture && cachedResult.fixture.startingAt || "").replace(" ", "T") + "Z").getTime();
        if (Number.isFinite(cachedKickoff) && cachedKickoff <= Date.now()) {
          const saved = await savedPredictionPayload(env, fixtureId);
          if (saved) return reply(saved);
          return reply({
            app: "JUDY AI", success: false, error: "No pre-kickoff prediction was saved for this match.",
            fixtureId, startingAt: cachedResult.fixture.startingAt
          }, 409);
        }
        let trackingSaveStatus = "storage_not_configured";
        if (env.JUDY_PREDICTIONS && cachedResult && cachedResult.fixture &&
            new Date(String(cachedResult.fixture.startingAt).replace(" ", "T") + "Z").getTime() > Date.now()) {
          try { trackingSaveStatus = await storePrediction(env, cachedResult); }
          catch { trackingSaveStatus = "save_failed"; }
        }
        cachedResult.tracking = { saveStatus: trackingSaveStatus };
        return reply(cachedResult);
      }

      async function sportmonks(path, params = {}) {
        return sportmonksRequest(env, path, params);
      }

      try {
        const target = await sportmonks("fixtures/" + fixtureId, { include: "participants;league;metadata;sidelined.player;sidelined.type;lineups.player;lineups.type;lineups.position" });
        if (!target || !Array.isArray(target.participants)) {
          return reply({ error: "Fixture or participant data was not found." }, 404);
        }
        const homeTeam = target.participants.find(p => p.meta && p.meta.location === "home");
        const awayTeam = target.participants.find(p => p.meta && p.meta.location === "away");
        if (!homeTeam || !awayTeam) return reply({ error: "Could not identify both teams for this fixture." }, 422);

        const kickoff = new Date(fixtureKickoffMs(target));
        if (Number.isNaN(kickoff.getTime())) return reply({ error: "Fixture kick-off date is invalid." }, 422);
        if (kickoff.getTime() <= Date.now()) {
          const saved = await savedPredictionPayload(env, fixtureId);
          if (saved) return reply(saved);
          return reply({
            app: "JUDY AI", success: false, error: "No pre-kickoff prediction was saved for this match.",
            fixtureId: target.id, startingAt: target.starting_at
          }, 409);
        }
        const endDate = target.starting_at.slice(0, 10);
        const start = new Date(kickoff.getTime() - 180 * 86400000).toISOString().slice(0, 10);

        const [homeHistory, awayHistory] = await Promise.all([
          sportmonks("fixtures/between/" + start + "/" + endDate + "/" + homeTeam.id, {
            include: "scores;participants;league", per_page: "50", order: "desc"
          }),
          sportmonks("fixtures/between/" + start + "/" + endDate + "/" + awayTeam.id, {
            include: "scores;participants;league", per_page: "50", order: "desc"
          })
        ]);

        function recentForm(rows, teamId) {
          return (Array.isArray(rows) ? rows : [])
            .filter(f => Number(f.id) !== Number(fixtureId) &&
              fixtureKickoffMs(f) < kickoff.getTime())
            .map(f => {
              const participant = Array.isArray(f.participants)
                ? f.participants.find(p => Number(p.id) === Number(teamId))
                : null;
              const otherParticipant = Array.isArray(f.participants)
                ? f.participants.find(p => Number(p.id) !== Number(teamId))
                : null;
              const teamScore = goalsForAgainst(f, teamId, "CURRENT") || goalsForAgainst(f, teamId, "2ND_HALF");
              const otherScore = otherParticipant
                ? goalsForAgainst(f, otherParticipant.id, "CURRENT") || goalsForAgainst(f, otherParticipant.id, "2ND_HALF")
                : null;
              return {
                fixtureId: f.id,
                leagueId: f.league_id || (f.league && f.league.id) || null,
                ft: teamScore,
                ht: goalsForAgainst(f, teamId, "1ST_HALF"),
                date: f.starting_at,
                venue: participant && participant.meta ? participant.meta.location : null,
                teamName: participant && participant.name || null,
                opponentName: otherParticipant && otherParticipant.name || null,
                opponentGoals: otherScore ? otherScore.scored : null
              };
            })
            .filter(f => f.ft)
            .sort((a, b) => String(b.date).localeCompare(String(a.date)))
            .slice(0, 8);
        }

        const homeForm = recentForm(homeHistory, homeTeam.id);
        const awayForm = recentForm(awayHistory, awayTeam.id);
        if (homeForm.length < 3 || awayForm.length < 3) {
          return reply({
            app: "JUDY AI",
            success: false,
            status: "insufficient_history",
            message: "Not enough recent completed matches with score data to produce a responsible prediction.",
            sampleSize: { home: homeForm.length, away: awayForm.length },
            minimumRequired: 3
          }, 200);
        }

        function weightedAverage(values, weights) {
          const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
          return totalWeight ? values.reduce((sum, value, index) => sum + value * weights[index], 0) / totalWeight : null;
        }

        function periodAverages(form, key, preferredVenue) {
          const venueRows = form.filter(item => item.venue === preferredVenue && item[key]);
          const useVenueSplit = venueRows.length >= 3;
          const selected = useVenueSplit ? venueRows : form.filter(item => item[key]);
          const rows = selected.map(item => {
            const matchDate = new Date(String(item.date || "").replace(" ", "T") + "Z");
            const ageDays = Number.isNaN(matchDate.getTime())
              ? 0
              : Math.max(0, (kickoff.getTime() - matchDate.getTime()) / 86400000);
            // A 45-day half-life gives recent performances more influence without discarding older matches.
            const weight = Math.exp(-Math.LN2 * ageDays / 45);
            return { stats: item[key], weight };
          });
          const weights = rows.map(row => row.weight);
          return {
            scored: weightedAverage(rows.map(row => row.stats.scored), weights),
            conceded: weightedAverage(rows.map(row => row.stats.conceded), weights),
            matches: rows.length,
            venueMatches: venueRows.length,
            venueSplitUsed: useVenueSplit
          };
        }
        const hft = periodAverages(homeForm, "ft", "home");
        const aft = periodAverages(awayForm, "ft", "away");
        const hht = periodAverages(homeForm, "ht", "home");
        const aht = periodAverages(awayForm, "ht", "away");

        function expectedGoals(teamAttack, opponentDefence) {
          return Math.max(0.05, Math.min(4.5, (teamAttack + opponentDefence) / 2));
        }
        const v1FtHome = expectedGoals(hft.scored, aft.conceded);
        const v1FtAway = expectedGoals(aft.scored, hft.conceded);
        const htReady = hht.scored !== null && aht.scored !== null &&
          hht.conceded !== null && aht.conceded !== null;
        const v1HtHome = htReady ? expectedGoals(hht.scored, aht.conceded) : null;
        const v1HtAway = htReady ? expectedGoals(aht.scored, hht.conceded) : null;
        const leagueId = target.league_id || (target.league && target.league.id);
        const leagueFt = leagueGoalAverage(homeForm.concat(awayForm), leagueId, "ft", kickoff);
        const leagueHt = leagueGoalAverage(homeForm.concat(awayForm), leagueId, "ht", kickoff);
        const ftHome = leagueFt.used ? leagueAdjustedExpectedGoals(hft.scored, aft.conceded, leagueFt.average, v1FtHome) : v1FtHome;
        const ftAway = leagueFt.used ? leagueAdjustedExpectedGoals(aft.scored, hft.conceded, leagueFt.average, v1FtAway) : v1FtAway;
        const htHome = htReady ? (leagueHt.used ? leagueAdjustedExpectedGoals(hht.scored, aht.conceded, leagueHt.average, v1HtHome) : v1HtHome) : null;
        const htAway = htReady ? (leagueHt.used ? leagueAdjustedExpectedGoals(aht.scored, hht.conceded, leagueHt.average, v1HtAway) : v1HtAway) : null;
        const sampleSize = { home: homeForm.length, away: awayForm.length };
        function buildTeamIntelligence(form, venue) {
          const lastFive = form.slice(0, 5).map(item => {
            const outcome = item.ft.scored > item.ft.conceded ? "W" :
              item.ft.scored < item.ft.conceded ? "L" : "D";
            return {
              date: item.date,
              fixtureId: item.fixtureId,
              venue: item.venue || "Unknown",
              teamName: item.teamName || null,
              opponentName: item.opponentName || null,
              goalsFor: item.ft.scored,
              goalsAgainst: item.ft.conceded,
              opponentGoals: item.opponentGoals,
              outcome
            };
          });
          const venueRows = form.filter(item => item.venue === venue);
          const selected = venueRows.length >= 2 ? venueRows : form;
          const formatVenueRows = rows => rows.slice(0, 10).map(item => ({
            date: item.date,
            venue: item.venue || "Unknown",
            teamName: item.teamName || null,
            opponentName: item.opponentName || null,
            goalsFor: item.ft.scored,
            goalsAgainst: item.ft.conceded,
            opponentGoals: item.opponentGoals,
            outcome: item.ft.scored > item.ft.conceded ? "W" : item.ft.scored < item.ft.conceded ? "L" : "D"
          }));
          const homeMatches = form.filter(item => item.venue === "home");
          const awayMatches = form.filter(item => item.venue === "away");
          const wins = selected.filter(item => item.ft.scored > item.ft.conceded).length;
          const draws = selected.filter(item => item.ft.scored === item.ft.conceded).length;
          const losses = selected.filter(item => item.ft.scored < item.ft.conceded).length;
          return {
            matchesAnalysed: form.length,
            lastFive,
            homeMatches: formatVenueRows(homeMatches),
            awayMatches: formatVenueRows(awayMatches),
            venueSplit: venueRows.length >= 2 ? venue : "All venues (insufficient venue sample)",
            venueMatches: selected.length,
            wins, draws, losses,
            averageGoalsFor: Number(average(selected.map(item => item.ft.scored)).toFixed(2)),
            averageGoalsAgainst: Number(average(selected.map(item => item.ft.conceded)).toFixed(2)),
            firstHalfDataAvailable: form.filter(item => item.ht).length
          };
        }
        const teamIntelligence = {
          home: buildTeamIntelligence(homeForm, "home"),
          away: buildTeamIntelligence(awayForm, "away"),
          source: "Sportmonks completed fixture score history",
          limitations: [
            "This section describes recent results only; it does not confirm injuries, suspensions or starting lineups.",
            "Venue splits use all-venue data when fewer than two matching home/away samples are available."
          ]
        };
        const sidelinedRows = Array.isArray(target.sidelined) ? target.sidelined : [];
        const todayNairobi = nairobiDateOffset(0);
        const activeAbsences = sidelinedRows.filter(row => row && row.completed === false && (!row.end_date || String(row.end_date).slice(0, 10) >= todayNairobi));
        const lineupRows = Array.isArray(target.lineups) ? target.lineups : [];
        const playerLabel = row => (row.player && (row.player.display_name || row.player.common_name || row.player.name)) || row.player_name || "Name unavailable";
        const absenceCategory = row => {
          const reason = String((row.type && (row.type.name || row.type.code)) || row.category || (row.sideline && (row.sideline.name || row.sideline.category)) || "").toLowerCase();
          if (/injur|muscle|ligament|fracture|surgery|hamstring|knee|ankle/.test(reason)) return "Injury";
          if (/suspend|red card|yellow card|disciplin/.test(reason)) return "Suspension";
          if (/ill|sick|virus/.test(reason)) return "Illness";
          if (/international|national team|duty/.test(reason)) return "International duty";
          if (/doubt|questionable|late test/.test(reason)) return "Doubtful";
          if (/personal|family/.test(reason)) return "Personal reasons";
          return "Other / reason unclassified";
        };
        const teamNameFor = teamId => Number(teamId) === Number(homeTeam.id) ? homeTeam.name :
          Number(teamId) === Number(awayTeam.id) ? awayTeam.name : "Team not identified";
        const metadataRows = Array.isArray(target.metadata) ? target.metadata : [];
        const lineupMetadata = metadataRows.find(row => {
          const type = row && row.type || {};
          return Number(row && row.type_id) === 572 ||
            /lineup.?confirmed/i.test([type.name, type.code, type.developer_name].filter(Boolean).join(" "));
        });
        const lineupMetadataValue = lineupMetadata && (lineupMetadata.values !== undefined ? lineupMetadata.values : lineupMetadata.value);
        const confirmed = lineupMetadata
          ? (lineupMetadataValue === true || (lineupMetadataValue && typeof lineupMetadataValue === "object" &&
              (lineupMetadataValue.lineup_confirmed === true || lineupMetadataValue.value === true || lineupMetadataValue.confirmed === true)))
          : !!(target.metadata && !Array.isArray(target.metadata) && target.metadata.lineup_confirmed === true);
        const playerWatch = {
          status: activeAbsences.length || lineupRows.length ? "available" : "limited",
          absences: activeAbsences.map(row => ({
            player: playerLabel(row), teamId: row.team_id || null, team: teamNameFor(row.team_id),
            category: absenceCategory(row),
            reason: (row.type && (row.type.name || row.type.code)) || row.category || (row.sideline && (row.sideline.name || row.sideline.category)) || "Reason not supplied",
            startDate: row.start_date || null, endDate: row.end_date || null,
            status: "Provider-listed unavailable", sourceStatus: "Sportmonks sidelined record"
          })),
          categories: ["Injury", "Suspension", "Illness", "International duty", "Doubtful", "Personal reasons", "Other / reason unclassified"],
          lineups: { status: lineupRows.length ? (confirmed ? "confirmed" : "predicted_or_unconfirmed") : "not_available", label: lineupRows.length ? (confirmed ? "Confirmed lineups" : "Expected / unconfirmed lineup data") : "Not available yet", home: lineupRows.filter(row => Number(row.team_id) === Number(homeTeam.id) && Number(row.type_id) === 11).map(row => ({ name: playerLabel(row), position: row.position && row.position.name || "Position unavailable" })), away: lineupRows.filter(row => Number(row.team_id) === Number(awayTeam.id) && Number(row.type_id) === 11).map(row => ({ name: playerLabel(row), position: row.position && row.position.name || "Position unavailable" })) },
          predictionImpact: {
            applied: false,
            status: "Not applied",
            reason: "The available feed does not consistently provide verified player importance, minutes, role and replacement quality. JUDY AI will not change score probabilities based only on an absence label."
          },
          source: "Sportmonks fixture sidelined and lineup data",
          note: "Only provider-listed unavailable players and lineup entries are shown. Unknown status is not treated as fit or injured."
        };
        const firstHalfHomeCount = homeForm.filter(item => item.ht).length;
        const firstHalfAwayCount = awayForm.filter(item => item.ht).length;
        const confidence = Math.min(homeForm.length, awayForm.length) >= 6 ? "Moderate" : "Low";
        const result = {
          app: "JUDY AI",
          success: true,
          experimental: true,
          validationStatus: "V2.1 not yet validated; paired historical comparison available",
          provider: "Sportmonks",
          fixture: {
            id: target.id,
            name: target.name,
            startingAt: target.starting_at,
            league: target.league && target.league.name,
            homeTeam: homeTeam.name,
            awayTeam: awayTeam.name
          },
          sampleSize,
          dataQuality: {
            historyWindowDays: 180,
            recentMatchesUsed: { home: homeForm.length, away: awayForm.length },
            sampleTargets: { recentMatchesPerTeam: 10, firstHalfMatchesPerTeam: 6, venueMatchesPerTeam: 3 },
            firstHalfMatchesAvailable: {
              home: homeForm.filter(item => item.ht).length,
              away: awayForm.filter(item => item.ht).length
            },
            venueSpecificMatches: {
              homeTeamAtHome: hft.venueMatches,
              awayTeamAway: aft.venueMatches
            },
            confidenceLevel: confidence,
            warnings: [
              ...(Math.min(homeForm.length, awayForm.length) < 10
                ? ["Recent-form target is 10 matches per team; the available sample is smaller."] : []),
              ...((hft.venueMatches < 3 || aft.venueMatches < 3)
                ? ["At least one home/away venue sample has fewer than 3 matches; all-venue results are used."] : []),
              ...((firstHalfHomeCount < 6 || firstHalfAwayCount < 6)
                ? ["At least one team has fewer than 6 verified first-half results."] : []),
              ...(!hft.venueSplitUsed || !aft.venueSplitUsed
                ? ["At least one venue split uses all-venue results because the venue sample is small."] : []),
              ...(!htReady
                ? ["Half-time prediction is unavailable because first-half score history is incomplete."] : []),
              ...(playerWatch.status !== "available"
                ? ["Player availability and lineup information was not supplied by the provider for this fixture."] : []),
              ...(!leagueFt.used
                ? ["The recent same-league scoring baseline was unavailable; full-time model uses its fallback."] : [])
            ],
            interpretation: "Data-quality indicators describe the available historical sample; they are not a guarantee of prediction accuracy."
          },
          teamIntelligence,
          playerWatch,
          venueAnalysis: {
            homeTeamHomeMatches: hft.venueMatches,
            awayTeamAwayMatches: aft.venueMatches,
            homeVenueSplitUsed: hft.venueSplitUsed,
            awayVenueSplitUsed: aft.venueSplitUsed,
            recencyWeighting: "45-day half-life"
          },
          confidence,
          predictions: {
            fullTime: {
              method: leagueFt.used
                ? "V2.1 conservative league-adjusted Poisson model using recency-weighted attack and defensive-concession strengths plus a recent same-league scoring baseline"
                : "V2.1 fallback to V1 recency-weighted Poisson because fewer than 6 recent same-league fixtures were available",
              expectedGoals: { home: Number(ftHome.toFixed(2)), away: Number(ftAway.toFixed(2)) },
              options: topScoreOptions(ftHome, ftAway)
            },
            halfTime: htReady ? {
              method: leagueHt.used
                ? "V2.1 conservative league-adjusted first-half Poisson model using a recent same-league first-half scoring baseline"
                : "V2.1 fallback to V1 first-half Poisson because fewer than 6 same-league first-half fixtures were available",
              expectedGoals: { home: Number(htHome.toFixed(2)), away: Number(htAway.toFixed(2)) },
              options: topScoreOptions(htHome, htAway)
            } : null
          },
          baselineV1: {
            fullTime: { expectedGoals: { home: Number(v1FtHome.toFixed(2)), away: Number(v1FtAway.toFixed(2)) }, options: topScoreOptions(v1FtHome, v1FtAway) },
            halfTime: htReady ? { expectedGoals: { home: Number(v1HtHome.toFixed(2)), away: Number(v1HtAway.toFixed(2)) }, options: topScoreOptions(v1HtHome, v1HtAway) } : null
          },
          modelDiagnostics: {
            engine: "V2.1",
            fullTimeLeagueAverageGoalsPerTeam: leagueFt.average === null ? null : Number(leagueFt.average.toFixed(3)),
            fullTimeLeagueFixturesInSample: leagueFt.fixtures,
            fullTimeLeagueAdjustmentUsed: leagueFt.used,
            halfTimeLeagueAverageGoalsPerTeam: leagueHt.average === null ? null : Number(leagueHt.average.toFixed(3)),
            halfTimeLeagueFixturesInSample: leagueHt.fixtures,
            halfTimeLeagueAdjustmentUsed: leagueHt.used,
            leagueBaselineNote: "Recent same-league fixtures found in the two teams' histories; this is a limited proxy, not a complete league-wide average."
          },
          note: "V2.1 is experimental and not yet validated. It adjusts expected goals using a recent same-league scoring baseline when at least 6 unique fixtures are available; otherwise it falls back to V1. Probabilities are estimates, not guarantees."
        };
        let trackingSaveStatus = "storage_not_configured";
        if (env.JUDY_PREDICTIONS) {
          try { trackingSaveStatus = await storePrediction(env, result); }
          catch { trackingSaveStatus = "save_failed"; }
        }
        result.tracking = { saveStatus: trackingSaveStatus };
        ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(result), {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
        })));
        return reply(result);
      } catch (error) {
        return reply({
          error: error.message || "Could not build fixture analysis",
          providerStatus: error.status || null,
          details: error.details || null
        }, error.status || 502);
      }
    }

    if (url.pathname === "/api/highlightly-diagnostics") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      const date = url.searchParams.get("date");
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return reply({ app: "JUDY AI", success: false, error: "Date must use YYYY-MM-DD format" }, 400);
      }
      if (!env.HIGHLIGHTLY_API_KEY) {
        return reply({
          app: "JUDY AI",
          success: false,
          provider: "Highlightly",
          configured: false,
          message: "HIGHLIGHTLY_API_KEY is not configured in the Worker environment."
        }, 200);
      }
      try {
        const apiUrl = new URL("https://soccer.highlightly.net/matches");
        apiUrl.searchParams.set("date", date);
        apiUrl.searchParams.set("timezone", "Africa/Nairobi");
        apiUrl.searchParams.set("limit", "50");
        apiUrl.searchParams.set("offset", "0");
        const upstream = await fetch(apiUrl.toString(), {
          headers: { "x-rapidapi-key": env.HIGHLIGHTLY_API_KEY, "Accept": "application/json" }
        });
        const raw = await upstream.text();
        let body;
        try { body = JSON.parse(raw); }
        catch {
          return reply({
            app: "JUDY AI", success: false, provider: "Highlightly",
            configured: true, providerStatus: upstream.status,
            message: "Highlightly returned an unreadable response."
          }, 502);
        }
        const rows = Array.isArray(body) ? body :
          (body && Array.isArray(body.data) ? body.data :
          (body && Array.isArray(body.matches) ? body.matches : []));
        const sample = rows.slice(0, 3).map(match => ({
          id: match.id || match.matchId || null,
          keys: Object.keys(match || {}).slice(0, 25),
          date: match.date || match.startDate || match.startingAt || match.starting_at || null,
          home: match.homeTeam && (match.homeTeam.name || match.homeTeam) || match.home && (match.home.name || match.home) || null,
          away: match.awayTeam && (match.awayTeam.name || match.awayTeam) || match.away && (match.away.name || match.away) || null
        }));
        return reply({
          app: "JUDY AI",
          success: upstream.ok,
          provider: "Highlightly",
          configured: true,
          providerStatus: upstream.status,
          date,
          timezone: "Africa/Nairobi",
          total: rows.length,
          responseKeys: Object.keys(body || {}),
          plan: body && body.plan ? body.plan : null,
          pagination: body && body.pagination ? body.pagination : null,
          rateLimit: {
            limit: upstream.headers.get("x-ratelimit-requests-limit"),
            remaining: upstream.headers.get("x-ratelimit-requests-remaining")
          },
          sample,
          message: upstream.ok
            ? (rows.length ? "Highlightly returned fixtures for this date." : "Highlightly returned no fixtures for this date.")
            : "Highlightly rejected the request. Check the key, product subscription and API coverage."
        }, upstream.ok ? 200 : 502);
      } catch (error) {
        return reply({
          app: "JUDY AI", success: false, provider: "Highlightly",
          configured: true, message: "Highlightly diagnostic request failed.",
          details: error && error.message ? error.message : String(error)
        }, 502);
      }
    }

    if (url.pathname === "/api/thesportsdb-diagnostics") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      const date = url.searchParams.get("date");
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return reply({ app: "JUDY AI", success: false, error: "Date must use YYYY-MM-DD format" }, 400);
      }
      try {
        const apiUrl = new URL("https://www.thesportsdb.com/api/v1/json/123/eventsday.php");
        apiUrl.searchParams.set("d", date);
        apiUrl.searchParams.set("s", "Soccer");
        const upstream = await fetch(apiUrl.toString(), {
          headers: { "Accept": "application/json" }
        });
        const raw = await upstream.text();
        let body;
        try { body = JSON.parse(raw); }
        catch {
          return reply({
            app: "JUDY AI", success: false, provider: "TheSportsDB",
            providerStatus: upstream.status,
            message: "TheSportsDB returned unreadable data."
          }, 502);
        }
        const rows = Array.isArray(body && body.events) ? body.events : [];
        const sample = rows.slice(0, 5).map(event => ({
          id: event.idEvent || null,
          date: event.dateEvent || null,
          time: event.strTime || null,
          home: event.strHomeTeam || null,
          away: event.strAwayTeam || null,
          league: event.strLeague || null,
          sport: event.strSport || null,
          status: event.strStatus || null
        }));
        return reply({
          app: "JUDY AI",
          success: upstream.ok,
          provider: "TheSportsDB",
          configured: true,
          authentication: "Public free key; no user secret required",
          providerStatus: upstream.status,
          date,
          timezone: "Provider event date; kickoff timezone will be normalized after validation",
          total: rows.length,
          responseKeys: Object.keys(body || {}),
          sample,
          message: upstream.ok
            ? (rows.length ? "TheSportsDB returned soccer events for this date." : "TheSportsDB returned no soccer events for this date.")
            : "TheSportsDB rejected the request."
        }, upstream.ok ? 200 : 502);
      } catch (error) {
        return reply({
          app: "JUDY AI", success: false, provider: "TheSportsDB",
          message: "TheSportsDB diagnostic request failed.",
          details: error && error.message ? error.message : String(error)
        }, 502);
      }
    }

    if (url.pathname === "/api/provider-diagnostics") {
      if (request.method !== "GET") return reply({ error: "GET method required" }, 405);
      if (!env.SPORTMONKS_API_TOKEN) return reply({ success: false, error: "Sportmonks API token is not configured" }, 500);
      const date = url.searchParams.get("date");
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return reply({ success: false, error: "Date must use YYYY-MM-DD format" }, 400);
      }
      async function inspectProvider(path, timezone) {
        const apiUrl = new URL("https://api.sportmonks.com/v3/football/" + path);
        apiUrl.searchParams.set("api_token", env.SPORTMONKS_API_TOKEN);
        apiUrl.searchParams.set("include", "participants;league;state");
        apiUrl.searchParams.set("per_page", "50");
        apiUrl.searchParams.set("page", "1");
        if (timezone) apiUrl.searchParams.set("timezone", timezone);
        const upstream = await fetch(apiUrl.toString(), { headers: { "Accept": "application/json" } });
        const raw = await upstream.text();
        let body;
        try { body = JSON.parse(raw); }
        catch { return { httpStatus: upstream.status, readableJson: false }; }
        const plans = Array.isArray(body.subscription) ? body.subscription.flatMap(item =>
          Array.isArray(item.plans) ? item.plans.map(plan => plan.plan) : []
        ) : [];
        return {
          httpStatus: upstream.status,
          responseKeys: Object.keys(body),
          dataCount: Array.isArray(body.data) ? body.data.length : null,
          dataType: Array.isArray(body.data) ? "array" : typeof body.data,
          pagination: body.pagination || null,
          timezone: body.timezone || null,
          subscriptionPlans: [...new Set(plans)],
          rateLimit: body.rate_limit ? {
            remaining: body.rate_limit.remaining,
            resetsInSeconds: body.rate_limit.resets_in_seconds
          } : null,
          errors: body.errors || null,
          message: body.message || null
        };
      }
      try {
        const [dateEndpoint, rangeEndpoint] = await Promise.all([
          inspectProvider("fixtures/date/" + date, "Africa/Nairobi"),
          inspectProvider("fixtures/between/" + date + "/" + date, null)
        ]);
        return reply({
          app: "JUDY AI",
          success: true,
          provider: "Sportmonks",
          date,
          note: "No API token or private credentials are included in this diagnostic.",
          dateEndpoint,
          rangeEndpoint
        });
      } catch (error) {
        return reply({ app: "JUDY AI", success: false, error: "Sportmonks diagnostic request failed", details: error.message }, 502);
      }
    }

    if (url.pathname !== "/api/matches") {
      return reply({ error: "Route not found" }, 404);
    }

    if (request.method !== "GET") {
      return reply({ error: "GET method required" }, 405);
    }

    if (!env.SPORTMONKS_API_TOKEN) {
      return reply({ error: "Sportmonks API token is not configured" }, 500);
    }

    const date = url.searchParams.get("date");
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return reply({ error: "Date must use YYYY-MM-DD format" }, 400);
    }

    const cache = caches.default;
    // v11 invalidates cached API responses and exposes a distinct build marker.
    const cacheKey = new Request("https://judy-ai-cache.example/sportmonks/matches/v19/" + date);
    const cached = await cache.match(cacheKey);
    if (cached) {
      return new Response(cached.body, {
        status: cached.status,
        headers: { ...Object.fromEntries(cached.headers), "Access-Control-Allow-Origin": WEBSITE_ORIGIN }
      });
    }

    try {
      const maxPages = 20;
      async function fetchDatePages(requestDate, timezone) {
        const rows = [];
        let pageNumber = 1;
        let pagination = null;
        while (pageNumber <= maxPages) {
          const apiUrl = new URL("https://api.sportmonks.com/v3/football/fixtures/date/" + requestDate);
          apiUrl.searchParams.set("api_token", env.SPORTMONKS_API_TOKEN);
          apiUrl.searchParams.set("include", "participants;league;scores;state;venue");
          apiUrl.searchParams.set("per_page", "50");
          apiUrl.searchParams.set("page", String(pageNumber));
          if (timezone) apiUrl.searchParams.set("timezone", timezone);
          const upstream = await fetch(apiUrl.toString(), { headers: { "Accept": "application/json" } });
          const raw = await upstream.text();
          let data;
          try { data = JSON.parse(raw); }
          catch { throw new Error("Sportmonks returned unreadable data (HTTP " + upstream.status + ") for " + requestDate + "."); }
          if (!upstream.ok) {
            const error = new Error("Sportmonks request failed (HTTP " + upstream.status + ") for " + requestDate + ".");
            error.status = upstream.status;
            error.details = data;
            throw error;
          }
          const pageRows = Array.isArray(data.data) ? data.data : [];
          rows.push(...pageRows);
          pagination = data.pagination || pagination;
          if (!pagination || pagination.has_more !== true || pageRows.length === 0) break;
          pageNumber++;
        }
        return { rows, pagination, pagesFetched: Math.min(pageNumber, maxPages), pageLimitReached: pageNumber > maxPages && Boolean(pagination && pagination.has_more) };
      }

      // First ask Sportmonks for the exact Nairobi calendar day.
      let primary = await fetchDatePages(date, "Africa/Nairobi");
      let matches = primary.rows;
      let source = "nairobi_timezone";
      let fallbackDatesChecked = [];

      // Some provider plans/data feeds can return an empty timezone-scoped day
      // while UTC date partitions still contain those same fixtures. Check the
      // adjacent UTC dates and retain only kick-offs that fall on the Nairobi day.
      if (!matches.length) {
        source = "utc_date_fallback";
        const base = new Date(date + "T12:00:00Z");
        const utcDates = [-1, 0, 1].map(offset => {
          const d = new Date(base);
          d.setUTCDate(d.getUTCDate() + offset);
          return d.toISOString().slice(0, 10);
        });
        const fallbackRows = [];
        for (const utcDate of utcDates) {
          fallbackDatesChecked.push(utcDate);
          const page = await fetchDatePages(utcDate, null);
          fallbackRows.push(...page.rows);
        }
        const formatter = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit"
        });
        const unique = new Map();
        for (const fixture of fallbackRows) {
          const kickoffMs = fixtureKickoffMs(fixture);
          const kickoff = Number.isFinite(kickoffMs) ? new Date(kickoffMs) : null;
          if (!kickoff || Number.isNaN(kickoff.getTime())) continue;
          const localDate = formatter.format(kickoff);
          if (localDate === date && fixture.id != null) unique.set(String(fixture.id), fixture);
        }
        matches = [...unique.values()];
      }

      // Free fallback 1: OpenLigaDB provides keyless schedules for several
      // major competitions. Cache each season response for 24 hours so JUDY
      // does not repeatedly poll a community-funded service.
      let fixtureSource = "Sportmonks";
      let fallbackNote = null;
      const openLigaDiagnostics = [];
      const openLigaCatalogueDiagnostics = { httpStatus: null, cacheHit: false, discovered: 0, added: 0 };
      {
        const openLigaRows = [];
        const season = Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) < 7 ? 1 : 0);
        const leagues = [
          { shortcut: "pl", name: "Premier League", country: "England" },
          { shortcut: "la1", name: "LaLiga", country: "Spain" },
          { shortcut: "bl1", name: "Bundesliga", country: "Germany" },
          { shortcut: "ucl", name: "UEFA Champions League", country: "Europe" }
        ];
        // Discover additional competitions from OpenLigaDB instead of guessing
        // shortcuts. Cache the season catalogue for 24 hours and limit requests.
        try {
          const catalogueKey = new Request("https://judy-ai-cache.example/openligadb/available/v2/" + season);
          const cachedCatalogue = await caches.default.match(catalogueKey);
          let availableLeagues = [];
          if (cachedCatalogue) {
            openLigaCatalogueDiagnostics.cacheHit = true;
            const catalogueBody = await cachedCatalogue.json();
            availableLeagues = Array.isArray(catalogueBody) ? catalogueBody : [];
          } else {
            const catalogueResponse = await fetch("https://api.openligadb.de/getavailableleagues/" + season, {
              headers: { "Accept": "application/json" }
            });
            openLigaCatalogueDiagnostics.httpStatus = catalogueResponse.status;
            if (catalogueResponse.ok) {
              const catalogueBody = await catalogueResponse.json();
              availableLeagues = Array.isArray(catalogueBody) ? catalogueBody : [];
              await caches.default.put(catalogueKey, new Response(JSON.stringify(availableLeagues), {
                headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
              }));
            }
          }
          openLigaCatalogueDiagnostics.discovered = availableLeagues.length;
          openLigaCatalogueDiagnostics.availableCompetitionNames = availableLeagues
            .map(item => String(item && item.leagueName || "").trim())
            .filter(Boolean).slice(0, 30);
          const wantedCompetition = /serie\s*a|ligue\s*1|eredivisie|primeira\s*liga|europa\s*league|conference\s*league|(?:efl|english football league)\s+championship|scottish\s*premier|belgian\s*(pro|first)|super\s*league|(?:2\.?\s*(?:fußball[-\s]*)?bundesliga|bundesliga\s*2)|3\.?\s*liga|segunda\s*division|serie\s*b|ligue\s*2/i;
          openLigaCatalogueDiagnostics.selectedCompetitions = leagues.map(item => ({ shortcut: item.shortcut, name: item.name }));
        const existingShortcuts = new Set(leagues.map(item => item.shortcut.toLowerCase()));
          for (const item of availableLeagues) {
            const shortcut = String(item && item.leagueShortcut || "").trim();
            const name = String(item && item.leagueName || "").trim();
            if (!shortcut || !name || existingShortcuts.has(shortcut.toLowerCase()) || !wantedCompetition.test(name)) continue;
            const country = /serie\s*a|serie\s*b/i.test(name) ? "Italy" :
              /ligue\s*1|ligue\s*2/i.test(name) ? "France" :
              /eredivisie/i.test(name) ? "Netherlands" :
              /primeira\s*liga/i.test(name) ? "Portugal" :
              /scottish/i.test(name) ? "Scotland" :
              /belgian/i.test(name) ? "Belgium" : "Europe";
            leagues.push({ shortcut, name, country });
            existingShortcuts.add(shortcut.toLowerCase());
            openLigaCatalogueDiagnostics.added++;
            if (leagues.length >= 16) break;
          }
        } catch (catalogueError) {
          openLigaCatalogueDiagnostics.error = String(catalogueError && catalogueError.message || catalogueError).slice(0, 180);
        }
        // OpenLigaDB is community-maintained. Keep its Champions League
        // schedule as a clearly labelled community-source feed; users should
        // verify fixture details against official competition information.
        const kickoffFormatter = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit"
        });
        let openLigaResultLookups = 0;
        for (const league of leagues) {
          try {
            const apiUrl = "https://api.openligadb.de/getmatchdata/" + league.shortcut + "/" + season;
            const cacheKey = new Request("https://judy-ai-cache.example/openligadb/v2/" + league.shortcut + "/" + season);
            let rows = [];
            let httpStatus = null;
            let cacheHit = false;
            const cachedLeague = await caches.default.match(cacheKey);
            if (cachedLeague) {
              cacheHit = true;
              const cachedBody = await cachedLeague.json();
              rows = Array.isArray(cachedBody) ? cachedBody : [];
            } else {
              const upstream = await fetch(apiUrl, { headers: { "Accept": "application/json" } });
              httpStatus = upstream.status;
              if (upstream.ok) {
                const body = await upstream.json();
                rows = Array.isArray(body) ? body : [];
                await caches.default.put(cacheKey, new Response(JSON.stringify(rows), {
                  headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
                }));
              }
            }
            const rowsForDate = rows.filter(row => {
              if (!row || !row.matchID || !row.team1 || !row.team2) return false;
              const rawUtc = row.matchDateTimeUTC || null;
              const kickoff = rawUtc ? new Date(rawUtc) : null;
              const localDate = kickoff && !Number.isNaN(kickoff.getTime())
                ? kickoffFormatter.format(kickoff) : String(row.matchDateTime || "").slice(0, 10);
              return localDate === date;
            });
            // Season schedule feeds omit score breakdowns. Fetch cached match
            // details for completed fixtures so yesterday's FT and HT results
            // are available to the fixture cards.
            const detailTargets = rowsForDate.filter(row =>
              row.matchIsFinished === true && !Array.isArray(row.matchResults)
            ).slice(0, Math.max(0, 20 - openLigaResultLookups));
            openLigaResultLookups += detailTargets.length;
            const resultDetails = new Map();
            await Promise.all(detailTargets.map(async row => {
              const resultKey = new Request("https://judy-ai-cache.example/openligadb/result/v1/" + String(row.matchID));
              try {
                const cachedResult = await caches.default.match(resultKey);
                if (cachedResult) {
                  resultDetails.set(String(row.matchID), await cachedResult.json());
                  return;
                }
                const resultResponse = await fetch("https://api.openligadb.de/getmatchdata/" + String(row.matchID), {
                  headers: { "Accept": "application/json" }
                });
                if (!resultResponse.ok) return;
                const resultBody = await resultResponse.json();
                resultDetails.set(String(row.matchID), resultBody);
                await caches.default.put(resultKey, new Response(JSON.stringify(resultBody), {
                  headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
                }));
              } catch (detailError) {
                // Keep the fixture visible even when its separate score lookup fails.
              }
            }));
            let dateMatches = 0;
            for (const row of rowsForDate) {
              if (!row || !row.matchID || !row.team1 || !row.team2) continue;
              const rawUtc = row.matchDateTimeUTC || null;
              const kickoff = rawUtc ? new Date(rawUtc) : null;
              const localDate = kickoff && !Number.isNaN(kickoff.getTime())
                ? kickoffFormatter.format(kickoff) : String(row.matchDateTime || "").slice(0, 10);
              if (localDate !== date) continue;
              dateMatches++;
              const kickoffLabel = kickoff && !Number.isNaN(kickoff.getTime())
                ? new Intl.DateTimeFormat("en-KE", {
                    timeZone: "Africa/Nairobi", hour: "2-digit", minute: "2-digit", hour12: true
                  }).format(kickoff) + " EAT"
                : (row.matchDateTime ? String(row.matchDateTime).slice(11, 16) + " (provider time; timezone unverified)" : "Kick-off time TBC");
              const homeTeam = row.team1.teamName || "Home team";
              const rawAwayTeam = row.team2.teamName || "Away team";
              const detailedRow = resultDetails.get(String(row.matchID)) || row;
              const resultRows = Array.isArray(row.matchResults) ? row.matchResults :
                (Array.isArray(detailedRow.matchResults) ? detailedRow.matchResults : []);
              const halfTimeResult = resultRows.find(result =>
                String(result.resultTypeKind || "").toLowerCase() === "halftime" ||
                Number(result.resultTypeID) === 1 ||
                /half.?time|halbzeit/i.test(String(result.resultName || ""))
              );
              const fullTimeResult = resultRows.find(result =>
                String(result.resultTypeKind || "").toLowerCase() === "after90minutes" ||
                Number(result.resultTypeID) === 2 ||
                /full.?time|endergebnis|endstand/i.test(String(result.resultName || ""))
              );
              const validScore = result => result &&
                Number.isFinite(Number(result.pointsTeam1)) &&
                Number.isFinite(Number(result.pointsTeam2));
              // Correct a confirmed community-feed error against the official
              // UEFA fixture list. Keep this narrow and auditable by date/team.
              const correction = verifiedOpenLigaCorrection(date, homeTeam);
              const finished = row.matchIsFinished === true || detailedRow.matchIsFinished === true;
              openLigaRows.push({
                id: "openligadb:" + String(row.matchID),
                fixtureSource: "OpenLigaDB",
                predictionsSupported: !correction,
                date,
                kickoffLabel,
                homeTeam,
                awayTeam: correction ? correction.awayTeam : rawAwayTeam,
                homeLogo: row.team1.teamIconUrl || "",
                awayLogo: row.team2.teamIconUrl || "",
                homeGoals: !correction && finished && validScore(fullTimeResult) ? Number(fullTimeResult.pointsTeam1) : null,
                awayGoals: !correction && finished && validScore(fullTimeResult) ? Number(fullTimeResult.pointsTeam2) : null,
                halfTimeHomeGoals: !correction && finished && validScore(halfTimeResult) ? Number(halfTimeResult.pointsTeam1) : null,
                halfTimeAwayGoals: !correction && finished && validScore(halfTimeResult) ? Number(halfTimeResult.pointsTeam2) : null,
                dataNote: correction ? "Opponent corrected against official UEFA fixture list; prediction disabled because the provider's fixture ID maps to different teams." :
                  (finished && !validScore(fullTimeResult) ? "The provider marks this match as finished, but no verified full-time score is available. JUDY will not assume 0–0." :
                  (finished && !validScore(halfTimeResult) ? "The full-time result is available, but the provider has not supplied a verified half-time score." : null)),
                league: { name: row.leagueName || league.name },
                country: league.country,
                status: finished ? "Finished" : "Scheduled"
              });
            }
            openLigaDiagnostics.push({
              league: league.shortcut,
              season,
              httpStatus,
              cacheHit,
              rows: rows.length,
              matchesForRequestedDate: dateMatches
            });
          } catch (openLigaError) {
            openLigaDiagnostics.push({
              league: league.shortcut,
              season,
              error: openLigaError && openLigaError.message ? openLigaError.message : String(openLigaError)
            });
          }
        }
        const normaliseFixtureTeam = value => String(value || "")
          .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
          .toLowerCase().replace(/\b(fc|cf|afc|sc|ac)\b/g, "")
          .replace(/[^a-z0-9]/g, "");
        const fixtureTeamForDedupe = (row, side) => {
          if (row && row[side + "Team"]) return row[side + "Team"];
          const participants = Array.isArray(row && row.participants) ? row.participants : [];
          const participant = participants.find(item => item && item.meta && item.meta.location === side);
          return participant && (participant.name || participant.short_code) || "";
        };
        const teamNamesMatch = (left, right) => {
          const a = normaliseFixtureTeam(left);
          const b = normaliseFixtureTeam(right);
          return a === b || (Math.min(a.length, b.length) >= 7 && (a.includes(b) || b.includes(a)));
        };
        const knownFixtureKeys = new Set(matches.map(row =>
          date + "|" + normaliseFixtureTeam(fixtureTeamForDedupe(row, "home")) + "|" +
          normaliseFixtureTeam(fixtureTeamForDedupe(row, "away"))
        ));
        const uniqueOpenLiga = new Map(openLigaRows.map(row => [row.id, row]));
        for (const row of uniqueOpenLiga.values()) {
          const homeKey = normaliseFixtureTeam(row.homeTeam);
          const awayKey = normaliseFixtureTeam(row.awayTeam);
          const duplicate = [...knownFixtureKeys].some(existing => {
            const [existingDate, existingHome, existingAway] = existing.split("|");
            return existingDate === date && teamNamesMatch(homeKey, existingHome) && teamNamesMatch(awayKey, existingAway);
          });
          if (duplicate) continue;
          knownFixtureKeys.add(date + "|" + homeKey + "|" + awayKey);
          matches.push(row);
        }
        if (uniqueOpenLiga.size) {
          const hasSportmonks = matches.some(row => row && row.fixtureSource === "Sportmonks");
          fixtureSource = hasSportmonks ? "Sportmonks + OpenLigaDB" : "OpenLigaDB";
          source = hasSportmonks ? "combined_provider_feeds" : "openligadb_fallback";
          fallbackNote = "JUDY merges available Sportmonks fixtures with free OpenLigaDB community schedules. Coverage is broader but not exhaustive worldwide; community data may be incomplete. Predictions are enabled only for fixture sources with verified team-history mapping; bookmaker odds may be unavailable.";
        }
      }

      // Free fallback 2: OpenFootball publishes public-domain JSON schedules
      // without API keys. Merge only fixtures missing from the current free
      // fallback set; never convert these IDs into Sportmonks prediction IDs.
      const openFootballDiagnostics = [];
      {
        const openFootballSeason = Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) < 7 ? 1 : 0);
        const seasonFolder = openFootballSeason + "-" + String(openFootballSeason + 1).slice(-2);
        const competitions = [
          { code: "en.1", name: "Premier League", country: "England" },
          { code: "de.1", name: "Bundesliga", country: "Germany" },
          { code: "es.1", name: "La Liga", country: "Spain" },
          { code: "it.1", name: "Serie A", country: "Italy" },
          { code: "fr.1", name: "Ligue 1", country: "France" },
          { code: "nl.1", name: "Eredivisie", country: "Netherlands" },
          { code: "pt.1", name: "Primeira Liga", country: "Portugal" }
        ];
        const normaliseTeam = value => String(value || "")
          .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
          .toLowerCase().replace(/\b(fc|cf|afc|sc|ac)\b/g, "")
          .replace(/[^a-z0-9]/g, "");
        const teamNamesMatch = (left, right) => {
          const a = normaliseTeam(left);
          const b = normaliseTeam(right);
          return a === b || (Math.min(a.length, b.length) >= 7 && (a.includes(b) || b.includes(a)));
        };
        // This helper is local to the OpenFootball merge scope. Sportmonks
        // fixtures expose team names through participants, not homeTeam/awayTeam.
        const fixtureTeamForDedupe = (row, side) => {
          if (row && row[side + "Team"]) return row[side + "Team"];
          const participants = Array.isArray(row && row.participants) ? row.participants : [];
          const participant = participants.find(item => item && item.meta && item.meta.location === side);
          return participant && (participant.name || participant.short_code) || "";
        };
        const knownFixtures = new Set(matches.map(match =>
          date + "|" + normaliseTeam(fixtureTeamForDedupe(match, "home")) + "|" +
          normaliseTeam(fixtureTeamForDedupe(match, "away"))
        ));
        for (const competition of competitions) {
          try {
            const cacheKey = new Request("https://judy-ai-cache.example/openfootball/v2/" + seasonFolder + "/" + competition.code);
            const cached = await caches.default.match(cacheKey);
            let rows = [];
            let httpStatus = null;
            let cacheHit = false;
            if (cached) {
              cacheHit = true;
              const cachedBody = await cached.json();
              rows = Array.isArray(cachedBody) ? cachedBody : [];
            } else {
              const apiUrl = "https://raw.githubusercontent.com/openfootball/football.json/master/" + seasonFolder + "/" + competition.code + ".json";
              const upstream = await fetch(apiUrl, { headers: { "Accept": "application/json" } });
              httpStatus = upstream.status;
              if (upstream.ok) {
                const body = await upstream.json();
                rows = body && Array.isArray(body.matches) ? body.matches : [];
                await caches.default.put(cacheKey, new Response(JSON.stringify(rows), {
                  headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
                }));
              }
            }
            let dateMatches = 0;
            for (let index = 0; index < rows.length; index++) {
              const row = rows[index];
              if (!row || row.date !== date || !row.team1 || !row.team2) continue;
              dateMatches++;
              const homeKey = normaliseTeam(row.team1);
              const awayKey = normaliseTeam(row.team2);
              const duplicate = [...knownFixtures].some(existing => {
                const [existingDate, existingHome, existingAway] = existing.split("|");
                return existingDate === date && teamNamesMatch(homeKey, existingHome) && teamNamesMatch(awayKey, existingAway);
              });
              if (duplicate) continue;
              const dedupeKey = date + "|" + homeKey + "|" + awayKey;
              knownFixtures.add(dedupeKey);
              const hasFullTimeScore = Boolean(row.score && Array.isArray(row.score.ft));
              const timeText = row.time
                ? String(row.time).slice(0, 5) + " (provider local; timezone unverified)"
                : "Kick-off time TBC";
              matches.push({
                id: "openfootball:" + competition.code + ":" + date + ":" + index,
                fixtureSource: "OpenFootball",
                predictionsSupported: false,
                date,
                kickoffLabel: timeText,
                homeTeam: row.team1,
                awayTeam: row.team2,
                league: { name: competition.name },
                country: competition.country,
                status: hasFullTimeScore ? "Finished" : "Scheduled"
              });
            }
            openFootballDiagnostics.push({
              competition: competition.code,
              httpStatus,
              cacheHit,
              rows: rows.length,
              matchesForRequestedDate: dateMatches
            });
          } catch (openFootballError) {
            openFootballDiagnostics.push({
              competition: competition.code,
              error: openFootballError && openFootballError.message ? openFootballError.message : String(openFootballError)
            });
          }
        }
        const openFootballCount = matches.filter(match => match.fixtureSource === "OpenFootball").length;
        if (openFootballCount) {
          const sourceNames = [...new Set(matches.map(match => match && match.fixtureSource).filter(Boolean))];
          fixtureSource = sourceNames.join(" + ") || "OpenFootball";
          source = sourceNames.length > 1 ? "combined_provider_feeds" : "openfootball_fallback";
          fallbackNote = (fallbackNote ? fallbackNote + " " : "") +
            "Also includes OpenFootball public-domain schedules for selected European leagues. Coverage may be incomplete; kickoff timezone is not supplied by this source. Predictions and bookmaker odds are disabled for these fixtures.";
        }
      }

      // Free fallback 3: TheSportsDB can supply a small fixture list when
      // all earlier sources have no matching fixtures for this date.
      // Its event IDs are not Sportmonks fixture IDs, so predictions and
      // bookmaker odds must remain disabled for these rows.
      if (!matches.length) {
        try {
          const fallbackUrl = new URL("https://www.thesportsdb.com/api/v1/json/123/eventsday.php");
          fallbackUrl.searchParams.set("d", date);
          fallbackUrl.searchParams.set("s", "Soccer");
          const fallbackResponse = await fetch(fallbackUrl.toString(), {
            headers: { "Accept": "application/json" }
          });
          if (fallbackResponse.ok) {
            const fallbackBody = await fallbackResponse.json();
            const events = Array.isArray(fallbackBody && fallbackBody.events) ? fallbackBody.events : [];
            matches = events.filter(event => event && event.idEvent && event.strHomeTeam && event.strAwayTeam)
              .map(event => ({
                id: String(event.idEvent),
                fixtureSource: "TheSportsDB",
                predictionsSupported: false,
                date: event.dateEvent || date,
                kickoffLabel: event.strTime ? event.strTime + " (provider time; timezone unverified)" : "Kick-off time TBC",
                homeTeam: event.strHomeTeam,
                awayTeam: event.strAwayTeam,
                league: { name: event.strLeague || "Football" },
                country: event.strCountry || "Worldwide",
                status: event.strStatus || "Scheduled"
              }));
            if (matches.length) {
              fixtureSource = "TheSportsDB";
              source = "thesportsdb_fallback";
              fallbackNote = "Limited free fallback coverage. Predictions and bookmaker odds are unavailable for these fixtures until verified team history and provider fixture mapping are available.";
            } else {
              fallbackNote = "Sportmonks returned no fixtures and TheSportsDB had no events for this date.";
            }
          } else {
            fallbackNote = "Sportmonks returned no fixtures; TheSportsDB fallback request failed (HTTP " + fallbackResponse.status + ").";
          }
        } catch (fallbackError) {
          fallbackNote = "Sportmonks returned no fixtures; TheSportsDB fallback was unavailable: " +
            (fallbackError && fallbackError.message ? fallbackError.message : String(fallbackError));
        }
      }

      const result = {
        app: "JUDY AI",
        success: true,
        backendVersion: "multi-source-fixtures-v5",
        buildMarker: "preview-tracking-round-robin-2026-11-26-06",
        provider: fixtureSource,
        date,
        timezone: "Africa/Nairobi",
        total: matches.length,
        source,
        fallbackDatesChecked,
        fallbackNote,
        openLigaDiagnostics,
        openLigaCatalogueDiagnostics,
        openFootballDiagnostics,
        predictionsSupported: matches.some(match => match && match.predictionsSupported !== false && (match.fixtureSource === "Sportmonks" || match.fixtureSource === "OpenLigaDB" || !match.fixtureSource)),
        pagination: {
          pages_fetched: primary.pagesFetched,
          page_limit_reached: primary.pageLimitReached,
          provider: primary.pagination || null
        },
        fixtures: matches,
        matches
      };
      ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(result), {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=" + CACHE_TTL }
      })));
      return reply(result);
    } catch (error) {
      return reply({ error: "Could not connect to Sportmonks", details: error.message }, 502);
    }
  }
};
