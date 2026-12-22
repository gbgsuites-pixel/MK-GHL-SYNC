// =============================================================================
// SYNC NOW QUEUE
// Manual syncs requested from the Mary Kay Sync page. Requests are saved in
// Supabase (sync_queue) and run one at a time by a single worker, so many
// clicks at once never open several Mary Kay browsers. The worker waits while
// another sync (the nightly run or an admin sync) is running.
// =============================================================================

const store = require("../ghlApp/store");
const { getClientById } = require("../core/config");
const orchestrator = require("./orchestrator");
const logger = require("../utils/logger");

const BUSY_RETRY_MS = 30 * 1000;

function cooldownMinutes() {
  const value = parseInt(process.env.SYNC_NOW_COOLDOWN_MINUTES, 10);
  return Number.isInteger(value) && value >= 0 ? value : 60;
}

let working = false;
let retryTimer = null;
let deps = {
  store,
  getClientById,
  isRunning: () => orchestrator.isRunning(),
  runSync: (client) => orchestrator.runSingleClientSync(client, { triggeredBy: "manual" })
};

function queueError(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

/**
 * When this client may queue another Sync Now, or null if it may now.
 */
function cooldownUntil(lastItem, now = Date.now(), minutes = cooldownMinutes()) {
  if (!lastItem || minutes === 0) return null;
  if (lastItem.status === "failed") return null; // a failed run can be retried
  const until = new Date(lastItem.requestedAt).getTime() + minutes * 60 * 1000;
  return until > now ? new Date(until).toISOString() : null;
}

/**
 * Place in line: 1 = next to run. 0 when running or not in the queue.
 */
function positionOf(items, id) {
  const waiting = items.filter(item => item.status === "queued");
  const index = waiting.findIndex(item => item.id === id);
  if (index < 0) return 0;
  const running = items.some(item => item.status === "running") || deps.isRunning();
  return index + 1 + (running ? 1 : 0);
}

/**
 * Current queue state for one client:
 * { item, position, availableAt } — item is the newest request.
 */
async function statusForClient(clientId) {
  const last = await deps.store.latestQueueItemForClient(clientId);
  if (!last) return { item: null, position: 0, availableAt: null };
  if (last.status === "queued" || last.status === "running") {
    const items = await deps.store.listQueueItems();
    return { item: last, position: positionOf(items, last.id), availableAt: null };
  }
  return { item: last, position: 0, availableAt: cooldownUntil(last) };
}

/**
 * Queue a Sync Now. Returns the queue status. Throws:
 *   CLIENT_NOT_ACTIVE  - the client cannot sync (no login, paused, invalid)
 *   SYNC_NOW_COOLDOWN  - a sync was requested too recently (availableAt set)
 * A request while one is already waiting returns that request.
 */
async function enqueue(client, { source = "client" } = {}) {
  if (!client?.id) throw queueError("This account is not connected yet.", "CLIENT_NOT_CONNECTED");
  if (client.status && client.status !== "active") {
    throw queueError(`This account is ${client.status}. It cannot sync right now.`, "CLIENT_NOT_ACTIVE");
  }

  const current = await statusForClient(client.id);
  if (current.item && ["queued", "running"].includes(current.item.status)) return current;
  if (source === "client" && current.availableAt) {
    throw queueError("Sync Now was used recently.", "SYNC_NOW_COOLDOWN", { availableAt: current.availableAt });
  }

  await deps.store.insertQueueItem({ clientId: client.id, locationId: client.locationId, source });
  kick();
  return statusForClient(client.id);
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    kick();
  }, BUSY_RETRY_MS);
  if (retryTimer.unref) retryTimer.unref();
}

/**
 * Run queued syncs one after another until the queue is empty.
 */
async function work() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      if (deps.isRunning()) {
        scheduleRetry();
        return;
      }
      const items = await deps.store.listQueueItems({ statuses: ["queued"] });
      const next = items[0];
      if (!next) return;

      const client = deps.getClientById(next.clientId);
      if (!client || (client.status && client.status !== "active")) {
        await deps.store.updateQueueItem(next.id, {
          status: "cancelled",
          error: client ? `Client is ${client.status}.` : "Client no longer exists.",
          finishedAt: new Date().toISOString()
        });
        continue;
      }

      await deps.store.updateQueueItem(next.id, { status: "running", startedAt: new Date().toISOString() });
      let status = "completed";
      let errorText = null;
      try {
        const result = await deps.runSync(client);
        if (result?.status === "already_running") {
          // Another sync started between the check and now: try again later.
          await deps.store.updateQueueItem(next.id, { status: "queued", startedAt: null });
          scheduleRetry();
          return;
        }
        const outcome = result?.results?.[0]?.status;
        if (outcome && !["completed", "partial_success", "no_contacts"].includes(outcome)) {
          status = "failed";
          errorText = result.results[0].error || outcome;
        }
      } catch (error) {
        status = "failed";
        errorText = error.message;
      }
      await deps.store.updateQueueItem(next.id, {
        status,
        error: errorText ? String(errorText).slice(0, 500) : null,
        finishedAt: new Date().toISOString()
      });
      logger.info(`[Sync Now] ${client.clientName}: ${status}.`, {
        category: "sync", operation: "sync_now", status: status === "completed" ? "succeeded" : "failed",
        clientId: client.id
      });
    }
  } catch (error) {
    logger.error(`[Sync Now] Queue worker error: ${error.message}`);
    scheduleRetry();
  } finally {
    working = false;
  }
}

function kick() {
  work().catch(error => logger.error(`[Sync Now] ${error.message}`));
}

/**
 * At startup: put syncs interrupted by a restart back in line and start.
 */
async function startQueue() {
  try {
    await deps.store.requeueInterrupted();
  } catch (error) {
    logger.warn(`[Sync Now] Queue not started: ${error.message}`);
    return false;
  }
  kick();
  return true;
}

function _setDeps(overrides) {
  deps = { ...deps, ...overrides };
}

module.exports = {
  enqueue,
  statusForClient,
  startQueue,
  kick,
  cooldownUntil,
  _work: work,
  _setDeps,
  _positionOf: positionOf
};
