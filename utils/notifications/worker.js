// Background worker for the notification outbox, backed by MongoDB only.
//
// - Jobs are claimed atomically (findOneAndUpdate), so several server
//   instances can run the worker at the same time without processing the same
//   job twice concurrently.
// - A claim is a lease: a job whose instance crashed is picked up again once
//   its lease expires.
// - Failures are retried with exponential backoff and jitter, a bounded number
//   of times; finished and failed jobs expire on their own (TTL).
// - Polling is adaptive: quick while there is work, slow when idle, plus an
//   immediate wake-up when a job is enqueued by this process.

const NotificationOutbox = require("../../models/NotificationOutbox");
const { notificationConfig } = require("./config");
const hub = require("./hub");
const service = require("./service");
const { currentBusinessDate } = require("../queryHelpers");

const LEASE_MS = 60 * 1000;
const BUSY_POLL_MS = 1000;
const IDLE_POLL_MS = 10 * 1000;
const BASE_BACKOFF_MS = 5 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

/** Delay before retry number `attempt` (1-based): exponential, capped, ±25 % jitter. */
function backoffDelay(attempt, random = Math.random) {
  const exponential = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = exponential * 0.25 * (random() * 2 - 1);
  return Math.max(1000, Math.round(exponential + jitter));
}

async function claimJob(workerId, now = new Date()) {
  return NotificationOutbox.findOneAndUpdate(
    {
      $or: [
        { status: "pending", nextAttemptAt: { $lte: now } },
        { status: "processing", lockedUntil: { $lt: now } },
      ],
    },
    {
      $set: { status: "processing", lockedBy: workerId, lockedUntil: new Date(now.getTime() + LEASE_MS) },
      $inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1 }, returnDocument: "after" }
  ).lean();
}

async function completeJob(job, workerId, config) {
  const now = Date.now();
  await NotificationOutbox.updateOne(
    { _id: job._id, lockedBy: workerId },
    {
      $set: {
        status: "done",
        lockedUntil: null,
        lastError: null,
        expiresAt: new Date(now + config.outboxSuccessRetentionMs),
      },
    }
  );
}

async function failJob(job, workerId, error, config) {
  const now = Date.now();
  const message = String(error?.message || error?.name || "error").slice(0, 200);
  const permanent = job.attempts >= config.maxRetries;
  await NotificationOutbox.updateOne(
    { _id: job._id, lockedBy: workerId },
    {
      $set: permanent
        ? { status: "failed", lockedUntil: null, lastError: message, expiresAt: new Date(now + config.outboxFailedRetentionMs) }
        : { status: "pending", lockedUntil: null, lastError: message, nextAttemptAt: new Date(now + backoffDelay(job.attempts)) },
    }
  );
  return permanent;
}

function createWorker({ workerId = hub.INSTANCE_ID, process: processJob = service.processOutboxJob, newDay = service.startNewDay } = {}) {
  let running = false;
  let timer = null;
  let inFlight = 0;
  let loopActive = false;
  let day = null; // business day already started by this process
  const pending = new Set();

  function schedule(delay) {
    if (!running) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void loop(); }, delay);
    timer.unref?.();
  }

  async function runOne(job, config) {
    inFlight += 1;
    try {
      await processJob(job, config);
      await completeJob(job, workerId, config);
    } catch (error) {
      const permanent = await failJob(job, workerId, error, config).catch(() => false);
      if (permanent) console.error(`Notification job failed permanently: ${job.type}`);
    } finally {
      inFlight -= 1;
    }
  }

  // Seconds after midnight, and at every start: yesterday's notifications go.
  // A failure is tried again at the next round and never holds the new ones.
  async function startDay() {
    if (day === currentBusinessDate()) return;
    try {
      ({ day } = await newDay());
    } catch (error) {
      console.error("Notification clean-up failed:", error?.name || "Error");
    }
  }

  async function loop() {
    if (!running || loopActive) return;
    loopActive = true;
    await startDay();
    let claimedAny = false;
    try {
      const config = notificationConfig();
      while (running && inFlight < config.workerConcurrency) {
        const job = await claimJob(workerId);
        if (!job) break;
        claimedAny = true;
        const task = runOne(job, config);
        pending.add(task);
        task.finally(() => {
          pending.delete(task);
          if (running) schedule(0);
        });
      }
    } catch (error) {
      console.error("Notification worker poll failed:", error?.name || "Error");
    } finally {
      loopActive = false;
    }
    schedule(claimedAny ? BUSY_POLL_MS : IDLE_POLL_MS);
  }

  return {
    start() {
      if (running) return;
      running = true;
      service.setWorkerPoke(() => schedule(50));
      schedule(500);
    },
    poke() {
      schedule(0);
    },
    /** Stops claiming new jobs and waits (bounded) for the ones in progress. */
    async stop(timeoutMs = 10_000) {
      running = false;
      service.setWorkerPoke(null);
      if (timer) clearTimeout(timer);
      timer = null;
      if (!pending.size) return;
      await Promise.race([
        Promise.allSettled([...pending]),
        new Promise((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
      ]);
    },
    stats() {
      return { running, inFlight };
    },
  };
}

module.exports = { BASE_BACKOFF_MS, LEASE_MS, MAX_BACKOFF_MS, backoffDelay, claimJob, completeJob, createWorker, failJob };
