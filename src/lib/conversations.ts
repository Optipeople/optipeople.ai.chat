// Persistence helpers for chat conversations + messages. Every operator
// chat creates a `conversations` row and appends `messages` rows for the
// user turn, the assistant's text/tool-use, and each tool result.
//
// Server-only (uses the service-role Supabase client). Errors are
// logged and rethrown — the chat route swallows them at the boundary so
// audit failures don't break the live conversation.

import { getSupabaseServerClient } from "./supabase";

export type EntryMode = "qr" | "manual" | "deep_link" | "voice";

// A conversation's scope is fixed at creation: machine-scoped rows are
// pinned to one machine_id; fleet rows span the whole account and carry
// machine_id null (enforced by conversations_scope_machine_ck).
export type ConversationScope =
  | { kind: "machine"; machineId: string }
  | { kind: "fleet" };

export async function createConversation(args: {
  scope: ConversationScope;
  accountId: string;
  userId: string;
  userEmail?: string | null;
  userName?: string | null;
  entryMode?: EntryMode | null;
}): Promise<string> {
  const supabase = getSupabaseServerClient();
  const { data, error } = await supabase
    .from("conversations")
    .insert({
      scope: args.scope.kind,
      machine_id: args.scope.kind === "machine" ? args.scope.machineId : null,
      account_id: args.accountId,
      user_id: args.userId,
      user_email: args.userEmail ?? null,
      user_name: args.userName ?? null,
      entry_mode: args.entryMode ?? "manual",
    })
    .select("id")
    .single();
  if (error || !data) {
    throw new Error(`createConversation failed: ${error?.message ?? "no row"}`);
  }
  return (data as { id: string }).id;
}

// Confirms the conversation exists, belongs to userId, and matches the
// requested scope — machine rows must match the machine, fleet rows the
// account. Prevents one operator from appending to another's
// conversation by guessing UUIDs, and keeps a machine-scoped follow-up
// from landing in a fleet row (or vice versa). Returns false on
// mismatch — caller decides whether to fall back to creating a new row.
export async function validateConversation(
  conversationId: string,
  userId: string,
  scope: ConversationScope,
  accountId: string,
): Promise<boolean> {
  const supabase = getSupabaseServerClient();
  let query = supabase
    .from("conversations")
    .select("id")
    .eq("id", conversationId)
    .eq("user_id", userId)
    .eq("scope", scope.kind);
  query =
    scope.kind === "machine"
      ? query.eq("machine_id", scope.machineId)
      : query.eq("account_id", accountId);
  const { data, error } = await query.maybeSingle();
  return !error && !!data;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OwnedConversation = {
  id: string;
  accountId: string;
  machineId: string | null;
};

// For usage metering: a client-supplied conversation id is only trusted
// when the conversation belongs to the caller. Since usage is now shown
// per conversation, an unchecked id would let one caller put cost onto
// someone else's conversation.
//
// Looser than validateConversation because the metering routes don't
// know the chat scope. They know who the caller is and, sometimes, the
// account and machine they are billed under; whatever is known has to
// agree with the row. Returns the row's own account and machine so a
// caller that knew less (a bearer user reading an answer aloud) can
// attribute the usage fully. Null on any mismatch or error — the caller
// meters without a conversation rather than failing.
export async function resolveOwnedConversation(
  conversationId: unknown,
  caller: { userId: string; accountId: string | null; machineId: string | null },
): Promise<OwnedConversation | null> {
  if (typeof conversationId !== "string" || !UUID_RE.test(conversationId)) {
    return null;
  }
  const supabase = getSupabaseServerClient();
  const { data, error } = await supabase
    .from("conversations")
    .select("id, account_id, machine_id")
    .eq("id", conversationId)
    .eq("user_id", caller.userId)
    .maybeSingle<{ id: string; account_id: string; machine_id: string | null }>();
  if (error || !data) return null;
  if (caller.accountId && data.account_id !== caller.accountId) return null;
  // A fleet row has no machine and spans the account, so only a
  // machine-scoped row has to match the caller's machine.
  if (caller.machineId && data.machine_id && data.machine_id !== caller.machineId) {
    return null;
  }
  return { id: data.id, accountId: data.account_id, machineId: data.machine_id };
}

// Returns the new row's id so the chat route can tie the turn's photos
// to it (conversation_attachments.message_id).
export async function appendUserMessage(
  conversationId: string,
  content: string,
): Promise<string> {
  const supabase = getSupabaseServerClient();
  const { data, error } = await supabase
    .from("messages")
    .insert({
      conversation_id: conversationId,
      role: "user",
      content,
    })
    .select("id")
    .single();
  if (error || !data) {
    throw new Error(`appendUserMessage failed: ${error?.message ?? "no row"}`);
  }
  return (data as { id: string }).id;
}

// One row per assistant turn from the agentic loop. content is the
// concatenated text the user sees; toolCalls capture any tool_use blocks
// emitted in the same turn so the audit drilldown can show which tools
// were invoked alongside the explanation. tokens_in/out come from the
// SDK's per-stream usage report, summed by the caller across iterations.
export async function appendAssistantTurn(args: {
  conversationId: string;
  content: string;
  toolCalls: { name: string; input: unknown }[];
  tokensIn?: number;
  tokensOut?: number;
  cacheHit?: boolean;
  // Grounding audit (migration 20260918100000_messages_grounding). Set on
  // the final assistant turn only: `grounded` = at least one search_kb
  // call ran before this answer; `maxSimilarity` = the best cosine
  // similarity any of those searches saw. Together they let the audit
  // separate "answered from the manual" from "answered from memory".
  // Undefined leaves the columns null (intermediate tool-calling turns).
  grounded?: boolean | null;
  maxSimilarity?: number | null;
}): Promise<void> {
  const supabase = getSupabaseServerClient();
  // No text + no tool calls = nothing meaningful to record.
  if (!args.content && args.toolCalls.length === 0) return;

  const { error } = await supabase.from("messages").insert({
    conversation_id: args.conversationId,
    role: "assistant",
    content: args.content,
    // For multi-tool turns we record the first one in the dedicated
    // columns (the canonical "what tool ran"), and stash any extras in
    // tool_input under a `_extra` key. Single-tool turns are the common
    // case.
    tool_name: args.toolCalls[0]?.name ?? null,
    tool_input:
      args.toolCalls.length === 0
        ? null
        : args.toolCalls.length === 1
          ? args.toolCalls[0].input
          : { ...(args.toolCalls[0].input ?? {}), _extra: args.toolCalls.slice(1) },
    tokens_in: args.tokensIn ?? null,
    tokens_out: args.tokensOut ?? null,
    cache_hit: args.cacheHit ?? null,
    grounded: args.grounded ?? null,
    max_similarity: args.maxSimilarity ?? null,
  });
  if (error) throw new Error(`appendAssistantTurn failed: ${error.message}`);
}

// One row per tool execution. content holds a JSON-stringified summary
// of the result (for human reading in the audit); tool_chunks captures
// the kb_chunks UUIDs returned by search_kb so the drilldown can show
// exactly which manual snippets were retrieved.
export async function appendToolMessage(args: {
  conversationId: string;
  toolName: string;
  toolInput: unknown;
  toolChunks: string[];
  contentSummary: string;
}): Promise<void> {
  const supabase = getSupabaseServerClient();
  const { error } = await supabase.from("messages").insert({
    conversation_id: args.conversationId,
    role: "tool",
    content: args.contentSummary,
    tool_name: args.toolName,
    tool_input: args.toolInput as Record<string, unknown>,
    tool_chunks: args.toolChunks.length > 0 ? args.toolChunks : null,
  });
  if (error) throw new Error(`appendToolMessage failed: ${error.message}`);
}

// True when the conversation's last message is older than maxIdleMs. The
// chat route uses it to roll a follow-up on a long-idle screen into a
// fresh conversation instead of piling a new problem onto an old one.
// last_message_at is kept by a trigger on messages (migration
// 20261021120000); a lookup failure counts as "not stale" so the chat
// keeps working.
export async function isConversationStale(
  conversationId: string,
  maxIdleMs: number,
): Promise<boolean> {
  const supabase = getSupabaseServerClient();
  const { data, error } = await supabase
    .from("conversations")
    .select("last_message_at, started_at")
    .eq("id", conversationId)
    .maybeSingle<{ last_message_at: string | null; started_at: string }>();
  if (error || !data) return false;
  const last = Date.parse(data.last_message_at ?? data.started_at);
  return Number.isFinite(last) && Date.now() - last > maxIdleMs;
}
