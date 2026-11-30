-- When the embedded-picture pass last ran on a generic file document.
--
-- Office documents (.docx/.pptx/.xlsx and their macro variants) carry
-- pictures that the file pipeline now captions as image assets. Files
-- uploaded before that change never had the pass. The ingest sweep
-- (/api/cron/ingest-sweep -> backfillOfficeImages) picks up every ready
-- Office file whose value is null, runs only the picture pass on it (its
-- text chunks stay untouched, so it stays searchable throughout) and
-- stamps it. New uploads are stamped by the pipeline itself.
--
-- Nullable with no default: every existing row starts as "not yet done",
-- which is exactly the backlog. Safe in either deploy order: the code
-- skips the backfill while this column is missing.

alter table kb_documents
  add column if not exists media_extracted_at timestamptz;

create index if not exists kb_documents_media_backfill_idx
  on kb_documents (created_at)
  where source_type = 'file' and media_extracted_at is null;
