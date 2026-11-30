// Per-machine generic file ingestion.
//
// Handles arbitrary uploads that aren't PDFs or images — proprietary
// machine formats, CSVs, log dumps, .smc2, etc. Behaviour ("store +
// best-effort text"):
//
//   1. The raw bytes are ALWAYS stored in the kb-documents bucket and a
//      kb_documents row (source_type='file') is written, so the file is
//      listed and downloadable in the admin tree. The client uploads
//      those bytes directly to Storage via /api/admin/ingest/sign; we
//      download them back here rather than taking them through the
//      function request body, which Vercel caps at ~4.5 MB.
//   2. We try to extract text (see fileText.ts): plain UTF-8 files are
//      taken as-is; ZIP containers (.zip, Office docs, Omron Sysmac
//      .smc2, …) are unzipped and their member files mined for text. If
//      that yields anything we chunk + embed it so the file participates
//      in chat retrieval, exactly like a PDF. Files we can't turn into
//      text land 'ready' with zero chunks — store-only.
//   3. Office documents (.docx/.pptx/.xlsx) also carry their pictures as
//      files inside the ZIP. Those are captioned with Claude vision and
//      added as image assets with caption chunks (attachArchiveImages),
//      so a screenshot in a Word manual is searchable like a PDF figure.
//
// Server-only: uses the service-role Supabase client.

import { extractArchiveImages, extractFileText } from "./fileText";
import { attachArchiveImages, wipeArchiveImages } from "./imageIngestion";
import {
  chunkText,
  ensureFolderPath,
  ensureMachineKb,
  insertChunkRows,
  INGEST_SOFT_BUDGET_MS,
  markFailedOnError,
  normalizeFolderPath,
  phaseLabel,
  withIngestBudget,
} from "./ingestion";
import { regenerateSuggestedQuestionsSafe } from "./suggestions";
import { getSupabaseServerClient } from "./supabase";
import { embedDocuments, VOYAGE_MODEL } from "./voyage";

export type IngestFileInput = {
  machineId: string;
  accountId: string;
  machineName?: string | null;
  // documentId + storagePath were minted by the /sign endpoint; the
  // client PUT the bytes straight to Storage under that path.
  documentId: string;
  storagePath: string;
  fileName: string;
  summary?: string | null;
  folderPath?: string | null;
  createdBy?: string;
  // ms epoch when the HTTP request arrived; the time budget counts from
  // here. Defaults to now.
  requestStartedAt?: number;
};

export type IngestFileResult = {
  documentId: string;
  // Number of embedded chunks: text chunks plus one caption chunk per
  // embedded picture. 0 means the file was stored but nothing in it was
  // recognised as text or images (store-only / not searchable).
  chunkCount: number;
  byteSize: number;
  storagePath: string;
  // Whether anything in the file was made searchable.
  textIngested: boolean;
  // Embedded pictures captioned and attached as image assets.
  imageCount: number;
};

// Storage-based entry point: the bytes are already in the bucket, so we
// download them once for text extraction instead of receiving them
// through the function request body. Wrapped in the same hard time budget
// and failure marking as the PDF pipeline: a ZIP full of text that embeds
// for longer than the platform allows used to be reaped mid-flight and
// sit in 'embedding' forever.
export async function ingestFileFromStorage(
  input: IngestFileInput,
): Promise<IngestFileResult> {
  const supabase = getSupabaseServerClient();
  await ensureMachineKb(input.machineId, input.accountId, input.machineName);

  const { documentId, storagePath } = input;
  // Path validation happens before any row exists so a bad path is a
  // plain 400 rather than a failed document.
  const folderPath = normalizeFolderPath(input.folderPath);

  const { data: blob, error: dlErr } = await supabase.storage
    .from("kb-documents")
    .download(storagePath);
  if (dlErr || !blob) {
    throw new Error(
      `download from Storage failed: ${dlErr?.message ?? "object missing"}`,
    );
  }
  const fileBuffer = Buffer.from(await blob.arrayBuffer());
  const byteSize = fileBuffer.byteLength;
  const title =
    input.fileName.replace(/\.[^.]+$/, "").trim() ||
    input.fileName.trim() ||
    "upload";

  if (folderPath) {
    await ensureFolderPath(input.machineId, folderPath);
  }

  const { error: docErr } = await supabase.from("kb_documents").insert({
    id: documentId,
    machine_id: input.machineId,
    title,
    summary: input.summary?.trim() || title,
    source_type: "file",
    storage_path: storagePath,
    byte_size: byteSize,
    status: "embedding",
    created_by: input.createdBy ?? "admin",
    folder_path: folderPath,
    progress: 20,
    progress_label: phaseLabel("reading_file"),
  });
  if (docErr) throw new Error(`kb_documents insert failed: ${docErr.message}`);

  return markFailedOnError(
    documentId,
    withIngestBudget(documentId, runFilePipeline(input, fileBuffer), {
      startedAt: input.requestStartedAt,
    }),
  );
}

// ---------------------------------------------------------------------------
// Retry from the cron sweep
// ---------------------------------------------------------------------------

// A generic file has no checkpoints: a retry re-runs the whole pipeline on
// the stored bytes. To queue one, set its row to status 'extracting' (a
// state the upload path never leaves a file row in, so it means "retry
// me") with updated_at at least a minute old; the sweep picks it up.
const FILE_RETRY_STALE_MS = 60_000;
// A file pipeline is one download, one extraction and a few embedding
// batches; don't start one with less than this left in the sweep.
const FILE_RETRY_RESERVE_MS = 150_000;

export async function resumeQueuedFiles(opts: {
  deadlineAt: number;
  limit?: number;
}): Promise<{ completed: string[]; failed: string[] }> {
  const supabase = getSupabaseServerClient();
  const result = { completed: [] as string[], failed: [] as string[] };
  const { data, error } = await supabase
    .from("kb_documents")
    .select("id, machine_id, storage_path, title, summary, folder_path")
    .eq("source_type", "file")
    .eq("status", "extracting")
    .not("storage_path", "is", null)
    .lt("updated_at", new Date(Date.now() - FILE_RETRY_STALE_MS).toISOString())
    .order("updated_at", { ascending: true })
    .limit(opts.limit ?? 3);
  if (error) throw new Error(`file retry lookup failed: ${error.message}`);

  for (const row of (data ?? []) as {
    id: string;
    machine_id: string;
    storage_path: string;
    title: string;
    summary: string | null;
    folder_path: string | null;
  }[]) {
    if (Date.now() >= opts.deadlineAt - FILE_RETRY_RESERVE_MS) break;
    try {
      await retryFile(row, opts.deadlineAt + 30_000);
      result.completed.push(row.id);
    } catch (err) {
      result.failed.push(row.id);
      console.warn(
        `file retry of ${row.id} failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return result;
}

async function retryFile(
  row: {
    id: string;
    machine_id: string;
    storage_path: string;
    title: string;
    summary: string | null;
    folder_path: string | null;
  },
  hardDeadlineAt: number,
): Promise<void> {
  const supabase = getSupabaseServerClient();
  const startedAt = Date.now();
  // Claim: only one sweep gets to flip extracting -> embedding.
  const { data: claimed } = await supabase
    .from("kb_documents")
    .update({
      status: "embedding",
      progress: 20,
      progress_label: phaseLabel("reading_file"),
      updated_at: new Date().toISOString(),
    })
    .eq("id", row.id)
    .eq("status", "extracting")
    .select("id");
  if (!claimed || claimed.length === 0) return;

  const { data: kb } = await supabase
    .from("machine_kb")
    .select("account_id")
    .eq("machine_id", row.machine_id)
    .maybeSingle();

  const work = (async () => {
    const { data: blob, error: dlErr } = await supabase.storage
      .from("kb-documents")
      .download(row.storage_path);
    if (dlErr || !blob) {
      throw new Error(
        `download from Storage failed: ${dlErr?.message ?? "object missing"}`,
      );
    }
    const fileBuffer = Buffer.from(await blob.arrayBuffer());
    // Start clean: a failed earlier attempt may have left partial rows.
    await supabase.from("kb_chunks").delete().eq("document_id", row.id);
    await wipeArchiveImages(row.id);
    return runFilePipeline(
      {
        machineId: row.machine_id,
        accountId: (kb as { account_id?: string } | null)?.account_id ?? "",
        documentId: row.id,
        storagePath: row.storage_path,
        fileName: row.title,
        summary: row.summary,
        folderPath: row.folder_path,
        requestStartedAt: startedAt,
      },
      fileBuffer,
      { deadlineAt: hardDeadlineAt - 30_000 },
    );
  })();
  await markFailedOnError(
    row.id,
    withIngestBudget(row.id, work, {
      startedAt,
      hardBudgetMs: Math.max(30_000, hardDeadlineAt - startedAt),
    }),
  );
}

// Time kept back after the picture pass for its embedding call, the
// inserts and the final status flip.
const IMAGE_PASS_RESERVE_MS = 40_000;

async function runFilePipeline(
  input: IngestFileInput,
  fileBuffer: Buffer,
  opts: { deadlineAt?: number } = {},
): Promise<IngestFileResult> {
  const supabase = getSupabaseServerClient();
  const { documentId, storagePath } = input;
  const byteSize = fileBuffer.byteLength;
  const deadlineAt =
    opts.deadlineAt ??
    (input.requestStartedAt ?? Date.now()) + INGEST_SOFT_BUDGET_MS;

  try {
    const { text, source } = extractFileText(fileBuffer);
    const images = extractArchiveImages(fileBuffer);
    const hasText = source !== "none" && !!text;

    if (!hasText && images.length === 0) {
      // Store-only: a binary blob we can't turn into text. Land it
      // 'ready' so the operator sees it in the tree as a downloadable
      // attachment.
      await supabase
        .from("kb_documents")
        .update({
          status: "ready",
          progress: null,
          progress_label: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", documentId);
      await regenerateSuggestedQuestionsSafe(input.machineId);
      return {
        documentId,
        chunkCount: 0,
        byteSize,
        storagePath,
        textIngested: false,
        imageCount: 0,
      };
    }

    const chunks = hasText ? chunkText(text) : [];
    if (chunks.length > 0) {
      await supabase
        .from("kb_documents")
        .update({
          progress: 40,
          progress_label: phaseLabel("embedding", {
            done: 0,
            total: chunks.length,
          }),
          updated_at: new Date().toISOString(),
        })
        .eq("id", documentId);
      const embeddings = await embedDocuments(
        chunks.map((c) => c.text),
        { usage: { accountId: input.accountId, machineId: input.machineId } },
      );
      if (embeddings.length !== chunks.length) {
        throw new Error(
          `embedding count mismatch (${embeddings.length} vs ${chunks.length})`,
        );
      }

      // Page provenance stays null for these: the extractors here return a
      // flat text stream with no page structure to carry sentinels.
      const rows = chunks.map((chunk, i) => ({
        document_id: documentId,
        machine_id: input.machineId,
        ordinal: i,
        page_from: chunk.pageFrom,
        page_to: chunk.pageTo,
        text: chunk.text,
        embedding: embeddings[i],
        embedding_model: VOYAGE_MODEL,
      }));

      await insertChunkRows(rows, 0);
    }

    let imageCount = 0;
    if (images.length > 0) {
      await supabase
        .from("kb_documents")
        .update({
          progress: 70,
          progress_label: phaseLabel("figures"),
          updated_at: new Date().toISOString(),
        })
        .eq("id", documentId);
      imageCount = await attachArchiveImages({
        documentId,
        machineId: input.machineId,
        accountId: input.accountId,
        documentTitle:
          input.fileName.replace(/\.[^.]+$/, "").trim() || input.fileName,
        images,
        deadlineAt: deadlineAt - IMAGE_PASS_RESERVE_MS,
      });
    }
    if (isOfficeStoragePath(storagePath)) {
      await stampMediaExtracted(documentId);
    }

    await supabase
      .from("kb_documents")
      .update({
        status: "ready",
        progress: null,
        progress_label: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", documentId);

    await regenerateSuggestedQuestionsSafe(input.machineId);

    const chunkCount = chunks.length + imageCount;
    return {
      documentId,
      chunkCount,
      byteSize,
      storagePath,
      textIngested: chunkCount > 0,
      imageCount,
    };
  } catch (err) {
    // Clean up any partial chunks and flag the row so the queue surfaces
    // the failure instead of a stuck 'embedding' badge. The Storage
    // object stays behind for forensics.
    await supabase.from("kb_chunks").delete().eq("document_id", documentId);
    await wipeArchiveImages(documentId);
    await supabase
      .from("kb_documents")
      .update({
        status: "failed",
        progress: null,
        progress_label:
          err instanceof Error ? err.message.slice(0, 200) : "Failed",
        updated_at: new Date().toISOString(),
      })
      .eq("id", documentId);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Backfill: picture pass for Office files uploaded before it existed
// ---------------------------------------------------------------------------

// Storage objects keep the upload's lowercase extension (storagePaths.ts).
const OFFICE_EXTENSIONS = ["docx", "docm", "pptx", "pptm", "xlsx", "xlsm"];

function isOfficeStoragePath(path: string): boolean {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return !!ext && OFFICE_EXTENSIONS.includes(ext);
}

// Marks the picture pass as done (kb_documents.media_extracted_at).
// Best-effort: before the migration has run the column is missing, and
// the upload must not fail over a bookkeeping write.
async function stampMediaExtracted(documentId: string): Promise<void> {
  const { error } = await getSupabaseServerClient()
    .from("kb_documents")
    .update({ media_extracted_at: new Date().toISOString() })
    .eq("id", documentId);
  if (error) console.warn("media_extracted_at stamp failed:", error.message);
}

// A picture pass is a handful of parallel vision calls plus one embedding
// call; don't start one with less than this left in the sweep.
const BACKFILL_RESERVE_MS = 120_000;

/**
 * Runs the embedded-picture pass on ready Office files that never had it
 * (media_extracted_at is null). Only the pictures are (re)built: the
 * document keeps its text chunks and its 'ready' status, so it stays
 * searchable while this runs. Called from the ingest sweep after deploy
 * until the backlog is empty; afterwards it is one cheap query per sweep.
 */
export async function backfillOfficeImages(opts: {
  deadlineAt: number;
  limit?: number;
}): Promise<{ done: string[]; failed: string[]; skipped?: string }> {
  const supabase = getSupabaseServerClient();
  const result = { done: [] as string[], failed: [] as string[] };
  const { data, error } = await supabase
    .from("kb_documents")
    .select("id, machine_id, storage_path, title")
    .eq("source_type", "file")
    .eq("status", "ready")
    .is("media_extracted_at", null)
    .not("storage_path", "is", null)
    .or(OFFICE_EXTENSIONS.map((e) => `storage_path.ilike.%.${e}`).join(","))
    .order("created_at", { ascending: true })
    .limit(opts.limit ?? 3);
  if (error) {
    // Most likely the migration adding media_extracted_at hasn't run yet.
    return { ...result, skipped: error.message };
  }

  for (const row of (data ?? []) as {
    id: string;
    machine_id: string;
    storage_path: string;
    title: string;
  }[]) {
    if (Date.now() >= opts.deadlineAt - BACKFILL_RESERVE_MS) break;
    // Claim by stamping first, so overlapping sweeps never both caption
    // the same file. A pass that then fails is not retried: its pictures
    // are best-effort, like everywhere else, and a poison file must not
    // burn vision calls every five minutes.
    const { data: claimed } = await supabase
      .from("kb_documents")
      .update({ media_extracted_at: new Date().toISOString() })
      .eq("id", row.id)
      .is("media_extracted_at", null)
      .select("id");
    if (!claimed || claimed.length === 0) continue;
    try {
      const { data: blob, error: dlErr } = await supabase.storage
        .from("kb-documents")
        .download(row.storage_path);
      if (dlErr || !blob) {
        throw new Error(
          `download from Storage failed: ${dlErr?.message ?? "object missing"}`,
        );
      }
      const images = extractArchiveImages(
        Buffer.from(await blob.arrayBuffer()),
      );
      if (images.length > 0) {
        const { data: kb } = await supabase
          .from("machine_kb")
          .select("account_id")
          .eq("machine_id", row.machine_id)
          .maybeSingle();
        // Rebuild from scratch so a file that already has some pictures
        // (uploaded between the deploy and the migration) isn't doubled.
        await wipeArchiveImages(row.id);
        await attachArchiveImages({
          documentId: row.id,
          machineId: row.machine_id,
          accountId: (kb as { account_id?: string } | null)?.account_id,
          documentTitle: row.title,
          images,
          deadlineAt: opts.deadlineAt - 30_000,
        });
      }
      result.done.push(row.id);
    } catch (err) {
      result.failed.push(row.id);
      console.warn(
        `office image backfill of ${row.id} failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return result;
}
