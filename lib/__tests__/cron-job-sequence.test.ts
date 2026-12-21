import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { runCronJobsInTurn, type CronJob } from "@/lib/cron-job-sequence";

const LONG_HANDOVER_MS = 60_000;
const SHORT_HANDOVER_MS = 20;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const createJob = (name: string, run: CronJob["run"], onError: CronJob["onError"] = () => undefined): CronJob => ({
  name,
  errorCode: `${name}_FAILED`,
  run,
  onError,
});

test("idle jobs take turns, so they never need more than one connection at a time", async () => {
  const events: string[] = [];
  let active = 0;
  let maxActive = 0;
  const quick = (name: string): CronJob =>
    createJob(name, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push(`${name}:start`);
      await wait(5);
      events.push(`${name}:end`);
      active -= 1;
      return name;
    });

  const outcomes = await runCronJobsInTurn([quick("a"), quick("b"), quick("c")], LONG_HANDOVER_MS);

  assert.equal(maxActive, 1);
  assert.deepEqual(events, ["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  assert.deepEqual(outcomes, {
    a: { ok: true, result: "a" },
    b: { ok: true, result: "b" },
    c: { ok: true, result: "c" },
  });
});

test("a busy job does not hold the next ones back, and the run still waits for it", async () => {
  const events: string[] = [];
  let releaseSlow: () => void = () => undefined;
  const slow = createJob("slow", async () => {
    events.push("slow:start");
    await new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    events.push("slow:end");
    return "done";
  });
  const next = createJob("next", async () => {
    events.push("next:run");
    // The slow job can only finish after the next one has already run.
    releaseSlow();
    return 1;
  });

  const outcomes = await runCronJobsInTurn([slow, next], SHORT_HANDOVER_MS);

  assert.deepEqual(events, ["slow:start", "next:run", "slow:end"]);
  assert.deepEqual(outcomes, { slow: { ok: true, result: "done" }, next: { ok: true, result: 1 } });
});

test("a failing job is reported once and leaves the others running", async () => {
  const failure = new Error("connection string with a secret");
  const reported: unknown[] = [];
  const outcomes = await runCronJobsInTurn(
    [
      createJob("bad", async () => { throw failure; }, (error) => { reported.push(error); }),
      createJob("good", async () => 7),
    ],
    LONG_HANDOVER_MS,
  );

  assert.deepEqual(reported, [failure]);
  assert.deepEqual(outcomes, { bad: { ok: false, error: "bad_FAILED" }, good: { ok: true, result: 7 } });
});

test("a job that fails after the handover, or whose error handler throws, never rejects the run", async () => {
  const errorMock = mock.method(console, "error", () => undefined);
  try {
    const outcomes = await runCronJobsInTurn(
      [
        createJob("late", async () => {
          await wait(SHORT_HANDOVER_MS * 3);
          throw new Error("late");
        }),
        createJob("handler", async () => { throw new Error("job"); }, async () => { throw new Error("handler"); }),
        createJob("good", async () => "ok"),
      ],
      SHORT_HANDOVER_MS,
    );
    assert.deepEqual(outcomes, {
      late: { ok: false, error: "late_FAILED" },
      handler: { ok: false, error: "handler_FAILED" },
      good: { ok: true, result: "ok" },
    });
    assert.equal(errorMock.mock.callCount(), 1);
  } finally {
    errorMock.mock.restore();
  }
});
