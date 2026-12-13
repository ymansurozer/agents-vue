/**
 * Vue port of `@cloudflare/ai-chat/react`'s `useAgentChat`, because neither `agents` nor
 * `@cloudflare/ai-chat` ships a Vue client — both expose only `./react`.
 *
 * The transport is upstream's: `WebSocketChatTransport` from `agents/chat/transport`, which the
 * 0.2.x hand-rolled copy replaced. What lives here is the frame dispatcher the transport cannot
 * live without (`agents/src/chat/ws-chat-transport.ts` — "resume coordination is provided by
 * integrations such as useAgentChat"), plus the pieces React's hook keeps in state.
 *
 * What this hook does that the 0.2.x line did not:
 * - the transport comes from `agents/chat/transport`; its option is `agent`, not `socket`
 * - `retryPendingResume()` on socket open, so a handshake lost with the previous socket is
 *   re-sent on the replacement instead of timing out
 * - `setAgent()` exposed, which invalidates the transport's resume generation
 * - `handleStreamResumeNone` takes the probe id, so a stale NONE cannot settle a newer probe
 * - the initial `get-messages` fetch (React does this through `use()`; here it is an async seed)
 * - `connectionState` and `connectionError`, from the socket's own open/close and its terminal
 *   failures (PartySocket does the backing off; these only observe)
 * - a replacement socket re-reads `get-messages` and merges it unless `resyncOnReconnect` is
 *   false, for a server that pushes a snapshot itself
 * - `onStateUpdate` forwarded to the `AgentClient`, which is where React's `useAgent` takes it
 * - a turn a reopened socket did not start — one the server re-ran after its stream died — is watched
 *   through the fallback rather than resumed through the SDK, which would start a second message
 *   beside the one it continues; its replay skips the chunks this client already applied
 * - the four client-side bugs the Vue port carried, fixed against the React client: client-side
 *   tool calls dispatched off the rendered transcript rather than off the SDK's own callback; the
 *   early-continuation branch, so an announced continuation is observed or launched but never
 *   both; the continuation armed before the tool frame is sent; and an unmatchable streaming tail
 *   dropped rather than appended, with message ids minted without `Math.random`
 *
 * The cross-tab observer upstream's React hook carries is deliberately left out.
 */
import type { Chat } from "@ai-sdk/vue";
import { ResumableChat, type LostRequest } from "./resumable-chat";
import type { StreamChunkData } from "agents/chat";
import { StreamAccumulator } from "./observed-stream";
import { WebSocketChatTransport, type AgentConnection } from "agents/chat/transport";
import { AgentClient, type AgentClientOptions, type AgentConnectionError } from "agents/client";
import {
  getToolName,
  isDataUIPart,
  isToolUIPart,
  type ChatStatus,
  type ChatTransport,
  type JSONSchema7,
  type Tool,
  type UIMessage,
} from "ai";
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";

interface AgentClientTool<Input = unknown, Output = unknown> {
  description?: Tool["description"];
  parameters?: JSONSchema7;
  inputSchema?: JSONSchema7;
  execute?: (input: Input) => Output | Promise<Output>;
}

interface AgentToolOutput {
  toolCallId: string;
  output?: unknown;
  state?: "output-available" | "output-error";
  errorText?: string;
}

interface AgentToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

interface ClientToolSchema {
  name: string;
  description?: Tool["description"];
  parameters?: JSONSchema7;
}

type StateOf<AgentT> = AgentT extends { readonly state: infer S } ? S : AgentT;

export interface UseAgentChatOptions<
  AgentT = unknown,
  ChatMessage extends UIMessage = UIMessage,
  State = StateOf<AgentT>,
> {
  /** AgentClient connection config — agent name, host, basePath, etc. */
  client: AgentClientOptions<State>;
  initialMessages?: ChatMessage[];
  /** Extra body to include with every request — static object or (sync/async) function. */
  body?: Record<string, unknown> | (() => Record<string, unknown> | Promise<Record<string, unknown>>);
  tools?: Record<string, AgentClientTool>;
  onToolCall?: (options: {
    toolCall: AgentToolCall;
    addToolOutput: (toolOutput: AgentToolOutput) => Promise<void>;
  }) => void | Promise<void>;
  autoContinueAfterToolResult?: boolean;
  /** When true (default), the chat resumes any in-flight stream on socket open. */
  resume?: boolean;
  /**
   * When true, a generic client-side abort (e.g. the AI SDK aborting the request on
   * teardown) cancels the server turn. When false (default), such aborts are
   * local-only — the server turn keeps running and can be resumed. Explicit `stop()`
   * always cancels the server turn regardless. Matches upstream 0.7.0.
   */
  cancelOnClientAbort?: boolean;
  /** Called when the underlying WebSocket opens (initial connect or reconnect). */
  onOpen?: (event: Event) => void;
  /** Called when the underlying WebSocket closes. */
  onClose?: (event: CloseEvent) => void;
  /** Called for connection-level errors. Distinct from `onError`, which fires for chat turn errors. */
  onSocketError?: (event: Event) => void;
  /** Called for chat-turn errors (AI SDK). */
  onError?: (error: Error) => void;
  /** Called once per failed request. Ignore its terminal error when the app recovers the turn itself. */
  onTerminalError?: (error: { requestId: string; body: string }) => "fail" | "ignore";
  /**
   * Called with every socket frame, parsed, **before** the chat protocol reads it. Return `true`
   * to consume the frame, which stops the protocol handling below from seeing it at all.
   *
   * This is where an application's own frames belong. The protocol parser narrows a frame to the
   * fields the chat protocol has and drops every other one, so a frame of your own would otherwise
   * arrive with its contents removed.
   */
  onFrame?: (frame: unknown) => boolean | void;
  /**
   * How a transcript read back from the server is merged into the one on screen, used for the stored
   * transcript a replacement socket brings: its `get-messages` read, or a transcript the server
   * pushes before the socket learns what became of the stream it lost — the latest of them, once it
   * does. A reply whose stream the server no longer runs is taken out of the screen's side first,
   * since storage's copy of it is the whole of it. For the same stream a snapshot that includes
   * everything already drawn can be ahead of the replay. Otherwise the partial keeps its text
   * and takes tool calls, data parts and metadata from storage.
   *
   * The read is a round trip of its own: it can be issued before a turn is persisted and land
   * after the socket has already delivered the finished answer, so replacing the transcript with
   * it wholesale would erase a reply that is on screen. The default merges by id with the stored
   * copy winning and anything only on screen appended after; pass your own policy to decide
   * differently — which copy of a message is fresher, say.
   */
  mergeMessages?: (onScreen: ChatMessage[], stored: ChatMessage[]) => ChatMessage[];
  /**
   * When true (default), a replacement socket re-reads `get-messages` and merges what it reads into
   * the transcript on screen through `mergeMessages` to catch up with turns that finished while away.
   *
   * Set it to false against a server that sends its stored transcript to every connection as it
   * opens, as a `cf_agent_chat_messages` frame, where the read would fetch the same transcript a
   * second time. A replacement socket then reads nothing: the frames it is pushed are held until it
   * knows what became of the stream it lost, and the latest is merged through `mergeMessages`; later
   * ones are applied as any broadcast is.
   *
   * Only a reconnect is affected. The first open's `get-messages` seed runs unless `initialMessages`
   * is passed, with this option on or off.
   */
  resyncOnReconnect?: boolean;
  /**
   * When true, a send carries only the messages after the last one the server is known to hold, and
   * names that message in the request body as `afterMessageId`. Known to hold means seen arriving
   * from the server — in `initialMessages`, the `get-messages` read, a `cf_agent_chat_messages`
   * broadcast, a `cf_agent_message_updated` frame, or a stream that finished without an error with
   * a part in its reply — never a message only this client has.
   *
   * A request that rewrites a message in place carries it too: an edited question, or the assistant
   * message a bare `sendMessage()` resubmits after an approval or a tool output. A tool output itself
   * travels in its own frame, so a question typed after one no longer carries it. A regenerate, and a
   * send before the server is known to hold anything, carry the full list and no `afterMessageId`.
   *
   * Turn it on only against a server that rebuilds the transcript before it persists or broadcasts
   * the request: when the first message sent is one it stores, its stored messages before that one,
   * then the ones sent; otherwise its whole stored transcript, then the sent messages it does not
   * already store, so a client that missed another's messages does not erase them. `AIChatAgent` on
   * its own takes a request's list for the whole transcript, and would keep only the messages sent.
   */
  sendOnlyNewMessages?: boolean;
  /**
   * Called with the agent's state, on connect and on every change the server broadcasts.
   *
   * The same option the React hook passes to `useAgent`. It is forwarded to `AgentClient`, which
   * owns the `cf_agent_state` frame; the dispatcher below never sees one. `source` is `"server"` for
   * a broadcast and `"client"` for this client's own `setState` — which a server-owned state refuses,
   * so nothing here sends one.
   */
  onStateUpdate?: (state: State, source: "server" | "client") => void;
}

interface MessageListInfo {
  connect?: boolean;
  queuedMessageIds?: string[];
}

interface ProtocolMessage<ChatMessage extends UIMessage = UIMessage> extends MessageListInfo {
  type: string;
  id?: string;
  body?: string;
  done?: boolean;
  error?: boolean;
  replay?: boolean;
  replayComplete?: boolean;
  continuation?: boolean;
  messageId?: string;
  messageIds?: string[];
  outcome?: string;
  recovering?: boolean;
  /** 0.23: which resume probe a STREAM_RESUME_NONE answers. */
  probeId?: string;
  /** A stream chunk's position in its stream, which a replay repeats. */
  seq?: number;
  message?: ChatMessage;
  messages?: ChatMessage[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseProtocolMessage<ChatMessage extends UIMessage>(parsed: unknown): ProtocolMessage<ChatMessage> | null {
  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return null;
  }

  // We runtime-validate the base UIMessage shape (id/role/parts) and trust the
  // server's typing for any ChatMessage extension fields like custom metadata.
  const message = isUiMessage(parsed.message) ? (parsed.message as ChatMessage) : undefined;
  const messages =
    Array.isArray(parsed.messages) && parsed.messages.every(isUiMessage)
      ? (parsed.messages as ChatMessage[])
      : undefined;

  return {
    type: parsed.type,
    connect: typeof parsed.connect === "boolean" ? parsed.connect : undefined,
    queuedMessageIds: Array.isArray(parsed.queuedMessageIds) && parsed.queuedMessageIds.every((id) => typeof id === "string")
      ? parsed.queuedMessageIds : undefined,
    id: typeof parsed.id === "string" ? parsed.id : undefined,
    body: typeof parsed.body === "string" ? parsed.body : undefined,
    done: typeof parsed.done === "boolean" ? parsed.done : undefined,
    error: typeof parsed.error === "boolean" ? parsed.error : undefined,
    replay: typeof parsed.replay === "boolean" ? parsed.replay : undefined,
    replayComplete: typeof parsed.replayComplete === "boolean" ? parsed.replayComplete : undefined,
    continuation: typeof parsed.continuation === "boolean" ? parsed.continuation : undefined,
    messageId: typeof parsed.messageId === "string" ? parsed.messageId : undefined,
    messageIds: Array.isArray(parsed.messageIds) && parsed.messageIds.every((id) => typeof id === "string")
      ? parsed.messageIds : undefined,
    outcome: typeof parsed.outcome === "string" ? parsed.outcome : undefined,
    recovering: typeof parsed.recovering === "boolean" ? parsed.recovering : undefined,
    probeId: typeof parsed.probeId === "string" ? parsed.probeId : undefined,
    seq: typeof parsed.seq === "number" ? parsed.seq : undefined,
    message,
    messages,
  };
}

function isUiMessage(value: unknown): value is UIMessage {
  return (
    isRecord(value) && typeof value.id === "string" && typeof value.role === "string" && Array.isArray(value.parts)
  );
}

function getToolCallIds(message: UIMessage): Set<string> {
  const ids = new Set<string>();
  for (const part of message.parts) {
    if ("toolCallId" in part && typeof part.toolCallId === "string") {
      ids.add(part.toolCallId);
    }
  }
  return ids;
}

function replaceUpdatedMessage<ChatMessage extends UIMessage>(
  messages: ChatMessage[],
  updatedMessage: ChatMessage,
): ChatMessage[] {
  const idIndex = messages.findIndex((message) => message.id === updatedMessage.id);
  if (idIndex >= 0) {
    return messages.map((message) => (message.id === updatedMessage.id ? updatedMessage : message));
  }

  const updatedToolCallIds = getToolCallIds(updatedMessage);
  if (updatedToolCallIds.size === 0) {
    return messages;
  }

  const toolIndex = messages.findIndex((message) =>
    message.parts.some(
      (part) => "toolCallId" in part && typeof part.toolCallId === "string" && updatedToolCallIds.has(part.toolCallId),
    ),
  );

  if (toolIndex < 0) {
    return messages;
  }

  const nextMessages = [...messages];
  const existingMessage = nextMessages[toolIndex];
  if (!existingMessage) {
    return messages;
  }

  nextMessages[toolIndex] = {
    ...updatedMessage,
    id: existingMessage.id,
  };
  return nextMessages;
}

function getApprovalCall(messages: UIMessage[], approvalId: string) {
  for (const message of messages) {
    for (const part of message.parts) {
      if (
        !("toolCallId" in part) ||
        typeof part.toolCallId !== "string" ||
        !("approval" in part) ||
        !isRecord(part.approval)
      ) {
        continue;
      }

      if (part.approval.id === approvalId) {
        return { toolCallId: part.toolCallId, toolName: isToolUIPart(part) ? getToolName(part) : undefined };
      }
    }
  }

  return null;
}

function getClientToolSchemas(tools: UseAgentChatOptions["tools"]): ClientToolSchema[] | undefined {
  if (!tools) {
    return undefined;
  }

  const schemas = Object.entries(tools)
    .filter(([, tool]) => tool.execute)
    .map(([name, tool]) => ({
      name,
      description: tool.description,
      parameters: tool.parameters ?? tool.inputSchema,
    }));

  return schemas.length > 0 ? schemas : undefined;
}

function getErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What a message holds that a copy of it can lose: its tool calls and its data parts. A data part is
 * known by its id, or by its contents when it has none.
 */
function workKeyOf(part: UIMessage["parts"][number]): string | null {
  if ("toolCallId" in part && typeof part.toolCallId === "string") {
    return `tool:${part.toolCallId}`;
  }
  if (part.type.startsWith("data-")) {
    const id = "id" in part && typeof part.id === "string" ? part.id : JSON.stringify("data" in part ? part.data : null);
    return `${part.type}:${id}`;
  }
  return null;
}

function workKeysOf(message: UIMessage): Set<string> {
  const keys = new Set<string>();
  for (const part of message.parts) {
    const key = workKeyOf(part);
    if (key !== null) {
      keys.add(key);
    }
  }
  return keys;
}

/**
 * `shown` with the tool calls, data parts and metadata only `stored` holds. Its text stands: a stream
 * that carries on replays what the screen lacks of it, and skips what the screen already has.
 */
function withStoredWork<ChatMessage extends UIMessage>(shown: ChatMessage, stored: ChatMessage): ChatMessage {
  const held = workKeysOf(shown);
  const added = stored.parts.filter((part) => {
    const key = workKeyOf(part);
    return key !== null && !held.has(key);
  });
  const metadata =
    isRecord(stored.metadata) || isRecord(shown.metadata) ? { ...asRecord(stored.metadata), ...asRecord(shown.metadata) } : undefined;

  return {
    ...shown,
    parts: [...shown.parts, ...added],
    ...(metadata !== undefined && { metadata }),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Whether `copy` holds every tool call and data part `other` does. */
function holdsAllWorkOf(copy: UIMessage, other: UIMessage): boolean {
  const held = workKeysOf(copy);
  return [...workKeysOf(other)].every((key) => held.has(key));
}

// Compare JSON values, including fields nested in provider metadata, independently of object key order.
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isRecord(left) || !isRecord(right) || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every(key => sameValue(left[key], right[key]));
}

type ReplyPart = UIMessage["parts"][number];

function coversPart(next: ReplyPart, part: ReplyPart): boolean {
  if (part.type !== next.type) return false;
  if (part.type === "reasoning" && next.type === "reasoning") return next.text.startsWith(part.text);
  if (isToolUIPart(part) && isToolUIPart(next)) {
    if (!part.toolCallId || !part.state || !next.state) return sameValue(part, next);
    if (next.toolCallId !== part.toolCallId) return false;
    if (part.approval?.approved != null && part.approval.approved !== next.approval?.approved) return false;
    if (part.state === "output-available" && next.state === "output-available") {
      return !!part.preliminary || !next.preliminary;
    }
    if (part.state === next.state) return true;
    const stages = ["input-streaming", "input-available", "approval-requested", "approval-responded"];
    return stages.includes(part.state) &&
      (["output-available", "output-error", "output-denied"].includes(next.state) || stages.indexOf(next.state) > stages.indexOf(part.state));
  }
  if (isDataUIPart(part) && isDataUIPart(next)) return part.id === next.id && sameValue(part.data, next.data);
  return sameValue(part, next);
}

// Persistence drops blank reasoning after removing ephemeral OpenAI fields.
// A provider-executed tool needs its reasoning reference on the next request.
function omittedReasoning(part: ReplyPart, keepItemId: boolean): boolean {
  if (part.type !== "reasoning" || part.text.trim()) return false;
  return Object.entries(part.providerMetadata ?? {}).every(([name, value]) =>
    name === "openai" && Object.keys(value).every(key =>
      key === "reasoningEncryptedContent" || (!keepItemId && key === "itemId"),
    ),
  );
}

// A queue broadcast can arrive last while still holding the reply from before a continuation.
// Consume stored parts in order. Only text can span parts or share one when storage re-splits it.
function coversStream(copy: UIMessage, drawn: UIMessage): boolean {
  let index = 0;
  let offset = 0;
  const keepItemId = drawn.parts.some(part => "providerExecuted" in part && part.providerExecuted === true);
  for (const part of drawn.parts) {
    if (part.type === "step-start" || omittedReasoning(part, keepItemId)) continue;
    let remaining = part.type === "text" ? part.text : "";
    let matched = false;
    while (index < copy.parts.length) {
      const next = copy.parts[index]!;
      if (part.type === "text" && next.type === "text") {
        const available = next.text.slice(offset);
        if (available.startsWith(remaining)) {
          offset += remaining.length;
          matched = true;
          if (offset < next.text.length) break;
        } else if (remaining.startsWith(available)) {
          remaining = remaining.slice(available.length);
        }
      } else {
        matched = coversPart(next, part);
      }
      index++;
      offset = 0;
      if (matched) break;
    }
    if (!matched) return false;
  }
  return true;
}

function preserveActiveStreamMessages<ChatMessage extends UIMessage>(
  currentMessages: ChatMessage[],
  incomingMessages: ChatMessage[],
): ChatMessage[] {
  const tailMessage = currentMessages.at(-1);
  if (!tailMessage || tailMessage.role !== "assistant") {
    return incomingMessages;
  }

  // The streaming copy is kept over the incoming one only while it holds all the incoming one does:
  // a copy missing work the server has recorded is behind it, however much text it has.
  const existingIndex = incomingMessages.findIndex((message) => message.id === tailMessage.id);
  if (existingIndex >= 0) {
    if (!holdsAllWorkOf(tailMessage, incomingMessages[existingIndex]!)) {
      return incomingMessages;
    }
    const nextMessages = [...incomingMessages];
    nextMessages[existingIndex] = tailMessage;
    return nextMessages;
  }

  // Broadcast may have remapped the streaming assistant to a server-authoritative
  // id. If the tail's tool call ids overlap with an incoming message, adopt the
  // incoming id while preserving our in-flight content so subsequent continuation
  // chunks merge into the unified message.
  const tailToolCallIds = getToolCallIds(tailMessage);
  if (tailToolCallIds.size > 0) {
    const remappedIndex = incomingMessages.findIndex((message) =>
      message.parts.some(
        (part) => "toolCallId" in part && typeof part.toolCallId === "string" && tailToolCallIds.has(part.toolCallId),
      ),
    );
    const remapped = incomingMessages[remappedIndex];
    if (remapped && holdsAllWorkOf(tailMessage, remapped)) {
      const nextMessages = [...incomingMessages];
      nextMessages[remappedIndex] = { ...tailMessage, id: remapped.id };
      return nextMessages;
    }
  }

  // The tail belongs to no incoming message. Dropping the protection is what upstream does, and
  // keeping it is a literal duplicate: the same turn, once under the id storage gave it and once
  // under the id this client minted while it was streaming.
  return incomingMessages;
}

/**
 * How long a replacement socket holds the screen for the stored transcript and for word of the stream
 * it lost before it shows what it has: a server that pushes no transcript, or a probe the server is
 * slow to answer, would otherwise hold it for good. A late answer still settles the lost stream.
 */
const RECONNECT_SETTLE_MS = 3_000;

/**
 * The chat states a tool continuation may not launch during. The AI SDK keeps one mutable active
 * response, so resuming while a request is in flight overwrites it; an errored chat has its
 * continuation abandoned instead of launched.
 */
const CONTINUATION_BLOCKING_STATUSES = new Set<ChatStatus>(["submitted", "streaming", "error"]);

/**
 * The default {@link UseAgentChatOptions.mergeMessages}: match by id, the stored copy wins, and
 * anything only on screen — a question typed while the socket was down — is kept after it.
 */
function mergeById<ChatMessage extends UIMessage>(onScreen: ChatMessage[], stored: ChatMessage[]): ChatMessage[] {
  const storedIds = new Set(stored.map((message) => message.id));

  return [...stored, ...onScreen.filter((message) => !storedIds.has(message.id))];
}

function textOf(parts: UIMessage["parts"]): string {
  return parts.map((part) => part.type === "text" ? part.text : "").join("");
}

function idsOf(messages: UIMessage[]): string[] {
  return messages.map((message) => message.id);
}

/** The message id a stream's opening `start` chunk carries, when `body` is one. */
function startMessageIdOf(body: string): string | null {
  try {
    const chunk: unknown = JSON.parse(body);
    return isRecord(chunk) && chunk.type === "start" && typeof chunk.messageId === "string" ? chunk.messageId : null;
  } catch {
    return null;
  }
}

type ChatRequest<ChatMessage extends UIMessage> = Parameters<ChatTransport<ChatMessage>["sendMessages"]>[0];

function createMessageId(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function useAgentChat<AgentT = unknown, ChatMessage extends UIMessage = UIMessage, State = StateOf<AgentT>>(
  options: UseAgentChatOptions<AgentT, ChatMessage, State>,
) {
  const autoContinueAfterToolResult = options.autoContinueAfterToolResult ?? true;
  const activeRequestIds = new Set<string>();
  const lostRequests = new Map<string, LostRequest>();
  // The screen can be ahead of storage while the same stream resumes. A different
  // request continuing that reply needs the stored prefix, even if no end arrived.
  const recoverySnapshots = new Map<string, { lost: LostRequest; reply: ChatMessage }>();
  const handledRequestIds = new Set<string>();
  const clearedRequestIds = new Set<string>();
  let pendingRequestId: string | undefined;
  // Resume offers this socket already fallback-ACKed. The server can announce
  // cf_agent_stream_resuming for the same id twice (onConnect + resume-request),
  // and ACKing both replays the chunk buffer twice → duplicated assistant text.
  // ACK each at most once per socket; reset on close/dispose. Matches upstream 0.8.5.
  const fallbackAckedResumeRequestIds = new Set<string>();
  let observed: { streamId: string; accumulator: StreamAccumulator; stored?: ChatMessage | null } | null = null;
  // Storage can be ahead of a resumed reader, even when the only frame
  // left to replay is the end. Keep its display separate from the chunk cursor.
  let resumedReply: { id: string; reader: UIMessage; stored?: ChatMessage } | undefined;
  /** The stream whose chunks this client received last, until its terminal frame. */
  let drawingStreamId: string | null = null;
  let interruptedReply: { messageId: string; questionId?: string } | undefined;
  /**
   * What a dropped socket leaves to settle, from its close until the replacement knows how the stream
   * it lost relates to what the server runs now. Until then the screen is held: transcripts and the
   * server's stream frames wait here, and are applied in `settleReconnect` once storage has answered
   * too, so a continuation never takes in a dead stream's half of a step that storage is about to
   * replace. The deadline releases the hold but keeps the record while the offer is unknown, so a
   * late offer still settles the lost stream before its replay is drawn.
   *
   * - `lost`: the stream that was writing when the socket closed, and the message it was writing.
   * - `offered`: the stream the replacement learned of — its probe's answer, an unprompted offer, or
   *   a stream's first frame — `null` once it knows there is none, `undefined` until then.
   * - `snapshot`: the latest stored transcript — the `get-messages` read or a transcript frame —
   *   `null` when the read failed, `undefined` until one lands.
   * - `frames`: the server stream frames held meanwhile.
   * - `released`: the deadline passed, so what arrives is applied at once.
   */
  interface Reconnect {
    lost: LostRequest | null;
    offered: string | null | undefined;
    snapshot: ChatMessage[] | null | undefined;
    readActivity?: ReadonlySet<string>;
    frames: ProtocolMessage<ChatMessage>[];
    released: boolean;
  }
  let reconnect: Reconnect | null = null;
  let probedFor: Reconnect | null = null;
  let reconnectDeadline: ReturnType<typeof setTimeout> | null = null;
  /**
   * The highest replayed chunk of each stream not yet in the transcript: the observer holds a
   * replay's chunks until `replayComplete`, and a chunk counts as applied only once it is on screen.
   */
  const unpublishedReplaySeqs = new Map<string, number>();
  let isResumingToolContinuation = false;
  /** Whether a continuation has been armed but not yet launched. */
  let pendingToolContinuation = false;
  let continuationLaunchTimer: ReturnType<typeof setTimeout> | null = null;
  /** The turn being watched in place of the continuation this client armed, or `null`. */
  let observedToolContinuationRequestId: string | null = null;
  /** Tool calls already handed to the caller, so a re-render or a re-sync cannot run one twice. */
  const dispatchedToolCallIds = new Set<string>();
  const approvedHere = new Set<string>();
  /**
   * The transcript the server is known to hold, as ids in order: the history it sent, or what was
   * on screen through the last message it was seen to hold. What `sendOnlyNewMessages` sends after.
   */
  let heldMessageIds = idsOf(options.initialMessages ?? []);
  const buffered = new Set<string>();
  const lastMessageList = shallowRef<MessageListInfo>();
  const queued = shallowRef<ChatMessage[]>([]);
  const messages = computed<ChatMessage[]>(() => {
    if (!queued.value.length) return chat.messages;
    const ids = new Set(idsOf(queued.value));
    return [...chat.messages.filter((message) => !ids.has(message.id)), ...queued.value];
  });

  function resetList() {
    buffered.clear();
    lastMessageList.value = undefined;
    queued.value = [];
    heldMessageIds = [];
  }

  /** Each stream's message id, from its frame or `start` chunk, until the terminal frame. */
  const streamMessageIds = new Map<string, string | null>();
  // Serialize reconnect resume re-probes (#1837, upstream agents 0.17.2). The AI SDK's
  // Chat.makeRequest shares one mutable activeResponse with no concurrency guard, so a
  // second resumeStream() issued while the first is still in flight (reconnect storm)
  // overwrites+clears it before the first finalizer runs → a crash. Gate on an in-flight
  // flag; a generation counter lets teardown invalidate an orphaned late finalizer.
  let resumeInFlight = false;
  let resumeGeneration = 0;

  /** True while the server is recovering a durable chat turn (distinct from streaming). */
  const isRecovering = ref(false);
  /** Terminal WebSocket connection failure, or null. Mirrors AgentClient.connectionError. */
  const connectionError = ref<AgentConnectionError | null>(null);
  /**
   * Whether the socket is up. PartySocket reconnects with its own backoff, so this only observes:
   * it is set from the socket's open and close events and drives nothing.
   */
  const connectionState = ref<"connected" | "reconnecting">("connected");
  /** Whether this socket is a replacement that owes the transcript a read from storage. */
  let resyncPending = false;
  // A read can be newer or older than a concurrent socket update. Give the
  // merge policy the original rows. Only untouched replies can seed a retry.
  let historyActivity: Set<string> | undefined;
  /** Whether a turn this client is only watching is streaming. Gates the dispatch below. */
  const isServerStreaming = ref(false);

  // PartySocket inserts its own slashes. A dot keeps a root base path explicit.
  const { basePath, prefix } = options.client;
  const socket = new AgentClient<AgentT, State>({
    ...options.client,
    ...(basePath && { basePath: basePath.replace(/^\/+|\/+$/g, "") || "." }),
    ...(prefix && { prefix: prefix.replace(/^\/+|\/+$/g, "") || "agents" }),
    onConnectionError: (error: AgentConnectionError) => {
      connectionError.value = error;
      for (const lost of lostRequests.values()) reportSocketFailure(lost);
      options.client.onConnectionError?.(error);
    },
    onStateUpdate: (state: State, source: "server" | "client") => {
      options.onStateUpdate?.(state, source);
      options.client.onStateUpdate?.(state, source);
    },
  });

  // The observer and SDK readers receive the same event. A later replay has
  // a new event but the same request id.
  interface FrameDecision {
    forwarded: MessageEvent | null;
    duplicate: boolean;
    ignored: boolean;
  }
  const decisions = new WeakMap<MessageEvent, FrameDecision>();
  function decideFrame(event: MessageEvent, raw?: unknown): FrameDecision {
    const previous = decisions.get(event);
    if (previous) return previous;
    const decision: FrameDecision = { forwarded: event, duplicate: false, ignored: false };
    decisions.set(event, decision);
    let frame: unknown;
    try {
      frame = raw ?? JSON.parse(String(event.data));
    } catch {
      return decision;
    }
    if (!isRecord(frame) || frame.type !== "cf_agent_use_chat_response" || typeof frame.id !== "string") return decision;
    decision.duplicate = handledRequestIds.has(frame.id);
    const cleared = clearedRequestIds.has(frame.id);
    if (frame.done !== true) {
      if (decision.duplicate || cleared) decision.forwarded = null;
      return decision;
    }
    if (frame.outcome !== "recovering") handledRequestIds.add(frame.id);
    if (!decision.duplicate && frame.error === true && options.onTerminalError) {
      try {
        decision.ignored = options.onTerminalError({ requestId: frame.id, body: typeof frame.body === "string" ? frame.body : "" }) === "ignore";
      } catch {
        // A throwing policy leaves normal error handling in place.
      }
    }
    if (decision.duplicate || cleared || decision.ignored || lostRequests.get(frame.id)?.failureReported) {
      // A clean end flushes the SDK's queued chunks and closes its reader.
      decision.forwarded = new MessageEvent("message", {
        data: JSON.stringify({ type: frame.type, id: frame.id, body: "", done: true }),
      });
    }
    return decision;
  }

  function connection(agent: AgentConnection): AgentConnection {
    const listeners = new WeakMap<(event: MessageEvent) => void, (event: MessageEvent) => void>();
    return {
      send(data) {
        const id = transport.activeServerTurnId;
        if (id && data.includes("cf_agent_stream_resume_request")) {
          const frame: unknown = JSON.parse(data);
          if (isRecord(frame) && frame.type === "cf_agent_stream_resume_request" && !frame.requestIds) {
            return agent.send(JSON.stringify({ ...frame, requestIds: [id] }));
          }
        }
        return agent.send(data);
      },
      addEventListener(type, listener, init) {
        const receive = (event: MessageEvent) => {
          const forwarded = type === "message" ? decideFrame(event).forwarded : event;
          if (forwarded) listener(forwarded);
        };
        listeners.set(listener, receive);
        agent.addEventListener(type, receive, init);
      },
      removeEventListener(type, listener) {
        agent.removeEventListener(type, listeners.get(listener) ?? listener);
      },
    };
  }

  const transport = new WebSocketChatTransport<ChatMessage>({
    agent: connection(socket),
    activeRequestIds,
    cancelOnClientAbort: options.cancelOnClientAbort ?? false,
    onRequestBuffered(messageId) {
      if (messageId) buffered.add(messageId);
    },
    prepareBody: async () => {
      interruptedReply = undefined;
      const rawBody = options.body;
      const extraBody = typeof rawBody === "function" ? await rawBody() : (rawBody ?? {});
      const clientTools = getClientToolSchemas(options.tools);
      return clientTools ? { ...extraBody, clientTools } : extraBody;
    },
  });

  async function dispatchToolCall(toolCall: AgentToolCall) {
    const clientTool = options.tools?.[toolCall.toolName];
    const addClientToolOutput = (toolOutput: AgentToolOutput) => addToolOutputForTool(toolCall.toolName, toolOutput);

    if (options.onToolCall) {
      await options.onToolCall({ toolCall, addToolOutput: addClientToolOutput });
      return;
    }

    if (!clientTool?.execute) {
      return;
    }

    try {
      const output = await clientTool.execute(toolCall.input);
      await addClientToolOutput({ toolCallId: toolCall.toolCallId, output });
    } catch (error) {
      await addClientToolOutput({
        toolCallId: toolCall.toolCallId,
        state: "output-error",
        errorText: getErrorText(error),
      });
    }
  }

  const resumableChat = new ResumableChat<ChatMessage>({
    messages: options.initialMessages,
    transport: options.sendOnlyNewMessages
      ? {
          sendMessages: (request) => transport.sendMessages(onlyNewMessages(request)),
          reconnectToStream: (request) => transport.reconnectToStream(request),
        }
      : transport,
    onError: options.onError,
  }, () => options.resume !== false && !connectionError.value ? reconnect?.lost ?? undefined : undefined);
  const chat: Chat<ChatMessage> = resumableChat;

  function settleLost(lost: LostRequest, error?: Error) {
    if (!lost.socketError) return;
    const notify = !lost.failureReported;
    if (error) lost.failureReported = true;
    // A later send owns the SDK status even while this reply is replaying.
    const active = transport.activeServerTurnId;
    if (active && active !== lost.streamId && activeRequestIds.has(active)) {
      if (error && notify) options.onError?.(error);
    } else {
      resumableChat.settle(error, notify);
    }
  }

  function reportSocketFailure(lost: LostRequest) {
    if (!lost.socketError || lost.failureReported || lostRequests.get(lost.streamId) !== lost) return;
    settleLost(lost, lost.socketError);
  }

  function rememberStoredReplies(stored: ChatMessage[], changed?: ReadonlySet<string>) {
    if (resumedReply) {
      const id = resumedReply.reader.id;
      resumedReply.stored = stored.find(message => message.id === id);
    }
    recoverySnapshots.clear();
    for (const lost of lostRequests.values()) {
      if (!lost.messageId || changed?.has(lost.messageId)) continue;
      const reply = stored.find(message => message.id === lost.messageId && message.role === "assistant");
      if (reply) recoverySnapshots.set(reply.id, { lost, reply });
    }
  }

  function finishLost(lost: LostRequest, error?: Error, ignored = false) {
    if (!ignored && lost.messageId && recoverySnapshots.get(lost.messageId)?.lost === lost) {
      recoverySnapshots.delete(lost.messageId);
    }
    if (lostRequests.delete(lost.streamId)) settleLost(lost, error);
  }

  function storedReplyId(frame: ProtocolMessage<ChatMessage>) {
    if (!frame.replay || !frame.id || !(transport.isAwaitingResume() || transport.activeServerTurnId === frame.id)) {
      return undefined;
    }
    const questionId = frame.messageIds?.at(-1);
    const question = questionId ? chat.messages.findIndex(m => m.role === "user" && questionId === m.id)
      : chat.messages.map(m => m.role).lastIndexOf("user");
    if (question < 0 && chat.messages.length !== 1) return undefined;
    const reply = chat.messages[question + 1];
    if (chat.messages[question + 2]?.role === "assistant") return undefined;
    return reply?.role === "assistant" && heldMessageIds.includes(reply.id) ? reply.id : undefined;
  }

  /**
   * The request `sendOnlyNewMessages` sends: the messages after those the server holds — from the
   * one the request rewrites in place, when that comes earlier — with the message before them named
   * as `afterMessageId`. A regenerate goes whole, and so does a request with nothing held ahead of
   * what it sends or nothing new to send.
   */
  function onlyNewMessages(request: ChatRequest<ChatMessage>): ChatRequest<ChatMessage> {
    if (request.trigger === "regenerate-message") {
      return request;
    }

    const { messages } = request;
    let held = 0;
    while (held < messages.length && messages[held]?.id === heldMessageIds[held]) {
      held++;
    }

    const rewrittenIndex = messages.findIndex((message) => message.id === request.messageId);
    const start = rewrittenIndex >= 0 ? Math.min(held, rewrittenIndex) : held;
    if (rewrittenIndex >= 0) {
      // The stored copy of the rewritten message no longer matches the one on screen under the same
      // id, and this request may never land. A later stream that ends cleanly holds it again.
      heldMessageIds = heldMessageIds.slice(0, start);
    }

    const afterMessageId = messages[start - 1]?.id;
    if (afterMessageId === undefined || start === messages.length) {
      return request;
    }

    return { ...request, messages: messages.slice(start), body: { ...request.body, afterMessageId } };
  }

  /** The server holds everything on screen through `messageId`, if that message is on screen. */
  function holdThrough(messageId: string) {
    const index = chat.messages.findIndex((message) => message.id === messageId);
    if (index >= 0) {
      heldMessageIds = idsOf(chat.messages.slice(0, index + 1));
    }
  }

  /**
   * A stream's own message is held once the stream ends without an error: `AIChatAgent` holds a
   * turn's terminal frame back until its persist step has run, and turns it into an error when
   * persisting fails. It persists only a reply with a part, yet ends a stop straight after `start`
   * cleanly, so an empty reply is not held. A reply a stall recovery discards still is, which the
   * rebuild makes harmless by keying a rewrite on the first message sent, not on the anchor. A
   * continuation can name its message on the envelope instead of its `start` chunk.
   */
  function trackStreamMessage(requestId: string, frame: ProtocolMessage<ChatMessage>) {
    if (frame.done || frame.error) {
      // An error chunk's frame is followed by a `done` without `error`; the stream is already
      // forgotten by then, so that `done` holds nothing.
      const messageId = streamMessageIds.get(requestId);
      streamMessageIds.delete(requestId);
      const reply = chat.messages.find((message) => message.id === messageId);
      if (reply && reply.parts.length > 0 && !frame.error) {
        holdThrough(reply.id);
      }
    } else if (!streamMessageIds.has(requestId) && frame.body?.trim()) {
      streamMessageIds.set(requestId, frame.messageId ?? startMessageIdOf(frame.body));
    }
  }

  /**
   * Hands the caller every tool call the transcript is waiting on, whatever painted it.
   *
   * The AI SDK's own `onToolCall` fires only for a stream the SDK is reading, so a call in a turn
   * this client merely observed — a resumed turn, a turn another tab started — would render as a
   * chip and never run. Reading the rendered message instead makes dispatch independent of which
   * path delivered the turn, and the id set is what keeps a re-render from running one twice.
   */
  function dispatchRenderedToolCalls() {
    if (chat.status === "streaming" || chat.status === "submitted" || isServerStreaming.value || isRecovering.value) {
      return;
    }

    const lastMessage = chat.messages.at(-1);
    if (!lastMessage || lastMessage.role !== "assistant") {
      return;
    }

    for (const part of lastMessage.parts) {
      if (!isToolUIPart(part) || dispatchedToolCallIds.has(part.toolCallId)) continue;
      const approved = part.state === "approval-responded" && part.approval.approved && approvedHere.has(part.toolCallId);
      if (part.state !== "input-available" && !approved) {
        continue;
      }

      dispatchedToolCallIds.add(part.toolCallId);
      void dispatchToolCall({ toolCallId: part.toolCallId, toolName: getToolName(part), input: part.input });
    }
  }

  /**
   * Arms the continuation. Called **before** the tool frame is sent, never after: the server can
   * announce the continuation before this client's launch runs, and the early branch in the frame
   * dispatcher tells "the turn I was about to start" from "a turn that is not mine" by this flag.
   */
  function armToolContinuation(): boolean {
    if (!autoContinueAfterToolResult || isResumingToolContinuation) {
      return false;
    }

    isResumingToolContinuation = true;
    pendingToolContinuation = true;
    return true;
  }

  /** Launches an armed continuation on the next turn of the event loop, if it still wants one. */
  function scheduleToolContinuationLaunch() {
    if (
      !pendingToolContinuation ||
      continuationLaunchTimer !== null ||
      CONTINUATION_BLOCKING_STATUSES.has(chat.status)
    ) {
      return;
    }

    continuationLaunchTimer = setTimeout(() => {
      continuationLaunchTimer = null;

      if (!pendingToolContinuation || CONTINUATION_BLOCKING_STATUSES.has(chat.status)) {
        return;
      }

      pendingToolContinuation = false;
      transport.expectToolContinuation();
      void chat.resumeStream().finally(() => {
        isResumingToolContinuation = false;
      });
    }, 0);
  }

  /** Forgets an armed continuation, whether it was launched, observed elsewhere, or abandoned. */
  function resetToolContinuation() {
    pendingToolContinuation = false;
    isResumingToolContinuation = false;
    observedToolContinuationRequestId = null;

    if (continuationLaunchTimer !== null) {
      clearTimeout(continuationLaunchTimer);
      continuationLaunchTimer = null;
    }
  }

  watch([() => chat.messages, () => chat.status, isServerStreaming, isRecovering], () => {
    if (chat.status === "error" && pendingToolContinuation) {
      resetToolContinuation();
    } else {
      scheduleToolContinuationLaunch();
    }

    dispatchRenderedToolCalls();
  });

  async function stop() {
    const activeId = transport.activeServerTurnId;
    const lost = activeId && lostRequests.get(activeId);
    if (lost) finishLost(lost);
    try {
      // Older transports extend the probe on a pending frame but don't track its id.
      if (pendingRequestId && transport.isAwaitingResume() && !isResumingToolContinuation) {
        if (transport.activeServerTurnId !== pendingRequestId) {
          socket.send(JSON.stringify({ type: "cf_agent_chat_request_cancel", id: pendingRequestId }));
        }
        transport.cancelPendingResume();
      }
      pendingRequestId = undefined;
      const awaitingContinuation = isResumingToolContinuation && transport.isAwaitingResume();
      if (pendingToolContinuation || (awaitingContinuation && !("resumeRequestIds" in transport))) {
        socket.send(JSON.stringify({ type: "cf_agent_chat_request_cancel", continuation: true }));
        resetToolContinuation();
      }
      // Explicit stop always cancels the server turn (incl. a broadcast/observed one)
      // before chat.stop() tears the local stream down. The generic abort that
      // chat.stop() triggers then runs local-only (default) and won't double-cancel.
      transport.cancelActiveServerTurn();
      await chat.stop();
    } finally {
      transport.abortActiveToolContinuation();
    }
  }

  function clearLocalHistory(cancel = false) {
    for (const id of activeRequestIds) clearedRequestIds.add(id);
    if (transport.activeServerTurnId) clearedRequestIds.add(transport.activeServerTurnId);
    if (observed) clearedRequestIds.add(observed.streamId);
    for (const lost of lostRequests.values()) {
      clearedRequestIds.add(lost.streamId);
      finishLost(lost);
    }
    if (cancel) void stop();
    drawingStreamId = null;
    streamMessageIds.clear();
    recoverySnapshots.clear();
    historyActivity = undefined;
    resetToolContinuation();
    isRecovering.value = false;
    isServerStreaming.value = false;
    observed = null;
    resumedReply = undefined;
    interruptedReply = undefined;
    chat.clearError();
    chat.messages = [];
    resetList();
    forgetReconnect();
  }

  function clearHistory() {
    clearLocalHistory(chat.status === "streaming" || chat.status === "submitted");
    socket.send(JSON.stringify({ type: "cf_agent_chat_clear" }));
  }

  async function addToolOutputForTool(toolName: string, toolOutput: AgentToolOutput) {
    const shouldAutoContinue = toolOutput.state === "output-error" ? false : autoContinueAfterToolResult;
    const clientTools = getClientToolSchemas(options.tools);
    const continuing = shouldAutoContinue && armToolContinuation();

    socket.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId: toolOutput.toolCallId,
        toolName,
        output: "output" in toolOutput ? toolOutput.output : undefined,
        ...(toolOutput.state ? { state: toolOutput.state } : {}),
        ...(toolOutput.errorText !== undefined ? { errorText: toolOutput.errorText } : {}),
        autoContinue: shouldAutoContinue,
        ...(clientTools ? { clientTools } : {}),
      }),
    );

    if (toolOutput.state === "output-error") {
      await chat.addToolOutput({
        tool: toolName,
        toolCallId: toolOutput.toolCallId,
        state: "output-error",
        errorText: toolOutput.errorText ?? "Tool execution failed.",
      });
    } else {
      await chat.addToolOutput({
        tool: toolName,
        toolCallId: toolOutput.toolCallId,
        output: toolOutput.output,
      });
    }

    if (continuing) {
      scheduleToolContinuationLaunch();
    }
  }

  async function addToolOutput(...args: Parameters<typeof chat.addToolOutput>) {
    const [toolOutput] = args;
    await addToolOutputForTool(String(toolOutput.tool), toolOutput);
  }

  async function addToolApprovalResponse(...args: Parameters<typeof chat.addToolApprovalResponse>) {
    const [approvalResponse] = args;
    const call = getApprovalCall(chat.messages, approvalResponse.id);

    // Skip the AI SDK update if there's no matching tool call. The SDK assumes
    // the approval part exists and crashes on lookup otherwise; with no part
    // to update, the response also has no semantic meaning.
    if (!call) {
      console.warn(`[agents-vue] Could not find tool call for approval "${approvalResponse.id}".`);
      return;
    }

    const { toolCallId, toolName } = call;
    const pageRuns = approvalResponse.approved && toolName !== undefined && options.tools !== undefined &&
      Object.hasOwn(options.tools, toolName);
    if (pageRuns) approvedHere.add(toolCallId);
    const continuing = !pageRuns && armToolContinuation();

    socket.send(
      JSON.stringify({
        type: "cf_agent_tool_approval",
        toolCallId,
        approvalId: approvalResponse.id,
        approved: approvalResponse.approved,
        autoContinue: autoContinueAfterToolResult && !pageRuns,
      }),
    );

    await chat.addToolApprovalResponse(...args);

    if (continuing) {
      scheduleToolContinuationLaunch();
    }
  }

  /** Draws observed streams and continuations whose stored prefix the SDK would replace. */
  function applyServerStreamFrame(id: string, data: ProtocolMessage<ChatMessage>) {
    // A turn another tab started is this tab's to stop too, since the state shows it Stop
    // for it. `stop()` cancels only a turn the transport is tracking, and nothing else
    // registers one this tab only watches.
    const active = transport.activeServerTurnId;
    if (!data.done && !data.error && !activeRequestIds.has(id) && active !== id && !(active && activeRequestIds.has(active))) {
      transport.observeServerTurn(id);
    }

    const chunkData: StreamChunkData | undefined = !data.error && data.body?.trim() ? JSON.parse(data.body) : undefined;
    // A replay repeats a continuation from its first chunk, including those this client
    // applied before its socket dropped. Its `start` still rebuilds the accumulator, which
    // takes in what is on screen; the rest are already there.
    const alreadyApplied = transport.appliedChunks.isAppliedReplay(id, data) && chunkData?.type !== "start";

    const ended = data.done || data.error;
    if (chunkData?.type === "reset-step" || (chunkData?.type === "start" && (!data.replay || id !== resumedReply?.id))) {
      resumedReply = undefined;
    }
    const resumed = resumedReply?.id === id ? resumedReply : undefined;
    if (ended && resumed) resumedReply = undefined;
    if (ended) {
      transport.handleServerTurnCompleted(id);
      if (observedToolContinuationRequestId === id) resetToolContinuation();
      if (!observed || observed.streamId === id) isRecovering.value = false;
    }
    if (!observed && data.replayComplete && !chunkData && !ended) {
      ledgerApplied(id, data, alreadyApplied, false);
      return;
    }
    if (observed?.streamId !== id && ended && !chunkData) {
      // A replayed end can name an older request while another reply is streaming.
      if (!observed && !transport.activeServerTurnId) isServerStreaming.value = false;
      ledgerApplied(id, data, alreadyApplied, false);
      return;
    }
    if (observed?.streamId !== id || (data.replay && chunkData?.type === "start")) {
      const named = data.continuation ? data.messageId : undefined;
      const recovery = named && chunkData?.type === "start" && recoverySnapshots.get(named);
      if (recovery && recovery.lost.streamId !== id) {
        finishLost(recovery.lost);
        chat.messages = chat.messages.map(message => message.id === named ? recovery.reply : message);
      }
      // A named continuation replays from the last applied sequence. Seeding
      // from the displayed snapshot here would append its suffix twice.
      const seed = named ? chat.messages.find((message) => message.id === named) : undefined;
      const prefix = resumed && named === resumed.reader.id ? resumed.reader : seed;
      observed = {
        streamId: id,
        accumulator: new StreamAccumulator({
          messageId: named ?? createMessageId(),
          // An unnamed continuation adopts the last assistant at merge time. A named one
          // can be absent, in which case it must never adopt an unrelated reply.
          continuation: data.continuation && !named,
          existingParts: resumed ? prefix?.parts.map(part => ({ ...part })) : prefix?.parts,
          existingMetadata: isRecord(prefix?.metadata) ? prefix.metadata : undefined,
        }),
      };
    }
    const { accumulator } = observed;
    if (chunkData && !alreadyApplied) {
      observed.stored = undefined;
      if (!data.replay) invalidateSnapshot(id);
      accumulator.applyChunk(chunkData.type === "start" && data.continuation && data.messageId
        ? { ...chunkData, messageId: data.messageId }
        : chunkData);
    }
    if (interruptedReply && chunkData?.type === "start") {
      const { messageId } = interruptedReply;
      if (data.continuation && (!data.messageId || data.messageId === messageId)) {
        interruptedReply = undefined;
      } else if (!data.continuation && chat.messages.at(-1)?.id === messageId) {
        chat.messages = chat.messages.map(message => message.id === messageId
          ? { ...message, id: accumulator.messageId, parts: [] } : message);
        interruptedReply = undefined;
      }
    }
    const publish = Boolean(ended || data.replayComplete || (chunkData && !alreadyApplied && !data.replay));
    // A server can commit the full reply before sending the empty terminal frame.
    // The streamed projection may lack fields that exist only in that stored reply.
    const { stored } = observed;
    if (resumed && publish) resumed.reader = accumulator.toMessage();
    if (ended && stored !== undefined) {
      if (stored) chat.messages = chat.messages.map(message => message.id === stored.id ? stored : message);
    } else if (publish && (ended || data.replay || data.replayComplete) && resumed?.stored &&
      resumed.stored.id === accumulator.messageId && coversStream(resumed.stored, resumed.reader)) {
      const copy = resumed.stored;
      chat.messages = chat.messages.map(message => message.id === copy.id ? copy : message);
    } else if (publish) {
      const existing = chat.messages.find((message) => message.id === accumulator.messageId);
      // A snapshot can have advanced past the accumulator while a replay was in flight.
      if (data.replayComplete || chunkData?.type === "reset-step" || !existing || textOf(accumulator.parts).startsWith(textOf(existing.parts))) {
        // Keep work supplied only by storage out of the replay cursor. Its
        // position relative to the replayed text is known only to storage.
        const awaitsSeed = "awaitsSeed" in accumulator && accumulator.awaitsSeed;
        if (resumed && existing && data.continuation && !awaitsSeed) {
          const reply = withStoredWork({ ...existing, ...resumed.reader }, existing);
          chat.messages = chat.messages.map(message => message.id === reply.id ? reply : message);
        } else {
          chat.messages = accumulator.mergeInto(chat.messages) as ChatMessage[];
        }
      }
    }
    // Origin IDs arrive on the end. Until then a reply after a newer
    // question belongs at the end of the transcript.
    if (ended && interruptedReply?.questionId && data.messageIds?.includes(interruptedReply.questionId)
      && accumulator.messageId !== interruptedReply.messageId && !data.continuation) {
      const { messageId } = interruptedReply;
      const fresh = chat.messages.find(message => message.id === accumulator.messageId);
      if (fresh && chat.messages.some(message => message.id === messageId)) {
        chat.messages = chat.messages.filter(message => message.id !== fresh.id)
          .map(message => message.id === messageId ? fresh : message);
      }
      interruptedReply = undefined;
    }
    if (ended) observed = null;
    isServerStreaming.value = !ended;
    ledgerApplied(id, data, alreadyApplied, publish);

    // A send whose socket closed under it ended in an error; the turn being live again
    // here means it was not lost.
    if (!ended && chunkData && chat.status === "error") {
      chat.clearError();
    }
  }

  /**
   * Records in the transport's ledger the chunks of `id` now in the transcript. A replay's chunks are
   * held until `replayComplete` publishes them, so they count from then: counted as they arrive, a
   * replay cut short by another drop would be skipped by the next as already applied.
   */
  function ledgerApplied(
    id: string,
    data: ProtocolMessage<ChatMessage>,
    alreadyApplied: boolean,
    published: boolean,
  ) {
    if (data.done || data.error) {
      transport.appliedChunks.forget(id);
      unpublishedReplaySeqs.delete(id);
      return;
    }

    if (data.replay && !data.replayComplete) {
      if (!alreadyApplied && data.seq !== undefined) {
        unpublishedReplaySeqs.set(id, Math.max(data.seq, unpublishedReplaySeqs.get(id) ?? -1));
      }
      return;
    }

    if (!published) {
      return;
    }

    if (data.replayComplete) {
      transport.appliedChunks.record(id, unpublishedReplaySeqs.get(id));
      unpublishedReplaySeqs.delete(id);
    }

    if (!alreadyApplied && !data.replay) {
      transport.appliedChunks.record(id, data.seq);
    }
  }

  function invalidateSnapshot(id: string) {
    const messageId = lostRequests.get(id)?.messageId;
    if (!messageId) return;
    historyActivity?.add(messageId);
    if (recoverySnapshots.get(messageId)?.lost.streamId === id) {
      recoverySnapshots.delete(messageId);
    }
  }

  function noteDrawing(id: string, data: ProtocolMessage<ChatMessage>) {
    if (data.done || data.error) {
      drawingStreamId = drawingStreamId === id ? null : drawingStreamId;
    } else if (data.body?.trim()) {
      drawingStreamId = id;
    }
  }

  /**
   * Points an observed stream's accumulator at its message as the screen now holds it, after a
   * transcript was applied mid-stream. The transcript's copy can hold work the stream never carried —
   * a part storage added — and the accumulator's next merge, the stream's end included, would
   * otherwise write its own parts back over it.
   */
  function followTranscript() {
    const state = observed;
    if (!state) {
      return;
    }

    const shown = chat.messages.find((message) => message.id === state.accumulator.messageId);
    if (!shown || (resumedReply?.id === state.streamId && resumedReply.stored &&
      coversStream(resumedReply.stored, state.accumulator.toMessage()))) {
      return;
    }

    observed = {
      ...state,
      accumulator: new StreamAccumulator({
        messageId: shown.id,
        continuation: true,
        existingParts: shown.parts,
        existingMetadata: isRecord(shown.metadata) ? shown.metadata : undefined,
      }),
    };
  }

  /**
   * Settles what a dropped socket left once the replacement knows enough, then applies the stream
   * frames held meanwhile. Released by the deadline, it shows what is known each time something
   * arrives, and ends once the offer is known: a stream drawn from then on cannot be settled again.
   */
  function settleReconnect() {
    const pending = reconnect;
    if (!pending) {
      return;
    }

    const offerKnown = pending.lost === null || pending.offered !== undefined;
    if (!pending.released && !(offerKnown && pending.snapshot !== undefined)) {
      return;
    }

    if (offerKnown) {
      forgetReconnect();
    }

    const { lost, offered, snapshot } = pending;
    const lostStreamGone = lost !== null && offered !== undefined && offered !== lost.streamId;

    if (offerKnown && (!lost || offered !== lost.streamId)) resumedReply = undefined;
    if (lostStreamGone) {
      // Whatever the server runs from here is replayed in full, so nothing of the lost one counts.
      transport.appliedChunks.forget(lost.streamId);
    }

    if (snapshot) {
      if (lost && offered === lost.streamId && lost.messageId) {
        const reader = resumedReply?.id === offered ? resumedReply.reader :
          chat.messages.find(message => message.id === lost.messageId);
        if (reader) resumedReply = { id: offered, reader };
      }
      rememberStoredReplies(snapshot, pending.readActivity);
      chat.messages = reconciledTranscript(chat.messages, snapshot, lost, lostStreamGone);
      heldMessageIds = idsOf(snapshot);
      followTranscript();
    }

    const frames = pending.frames.splice(0);
    for (const frame of frames) {
      if (frame.id) {
        applyServerStreamFrame(frame.id, frame);
      }
    }
  }

  /**
   * The same request can resume with just its end left to replay. Take the snapshot
   * when it covers the partial. A different request can start at a shorter checkpoint.
   */
  function reconciledTranscript(
    onScreen: ChatMessage[],
    stored: ChatMessage[],
    lost: LostRequest | null,
    lostStreamGone: boolean,
  ): ChatMessage[] {
    const merge = options.mergeMessages ?? mergeById;

    if (lost === null) {
      return merge(onScreen, stored);
    }

    if (lostStreamGone) {
      return merge(
        onScreen.filter((message) => message.id !== lost.messageId),
        stored,
      );
    }

    const shown = onScreen.find((message) => message.id === lost.messageId);
    const copy = resumedReply?.id === lost.streamId ? resumedReply.stored : undefined;
    if (shown && copy && coversStream(copy, shown)) return merge(onScreen, stored);
    return merge(
      onScreen,
      shown ? stored.map((message) => (message.id === lost.messageId ? withStoredWork(shown, message) : message)) : stored,
    );
  }

  function forgetReconnect() {
    reconnect = null;
    if (reconnectDeadline !== null) {
      clearTimeout(reconnectDeadline);
      reconnectDeadline = null;
    }
  }

  // Handle incoming WebSocket messages for state synchronization
  socket.addEventListener("message", (event: MessageEvent) => {
    try {
      const raw: unknown = JSON.parse(String(event.data));

      const consumed = options.onFrame?.(raw);
      const decision = decideFrame(event, raw);
      const { ignored } = decision;
      if (consumed === true || decision.duplicate) {
        return;
      }

      const data = parseProtocolMessage<ChatMessage>(raw);
      if (!data) {
        return;
      }

      switch (data.type) {
        // Full message list sync (sent on connect, and after every appendMessage / turn).
        case "cf_agent_chat_messages": {
          historyActivity = undefined;
          const { connect, queuedMessageIds, messages: incoming = [] } = data;
          lastMessageList.value = { connect, queuedMessageIds };
          const waiting = new Set(queuedMessageIds);
          queued.value = incoming.filter((message) => waiting.has(message.id));
          const stored = waiting.size ? incoming.filter((message) => !waiting.has(message.id)) : incoming;
          const current = waiting.size ? chat.messages.filter((message) => !waiting.has(message.id)) : chat.messages;
          const preserved = connect ? current.filter((message) => buffered.has(message.id)) : [];
          buffered.clear();
          if (observed) {
            const { messageId } = observed.accumulator;
            // A list can also remove a previously stored reply. A live-only reply still has no snapshot.
            const copy = stored.find(message => message.id === messageId);
            if (copy) {
              observed.stored = coversStream(copy, observed.accumulator.toMessage()) ? copy : undefined;
            } else if (observed.stored) {
              observed.stored = null;
            }
          }
          if (reconnect) {
            if (waiting.size) chat.messages = current;
            reconnect.snapshot = stored;
            reconnect.readActivity = undefined;
            settleReconnect();
            break;
          }

          rememberStoredReplies(stored);
          const next = chat.status === "streaming" || chat.status === "submitted" || isServerStreaming.value
            ? preserveActiveStreamMessages(current, stored)
            : stored;
          // A queue update can arrive before the streaming reply has been stored.
          const liveId = observed?.accumulator.messageId ?? (drawingStreamId && streamMessageIds.get(drawingStreamId));
          const tail = current.at(-1);
          if (waiting.size && tail && tail.id === liveId && !next.some((message) => message.id === liveId)) {
            preserved.unshift(tail);
          }
          chat.messages = preserved.length ? mergeById(preserved, next) : next;
          heldMessageIds = idsOf(stored);
          followTranscript();
          break;
        }

        // Single message update (e.g. tool result applied)
        case "cf_agent_message_updated":
          if (data.message) {
            historyActivity?.add(data.message.id);
            if (reconnect?.snapshot) reconnect.snapshot = replaceUpdatedMessage(reconnect.snapshot, data.message);
            if (resumedReply?.reader.id === data.message.id) resumedReply.stored = data.message;
            recoverySnapshots.delete(data.message.id);
            if (observed?.accumulator.messageId === data.message.id) {
              observed.stored = coversStream(data.message, observed.accumulator.toMessage()) ? data.message : undefined;
            }
            chat.messages = replaceUpdatedMessage(chat.messages, data.message);
            holdThrough(data.message.id);
          }
          break;

        // Clear all messages
        case "cf_agent_chat_clear":
          clearLocalHistory();
          break;

        // Forward resume handshake to transport
        case "cf_agent_stream_resuming": {
          pendingRequestId = undefined;
          // The answer to the probe this socket sent on opening, naming a turn it did not start, is
          // watched through the fallback below rather than handed to the SDK: `ai` resumes into the
          // last message only when that has a tool call pending, and otherwise starts a second one.
          if (data.id && resumeInFlight && !activeRequestIds.has(data.id) && transport.isAwaitingResume()) {
            transport.cancelPendingResume();
          }

          // The turn this client armed a continuation for, announced before the launch could
          // register its resolver. Observing it and launching anyway delivers the same turn
          // twice, so the launch is abandoned here — one or the other, never both.
          const isEarlyToolContinuation = isResumingToolContinuation && !transport.isAwaitingResume();

          if (data.id && data.id !== resumedReply?.id) resumedReply = undefined;
          const resumed = data.id && transport.handleStreamResuming({ id: data.id });
          if (resumed && data.id) {
            const lost = lostRequests.get(data.id);
            if (lost && !lost.failureReported) lost.socketError = undefined;
          }
          if (
            data.id &&
            !resumed &&
            !activeRequestIds.has(data.id) &&
            !fallbackAckedResumeRequestIds.has(data.id)
          ) {
            if (isEarlyToolContinuation) {
              pendingToolContinuation = false;
              observedToolContinuationRequestId = data.id;

              if (continuationLaunchTimer !== null) {
                clearTimeout(continuationLaunchTimer);
                continuationLaunchTimer = null;
              }
            }

            fallbackAckedResumeRequestIds.add(data.id);
            if (handledRequestIds.has(data.id) || clearedRequestIds.has(data.id)) {
              socket.send(JSON.stringify({ type: "cf_agent_stream_resume_ack", id: data.id }));
              break;
            }
            observed = null;
            isServerStreaming.value = true;
            // ACK this offer at most once per socket (else a duplicate offer replays the
            // chunk buffer twice). Track the observed turn so an explicit stop() can cancel
            // it, and clear the recovery hint now that a recovered turn is streaming live.
            if (!transport.activeServerTurnId || !activeRequestIds.has(transport.activeServerTurnId)) transport.observeServerTurn(data.id);
            isRecovering.value = false;
            socket.send(JSON.stringify({ type: "cf_agent_stream_resume_ack", id: data.id }));
          }

          if (data.id && reconnect && reconnect.offered === undefined) {
            if (reconnect.lost && reconnect.lost.streamId !== data.id) lostRequests.delete(reconnect.lost.streamId);
            reconnect.offered = data.id;
            settleReconnect();
          }
          break;
        }
        // 0.23 carries the probe id, so a NONE answering an older probe cannot settle this one.
        case "cf_agent_stream_resume_none": {
          const settled = transport.handleStreamResumeNone({ probeId: data.probeId });
          if (settled) pendingRequestId = undefined;

          // The server has no stream left, so a turn this client was observing in place of its own
          // continuation has ended. Without this the continuation would stay armed for the life of
          // the page whenever the frame that ends it was lost with the previous socket, and every
          // later tool result would decline to continue.
          if (settled && observedToolContinuationRequestId !== null) {
            resetToolContinuation();
          }

          if (settled && reconnect && reconnect.offered === undefined) {
            reconnect.offered = null;
            settleReconnect();
          }
          break;
        }
        // Pre-stream window (0.9.0): keep the in-flight resume probe waiting.
        case "cf_agent_stream_pending":
          if (transport.handleStreamPending()) pendingRequestId = data.id;
          break;
        // Durable chat-recovery progress hint (0.8.0). Cleared on terminal/stream below.
        case "cf_agent_chat_recovering":
          isRecovering.value = Boolean(data.recovering);
          break;
        case "cf_agent_use_chat_response": {
          if (!data.id) return;
          if (clearedRequestIds.has(data.id)) {
            if (data.done) {
              clearedRequestIds.delete(data.id);
              activeRequestIds.delete(data.id);
              transport.handleServerTurnCompleted(data.id);
            }
            return;
          }
          // A saved-chunk replay can end without a snapshot. Flush it before
          // applying the end so those chunks cannot consume a later retry.
          if (data.done && reconnect?.lost?.streamId === data.id) {
            reconnect.offered ??= data.id;
            reconnect.released = true;
            settleReconnect();
          }
          const lost = lostRequests.get(data.id);
          if (ignored) {
            const messageId = lost?.messageId ?? streamMessageIds.get(data.id) ??
              (observed?.streamId === data.id ? observed.accumulator.messageId : undefined) ??
              storedReplyId(data);
            if (messageId) interruptedReply = { messageId, questionId: data.messageIds?.at(-1) };
          }
          if (data.done && data.outcome !== "recovering") {
            if (lost) {
              const error = data.error && !ignored ? new Error(data.body || "Stream error") : undefined;
              finishLost(lost, error, ignored);
            }
            // A cancelled reader retains its id until the server confirms the end.
            if (!transport.activeServerTurnId && !isResumingToolContinuation) activeRequestIds.delete(data.id);
          }
          trackStreamMessage(data.id, data);
          if (ignored) {
            data.body = "";
            data.error = false;
          }
          noteDrawing(data.id, data);

          if (activeRequestIds.has(data.id)) {
            // The SDK starts a resumed message from scratch unless a tool is pending.
            // Draw named continuations with the observer so the stored prefix survives.
            // The transport still owns cancellation and receives the terminal frame.
            if (!(data.continuation && data.messageId) && observed?.streamId !== data.id) {
              if (!data.replay && !data.done && data.body?.trim()) invalidateSnapshot(data.id);
              return;
            }
            if (!data.done && !data.error) decision.forwarded = null;
          }

          if (reconnect) {
            reconnect.offered ??= data.id;

            if (reconnect.lost !== null) {
              reconnect.frames.push(data);
              settleReconnect();
              break;
            }
          }

          applyServerStreamFrame(data.id, data);
          break;
        }
      }
    } catch {
      // Ignore non-JSON messages
    }
  });

  // Connection lifecycle: forward each event to the caller before any internal
  // behavior (so the project layer can observe the raw event), then run our own
  // logic (resume an in-progress stream on open, when not disabled).
  socket.addEventListener("open", (event: Event) => {
    // A successful (re)connection clears any prior terminal connection error.
    connectionError.value = null;
    connectionState.value = "connected";
    options.onOpen?.(event);
    // `socket.url` is empty until PartySocket has resolved its URL provider, so the seed cannot
    // run at setup; the first open is the earliest point the HTTP twin of the socket URL exists.
    void seedInitialMessages();

    if (reconnect) {
      const pending = reconnect;
      reconnectDeadline = setTimeout(() => {
        reconnectDeadline = null;
        pending.released = true;
        settleReconnect();
      }, RECONNECT_SETTLE_MS);
    }

    if (resyncPending) {
      resyncPending = false;
      void resyncMessages();
    }
    // 0.23 rebase: PartySocket replaces the underlying WebSocket on reconnect, so a handshake
    // sent on the dead one was never answered. Retransmit it on the new socket rather than
    // starting a second AI SDK resume operation — and if that succeeds, there is nothing left
    // for the fresh-probe branch below to do.
    if (transport.retryPendingResume()) {
      probedFor = reconnect;
      return;
    }
    // Re-probe the stream on open, but never overlap resume calls (#1837): skip if a
    // resume is already in flight, a tool continuation is resuming, or the transport is
    // mid resume-handshake. The gate is cleared by the in-flight resume's own finalizer.
    //
    // A continuation this client handed to the server is the exception: it is "resuming" with
    // nothing of its own in flight, and the probe is the only thing that can find out how the
    // observed turn ended now that the socket carrying it is gone.
    const canReconcileObservedContinuation = observedToolContinuationRequestId !== null;

    if (
      options.resume !== false &&
      !resumeInFlight &&
      (!isResumingToolContinuation || canReconcileObservedContinuation) &&
      !transport.isAwaitingResume()
    ) {
      resumeInFlight = true;
      const myGeneration = resumeGeneration;
      probedFor = reconnect;
      void chat
        .resumeStream()
        .catch(() => {})
        .finally(() => {
          // A teardown between issue and settle bumps the generation; ignore that stale
          // finalizer so it can't reopen the gate on a disposed instance.
          if (resumeGeneration !== myGeneration) {
            return;
          }
          resumeInFlight = false;
          pendingRequestId = undefined;
          const lost = probedFor?.lost;
          if (lost && !probedFor?.offered && connectionState.value === "connected") reportSocketFailure(lost);

          // A probe that settled without naming a stream says there is none — for the socket that
          // sent it: one that timed out after its socket closed says nothing of the replacement's.
          if (reconnect && reconnect === probedFor && reconnect.offered === undefined) {
            reconnect.offered = null;
            settleReconnect();
          }
          probedFor = null;
        });
    }
  });
  socket.addEventListener("close", (event: Event) => {
    // A new connection legitimately needs a fresh ACK + replay, and any in-progress
    // recovery hint is stale once the socket drops.
    fallbackAckedResumeRequestIds.clear();
    const active = transport.activeServerTurnId;
    const streamId = active && activeRequestIds.has(active) ? active : drawingStreamId ?? active;
    let lost = reconnect?.lost ?? null;
    if (streamId && !handledRequestIds.has(streamId) && !clearedRequestIds.has(streamId)) {
      const messageId = streamMessageIds.get(streamId) ??
        (observed?.streamId === streamId ? observed.accumulator.messageId : undefined);
      lost = lostRequests.get(streamId) ?? { streamId, messageId };
      lostRequests.set(streamId, lost);
    }
    streamMessageIds.clear();
    forgetReconnect();
    reconnect = { lost, offered: undefined, snapshot: undefined, frames: [], released: false };
    drawingStreamId = null;
    if (resumedReply) resumedReply.stored = undefined;
    unpublishedReplaySeqs.clear();
    isRecovering.value = false;
    connectionState.value = "reconnecting";
    historyActivity = undefined;
    resyncPending = options.resyncOnReconnect !== false;
    // PartySocket dispatches CloseEvent here; widen narrowly for the callback.
    if (options.onClose && event instanceof CloseEvent) {
      options.onClose(event);
    }
  });
  socket.addEventListener("error", (event: Event) => {
    options.onSocketError?.(event);
  });

  // Cleanup on scope disposal
  onScopeDispose(() => {
    fallbackAckedResumeRequestIds.clear();
    forgetReconnect();
    resetToolContinuation();
    isRecovering.value = false;
    // Force the resume gate open and bump the generation so any orphaned in-flight
    // resume's late finalizer is ignored rather than reopening the gate (#1837).
    resumeGeneration++;
    resumeInFlight = false;
    socket.close();
  });

  /**
   * 0.23 rebase: point the transport at a different connection. `setAgent` invalidates the
   * transport's resume generation, so a handshake owned by the old socket settles instead of
   * leaking a resolver into the new one.
   */
  function setAgent(next: AgentClient<AgentT, State>) {
    transport.setAgent(connection(next));
  }

  /**
   * The first open reads history unless the caller supplied a seed. A replacement socket can
   * read it again when the server does not push a snapshot.
   */
  const initialMessagesLoaded = ref(false);
  let initialMessagesSeedStarted = options.initialMessages !== undefined;
  initialMessagesLoaded.value = initialMessagesSeedStarted;

  async function fetchStoredMessages(): Promise<ChatMessage[] | null> {
    try {
      const target = new URL(socket.url);
      target.protocol = target.protocol === "wss:" ? "https:" : "http:";
      target.searchParams.delete("_pk");
      target.pathname = target.pathname.replace(/\/+$/, "") + "/get-messages";
      const response = await fetch(target.toString(), { credentials: "include" });
      if (!response.ok) {
        console.warn(`[agents-vue] get-messages failed: ${response.status} ${response.statusText}`);
        return null;
      }
      const text = await response.text();
      return text.trim() ? (JSON.parse(text) as ChatMessage[]) : null;
    } catch (error) {
      console.warn("[agents-vue] get-messages errored", error);
      return null;
    }
  }

  async function seedInitialMessages() {
    // Once per hook instance: a reconnect takes the resync path below instead.
    if (initialMessagesSeedStarted) {
      return;
    }
    initialMessagesSeedStarted = true;
    try {
      const stored = await fetchStoredMessages();
      if (stored && chat.messages.length === 0) {
        chat.messages = stored;
        heldMessageIds = idsOf(stored);
      }
    } finally {
      initialMessagesLoaded.value = true;
    }
  }

  /** What a reconnect reads, merged rather than taken wholesale. See the `mergeMessages` option. */
  async function resyncMessages() {
    const activity = new Set<string>();
    historyActivity = activity;
    const stored = await fetchStoredMessages();
    if (historyActivity !== activity) return;
    historyActivity = undefined;

    if (reconnect) {
      reconnect.snapshot = stored ?? reconnect.snapshot ?? null;
      reconnect.readActivity = activity;
      settleReconnect();
      return;
    }

    if (stored) {
      rememberStoredReplies(stored, activity);
      chat.messages = (options.mergeMessages ?? mergeById)(chat.messages, stored);
      heldMessageIds = idsOf(stored);
    }
  }
  return {
    addToolApprovalResponse,
    addToolOutput,
    clearHistory,
    chat,
    /** The transcript for display, including queued messages after any live reply. */
    messages,
    /** Optional fields from the latest transcript list. */
    lastMessageList,
    socket,
    setAgent,
    stop,
    /** Reactive: true once the `get-messages` seed has settled (or was skipped). */
    initialMessagesLoaded,
    /** Reactive: true while the server is recovering a durable chat turn. */
    isRecovering,
    /** Reactive: terminal WebSocket connection failure, or null. */
    connectionError,
    /** Reactive: whether the socket is up, for the header's "Reconnecting…". */
    connectionState,
  };
}
