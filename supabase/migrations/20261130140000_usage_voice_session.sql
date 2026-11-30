-- Ties voice usage to the conversation it belongs to.
--
-- A voice session reports its usage while it runs, but its conversation
-- row is only created when the session ends and the transcript is
-- persisted. The browser now tags every usage report with a per-session
-- id; the persist route links that session's rows to the new
-- conversation by this id (and the caller's user_id), so voice cost
-- shows per conversation without guessing from timestamps.

alter table usage_events add column if not exists voice_session_id uuid;

create index if not exists usage_events_voice_session_idx
  on usage_events (voice_session_id)
  where voice_session_id is not null;
