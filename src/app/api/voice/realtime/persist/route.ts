import {
  AuthError,
  assertOperatorAccountAccess,
  resolveCurrentUser,
  resolveMachineAccountId,
  type CurrentUserDetails,
} from "@/lib/auth";
import {
  appendAssistantTurn,
  appendToolMessage,
  appendUserMessage,
  createConversation,
} from "@/lib/conversations";
import { readQrTokenFromRequest, resolveQrToken } from "@/lib/qrAuth";
import { getSupabaseServerClient } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Turn =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      toolCalls?: { name: string; input: unknown }[];
    }
  | {
      role: "tool";
      toolName: string;
      toolInput: unknown;
      toolChunks?: string[];
      contentSummary: string;
    };

type PersistRequest = {
  machineId?: string;
  accountId?: string | null;
  qrToken?: string | null;
  turns?: Turn[];
  // Browser-generated id the session's usage reports were tagged with.
  voiceSessionId?: string | null;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The session's usage is reported while it runs, before this
// conversation exists, so those rows land with no conversation_id. Once
// the row is created they are linked here by the session id the browser
// tagged them with, so voice cost shows on the conversation in the admin
// views. Restricted to the caller's own rows not yet tied to a
// conversation: a made-up or reused session id can only move the
// caller's own unattributed voice usage.
async function linkSessionUsage(args: {
  conversationId: string;
  userId: string;
  voiceSessionId: string;
}): Promise<void> {
  const { error } = await getSupabaseServerClient()
    .from("usage_events")
    .update({ conversation_id: args.conversationId })
    .eq("voice_session_id", args.voiceSessionId)
    .eq("user_id", args.userId)
    .is("conversation_id", null);
  if (error) throw new Error(error.message);
}

export async function POST(req: Request) {
  let body: PersistRequest;
  try {
    body = (await req.json()) as PersistRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const hasBearer = !!req.headers.get("authorization");
  let user: { userId: string; email: string | null; name: string | null };
  let bearerUser: CurrentUserDetails | null = null;
  let resolvedMachineId = body.machineId ?? null;
  let resolvedAccountId = body.accountId ?? null;

  if (hasBearer) {
    try {
      const u = await resolveCurrentUser(req);
      bearerUser = u;
      user = { userId: u.userId, email: u.email, name: u.name };
    } catch (err) {
      if (err instanceof AuthError) return err.toResponse();
      throw err;
    }
  } else {
    const qrToken = readQrTokenFromRequest(req, body);
    if (!qrToken) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    const session = await resolveQrToken(qrToken);
    if (!session) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    user = {
      userId: session.userId,
      email: session.email,
      name: session.name,
    };
    resolvedMachineId = session.machineId;
    resolvedAccountId = session.accountId;
  }

  if (!resolvedMachineId || !resolvedAccountId) {
    return Response.json(
      { error: "machineId and accountId required" },
      { status: 400 },
    );
  }

  // Tenant isolation for bearer callers, as in /api/chat: the body names
  // the account and machine, and a portal token proves who the caller
  // is, not that they belong there. QR sessions pinned both ids above.
  if (bearerUser) {
    try {
      assertOperatorAccountAccess(bearerUser, resolvedAccountId);
      const machineAccountId = await resolveMachineAccountId(resolvedMachineId);
      if (!machineAccountId) {
        return Response.json({ error: "Machine not found" }, { status: 404 });
      }
      if (machineAccountId !== resolvedAccountId) {
        throw new AuthError(403, "Not authorised for this machine");
      }
    } catch (err) {
      if (err instanceof AuthError) return err.toResponse();
      throw err;
    }
  }

  const turns = Array.isArray(body.turns) ? body.turns : [];
  if (turns.length === 0) {
    return Response.json({ ok: true, conversationId: null });
  }

  const conversationId = await createConversation({
    scope: { kind: "machine", machineId: resolvedMachineId },
    accountId: resolvedAccountId,
    userId: user.userId,
    userEmail: user.email,
    userName: user.name,
    entryMode: "voice",
  });

  // Replay the transcript into the messages table in order. We don't
  // have token usage from the realtime session yet (the API does report
  // it, but plumbing it through the client adds complexity for v1).
  for (const t of turns) {
    try {
      if (t.role === "user") {
        await appendUserMessage(conversationId, t.content);
      } else if (t.role === "assistant") {
        await appendAssistantTurn({
          conversationId,
          content: t.content,
          toolCalls: t.toolCalls ?? [],
        });
      } else if (t.role === "tool") {
        await appendToolMessage({
          conversationId,
          toolName: t.toolName,
          toolInput: t.toolInput,
          toolChunks: t.toolChunks ?? [],
          contentSummary: t.contentSummary,
        });
      }
    } catch (err) {
      console.error("voice persist: turn write failed:", err);
    }
  }

  if (
    typeof body.voiceSessionId === "string" &&
    UUID_RE.test(body.voiceSessionId)
  ) {
    // Best effort: an unlinked session still counts on the account, it
    // just doesn't show on the conversation.
    await linkSessionUsage({
      conversationId,
      userId: user.userId,
      voiceSessionId: body.voiceSessionId,
    }).catch((err: unknown) => {
      console.error("voice persist: usage link failed:", err);
    });
  }

  return Response.json({ ok: true, conversationId });
}
