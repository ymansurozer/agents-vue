# agents-vue

Vue 3 composable for [Cloudflare Agents](https://github.com/cloudflare/agents) — a port of `@cloudflare/ai-chat/react`'s `useAgentChat` to the Vue Composition API and `@ai-sdk/vue`.

> `agents-vue` is a Vue 3 port of [`@cloudflare/ai-chat`](https://github.com/cloudflare/agents/tree/main/packages/ai-chat)'s `useAgentChat` React hook. The protocol, semantics, and most of the algorithmic structure come directly from the upstream React implementation. This package adapts it to the Vue Composition API and `@ai-sdk/vue`.

## Status

Browser tests run with `agents` 0.34.1 and 0.36.0. They exercise the real Vue Chat and WebSocket transport with both generations of chat frames. See the [changelog](./CHANGELOG.md) for release details.

## Install

```bash
pnpm add agents-vue
```

Peer dependencies (must also be installed):

| Peer | Version |
|---|---|
| `vue` | `^3.5.0` |
| `@ai-sdk/vue` | `^4.0.0` |
| `ai` | `^7.0.0` |
| `agents` | `>=0.27.0 <1.0.0` |

## Usage

```vue
<script setup lang="ts">
import { useAgentChat } from "agents-vue";

const { chat, messages, addToolOutput, addToolApprovalResponse, clearHistory, stop } = useAgentChat({
  client: {
    agent: "MyAgent",          // Agent class name
    host: "agent.example.com", // your worker host
    name: "session-id",        // identifies the Durable Object instance
  },
});
</script>

<template>
  <div v-for="message in messages" :key="message.id">
    <strong>{{ message.role }}:</strong>
    <template v-for="(part, i) in message.parts" :key="i">
      <span v-if="part.type === 'text'">{{ part.text }}</span>
    </template>
  </div>

  <button @click="chat.sendMessage({ text: 'hi' })">Send</button>
  <button @click="stop()">Stop</button>
  <button @click="clearHistory()">Clear</button>
</template>
```

`chat` is the underlying [`@ai-sdk/vue` `Chat` instance](https://ai-sdk.dev/) — `chat.messages`, `chat.status`, `chat.sendMessage()` are all reactive and standard. The composable layers WebSocket-aware overrides for `addToolOutput`, `addToolApprovalResponse`, `clearHistory`, and `stop`, plus full-history sync, broadcast merging, and stream resumption.

## SSR

`agents-vue` is **client-only**. The composable opens a WebSocket on construction and will throw in Node / SSR contexts. Wrap call sites in `<ClientOnly>` (Nuxt) or defer with `onMounted`.

```vue
<!-- Nuxt -->
<ClientOnly>
  <ChatComponent />
</ClientOnly>
```

## API

### `useAgentChat<AgentT, ChatMessage, State>(options)`

Returns:

| Field | Type | Description |
|---|---|---|
| `chat` | `Chat<ChatMessage>` | `@ai-sdk/vue` chat instance — reactive `messages`, `status`, `error`, plus `sendMessage`, `regenerate`. |
| `messages` | `ComputedRef<ChatMessage[]>` | Display transcript with queued messages drawn once, after the streaming reply. |
| `lastMessageList` | `ShallowRef<MessageListInfo \| undefined>` | Optional `connect` and `queuedMessageIds` from the last `cf_agent_chat_messages` frame. Cleared with history. |
| `socket` | `AgentClient<AgentT, State>` | Underlying PartySocket. Typed RPC stub when `AgentT` is provided. |
| `addToolOutput` | `function` | Submit a tool result. Sends `cf_agent_tool_result` and triggers continuation if enabled. |
| `addToolApprovalResponse` | `function` | Resolve a human-in-the-loop tool approval. Sends `cf_agent_tool_approval` and triggers continuation. |
| `clearHistory` | `function` | Clear local state and broadcast `cf_agent_chat_clear` to the server. |
| `stop` | `function` | Abort the active stream and any pending tool continuation. Always cancels the server turn (explicit cancel). |
| `isRecovering` | `Ref<boolean>` | Reactive — `true` while the server is recovering a durable chat turn (distinct from streaming, so a UI can show "recovering…"). Driven by `cf_agent_chat_recovering`. |
| `connectionError` | `Ref<AgentConnectionError \| null>` | Reactive — the terminal WebSocket connection failure, or `null`. Cleared on reconnect. |

### Options

| Option | Type | Default | Description |
|---|---|---|---|
| `client` | `AgentClientOptions<State>` | — | **Required.** Connection config — `agent`, `host`, `name`, `basePath`. |
| `initialMessages` | `ChatMessage[]` | `[]` | Seed messages on mount. |
| `body` | `object \| () => object \| Promise<object>` | — | Extra request body — static or per-request function. |
| `tools` | `Record<string, AgentClientTool>` | — | Client-side tool definitions. Schemas auto-extracted and sent with each request. |
| `onToolCall` | `({ toolCall, addToolOutput }) => void \| Promise<void>` | — | Custom tool-call handler. Overrides per-tool `execute`. |
| `autoContinueAfterToolResult` | `boolean` | `true` | Server resumes the stream after a tool result. |
| `resume` | `boolean` | `true` | Resume in-flight streams on socket reconnect. |
| `cancelOnClientAbort` | `boolean` | `false` | When `true`, a generic client-side abort cancels the server turn; when `false` (default) such aborts are local-only and the server turn keeps running and can resume. Explicit `stop()` always cancels. |
| `onOpen` | `(event: Event) => void` | — | WebSocket open. |
| `onClose` | `(event: CloseEvent) => void` | — | WebSocket close. |
| `onSocketError` | `(event: Event) => void` | — | Connection-level error. |
| `onTerminalError` | `({ requestId, body }) => "fail" \| "ignore"` | `"fail"` | Decide once per request whether to suppress a terminal error. |
| `onError` | `(error: Error) => void` | — | Chat-turn error from the SDK or a replayed terminal frame. |
| `onStateUpdate` | `(state: State, source: "server" \| "client") => void` | — | The agent's state, on connect and on every change the server broadcasts. |
| `onFrame` | `(frame: unknown) => boolean \| void` | — | Every socket frame, parsed, **before** the chat protocol reads it. Return `true` to consume it. |
| `mergeMessages` | `(onScreen, stored) => ChatMessage[]` | merge by id | How a reconnect's read of the stored transcript joins the one on screen. |
| `resyncOnReconnect` | `boolean` | `true` | A replacement socket re-reads `get-messages` and merges it. Turn it off for a server that pushes its stored transcript to each connection as it opens. |
| `sendOnlyNewMessages` | `boolean` | `false` | A send carries only the messages after the last one the server is known to hold, named as `afterMessageId`. The server must rebuild the rest. |

### Terminal errors

Use `onTerminalError` when your application retries interrupted turns. The hook asks once per request ID per tab, on the first frame with both `done: true` and `error: true`. A replay of that end does not ask or report the same failure again. Returning `"fail"`, throwing, and leaving the option unset all keep normal handling. An SDK request, an explicit `chat.resumeStream()`, or a request this tab lost mid-stream reports its terminal error through `chat.error` and `onError`. Simply observing another tab’s failure leaves this chat’s status unchanged.

On a fresh load or reconnect with no interrupted request, Vue observes an automatic replay without failing the chat, while Cloudflare’s React hook can surface that historical error through its mount reader.

```ts
const retrying = new Set<string>();

useAgentChat({
  client: { agent: "MyAgent", name: "session-id" },
  onTerminalError: ({ requestId }) => retrying.has(requestId) ? "ignore" : "fail",
});
```

Returning `"ignore"` keeps the partial reply and closes any attached reader cleanly. The hook schedules no retry. A named continuation normally appends to that reply. A fresh attempt replaces the partial if it is still the last message. After another question arrives, the hook waits for the new attempt’s terminal frame to confirm the original question through `messageIds`. Without that confirmation, it keeps both replies. On an automatic history replay, ignoring the error still records the stored reply for a retry.

If your server retries an interrupted turn under a new request ID, send the stored transcript before the first chunk so the hook can continue the named reply from that copy.

With resume enabled, a socket closing mid-reply is reported only if the probe finds nothing to resume or the connection gives up. If that same request resumes later, its chunks clear the socket error and update the reply. A terminal error can still set `chat.error`, but `onError` fires only once per request. While a newer send is pending, the earlier request’s result leaves the newer send’s status and error alone. Non-terminal errors follow the SDK’s usual path.

### Transcript lists

Render `messages` to include questions the server has queued. The underlying `chat.messages` holds the working transcript, so a send omits the queue and a streamed reply stays ahead of it. A list without `queuedMessageIds` puts every message back in the working transcript. A list marked `connect: true` preserves questions buffered by the socket while disconnected.

### `onFrame` — your own frames

The chat protocol parser narrows a frame to the fields `cf_agent_*` messages have and drops every
other one, so a frame of your own would arrive with its contents removed. `onFrame` runs first and
sees the frame whole; returning `true` consumes it, and the protocol handling never sees it.

```ts
useAgentChat({
  client: { /* ... */ },
  onFrame: (frame) => {
    if (!isRecord(frame) || frame.type !== "my_app_event") return;
    showBanner(frame);
    return true; // consumed
  },
});
```

### `mergeMessages` — what a reconnect does to the transcript

By default a replacement socket reads the stored transcript. That read can start before a turn is persisted and land after the socket has delivered the finished answer. The default policy merges by id with the stored copy winning and anything only on screen kept after it. Pass your own policy to decide which copy is fresher.

```ts
import type { UIMessage } from "ai";

const textLength = (message: UIMessage) =>
  message.parts.reduce((total, part) => total + (part.type === "text" ? part.text.length : 0), 0);

/** The stored copy can be behind the stream, so the longer of the two wins. */
const fresher = (stored: UIMessage, onScreen: UIMessage | undefined) =>
  onScreen && textLength(onScreen) > textLength(stored) ? onScreen : stored;

useAgentChat({
  client: { /* ... */ },
  mergeMessages: (onScreen, stored) => {
    const live = new Map(onScreen.map((message) => [message.id, message]));
    const storedIds = new Set(stored.map((message) => message.id));

    return [
      ...stored.map((message) => fresher(message, live.get(message.id))),
      // Anything only on screen — a question typed while the socket was down — is kept after.
      ...onScreen.filter((message) => !storedIds.has(message.id)),
    ];
  },
});
```

### `resyncOnReconnect` — a server that pushes its own snapshot

A resume offer can replay just the end of a request. The hook takes a stored reply that includes the text, tool progress and other content already on screen. A partial replay, trailing update or slow history read for that request cannot replace it with an earlier version. A single-message edit with different content can still replace the reply. A new attempt after a removal or a settled stream can start from a shorter reply.

If a different request starts a named continuation of the interrupted reply before its end arrives or after an ignored error, the hook uses the latest server copy of that reply as the prefix when available. Once the original stream draws another live chunk, the hook appends to the visible reply until a newer snapshot arrives. Replayed chunks leave the snapshot valid. A normal end discards that backup, so a later continuation appends to the completed reply.

If the server pushes its transcript on every open, set `resyncOnReconnect: false` to skip the second read. A replacement socket holds incoming snapshots for up to three seconds while it learns what became of the interrupted stream, then merges the latest through `mergeMessages`. Pass `initialMessages` to skip the first open's history read too.

```ts
useAgentChat({
  client: { /* ... */ },
  initialMessages: [], // no read on the first open
  resyncOnReconnect: false, // and none on a reconnect
});
```

### `sendOnlyNewMessages` — sending what the server does not have

By default every send carries the whole transcript, so a request grows with the session. With
`sendOnlyNewMessages: true` it carries only the messages after the last one the server is known to
hold — usually just the new question — and names that message as `afterMessageId`, beside
`messages` in the request body. Known to hold means seen arriving from the server: `initialMessages`,
the `get-messages` read, a broadcast, a `cf_agent_message_updated` frame, or a stream that finished
without an error with a part in its reply. A message only this client has never counts. A request
that rewrites a message in place carries it too: an edited question, or the assistant message a
bare `sendMessage()` resubmits after an approval or a tool output. A regenerate, and a send before
the server is known to hold anything, carry the full list and no `afterMessageId`.

A client tool's output is not part of any request: it reaches the server in a `cf_agent_tool_result`
frame, with the option on or off. What changes is the next request. A question typed after a tool
output carries only the question, where the full list re-sent the output along with everything
else; only a request a bare `sendMessage()` makes carries the rewritten assistant message.

**The server's half.** A request with `afterMessageId` holds only part of the transcript, so the
server must rebuild the full list before it persists the request or broadcasts it — `AIChatAgent`
broadcasts a request's list to the other clients as it arrived. When the first message sent is one
it already stores, at index `k`, the request rewrites in place, and the full list is its stored
messages before `k`, then the ones sent. Otherwise the messages sent are new and go after the whole
stored transcript, less any it already stores, so a client that missed messages another client
added does not erase them. The rebuild reads `afterMessageId` only to know the list is partial: its
value, the last message the client saw the server hold, is a hint, and can name a reply the server
never stored. A request without the field carries the full list, as before. `AIChatAgent` does none
of this on its own: it takes a request's list for the whole transcript and deletes the stored
messages missing from it, which is why the option is off by default.

```ts
function rebuild(stored: UIMessage[], sent: UIMessage[], afterMessageId?: string): UIMessage[] {
  if (afterMessageId === undefined) return sent;
  const rewriteAt = stored.findIndex((message) => message.id === sent[0]?.id);
  if (rewriteAt >= 0) return [...stored.slice(0, rewriteAt), ...sent];
  const storedIds = new Set(stored.map((message) => message.id));
  return [...stored, ...sent.filter((message) => !storedIds.has(message.id))];
}
```

### Client-side tools

```ts
useAgentChat({
  client: { /* ... */ },
  tools: {
    weather: {
      description: "Get the weather for a city",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      execute: async ({ city }) => ({ temp: 70, conditions: "clear" }),
    },
  },
});
```

Tool schemas are auto-extracted from any tool with an `execute` function and sent to the server with each request. The server invokes the tool by name; `execute` runs client-side; the output flows back via `addToolOutput`.

### Tool approvals (human-in-the-loop)

```ts
const { addToolApprovalResponse } = useAgentChat({ /* ... */ });

// When the model requests approval for a destructive tool:
await addToolApprovalResponse({ id: approvalId, approved: true });
```

The composable matches the approval id in `chat.messages` and sends it with the tool call id. Only the approving tab runs an approved tool declared in `tools`. Its result triggers continuation once. Server tools continue on approval. If there is no matching call, the hook warns and skips the update.

### `WebSocketChatTransport`

No longer exported from here. Since 0.3.0 the composable wires upstream's own transport, so import
it from `agents` directly if you are building a non-`@ai-sdk/vue` flow over the same `cf_agent_*`
wire protocol:

```ts
import { WebSocketChatTransport } from "agents/chat/transport";

const transport = new WebSocketChatTransport({
  agent,         // an AgentClient
  prepareBody,   // optional
});
```

## Coverage vs upstream

`agents-vue` covers the surface real apps use. Wire protocol is identical to upstream — same `cf_agent_*` message shapes, same resumable streaming, same broadcast transitions, same tool continuation flow.

| Feature | Status |
|---|---|
| `useAgentChat` composable | ✅ |
| `WebSocketChatTransport` (upstream's, from `agents/chat/transport`) | ✅ |
| Streaming responses | ✅ |
| Client-side tools with `execute` | ✅ |
| Tool approvals (HITL) | ✅ |
| `body` option (static / sync / async) | ✅ |
| Stream resumption (resumable streaming) | ✅ |
| Partial-hydration replay rebuild | ✅ |
| Broadcast handling (multi-tab) | ✅ |
| Tool approval continuation merge across broadcasts | ✅ |
| Resume dedupe (fallback-ACK at most once per socket) | ✅ |
| `isRecovering` durable-recovery hint (`cf_agent_chat_recovering`) | ✅ |
| `cancelOnClientAbort` (local-only abort, default) | ✅ |
| Pre-stream `cf_agent_stream_pending` (extended resume probe) | ✅ |
| `connectionError` (terminal WebSocket close) | ✅ |
| Reconnect resume serialization (in-flight gate, `agents` 0.17.2 / #1837) | ✅ |
| `setAgent()`, which invalidates the transport's resume generation | ✅ |
| `connectionState`, from the socket's own open/close | ✅ |
| `onStateUpdate`, forwarded to the `AgentClient` | ✅ |
| Initial `get-messages` seed, and a re-read on a replacement socket | ✅ |
| Client-side tool calls dispatched off the rendered transcript | ✅ |
| Early-continuation branch (observe the announced turn, or launch — never both) | ✅ |
| Continuation armed before the tool frame is sent | ✅ |
| An unmatchable streaming tail dropped rather than appended | ✅ |
| `useAgent` connection hook | 🚧 roadmap |
| Cross-tab observer | 🚧 roadmap |
| `isServerStreaming` / `isStreaming` flags | 🚧 roadmap |

## Contributing

```bash
pnpm install
pnpm exec playwright install chromium
pnpm test       # chromium (vitest-browser-vue)
pnpm typecheck
pnpm lint
pnpm build
```

The build and browser tests bundle the public `StreamAccumulator` export in isolation. This keeps Node-only initialization in `agents/chat` out of the browser. The installed `agents` peer supplies the client and transport at runtime.

Releases are driven by [`changelogen`](https://github.com/unjs/changelogen) with conventional commits. `pnpm release` runs lint, typecheck, test and build, then `changelogen --release --push`: it bumps the version from the commits since the last tag, writes `CHANGELOG.md`, commits, tags and pushes, and the tag's `release` workflow publishes to npm.

On a 0.x version changelogen steps every bump down one, so a `feat` makes a patch and a breaking change a minor. To release a minor, name the version, which changelogen then takes as given:

```bash
pnpm release -r 0.7.0
```

Pass the flag straight after the script name, without `--`: pnpm hands a `--` on to the script, and changelogen then reads `-r` as a positional argument and ignores it.

## License

MIT — see [LICENSE](./LICENSE). Includes attribution to the original Cloudflare React implementation in [`@cloudflare/ai-chat`](https://github.com/cloudflare/agents/tree/main/packages/ai-chat).
