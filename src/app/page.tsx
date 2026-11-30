"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Boxes,
  Copy,
  FileText,
  FolderTree,
  Info,
  Lightbulb,
  Mic,
  AudioLines,
  Plus,
  RefreshCw,
  Square,
  ThumbsDown,
  ThumbsUp,
  Wrench,
  X,
} from "lucide-react";
import type { EscalateResponse } from "@/app/api/chat/escalate/route";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { FieldFrame } from "@/components/ui/field";
import { Tag } from "@/components/ui/tag";
import { Markdown } from "@/components/ui/markdown";
import { Spinner } from "@/components/ui/spinner";
import { AppHeader } from "@/components/AppHeader";
import { LoginScreen } from "@/components/LoginScreen";
import { ConsentScreen } from "@/components/ConsentScreen";
import { AccountSelectScreen } from "@/components/AccountSelectScreen";
import { MachineSelectScreen } from "@/components/MachineSelectScreen";
import { QrConsentBanner } from "@/components/QrConsentBanner";
import { KnowledgeDrawer } from "@/components/KnowledgeDrawer";
import type { OperatorConversationResponse } from "@/app/api/conversations/[id]/route";
import { SpeakButton } from "@/components/SpeakButton";
import { copyableText, speakableText } from "@/lib/speakable";
import { VoiceConversation } from "@/components/VoiceConversation";
import { SourceChips, type SourceRef } from "@/components/SourceChips";
import { useFileViewer } from "@/components/FileViewer";
import { OutageCard, type OutageInfo } from "@/components/OutageCard";
import { useLiveTranscription } from "@/lib/useLiveTranscription";
import { useAuth } from "@/auth/AuthContext";
import { SessionExpiredError, fetchWithAuth } from "@/auth/authApi";
import { IconButton } from "@/components/ui/icon-button";
import {
  clearQrSession,
  getQrMachine,
  getQrToken,
  saveQrSession,
  type QrMachineInfo,
} from "@/auth/qrStorage";
import { CHAT_STASH_PREFIX } from "@/auth/storage";
import { cn } from "@/lib/utils";

// Temporarily disabled: hides the realtime voice-conversation entry point.
// Dictation (mic button / live transcription) is unaffected.
const VOICE_CONVERSATION_ENABLED = false;

// Deep-link helper: super-admins navigate from /admin/machines to a
// pre-selected chat via /?account=…&machine=…. We watch the auth state,
// pick the right account+machine once the relevant lists have loaded,
// then strip the params from the URL so a refresh doesn't keep firing.
function useDeepLinkSelection() {
  const {
    accounts,
    machines,
    currentAccount,
    currentMachine,
    selectAccount,
    selectMachine,
    isLoadingAccounts,
    isLoadingMachines,
  } = useAuth();

  const [pending, setPending] = useState<{
    account: string | null;
    machine: string | null;
  } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const account = params.get("account");
    const machine = params.get("machine");
    if (account || machine) {
      // Capturing browser-only URL params on mount — has to run after
      // hydration, can't be derived inline at render time.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPending({ account, machine });
      // Clean the URL once we've captured the intent.
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  useEffect(() => {
    if (!pending) return;
    if (
      pending.account &&
      currentAccount?.id !== pending.account &&
      !isLoadingAccounts &&
      accounts.some((a) => a.id === pending.account)
    ) {
      selectAccount(pending.account);
    }
  }, [pending, accounts, currentAccount, isLoadingAccounts, selectAccount]);

  useEffect(() => {
    if (!pending) return;
    if (
      pending.machine &&
      (!pending.account || currentAccount?.id === pending.account) &&
      currentMachine?.id !== pending.machine &&
      !isLoadingMachines &&
      machines.some((m) => m.id === pending.machine)
    ) {
      selectMachine(pending.machine);
      // Synchronising local "pending deep-link" intent with auth-context
      // state — the effect IS the synchronisation, can't be hoisted.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPending(null);
    } else if (pending && !pending.machine && currentAccount?.id === pending.account) {
      setPending(null);
    }
  }, [
    pending,
    machines,
    currentMachine,
    currentAccount,
    isLoadingMachines,
    selectMachine,
  ]);
}

type Role = "user" | "assistant";
// One image-caption hit. The chat client resolves assetId → signed URL
// on demand via /api/assets/<assetId>/url. For PDF-figure assets the
// signed URL is the parent PDF — combined with pageFrom we deep-link
// rather than render inline.
type ImageSourceRef = {
  assetId: string;
  documentId: string;
  documentTitle: string;
  altText: string;
  pageFrom: number | null;
  mimeType: string;
};
// User-uploaded image attached to a message. The id refers to a
// conversation_attachments row and is re-sent as attachmentIds on every
// turn, so the server can replay the photo's caption to the model.
// previewUrl is an object URL for a photo sent in this tab, or a signed
// URL for one restored from history / the refresh stash; "" while the
// signed URL is still being fetched (resolveAttachmentUrls).
type ChatAttachment = {
  id: string;
  previewUrl: string;
  mimeType: string;
  altText?: string | null;
};

// One tool invocation in the current assistant turn. We keep the
// whole sequence (not just the active one) so the operator can watch
// progress accumulate — ✓ Henter maskinoversigt (2s), then
// ⋯ Henter telemetri (currently 14s) — rather than the indicator
// flicking between labels with no sense of progress. `source: "mcp"`
// flags Anthropic-handled MCP tools (which we don't run ourselves);
// otherwise it's one of our custom tools (search_kb, list_documents).
type ToolStep = {
  id: string;
  name: string;
  source?: "mcp";
  serverName?: string;
  startedAt: number;
  // Set when the tool finishes — via `tool_result` for MCP, or when
  // text resumes (for custom tools whose result is folded into the
  // next user turn server-side).
  completedAt?: number;
  isError?: boolean;
};

interface Message {
  role: Role;
  content: string;
  createdAt: number;
  sources?: SourceRef[];
  images?: ImageSourceRef[];
  attachments?: ChatAttachment[];
  // Set on the currently-streaming assistant message. Each step is
  // appended on `tool_use` and marked complete on `tool_result` (or
  // when text resumes, for non-MCP tools).
  toolSteps?: ToolStep[];
  // Set when this turn failed (Anthropic outage, network error, …).
  // The MessageRow renders an OutageCard — in place of the markdown
  // bubble when nothing arrived, beneath it when the answer broke off
  // mid-sentence; the "Try again" button rewinds and re-streams the
  // turn. `errorMessage` is the card body; `content` stays whatever
  // prose actually arrived.
  error?: OutageInfo;
  errorMessage?: string;
  // Hides "Try again" for failures a retry can't fix (4xx rejections).
  noRetry?: boolean;
  // Server hit max_tokens — the answer is complete as far as it goes
  // but the model was cut short. Renders a small notice under the bubble.
  truncated?: boolean;
}

// Non-2xx from POST /api/chat. Carries the status plus the server's own
// (already translated) explanation when it sent one.
class ChatHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly serverMessage?: string,
  ) {
    super(`Server error ${status}`);
  }
}

// Local-only state for an attachment the operator is in the middle of
// uploading. Once `status === "ready"`, the id is filled in and the
// pending entry is promoted to a real ChatAttachment when send() fires.
type PendingAttachment = {
  // Stable client id for the React list and removal handler.
  localId: string;
  previewUrl: string;
  file: File;
  status: "uploading" | "ready" | "error";
  // Set when status === "ready".
  id?: string;
  errorMessage?: string;
};

const MAX_ATTACHMENTS = 4;
const ATTACHMENT_ACCEPT = "image/png,image/jpeg,image/webp";
const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

type ChatTarget = {
  account: { id: string; name: string };
  machine: { id: string; name: string };
};

export default function Home() {
  const tQrError = useTranslations("qrError");
  const tCommon = useTranslations("common");
  const tConsent = useTranslations("consent");
  const [qrPhase, setQrPhase] = useState<
    | { kind: "checking" }
    | { kind: "active"; target: ChatTarget }
    | { kind: "error"; message: string; retryable: boolean }
    | { kind: "none" }
  >({ kind: "checking" });

  // QR resolution runs once on mount, BEFORE the regular auth gate
  // renders, so a sticker scan never shows the login screen. The token
  // arrives via ?qr=… on first load; we strip it from the URL and
  // stash it in sessionStorage so refreshes stay anchored.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const params = new URLSearchParams(window.location.search);
    const urlToken = params.get("qr");
    const storedToken = getQrToken();
    const storedMachine = getQrMachine();
    const token = urlToken ?? storedToken;

    if (!token) {
      // Initial QR phase decided once on mount based on sessionStorage —
      // requires the post-hydration window to read.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQrPhase({ kind: "none" });
      return;
    }

    // Fast path: token already in sessionStorage from a previous
    // resolve in this tab. Reuse the cached machine info instead of
    // re-hitting the network on every refresh.
    if (!urlToken && storedToken && storedMachine) {
      setQrPhase({
        kind: "active",
        target: {
          account: { id: storedMachine.accountId, name: "" },
          machine: { id: storedMachine.id, name: storedMachine.name ?? "" },
        },
      });
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/qr/resolve?token=${encodeURIComponent(token)}`,
        );
        if (res.status === 404) {
          // Genuinely invalid/revoked token — only here do we drop the
          // cached session; a new sticker is the only way forward.
          if (cancelled) return;
          clearQrSession();
          setQrPhase({
            kind: "error",
            message: tQrError("invalid"),
            retryable: false,
          });
          return;
        }
        if (!res.ok) {
          // Transient server trouble — keep the token so "Try again"
          // (and a plain reload) can succeed once the blip passes.
          if (cancelled) return;
          setQrPhase({
            kind: "error",
            message: tQrError("lookupFailed", { status: res.status }),
            retryable: true,
          });
          return;
        }
        const body = (await res.json()) as {
          machineId: string;
          accountId: string;
          machineName: string | null;
        };
        if (cancelled) return;
        const info: QrMachineInfo = {
          id: body.machineId,
          accountId: body.accountId,
          name: body.machineName,
        };
        saveQrSession(token, info);
        // Strip ?qr= from the URL so the token isn't visible / re-used
        // on subsequent navigations. sessionStorage carries it onward.
        if (urlToken) {
          window.history.replaceState(null, "", window.location.pathname);
        }
        setQrPhase({
          kind: "active",
          target: {
            account: { id: body.accountId, name: "" },
            machine: { id: body.machineId, name: body.machineName ?? "" },
          },
        });
      } catch (err) {
        if (cancelled) return;
        console.error("QR resolve failed", err);
        setQrPhase({
          kind: "error",
          message: tQrError("networkFailed"),
          retryable: true,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const {
    user,
    isInitializing,
    currentAccount,
    accountsForbidden,
    currentMachine,
    machines,
    machinesForbidden,
    fleetSelected,
    consentStatus,
    consentError,
    reloadConsent,
    clearSelectedMachine,
  } = useAuth();
  useDeepLinkSelection();

  // QR session resolution outranks the Optipeople login flow.
  if (qrPhase.kind === "checking") {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--color-background)]">
        <Spinner className="h-6 w-6" />
      </div>
    );
  }
  if (qrPhase.kind === "error") {
    return (
      <QrErrorScreen message={qrPhase.message} retryable={qrPhase.retryable} />
    );
  }
  if (qrPhase.kind === "active") {
    return (
      <ChatApp
        account={qrPhase.target.account}
        machine={qrPhase.target.machine}
        footerNotice={<QrConsentBanner />}
      />
    );
  }

  if (isInitializing) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--color-background)]">
        <Spinner className="h-6 w-6" />
      </div>
    );
  }

  if (!user) return <LoginScreen />;
  // Block on mandatory consent before any app context loads. consentStatus
  // starts as null while the fetch is in flight — show the spinner rather
  // than risk flashing the account picker behind the gate. A failed fetch
  // gets a retry affordance instead of an infinite spinner.
  if (!consentStatus) {
    if (consentError) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-4 bg-[var(--color-background)] p-6 text-center">
          <p className="text-[15px] text-[var(--color-foreground)]">
            {tConsent("loadFailed")}
          </p>
          <Button variant="secondary" onClick={() => void reloadConsent()}>
            {tCommon("retry")}
          </Button>
        </div>
      );
    }
    return (
      <div className="flex h-full items-center justify-center bg-[var(--color-background)]">
        <Spinner className="h-6 w-6" />
      </div>
    );
  }
  if (consentStatus.needsConsent) return <ConsentScreen />;
  if (!currentAccount && !accountsForbidden) return <AccountSelectScreen />;
  // Operator-role users (accountsForbidden) have no account context and
  // therefore can't pick a machine either — skip straight to chat.
  // "All machines" (fleet) counts as a selection, same as a machine.
  if (currentAccount && !currentMachine && !fleetSelected && !machinesForbidden) {
    return <MachineSelectScreen />;
  }

  const scope = !currentMachine && fleetSelected ? "fleet" : "machine";
  // Operator-role users whose account/machine lookups came back
  // forbidden have nothing to chat against — the server would reject
  // every turn. Say so instead of rendering a chat that can't work.
  if (scope === "machine" && (!currentAccount || !currentMachine)) {
    return <NoMachineAccessScreen />;
  }

  return (
    <ChatApp
      account={
        currentAccount ? { id: currentAccount.id, name: currentAccount.name } : null
      }
      machine={
        currentMachine ? { id: currentMachine.id, name: currentMachine.name } : null
      }
      scope={scope}
      onChangeMachine={
        machines.length > 1 ? clearSelectedMachine : undefined
      }
    />
  );
}

// Dead end for logged-in users without any machine access. Same shell
// as the account/machine pickers (AppHeader carries the UserMenu with
// its logout entry) plus an explicit logout button so a shared tablet
// can be handed on.
function NoMachineAccessScreen() {
  const t = useTranslations("noMachineAccess");
  const tUserMenu = useTranslations("userMenu");
  const { logout } = useAuth();
  return (
    <div className="relative flex h-full flex-col bg-[var(--color-background)]">
      <AppHeader />
      <div className="flex flex-1 items-center justify-center px-4 py-6 sm:px-6 sm:py-10">
        <div
          className={cn(
            "msg-in w-full max-w-md rounded-[4px] bg-[var(--color-surface)] p-5 sm:p-8",
            "border-2 border-[var(--ds-grey-light-02)] shadow-[var(--ds-shadow-destructive)]",
          )}
        >
          <h1 className="mb-1 text-[20px] font-semibold text-[var(--color-foreground)] sm:text-[22px]">
            {t("heading")}
          </h1>
          <p className="mb-5 break-words text-[14px] text-[var(--color-muted-foreground)] sm:mb-6 sm:text-[15px]">
            {t("body")}
          </p>
          <Button type="button" variant="secondary" onClick={logout}>
            {tUserMenu("logout")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function QrErrorScreen({
  message,
  retryable,
}: {
  message: string;
  retryable: boolean;
}) {
  const t = useTranslations("qrError");
  const tCommon = useTranslations("common");
  return (
    <div className="flex h-full items-center justify-center bg-[var(--color-background)] p-6">
      <div className="max-w-md rounded-[var(--radius-lg)] border border-red-200 bg-red-50 p-6 text-center">
        <p className="text-[16px] font-medium text-red-800">{t("heading")}</p>
        <p className="mt-2 text-[14px] text-red-700">{message}</p>
        {retryable ? (
          <Button
            variant="secondary"
            className="mt-4"
            onClick={() => window.location.reload()}
          >
            {tCommon("retry")}
          </Button>
        ) : (
          <p className="mt-4 text-[12px] text-red-700/80">{t("askAdmin")}</p>
        )}
        <div className="mt-5 border-t border-red-200 pt-4 text-[13px] text-red-800">
          <p className="text-red-700/80">{t("supportHint")}</p>
          <p className="mt-1 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 font-medium">
            <a
              href={`tel:${tCommon("supportPhone").replace(/\s+/g, "")}`}
              className="hover:underline"
            >
              {tCommon("supportPhone")}
            </a>
            <a
              href={`mailto:${tCommon("supportEmail")}`}
              className="hover:underline"
            >
              {tCommon("supportEmail")}
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}

// 10 minutes of no chat activity (no streaming, no typing, no send) auto-
// prompts the operator to mark resolution. Long enough that they aren't
// nagged mid-task; short enough that the prompt still has context.
const IDLE_FEEDBACK_MS = 10 * 60 * 1000;

// 30 minutes with no activity at all resets the screen to a fresh chat.
// Shop-floor screens stay open for days, and the next operator to walk up
// should not inherit (or append to) the last person's conversation. The
// old one is closed server-side and distilled into knowledge from there.
const CHAT_RESET_MS = 30 * 60 * 1000;

type FeedbackState =
  | { phase: "hidden" }
  | { phase: "prompt" }
  | { phase: "answered_yes"; solution: string; submitting: boolean }
  | { phase: "answered_no"; comment: string; submitting: boolean }
  | { phase: "submitting" }
  | { phase: "thanks"; resolved: boolean }
  | { phase: "error"; message: string };

// Operator-side escalation flow. The "Tilkald service" pill button
// transitions hidden → confirm. On submit we POST /api/chat/escalate,
// move to submitting, then land on `done` — for SMS/email/webhook the
// server has already delivered to the tech; for service_ticket the
// done view exposes the share URL for copy.
type EscalateState =
  | { phase: "hidden" }
  | { phase: "confirm"; note: string }
  | { phase: "submitting"; note: string }
  | {
      phase: "done";
      channel: EscalateResponse["channel"];
      target: string;
      label: string | null;
      shareUrl: string;
    }
  | { phase: "error"; message: string };

// The live conversation is stashed in sessionStorage (per identity and
// machine) so a refresh, tab discard under memory pressure, or a detour
// to the camera app doesn't wipe the chat. Tool steps are stripped;
// attachments keep only their ids (object URLs don't survive a reload)
// and are re-signed on restore. Errored/
// empty assistant bubbles are dropped so a stale outage card doesn't
// resurrect. Keys carry who was chatting so a logout → login as someone
// else on the same tablet can never show the previous person's chat;
// logout / QR clear also wipe every slot (see clearChatStashes).
const CHAT_STASH_VERSION_PREFIX = `${CHAT_STASH_PREFIX}v2__`;
const CHAT_STASH_MAX_MESSAGES = 60;

function chatStashKey(identity: string, slot: string): string {
  return `${CHAT_STASH_VERSION_PREFIX}${identity}__${slot}`;
}

// One-time migration: pre-identity keys (`optiai_chat_<machineId>`)
// can't be attributed to anyone, so they're dropped rather than read.
let chatStashMigrated = false;
function migrateChatStash(): void {
  if (chatStashMigrated) return;
  chatStashMigrated = true;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const key = window.sessionStorage.key(i);
      if (
        key &&
        key.startsWith(CHAT_STASH_PREFIX) &&
        !key.startsWith(CHAT_STASH_VERSION_PREFIX)
      ) {
        doomed.push(key);
      }
    }
    for (const key of doomed) window.sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function loadChatStash(
  key: string,
): { conversationId: string | null; messages: Message[] } | null {
  try {
    migrateChatStash();
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      conversationId?: unknown;
      messages?: unknown;
    };
    if (!Array.isArray(parsed.messages)) return null;
    const messages = (parsed.messages as Message[])
      .filter(
        (m) =>
          (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string",
      )
      .map((m) => {
        if (!Array.isArray(m.attachments)) return { ...m, attachments: undefined };
        const attachments = m.attachments
          .filter((a) => a && typeof a.id === "string")
          .map((a) => ({
            id: a.id,
            mimeType: typeof a.mimeType === "string" ? a.mimeType : "",
            altText: typeof a.altText === "string" ? a.altText : null,
            previewUrl: "",
          }));
        return { ...m, attachments: attachments.length > 0 ? attachments : undefined };
      });
    return {
      conversationId:
        typeof parsed.conversationId === "string" ? parsed.conversationId : null,
      messages,
    };
  } catch {
    return null;
  }
}

function saveChatStash(
  key: string,
  conversationId: string | null,
  messages: Message[],
): void {
  try {
    const trimmed = messages
      .filter((m) => !(m.role === "assistant" && (m.error || !m.content)))
      .slice(-CHAT_STASH_MAX_MESSAGES)
      .map(({ role, content, createdAt, sources, images, attachments }) => ({
        role,
        content,
        createdAt,
        sources,
        images,
        attachments: attachments?.map(({ id, mimeType, altText }) => ({
          id,
          mimeType,
          altText,
        })),
      }));
    if (trimmed.length === 0) {
      window.sessionStorage.removeItem(key);
      return;
    }
    window.sessionStorage.setItem(
      key,
      JSON.stringify({ conversationId, messages: trimmed }),
    );
  } catch {
    // Quota exceeded or storage unavailable — persistence is best-effort.
  }
}

// Signs any restored attachment that has no displayable URL yet (stash
// restore, or a history row the server couldn't sign). Goes through
// /api/chat/attachments/[id]/url with the operator's own credentials
// (bearer or QR header). Failures leave the thumbnail frame empty —
// the id still rides along to the model either way.
async function resolveAttachmentUrls(
  messages: Message[],
): Promise<Map<string, string>> {
  const ids = Array.from(
    new Set(
      messages.flatMap((m) =>
        (m.attachments ?? []).filter((a) => !a.previewUrl).map((a) => a.id),
      ),
    ),
  );
  const out = new Map<string, string>();
  await Promise.all(
    ids.map(async (id) => {
      try {
        const res = await fetchWithAuth(
          `/api/chat/attachments/${encodeURIComponent(id)}/url`,
        );
        if (!res.ok) return;
        const body = (await res.json()) as { url?: unknown };
        if (typeof body.url === "string") out.set(id, body.url);
      } catch {
        // best-effort
      }
    }),
  );
  return out;
}

// Fills resolved URLs into whatever thread is current, matching by
// attachment id, so a thread swapped in meanwhile is left untouched.
function withAttachmentUrls(
  messages: Message[],
  urls: Map<string, string>,
): Message[] {
  if (urls.size === 0) return messages;
  return messages.map((m) =>
    m.attachments?.some((a) => !a.previewUrl && urls.has(a.id))
      ? {
          ...m,
          attachments: m.attachments.map((a) =>
            !a.previewUrl && urls.has(a.id)
              ? { ...a, previewUrl: urls.get(a.id)! }
              : a,
          ),
        }
      : m,
  );
}

function clearChatStash(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

// Tell the server a conversation is over after a screen reset, so it is
// stamped ended and distilled. Best-effort: the distill sweep closes
// long-idle conversations on its own if this never lands.
async function closeConversationOnServer(conversationId: string): Promise<void> {
  try {
    await fetchWithAuth(
      `/api/conversations/${encodeURIComponent(conversationId)}/close`,
      { method: "POST" },
    );
  } catch {
    // ignore
  }
}

// Fisher-Yates shuffle, returns up to `n` unique items from `items`.
// Used to pick the visible suggestion chips out of a larger candidate
// pool, and to pick the replacement when a chip rotates.
function pickRandom<T>(items: T[], n: number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, n);
}

function ChatApp({
  account,
  machine,
  scope = "machine",
  onChangeMachine,
  footerNotice,
}: {
  account: { id: string; name: string } | null;
  machine: { id: string; name: string } | null;
  // "fleet" = the account-wide "All machines" chat. machine is null;
  // the server resolves the machine set from the account. QR and
  // machine-picked chats stay "machine".
  scope?: "machine" | "fleet";
  onChangeMachine?: () => void;
  // Rendered inline at the top of the composer panel (e.g. the QR
  // terms notice) so it pushes the chat up instead of floating over it.
  footerNotice?: ReactNode;
}) {
  const tChat = useTranslations("chat");
  const tEscalate = useTranslations("escalate");
  const { logout, user } = useAuth();
  const locale = useLocale();
  // Session-expired card action: logged-in operators get "Log in again"
  // (logout → login screen; the stashed chat survives on this device).
  // QR operators must re-scan — no in-app action can mint a new token.
  const qrToken = getQrToken();
  const inQrMode = !!qrToken;
  const sessionAction = inQrMode
    ? undefined
    : { label: tChat("sessionExpiredAction"), onClick: logout };
  const isFleet = scope === "fleet";
  // Shown when the machine's KB is empty (or the suggestions fetch fails).
  // Intentionally broad so they make sense even without manual content.
  // Fleet chats always use their own static starters — there is no
  // per-machine suggestion pool to fetch when every machine is in scope.
  const FALLBACK_QUESTIONS = isFleet
    ? [
        tChat("fleetQuestions.q1"),
        tChat("fleetQuestions.q2"),
        tChat("fleetQuestions.q3"),
      ]
    : [
        tChat("fallbackQuestions.q1"),
        tChat("fallbackQuestions.q2"),
        tChat("fallbackQuestions.q3"),
      ];
  // Stash slot for refresh/tab-discard recovery. Fleet chats get their
  // own per-account slot so they never collide with a machine chat (or
  // with the machinesForbidden path, which stashes under "none").
  const stashSlot = isFleet
    ? `fleet_${account?.id ?? "unknown"}`
    : machine?.id ?? "none";
  // Who is chatting: the login (email) or, for anonymous QR operators,
  // the tail of the QR token — enough to separate two stickers, never
  // the whole secret.
  const stashIdentity = qrToken
    ? `qr_${qrToken.slice(-8)}`
    : user?.email ?? "anon";
  const stashKey = chatStashKey(stashIdentity, stashSlot);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  // Server creates a conversations row on the first request and streams
  // its id back. We thread it on subsequent requests so all turns end up
  // grouped together for the audit view. Reset whenever the operator
  // switches machines so the new chat starts a fresh row.
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState>({ phase: "hidden" });
  const [escalate, setEscalate] = useState<EscalateState>({ phase: "hidden" });
  // Pool of candidate starter questions for this machine, fetched once.
  // `visibleSuggestions` is the 3 currently rendered as chips, picked once
  // per page load — no rotation.
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [visibleSuggestions, setVisibleSuggestions] = useState<string[]>([]);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  // Set while a conversation picked from the drawer's history tab is
  // being fetched, so its row can show a spinner; historyError surfaces
  // a failed fetch above the composer.
  const [loadingConversationId, setLoadingConversationId] = useState<
    string | null
  >(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  // True when the operator is within ~120px of the bottom — auto-scroll
  // only kicks in then, so reading sources mid-stream doesn't fight us.
  const [isAtBottom, setIsAtBottom] = useState(true);
  // Drag-and-drop state for image attachments. Counter (not boolean) so
  // nested dragenter/leave events from child elements don't drop us out
  // of the drag-active visual prematurely.
  const [dragDepth, setDragDepth] = useState(0);
  // Lets the operator re-surface the starter chips after the first send.
  // Defaults to false — chips show by default when the chat is empty.
  const [forceShowSuggestions, setForceShowSuggestions] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Touch devices get Enter = newline (soft keyboards have no Shift).
  const coarsePointerRef = useRef(false);
  useEffect(() => {
    coarsePointerRef.current =
      window.matchMedia?.("(pointer: coarse)")?.matches ?? false;
  }, []);
  // Measured footer height drives the scroll area's bottom padding, so
  // stacked footer content (chips + cards + errors + attachment tray)
  // never hides the last messages behind the panel.
  const footerRef = useRef<HTMLElement>(null);
  const [footerHeight, setFooterHeight] = useState(224);
  useEffect(() => {
    const el = footerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      setFooterHeight(el.offsetHeight);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const pendingRef = useRef("");
  const streamDoneRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped whenever the chat context moves on (machine switch, history
  // open, new chat, Stop). A stream started under an older id must not
  // touch `messages` any more — they may belong to a different chat.
  const runIdRef = useRef(0);
  // Sequence for openConversation: only the newest request may apply.
  const openSeqRef = useRef(0);
  // Translations reached from the reset effect without re-running it.
  const tChatRef = useRef(tChat);
  useEffect(() => {
    tChatRef.current = tChat;
  }, [tChat]);

  // Tears down any in-flight stream without touching messages. Callers
  // decide what happens to the half-written bubble (mark stopped,
  // replace with a restored transcript, wipe).
  const cancelActiveStream = useCallback(() => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    pendingRef.current = "";
    streamDoneRef.current = true;
  }, []);

  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceConvOpen, setVoiceConvOpen] = useState(false);
  const tVoiceErrors = useTranslations("server.voiceErrors");
  // Whatever the user had typed before they hit record. The live
  // transcript is appended onto this so already-typed text isn't lost.
  const voicePrefixRef = useRef("");
  const liveTranscribe = useLiveTranscription({
    machineId: machine?.id ?? null,
    onChange: (text) => {
      const prefix = voicePrefixRef.current;
      setInput(prefix ? `${prefix} ${text}` : text);
    },
    onFinal: (text) => {
      const prefix = voicePrefixRef.current;
      const merged = prefix ? `${prefix} ${text}`.trim() : text.trim();
      setInput(merged);
      setVoiceError(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    onError: (message) => {
      const known = [
        "permissionDenied",
        "unsupported",
        "emptyRecording",
        "noSpeech",
        "transcriptionFailed",
        "connectionLost",
      ];
      setVoiceError(known.includes(message) ? tVoiceErrors(message) : message);
    },
  });

  // The recorder button JSX was written against a tri-state shape
  // (idle/recording/transcribing). Map the richer live-transcription
  // states onto it so the surrounding markup stays untouched.
  const voiceState: "idle" | "recording" | "transcribing" =
    liveTranscribe.state === "listening" || liveTranscribe.state === "connecting"
      ? "recording"
      : liveTranscribe.state === "finalizing"
        ? "transcribing"
        : "idle";
  const startVoice = useCallback(() => {
    voicePrefixRef.current = input.trim();
    void liveTranscribe.start();
  }, [input, liveTranscribe]);
  const stopVoice = useCallback(() => {
    void liveTranscribe.stop();
  }, [liveTranscribe]);
  useEffect(() => {
    // Switching machine = new conversation context. Restore this
    // machine's stashed conversation if the tab has one (refresh / tab
    // discard recovery); otherwise start clean. This synchronises
    // several local state slots with the externally-owned machine
    // selection; key-based remount would be a heavier refactor.
    //
    // A reply still streaming for the previous machine must not keep
    // landing in the new chat — kill it first.
    cancelActiveStream();
    let stash = loadChatStash(stashKey);
    // A stash older than CHAT_RESET_MS is a screen that slept through its
    // reset (tablet asleep, tab discarded). Treat it as reset rather than
    // resurrecting yesterday's chat for whoever wakes the screen.
    const stashLast = stash?.messages[stash.messages.length - 1];
    if (stashLast && Date.now() - stashLast.createdAt > CHAT_RESET_MS) {
      if (stash?.conversationId) void closeConversationOnServer(stash.conversationId);
      clearChatStash(stashKey);
      stash = null;
    }
    const restored = stash?.messages ?? [];
    // The stash never holds errored/empty assistant turns, so a chat
    // that was interrupted mid-answer restores ending on the user's
    // question. Give it a card with "Try again" instead of leaving the
    // question hanging with no way to re-ask.
    const last = restored[restored.length - 1];
    if (last?.role === "user") {
      restored.push({
        role: "assistant",
        content: "",
        createdAt: last.createdAt,
        error: { kind: "error", title: tChatRef.current("unansweredTitle") },
        errorMessage: tChatRef.current("unansweredBody"),
      });
    }
    if (restored.some((m) => m.attachments?.length)) {
      void resolveAttachmentUrls(restored).then((urls) =>
        setMessages((prev) => withAttachmentUrls(prev, urls)),
      );
    }
    /* eslint-disable react-hooks/set-state-in-effect */
    setStreaming(false);
    setConversationId(stash?.conversationId ?? null);
    setMessages(restored);
    setFeedback({ phase: "hidden" });
    setEscalate({ phase: "hidden" });
    setSuggestions([]);
    setVisibleSuggestions([]);
    setPendingAttachments((prev) => {
      for (const p of prev) URL.revokeObjectURL(p.previewUrl);
      return [];
    });
    setAttachmentError(null);
    setHistoryError(null);
    setLoadingConversationId(null);
    setForceShowSuggestions(false);
    setIsAtBottom(true);
    setDragDepth(0);
    /* eslint-enable react-hooks/set-state-in-effect */
    // stashKey covers every axis: it changes on machine switch, on
    // machine ↔ fleet scope changes, and when the identity changes.
  }, [stashKey, cancelActiveStream]);

  // Per-machine starter questions live on machine_kb keyed by locale and
  // are regenerated on KB changes (ingest / reset / delete). We fetch the
  // pool for the current operator language and pick 3 visible chips out
  // of it. Falls back to FALLBACK_QUESTIONS below if the array comes back
  // empty or the fetch fails. Re-runs when locale changes so a profile
  // language switch swaps the chips into the new language.
  useEffect(() => {
    const id = machine?.id;
    if (!id) return;
    let cancelled = false;
    // Reset synchronously on machine/locale switch so stale chips from
    // the previous machine never flash while the new pool loads.
    /* eslint-disable react-hooks/set-state-in-effect */
    setSuggestions([]);
    setVisibleSuggestions([]);
    /* eslint-enable react-hooks/set-state-in-effect */
    (async () => {
      try {
        // Same credentials as the chat POST (bearer or X-QR-Token) —
        // the route is scoped to the operator's machine access.
        const res = await fetchWithAuth(
          `/api/machines/${encodeURIComponent(id)}/suggestions?lang=${encodeURIComponent(locale)}`,
        );
        if (!res.ok) return;
        const body = (await res.json()) as { suggestions?: string[] };
        if (cancelled) return;
        if (Array.isArray(body.suggestions) && body.suggestions.length > 0) {
          const pool = body.suggestions;
          setSuggestions(pool);
          setVisibleSuggestions(pickRandom(pool, 3));
        }
      } catch {
        // Swallow — UI already falls back to FALLBACK_QUESTIONS.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [machine?.id, locale]);

  // Persist the conversation between renders — but never mid-stream
  // (messages mutate every animation frame while streaming).
  useEffect(() => {
    if (streaming) return;
    saveChatStash(stashKey, conversationId, messages);
  }, [messages, conversationId, streaming, stashKey]);

  const isEmpty = messages.length === 0;

  // Only auto-scroll if the operator is parked near the bottom. Scrolling
  // up to read a source mid-stream should NOT yank the view back; we'll
  // show a "Jump to latest" pill instead.
  useEffect(() => {
    if (!isAtBottom) return;
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages, streaming, isAtBottom]);

  // Track scroll position so we can disable sticky-bottom when the user
  // intentionally scrolls up. Threshold is generous (120px) so small
  // pixel jitter near the bottom doesn't toggle the state.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setIsAtBottom(distance < 120);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  function jumpToLatest() {
    setIsAtBottom(true);
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [input]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      abortRef.current?.abort();
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  // Revoke object URLs for any pending (un-sent) attachments when the
  // component unmounts. Sent messages keep their own object URLs alive
  // via the messages array — those are revoked implicitly on tab close.
  useEffect(() => {
    return () => {
      for (const p of pendingAttachments) URL.revokeObjectURL(p.previewUrl);
    };
    // We intentionally only want this on unmount, not on every change —
    // mid-session removal already revokes in removeAttachment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Idle prompt: arm a timer when the chat is settled (we have a
  // conversation, no streaming, no card already showing). Clear on any
  // activity. When it fires, surface the resolution card.
  const armIdleTimer = useCallback(() => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(() => {
      // Only auto-prompt if we still have a conversation and nothing is
      // happening — guards against the prompt flashing while the operator
      // started typing right at the deadline.
      setFeedback((prev) => (prev.phase === "hidden" ? { phase: "prompt" } : prev));
    }, IDLE_FEEDBACK_MS);
  }, []);

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  // Input is locked while a reply streams, after the chat was ended,
  // and while a history pick is being fetched (its transcript is about
  // to replace the thread — a send in that window would be lost).
  // Escalating does NOT lock the input — "also, it's now leaking oil"
  // after the tech was called is exactly the follow-up we want to keep.
  const inputLocked =
    streaming || feedback.phase === "thanks" || loadingConversationId !== null;
  const canAttach =
    !inputLocked &&
    !!machine?.id &&
    pendingAttachments.length < MAX_ATTACHMENTS;

  // Upload a single image file. The pending entry is added immediately
  // so the operator sees a thumbnail with a spinner; on success we fill
  // in the server-side id, on failure we leave it as "error" so the X
  // is the only meaningful affordance.
  const uploadAttachment = useCallback(
    async (file: File) => {
      const localId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random()}`;
      const previewUrl = URL.createObjectURL(file);
      setPendingAttachments((prev) => [
        ...prev,
        { localId, previewUrl, file, status: "uploading" },
      ]);
      try {
        if (!machine?.id) throw new Error("Missing machine");
        const form = new FormData();
        form.append("machineId", machine.id);
        form.append("file", file);
        const res = await fetchWithAuth("/api/chat/attachments", {
          method: "POST",
          body: form,
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `Upload failed (${res.status})`);
        }
        const data = (await res.json()) as { id: string };
        setPendingAttachments((prev) =>
          prev.map((p) =>
            p.localId === localId ? { ...p, status: "ready", id: data.id } : p,
          ),
        );
      } catch (err) {
        // An expired session surfaces as the same sentence the outage
        // card uses — "Session expired" in English is jargon to a Danish
        // operator.
        const msg =
          err instanceof SessionExpiredError
            ? tChat(inQrMode ? "sessionExpiredBodyQr" : "sessionExpiredBody")
            : err instanceof Error
              ? err.message
              : String(err);
        setPendingAttachments((prev) =>
          prev.map((p) =>
            p.localId === localId
              ? { ...p, status: "error", errorMessage: msg }
              : p,
          ),
        );
        setAttachmentError(msg);
      }
    },
    [machine, inQrMode, tChat],
  );

  const addAttachments = useCallback(
    (files: File[]) => {
      setAttachmentError(null);
      const slotsLeft = MAX_ATTACHMENTS - pendingAttachments.length;
      if (slotsLeft <= 0) {
        setAttachmentError(tChat("attachments.tooMany", { max: MAX_ATTACHMENTS }));
        return;
      }
      const accepted: File[] = [];
      let rejected = false;
      for (const f of files.slice(0, slotsLeft)) {
        const mimeOk = f.type === "image/png" || f.type === "image/jpeg" || f.type === "image/webp";
        if (!mimeOk) {
          rejected = true;
          continue;
        }
        if (f.size > ATTACHMENT_MAX_BYTES) {
          rejected = true;
          continue;
        }
        accepted.push(f);
      }
      if (rejected) {
        setAttachmentError(tChat("attachments.unsupported"));
      }
      if (files.length > slotsLeft) {
        setAttachmentError(tChat("attachments.tooMany", { max: MAX_ATTACHMENTS }));
      }
      for (const f of accepted) void uploadAttachment(f);
    },
    [pendingAttachments.length, tChat, uploadAttachment],
  );

  const removeAttachment = useCallback((localId: string) => {
    setPendingAttachments((prev) => {
      const next = prev.filter((p) => {
        if (p.localId === localId) {
          URL.revokeObjectURL(p.previewUrl);
          return false;
        }
        return true;
      });
      return next;
    });
  }, []);

  // Paste handler: turns clipboard images into attachments. Only active
  // while the textarea is focused so we don't fight other paste targets.
  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // Same gate as the + button and drag-drop: no machine (fleet), a
      // locked input or a full tray means pasted images fall through as
      // (nothing) rather than starting an upload we can't finish.
      if (!canAttach) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const files = items
        .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
        .map((it) => it.getAsFile())
        .filter((f): f is File => !!f);
      if (files.length > 0) {
        e.preventDefault();
        addAttachments(files);
      }
    },
    [addAttachments, canAttach],
  );

  useEffect(() => {
    if (
      conversationId &&
      !streaming &&
      feedback.phase === "hidden" &&
      messages.some((m) => m.role === "assistant" && m.content.length > 0)
    ) {
      armIdleTimer();
      return clearIdleTimer;
    }
    clearIdleTimer();
    return undefined;
    // `input` is in the deps on purpose: every keystroke re-arms the
    // timer, so an operator mid-sentence is never interrupted by the
    // "was this resolved?" prompt.
  }, [
    conversationId,
    streaming,
    feedback.phase,
    messages,
    input,
    armIdleTimer,
    clearIdleTimer,
  ]);

  // Reopen a conversation picked from the drawer's history tab. The
  // transcript replaces the current thread and conversationId is
  // adopted, so the next send appends to the same row rather than
  // starting a new one — the server re-checks ownership and scope on
  // every turn, so a stale id just falls back to a fresh conversation.
  //
  // Photos come back on the turn they were sent with (signed URLs from
  // the server), and their ids flow to /api/chat again so the model
  // keeps their captions. A photo-only turn whose photos are gone falls
  // back to a text placeholder.
  async function openConversation(id: string) {
    if (id === conversationId) return;
    const seq = ++openSeqRef.current;
    // Any reply mid-stream is abandoned — its bubble is marked stopped
    // so the thread stays coherent should the fetch below fail.
    stopGenerating();
    clearIdleTimer();
    setLoadingConversationId(id);
    setHistoryError(null);
    try {
      const qrToken = getQrToken();
      const url = qrToken
        ? `/api/conversations/${encodeURIComponent(id)}?qrToken=${encodeURIComponent(qrToken)}`
        : `/api/conversations/${encodeURIComponent(id)}`;
      const res = await fetchWithAuth(url);
      if (!res.ok) throw new Error(`Server error ${res.status}`);
      const body = (await res.json()) as OperatorConversationResponse;
      // A newer open / send / new-chat happened while this was in
      // flight — its result would clobber what the operator is now
      // looking at. Drop it.
      if (openSeqRef.current !== seq) return;
      const restored: Message[] = body.messages.map((m) => {
        const attachments = m.attachments?.map((a) => ({
          id: a.id,
          previewUrl: a.url ?? "",
          mimeType: a.mimeType,
          altText: a.altText,
        }));
        return {
          role: m.role,
          content:
            m.photoOnly && !attachments?.length
              ? tChat("restoredPhoto")
              : m.content,
          createdAt: new Date(m.createdAt).getTime(),
          ...(m.sources ? { sources: m.sources } : {}),
          ...(m.images ? { images: m.images } : {}),
          ...(attachments?.length ? { attachments } : {}),
        };
      });
      if (restored.some((m) => m.attachments?.some((a) => !a.previewUrl))) {
        void resolveAttachmentUrls(restored).then((urls) =>
          setMessages((prev) => withAttachmentUrls(prev, urls)),
        );
      }
      setStreaming(false);
      setMessages(restored);
      setConversationId(body.id);
      setFeedback({ phase: "hidden" });
      setEscalate({ phase: "hidden" });
      setInput("");
      setIsAtBottom(true);
      setForceShowSuggestions(false);
      setDragDepth(0);
      setAttachmentError(null);
      setVoiceError(null);
      setPendingAttachments((prev) => {
        for (const pending of prev) URL.revokeObjectURL(pending.previewUrl);
        return [];
      });
    } catch (err) {
      if (openSeqRef.current !== seq) return;
      console.error("Open conversation failed", err);
      setHistoryError(tChat("historyLoadFailed"));
    } finally {
      if (openSeqRef.current === seq) setLoadingConversationId(null);
    }
  }

  function startNewConversation() {
    openSeqRef.current += 1;
    cancelActiveStream();
    clearChatStash(stashKey);
    setLoadingConversationId(null);
    setStreaming(false);
    setMessages([]);
    setConversationId(null);
    setFeedback({ phase: "hidden" });
    setEscalate({ phase: "hidden" });
    setInput("");
    setIsAtBottom(true);
    setForceShowSuggestions(false);
    setDragDepth(0);
    setAttachmentError(null);
    setVoiceError(null);
    setHistoryError(null);
  }

  // Screen reset (CHAT_RESET_MS). Any change to the thread, the input or
  // the cards re-arms the timer; a live reply or dictation holds it off.
  // The ref keeps the timer calling the current render's closure.
  const resetScreenRef = useRef<() => void>(() => {});
  useEffect(() => {
    resetScreenRef.current = () => {
      if (conversationId) void closeConversationOnServer(conversationId);
      startNewConversation();
    };
  });
  useEffect(() => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = null;
    if (!conversationId || streaming || voiceState !== "idle") return undefined;
    resetTimerRef.current = setTimeout(
      () => resetScreenRef.current(),
      CHAT_RESET_MS,
    );
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    };
  }, [conversationId, streaming, voiceState, messages, input, feedback, escalate]);

  async function submitFeedback(resolved: boolean, solutionText?: string) {
    if (!conversationId) return;
    setFeedback(
      solutionText !== undefined
        ? resolved
          ? { phase: "answered_yes", solution: solutionText, submitting: true }
          : { phase: "answered_no", comment: solutionText, submitting: true }
        : { phase: "submitting" },
    );
    try {
      const res = await fetchWithAuth("/api/chat/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId,
          resolved,
          solutionText: solutionText && solutionText.trim().length > 0
            ? solutionText
            : null,
        }),
      });
      if (!res.ok) {
        throw new Error(`Server error ${res.status}`);
      }
      // The conversation is concluded — a refresh should start fresh
      // rather than resurrect a finished chat.
      clearChatStash(stashKey);
      setFeedback({ phase: "thanks", resolved });
    } catch (err: unknown) {
      console.error("Feedback submit failed", err);
      setFeedback({ phase: "error", message: tChat("errorNetworkBody") });
    }
  }

  async function submitEscalation(note: string) {
    // No conversationId yet means the operator hit "Call service"
    // before sending any message — the server will mint a conversation
    // from the note. Still require a machine so the technician knows
    // what's being escalated. Surface the block instead of silently
    // doing nothing.
    if (!conversationId && !machine?.id) {
      setEscalate({ phase: "error", message: tEscalate("noMachine") });
      return;
    }
    setEscalate({ phase: "submitting", note });
    try {
      const res = await fetchWithAuth("/api/chat/escalate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId,
          machineId: conversationId ? undefined : machine?.id ?? null,
          accountId: conversationId ? undefined : account?.id ?? null,
          note: note.trim() || null,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        throw new Error(
          body.error ?? `Server error ${res.status}`,
        );
      }
      const data = (await res.json()) as EscalateResponse;

      // All active channels (sms / email / webhook) are server-sent;
      // service_ticket exposes the share URL on the `done` view for the
      // operator to copy. Nothing to open client-side.

      // If the server minted a fresh conversation (note-only escalate),
      // adopt its id so any subsequent client logic that keys off
      // conversationId sees the right row.
      if (!conversationId && data.conversationId) {
        setConversationId(data.conversationId);
      }

      // Lock the chat (escalate.phase === "done" hides the feedback
      // prompt and locks the input bar) so the operator doesn't keep
      // typing as if the conversation is still live.
      setFeedback({ phase: "hidden" });
      setEscalate({
        phase: "done",
        channel: data.channel,
        target: data.target,
        label: data.label,
        shareUrl: data.shareUrl,
      });
    } catch (err: unknown) {
      console.error("Escalation failed", err);
      const msg =
        err instanceof Error &&
        err.message &&
        !err.message.startsWith("Server error")
          ? err.message
          : tChat("errorNetworkBody");
      setEscalate({ phase: "error", message: msg });
    }
  }

  function startDrain() {
    if (rafRef.current !== null) return;
    const tick = () => {
      const buf = pendingRef.current;
      if (buf.length === 0) {
        if (streamDoneRef.current) {
          rafRef.current = null;
          setStreaming(false);
          return;
        }
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      const chunkSize = Math.max(1, Math.ceil(buf.length / 60));
      const slice = buf.slice(0, chunkSize);
      pendingRef.current = buf.slice(chunkSize);

      setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        // The thread may have been swapped under us (machine switch,
        // history open) — never graft text onto a foreign message.
        if (!last || last.role !== "assistant" || last.error) return prev;
        copy[copy.length - 1] = { ...last, content: last.content + slice };
        return copy;
      });

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }

  // Posts `baseMessages` (which must end with a user turn followed by
  // an empty assistant placeholder) and streams the reply into that
  // placeholder. Shared by send() and retry() — the streaming shape is
  // identical, only how baseMessages was assembled differs.
  async function runChatStream(baseMessages: Message[]) {
    setStreaming(true);
    pendingRef.current = "";
    streamDoneRef.current = false;
    startDrain();

    const controller = new AbortController();
    abortRef.current = controller;
    const myRun = ++runIdRef.current;
    // Only a stream that still owns the thread may write to it. Stop,
    // machine switch, history open and new-chat all bump runIdRef.
    const owns = () => runIdRef.current === myRun;
    // `done` closes every healthy turn; `error` closes a failed one. A
    // stream that ends with neither was cut off (proxy timeout, dropped
    // connection) and must not be left looking like a finished answer.
    let sawDone = false;
    let sawError = false;

    try {
      const res = await fetchWithAuth("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          accountId: account?.id ?? null,
          machineId: machine?.id ?? null,
          ...(isFleet ? { scope: "fleet" } : {}),
          conversationId,
          // Error-flagged bubbles hold outage copy, not assistant prose —
          // they must never be shipped back to the model as real turns.
          // Empty assistant turns (a Stop before any text) are rejected
          // by the server — and carry nothing the model needs.
          messages: baseMessages
            .slice(0, -1)
            .filter(
              (m) =>
                !m.error && !(m.role === "assistant" && !m.content.trim()),
            )
            .map((m) => ({
              role: m.role,
              content: m.content,
              attachmentIds: m.attachments?.slice(0, MAX_ATTACHMENTS).map((a) => a.id),
            })),
        }),
      });

      if (!res.ok || !res.body) {
        // 401/403 mid-conversation = the session or QR token died. A
        // plain retry can never succeed — surface the dedicated card.
        if (res.status === 401 || res.status === 403) {
          throw new SessionExpiredError();
        }
        // The server's JSON error bodies are already translated for
        // the operator's locale — prefer them over a generic sentence.
        const body = (await res.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        throw new ChatHttpError(
          res.status,
          typeof body?.error === "string" && body.error.length > 0
            ? body.error
            : undefined,
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";

        for (const chunk of events) {
          const lines = chunk.split("\n");
          const eventLine = lines.find((l) => l.startsWith("event: "));
          const dataLine = lines.find((l) => l.startsWith("data: "));
          if (!eventLine || !dataLine) continue;
          const event = eventLine.slice(7).trim();
          const data = JSON.parse(dataLine.slice(6));

          if (event === "delta") {
            pendingRef.current += data.text;
            // Text streaming resumed → the model is back to writing
            // its reply. Mark any still-pending steps complete so the
            // shimmer/timer freezes on the final elapsed value. Covers
            // custom tools (search_kb) whose results never produce a
            // tool_result event of their own.
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (
                last?.role === "assistant" &&
                last.toolSteps?.some((s) => !s.completedAt)
              ) {
                const now = Date.now();
                copy[copy.length - 1] = {
                  ...last,
                  toolSteps: last.toolSteps.map((s) =>
                    s.completedAt ? s : { ...s, completedAt: now },
                  ),
                };
              }
              return copy;
            });
          } else if (event === "conversation") {
            if (typeof data.id === "string") setConversationId(data.id);
            // The server found the old conversation idle past its limit
            // and started a new one with only this question. Drop the old
            // turns so the screen matches what the model is answering.
            if (data.rolledOver === true && owns()) {
              setMessages((prev) => {
                let lastUser = -1;
                for (let i = prev.length - 1; i >= 0; i--) {
                  if (prev[i].role === "user") {
                    lastUser = i;
                    break;
                  }
                }
                return lastUser > 0 ? prev.slice(lastUser) : prev;
              });
            }
          } else if (event === "done") {
            sawDone = true;
          } else if (event === "truncated") {
            // Model hit max_tokens. The text is intact but incomplete —
            // flag the bubble so a short notice renders under it.
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === "assistant") {
                copy[copy.length - 1] = { ...last, truncated: true };
              }
              return copy;
            });
          } else if (event === "tool_use") {
            // Anthropic just opened a content block for a tool call —
            // either one of our custom tools (search_kb, list_documents)
            // or an MCP tool Anthropic invokes on our behalf. For MCP
            // the tool hasn't executed yet, which is why showing the
            // chip now (rather than waiting for the completed block)
            // is what makes the long waits feel alive.
            // Fallback id is only used if the server somehow omits one —
            // the lint rule flags Date.now/random as impure-in-render,
            // but this runs inside the SSE read loop, not React render.
            const id =
              typeof data.id === "string" && data.id.length > 0
                ? data.id
                // eslint-disable-next-line react-hooks/purity
                : `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === "assistant") {
                const steps = last.toolSteps ? [...last.toolSteps] : [];
                steps.push({
                  id,
                  name: typeof data.name === "string" ? data.name : "(tool)",
                  source: data.source === "mcp" ? "mcp" : undefined,
                  serverName:
                    typeof data.serverName === "string"
                      ? data.serverName
                      : undefined,
                  startedAt: Date.now(),
                });
                copy[copy.length - 1] = { ...last, toolSteps: steps };
              }
              return copy;
            });
          } else if (event === "tool_result") {
            // Only MCP emits these. Mark the matching step complete by
            // id so its timer stops and a ✓ replaces the spinner. If
            // Anthropic reported the tool errored, surface that.
            const toolUseId =
              typeof data.toolUseId === "string" ? data.toolUseId : null;
            const isError = data.isError === true;
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === "assistant" && last.toolSteps && toolUseId) {
                const now = Date.now();
                copy[copy.length - 1] = {
                  ...last,
                  toolSteps: last.toolSteps.map((s) =>
                    s.id === toolUseId && !s.completedAt
                      ? { ...s, completedAt: now, isError }
                      : s,
                  ),
                };
              }
              return copy;
            });
          } else if (event === "sources") {
            const sources = Array.isArray(data.sources)
              ? (data.sources as SourceRef[])
              : undefined;
            const images = Array.isArray(data.images)
              ? (data.images as ImageSourceRef[])
              : undefined;
            if (sources || images) {
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last?.role === "assistant") {
                  copy[copy.length - 1] = {
                    ...last,
                    ...(sources ? { sources } : {}),
                    ...(images ? { images } : {}),
                  };
                }
                return copy;
              });
            }
          } else if (event === "error") {
            sawError = true;
            // Whatever text already streamed stays on screen — the card
            // goes underneath it, so the operator keeps the half answer
            // and still gets "Try again".
            const flushed = pendingRef.current;
            pendingRef.current = "";
            const rawKind = typeof data.kind === "string" ? data.kind : "error";
            const kind: OutageInfo["kind"] =
              rawKind === "outage" ||
              rawKind === "overloaded" ||
              rawKind === "rate_limit"
                ? rawKind
                : "error";
            const title =
              typeof data.title === "string" && data.title.length > 0
                ? data.title
                : tChat("errorConnectionTitle");
            const statusUrl =
              typeof data.statusUrl === "string" ? data.statusUrl : undefined;
            const message =
              typeof data.message === "string" ? data.message : "";
            if (!owns()) continue;
            setMessages((prev) => {
              const copy = [...prev];
              const prevMsg = copy[copy.length - 1];
              const kept =
                prevMsg?.role === "assistant" ? prevMsg.content + flushed : "";
              copy[copy.length - 1] = {
                ...(prevMsg?.role === "assistant" ? prevMsg : {}),
                role: "assistant",
                content: kept,
                createdAt: prevMsg?.createdAt ?? Date.now(),
                error: { kind, title, statusUrl },
                errorMessage: message,
              };
              return copy;
            });
          }
        }
      }

      // Stream closed without `done` or `error`: the answer was cut
      // off upstream. An empty bubble becomes an error card; a partial
      // answer keeps its text and gets the card underneath.
      if (!sawDone && !sawError && owns()) {
        const flushed = pendingRef.current;
        pendingRef.current = "";
        const title = tChat("errorConnectionTitle");
        const body = tChat("errorCutOffBody");
        setMessages((prev) => {
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (!last || last.role !== "assistant" || last.error) return prev;
          copy[copy.length - 1] = {
            ...last,
            content: last.content + flushed,
            error: { kind: "error", title },
            errorMessage: body,
          };
          return copy;
        });
      }
    } catch (err: unknown) {
      // Caller-initiated aborts (component unmount, machine switch) aren't
      // errors — just stop quietly so the UI doesn't flash an outage card.
      if (controller.signal.aborted || !owns()) {
        // stopGenerating() / cancelActiveStream() already dealt with
        // the bubble (or replaced the thread). Nothing to render here.
        pendingRef.current = "";
      } else if (err instanceof SessionExpiredError) {
        // Auth is gone (expired bearer or revoked QR token). Render the
        // dedicated card with a working recovery action instead of a
        // retry loop that can never succeed.
        pendingRef.current = "";
        const inQrMode = !!getQrToken();
        setMessages((prev) => {
          const copy = [...prev];
          const prevMsg = copy[copy.length - 1];
          copy[copy.length - 1] = {
            role: "assistant",
            content: "",
            createdAt: prevMsg?.createdAt ?? Date.now(),
            error: { kind: "session", title: tChat("sessionExpiredTitle") },
            errorMessage: inQrMode
              ? tChat("sessionExpiredBodyQr")
              : tChat("sessionExpiredBody"),
          };
          return copy;
        });
      } else {
        // Network-level failure (fetch threw, non-2xx, missing body). We
        // don't know whether Anthropic itself is the culprit here, so we
        // don't link to their status page — just a generic outage card.
        // Raw error strings ("Failed to fetch", "Server error 500") are
        // jargon to an operator; log them, show a localized sentence.
        console.error("Chat stream failed", err);
        const http = err instanceof ChatHttpError ? err : null;
        // 4xx = the request itself was refused (too long, bad shape…);
        // repeating it verbatim can't help — except timeouts and rate
        // limits, which are exactly the cases where a retry does.
        const rejected =
          !!http &&
          http.status >= 400 &&
          http.status < 500 &&
          http.status !== 408 &&
          http.status !== 429;
        const body = http
          ? http.serverMessage ?? tChat("errorServerBody", { status: http.status })
          : tChat("errorNetworkBody");
        pendingRef.current = "";
        setMessages((prev) => {
          const copy = [...prev];
          const prevMsg = copy[copy.length - 1];
          copy[copy.length - 1] = {
            role: "assistant",
            content: "",
            createdAt: prevMsg?.createdAt ?? Date.now(),
            error: {
              kind: "error",
              title: rejected
                ? tChat("errorRequestTitle")
                : tChat("errorConnectionTitle"),
            },
            errorMessage: body,
            noRetry: rejected,
          };
          return copy;
        });
      }
    } finally {
      // Only the owning run may end the drain — a newer stream has its
      // own streamDoneRef lifecycle.
      if (owns()) streamDoneRef.current = true;
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  async function send(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    // Snapshot ready attachments at send-time. Anything still uploading
    // or errored is left in the tray — the operator can either wait or
    // remove it; we don't drop spinners silently into the sent message.
    const readyAttachments = pendingAttachments.filter((p) => p.status === "ready");
    const hasAttachments = readyAttachments.length > 0;
    if ((!text && !hasAttachments) || inputLocked) return;
    // A send supersedes any history open still in flight.
    openSeqRef.current += 1;
    // Any send means the operator isn't done — drop the idle prompt
    // (and any in-flight feedback state) so it doesn't sit there stale.
    clearIdleTimer();
    if (feedback.phase !== "hidden") setFeedback({ phase: "hidden" });
    // Continuing to chat after an escalation dismisses the "done" card.
    if (escalate.phase === "done") setEscalate({ phase: "hidden" });

    const userAttachments: ChatAttachment[] = readyAttachments.map((p) => ({
      id: p.id!,
      previewUrl: p.previewUrl,
      mimeType: p.file.type,
    }));

    // Wall-clock stamp for the per-message timestamp display. Both turns
    // share `now` so a paired user/assistant row reads as one moment.
    // eslint-disable-next-line react-hooks/purity
    const now = Date.now();
    const next: Message[] = [
      ...messages,
      {
        role: "user",
        content: text,
        createdAt: now,
        attachments: hasAttachments ? userAttachments : undefined,
      },
      { role: "assistant", content: "", createdAt: now },
    ];
    setMessages(next);
    setInput("");
    // Sending = the operator is committed to the current turn; snap to
    // bottom so they see the streaming reply even if they had scrolled
    // up while composing.
    setIsAtBottom(true);
    setForceShowSuggestions(false);
    // Clear only the attachments we just sent. Leave any in-flight
    // uploads or errors so the operator notices them. Keep the object
    // URLs alive — the message thumbnails are still pointing at them.
    setPendingAttachments((prev) =>
      prev.filter((p) => !readyAttachments.some((r) => r.localId === p.localId)),
    );
    setAttachmentError(null);

    await runChatStream(next);
  }

  // Retries the last turn after an outage card was shown. Replaces the
  // failed assistant bubble with a fresh empty one and re-streams from
  // the same conversation prefix — no new user message is appended.
  async function retry() {
    if (inputLocked) return;
    if (messages.length < 2) return;
    const failed = messages[messages.length - 1];
    if (failed?.role !== "assistant" || !failed.error) return;
    // eslint-disable-next-line react-hooks/purity
    const now = Date.now();
    const next: Message[] = [
      ...messages.slice(0, -1),
      { role: "assistant", content: "", createdAt: now },
    ];
    setMessages(next);
    await runChatStream(next);
  }

  // Regenerate the last assistant reply (after a successful turn). Drops
  // the existing bubble and re-streams from the same conversation prefix.
  async function regenerate() {
    if (inputLocked) return;
    if (messages.length < 2) return;
    const last = messages[messages.length - 1];
    if (last?.role !== "assistant") return;
    // eslint-disable-next-line react-hooks/purity
    const now = Date.now();
    const next: Message[] = [
      ...messages.slice(0, -1),
      { role: "assistant", content: "", createdAt: now },
    ];
    setMessages(next);
    await runChatStream(next);
  }

  // Manual cancel: aborts the in-flight stream. Text already received
  // (including anything still queued for the drain) is kept. A bubble
  // that never got any text becomes a "Stopped" card with "Try again" —
  // an empty assistant turn would otherwise sit there as "Working…"
  // forever and be rejected by the server on the next send.
  function stopGenerating() {
    if (!abortRef.current) return;
    const flushed = pendingRef.current;
    cancelActiveStream();
    const title = tChat("stoppedTitle");
    const body = tChat("stoppedBody");
    setMessages((prev) => {
      const copy = [...prev];
      const last = copy[copy.length - 1];
      if (!last || last.role !== "assistant" || last.error) return prev;
      const content = last.content + flushed;
      const now = Date.now();
      const toolSteps = last.toolSteps?.map((step) =>
        step.completedAt ? step : { ...step, completedAt: now },
      );
      copy[copy.length - 1] = content.trim()
        ? { ...last, content, toolSteps }
        : {
            ...last,
            content: "",
            toolSteps,
            error: { kind: "error", title },
            errorMessage: body,
          };
      return copy;
    });
    setStreaming(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Cmd/Ctrl+Enter always sends (even with Shift held — useful when
    // composing multiline messages). Plain Enter sends only without
    // Shift; Shift+Enter inserts a newline as usual. On touch devices
    // (no Shift key on soft keyboards) plain Enter inserts a newline —
    // the Send button is always visible there.
    const isEnter = e.key === "Enter";
    const isModifierEnter = isEnter && (e.metaKey || e.ctrlKey);
    const isPlainEnter =
      isEnter && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
    if (isPlainEnter && coarsePointerRef.current) return;
    if (isModifierEnter || isPlainEnter) {
      e.preventDefault();
      send();
    }
  }

  const hasAssistantReply = messages.some(
    (m) => m.role === "assistant" && m.content.length > 0,
  );
  const hasReadyAttachment = pendingAttachments.some((p) => p.status === "ready");
  const isUploadingAttachment = pendingAttachments.some(
    (p) => p.status === "uploading",
  );
  const canSend =
    !inputLocked &&
    !isUploadingAttachment &&
    (input.trim().length > 0 || hasReadyAttachment);
  const showActionButtons =
    feedback.phase === "hidden" &&
    (escalate.phase === "hidden" || escalate.phase === "error");
  const showConversationActions = !!conversationId && hasAssistantReply;

  return (
    <div className="flex h-full flex-col bg-[var(--color-background)]">
      <AppHeader />

      <div className="flex min-h-0 flex-1 bg-[var(--color-brand)]">
        {machine?.id ? (
          <KnowledgeDrawer
            source={{ kind: "machine", machineId: machine.id }}
            activeConversationId={conversationId}
            loadingConversationId={loadingConversationId}
            onSelectConversation={(id) => void openConversation(id)}
          />
        ) : isFleet && account?.id ? (
          <KnowledgeDrawer
            source={{ kind: "fleet", accountId: account.id }}
            activeConversationId={conversationId}
            loadingConversationId={loadingConversationId}
            onSelectConversation={(id) => void openConversation(id)}
          />
        ) : null}
        <div
          className={cn(
            "relative flex min-w-0 flex-1 flex-col bg-[var(--color-background)]",
            (machine?.id || isFleet) &&
              "overflow-hidden rounded-tl-[var(--radius)]",
          )}
        >
      <div ref={scrollRef} className="scroll-area flex-1 overflow-y-auto">
        {/* Bottom padding tracks the measured footer height (input bar,
            action pills, feedback/escalate cards, attachment tray can
            all stack), so content never scrolls under the panel. */}
        <div
          className="mx-auto max-w-3xl px-4 pt-6 sm:px-6 sm:pt-12"
          style={{ paddingBottom: footerHeight + 32 }}
        >
          {isEmpty ? (
            <div className="flex flex-col gap-3 sm:gap-4">
              <p className="msg-in max-w-2xl text-[18px] leading-[1.5] tracking-[-0.005em] text-[var(--color-foreground)] sm:text-[22px] sm:leading-[1.55]">
                {tChat(isFleet ? "fleetEmptyPrompt" : "emptyPrompt")}
              </p>
              <p
                role="note"
                className="msg-in flex max-w-2xl items-start gap-2.5 text-[16px] leading-[1.5] text-[var(--color-foreground)]/80 sm:text-[17px]"
              >
                <Info
                  className="mt-1 h-[18px] w-[18px] shrink-0 text-[var(--color-foreground)]/70"
                  aria-hidden
                />
                <span>
                  <span className="font-semibold text-[var(--color-foreground)]">
                    {tChat("disclaimerTitle")}
                  </span>{" "}
                  {tChat("disclaimerBody")}{" "}
                  <a
                    href="/legal/terms"
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-[var(--color-brand)] underline underline-offset-2"
                  >
                    {tChat("disclaimerLink")}
                  </a>
                </span>
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-6 sm:gap-8">
              {messages.map((m, i) => {
                const isLast = i === messages.length - 1;
                return (
                  <MessageRow
                    key={i}
                    message={m}
                    conversationId={conversationId}
                    locale={locale}
                    isStreaming={streaming && isLast}
                    sessionAction={sessionAction}
                    // Escalation stays machine-scoped — see the "Call
                    // service" button below.
                    onCallService={
                      isFleet
                        ? undefined
                        : () => setEscalate({ phase: "confirm", note: "" })
                    }
                    onRetry={!streaming && isLast && m.error ? retry : undefined}
                    // Follow-up chips only on the latest answer, and only
                    // once it has finished streaming.
                    onAsk={
                      !streaming && isLast && m.role === "assistant"
                        ? (q: string) => void send(q)
                        : undefined
                    }
                    onRegenerate={
                      !streaming &&
                      isLast &&
                      !m.error &&
                      m.role === "assistant" &&
                      m.content.length > 0
                        ? regenerate
                        : undefined
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
        {/* Streamed answers are invisible to screen readers otherwise —
            announce the completed assistant reply politely. */}
        <div aria-live="polite" className="sr-only">
          {!streaming &&
          messages.length > 0 &&
          messages[messages.length - 1].role === "assistant" &&
          !messages[messages.length - 1].error
            ? speakableText(messages[messages.length - 1].content)
            : ""}
        </div>
        {/* "Jump to latest" pill — only visible when the operator is
            scrolled up. Sits over the bottom-anchored content area, just
            above the composer panel (tracks its measured height). */}
        {!isAtBottom && messages.length > 0 && (
          <button
            type="button"
            onClick={jumpToLatest}
            aria-label={tChat("jumpToLatest")}
            style={{ bottom: footerHeight + 12 }}
            className={cn(
              "tap-target absolute left-1/2 z-20",
              "-translate-x-1/2 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5",
              "border border-[var(--color-hairline)] bg-[var(--color-surface)] text-[13px]",
              "text-[var(--color-foreground)] shadow-[var(--shadow-md)] transition-colors",
              "hover:bg-[var(--color-muted)]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]",
            )}
          >
            <ArrowDown className="h-3.5 w-3.5" />
            {tChat("jumpToLatest")}
          </button>
        )}
      </div>

      <footer
        ref={footerRef}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10"
      >
        {/* Soft fade above the solid panel — pure transparent → background.
            Sized small (24px) since the panel below now does the heavy
            lifting of hiding scroll content. */}
        <div
          aria-hidden
          className="pointer-events-none h-30 w-full"
          style={{
            background:
              "linear-gradient(to top, var(--color-background) 0%, oklch(from var(--color-background) l c h / 0%) 100%)",
          }}
        />
        {/* Full-width solid panel — covers the chat behind the input bar,
            the "Afslut samtale" pill row, and the feedback card. Without
            this, gaps to the sides of those (max-w-3xl) elements let
            scroll content bleed through. */}
        <div className="pointer-events-auto w-full bg-[var(--color-background)]">
        <div className="mx-auto max-w-3xl px-3 pb-[max(env(safe-area-inset-bottom),0.5rem)] pt-2 sm:px-4 sm:pb-8">
          {footerNotice}
          {(isEmpty || forceShowSuggestions) && (
            <div className="msg-in mb-6 sm:mb-10">
              <div className="flex max-w-xl flex-wrap gap-2">
                {(visibleSuggestions.length > 0
                  ? visibleSuggestions
                  : FALLBACK_QUESTIONS
                ).map((q, i) => {
                  return (
                    <Button
                      key={`${i}-${q}`}
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setForceShowSuggestions(false);
                        void send(q);
                      }}
                      disabled={inputLocked}
                      className="chip-in tap-target max-w-full rounded-full whitespace-normal text-left sm:text-[14px]"
                      style={{ ["--chip-index" as string]: i }}
                    >
                      {q}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}
          {escalate.phase !== "hidden" && (
            <div className="msg-in mb-3">
              <EscalateCard
                state={escalate}
                onSubmit={submitEscalation}
                onNoteChange={(note) =>
                  setEscalate((prev) =>
                    prev.phase === "confirm" ? { ...prev, note } : prev,
                  )
                }
                onCancel={() => setEscalate({ phase: "hidden" })}
                onStartNew={startNewConversation}
              />
            </div>
          )}
          {feedback.phase !== "hidden" && (
            <div className="msg-in mb-3">
              <FeedbackCard
                state={feedback}
                onAnswerYes={() =>
                  setFeedback({
                    phase: "answered_yes",
                    solution: "",
                    submitting: false,
                  })
                }
                onAnswerNo={() =>
                  setFeedback({
                    phase: "answered_no",
                    comment: "",
                    submitting: false,
                  })
                }
                onSubmitYes={(solution) => submitFeedback(true, solution)}
                onSubmitNo={(comment) => submitFeedback(false, comment)}
                onSolutionChange={(solution) =>
                  setFeedback((prev) =>
                    prev.phase === "answered_yes"
                      ? { ...prev, solution }
                      : prev.phase === "answered_no"
                        ? { ...prev, comment: solution }
                        : prev,
                  )
                }
                onDismiss={() => setFeedback({ phase: "hidden" })}
                onStartNew={startNewConversation}
              />
            </div>
          )}
          {voiceError && <InlineError message={voiceError} />}
          {historyError && <InlineError message={historyError} />}
          {pendingAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {pendingAttachments.map((p) => (
                <AttachmentChip
                  key={p.localId}
                  attachment={p}
                  onRemove={() => removeAttachment(p.localId)}
                />
              ))}
            </div>
          )}
          {attachmentError && <InlineError message={attachmentError} />}
          {isUploadingAttachment && (
            <p className="mb-2 flex items-center gap-1.5 text-[13px] text-[var(--color-muted-foreground)] sm:text-[14px]">
              <Spinner className="h-3.5 w-3.5" />
              {tChat("attachments.uploadingHint")}
            </p>
          )}
          {(machine?.name || isFleet || showActionButtons) && (
            <div className="msg-in mb-4 flex flex-wrap items-end gap-2 sm:mb-5">
              {(machine?.name || isFleet) &&
                (onChangeMachine ? (
                  <button
                    type="button"
                    onClick={onChangeMachine}
                    aria-label={tChat("changeMachineAria")}
                    title={tChat("changeMachineAria")}
                    className={cn(
                      "tap-target inline-flex rounded-[3px] transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]",
                    )}
                  >
                    <Tag
                      size="small"
                      leadingIcon={
                        isFleet ? (
                          <Boxes className="h-3 w-3" />
                        ) : (
                          <FolderTree className="h-3 w-3" />
                        )
                      }
                      className="cursor-pointer hover:brightness-95"
                    >
                      {isFleet ? tChat("fleetTag") : machine?.name}
                    </Tag>
                  </button>
                ) : (
                  <Tag
                    size="small"
                    leadingIcon={
                      isFleet ? (
                        <Boxes className="h-3 w-3" />
                      ) : (
                        <FolderTree className="h-3 w-3" />
                      )
                    }
                  >
                    {isFleet ? tChat("fleetTag") : machine?.name}
                  </Tag>
                ))}
              {showActionButtons && (
                <div className="ml-auto flex flex-wrap items-end justify-end gap-2">
                  {!isEmpty && visibleSuggestions.length > 0 && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setForceShowSuggestions((v) => !v)}
                      aria-pressed={forceShowSuggestions}
                      className="tap-target leading-[16px] sm:text-[14px]"
                    >
                      <Lightbulb className="mr-1.5 h-4 w-4" />
                      {forceShowSuggestions
                        ? tChat("hideSuggestions")
                        : tChat("showSuggestions")}
                    </Button>
                  )}
                  {/* Escalation is machine-specific (the technician
                      needs to know WHICH machine) — hidden in fleet
                      scope until the escalate flow learns to ask. */}
                  {!isFleet && (!!conversationId || !!machine?.id) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setEscalate({ phase: "confirm", note: "" })}
                      className="tap-target leading-[16px] sm:text-[14px]"
                    >
                      <Wrench className="mr-1.5 h-4 w-4" />
                      {tChat("callService")}
                    </Button>
                  )}
                  {showConversationActions && (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={startNewConversation}
                        disabled={streaming}
                        title={tChat("newChatAria")}
                        className="tap-target leading-[16px] sm:text-[14px]"
                      >
                        {tChat("newChat")}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setFeedback({ phase: "prompt" })}
                        className="tap-target leading-[16px] sm:text-[14px]"
                      >
                        {tChat("endConversation")}
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACHMENT_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              if (files.length > 0) addAttachments(files);
              e.target.value = "";
            }}
          />
          <div
            className={cn(
              "flex items-stretch gap-1.5 sm:gap-2",
              inputLocked && "opacity-60",
            )}
            onDragEnter={(e) => {
              if (!canAttach) return;
              if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
              e.preventDefault();
              setDragDepth((d) => d + 1);
            }}
            onDragOver={(e) => {
              if (!canAttach) return;
              if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }}
            onDragLeave={(e) => {
              if (!canAttach) return;
              if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
              e.preventDefault();
              setDragDepth((d) => Math.max(0, d - 1));
            }}
            onDrop={(e) => {
              if (!canAttach) return;
              const files = Array.from(e.dataTransfer?.files ?? []);
              if (files.length === 0) return;
              e.preventDefault();
              setDragDepth(0);
              addAttachments(files);
            }}
          >
            <FieldFrame
              focused={dragDepth > 0}
              className={cn(
                "relative flex min-w-0 flex-1 items-end gap-0.5 p-[6px] sm:gap-1 sm:p-[8px]",
                "focus-within:shadow-[inset_0_0_0_2px_var(--ds-green-80),var(--ds-shadow-input)]",
                dragDepth > 0 &&
                  "ring-2 ring-[var(--color-brand)]/40 ring-offset-1",
              )}
            >
              {dragDepth > 0 && canAttach && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[4px] bg-[var(--color-brand)]/8 text-[14px] font-medium text-[var(--color-brand)]">
                  <Plus className="mr-1.5 h-4 w-4" />
                  {tChat("attachments.dropHere")}
                </div>
              )}
              {/* Attachments are stored per machine — no machine, no
                  upload target. Hidden (not disabled) in fleet scope so
                  it doesn't read as broken. */}
              {!isFleet && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={!canAttach}
                aria-label={tChat("attachments.addAria")}
                title={tChat("attachments.addAria")}
                className={cn(
                  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors",
                  "text-[var(--ds-grey-medium-04)] hover:bg-[var(--ds-grey-light-02)]",
                  "disabled:opacity-40 disabled:hover:bg-transparent",
                )}
              >
                <Plus className="h-5 w-5" />
              </button>
              )}
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onPaste={onPaste}
                onKeyDown={onKeyDown}
                onInput={(e) => {
                  const el = e.currentTarget;
                  el.style.height = "auto";
                  el.style.height = `${el.scrollHeight}px`;
                }}
                placeholder={
                  feedback.phase === "thanks"
                    ? tChat("endedPlaceholder")
                    : voiceState === "recording"
                      ? tChat("recordingPlaceholder")
                      : voiceState === "transcribing"
                        ? tChat("transcribingPlaceholder")
                        : tChat("inputPlaceholder")
                }
                rows={1}
                disabled={inputLocked || voiceState !== "idle"}
                className={cn(
                  "min-w-0 flex-1 resize-none overflow-y-auto bg-transparent outline-none",
                  "px-1.5 py-[7px] sm:px-2 sm:py-[5px]",
                  "font-['Hanken_Grotesk',sans-serif] font-normal",
                  "text-[16px] leading-[22px] sm:text-[19px] sm:leading-[26px]",
                  "text-[var(--ds-grey-dark-09)]",
                  "placeholder:text-[var(--ds-grey-light-03)]",
                  "disabled:cursor-not-allowed disabled:text-[var(--ds-grey-medium-05)]",
                )}
              />
              <button
                type="button"
                onClick={() =>
                  voiceState === "recording" ? stopVoice() : startVoice()
                }
                disabled={inputLocked || voiceState === "transcribing"}
                aria-label={
                  voiceState === "recording"
                    ? tChat("voiceLabels.stopRecording")
                    : voiceState === "transcribing"
                      ? tChat("voiceLabels.transcribing")
                      : tChat("voiceLabels.recordVoice")
                }
                title={
                  voiceState === "recording"
                    ? tChat("voiceLabels.stopRecording")
                    : tChat("voiceLabels.recordVoice")
                }
                className={cn(
                  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors",
                  "text-[var(--ds-grey-medium-04)] hover:bg-[var(--ds-grey-light-02)]",
                  "disabled:opacity-40 disabled:hover:bg-transparent",
                  voiceState === "recording" &&
                    "bg-[var(--ds-red)] text-white hover:bg-[var(--ds-red-dark)] animate-pulse",
                )}
              >
                {voiceState === "transcribing" ? (
                  <Spinner className="h-5 w-5" />
                ) : voiceState === "recording" ? (
                  <Square className="h-4 w-4" fill="currentColor" />
                ) : (
                  <Mic className="h-5 w-5" />
                )}
              </button>
            </FieldFrame>
            {streaming ? (
              <Button
                size="lg"
                variant="secondary"
                onClick={stopGenerating}
                aria-label={tChat("stopAria")}
                title={tChat("stopAria")}
                className="h-11 shrink-0 px-3 sm:h-auto sm:px-8"
              >
                <Square
                  className="h-4 w-4 sm:mr-1.5"
                  fill="currentColor"
                  aria-hidden
                />
                <span className="hidden sm:inline-block">{tChat("stop")}</span>
              </Button>
            ) : (
              <Button
                size="lg"
                onClick={() => send()}
                disabled={!canSend}
                aria-label={tChat("send")}
                className="h-11 shrink-0 px-3 sm:h-auto sm:px-8"
              >
                <span
                  className={cn(
                    "hidden sm:inline-block",
                    canSend && "send-nudge",
                  )}
                >
                  {tChat("send")}
                </span>
                <ArrowUp
                  className={cn(
                    "h-5 w-5 sm:hidden",
                    canSend && "send-nudge",
                  )}
                  aria-hidden
                />
              </Button>
            )}
            {VOICE_CONVERSATION_ENABLED ? (
              <button
                type="button"
                onClick={() => setVoiceConvOpen(true)}
                disabled={
                  inputLocked ||
                  voiceState !== "idle" ||
                  !machine?.id ||
                  !account?.id
                }
                aria-label={tChat("voiceLabels.startConversation")}
                title={tChat("voiceLabels.startConversation")}
                className={cn(
                  "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[4px] border transition-colors sm:h-auto sm:w-[52px]",
                  "border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)]",
                  "hover:bg-[var(--color-muted)] disabled:opacity-60",
                )}
              >
                <AudioLines className="h-5 w-5" />
              </button>
            ) : null}
          </div>
        </div>
        </div>
      </footer>
        </div>
      </div>
      <div className="brand-stripe" aria-hidden>
        <span />
        <span />
        <span />
      </div>
      {VOICE_CONVERSATION_ENABLED && voiceConvOpen && machine?.id && account?.id ? (
        <VoiceConversation
          machineId={machine.id}
          accountId={account.id}
          onClose={() => setVoiceConvOpen(false)}
        />
      ) : null}
    </div>
  );
}

function MessageRow({
  message,
  conversationId,
  locale,
  isStreaming,
  sessionAction,
  onCallService,
  onRetry,
  onRegenerate,
  onAsk,
}: {
  message: Message;
  conversationId: string | null;
  locale: string;
  isStreaming?: boolean;
  sessionAction?: { label: string; onClick: () => void };
  onCallService?: () => void;
  onAsk?: (q: string) => void;
  onRetry?: () => void;
  onRegenerate?: () => void;
}) {
  const tChat = useTranslations("chat");
  if (message.role === "user") {
    const hasAttachments =
      !!message.attachments && message.attachments.length > 0;
    const hasText = message.content.length > 0;
    return (
      <div className="msg-in flex flex-col items-end gap-1.5">
        {hasAttachments && (
          <div className="flex max-w-[90%] flex-wrap justify-end gap-2 sm:max-w-[78%]">
            {message.attachments!.map((a) => (
              <a
                key={a.id}
                href={a.previewUrl || undefined}
                target="_blank"
                rel="noopener noreferrer"
                className="block h-24 w-24 overflow-hidden rounded-[6px] border border-[var(--color-hairline)] bg-[var(--color-muted)] shadow-[var(--shadow-sm)] sm:h-28 sm:w-28"
              >
                {/* Restored photos have no URL until it is signed. */}
                {a.previewUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={a.previewUrl}
                    alt={a.altText ?? ""}
                    className="h-full w-full object-cover"
                  />
                )}
              </a>
            ))}
          </div>
        )}
        {hasText && (
          <div
            className="max-w-[90%] rounded-[4px] px-4 py-2.5 text-[16px] leading-[1.5] whitespace-pre-wrap break-words shadow-[var(--shadow-sm)] sm:max-w-[78%] sm:px-5 sm:py-3 sm:text-[19px] sm:leading-[1.55]"
            style={{
              backgroundColor: "var(--color-accent)",
              color: "var(--color-primary-foreground)",
            }}
          >
            {message.content}
          </div>
        )}
        <MessageTimestamp createdAt={message.createdAt} locale={locale} />
      </div>
    );
  }

  // Outage / network failure card. Rendered in place of the markdown
  // bubble when nothing arrived, or beneath it when the answer broke
  // off part-way — either way the operator gets a clear non-prose
  // affordance ("Try again", optional status link) instead of a
  // chat-styled error sentence they might miss. Session expiry gets a
  // recovery action instead of a retry that can never succeed; request
  // rejections (4xx) get neither, since repeating them can't help.
  const errorCard = message.error ? (
    <OutageCard
      info={message.error}
      message={message.errorMessage ?? message.content}
      onRetry={
        message.error.kind === "session" || message.noRetry
          ? undefined
          : onRetry
      }
      action={message.error.kind === "session" ? sessionAction : undefined}
    />
  ) : null;

  if (errorCard && !message.content) return errorCard;

  if (!message.content) {
    // No text yet. If the model has already announced a tool call,
    // show the running step list so the operator sees we're doing
    // something specific (and a timer ticking) rather than a generic
    // "Working…".
    if (message.toolSteps && message.toolSteps.length > 0) {
      return <ToolStepsList steps={message.toolSteps} />;
    }
    return <WorkingRow />;
  }

  return (
    <div className="msg-in flex flex-col gap-3">
      <div className="relative">
        <Markdown
          onCallService={onCallService}
          onAsk={onAsk}
          streaming={isStreaming}
        >
          {message.content}
        </Markdown>
        {isStreaming && (
          <span className="stream-caret -ml-0.5 align-baseline" aria-hidden />
        )}
      </div>
      {isStreaming && message.toolSteps && message.toolSteps.length > 0 ? (
        <ToolStepsList steps={message.toolSteps} />
      ) : null}
      {message.truncated && !isStreaming && (
        <p
          role="note"
          className="flex items-center gap-2 text-[14px] text-[var(--color-muted-foreground)] sm:text-[15px]"
        >
          <Info className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {tChat("truncatedNotice")}
        </p>
      )}
      {errorCard}
      {!isStreaming && !message.error && (
        <div className="-mt-1 flex items-center gap-1">
          <SpeakButton
            text={speakableText(message.content)}
            conversationId={conversationId}
          />
          <CopyButton text={copyableText(message.content)} />
          {onRegenerate && (
            <IconButton
              onClick={onRegenerate}
              title={tChat("regenerate")}
              aria-label={tChat("regenerate")}
            >
              <RefreshCw className="h-4 w-4" />
            </IconButton>
          )}
          <MessageTimestamp
            createdAt={message.createdAt}
            locale={locale}
            className="ml-1"
          />
        </div>
      )}
      {message.images && message.images.length > 0 && (
        <ImageSources images={message.images} />
      )}
      {message.sources && message.sources.length > 0 && (
        <SourceChips sources={message.sources} />
      )}
    </div>
  );
}

// Renders a localised HH:MM next to message action rows. The full
// date/time is exposed via the title attribute so day-spanning sessions
// can still be disambiguated on hover.
function MessageTimestamp({
  createdAt,
  locale,
  className,
}: {
  createdAt: number;
  locale: string;
  className?: string;
}) {
  if (!createdAt) return null;
  const date = new Date(createdAt);
  const shortLabel = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  const fullLabel = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
  return (
    <time
      dateTime={date.toISOString()}
      title={fullLabel}
      className={cn(
        "select-none text-[11px] text-[var(--color-muted-foreground)]",
        className,
      )}
    >
      {shortLabel}
    </time>
  );
}

// Copy-to-clipboard for assistant message content. Matches SpeakButton
// sizing/affordance so they sit comfortably next to each other in the
// per-message action row. Falls back silently on insecure contexts —
// the markdown bubble itself is selectable.
function CopyButton({ text }: { text: string }) {
  const tChat = useTranslations("chat");
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard write can fail on insecure contexts — silent.
    }
  }
  const label = copied ? tChat("copied") : tChat("copy");
  return (
    <IconButton
      onClick={() => void copy()}
      title={label}
      aria-label={label}
      className={cn(copied && "text-emerald-600 hover:text-emerald-600")}
    >
      {copied ? (
        <Check className="h-4 w-4" />
      ) : (
        <Copy className="h-4 w-4" />
      )}
    </IconButton>
  );
}

// Inline error row used by both attachment and voice failures so the
// two surfaces look identical (icon + sentence + same colour/size).
function InlineError({ message }: { message: string }) {
  return (
    <div
      role="status"
      className="mb-2 flex items-start gap-1.5 text-[13px] sm:text-[14px]"
      style={{ color: "var(--ds-red)" }}
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{message}</span>
    </div>
  );
}

// Pre-send thumbnail with status overlay (spinner while uploading,
// red border on error). The X button is always available so the
// operator can clear a failed upload without retrying.
function AttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: PendingAttachment;
  onRemove: () => void;
}) {
  const tCommon = useTranslations("common");
  const tChat = useTranslations("chat");
  return (
    <div
      className={cn(
        "relative h-20 w-20 overflow-hidden rounded-[6px] border bg-[var(--color-muted)] shadow-[var(--shadow-sm)]",
        attachment.status === "error"
          ? "border-[var(--ds-red)]"
          : "border-[var(--color-hairline)]",
      )}
      title={
        attachment.status === "error"
          ? attachment.errorMessage ?? tChat("attachments.failed")
          : attachment.file.name
      }
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={attachment.previewUrl}
        alt=""
        className={cn(
          "h-full w-full object-cover",
          attachment.status !== "ready" && "opacity-60",
        )}
      />
      {attachment.status === "uploading" && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/20">
          <Spinner className="h-5 w-5" />
        </div>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={tCommon("remove")}
        className="tap-target absolute right-0.5 top-0.5 inline-flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function WorkingRow() {
  const t = useTranslations("chat");
  return (
    <div className="msg-in flex items-center gap-2.5 text-[18px]">
      <span className="text-shimmer font-medium">{t("working")}</span>
    </div>
  );
}

// Re-render hook for the live elapsed-time display on the currently
// running tool step. We tick once a second while the step is open;
// once `completedAt` is set the timer freezes on its final value and
// the interval is cleared. We use Date.now() (not a ref) so React
// renders the new value without extra plumbing.
function useElapsedSeconds(startedAt: number, completedAt?: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (completedAt) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [completedAt]);
  const end = completedAt ?? now;
  return Math.max(0, Math.floor((end - startedAt) / 1000));
}

// Render the full sequence of tool calls in the current turn, oldest
// at the top. Each row shows a friendly label and an elapsed-time
// counter; finished rows freeze with a ✓ (or ⚠ if the tool errored).
// Keeping completed steps visible is the difference between "feels
// stuck on get_machines_basic_info" and "two tools done, one in
// flight" — same wall-clock wait, very different perceived progress.
function ToolStepsList({ steps }: { steps: ToolStep[] }) {
  return (
    <div className="msg-in flex flex-col gap-1 text-[14px] text-[var(--color-muted-foreground)] sm:text-[15px]">
      {steps.map((step) => (
        <ToolStepRow key={step.id} step={step} />
      ))}
    </div>
  );
}

function ToolStepRow({ step }: { step: ToolStep }) {
  const t = useTranslations("chat");
  const isActive = !step.completedAt;
  const elapsed = useElapsedSeconds(step.startedAt, step.completedAt);

  // Friendly labels: our two custom tools have top-level keys; every
  // MCP tool lives under `chat.toolLabels.<name>`. Unknown MCP tools
  // fall back to a generic "Fetching machine data" with the raw name
  // appended so operators still see which endpoint fired.
  let label: string;
  if (step.name === "search_kb") {
    label = t("toolSearching");
  } else if (step.name === "list_documents") {
    label = t("toolListing");
  } else if (t.has(`toolLabels.${step.name}`)) {
    label = t(`toolLabels.${step.name}` as Parameters<typeof t>[0]);
  } else if (step.source === "mcp") {
    label = t("toolFetchingMachineDataNamed", { name: step.name });
  } else {
    label = t("toolRunningNamed", { name: step.name });
  }

  return (
    <div className="flex items-center gap-2">
      <span className="inline-flex h-3.5 w-3.5 items-center justify-center">
        {isActive ? (
          <Spinner className="h-3.5 w-3.5" />
        ) : step.isError ? (
          <AlertCircle className="h-3.5 w-3.5 text-[color:var(--destructive,#dc2626)]" />
        ) : (
          <Check className="h-3.5 w-3.5" />
        )}
      </span>
      <span className={isActive ? "text-shimmer" : ""}>{label}</span>
      <span className="tabular-nums text-[12px] opacity-70">({elapsed}s)</span>
    </div>
  );
}

// Thumbnails (real <img>) for standalone uploaded images and clickable
// page cards for figures pulled out of a PDF. The signed URL is fetched
// lazily on mount per asset; if it fails we just hide the thumbnail —
// the source chip below still gives the operator a path to the doc.
function ImageSources({ images }: { images: ImageSourceRef[] }) {
  return (
    <div className="flex flex-wrap items-stretch gap-3 pt-1">
      {images.map((im) => (
        <ImageSourceCard key={im.assetId} image={im} />
      ))}
    </div>
  );
}

function ImageSourceCard({ image }: { image: ImageSourceRef }) {
  const tCommon = useTranslations("common");
  const viewer = useFileViewer();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const isPdfFigure = image.mimeType === "application/pdf";

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithAuth(
          `/api/assets/${encodeURIComponent(image.assetId)}/url`,
        );
        if (!res.ok) throw new Error(`asset url ${res.status}`);
        const body = (await res.json()) as { url?: string };
        if (cancelled) return;
        if (body.url) setUrl(body.url);
        else setFailed(true);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [image.assetId]);

  if (failed) return null;

  function onClick() {
    if (!url) return;
    viewer.open({
      kind: "asset",
      id: image.assetId,
      title: image.altText || image.documentTitle,
      mimeType: image.mimeType,
      page: isPdfFigure ? image.pageFrom : null,
    });
  }

  const pageLabel =
    image.pageFrom != null ? ` · ${tCommon("page", { n: image.pageFrom })}` : "";

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!url}
      title={`${image.altText} — ${image.documentTitle}${pageLabel}`}
      className={cn(
        "group flex w-44 flex-col gap-1.5 overflow-hidden rounded-[6px] border border-[var(--color-hairline)] bg-[var(--color-surface)] p-1.5 text-left",
        "shadow-[var(--shadow-sm)] transition-colors hover:border-[var(--color-brand)]/40",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]",
        "disabled:cursor-default disabled:opacity-60",
      )}
    >
      <div className="relative aspect-square w-full overflow-hidden rounded-[4px] bg-[var(--color-muted)]">
        {url && !isPdfFigure ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={url}
            alt={image.altText}
            className="h-full w-full object-cover"
            onError={() => setFailed(true)}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-[var(--color-muted-foreground)]">
            {url ? (
              <FileText className="h-8 w-8" />
            ) : (
              <Spinner className="h-4 w-4" />
            )}
          </div>
        )}
      </div>
      <p className="line-clamp-2 px-0.5 text-[11px] leading-tight text-[var(--color-foreground)]">
        {image.altText}
      </p>
      <p className="line-clamp-1 px-0.5 text-[10px] text-[var(--color-muted-foreground)]">
        {image.documentTitle}
        {pageLabel}
      </p>
    </button>
  );
}

function FeedbackCard({
  state,
  onAnswerYes,
  onAnswerNo,
  onSubmitYes,
  onSubmitNo,
  onSolutionChange,
  onDismiss,
  onStartNew,
}: {
  state: FeedbackState;
  onAnswerYes: () => void;
  onAnswerNo: () => void;
  onSubmitYes: (solution: string) => void;
  onSubmitNo: (comment: string) => void;
  onSolutionChange: (solution: string) => void;
  onDismiss: () => void;
  onStartNew: () => void;
}) {
  const t = useTranslations("feedback");
  const tCommon = useTranslations("common");
  if (state.phase === "thanks") {
    return (
      <div className="rounded-[4px] border border-[var(--color-hairline)] bg-[var(--color-surface)] p-3 shadow-[var(--shadow-md)] sm:p-4">
        <div className="flex flex-col items-start gap-3 sm:flex-row">
          <CheckCircle2
            className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600"
            aria-hidden
          />
          <div className="flex-1 min-w-0">
            <p className="text-[15px] font-medium text-[var(--color-foreground)]">
              {t("thanksTitle")}
            </p>
            <p className="mt-0.5 text-[13px] text-[var(--color-muted-foreground)]">
              {state.resolved ? t("thanksResolved") : t("thanksUnresolved")}
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={onStartNew}
            className="w-full sm:w-auto"
          >
            {t("startNew")}
          </Button>
        </div>
      </div>
    );
  }

  if (state.phase === "error") {
    return (
      <div className="rounded-[4px] border border-red-200 bg-red-50 p-4 text-[14px] text-red-700">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="font-medium">{t("errorTitle")}</p>
            <p className="mt-0.5 text-[13px]">{state.message}</p>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            className="tap-target text-red-700/70 hover:text-red-700"
            aria-label={tCommon("close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  }

  const submitting =
    state.phase === "submitting" ||
    (state.phase === "answered_yes" && state.submitting) ||
    (state.phase === "answered_no" && state.submitting);

  return (
    <div className="rounded-[4px] border border-[var(--color-hairline)] bg-[var(--color-surface)] p-3 shadow-[var(--shadow-md)] sm:p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-medium text-[var(--color-foreground)]">
            {t("prompt")}
          </p>
          <p className="mt-0.5 text-[13px] text-[var(--color-muted-foreground)]">
            {t("promptHint")}
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          disabled={submitting}
          className="tap-target shrink-0 text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)] disabled:opacity-50"
          aria-label={tCommon("close")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {state.phase === "prompt" || state.phase === "submitting" ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={onAnswerYes} disabled={submitting}>
            <ThumbsUp className="mr-1.5 h-4 w-4" />
            {t("yes")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={onAnswerNo}
            disabled={submitting}
          >
            <ThumbsDown className="mr-1.5 h-4 w-4" />
            {t("no")}
          </Button>
          {submitting && (
            <Spinner className="ml-1 h-4 w-4" />
          )}
        </div>
      ) : state.phase === "answered_yes" ? (
        <SolutionForm
          value={state.solution}
          submitting={submitting}
          labelKey="solutionLabel"
          placeholderKey="solutionPlaceholder"
          onChange={onSolutionChange}
          onSubmit={() => onSubmitYes(state.solution)}
          onSkip={() => onSubmitYes("")}
        />
      ) : state.phase === "answered_no" ? (
        <SolutionForm
          value={state.comment}
          submitting={submitting}
          labelKey="noCommentLabel"
          placeholderKey="noCommentPlaceholder"
          onChange={onSolutionChange}
          onSubmit={() => onSubmitNo(state.comment)}
          onSkip={() => onSubmitNo("")}
        />
      ) : null}
    </div>
  );
}

function SolutionForm({
  value,
  submitting,
  labelKey,
  placeholderKey,
  onChange,
  onSubmit,
  onSkip,
}: {
  value: string;
  submitting: boolean;
  labelKey: "solutionLabel" | "noCommentLabel";
  placeholderKey: "solutionPlaceholder" | "noCommentPlaceholder";
  onChange: (v: string) => void;
  onSubmit: () => void;
  onSkip: () => void;
}) {
  const t = useTranslations("feedback");
  return (
    <div className="mt-3 flex flex-col gap-2">
      <label
        htmlFor="solution"
        className="text-[12px] uppercase tracking-wide text-[var(--color-muted-foreground)]"
      >
        {t(labelKey)}
      </label>
      <Textarea
        id="solution"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        disabled={submitting}
        placeholder={t(placeholderKey)}
      />
      <div className="flex justify-end gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={onSkip}
          disabled={submitting}
        >
          {t("skip")}
        </Button>
        <Button size="sm" onClick={onSubmit} disabled={submitting}>
          {submitting ? <Spinner className="h-4 w-4" /> : t("submit")}
        </Button>
      </div>
    </div>
  );
}

function EscalateCard({
  state,
  onSubmit,
  onNoteChange,
  onCancel,
  onStartNew,
}: {
  state: EscalateState;
  onSubmit: (note: string) => void;
  onNoteChange: (note: string) => void;
  onCancel: () => void;
  onStartNew: () => void;
}) {
  const t = useTranslations("escalate");
  if (state.phase === "done") {
    const target = state.label ?? state.target;
    return (
      <div className="rounded-[4px] border border-amber-200 bg-amber-50 p-3 shadow-[var(--shadow-md)] sm:p-4">
        <div className="flex flex-col items-start gap-3 sm:flex-row">
          <Wrench
            className="mt-0.5 h-5 w-5 shrink-0 text-amber-700"
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-medium text-amber-900">
              {t("doneTitle")}
            </p>
            <p className="mt-0.5 break-words text-[13px] text-amber-900/80">
              {state.channel === "sms"
                ? t("doneSms", { target })
                : state.channel === "email"
                  ? t("doneEmail", { target })
                  : state.channel === "webhook"
                    ? t("doneWebhook", { label: state.label ?? "none" })
                    : t("doneServiceTicket")}
            </p>
            {state.channel === "service_ticket" && (
              <ShareLinkRow url={state.shareUrl} />
            )}
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={onStartNew}
            className="w-full sm:w-auto"
          >
            {t("startNew")}
          </Button>
        </div>
      </div>
    );
  }

  if (state.phase === "error") {
    return (
      <div className="rounded-[4px] border border-red-200 bg-red-50 p-4 text-[14px] text-red-700">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="font-medium">{t("errorTitle")}</p>
            <p className="mt-0.5 text-[13px]">{state.message}</p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="tap-target text-red-700/70 hover:text-red-700"
            aria-label={t("cancel")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  }

  if (state.phase !== "confirm" && state.phase !== "submitting") return null;
  const submitting = state.phase === "submitting";
  const note = state.note;

  return (
    <div className="rounded-[4px] border border-amber-200 bg-amber-50/60 p-3 shadow-[var(--shadow-md)] sm:p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-medium text-amber-900">
            {t("confirmTitle")}
          </p>
          <p className="mt-0.5 text-[13px] text-amber-900/80">
            {t("confirmHint")}
          </p>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          className="tap-target shrink-0 text-amber-900/60 hover:text-amber-900 disabled:opacity-50"
          aria-label={t("cancel")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-3 flex flex-col gap-2">
        <Textarea
          value={note}
          onChange={(e) => onNoteChange(e.target.value)}
          rows={2}
          disabled={submitting}
          placeholder={t("notePlaceholder")}
        />
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={onCancel}
            disabled={submitting}
          >
            {t("cancel")}
          </Button>
          <Button
            size="sm"
            onClick={() => onSubmit(note)}
            disabled={submitting}
          >
            {submitting ? (
              <Spinner className="h-4 w-4" />
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <Wrench className="h-4 w-4" />
                {t("submit")}
              </span>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

function ShareLinkRow({ url }: { url: string }) {
  const t = useTranslations("escalate");
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API can fail on insecure contexts; the input below
      // still lets the operator select-and-copy manually.
    }
  }
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <input
        readOnly
        value={url}
        onFocus={(e) => e.currentTarget.select()}
        className="min-w-0 flex-1 truncate rounded-[var(--radius)] border border-amber-200 bg-white px-3 py-1.5 text-[12px] text-amber-900"
      />
      <button
        type="button"
        onClick={() => void copy()}
        className="tap-target inline-flex shrink-0 items-center gap-1.5 rounded-[var(--radius)] border border-amber-200 bg-white px-3 py-1.5 text-[13px] text-amber-900 hover:bg-amber-100"
      >
        {copied ? (
          <>
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
            {t("copied")}
          </>
        ) : (
          <>
            <Copy className="h-3.5 w-3.5" />
            {t("copy")}
          </>
        )}
      </button>
    </div>
  );
}
