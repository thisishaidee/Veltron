import { runFinalizedIndexer } from "./collector.js";

const MAX_PAGE_SIZE = 100;
// The collector runs every minute and can ingest far more blocks per tick
// than NEAR produces in a minute, so a healthy cursor is only a couple of
// minutes old. Past this age the recorded window may still be internally
// complete, but it no longer proves completeness against the live chain.
const STALE_AFTER_MS = 15 * 60 * 1000;
const PUBLIC_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "Accept",
  "access-control-max-age": "86400"
};

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

function isSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function encodeCursor(row) {
  const raw = JSON.stringify([row.block_height, row.receipt_index, row.log_index]);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeCursor(value) {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = JSON.parse(atob(normalized));
    if (!Array.isArray(decoded) || decoded.length !== 3 || !decoded.every(isSafeInteger)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function rowToEvent(row) {
  return {
    event_id: [row.network, row.contract_id, row.receipt_id, row.log_index].join(":"),
    network: row.network,
    contract_id: row.contract_id,
    event: row.event_type,
    version: row.event_version,
    data: JSON.parse(row.payload_json).data[0],
    provenance: {
      block_height: row.block_height,
      block_hash: row.block_hash,
      block_timestamp_ns: row.block_timestamp_ns,
      transaction_hash: row.transaction_hash,
      receipt_id: row.receipt_id,
      receipt_index: row.receipt_index,
      log_index: row.log_index,
      receipt_status: row.receipt_status
    }
  };
}

async function getEvents(request, env) {
  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get("limit") || 50);
  const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(MAX_PAGE_SIZE, limitRaw)) : 50;
  const filters = ["network = ?", "contract_id = ?"];
  const values = [env.NETWORK, env.TREASURY_ACCOUNT];
  for (const [param, column] of [["type", "event_type"], ["actor", "actor_id"], ["transfer_id", "transfer_id"], ["commitment_id", "commitment_id"]]) {
    const value = url.searchParams.get(param);
    if (value) { filters.push(column + " = ?"); values.push(value.slice(0, 256)); }
  }
  const cursorValue = url.searchParams.get("cursor");
  if (cursorValue) {
    const cursor = decodeCursor(cursorValue);
    if (!cursor) return jsonResponse({ error: "Invalid pagination cursor" }, 400, PUBLIC_CORS_HEADERS);
    filters.push("(block_height, receipt_index, log_index) < (?, ?, ?)");
    values.push(...cursor);
  }
  const rows = await env.AUDIT_DB.prepare(`
    SELECT * FROM audit_events WHERE ${filters.join(" AND ")}
    ORDER BY block_height DESC, receipt_index DESC, log_index DESC LIMIT ?
  `).bind(...values, limit + 1).all();
  const events = rows.results || [];
  const hasMore = events.length > limit;
  if (hasMore) events.pop();
  const watermark = await env.AUDIT_DB.prepare(
    "SELECT block_height, block_hash, block_timestamp_ns, coverage_start_height, finalized_head_height, history_complete FROM indexer_cursors WHERE network = ? AND contract_id = ?"
  ).bind(env.NETWORK, env.TREASURY_ACCOUNT).first();

  const configuredStartHeight = Number(env.START_BLOCK_HEIGHT);
  const hasConfiguredStart = Number.isSafeInteger(configuredStartHeight);
  const hasRecordedStart = Boolean(watermark && watermark.coverage_start_height > 0);
  const coverageStartMatchesConfig = Boolean(
    hasRecordedStart && hasConfiguredStart &&
    watermark.coverage_start_height === configuredStartHeight
  );
  const recordedCoverageComplete = Boolean(
    watermark && watermark.history_complete === 1 && hasRecordedStart
  );
  const coverageMismatch = hasRecordedStart && hasConfiguredStart && !coverageStartMatchesConfig;
  const indexedThroughMs = watermark && /^\d+$/.test(String(watermark.block_timestamp_ns))
    ? Number(BigInt(watermark.block_timestamp_ns) / 1_000_000n)
    : null;
  const indexedThroughAgeMs = indexedThroughMs === null ? null : Date.now() - indexedThroughMs;
  const stale = indexedThroughAgeMs !== null && indexedThroughAgeMs > STALE_AFTER_MS;
  const liveHistoryComplete = recordedCoverageComplete && !stale;

  return jsonResponse({
    events: events.map(rowToEvent),
    next_cursor: hasMore && events.length ? encodeCursor(events[events.length - 1]) : null,
    page_size: limit,
    network: env.NETWORK,
    contract_id: env.TREASURY_ACCOUNT,
    indexing: {
      indexed_through: watermark ? {
        block_height: watermark.block_height,
        block_hash: watermark.block_hash,
        block_timestamp_ns: watermark.block_timestamp_ns
      } : null,
      coverage_start_height: hasRecordedStart ? watermark.coverage_start_height : null,
      configured_start_height: hasConfiguredStart ? configuredStartHeight : null,
      coverage_start_matches_config: coverageStartMatchesConfig,
      finalized_head_height: watermark && watermark.finalized_head_height > 0 ? watermark.finalized_head_height : null,
      stale,
      indexed_through_age_seconds: indexedThroughAgeMs === null ? null : Math.max(0, Math.floor(indexedThroughAgeMs / 1000)),
      // Completeness of the persisted window only. It must not be read as
      // completeness against the live chain or the configured boundary.
      recorded_history_complete: recordedCoverageComplete,
      // Live completeness also requires a fresh cursor. A complete window
      // that stopped advancing is stale, not complete.
      history_complete: liveHistoryComplete,
      coverage: coverageMismatch
        ? "coverage_start_mismatch"
        : stale
          ? "stale"
          : recordedCoverageComplete
            ? "complete_from_start_height"
            : hasRecordedStart
              ? "partial_or_unknown"
              : "awaiting_coverage_start",
      note: coverageMismatch
        ? "The recorded coverage window is complete only from block " + watermark.coverage_start_height +
          ", but the configured start is block " + configuredStartHeight +
          ". Requested coverage is not verified. The live cursor has been preserved; do not reset it to resolve this mismatch."
        : stale
          ? "The indexer is stale. It last indexed block " + watermark.block_height +
            ", so coverage is not complete against the live chain even if the recorded window was complete when it stopped. Do not treat this event list as current history until the cursor advances again."
          : recordedCoverageComplete
            ? "All finalized blocks from the recorded coverage start block through the recorded finalized head have been scanned. Earlier blocks are outside this coverage window."
            : hasRecordedStart
              ? "Backfill is in progress from the recorded coverage start block through the recorded finalized head."
              : "Awaiting the event-emitting treasury release block. The scheduled scan remains paused until its exact finalized block is configured."
    }
  }, 200, PUBLIC_CORS_HEADERS);
}

async function triggerIndexer(request, env) {
  const token = env.INDEXER_TRIGGER_TOKEN;
  if (request.method !== "POST" || !token || request.headers.get("authorization") !== "Bearer " + token) {
    return jsonResponse({ error: "Not found" }, 404);
  }
  try {
    const result = await runFinalizedIndexer(env);
    return jsonResponse({ ok: true, ...result }, 200);
  } catch (error) {
    console.error(JSON.stringify({ event: "audit_indexer_manual_run_failed", message: String(error.message || error) }));
    return jsonResponse({ error: "Indexer run failed" }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS" && ["/health", "/v1/events"].includes(url.pathname)) {
      return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "veltron-audit-indexer-api", network: env.NETWORK, contract_id: env.TREASURY_ACCOUNT }, 200, PUBLIC_CORS_HEADERS);
    }
    if (request.method === "GET" && url.pathname === "/v1/events") {
      try { return await getEvents(request, env); }
      catch { return jsonResponse({ error: "Unable to query audit history" }, 500, PUBLIC_CORS_HEADERS); }
    }
    if (url.pathname === "/internal/run-indexer") return await triggerIndexer(request, env);
    return jsonResponse({ error: "Not found" }, 404);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runFinalizedIndexer(env).then((result) => {
      console.log(JSON.stringify({ event: "audit_indexer_tick_complete", ...result }));
    }).catch((error) => {
      console.error(JSON.stringify({ event: "audit_indexer_tick_failed", message: String(error.message || error) }));
    }));
  }
};
