import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { before, beforeEach, mock } from "node:test";

const ROUTE_PATH = "/api/internal/cron/every-minute";
const IDLE_AI_SUMMARY = { picked: 0, completed: 0, failed: 0, staleProcessingFailed: 0, skipped: 0, replied: 0 };
const IDLE_SYNC_RESULT = { stockInvalidated: 0, verified: 0, current: 0, repaired: 0, retrying: 0, failed: 0, telegramSent: 0 };

let calls: string[] = [];
let aiInput: unknown;
let failures: Record<string, Error> = {};
let reported: unknown[][] = [];
let GET: typeof import("../route").GET;

const runWorker = async <T>(name: string, result: T): Promise<T> => {
  calls.push(name);
  if (failures[name]) throw failures[name];
  return result;
};

before(async () => {
  mock.module("@/lib/line-delivery-worker", {
    namedExports: { processPendingSaleDeliveryLineDispatches: () => runWorker("delivery", 0) },
  });
  mock.module("@/lib/line-ai-job-worker", {
    namedExports: {
      processPendingLineAiJobs: (input: unknown) => {
        aiInput = input;
        return runWorker("ai", IDLE_AI_SUMMARY);
      },
    },
  });
  mock.module("@/lib/storefront-sync", {
    namedExports: { processStorefrontSyncQueue: () => runWorker("sync", IDLE_SYNC_RESULT) },
  });
  mock.module("@/lib/line-messaging", {
    namedExports: { getLineDailySummaryConfig: () => ({ channelAccessToken: "line-token" }) },
  });
  mock.module("@/lib/error-reporting", {
    namedExports: { reportCriticalError: async (...args: unknown[]) => { reported.push(args); } },
  });
  GET = (await import("../route")).GET;
});

beforeEach(() => {
  process.env.CRON_SECRET = "test-cron-secret";
  calls = [];
  aiInput = undefined;
  failures = {};
  reported = [];
});

const request = (authorization: string | null = "Bearer test-cron-secret"): Request =>
  new Request(`https://shop.test${ROUTE_PATH}`, { headers: authorization ? { authorization } : undefined });

test("refuses a missing or invalid cron secret before running any job", async () => {
  for (const authorization of [null, "Bearer wrong", "Basic test-cron-secret"]) {
    assert.equal((await GET(request(authorization))).status, 401);
  }
  delete process.env.CRON_SECRET;
  assert.equal((await GET(request())).status, 401);
  assert.deepEqual(calls, []);
});

test("runs each of the three jobs once with the input its own route used", async () => {
  const response = await GET(request());
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ["delivery", "ai", "sync"]);
  assert.deepEqual(aiInput, { channelAccessToken: "line-token", take: 10 });
  assert.deepEqual(await response.json(), {
    ok: true,
    jobs: {
      lineDelivery: { ok: true, result: 0 },
      lineAiJobs: { ok: true, result: IDLE_AI_SUMMARY },
      storefrontSync: { ok: true, result: IDLE_SYNC_RESULT },
    },
  });
});

test("a failing job answers 500 with its own code and log, and the other jobs still run", async () => {
  const syncError = new Error("sync broke");
  failures = {
    delivery: Object.assign(new Error("row for U0123456789abcdef0123456789abcdef failed"), { code: "P2024" }),
    ai: new Error("ai broke"),
    sync: syncError,
  };
  const logged: unknown[][] = [];
  const errorMock = mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  try {
    const response = await GET(request());
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      ok: false,
      jobs: {
        lineDelivery: { ok: false, error: "RECOVERY_FAILED" },
        lineAiJobs: { ok: false, error: "LINE_AI_JOB_PROCESS_FAILED" },
        storefrontSync: { ok: false, error: "STOREFRONT_SYNC_FAILED" },
      },
    });
  } finally {
    errorMock.mock.restore();
  }
  assert.deepEqual(calls, ["delivery", "ai", "sync"]);
  assert.deepEqual(logged, [
    ["[line-delivery] recovery failed", { code: "P2024" }],
    ["[line-ai-job-worker] cron failed", "ai broke"],
  ]);
  assert.deepEqual(reported, [[syncError, { scope: "cron.storefront_product_sync" }]]);
});

test("vercel.json schedules this route every minute and no longer schedules the three jobs on their own", () => {
  const config: { crons: Array<{ path: string; schedule: string }> } = JSON.parse(
    readFileSync(path.join(process.cwd(), "vercel.json"), "utf8"),
  );
  assert.deepEqual(config.crons.filter((cron) => cron.schedule === "* * * * *"), [
    { path: ROUTE_PATH, schedule: "* * * * *" },
  ]);
  const scheduled = config.crons.map((cron) => cron.path);
  for (const replaced of [
    "/api/line/ai-jobs/process",
    "/api/line/delivery-notifications/process",
    "/api/storefront/cron/sync-products",
  ]) {
    assert.equal(scheduled.includes(replaced), false, replaced);
  }
  for (const cronPath of scheduled) {
    assert.ok(existsSync(path.join(process.cwd(), "app", cronPath, "route.ts")), cronPath);
  }
});
