// GET /api/cron/ingest-sweep: server-driven continuation for documents
// whose client went away mid-ingest.
//
// The admin upload flow drives long ingests by calling the finalize
// endpoint again every time it answers 202 { done: false }. That works
// until the operator closes the tab (or the instance is reaped), at which
// point the document sits in 'extracting' or 'embedding'. This sweep runs
// on a schedule (vercel.json), resumes what has a checkpoint or an
// original PDF to resume from, one document at a time inside the
// function's own budget, and only then fails what is truly stuck.
//
// Authenticated by Vercel's cron secret: the platform sends
// `Authorization: Bearer $CRON_SECRET` with every scheduled invocation.

import { backfillOfficeImages, resumeQueuedFiles } from "@/lib/fileIngestion";
import { sweepStuckDocuments } from "@/lib/ingestion";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Leave room in front of the platform's 300 s for the last resumed
// document's own hard-budget handler to write its 'failed' row.
const SWEEP_BUDGET_MS = 240_000;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const header = req.headers.get("authorization") ?? "";
  if (!secret || header !== `Bearer ${secret}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  try {
    // Generic files queued for retry run alongside the PDF sweep, which
    // itself resumes several PDFs at once.
    const [files, officeImages, result] = await Promise.all([
      resumeQueuedFiles({
        deadlineAt: startedAt + SWEEP_BUDGET_MS,
        limit: 2,
      }),
      // Picture pass for Office files uploaded before it existed. Isolated
      // so a failure here can never stop the resume work beside it.
      backfillOfficeImages({
        deadlineAt: startedAt + SWEEP_BUDGET_MS,
        limit: 3,
      }).catch((err: unknown) => ({
        error: err instanceof Error ? err.message : String(err),
      })),
      sweepStuckDocuments({
        deadlineAt: startedAt + SWEEP_BUDGET_MS,
        limit: 12,
      }),
    ]);
    return Response.json({
      ok: true,
      ...result,
      files,
      officeImages,
      ms: Date.now() - startedAt,
    });
  } catch (err) {
    console.error("ingest sweep failed:", err);
    return Response.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 },
    );
  }
}
