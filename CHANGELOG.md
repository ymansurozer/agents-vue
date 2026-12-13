# Changelog


## v0.7.2

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.7.1...v0.7.2)

### 🩹 Fixes

- **chat:** Keep the latest stored reply when an observed stream ends ([#8](https://github.com/ymansurozer/agents-vue/pull/8))

### ❤️ Contributors

- Yusuf Mansur Özer <ymansurozer@gmail.com>

## v0.7.1

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.7.0...v0.7.1)

### 🩹 Fixes

- **chat:** Use the stored prefix when a new request continues an interrupted reply ([#7](https://github.com/ymansurozer/agents-vue/pull/7))

## v0.7.0

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.6.0...v0.7.0)

### 🚀 Enhancements

- Add `onTerminalError({ requestId, body })` for apps that retry interrupted turns. Return `"ignore"` to keep the partial reply and close its reader cleanly. Returning `"fail"`, throwing or omitting the option preserves normal handling. Replays share one decision per request ID per tab. [#6](https://github.com/ymansurozer/agents-vue/pull/6)
- Expose `connect` and `queuedMessageIds` through `lastMessageList`. Render `messages` to see queued questions after the streaming reply. Queued questions stay out of the SDK transcript and stored-history tracking until stored. Connect snapshots preserve buffered sends.
- Support named continuations through `messageId`. A fresh retry can replace an interrupted reply. If a newer question has arrived, the terminal frame’s origin IDs identify which reply to replace.
- Include outstanding `requestIds` in resume probes and `approvalId` in approval responses. Only the approving tab executes the client tool and requests its continuation.
- Cancel pending requests by ID and send `continuation: true` when stopping a continuation before its request ID is known.

### 🩹 Fixes

- Hold socket errors through reconnect and report at most one failure per lost request on both frame orders. The 0.12.3 React hook could report both the socket close and the replayed failure. A late resume can still update the reply and clear a reported socket error. A newer pending send keeps its status and remains the target of Stop.
- Keep a fresh load or an idle reconnect out of the error state when an automatic probe replays a historical failure. Cloudflare’s React mount reader can surface that old error. An explicit SDK resume still reports it in Vue.
- Retry a pending probe after another socket drop. Ignore late chunks after clearing history. A clear received from another tab resets local history without sending a cancel.
- Normalize socket and history paths so trailing slashes on a base path or prefix cannot create empty segments.
- Support `agents` 0.34.1 and 0.36.0 in the browser. Handle observer transitions locally and bundle the public stream accumulator separately from the Node-only initialization in `agents/chat`.
- Forward the requested version from `pnpm release -r` to changelogen. [#5](https://github.com/ymansurozer/agents-vue/pull/5)

## v0.6.0

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.5.1...v0.6.0)

### ⚠️ Contract changes

- With `resyncOnReconnect: false`, the transcript a replacement socket is pushed no longer replaces the screen. Every `cf_agent_chat_messages` frame that arrives before the socket knows what became of the stream it lost is held, and the latest is merged through `mergeMessages`, like a `get-messages` read. Frames after that are applied as any broadcast is, as before. In 0.5.x the first pushed frame replaced the transcript and `mergeMessages` was never called on this path.
- `mergeMessages` now covers that path too: it is called with the replacement socket's stored transcript, read or pushed. A reply whose stream the server no longer runs is taken out of the screen's side first, so storage's copy of it is the whole of it, and a reply storage never held is dropped. A reply whose stream carries on is passed with the screen's text plus the tool calls, data parts and metadata only storage holds.
- A stream a reopened socket did not start, such as a turn the server re-ran after its stream died, is now watched through the resume fallback instead of being handed to the AI SDK's resume. The SDK keeps the last message only when it has a tool call pending, so otherwise the re-run became a second assistant message.

### 🩹 Fixes

- A turn re-run while the socket was away now draws as one reply, whichever arrives first: the re-run's frames, the probe's answer or the stored transcript. The replacement socket holds the screen until it knows both how the stream it lost relates to what the server runs now and what storage holds, for at most three seconds. It then settles once, before the re-run's continuation takes in the screen, so a dead run's half-written step is not shown beside the re-run's. A late answer still settles the lost stream before its replay is drawn.
- A replay counts as applied only from `replayComplete`, so a replay cut short by a second drop is replayed whole rather than skipped.
- A transcript richer than the streaming reply is no longer overwritten by the stream's end.
- A copy of a reply holding less work, tool calls or data parts, no longer takes the place of one holding more.
- Clearing history while a reconnect is held no longer brings the cleared transcript back.
- A resume probe that times out after its socket closed no longer settles the next socket's reconnect as having no stream.

## v0.5.1

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.5.0...v0.5.1)

### 🩹 Fixes

- A stream a socket picks up through the resume fallback now extends the last assistant message when it turns out to be a continuation, rather than appending a second one. The fallback builds its accumulator before knowing what the stream is, and `agents` rebuilds it only for a replayed `start`; a stream offered before any chunk was stored replays only the control frame that ends the replay, and a continuation's `start` carries no message id, so the reply landed under a random id beside the message it continues. Seen when a server re-runs an interrupted turn with `continueLastTurn` while a tab is reconnecting.

## v0.5.0

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.4.0...v0.5.0)

### 🚀 Enhancements

- `resyncOnReconnect` option: with it `false`, a replacement socket no longer re-reads `get-messages`, for a server that sends each connection its stored transcript as it opens. That `cf_agent_chat_messages` frame replaces the transcript as any broadcast does, so `mergeMessages` is not called. Only a reconnect is affected: the first open's seed still runs unless `initialMessages` is passed. The option is on by default, and with it on a reconnect reads as before.

## v0.4.0

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.3.0...v0.4.0)

### 🚀 Enhancements

- `sendOnlyNewMessages` option: a send carries only the messages after the last one the server is known to hold, naming it as `afterMessageId` in the request body, rather than the whole transcript. An edit, or a bare `sendMessage()` resubmitting after an approval or a tool output, carries the message it rewrote; a regenerate carries the full list. The server must rebuild the full list before it persists or broadcasts the request: when the first message sent is one it stores, its stored messages before that one, then the ones sent; otherwise its whole stored transcript, then the sent messages it does not already store, so a client that missed another's messages does not erase them. The option is off by default, and with it off a request body is unchanged.

## v0.3.0

Rebased onto AI SDK v7 and `agents` 0.27, with upstream's own transport and the four client-side bugs the Vue port carried fixed against the React client.

### ⚠️ Breaking changes

- Peer dependencies: `ai ^7`, `@ai-sdk/vue ^4`, `agents >=0.27.0 <1`, `vue ^3.5`
- `WebSocketChatTransport` and `WebSocketLike` are no longer exported: the hand-rolled transport is deleted and the composable wires upstream's `WebSocketChatTransport` from `agents/chat/transport`. Import it from `agents` if you were using it directly.

### 🩹 Fixes

- Client-side tool calls are dispatched off the rendered transcript, deduped by tool-call id, rather than off the AI SDK's own callback alone. A call in a turn this client only observed — a resumed turn, a turn another tab started — used to render as a chip and never run.
- An early `cf_agent_stream_resuming` is either fed to the continuation this client armed or observed as the server's own turn, never both. Doing both delivered the same turn twice.
- The continuation is armed before the `cf_agent_tool_result` / `cf_agent_tool_approval` frame is sent, so the common case does not race at all.
- A streaming assistant tail that matches nothing in an incoming sync is dropped rather than appended, which is what put the same turn on screen twice.
- Message ids are minted with `crypto.randomUUID` and otherwise from `crypto.getRandomValues`, never `Math.random`.
- A turn another tab started can be stopped from the watching tab, and an errored observed turn completes: the chunk handler registers a turn this client is only watching, and the completion branch reads an error frame as an ending rather than waiting for a done that never comes.
- A continuation handed to the server is released when the socket carrying that turn is replaced: the reconnect probe runs for exactly that case, and a `cf_agent_stream_resume_none` settles the continuation it answers. Without it a dropped socket left the page unable to auto-continue after any later tool result.

### 🚀 Enhancements

- `onFrame` option: every socket frame, parsed, before the chat protocol reads it; return `true` to consume it. This is where an application's own frames belong.
- `mergeMessages` option: how a reconnect's read of the stored transcript joins the one on screen. Defaults to merge-by-id with the stored copy winning.
- `onStateUpdate` forwarded to the `AgentClient`, `setAgent()` exposed, `connectionState` derived from the socket's own open/close, `retryPendingResume()` on open, and an async `get-messages` seed with a re-read on a replacement socket.

## v0.2.1

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.2.0...v0.2.1)

### 🩹 Fixes

- Serialize reconnect resume re-probes (parity with agents 0.17.2, #1837) ([#1837](https://github.com/ymansurozer/agents-vue/issues/1837))

### ❤️ Contributors

- Ymansurozer <ymansurozer@gmail.com>

## v0.2.0

[compare changes](https://github.com/ymansurozer/agents-vue/compare/v0.1.0...v0.2.0)

Brings the Vue port to parity with `@cloudflare/ai-chat` 0.9.x on resume/recovery.

### 🚀 Enhancements

- Resume dedupe: fallback-ACK a resume offer at most once per socket, preventing duplicated assistant text on a double resume replay (upstream 0.8.5)
- `isRecovering` reactive flag, driven by the `cf_agent_chat_recovering` frame and distinct from streaming (upstream 0.8.0)
- `cancelOnClientAbort` option: generic client aborts are local-only by default; explicit `stop()` always cancels the server turn — including resume-fallback-observed and transport-resumed turns (upstream 0.7.0)
- `cf_agent_stream_pending` handling: extend the resume probe 5s → 60s during the server's pre-stream window (upstream 0.9.0)
- `connectionError` surfaced from the `AgentClient` on terminal WebSocket close (upstream 0.9.0)

### 🏡 Chore

- Bump `agents` to 0.17.0 and raise the peer floor to `>=0.17.0` (first version exporting `connectionError` / `onConnectionError`)

### ❤️ Contributors

- Ymansurozer <ymansurozer@gmail.com>


## v0.1.0


### 🚀 Enhancements

- Initial scaffold ([c717193](https://github.com/ymansurozer/agents-vue/commit/c717193))

### 📖 Documentation

- Write README with usage, API, coverage table ([16461f2](https://github.com/ymansurozer/agents-vue/commit/16461f2))

### ❤️ Contributors

- Ymansurozer <ymansurozer@gmail.com>

