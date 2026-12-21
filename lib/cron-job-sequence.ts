/**
 * Runs several cron jobs inside one invocation.
 *
 * Every database connection the app opens makes the Supabase pooler write 2-5
 * log lines, and those lines count toward the monthly Log Ingestion quota. Jobs
 * that are usually idle therefore take turns, so the pool hands the same
 * connection from one to the next instead of opening one per job.
 *
 * A job that has real work must not hold the others back: once it has run for
 * `handoverMs` the next job starts alongside it, as it would in its own
 * invocation. A failure stays with the job that raised it.
 */

const DEFAULT_HANDOVER_MS = 2_000;

export interface CronJob {
  name: string;
  /** Reported in the response when the job fails; never the raw error message. */
  errorCode: string;
  run: () => Promise<unknown>;
  onError: (error: unknown) => void | Promise<void>;
}

export type CronJobOutcome = { ok: true; result: unknown } | { ok: false; error: string };

/** Never rejects: a failure is reported through `onError` and returned as an outcome. */
const runCronJob = async (job: CronJob): Promise<CronJobOutcome> => {
  try {
    return { ok: true, result: await job.run() };
  } catch (error) {
    try {
      await job.onError(error);
    } catch {
      console.error(`[cron-job-sequence] error handler of ${job.name} failed`);
    }
    return { ok: false, error: job.errorCode };
  }
};

/** Resolves when the job settles or after `handoverMs`, whichever comes first. */
const waitForTurn = async (running: Promise<CronJobOutcome>, handoverMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const handover = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, handoverMs);
  });
  try {
    await Promise.race([running, handover]);
  } finally {
    clearTimeout(timer);
  }
};

/** Starts the jobs in order and resolves once all of them have settled. */
export const runCronJobsInTurn = async (
  jobs: readonly CronJob[],
  handoverMs: number = DEFAULT_HANDOVER_MS,
): Promise<Record<string, CronJobOutcome>> => {
  const started: Array<{ name: string; running: Promise<CronJobOutcome> }> = [];
  for (const job of jobs) {
    const running = runCronJob(job);
    started.push({ name: job.name, running });
    await waitForTurn(running, handoverMs);
  }

  const outcomes: Record<string, CronJobOutcome> = {};
  for (const { name, running } of started) outcomes[name] = await running;
  return outcomes;
};
