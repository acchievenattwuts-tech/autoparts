export const dynamic = "force-dynamic";
// The platform default the LINE AI and storefront jobs ran under in their own routes.
export const maxDuration = 300;

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { runCronJobsInTurn, type CronJob } from "@/lib/cron-job-sequence";
import { reportCriticalError } from "@/lib/error-reporting";
import { processPendingLineAiJobs } from "@/lib/line-ai-job-worker";
import { getDeliveryErrorLogCode } from "@/lib/line-delivery-transport";
import { processPendingSaleDeliveryLineDispatches } from "@/lib/line-delivery-worker";
import { getLineDailySummaryConfig } from "@/lib/line-messaging";
import { processStorefrontSyncQueue } from "@/lib/storefront-sync";

const LINE_AI_JOB_BATCH_SIZE = 10;

const isAuthorized = (authHeader: string | null): boolean => {
  const secret = process.env.CRON_SECRET;
  if (!secret || !authHeader?.startsWith("Bearer ")) return false;

  const provided = Buffer.from(authHeader.slice(7).trim());
  const expected = Buffer.from(secret);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
};

/**
 * Each job keeps the worker, log tag and error code of its own route
 * (`/api/line/delivery-notifications/process`, `/api/line/ai-jobs/process`,
 * `/api/storefront/cron/sync-products`). Those routes stay callable by hand but
 * are no longer scheduled.
 */
const EVERY_MINUTE_JOBS: readonly CronJob[] = [
  {
    name: "lineDelivery",
    errorCode: "RECOVERY_FAILED",
    run: processPendingSaleDeliveryLineDispatches,
    onError: (error) => {
      console.error("[line-delivery] recovery failed", { code: getDeliveryErrorLogCode(error) });
    },
  },
  {
    name: "lineAiJobs",
    errorCode: "LINE_AI_JOB_PROCESS_FAILED",
    run: async () =>
      processPendingLineAiJobs({
        channelAccessToken: getLineDailySummaryConfig().channelAccessToken,
        take: LINE_AI_JOB_BATCH_SIZE,
      }),
    onError: (error) => {
      console.error("[line-ai-job-worker] cron failed", error instanceof Error ? error.message : "unknown");
    },
  },
  {
    name: "storefrontSync",
    errorCode: "STOREFRONT_SYNC_FAILED",
    run: processStorefrontSyncQueue,
    onError: (error) => reportCriticalError(error, { scope: "cron.storefront_product_sync" }),
  },
];

/**
 * The every-minute jobs in one Vercel Cron invocation, so an idle minute opens
 * one database connection instead of three (see lib/cron-job-sequence.ts).
 * Answers 500 when any job failed, so the failure still shows in Vercel's cron log.
 */
export async function GET(request: Request): Promise<Response> {
  if (!isAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  }

  const jobs = await runCronJobsInTurn(EVERY_MINUTE_JOBS);
  const ok = Object.values(jobs).every((job) => job.ok);
  return NextResponse.json({ ok, jobs }, { status: ok ? 200 : 500 });
}
