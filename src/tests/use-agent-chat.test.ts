import type { UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { defineComponent, h } from "vue";

import { MockSocket, tick } from "./test-utils";

// ── Mock setup ──────────────────────────────────────────────────
//
// `useAgentChat` calls `new AgentClient(...)` from `agents/client`. Replace it
// with a MockSocket subclass and keep a registry of constructed instances so
// individual tests can reach the latest one via `latestClient()`.

const registry = vi.hoisted(() => ({ instances: [] as MockClientLike[] }));

interface MockClientLike extends MockSocket {
  options: unknown;
}

vi.mock("agents/client", async () => {
  const utils = await import("./test-utils");
  return {
    AgentClient: class extends utils.MockSocket {
      options: unknown;
      constructor(options: unknown) {
        super();
        this.options = options;
        registry.instances.push(this);
      }
    },
  };
});

import { WebSocketChatTransport } from "agents/chat/transport";

import { useAgentChat, type UseAgentChatOptions } from "../use-agent-chat";

function latestClient(): MockClientLike {
  const last = registry.instances.at(-1);
  if (!last) {
    throw new Error("No mock AgentClient was constructed");
  }
  return last;
}

interface MountedChat {
  chat: ReturnType<typeof useAgentChat>;
  client: MockClientLike;
  unmount: () => void;
}

function mountChat(options: Partial<UseAgentChatOptions> = {}): MountedChat {
  let captured!: ReturnType<typeof useAgentChat>;
  const screen = render(
    defineComponent({
      setup() {
        captured = useAgentChat({
          client: { agent: "test-agent", host: "localhost:9999", name: "test" },
          ...options,
        });
        return () => h("div");
      },
    }),
  );
  return {
    chat: captured,
    client: latestClient(),
    unmount: () => screen.unmount(),
  };
}

const userMessage = (text: string, id = "u1"): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});

const assistantMessage = (text: string, id = "a1"): UIMessage => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text }],
});

beforeEach(() => {
  registry.instances.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

// ── clearHistory ────────────────────────────────────────────────

describe("useAgentChat — clearHistory", () => {
  it("resets a received clear without cancelling the active request", async () => {
    const { chat, client, unmount } = mountChat({ cancelOnClientAbort: true });
    const sent = chat.chat.sendMessage(userMessage("Hello"));
    await tick();
    const id = client.lastSentOfType("cf_agent_use_chat_request")?.id;
    const frame = { type: "cf_agent_use_chat_response", id };
    client.emitMessage({ ...frame, body: JSON.stringify({ type: "start", messageId: "reply" }) });
    await tick();
    client.emitMessage({ type: "cf_agent_chat_clear" });
    expect(client.lastSentOfType("cf_agent_chat_request_cancel")).toBeUndefined();
    client.emitMessage({ ...frame, body: JSON.stringify({ type: "text-start", id: "late" }) });
    client.emitMessage({ ...frame, body: "", done: true });
    await sent;
    expect(chat.chat.messages).toEqual([]);
    unmount();
  });

  it("clears local state and sends cf_agent_chat_clear", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
    });

    expect(chat.chat.messages).toHaveLength(2);

    chat.clearHistory();
    await tick();

    expect(chat.chat.messages).toEqual([]);
    expect(client.lastSentOfType("cf_agent_chat_clear")).toBeDefined();
    unmount();
  });
});

// ── autoContinueAfterToolResult ─────────────────────────────────

describe("useAgentChat — autoContinueAfterToolResult", () => {
  // The AI SDK's `addToolOutput` updates an existing tool part. Seed one.
  function seededWithToolCall(toolCallId = "tc-1", toolName = "weather"): UIMessage[] {
    return [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: `tool-${toolName}`,
            toolCallId,
            state: "input-available",
            input: {},
          } as unknown as UIMessage["parts"][number],
        ],
      },
    ];
  }

  it("defaults to true and sends autoContinue: true with tool results", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: seededWithToolCall() });

    await chat.addToolOutput({ tool: "weather", toolCallId: "tc-1", output: { temp: 70 } });

    const result = client.lastSentOfType<{ autoContinue: boolean; toolName: string; toolCallId: string }>(
      "cf_agent_tool_result",
    );
    expect(result?.autoContinue).toBe(true);
    expect(result?.toolName).toBe("weather");
    expect(result?.toolCallId).toBe("tc-1");
    unmount();
  });

  it("sends autoContinue: false when explicitly disabled", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: seededWithToolCall(),
      autoContinueAfterToolResult: false,
    });

    await chat.addToolOutput({ tool: "weather", toolCallId: "tc-1", output: { temp: 70 } });

    const result = client.lastSentOfType<{ autoContinue: boolean }>("cf_agent_tool_result");
    expect(result?.autoContinue).toBe(false);
    unmount();
  });

  it("forces autoContinue: false for output-error regardless of default", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: seededWithToolCall(),
      autoContinueAfterToolResult: true,
    });

    await chat.addToolOutput({
      tool: "weather",
      toolCallId: "tc-1",
      state: "output-error",
      errorText: "API down",
    });

    const result = client.lastSentOfType<{ autoContinue: boolean; state?: string; errorText?: string }>(
      "cf_agent_tool_result",
    );
    expect(result?.autoContinue).toBe(false);
    expect(result?.state).toBe("output-error");
    expect(result?.errorText).toBe("API down");
    unmount();
  });
});

// ── addToolApprovalResponse ─────────────────────────────────────

describe("useAgentChat — addToolApprovalResponse", () => {
  it("sends cf_agent_tool_approval with autoContinue from the option default (true)", async () => {
    const approvalId = "ap-1";
    const toolCallId = "tc-approve-1";
    const messages: UIMessage[] = [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-approve",
            toolCallId,
            // approval bag the composable looks at to map approvalId → toolCallId
            approval: { id: approvalId, kind: "approve" },
          } as unknown as UIMessage["parts"][number],
        ],
      },
    ];
    const { chat, client, unmount } = mountChat({ initialMessages: messages });

    await chat.addToolApprovalResponse({ id: approvalId, approved: true });

    const sent = client.lastSentOfType<{ toolCallId: string; approved: boolean; autoContinue: boolean }>(
      "cf_agent_tool_approval",
    );
    expect(sent?.toolCallId).toBe(toolCallId);
    expect(sent?.approved).toBe(true);
    expect(sent?.autoContinue).toBe(true);
    unmount();
  });

  it("sends autoContinue: false when option is disabled", async () => {
    const approvalId = "ap-2";
    const messages: UIMessage[] = [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-approve",
            toolCallId: "tc-approve-2",
            approval: { id: approvalId, kind: "approve" },
          } as unknown as UIMessage["parts"][number],
        ],
      },
    ];
    const { chat, client, unmount } = mountChat({
      initialMessages: messages,
      autoContinueAfterToolResult: false,
    });

    await chat.addToolApprovalResponse({ id: approvalId, approved: true });

    const sent = client.lastSentOfType<{ autoContinue: boolean }>("cf_agent_tool_approval");
    expect(sent?.autoContinue).toBe(false);
    unmount();
  });

  it("warns and skips both the protocol message and the SDK update when no tool call matches", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { chat, client, unmount } = mountChat();

    // No throw — composable bails before calling the AI SDK.
    await chat.addToolApprovalResponse({ id: "missing-id", approved: true });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing-id"));
    expect(client.lastSentOfType("cf_agent_tool_approval")).toBeUndefined();
    warn.mockRestore();
    unmount();
  });
});

// ── body option ─────────────────────────────────────────────────

describe("useAgentChat — body option", () => {
  // sendMessage hangs until the response stream closes. We don't emit a
  // response; we just want to verify the outbound request payload. So:
  // (1) kick it off without awaiting, (2) tick a few times for the
  // transport to flush, (3) assert on the captured request, (4) finish
  // with `done: true` so sendMessage resolves before unmount.
  async function flushRequest(client: MockClientLike): Promise<{ id: string; init: { body: string } }> {
    for (let i = 0; i < 5; i++) {
      const req = client.lastSentOfType<{ id: string; init: { body: string } }>("cf_agent_use_chat_request");
      if (req) {
        return req;
      }
      await tick();
    }
    throw new Error("cf_agent_use_chat_request was not sent within 5 ticks");
  }

  it("includes a static object in the outbound request body", async () => {
    const { chat, client, unmount } = mountChat({ body: { tenant: "acme" }, onError: () => {} });

    void chat.chat.sendMessage({ text: "hi" });
    const req = await flushRequest(client);

    const parsed = JSON.parse(req.init.body) as Record<string, unknown>;
    expect(parsed.tenant).toBe("acme");
    unmount();
  });

  it("invokes a sync function body per-request", async () => {
    const fn = vi.fn(() => ({ requestId: "abc" }));
    const { chat, client, unmount } = mountChat({ body: fn, onError: () => {} });

    void chat.chat.sendMessage({ text: "hi" });
    const req = await flushRequest(client);

    expect(fn).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(req.init.body) as Record<string, unknown>;
    expect(parsed.requestId).toBe("abc");
    unmount();
  });

  it("awaits an async function body per-request", async () => {
    const { chat, client, unmount } = mountChat({
      body: async () => ({ token: "deferred" }),
      onError: () => {},
    });

    void chat.chat.sendMessage({ text: "hi" });
    const req = await flushRequest(client);

    const parsed = JSON.parse(req.init.body) as Record<string, unknown>;
    expect(parsed.token).toBe("deferred");
    unmount();
  });

  it("auto-extracts client tool schemas alongside the body", async () => {
    const { chat, client, unmount } = mountChat({
      body: { tenant: "acme" },
      tools: {
        echo: {
          description: "echo",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: (input) => input,
        },
      },
      onError: () => {},
    });

    void chat.chat.sendMessage({ text: "hi" });
    const req = await flushRequest(client);

    const parsed = JSON.parse(req.init.body) as { clientTools?: Array<{ name: string }>; tenant: string };
    expect(parsed.tenant).toBe("acme");
    expect(parsed.clientTools).toEqual([
      {
        name: "echo",
        description: "echo",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    ]);
    unmount();
  });
});

// ── inbound message handling ────────────────────────────────────

describe("useAgentChat — inbound message handling", () => {
  it("cf_agent_chat_messages replaces local state when idle", async () => {
    const { chat, client, unmount } = mountChat();

    const incoming: UIMessage[] = [userMessage("hi", "u1"), assistantMessage("hello", "a1")];
    client.emitMessage({ type: "cf_agent_chat_messages", messages: incoming });

    expect(chat.chat.messages).toEqual(incoming);
    unmount();
  });

  it("cf_agent_message_updated replaces a message by id", async () => {
    const original: UIMessage = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "old" }],
    };
    const { chat, client, unmount } = mountChat({ initialMessages: [original] });

    const updated: UIMessage = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "new" }],
    };
    client.emitMessage({ type: "cf_agent_message_updated", message: updated });

    expect(chat.chat.messages[0]?.parts).toEqual([{ type: "text", text: "new" }]);
    unmount();
  });

  it("cf_agent_message_updated replaces by toolCallId when id does not match", async () => {
    const original: UIMessage = {
      id: "local-1",
      role: "assistant",
      parts: [
        {
          type: "tool-fetch",
          toolCallId: "tc-77",
          state: "input-available",
          input: {},
        } as unknown as UIMessage["parts"][number],
      ],
    };
    const { chat, client, unmount } = mountChat({ initialMessages: [original] });

    const updated: UIMessage = {
      id: "server-1",
      role: "assistant",
      parts: [
        {
          type: "tool-fetch",
          toolCallId: "tc-77",
          state: "output-available",
          input: {},
          output: { ok: true },
        } as unknown as UIMessage["parts"][number],
      ],
    };
    client.emitMessage({ type: "cf_agent_message_updated", message: updated });

    // Existing id is preserved; parts are replaced.
    expect(chat.chat.messages[0]?.id).toBe("local-1");
    expect((chat.chat.messages[0]?.parts[0] as { state: string }).state).toBe("output-available");
    unmount();
  });

  it("cf_agent_chat_clear clears local state", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
    });

    expect(chat.chat.messages).toHaveLength(2);
    client.emitMessage({ type: "cf_agent_chat_clear" });
    expect(chat.chat.messages).toEqual([]);
    unmount();
  });
});

// ── socket lifecycle ────────────────────────────────────────────

describe("useAgentChat — socket lifecycle", () => {
  it("forwards onOpen before triggering resume", async () => {
    const onOpen = vi.fn();
    const { client, unmount } = mountChat({ onOpen });

    client.emit("open", new Event("open"));
    await tick();

    expect(onOpen).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not auto-resume when resume: false", async () => {
    const onOpen = vi.fn();
    const { client, unmount } = mountChat({ onOpen, resume: false });

    client.emit("open", new Event("open"));
    await tick();
    await tick();

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeUndefined();
    unmount();
  });

  it("forwards onSocketError for connection errors", async () => {
    const onSocketError = vi.fn();
    const { client, unmount } = mountChat({ onSocketError });

    const event = new Event("error");
    client.emit("error", event);
    expect(onSocketError).toHaveBeenCalledWith(event);
    unmount();
  });

  it("closes the socket on scope dispose", async () => {
    const { client, unmount } = mountChat();
    expect(client.closed).toBe(false);
    unmount();
    await tick();
    expect(client.closed).toBe(true);
  });
});

// ── stop + tool continuation interaction ────────────────────────

describe("useAgentChat — stop / continuation", () => {
  // The AI SDK's `addToolOutput` updates an existing tool part on a message.
  // Without one, it errors. Seed an assistant message with a tool part so
  // the SDK has something to update.
  function seededWithToolCall(toolCallId = "tc-1"): UIMessage[] {
    return [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-echo",
            toolCallId,
            state: "input-available",
            input: { x: 1 },
          } as unknown as UIMessage["parts"][number],
        ],
      },
    ];
  }

  it("addToolOutput auto-continue triggers a stream resume request", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: seededWithToolCall() });

    await chat.addToolOutput({ tool: "echo", toolCallId: "tc-1", output: "hi" });
    // chat.resumeStream is async; flush microtasks
    await tick();
    await tick();
    await tick();

    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeDefined();
    unmount();
  });

  it("output-error skips auto-continue (no resume request)", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: seededWithToolCall() });

    await chat.addToolOutput({
      tool: "echo",
      toolCallId: "tc-1",
      state: "output-error",
      errorText: "boom",
    });
    await tick();
    await tick();

    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeUndefined();
    unmount();
  });

  it("autoContinueAfterToolResult: false skips auto-continue", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: seededWithToolCall(),
      autoContinueAfterToolResult: false,
    });

    await chat.addToolOutput({ tool: "echo", toolCallId: "tc-1", output: "hi" });
    await tick();
    await tick();

    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeUndefined();
    unmount();
  });

  it("stop() during an active tool continuation completes without throwing", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: seededWithToolCall() });

    await chat.addToolOutput({ tool: "echo", toolCallId: "tc-1", output: "hi" });
    await tick();
    await tick();
    await tick();
    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeDefined();

    await expect(chat.stop()).resolves.toBeUndefined();
    unmount();
  });
});

// ── tool approval continuation ──────────────────────────────────

describe("useAgentChat — tool approval continuation", () => {
  function seededWithApprovalPart(approvalId: string, toolCallId = "tc-approve"): UIMessage[] {
    return [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-approve",
            toolCallId,
            approval: { id: approvalId, kind: "approve" },
          } as unknown as UIMessage["parts"][number],
        ],
      },
    ];
  }

  it("addToolApprovalResponse triggers a stream resume request after the approval", async () => {
    const approvalId = "ap-1";
    const { chat, client, unmount } = mountChat({
      initialMessages: seededWithApprovalPart(approvalId),
    });

    await chat.addToolApprovalResponse({ id: approvalId, approved: true });
    await tick();
    await tick();
    await tick();

    expect(client.lastSentOfType("cf_agent_tool_approval")).toBeDefined();
    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeDefined();
    unmount();
  });

  it("does not trigger a continuation when the approval id has no matching tool call", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { chat, client, unmount } = mountChat();

    await chat.addToolApprovalResponse({ id: "missing", approved: true });
    await tick();
    await tick();

    expect(client.lastSentOfType("cf_agent_stream_resume_request")).toBeUndefined();
    warn.mockRestore();
    unmount();
  });
});

// ── stream resume handshake forwarding ──────────────────────────

describe("useAgentChat — stream resume handshake forwarding", () => {
  async function waitForResumeRequest(client: MockClientLike): Promise<void> {
    for (let i = 0; i < 8; i++) {
      if (client.lastSentOfType("cf_agent_stream_resume_request")) {
        return;
      }
      await tick();
    }
    throw new Error("cf_agent_stream_resume_request was not sent within 8 ticks");
  }

  it("cf_agent_stream_resuming with a pending transport resume sends the ack", async () => {
    const { client, unmount } = mountChat({ onError: () => {} });

    // Default `resume: true` → on socket open the chat triggers transport resume.
    client.emit("open", new Event("open"));
    await waitForResumeRequest(client);

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-99" });

    const ack = client.lastSentOfType<{ id: string }>("cf_agent_stream_resume_ack");
    expect(ack?.id).toBe("stream-99");
    unmount();
  });

  it("cf_agent_stream_resume_none with a pending transport resume completes without an ack", async () => {
    const { client, unmount } = mountChat({ onError: () => {} });

    client.emit("open", new Event("open"));
    await waitForResumeRequest(client);

    client.emitMessage({ type: "cf_agent_stream_resume_none" });
    await tick();
    await tick();

    expect(client.lastSentOfType("cf_agent_stream_resume_ack")).toBeUndefined();
    unmount();
  });
});

// ── server-initiated stream (broadcast / resume-fallback) ───────

describe("useAgentChat — server-initiated stream", () => {
  function emitTextStream(
    client: MockClientLike,
    streamId: string,
    text: string,
    opts: { partId?: string; done?: boolean } = {},
  ): void {
    const partId = opts.partId ?? "p1";
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: streamId,
      body: JSON.stringify({ type: "text-start", id: partId }),
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: streamId,
      body: JSON.stringify({ type: "text-delta", id: partId, delta: text }),
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: streamId,
      body: JSON.stringify({ type: "text-end", id: partId }),
    });
    if (opts.done !== false) {
      client.emitMessage({ type: "cf_agent_use_chat_response", id: streamId, done: true });
    }
  }

  it("cf_agent_stream_resuming for an unknown id acks via the broadcast path", () => {
    const { client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-99" });

    const ack = client.lastSentOfType<{ id: string }>("cf_agent_stream_resume_ack");
    expect(ack?.id).toBe("stream-99");
    unmount();
  });

  it("processes server-broadcast text chunks into chat.messages", () => {
    const { chat, client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-99" });
    emitTextStream(client, "stream-99", "Hi there");

    expect(chat.chat.messages.length).toBeGreaterThanOrEqual(1);
    const last = chat.chat.messages.at(-1);
    expect(last?.role).toBe("assistant");
    unmount();
  });

  it("keeps a streaming assistant the broadcast also carries", () => {
    const tail = assistantMessage("streaming…", "a-active");
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi", "u1"), tail],
    });

    // Put streamState non-idle by announcing a new server stream.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-99" });

    // The broadcast holds the same assistant, as storage knows it: half-written.
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("hi", "u1"), assistantMessage("stream", "a-active")],
    });

    // The live copy wins for that id — it is the one with the newer bytes.
    expect(chat.chat.messages.at(-1)).toEqual(tail);
    unmount();
  });

  it("drops a streaming assistant the broadcast cannot account for", () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi", "u1"), assistantMessage("streaming…", "a-active")],
    });

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-99" });

    // Nothing in the broadcast matches the tail, by id or by tool call. Keeping it would put the
    // same turn on screen twice — once as storage knows it, once as this client minted it.
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("hi", "u1")],
    });

    expect(chat.chat.messages).toEqual([userMessage("hi", "u1")]);
    unmount();
  });

  it("clearHistory mid-broadcast resets active-stream protection", () => {
    const { chat, client, unmount } = mountChat();

    // Enter active broadcast state.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-99" });

    // clearHistory resets streamState back to idle.
    chat.clearHistory();

    // Subsequent broadcast replaces local state cleanly (no preservation logic).
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("after-clear", "u-new")],
    });

    expect(chat.chat.messages).toHaveLength(1);
    expect(chat.chat.messages[0]?.id).toBe("u-new");
    unmount();
  });

  it("done: true on an orphaned server stream does not throw", () => {
    const { client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-orphan" });
    expect(() =>
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "stream-orphan", done: true }),
    ).not.toThrow();
    unmount();
  });

  it("live chunks continue updating chat.messages after replayComplete", () => {
    const { chat, client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream-r" });

    // Replay phase
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "stream-r",
      body: JSON.stringify({ type: "text-start", id: "p1" }),
      replay: true,
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "stream-r",
      body: JSON.stringify({ type: "text-delta", id: "p1", delta: "replayed" }),
      replay: true,
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "stream-r",
      replayComplete: true,
    });
    const lengthAfterReplay = chat.chat.messages.length;

    // Live phase: a follow-up delta should still land.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "stream-r",
      body: JSON.stringify({ type: "text-delta", id: "p1", delta: "+live" }),
    });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "stream-r", done: true });

    expect(chat.chat.messages.length).toBe(lengthAfterReplay);
    expect(chat.chat.messages.at(-1)?.role).toBe("assistant");
    unmount();
  });
});

// ── client-stream interaction ───────────────────────────────────

describe("useAgentChat — client-stream interaction", () => {
  async function waitForChatRequest(client: MockClientLike): Promise<{ id: string }> {
    for (let i = 0; i < 8; i++) {
      const req = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request");
      if (req) {
        return req;
      }
      await tick();
    }
    throw new Error("cf_agent_use_chat_request was not sent within 8 ticks");
  }

  it("preserveActiveStreamMessages keeps the streaming assistant when a server broadcast arrives mid-stream", async () => {
    const { chat, client, unmount } = mountChat({ onError: () => {} });

    void chat.chat.sendMessage({ text: "hi" });
    const req = await waitForChatRequest(client);

    // Begin streaming an assistant response.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: req.id,
      body: JSON.stringify({ type: "text-start", id: "p1" }),
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: req.id,
      body: JSON.stringify({ type: "text-delta", id: "p1", delta: "streaming" }),
    });
    await tick();

    const streamingAssistantId = chat.chat.messages.at(-1)?.id;

    // The broadcast arrives mid-stream carrying the same assistant, as storage has it so far.
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("hi", "u1"), assistantMessage("", streamingAssistantId)],
    });

    // The bytes already on screen are kept for that message: the broadcast is behind the stream.
    expect(chat.chat.messages.at(-1)?.id).toBe(streamingAssistantId);
    expect(JSON.stringify(chat.chat.messages.at(-1)?.parts)).toContain("streaming");

    unmount();
  });

  it("fires onToolCall for a call a client stream painted, once the turn settles", async () => {
    const calls: Array<{ toolCallId: string; toolName: string }> = [];
    const { chat, client, unmount } = mountChat({
      onToolCall: ({ toolCall }) => {
        calls.push({ toolCallId: toolCall.toolCallId, toolName: toolCall.toolName });
      },
      onError: () => {},
    });

    void chat.chat.sendMessage({ text: "use tool" });
    const req = await waitForChatRequest(client);

    // Emit a tool-input-available chunk through the client stream.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: req.id,
      body: JSON.stringify({
        type: "tool-input-available",
        toolCallId: "tc-fire",
        toolName: "echo",
        input: { x: 1 },
      }),
    });
    // The call is dispatched off the rendered transcript, which is read once the turn is no
    // longer streaming — the same point React's hook dispatches from.
    client.emitMessage({ type: "cf_agent_use_chat_response", id: req.id, body: "", done: true });
    // Drain microtasks for the watcher to run.
    for (let i = 0; i < 8; i++) {
      if (calls.length > 0) {
        break;
      }
      await tick();
    }

    expect(calls).toEqual([{ toolCallId: "tc-fire", toolName: "echo" }]);
    unmount();
  });
});

// ── stream resumption — partial hydration rebuild ───────────────

describe("useAgentChat — stream resumption / partial hydration", () => {
  it("rebuilds a partially hydrated assistant during resume instead of adding a second text part", async () => {
    const initialMessages: UIMessage[] = [
      { id: "user-1", role: "user", parts: [{ type: "text", text: "tell me a long story" }] },
      { id: "assistant-1", role: "assistant", parts: [{ type: "text", text: "Once upon" }] },
    ];
    const { chat, client, unmount } = mountChat({ initialMessages });

    expect(chat.chat.messages).toHaveLength(2);

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "req-partial" });
    // The hydrated assistant must remain visible until a matching replay start arrives.
    expect(chat.chat.messages).toHaveLength(2);

    // Replay phase — a `start` chunk pinning to the existing assistant id, then
    // text-start / text-delta / replayComplete. broadcastTransition should
    // merge into assistant-1, not create a duplicate.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-partial",
      body: JSON.stringify({ type: "start", messageId: "assistant-1" }),
      replay: true,
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-partial",
      body: JSON.stringify({ type: "text-start", id: "t1" }),
      replay: true,
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-partial",
      body: JSON.stringify({ type: "text-delta", id: "t1", delta: "Once upon" }),
      replay: true,
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-partial",
      body: "",
      replay: true,
      replayComplete: true,
    });
    await tick();

    expect(chat.chat.messages).toHaveLength(2);
    const assistant = chat.chat.messages.find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();
    const textParts = assistant!.parts.filter((p) => p.type === "text") as Array<{ text: string }>;
    expect(textParts).toHaveLength(1);
    expect(textParts[0]!.text).toBe("Once upon");

    // Live delta after replayComplete continues into the same part.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-partial",
      body: JSON.stringify({ type: "text-delta", id: "t1", delta: " a time" }),
    });
    await tick();

    const assistantAfter = chat.chat.messages.find((m) => m.role === "assistant")!;
    const textPartsAfter = assistantAfter.parts.filter((p) => p.type === "text") as Array<{ text: string }>;
    expect(textPartsAfter).toHaveLength(1);
    expect(textPartsAfter[0]!.text).toBe("Once upon a time");

    unmount();
  });
});

// ── tool approval continuations (broadcast id remap) ────────────

describe("useAgentChat — tool approval continuations", () => {
  function approvalRespondedMessages(): UIMessage[] {
    return [
      {
        id: "assistant-local",
        role: "assistant",
        parts: [
          {
            type: "tool-dangerousAction",
            toolCallId: "tc-approval-1",
            state: "approval-responded",
            input: { action: "delete" },
            approval: { id: "approval-req-1", approved: true },
          } as unknown as UIMessage["parts"][number],
        ],
      },
    ];
  }

  it("keeps the existing assistant id for continuation start chunks", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: approvalRespondedMessages() });

    expect(chat.chat.messages.filter((m) => m.role === "assistant")).toHaveLength(1);

    // An unnamed continuation adopts the local assistant even if its start chunk names another.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-continuation-start",
      continuation: true,
      body: JSON.stringify({ type: "start", messageId: "assistant-stream" }),
    });
    await tick();

    const assistants = chat.chat.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.id).toBe("assistant-local");

    const toolParts = assistants[0]!.parts.filter(
      (p) => "toolCallId" in p && (p as { toolCallId: string }).toolCallId === "tc-approval-1",
    );
    expect(toolParts).toHaveLength(1);
    unmount();
  });

  it("keeps merging continuations when broadcasts replace assistant ids mid-stream", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: approvalRespondedMessages() });

    // Continuation start + text-start with one streamId.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-continuation-remap",
      continuation: true,
      body: JSON.stringify({ type: "start", messageId: "assistant-stream" }),
    });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-continuation-remap",
      continuation: true,
      body: JSON.stringify({ type: "text-start", id: "text-1" }),
    });
    await tick();

    // Server broadcast replaces the assistant id mid-stream.
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [
        {
          id: "assistant-server",
          role: "assistant",
          parts: [
            {
              type: "tool-dangerousAction",
              toolCallId: "tc-approval-1",
              state: "approval-responded",
              input: { action: "delete" },
              approval: { id: "approval-req-1", approved: true },
            } as unknown as UIMessage["parts"][number],
          ],
        },
      ],
    });

    // Continuation delta arrives after the broadcast.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "req-continuation-remap",
      continuation: true,
      body: JSON.stringify({ type: "text-delta", id: "text-1", delta: "done" }),
    });
    await tick();

    const assistants = chat.chat.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.id).toBe("assistant-server");

    const toolParts = assistants[0]!.parts.filter(
      (p) => "toolCallId" in p && (p as { toolCallId: string }).toolCallId === "tc-approval-1",
    );
    expect(toolParts).toHaveLength(1);

    const textPart = assistants[0]!.parts.find((p) => p.type === "text") as { text?: string } | undefined;
    expect(textPart?.text).toBe("done");
    unmount();
  });
});

// ── resume fallback dedupe (0.8.5) ──────────────────────────────

describe("useAgentChat — resume fallback dedupe", () => {
  it("fallback-acks a repeated resuming offer for the same id at most once per socket", () => {
    const { client, unmount } = mountChat();

    // Server announces the same resume offer twice (onConnect + resume-request handler).
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "dup-1" });
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "dup-1" });

    const acks = client
      .sent<{ type: string; id: string }>()
      .filter((m) => m.type === "cf_agent_stream_resume_ack" && m.id === "dup-1");
    expect(acks).toHaveLength(1);
    unmount();
  });

  it("acks again after the socket closes — a new connection needs a fresh replay", () => {
    const { client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "dup-2" });
    client.emit("close", new CloseEvent("close"));
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "dup-2" });

    const acks = client
      .sent<{ type: string; id: string }>()
      .filter((m) => m.type === "cf_agent_stream_resume_ack" && m.id === "dup-2");
    expect(acks).toHaveLength(2);
    unmount();
  });

  it("continues the last assistant when a resumed stream turns out to be a continuation", () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("Summarise it", "u1"), assistantMessage("Reading the pages.", "a-kept")],
    });

    // Offered before any chunk is stored: the ACK replays nothing but the control frame that
    // ends the replay, and the stream goes on live — a continuation's `start` first, whose
    // message id the server strips.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "rerun",
      body: "",
      replay: true,
      replayComplete: true,
      continuation: true,
    });
    for (const chunk of [
      { type: "start" },
      { type: "text-start", id: "t2" },
      { type: "text-delta", id: "t2", delta: "Done reading." },
      { type: "text-end", id: "t2" },
    ]) {
      client.emitMessage({
        type: "cf_agent_use_chat_response",
        id: "rerun",
        continuation: true,
        body: JSON.stringify(chunk),
      });
    }

    const assistants = chat.chat.messages.filter((m) => m.role === "assistant");
    expect(assistants.map((m) => m.id)).toEqual(["a-kept"]);
    expect(assistants[0]!.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).toEqual([
      "Reading the pages.",
      "Done reading.",
    ]);
    unmount();
  });
});

// ── reconnect resume serialization (#1837) ──────────────────────
//
// Upstream agents 0.17.2 (#1837): the AI SDK's Chat.makeRequest shares one mutable
// activeResponse with no concurrency guard, so overlapping resume re-probes during a
// reconnect storm crash the first resume's finalizer. The open handler must serialize
// resumes — never issue a second resumeStream() while one is still in flight — and
// reopen the gate once the in-flight resume settles.

describe("useAgentChat — reconnect resume serialization (#1837)", () => {
  it("suppresses a second resume re-probe while one is in flight, then resumes again after it settles", async () => {
    const { chat, client, unmount } = mountChat({ onError: () => {} });

    // Keep the first re-probe pending so the in-flight gate stays closed, and observe
    // how many resumeStream() calls the open handler issues.
    let settleResume!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      settleResume = resolve;
    });
    const resumeStream = vi.spyOn(chat.chat, "resumeStream").mockImplementation(() => inFlight);

    // Reconnect storm: two socket opens in succession while the first resume is pending.
    client.emit("open", new Event("open"));
    client.emit("open", new Event("open"));

    // Only the first open re-probes; the second is suppressed by the in-flight gate.
    expect(resumeStream).toHaveBeenCalledTimes(1);

    // Once the in-flight resume settles, the gate reopens and a later open resumes again.
    settleResume();
    await tick();
    client.emit("open", new Event("open"));
    expect(resumeStream).toHaveBeenCalledTimes(2);

    resumeStream.mockRestore();
    unmount();
  });
});

// ── isRecovering (0.8.0) ────────────────────────────────────────

describe("useAgentChat — isRecovering", () => {
  it("sets isRecovering from cf_agent_chat_recovering and is NOT cleared by a message sync", () => {
    const { chat, client, unmount } = mountChat();
    expect(chat.isRecovering.value).toBe(false);

    client.emitMessage({ type: "cf_agent_chat_recovering", recovering: true });
    expect(chat.isRecovering.value).toBe(true);

    // A connect-time full-message sync must NOT clear the recovery hint — otherwise the
    // 0.9.0 replay-on-connect indicator would vanish the moment messages sync.
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [userMessage("hi")] });
    expect(chat.isRecovering.value).toBe(true);

    client.emitMessage({ type: "cf_agent_chat_recovering", recovering: false });
    expect(chat.isRecovering.value).toBe(false);
    unmount();
  });

  it("clears isRecovering when a recovered turn starts streaming (resume ack)", () => {
    const { chat, client, unmount } = mountChat();
    client.emitMessage({ type: "cf_agent_chat_recovering", recovering: true });
    expect(chat.isRecovering.value).toBe(true);

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rec-stream" });
    expect(chat.isRecovering.value).toBe(false);
    unmount();
  });

  it("clears isRecovering on chat clear", () => {
    const { chat, client, unmount } = mountChat();
    client.emitMessage({ type: "cf_agent_chat_recovering", recovering: true });
    client.emitMessage({ type: "cf_agent_chat_clear" });
    expect(chat.isRecovering.value).toBe(false);
    unmount();
  });
});

// ── connectionError (0.9.0) ─────────────────────────────────────

describe("useAgentChat — connectionError", () => {
  it("surfaces a terminal connection error and clears it on reconnect", async () => {
    const { chat, client, unmount } = mountChat();
    expect(chat.connectionError.value).toBeNull();

    // AgentClient invokes onConnectionError on a terminal close; the hook composes one
    // into the client options to mirror it into the reactive ref.
    const opts = client.options as { onConnectionError?: (e: unknown) => void };
    const err = new Error("terminal");
    opts.onConnectionError?.(err);
    expect(chat.connectionError.value).toBe(err);

    client.emit("open", new Event("open"));
    await tick();
    expect(chat.connectionError.value).toBeNull();
    unmount();
  });
});

// ── stop cancels the server turn (0.7.0 explicit-cancel semantics) ──

describe("useAgentChat — stop cancels the server turn", () => {
  it("explicit stop() cancels an observed (resume-fallback) server turn", async () => {
    const { chat, client, unmount } = mountChat();

    // A broadcast/fallback resuming makes the turn observable + cancellable.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "obs-turn" });
    expect(client.lastSentOfType<{ id: string }>("cf_agent_stream_resume_ack")?.id).toBe("obs-turn");

    await chat.stop();

    expect(client.lastSentOfType<{ id: string }>("cf_agent_chat_request_cancel")?.id).toBe("obs-turn");
    unmount();
  });

  it("cancels a turn this tab only watched another tab start", async () => {
    const { chat, client, unmount } = mountChat();

    // No resuming announcement: the turn simply arrives as chunks, which is all a tab that was
    // already connected when another one sent the question ever sees of it.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "other-tab-turn",
      body: JSON.stringify({ type: "start" }),
    });
    await tick();

    await chat.stop();

    expect(client.lastSentOfType<{ id: string }>("cf_agent_chat_request_cancel")?.id).toBe("other-tab-turn");
    unmount();
  });
});

// ── stream-pending forwarding (0.9.0) ───────────────────────────

describe("useAgentChat — stream pending forwarding", () => {
  it("forwards cf_agent_stream_pending to the transport", () => {
    const spy = vi.spyOn(WebSocketChatTransport.prototype, "handleStreamPending");
    const { client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_pending" });

    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    unmount();
  });
});

// ── client-side tool dispatch, off the rendered transcript ───────

describe("useAgentChat — dispatching client-side tool calls", () => {
  const toolCallChunk = (toolCallId: string) =>
    JSON.stringify({ type: "tool-input-available", toolCallId, toolName: "echo", input: { x: 1 } });

  /** A turn the server owns, from its announcement to its last chunk. */
  function observeTurn(client: MockSocket, streamId: string, toolCallId?: string) {
    client.emitMessage({ type: "cf_agent_stream_resuming", id: streamId });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: streamId, body: JSON.stringify({ type: "start" }) });
    if (toolCallId) {
      client.emitMessage({ type: "cf_agent_use_chat_response", id: streamId, body: toolCallChunk(toolCallId) });
    }
    client.emitMessage({ type: "cf_agent_use_chat_response", id: streamId, body: "", done: true });
  }

  it("runs a call painted by a turn this client only observed", async () => {
    const calls: string[] = [];
    const { chat, client, unmount } = mountChat({
      onToolCall: ({ toolCall }) => {
        calls.push(toolCall.toolCallId);
      },
    });

    observeTurn(client, "obs-1", "tc-1");
    await tick();

    expect(calls).toEqual(["tc-1"]);
    expect(chat.chat.messages).toHaveLength(1);
    unmount();
  });

  it("runs both calls of a page that saw two turns", async () => {
    const calls: string[] = [];
    const { client, unmount } = mountChat({
      onToolCall: ({ toolCall }) => {
        calls.push(toolCall.toolCallId);
      },
    });

    observeTurn(client, "obs-a", "tc-a");
    await tick();
    observeTurn(client, "obs-b", "tc-b");
    await tick();

    expect(calls).toEqual(["tc-a", "tc-b"]);
    unmount();
  });

  it("runs a call once however many times the transcript is re-sent", async () => {
    const calls: string[] = [];
    const { chat, client, unmount } = mountChat({
      onToolCall: ({ toolCall }) => {
        calls.push(toolCall.toolCallId);
      },
    });

    observeTurn(client, "obs-1", "tc-1");
    await tick();

    client.emitMessage({ type: "cf_agent_chat_messages", messages: chat.chat.messages });
    await tick();

    expect(calls).toEqual(["tc-1"]);
    unmount();
  });
});

// ── the continuation race (announced before the launch) ─────────

describe("useAgentChat — a continuation the server announces early", () => {
  const APPROVAL = "approval-1";

  const awaitingApproval = (approvalId = APPROVAL, toolCallId = "tc-approve"): UIMessage => ({
    id: `a-${toolCallId}`,
    role: "assistant",
    parts: [
      {
        type: "tool-echo",
        toolCallId,
        state: "approval-requested",
        input: { x: 1 },
        approval: { id: approvalId },
      },
    ],
  });

  it("observes the server's turn instead of launching a second one for it", async () => {
    const calls: string[] = [];
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi"), awaitingApproval()],
      onToolCall: ({ toolCall }) => {
        calls.push(toolCall.toolCallId);
      },
    });

    await chat.addToolApprovalResponse({ id: APPROVAL, approved: true });

    // The announcement beats this client's scheduled launch, which is the race itself: the
    // continuation is armed, and nothing is awaiting a resume yet.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "cont-1" });
    await tick();

    expect(client.sent().filter((frame) => frame.type === "cf_agent_stream_resume_request")).toHaveLength(0);
    expect(client.lastSentOfType<{ id: string }>("cf_agent_stream_resume_ack")?.id).toBe("cont-1");

    // The server then streams the continuation of the same assistant message.
    const chunk = (body: unknown) =>
      client.emitMessage({
        type: "cf_agent_use_chat_response",
        id: "cont-1",
        body: JSON.stringify(body),
        continuation: true,
      });
    chunk({ type: "start", messageId: "a-tc-approve" });
    chunk({ type: "tool-input-available", toolCallId: "tc-after", toolName: "echo", input: {} });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "cont-1", body: "", done: true, continuation: true });
    await tick();

    expect(chat.chat.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(calls).toEqual(["tc-after"]);
    unmount();
  });

  it("finds out how the observed turn ended when the socket carrying it is replaced", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: [userMessage("hi"), awaitingApproval()] });

    await chat.addToolApprovalResponse({ id: APPROVAL, approved: true });
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "cont-1" });
    await tick();

    // The frame that would have ended the observed turn dies with the socket.
    client.emit("close", new Event("close"));
    client.emit("open", new Event("open"));
    await tick();

    const probe = client.lastSentOfType<{ probeId?: string }>("cf_agent_stream_resume_request");

    expect(probe).toBeDefined();

    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await tick();

    // With the observed continuation forgotten, the next tool answer may arm one of its own; while
    // it was stuck the page could never auto-continue again.
    chat.chat.messages = [userMessage("hi"), awaitingApproval("approval-2", "tc-later")];
    await chat.addToolApprovalResponse({ id: "approval-2", approved: true });
    await tick();

    expect(client.sent().filter((frame) => frame.type === "cf_agent_stream_resume_request").length).toBeGreaterThan(1);
    unmount();
  });
});

// ── message preservation and minted ids ─────────────────────────

describe("useAgentChat — a full sync arriving mid-stream", () => {
  it("keeps the server's transcript rather than appending an unmatchable tail", async () => {
    const { chat, client, unmount } = mountChat();

    // A turn this client only observes, rendered under an id it minted for itself.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "obs-1" });
    const chunk = (body: unknown) =>
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "obs-1", body: JSON.stringify(body) });
    chunk({ type: "start" });
    chunk({ type: "text-start", id: "t1" });
    chunk({ type: "text-delta", id: "t1", delta: "half a" });
    await tick();

    // The server's own copy of the same turn, under the id storage knows it by: the minted tail
    // matches nothing in it, and keeping both puts one turn on screen twice.
    const stored: UIMessage = { id: "a-stored", role: "assistant", parts: [{ type: "text", text: "half an answer" }] };
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [stored] });
    await tick();

    expect(chat.chat.messages).toEqual([stored]);
    unmount();
  });
});

describe("useAgentChat — minting a message id", () => {
  it("falls back to random bytes rather than Math.random", async () => {
    const realCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => realCrypto.getRandomValues(bytes) });

    const { chat, client, unmount } = mountChat();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "obs-1" });
    const chunk = (body: unknown) =>
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "obs-1", body: JSON.stringify(body) });
    chunk({ type: "start" });
    chunk({ type: "text-start", id: "t1" });
    chunk({ type: "text-delta", id: "t1", delta: "hi" });
    await tick();

    expect(chat.chat.messages.at(-1)?.id).toMatch(/^[\da-f]{32}$/);
    vi.unstubAllGlobals();
    unmount();
  });
});

// ── the four options an application wires ───────────────────────

describe("useAgentChat — onFrame", () => {
  it("sees every frame before the protocol does, and consumes the ones it claims", async () => {
    const seen: string[] = [];
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi")],
      onFrame: (frame) => {
        const type = (frame as { type?: string }).type;
        if (type) {
          seen.push(type);
        }
        return type === "app_own_frame";
      },
    });

    client.emitMessage({ type: "app_own_frame", payload: { anything: true } });
    client.emitMessage({ type: "cf_agent_chat_clear" });
    await tick();

    expect(seen).toEqual(["app_own_frame", "cf_agent_chat_clear"]);
    // The frame it did not claim still reached the protocol handling.
    expect(chat.chat.messages).toEqual([]);
    unmount();
  });
});

describe("useAgentChat — mergeMessages", () => {
  it("is asked how a reconnect's read joins what is on screen", async () => {
    const stored = [userMessage("hi"), assistantMessage("stored answer", "a-stored")];
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(stored)));
    vi.stubGlobal("fetch", fetchMock);

    const merge = vi.fn((_onScreen: UIMessage[], read: UIMessage[]) => read);
    const { chat, client, unmount } = mountChat({ initialMessages: [userMessage("hi")], mergeMessages: merge });

    // A close followed by an open is what makes the socket a replacement, which owes the
    // transcript a read: nothing pushes a snapshot on connect.
    client.emit("close", new CloseEvent("close"));
    client.emit("open", new Event("open"));
    for (let i = 0; i < 8 && merge.mock.calls.length === 0; i++) {
      await tick();
    }

    expect(merge).toHaveBeenCalledTimes(1);
    expect(chat.chat.messages).toEqual(stored);
    vi.unstubAllGlobals();
    unmount();
  });
});

describe("useAgentChat — resyncOnReconnect", () => {
  const getMessagesUrl = "http://localhost:9999/agents/test-agent/test/get-messages";
  const stored = [userMessage("hi"), assistantMessage("stored answer", "a-stored")];

  /** Answers every `get-messages` read with `stored`, and returns the URLs read so far. */
  function stubGetMessages(): () => string[] {
    const fetchMock = vi.fn((_url: string) => Promise.resolve(new Response(JSON.stringify(stored))));
    vi.stubGlobal("fetch", fetchMock);
    return () => fetchMock.mock.calls.map(([url]) => url);
  }

  async function settle(done: () => boolean = () => false) {
    for (let i = 0; i < 8 && !done(); i++) {
      await tick();
    }
  }

  it("re-reads get-messages on a replacement socket by default", async () => {
    const readUrls = stubGetMessages();
    const { chat, client, unmount } = mountChat({ initialMessages: [userMessage("hi")], resume: false });

    client.emit("open", new Event("open"));
    await settle();
    expect(readUrls()).toEqual([]);

    client.emit("close", new CloseEvent("close"));
    client.emit("open", new Event("open"));
    await settle(() => chat.chat.messages.length === stored.length);

    expect(readUrls()).toEqual([getMessagesUrl]);
    expect(chat.chat.messages).toEqual(stored);
    vi.unstubAllGlobals();
    unmount();
  });

  it("reads nothing on a replacement socket when false, and merges the transcript the server pushes", async () => {
    const readUrls = stubGetMessages();
    const merge = vi.fn((_onScreen: UIMessage[], pushedTranscript: UIMessage[]) => pushedTranscript);
    const { chat, client, unmount } = mountChat({ resyncOnReconnect: false, mergeMessages: merge, resume: false });

    // The first open is not a reconnect, so its seed still reads.
    client.emit("open", new Event("open"));
    await settle(() => chat.chat.messages.length > 0);
    expect(readUrls()).toEqual([getMessagesUrl]);
    expect(chat.chat.messages).toEqual(stored);

    const pushed = [...stored, userMessage("asked elsewhere", "u2"), assistantMessage("answered", "a2")];
    client.emit("close", new CloseEvent("close"));
    client.emit("open", new Event("open"));
    client.emitMessage({ type: "cf_agent_chat_messages", messages: pushed });
    await settle();

    expect(readUrls()).toEqual([getMessagesUrl]);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge.mock.calls[0]?.[1]).toEqual(pushed);
    expect(chat.chat.messages).toEqual(pushed);
    vi.unstubAllGlobals();
    unmount();
  });
});

describe("useAgentChat — sendOnlyNewMessages", () => {
  interface SentRequest {
    id: string;
    raw: string;
    body: { messages: UIMessage[]; trigger: string; afterMessageId?: string };
  }

  /** The `count`-th chat request this client sent, once the transport has flushed it. */
  async function nthRequest(client: MockClientLike, count: number): Promise<SentRequest> {
    for (let i = 0; i < 10; i++) {
      const request = client
        .sent<{ type: string; id: string; init: { body: string } }>()
        .filter((frame) => frame.type === "cf_agent_use_chat_request")[count - 1];
      if (request) {
        return { id: request.id, raw: request.init.body, body: JSON.parse(request.init.body) as SentRequest["body"] };
      }
      await tick();
    }
    throw new Error(`chat request ${count} was not sent within 10 ticks`);
  }

  const ids = (messages: UIMessage[]) => messages.map((message) => message.id);

  it("sends exactly 0.3.0's body when off", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
      body: { tenant: "acme" },
      onError: () => {},
    });

    void chat.chat.sendMessage({ id: "u2", role: "user", parts: [{ type: "text", text: "next" }] });
    const request = await nthRequest(client, 1);

    expect(request.raw).toBe(
      '{"messages":[' +
        '{"id":"u1","role":"user","parts":[{"type":"text","text":"hi"}]},' +
        '{"id":"a1","role":"assistant","parts":[{"type":"text","text":"hello"}]},' +
        '{"id":"u2","role":"user","parts":[{"type":"text","text":"next"}]}' +
        '],"trigger":"submit-message","tenant":"acme"}',
    );
    unmount();
  });

  /** A reply the server streams and persists, one frame per task as a socket delivers them. */
  async function streamReply(client: MockClientLike, requestId: string, messageId: string) {
    const chunks = [
      { type: "start", messageId },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "answer" },
      { type: "text-end", id: "t" },
    ];
    for (const chunk of chunks) {
      client.emitMessage({ type: "cf_agent_use_chat_response", id: requestId, body: JSON.stringify(chunk) });
      await tick();
    }
    client.emitMessage({ type: "cf_agent_use_chat_response", id: requestId, body: "", done: true });
    await tick();
  }

  it("sends only the new message after the history read, anchored on its last message", async () => {
    const stored = [userMessage("hi"), assistantMessage("hello")];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(stored))));
    const { chat, client, unmount } = mountChat({ sendOnlyNewMessages: true, resume: false, onError: () => {} });

    client.emit("open", new Event("open"));
    for (let i = 0; i < 8 && !chat.initialMessagesLoaded.value; i++) {
      await tick();
    }

    void chat.chat.sendMessage({ id: "u2", role: "user", parts: [{ type: "text", text: "next" }] });
    const { body } = await nthRequest(client, 1);

    expect(ids(body.messages)).toEqual(["u2"]);
    expect(body.afterMessageId).toBe("a1");
    vi.unstubAllGlobals();
    unmount();
  });

  it("anchors on a broadcast's last message", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
      onError: () => {},
    });

    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [
        userMessage("hi"),
        assistantMessage("hello"),
        userMessage("from another tab", "u2"),
        assistantMessage("its answer", "a2"),
      ],
    });
    void chat.chat.sendMessage({ id: "u3", role: "user", parts: [{ type: "text", text: "next" }] });
    const { body } = await nthRequest(client, 1);

    expect(ids(body.messages)).toEqual(["u3"]);
    expect(body.afterMessageId).toBe("a2");
    unmount();
  });

  it("anchors on the reply its own send streamed, and so never resends the question behind it", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
      onError: () => {},
    });

    void chat.chat.sendMessage({ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] });
    const first = await nthRequest(client, 1);
    await streamReply(client, first.id, "a2");

    void chat.chat.sendMessage({ id: "u3", role: "user", parts: [{ type: "text", text: "third" }] });
    const { body } = await nthRequest(client, 2);

    expect(ids(first.body.messages)).toEqual(["u2"]);
    expect(ids(body.messages)).toEqual(["u3"]);
    expect(body.afterMessageId).toBe("a2");
    unmount();
  });

  it("carries the assistant message a tool result updated, anchored on the message before it", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      autoContinueAfterToolResult: false,
      initialMessages: [
        userMessage("hi"),
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: "tool-echo", toolCallId: "tc1", state: "input-available", input: { x: 1 } }],
        },
      ],
      onError: () => {},
    });

    await chat.addToolOutput({ tool: "echo", toolCallId: "tc1", output: { echoed: 1 } });
    void chat.chat.sendMessage();
    const { body } = await nthRequest(client, 1);

    expect(ids(body.messages)).toEqual(["a1"]);
    expect(body.messages[0]?.parts[0]).toMatchObject({ state: "output-available", output: { echoed: 1 } });
    expect(body.afterMessageId).toBe("u1");
    unmount();
  });

  it("carries an edited question and everything after it, anchored on the message before it", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [
        userMessage("hi"),
        assistantMessage("hello"),
        userMessage("second", "u2"),
        assistantMessage("its answer", "a2"),
      ],
      onError: () => {},
    });

    void chat.chat.sendMessage({ text: "second, edited", messageId: "u2" });
    const { body } = await nthRequest(client, 1);

    expect(ids(body.messages)).toEqual(["u2"]);
    expect(body.messages[0]?.parts).toEqual([{ type: "text", text: "second, edited" }]);
    expect(body.afterMessageId).toBe("a1");
    unmount();
  });

  it("carries an edit the server never stored on the next send, still as a rewrite", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [
        userMessage("hi"),
        assistantMessage("hello"),
        userMessage("second", "u2"),
        assistantMessage("its answer", "a2"),
      ],
      onError: () => {},
    });

    void chat.chat.sendMessage({ text: "second, edited", messageId: "u2" });
    const edit = await nthRequest(client, 1);
    client.emitMessage({ type: "cf_agent_use_chat_response", id: edit.id, body: "boom", done: true, error: true });
    await tick();

    void chat.chat.sendMessage({ id: "u3", role: "user", parts: [{ type: "text", text: "third" }] });
    const { body } = await nthRequest(client, 2);

    expect(ids(body.messages)).toEqual(["u2", "u3"]);
    expect(body.messages[0]?.parts).toEqual([{ type: "text", text: "second, edited" }]);
    expect(body.afterMessageId).toBe("a1");
    unmount();
  });

  it("never anchors on a reply stopped before its first part, so a later edit is carried", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
      onError: () => {},
    });

    void chat.chat.sendMessage({ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] });
    const stopped = await nthRequest(client, 1);
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: stopped.id,
      body: JSON.stringify({ type: "start", messageId: "a2" }),
    });
    await tick();
    await chat.stop();
    expect(chat.chat.messages.at(-1)).toMatchObject({ id: "a2", parts: [] });
    // `AIChatAgent` stores no reply without a part, and still ends the stopped turn with a clean `done`.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: stopped.id,
      body: "",
      done: true,
      outcome: "aborted",
    });
    await tick();

    void chat.chat.sendMessage({ id: "u3", role: "user", parts: [{ type: "text", text: "third" }] });
    const send = await nthRequest(client, 2);
    client.emitMessage({ type: "cf_agent_use_chat_response", id: send.id, body: "boom", done: true, error: true });
    await tick();

    void chat.chat.sendMessage({ text: "third, edited", messageId: "u3" });
    const edit = await nthRequest(client, 3);

    expect(send.body.afterMessageId).toBe("a1");
    expect(send.body.messages[0]?.id).toBe("u2");
    expect(edit.body.afterMessageId).toBe("a1");
    expect(edit.body.messages.at(-1)).toMatchObject({ id: "u3", parts: [{ type: "text", text: "third, edited" }] });
    unmount();
  });

  it("holds nothing for a reply whose error frame comes before the turn's `done`", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [userMessage("hi"), assistantMessage("hello")],
      onError: () => {},
    });

    void chat.chat.sendMessage({ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] });
    const failed = await nthRequest(client, 1);
    for (const chunk of [
      { type: "start", messageId: "a2" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "partial" },
    ]) {
      client.emitMessage({ type: "cf_agent_use_chat_response", id: failed.id, body: JSON.stringify(chunk) });
      await tick();
    }
    expect(chat.chat.messages.at(-1)?.id).toBe("a2");
    // The order `AIChatAgent` sends an error chunk in: an error frame, then a `done` without `error`.
    client.emitMessage({ type: "cf_agent_use_chat_response", id: failed.id, body: "boom", error: true });
    await tick();
    client.emitMessage({ type: "cf_agent_use_chat_response", id: failed.id, body: "", done: true, outcome: "error" });
    await tick();

    void chat.chat.sendMessage({ id: "u3", role: "user", parts: [{ type: "text", text: "third" }] });
    const { body } = await nthRequest(client, 2);

    expect(body.afterMessageId).toBe("a1");
    expect(body.messages[0]?.id).toBe("u2");
    unmount();
  });

  it("sends the full list for a regenerate", async () => {
    const { chat, client, unmount } = mountChat({
      sendOnlyNewMessages: true,
      initialMessages: [
        userMessage("hi"),
        assistantMessage("hello"),
        userMessage("second", "u2"),
        assistantMessage("its answer", "a2"),
      ],
      onError: () => {},
    });

    void chat.chat.regenerate();
    const { body } = await nthRequest(client, 1);

    expect(body.trigger).toBe("regenerate-message");
    expect(ids(body.messages)).toEqual(["u1", "a1", "u2"]);
    expect(body).not.toHaveProperty("afterMessageId");
    unmount();
  });

  it("sends the full list until the server is known to hold a message", async () => {
    const { chat, client, unmount } = mountChat({ sendOnlyNewMessages: true, onError: () => {} });

    void chat.chat.sendMessage({ id: "u1", role: "user", parts: [{ type: "text", text: "first" }] });
    const first = await nthRequest(client, 1);
    // The reply opens and then fails, so the server is not known to hold it.
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: first.id,
      body: JSON.stringify({ type: "start", messageId: "a1" }),
    });
    await tick();
    client.emitMessage({ type: "cf_agent_use_chat_response", id: first.id, body: "boom", done: true, error: true });
    await tick();

    void chat.chat.sendMessage({ id: "u2", role: "user", parts: [{ type: "text", text: "again" }] });
    const second = await nthRequest(client, 2);

    expect(ids(first.body.messages)).toEqual(["u1"]);
    expect(first.body).not.toHaveProperty("afterMessageId");
    expect(second.body.messages[0]?.id).toBe("u1");
    expect(second.body.messages.at(-1)?.id).toBe("u2");
    expect(second.body).not.toHaveProperty("afterMessageId");
    unmount();
  });
});

// ── a turn the server re-ran while this client's socket was away ──
//
// A deploy or an eviction ends a turn's stream mid-way, and the server runs the turn again under a
// new request id, continuing the assistant message it had already stored. Which arrives first — the
// re-run or this client's replacement socket — decides how the client learns of it, and the reply
// has to stay one message either way.

describe("useAgentChat — a turn re-run while the socket was away", () => {
  const researchCall = {
    type: "tool-research",
    toolCallId: "call-research",
    state: "output-available",
    input: { brief: "Find the filing" },
    output: { found: true },
  } as UIMessage["parts"][number];
  const progressReport = { type: "data-progress", id: "progress-1", data: { done: 1 } } as UIMessage["parts"][number];

  /** The reply as storage holds it after the steps the dead run committed. */
  const committedReply = (): UIMessage => ({
    id: "a-reply",
    role: "assistant",
    parts: [{ type: "text", text: "Starting.", state: "done" }, researchCall, progressReport],
  });

  function respond(client: MockClientLike, id: string, chunk: unknown, extra: Record<string, unknown> = {}) {
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id,
      body: JSON.stringify(chunk),
      continuation: true,
      ...extra,
    });
  }

  function endReplay(client: MockClientLike, id: string) {
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id,
      body: "",
      replay: true,
      replayComplete: true,
      continuation: true,
    });
  }

  function finish(client: MockClientLike, id: string) {
    respond(client, id, { type: "finish" });
    client.emitMessage({ type: "cf_agent_use_chat_response", id, body: "", done: true, continuation: true });
  }

  /** Opens the socket and waits for the resume probe that opening sends. */
  async function openAndProbe(client: MockClientLike): Promise<void> {
    const probes = () =>
      client.sent<{ type: string }>().filter((m) => m.type === "cf_agent_stream_resume_request").length;
    const before = probes();
    client.emit("open", new Event("open"));
    for (let i = 0; i < 8 && probes() === before; i++) {
      await tick();
    }
    expect(probes()).toBe(before + 1);
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await tick();
    }
  }

  const assistants = (chat: ReturnType<typeof useAgentChat>) =>
    chat.chat.messages.filter((m) => m.role === "assistant");
  const partTypes = (message: UIMessage | undefined) => message?.parts.map((part) => part.type) ?? [];
  const texts = (message: UIMessage | undefined) =>
    message?.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])) ?? [];

  describe("competing copies of one reply", () => {
    const complete = assistantMessage("Answer in full");
    const cases = ["sender", "observer"].flatMap(role => ["covers", "behind", "absent"].map(storage => ({
      role, storage, expected: storage === "covers" ? "Answer in full" : "Answer",
    })));

    async function partial(role: string, options: Partial<UseAgentChatOptions> = {}, tool = false) {
      const { chat, client, unmount } = mountChat({
        initialMessages: role === "sender" ? [] : [userMessage("Prepare a brief")],
        resyncOnReconnect: false, onError: () => {}, ...options,
      });
      const id = role === "sender" ? await sendAndRequest(chat, client) : "observed";
      const stream = (chunk: unknown, seq: number, replay = false) =>
        respond(client, id, chunk, { continuation: false, seq, replay });
      const start = (replay = false) => {
        stream({ type: "start", messageId: complete.id }, 0, replay);
        if (tool) {
          stream({ type: "tool-input-start", toolName: "read", toolCallId: "call" }, 1, replay);
          stream({ type: "tool-input-delta", toolCallId: "call", inputTextDelta: '{"page":' }, 2, replay);
        } else {
          stream({ type: "text-start", id: "text" }, 1, replay);
          stream({ type: "text-delta", id: "text", delta: "Answer" }, 2, replay);
        }
      };
      start();
      await settle();
      const questions = userTurn(chat);
      const rows = (storage: string) => storage === "absent" ? questions
        : [...questions, storage === "covers" ? complete : assistantMessage("Ans")];
      function snapshot(storage: string) {
        client.emitMessage({ type: "cf_agent_chat_messages", messages: rows(storage) });
      }
      const offer = () => client.emitMessage({ type: "cf_agent_stream_resuming", id });
      async function drop() {
        client.emit("close", new CloseEvent("close"));
        await settle();
        await openAndProbe(client);
      }
      async function restore(storage: string) {
        await drop();
        snapshot(storage);
        offer();
        await settle();
      }
      const shown = () => assistants(chat).map(m => texts(m).join(""));
      async function end(error = false) {
        client.emitMessage({
          type: "cf_agent_use_chat_response", id, done: true, replay: true,
          body: error ? "failed" : "", error, outcome: error ? "failed" : "completed", messageIds: questions.map(m => m.id),
        });
        await settle();
      }
      return { chat, client, id, questions, rows, unmount, stream, start, snapshot, offer, drop, restore, shown, end };
    }

    it.each(cases)("keeps a completed snapshot without chunks ($role, $storage)", async ({ role, storage, expected }) => {
      const run = await partial(role);
      await run.restore(storage);
      expect(run.shown()).toEqual([expected]);
      await run.end();
      expect(run.shown()).toEqual([expected]);
      expect(run.chat.chat.status).toBe("ready");
      run.unmount();
    });

    it.each(cases)("holds a snapshot until a probe settles ($role, $storage)", async ({ role, storage, expected }) => {
      const run = await partial(role);
      await run.drop();
      run.snapshot(storage);
      expect(run.shown()).toEqual(["Answer"]);
      run.offer();
      await settle();
      expect(run.shown()).toEqual([expected]);
      run.unmount();
    });

    it.each(["sender", "observer"])("draws updated data under the same key (%s)", async role => {
      const run = await partial(role);
      run.stream({ type: "data-status", id: "s", data: "running" }, 3);
      await settle();
      expect(assistants(run.chat)[0]?.parts.at(-1)).toMatchObject({ data: "running" });
      clientUpdate(run.client, {
        ...assistantMessage("Answer"), parts: [{ type: "text", text: "Answer" }, { type: "data-status", id: "s", data: "running" }],
      });
      run.stream({ type: "data-status", id: "s", data: "done" }, 4);
      await settle();
      expect(assistants(run.chat)[0]?.parts.at(-1)).toMatchObject({ data: "done" });
      run.unmount();
    });

    it.each(cases.filter(row => row.storage !== "behind"))("compares a history row after a completed replay ($role, $storage)", async ({ role, storage, expected }) => {
      const read = holdHistoryRead();
      const run = await partial(role, { resyncOnReconnect: true });
      try {
        await run.drop();
        run.offer();
        await run.end();
        read(run.rows(storage));
        await settle();
        expect(run.shown()).toEqual([expected]);
      } finally {
        vi.unstubAllGlobals();
        run.unmount();
      }
    });

    it.each(cases)("compares a reconnect history row ($role, $storage)", async ({ role, storage, expected }) => {
      const read = holdHistoryRead();
      const run = await partial(role, { resyncOnReconnect: true });
      try {
        await run.drop();
        run.offer();
        read(run.rows(storage));
        await settle();
        await run.end();
        expect(run.shown()).toEqual([expected]);
      } finally {
        vi.unstubAllGlobals();
        run.unmount();
      }
    });

    for (const source of ["list", "update"]) {
      const controls = cases.filter(({ storage, role }) =>
        source === "list" ? storage !== "covers" : storage === "absent" || (storage === "covers" && role === "observer"),
      );
      it.each(controls)(`compares the ${source} during a live reply ($role, $storage)`, async ({ role, storage, expected }) => {
        const run = await partial(role);
        if (source === "update") {
          clientUpdate(run.client, run.rows(storage).at(-1)!);
        } else {
          const queued = userMessage("Later", "queued");
          run.client.emitMessage({
            type: "cf_agent_chat_messages", messages: [...run.rows(storage), queued], queuedMessageIds: [queued.id],
          });
        }
        expect(run.shown()).toEqual([expected]);
        run.stream({ type: "text-delta", id: "text", delta: " in" }, 3);
        await settle();
        expect(run.shown()).toEqual([storage === "covers" ? "Answer in full" : "Answer in"]);
        run.stream({ type: "text-delta", id: "text", delta: " full" }, 4);
        await settle();
        expect(run.shown()).toEqual(["Answer in full"]);
        run.unmount();
      });
    }

    function clientUpdate(client: MockClientLike, message: UIMessage) {
      client.emitMessage({ type: "cf_agent_message_updated", message });
    }

    it.each(cases)("does not rewind at replay completion ($role, $storage)", async ({ role, storage, expected }) => {
      const run = await partial(role);
      await run.restore(storage);
      run.start(true);
      endReplay(run.client, run.id);
      await settle();
      expect(run.shown()).toEqual([expected]);
      await run.end();
      expect(run.shown()).toEqual([expected]);
      run.unmount();
    });

    it.each(cases)("publishes a replay past the snapshot once ($role, $storage)", async ({ role, storage }) => {
      const run = await partial(role);
      await run.restore(storage);
      run.start(true);
      run.stream({ type: "text-delta", id: "text", delta: " in full, with details" }, 3, true);
      endReplay(run.client, run.id);
      await run.end();
      expect(run.shown()).toEqual(["Answer in full, with details"]);
      run.unmount();
    });

    it.each(cases)("compares a list in the middle of replay ($role, $storage)", async ({ role, storage, expected }) => {
      const run = await partial(role);
      await run.restore("absent");
      run.start(true);
      if (storage !== "absent") run.snapshot(storage);
      endReplay(run.client, run.id);
      await run.end();
      expect(run.shown()).toEqual([expected]);
      run.unmount();
    });

    for (const ignored of [false, true]) {
      it.each(cases)(`keeps the best copy on an${ignored ? " ignored" : ""} error ($role, $storage)`, async ({ role, storage, expected }) => {
        const errors = vi.fn();
        const run = await partial(role, { onTerminalError: () => ignored ? "ignore" : "fail", onError: errors });
        await run.restore(storage);
        await run.end(true);
        expect(run.shown()).toEqual([expected]);
        if (role === "sender") expect(errors).toHaveBeenCalledTimes(ignored ? 0 : 1);
        run.unmount();
      });
    }

    it.each(cases)("protects the reply across two drops ($role, $storage)", async ({ role, storage, expected }) => {
      const run = await partial(role);
      await run.restore(storage);
      run.start(true);
      await run.restore(storage);
      run.start(true);
      endReplay(run.client, run.id);
      await run.end();
      expect(run.shown()).toEqual([expected]);
      run.unmount();
    });

    it.each(["sender", "observer"])("accepts a covering list after the offer (%s)", async role => {
      const run = await partial(role);
      await run.drop();
      run.offer();
      run.snapshot("covers");
      await run.end();
      expect(run.shown()).toEqual(["Answer in full"]);
      run.unmount();
    });

    for (const approval of [false, true]) {
      it.each(["sender", "observer"])(`keeps ${approval ? "a resolved approval" : "the complete tool input"} across a drop (%s)`, async role => {
        const run = await partial(role, {}, true);
        const tool: { type: "tool-read"; toolCallId: string; input: { page: number } } = {
          type: "tool-read", toolCallId: "call", input: { page: 7 },
        };
        if (approval) {
          run.stream({ type: "tool-input-available", toolName: "read", toolCallId: "call", input: tool.input }, 3);
          run.stream({ type: "tool-approval-request", approvalId: "ask", toolCallId: "call" }, 4);
          await settle();
        }
        const stored: UIMessage = {
          id: complete.id, role: "assistant", parts: [approval
            ? { ...tool, state: "approval-responded", approval: { id: "ask", approved: true } }
            : { ...tool, state: "input-available" }],
        };
        await run.drop();
        run.client.emitMessage({ type: "cf_agent_chat_messages", messages: [...run.questions, stored] });
        run.offer();
        run.start(true);
        endReplay(run.client, run.id);
        await run.end();
        expect(assistants(run.chat)).toEqual([stored]);
        run.unmount();
      });
    }

    it.each(["one drop", "two drops"])("replays a named continuation without repeating stored text (%s)", async mode => {
      const { chat, client, unmount } = mountChat({ initialMessages: [assistantMessage("First. ")], resyncOnReconnect: false });
      const send = (chunk: unknown, seq: number, replay = false) => respond(client, "next", chunk, { messageId: "a1", seq, replay });
      function start(replay = false) {
        send({ type: "start" }, 0, replay);
        send({ type: "text-start", id: "t" }, 1, replay);
        send({ type: "text-delta", id: "t", delta: "Answer" }, 2, replay);
      }
      start();
      async function reconnect() {
        client.emit("close", new CloseEvent("close"));
        await openAndProbe(client);
        client.emitMessage({ type: "cf_agent_chat_messages", messages: [assistantMessage("First. Answer in full")] });
        client.emitMessage({ type: "cf_agent_stream_resuming", id: "next" });
        expect(assistants(chat).map(m => texts(m).join(""))).toEqual(["First. Answer in full"]);
        start(true);
        send({ type: "text-delta", id: "t", delta: " in full" }, 3, true);
        await settle();
      }
      await reconnect();
      if (mode === "two drops") await reconnect();
      endReplay(client, "next");
      send({ type: "text-delta", id: "t", delta: "." }, 4);
      finish(client, "next");
      expect(assistants(chat).map(m => texts(m).join(""))).toEqual(["First. Answer in full."]);
      unmount();
    });

    it("accepts a shorter stopped reply after an abort", async () => {
      const { chat, client, unmount } = mountChat({ initialMessages: [assistantMessage("Committed.")] });
      continueReply(client, "working", "a1", " Draft.");
      expect(assistants(chat).map(texts)).toEqual([["Committed.", " Draft."]]);
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "working", body: "", done: true, outcome: "aborted" });
      const stopped = { ...assistantMessage("Committed."), metadata: { stopped: true } };
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [stopped] });
      await settle();
      expect(assistants(chat)).toEqual([stopped]);
      unmount();
    });

    it("continues from a shorter repair after settlement", async () => {
      const { chat, client, unmount } = mountChat({ initialMessages: [committedReply()] });
      continueReply(client, "first", "a-reply", " Abandoned.");
      finish(client, "first");
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [committedReply()] });
      continueReply(client, "retry", "a-reply", " Complete.");
      finish(client, "retry");
      expect(assistants(chat).map(texts)).toEqual([["Starting.", " Complete."]]);
      expect(partTypes(assistants(chat)[0])).toContain("tool-research");
      unmount();
    });

    it("accepts a shorter regeneration after removal", () => {
      const question = userMessage("Question");
      const { chat, client, unmount } = mountChat({ initialMessages: [question, complete] });
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [question] });
      respond(client, "retry", { type: "start", messageId: "a1" }, { continuation: false });
      respond(client, "retry", { type: "text-start", id: "word" }, { continuation: false });
      respond(client, "retry", { type: "text-delta", id: "word", delta: "OK" }, { continuation: false });
      finish(client, "retry");
      expect(assistants(chat).map(texts)).toEqual([["OK"]]);
      unmount();
    });

    it.each(["an edit", "regenerate"])("allows a shorter reply after %s", async operation => {
      const { client, chat, unmount } = mountChat({ initialMessages: [userMessage("Question"), complete] });
      if (operation === "an edit") void chat.chat.sendMessage({ messageId: "u1", text: "Short answer?" });
      else void chat.chat.regenerate();
      await settle();
      const request = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request");
      if (!request) throw new Error("Missing replacement request");
      respond(client, request.id, { type: "start", messageId: complete.id }, { continuation: false });
      respond(client, request.id, { type: "text-start", id: "word" }, { continuation: false });
      respond(client, request.id, { type: "text-delta", id: "word", delta: "Yes" }, { continuation: false });
      finish(client, request.id);
      await settle();
      expect(assistants(chat).map(texts)).toEqual([["Yes"]]);
      unmount();
    });

    it.each(["empty", "signed", "nonempty", "provider reference"])("allows storage to omit only blank unsigned reasoning (%s)", kind => {
      const { chat, client, unmount } = mountChat();
      const providerMetadata = kind === "signed" ? { anthropic: { signature: "signature" } } : { openai: { itemId: "item" } };
      const send = (chunk: unknown) => respond(client, "run", chunk, { continuation: false });
      send({ type: "start", messageId: complete.id });
      send({ type: "reasoning-start", id: "r", providerMetadata });
      if (kind === "nonempty") send({ type: "reasoning-delta", id: "r", delta: "Think" });
      send({ type: "reasoning-end", id: "r", providerMetadata });
      if (kind === "provider reference") {
        send({ type: "tool-input-available", toolName: "read", toolCallId: "call", input: {}, providerExecuted: true });
        send({ type: "tool-output-available", toolCallId: "call", output: "OK", providerExecuted: true });
      }
      send({ type: "text-start", id: "t" });
      send({ type: "text-delta", id: "t", delta: "Answer in full" });
      const stored = kind === "provider reference"
        ? { ...complete, parts: assistants(chat)[0]!.parts.filter(part => part.type !== "reasoning") }
        : complete;
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [stored] });
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "run", body: "", done: true });
      const expected = kind === "provider reference" ? ["reasoning", "tool-read", "text"] : ["reasoning", "text"];
      expect(partTypes(assistants(chat)[0])).toEqual(kind === "empty" ? ["text"] : expected);
      unmount();
    });
    it.each([
      { role: "sender", source: "list", text: "Ans" },
      { role: "sender", source: "list", text: "Repaired." },
      { role: "sender", source: "update", text: "Ans" },
      { role: "observer", source: "update", text: "Ans" },
    ])("takes a repair after an idle probe ($role, $source, $text)", async ({ role, source, text }) => {
      const run = await partial(role);
      await run.drop();
      run.client.emitMessage({ type: "cf_agent_chat_messages", messages: [...run.questions, assistantMessage("Answer")] });
      run.client.emitMessage({ type: "cf_agent_stream_resume_none" });
      await settle();
      const repaired = assistantMessage(text);
      if (source === "update") clientUpdate(run.client, repaired);
      else run.client.emitMessage({ type: "cf_agent_chat_messages", messages: [...run.questions, repaired] });
      await settle();
      expect(run.shown()).toEqual([text]);
      continueReply(run.client, "later", repaired.id, " more");
      finish(run.client, "later");
      expect(run.shown()).toEqual([text + " more"]);
      run.unmount();
    });

    it.each(["idle", "different", "complete"])("releases the previous snapshot on another attempt (%s)", async mode => {
      const run = await partial("sender");
      await run.restore("covers");
      if (mode === "complete") {
        await run.end();
      } else {
        await run.drop();
        run.snapshot("covers");
        run.client.emitMessage(mode === "idle"
          ? { type: "cf_agent_stream_resume_none" }
          : { type: "cf_agent_stream_resuming", id: "next" });
        await settle();
      }
      clientUpdate(run.client, assistantMessage("Ans"));
      continueReply(run.client, "next", complete.id, " more");
      finish(run.client, "next");
      await settle();
      expect(run.shown()).toEqual(["Ans more"]);
      run.unmount();
    });

    it.each(["observer", "sender"])("accepts a step reset inside replay (%s)", async role => {
      const run = await partial(role);
      const draft = [
        { type: "text-end", id: "text" }, { type: "finish-step" }, { type: "start-step" },
        { type: "text-start", id: "draft" }, { type: "text-delta", id: "draft", delta: " Abandoned." },
      ];
      draft.forEach((chunk, index) => run.stream(chunk, 3 + index));
      await settle();
      expect(run.shown()).toEqual(["Answer Abandoned."]);
      await run.restore("absent");
      run.start(true);
      const corrected = [
        ...draft, { type: "reset-step" }, { type: "start-step" },
        { type: "text-start", id: "final" }, { type: "text-delta", id: "final", delta: " Final." },
      ];
      corrected.forEach((chunk, index) => run.stream(chunk, 3 + index, true));
      endReplay(run.client, run.id);
      await settle();
      run.stream({ type: "text-end", id: "final" }, 3 + corrected.length);
      run.stream({ type: "finish-step" }, 4 + corrected.length);
      run.stream({ type: "finish" }, 5 + corrected.length);
      if (role === "observer") {
        run.client.emitMessage({ type: "cf_agent_chat_messages", messages: [...run.questions, assistantMessage("Answer Final.")] });
      }
      await run.end();
      expect(run.shown()).toEqual(["Answer Final."]);
      run.unmount();
    });

    it("shows one file when a replay advances past a snapshot with a filename", async () => {
      const { chat, client, unmount } = mountChat({ resyncOnReconnect: false, onError: () => {} });
      const id = await sendAndRequest(chat, client);
      const file = { type: "file", mediaType: "image/png", url: "data:image/png;base64,IA==", filename: "chart.png" } satisfies UIMessage["parts"][number];
      const chunks = [
        { type: "start", messageId: "a1" }, file, { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Answer" },
      ];
      const draw = (chunk: unknown, seq: number, replay = false) => respond(client, id, chunk, { continuation: false, seq, replay });
      chunks.forEach((chunk, index) => draw(chunk, index));
      await settle();
      client.emit("close", new CloseEvent("close"));
      await settle();
      await openAndProbe(client);
      const stored: UIMessage = { ...complete, parts: [file, ...complete.parts] };
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [...userTurn(chat), stored] });
      client.emitMessage({ type: "cf_agent_stream_resuming", id });
      await settle();
      chunks.forEach((chunk, index) => draw(chunk, index, true));
      draw({ type: "text-delta", id: "t", delta: " in full, with details" }, 4, true);
      endReplay(client, id);
      finish(client, id);
      await settle();
      expect(assistants(chat).map(partTypes)).toEqual([["file", "text"]]);
      expect(texts(assistants(chat)[0])).toEqual(["Answer in full, with details"]);
      unmount();
    });

    it.each(["shorter", "ahead", "overtaken"])("keeps server-only work through a named replay (%s)", async mode => {
      const prefix = assistantMessage("First.");
      const { chat, client, unmount } = mountChat({ initialMessages: [prefix], resyncOnReconnect: false });
      const chunks = [
        { type: "start" }, { type: "text-start", id: "word" }, { type: "text-delta", id: "word", delta: " Answer" },
      ];
      const draw = (chunk: unknown, seq: number, replay = false) =>
        respond(client, "next", chunk, { messageId: prefix.id, seq, replay });
      chunks.forEach((chunk, index) => draw(chunk, index));
      client.emit("close", new CloseEvent("close"));
      await openAndProbe(client);
      const stored: UIMessage = { ...prefix, parts: [...prefix.parts, progressReport] };
      if (mode !== "shorter") stored.parts.push({ type: "text", text: " Answer in full" });
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [stored] });
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "next" });
      if (mode !== "shorter") expect(assistants(chat)).toEqual([stored]);
      chunks.forEach((chunk, index) => draw(chunk, index, true));
      if (mode !== "ahead") draw({ type: "text-delta", id: "word", delta: mode === "shorter" ? "." : " in full." }, 3, true);
      endReplay(client, "next");
      if (mode === "ahead") expect(assistants(chat)).toEqual([stored]);
      finish(client, "next");
      if (mode === "ahead") expect(assistants(chat)).toEqual([stored]);
      else {
        expect(assistants(chat).map(m => texts(m).join(""))).toEqual([mode === "shorter" ? "First. Answer." : "First. Answer in full."]);
        expect(assistants(chat)[0]?.parts).toContainEqual(progressReport);
      }
      unmount();
    });

    it("uses the shorter edited reply when a send is aborted", async () => {
      const run = await partial("sender");
      const committed = { ...assistantMessage("Ans"), metadata: { stopped: true } };
      clientUpdate(run.client, committed);
      abort(run);
      await settle();
      expect(assistants(run.chat)).toEqual([committed]);
      run.unmount();
    });

    function abort({ client, id }: Awaited<ReturnType<typeof partial>>) {
      client.emitMessage({ type: "cf_agent_use_chat_response", id, done: true, body: "", outcome: "aborted" });
    }

    it.each(["before", "after"])("takes a shorter repaired list %s the sender aborts", async order => {
      const run = await partial("sender");
      const repaired: UIMessage = {
        ...assistantMessage("Ans"),
        parts: [{ type: "text", text: "Ans" }, { type: "data-stop", id: "stop-1", data: "aborted" }],
      };
      if (order === "after") abort(run);
      run.client.emitMessage({
        type: "cf_agent_chat_messages", messages: [...run.questions, repaired], ...(order === "after" && { seq: 12 }),
      });
      if (order === "before") abort(run);
      await settle();
      expect(assistants(run.chat)).toEqual([repaired]);
      run.unmount();
    });

    it("retracts a draft step in the originating tab", async () => {
      const run = await partial("sender");
      run.stream({ type: "text-end", id: "text" }, 3);
      run.stream({ type: "start-step" }, 4);
      run.stream({ type: "text-start", id: "draft" }, 5);
      run.stream({ type: "text-delta", id: "draft", delta: " draft" }, 6);
      await settle();
      expect(run.shown()).toEqual(["Answer draft"]);
      run.client.emitMessage({ type: "cf_agent_chat_messages", messages: run.chat.chat.messages });
      run.stream({ type: "reset-step" }, 7);
      await settle();
      expect(run.shown()).toEqual(["Answer"]);
      await run.end();
      expect(run.shown()).toEqual(["Answer"]);
      run.unmount();
    });

    it("finishes an observed reply missing from an unrelated list", async () => {
      const run = await partial("observer");
      run.snapshot("absent");
      await run.end();
      expect(run.shown()).toEqual(["Answer"]);
      run.unmount();
    });

    it("flushes an unnumbered replay on an empty end", async () => {
      const { chat, client, unmount } = mountChat({ initialMessages: [userMessage("Question")], resyncOnReconnect: false });
      await openAndProbe(client);
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "done" });
      const replay = (chunk: unknown) => respond(client, "done", chunk, { continuation: false, replay: true });
      replay({ type: "start", messageId: "a1" });
      replay({ type: "text-start", id: "t" });
      replay({ type: "text-delta", id: "t", delta: "Answer" });
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "done", body: "", done: true, replay: true });
      await settle();
      expect(assistants(chat).map(texts)).toEqual([["Answer"]]);
      unmount();
    });

    it("keeps a final tool result through a replayed preliminary result", async () => {
      const prefix = assistantMessage("First.");
      const { chat, client, unmount } = mountChat({ initialMessages: [prefix], resyncOnReconnect: false });
      const send = (chunk: unknown, seq: number, replay = false) => respond(client, "continued", chunk, {
        messageId: prefix.id, replay, seq,
      });
      const input = { type: "tool-input-available", toolName: "read", toolCallId: "read", input: {} };
      send({ type: "start" }, 0);
      send(input, 1);
      const stored: UIMessage = {
        ...prefix,
        parts: [...prefix.parts, { type: "tool-read", toolCallId: "read", state: "output-available", input: {}, output: "final" }],
      };
      client.emit("close", new CloseEvent("close"));
      await openAndProbe(client);
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [stored] });
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "continued" });
      expect(assistants(chat)).toEqual([stored]);
      send({ type: "start" }, 0, true);
      send(input, 1, true);
      send({ type: "tool-output-available", toolCallId: "read", output: "working", preliminary: true }, 2, true);
      expect(assistants(chat)).toEqual([stored]);
      endReplay(client, "continued");
      expect(assistants(chat)).toEqual([stored]);
      finish(client, "continued");
      expect(assistants(chat)).toEqual([stored]);
      unmount();
    });
  });

  describe("observed reply at stream end", () => {
    const stored: UIMessage = {
      ...assistantMessage("Answer"),
      parts: [{ type: "text", text: "Answer", state: "done" }, { type: "custom", kind: "provider.trace" }],
      metadata: { revision: 2 },
    };

    function draw(client: MockClientLike, id = "turn", replay = false) {
      const flags = { continuation: false, replay };
      respond(client, id, { type: "start", messageId: stored.id }, { ...flags, seq: 0 });
      respond(client, id, { type: "text-start", id: "t" }, { ...flags, seq: 1 });
      respond(client, id, { type: "text-delta", id: "t", delta: "Answer" }, { ...flags, seq: 2 });
      if (replay) endReplay(client, id);
    }

    function storeReply(client: MockClientLike, source: string) {
      client.emitMessage(source === "list"
        ? { type: "cf_agent_chat_messages", messages: [stored] }
        : { type: "cf_agent_message_updated", message: stored });
    }

    function end(client: MockClientLike, id = "turn", error = false) {
      client.emitMessage({ type: "cf_agent_use_chat_response", id, done: true, error, body: error ? "lost" : "" });
    }

    for (const source of ["list", "update"]) {
      it(`keeps the ${source} between the final chunk and done`, () => {
        const { client, chat, unmount } = mountChat();
        draw(client);
        respond(client, "turn", { type: "finish" });
        storeReply(client, source);
        client.emitMessage({ type: "cf_agent_message_updated", message: userMessage("unrelated") });
        end(client);
        expect(chat.chat.messages).toEqual([stored]);
        unmount();
      });

      it(`keeps progress drawn after an earlier ${source}`, () => {
        const { client, chat, unmount } = mountChat();
        draw(client);
        storeReply(client, source);
        respond(client, "turn", { type: "text-delta", id: "t", delta: " more" });
        end(client);
        expect(texts(chat.chat.messages.at(-1)).join("")).toBe("Answer more");
        unmount();
      });

      it(`accepts a ${source} after done`, () => {
        const { client, chat, unmount } = mountChat();
        draw(client);
        end(client);
        storeReply(client, source);
        expect(chat.chat.messages).toEqual([stored]);
        unmount();
      });
    }

    for (const source of ["queue", "update"]) {
      it.each(["normal", "error", "ignored"])(
        `keeps a continuation beyond an older ${source} through the %s end`,
        outcome => {
          const question = userMessage("Question");
          const original = assistantMessage("Answer");
          const { client, chat, unmount } = mountChat({
            initialMessages: [question, original],
            onTerminalError: () => outcome === "ignored" ? "ignore" : "fail",
          });
          const text = () => texts(chat.chat.messages.find(message => message.id === original.id)).join("");
          continueReply(client, "turn", original.id, " more");
          if (outcome === "normal") respond(client, "turn", { type: "finish" });
          expect(text()).toBe("Answer more");
          client.emitMessage(source === "queue"
            ? {
                type: "cf_agent_chat_messages",
                messages: [question, original, userMessage("Next", "u2")],
                queuedMessageIds: ["u2"],
              }
            : { type: "cf_agent_message_updated", message: original });
          end(client, "turn", outcome !== "normal");
          expect(text()).toBe("Answer more");
          if (outcome === "ignored") {
            continueReply(client, "retry", original.id, " again");
            end(client, "retry");
            expect(text()).toBe("Answer more again");
          }
          unmount();
        },
      );
    }

    it.each(["list", "update"])("leaves divergent text as displayed when a late %s precedes done", source => {
      const { client, chat, unmount } = mountChat();
      draw(client);
      const other = assistantMessage("Draft!");
      client.emitMessage(source === "list"
        ? { type: "cf_agent_chat_messages", messages: [other] }
        : { type: "cf_agent_message_updated", message: other });
      const shown = source === "list" ? "Answer" : "Draft!";
      expect(texts(chat.chat.messages.at(-1))).toEqual([shown]);
      end(client);
      expect(texts(chat.chat.messages.at(-1))).toEqual([shown]);
      unmount();
    });

    it.each(["input-available", "output-error"])("keeps a tool result over a late %s", state => {
      const { client, chat, unmount } = mountChat();
      const tool = { toolCallId: "c", input: {} };
      respond(client, "turn", { type: "start", messageId: "a1" }, { continuation: false });
      respond(client, "turn", { type: "tool-input-available", ...tool, toolName: "read" });
      respond(client, "turn", { type: "tool-output-available", toolCallId: "c", output: "done" });
      client.emitMessage({
        type: "cf_agent_chat_messages",
        messages: [{ id: "a1", role: "assistant", parts: [{ type: "tool-read", ...tool, state }] }],
      });
      end(client);
      expect(chat.chat.messages.at(-1)?.parts[0]).toMatchObject({ state: "output-available", output: "done" });
      unmount();
    });

    it("takes a stored tool result that advances a streamed call", () => {
      const { client, chat, unmount } = mountChat();
      const tool = { toolCallId: "c", input: {} };
      respond(client, "turn", { type: "start", messageId: "a1" }, { continuation: false });
      respond(client, "turn", { type: "tool-input-available", ...tool, toolName: "read" });
      const result = { type: "tool-read", ...tool, state: "output-available", output: "done" };
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [{ id: "a1", role: "assistant", parts: [result] }] });
      end(client);
      expect(chat.chat.messages.at(-1)?.parts).toEqual([result]);
      unmount();
    });

    for (const source of ["queue", "update"]) {
      it.each(["normal", "error"])(`retains a status change across an older ${source} and %s end`, outcome => {
        const original: UIMessage = {
          ...assistantMessage("Answer"),
          parts: [{ type: "text", text: "Answer" }, { type: "data-status", id: "s", data: "running" }],
        };
        const before = structuredClone(original);
        const { client, chat, unmount } = mountChat({ initialMessages: [original] });
        const target = { messageId: original.id };
        respond(client, "turn", { type: "start" }, target);
        respond(client, "turn", { type: "data-status", id: "s", data: "done" }, target);
        if (outcome === "normal") respond(client, "turn", { type: "finish" }, target);
        expect(chat.chat.messages[0]?.parts.at(-1)).toMatchObject({ data: "done" });
        client.emitMessage(source === "queue"
          ? { type: "cf_agent_chat_messages", messages: [before, userMessage("Next", "u2")], queuedMessageIds: ["u2"] }
          : { type: "cf_agent_message_updated", message: before });
        end(client, "turn", outcome === "error");
        expect(chat.chat.messages[0]?.parts.at(-1)).toMatchObject({ data: "done" });
        unmount();
      });
    }

    it.each([
      { name: "reasoning", chunks: [
        { type: "reasoning-start", id: "r" },
        { type: "reasoning-delta", id: "r", delta: "Checking" },
        { type: "reasoning-end", id: "r" },
      ] },
      { name: "source", chunks: [{ type: "source-url", sourceId: "s", url: "https://example.com" }] },
      { name: "keyed progress", chunks: [{ type: "data-progress", id: "p", data: { done: 2 } }] },
    ])("keeps a continuation that adds only $name before a queue snapshot", ({ name, chunks }) => {
      const original = assistantMessage("Answer");
      if (name === "keyed progress") original.parts.push({ type: "data-progress", id: "p", data: { done: 1 } });
      const stale = structuredClone(original);
      const { client, chat, unmount } = mountChat({ initialMessages: [original] });
      for (const chunk of [{ type: "start" }, { type: "start-step" }, ...chunks, { type: "finish" }]) {
        respond(client, "turn", chunk, { messageId: original.id });
      }
      const drawn = JSON.stringify(chat.chat.messages[0]?.parts);
      expect(drawn).not.toEqual(JSON.stringify(stale.parts));
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [stale, userMessage("Next", "u2")], queuedMessageIds: ["u2"] });
      end(client);
      expect(JSON.stringify(chat.chat.messages[0]?.parts)).toBe(drawn);
      unmount();
    });

    // A revision on the stored row distinguishes taking the server copy from keeping the stream.
    function accepts(drawn: unknown[], stored: unknown[]) {
      const { client, chat, unmount } = mountChat();
      const send = (parts: unknown[], revision: number) => client.emitMessage({
        type: "cf_agent_chat_messages", messages: [{ id: "reply", role: "assistant", parts, metadata: { revision } }],
      });
      send(drawn, 1);
      respond(client, "turn", { type: "start" }, { messageId: "reply" });
      respond(client, "turn", { type: "finish" }, { messageId: "reply" });
      send(stored, 2);
      end(client);
      const accepted = JSON.stringify(chat.chat.messages[0]?.metadata) === JSON.stringify({ revision: 2 });
      unmount();
      return accepted;
    }

    it("requires each tool call and data key to survive", () => {
      const call = { type: "tool-read", state: "input-available", toolCallId: "one", input: {} };
      const data = { type: "data-count", id: "count", data: 2 };
      expect(accepts([call], [])).toBe(false);
      expect(accepts([data], [])).toBe(false);
      expect(accepts([call, data], [data, call])).toBe(false);
      expect(accepts([data], [{ ...data, id: "other" }, data])).toBe(true);
    });

    it("only accepts forward tool state pairs and matching terminal outcomes", () => {
      const states = ["input-streaming", "input-available", "approval-requested", "approval-responded",
        "output-available", "output-denied", "output-error"];
      const call = (state: string) => ({ type: "tool-read", toolCallId: "c", input: {}, state });
      for (const [i, before] of states.entries()) {
        for (const [j, after] of states.entries()) {
          expect(accepts([call(before)], [call(after)]), before + " to " + after).toBe(i === j || (i < 4 && i < j));
        }
      }
    });

    it("only advances a preliminary output to a final one", () => {
      const output = { type: "tool-read", toolCallId: "c", state: "output-available", output: "done" };
      const preview = { ...output, preliminary: true };
      expect(accepts([output], [preview])).toBe(false);
      expect(accepts([preview], [output])).toBe(true);
    });

    it("advances an approval without changing or losing its decision", () => {
      const request = { type: "tool-read", toolCallId: "c", state: "approval-requested", approval: { id: "p" } };
      const answer = { ...request, state: "approval-responded", approval: { id: "p", approved: true } };
      const output = { ...answer, state: "output-available", output: "done" };
      expect(accepts([request], [answer])).toBe(true);
      expect(accepts([answer], [output])).toBe(true);
      expect(accepts([answer], [{ ...output, approval: { id: "p", approved: false } }])).toBe(false);
      expect(accepts([answer], [{ ...output, approval: undefined }])).toBe(false);
    });

    it("accepts split and merged text and extra stored parts in order", () => {
      const text = (text: string) => ({ type: "text", text });
      const extra = { type: "custom", kind: "vendor.trace" };
      const step = { type: "step-start" };
      expect(accepts([text("ab")], [text("a"), extra, text("b")])).toBe(true);
      expect(accepts([text("a"), step, text("b")], [text("abc")])).toBe(true);
      expect(accepts([text("a"), extra, text("b")], [extra, text("ab")])).toBe(false);
      expect(accepts([extra, extra], [extra])).toBe(false);
    });

    it("requires a reasoning prefix", () => {
      const thought = (text: string) => ({ type: "reasoning", text });
      expect(accepts([thought("abc")], [thought("abcd")])).toBe(true);
      expect(accepts([thought("abc")], [thought("ab")])).toBe(false);
      expect(accepts([thought("abc")], [thought("xyz")])).toBe(false);
    });

    it.each(["source-url", "source-document", "file", "custom", "reasoning-file", "future-kind", "tool-future"])(
      "compares every field of %s, including nested values",
      type => {
        const part = { type, providerMetadata: { vendor: { keys: [1, 2], value: true } } };
        expect(accepts([part], [])).toBe(false);
        expect(accepts([part], [{ type, providerMetadata: { vendor: { value: true, keys: [1, 2] } } }])).toBe(true);
        expect(accepts([part], [{ type, providerMetadata: { vendor: { value: true, keys: [2, 1] } } }])).toBe(false);
      },
    );

    it("compares unkeyed data structurally", () => {
      const part = { type: "data-state", data: { count: 1, ready: true } };
      expect(accepts([part], [{ type: part.type, data: { ready: true, count: 1 } }])).toBe(true);
      expect(accepts([part], [])).toBe(false);
    });

    it("keeps the stored reply across a duplicate replay chunk", () => {
      const { client, chat, unmount } = mountChat();
      draw(client, "turn", true);
      storeReply(client, "list");
      respond(client, "turn", { type: "text-delta", id: "t", delta: "Answer" }, { replay: true, seq: 2 });
      end(client);
      expect(chat.chat.messages).toEqual([stored]);
      unmount();
    });

    it("does not restore a saved reply removed by a later list", () => {
      const { client, chat, unmount } = mountChat();
      draw(client);
      storeReply(client, "list");
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [] });
      end(client);
      expect(chat.chat.messages).toEqual([]);
      unmount();
    });

    it("keeps the stored reply on an ignored error", () => {
      const { client, chat, unmount } = mountChat({ onTerminalError: () => "ignore" });
      draw(client);
      storeReply(client, "list");
      end(client, "turn", true);
      expect(chat.chat.messages).toEqual([stored]);
      expect(chat.chat.error).toBeUndefined();
      unmount();
    });

    it("leaves an originating reader in charge of its own stream", async () => {
      const { client, chat, unmount } = mountChat();
      const id = await sendAndRequest(chat, client);
      draw(client, id);
      await settle();
      storeReply(client, "list");
      respond(client, id, { type: "text-delta", id: "t", delta: " more" }, { continuation: false });
      end(client, id);
      await settle();
      expect(texts(chat.chat.messages.at(-1))).toEqual(["Answer more"]);
      unmount();
    });

    it("streams custom and reasoning file parts without a snapshot", () => {
      const { client, chat, unmount } = mountChat();
      const providerMetadata = { vendor: { signature: "abc" } };
      const parts = [
        { type: "custom", kind: "vendor.trace", providerMetadata },
        { type: "reasoning-file", mediaType: "image/png", url: "data:image/png;base64,IA==", providerMetadata },
      ];
      respond(client, "turn", { type: "start", messageId: "a1" }, { continuation: false });
      for (const part of parts) respond(client, "turn", part);
      expect(chat.chat.messages.at(-1)?.parts).toEqual(parts);
      end(client);
      expect(chat.chat.messages.at(-1)?.parts).toEqual(parts);
      unmount();
    });

    it("carries a streamed approval response through the tool result", () => {
      const { client, chat, unmount } = mountChat();
      respond(client, "turn", { type: "start", messageId: "a1" }, { continuation: false });
      respond(client, "turn", { type: "tool-input-available", toolName: "read", toolCallId: "c", input: {} });
      respond(client, "turn", { type: "tool-approval-request", toolCallId: "c", approvalId: "p" });
      respond(client, "turn", { type: "tool-approval-response", approvalId: "p", approved: true, reason: "ok" });
      const approval = { id: "p", approved: true, reason: "ok" };
      expect(chat.chat.messages.at(-1)?.parts[0]).toMatchObject({ state: "approval-responded", approval });
      respond(client, "turn", { type: "tool-output-available", toolCallId: "c", output: "done" });
      end(client);
      expect(chat.chat.messages.at(-1)?.parts[0]).toMatchObject({ state: "output-available", approval });
      unmount();
    });

    it("resets just the current step including its text", () => {
      const { client, chat, unmount } = mountChat();
      draw(client);
      respond(client, "turn", { type: "text-end", id: "t" });
      respond(client, "turn", { type: "start-step" });
      respond(client, "turn", { type: "text-start", id: "draft" });
      respond(client, "turn", { type: "text-delta", id: "draft", delta: "draft" });
      respond(client, "turn", { type: "reset-step" });
      end(client);
      expect(partTypes(chat.chat.messages.at(-1))).toEqual(["text", "step-start"]);
      unmount();
    });
  });

  /** The re-run's opening replay (its `start` and first step), then its first live step. */
  function rerunUpToALiveCheck(client: MockClientLike, id: string) {
    respond(client, id, { type: "start" }, { replay: true, seq: 0 });
    respond(client, id, { type: "start-step" }, { replay: true, seq: 1 });
    endReplay(client, id);
    respond(client, id, { type: "reasoning-start", id: "r1" }, { seq: 2 });
    respond(client, id, { type: "reasoning-delta", id: "r1", delta: "Checking the length." }, { seq: 3 });
    respond(client, id, { type: "reasoning-end", id: "r1" }, { seq: 4 });
    respond(
      client,
      id,
      { type: "tool-input-available", toolCallId: "call-check", toolName: "check", input: { what: "length" } },
      { seq: 5 },
    );
    respond(client, id, { type: "tool-output-available", toolCallId: "call-check", output: { ok: true } }, { seq: 6 });
    respond(client, id, { type: "text-start", id: "t9" }, { seq: 7 });
    respond(client, id, { type: "text-delta", id: "t9", delta: "Here is the brief." }, { seq: 8 });
    respond(client, id, { type: "text-end", id: "t9" }, { seq: 9 });
  }

  it("keeps one reply when the re-run is live before the socket opens", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    rerunUpToALiveCheck(client, "rerun");
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(partTypes(assistants(chat)[0])).toEqual(
      expect.arrayContaining(["tool-research", "data-progress", "reasoning", "tool-check"]),
    );
    expect(chat.chat.status).not.toBe("error");

    finish(client, "rerun");
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Here is the brief."]);
    unmount();
  });

  it("keeps one reply when the socket opens before the re-run starts", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    rerunUpToALiveCheck(client, "rerun");
    finish(client, "rerun");
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Here is the brief."]);
    unmount();
  });

  it("leaves the whole reply when the stored copy and the end of the turn land in one tick", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    rerunUpToALiveCheck(client, "rerun");
    await settle();

    // The server persists the reply as the stream ends: the transcript frame lands between the
    // stream's last chunk and its `done`, with nothing in between for the screen to settle on.
    const stored: UIMessage = {
      ...committedReply(),
      parts: [
        ...committedReply().parts,
        { type: "reasoning", text: "Checking the length.", state: "done" },
        {
          type: "tool-check",
          toolCallId: "call-check",
          state: "output-available",
          input: { what: "length" },
          output: { ok: true },
        } as UIMessage["parts"][number],
        { type: "text", text: "Here is the brief.", state: "done" },
      ],
    };
    respond(client, "rerun", { type: "finish" });
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [userMessage("Prepare a brief", "u1"), stored] });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "rerun", body: "", done: true, continuation: true });
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(partTypes(assistants(chat)[0])).toEqual(
      expect.arrayContaining(["tool-research", "data-progress", "reasoning", "tool-check"]),
    );
    unmount();
  });

  it("never gives a reply's id to a copy holding less of it", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [userMessage("Prepare a brief", "u1")],
    });

    // A turn this client watches from its start, under the id it minted for it.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "watched" });
    respond(client, "watched", { type: "start" }, { continuation: false });
    respond(
      client,
      "watched",
      { type: "tool-input-available", toolCallId: "call-check", toolName: "check", input: { what: "length" } },
      { continuation: false },
    );
    await settle();

    // Storage holds the same reply under its own id, with work this client never saw.
    const stored: UIMessage = {
      id: "a-reply",
      role: "assistant",
      parts: [
        researchCall,
        progressReport,
        {
          type: "tool-check",
          toolCallId: "call-check",
          state: "input-available",
          input: { what: "length" },
        } as UIMessage["parts"][number],
      ],
    };
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [userMessage("Prepare a brief", "u1"), stored] });
    await settle();

    expect(partTypes(assistants(chat).find((m) => m.id === "a-reply"))).toEqual(
      expect.arrayContaining(["tool-research", "data-progress", "tool-check"]),
    );
    unmount();
  });

  it("keeps one reply, with no text twice, when the socket drops during a continuation", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      resyncOnReconnect: false,
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "start" }, { seq: 0 });
    respond(client, "rerun", { type: "text-start", id: "t9" }, { seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Live A." }, { seq: 2 });
    await settle();

    client.emit("close", new CloseEvent("close"));
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    // Storage has not caught up with the step the dropped socket was carrying.
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });
    respond(client, "rerun", { type: "start" }, { replay: true, seq: 0 });
    respond(client, "rerun", { type: "text-start", id: "t9" }, { replay: true, seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Live A." }, { replay: true, seq: 2 });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: " Live B." }, { seq: 3 });
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Live A. Live B."]);
    unmount();
  });

  it("shows a step's text once when a re-run writes again what a dead run already drew", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      resyncOnReconnect: false,
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    // The first run draws a step it never commits, and dies with the socket.
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "first-run" });
    endReplay(client, "first-run");
    respond(client, "first-run", { type: "start" }, { seq: 0 });
    respond(client, "first-run", { type: "text-start", id: "t2" }, { seq: 1 });
    respond(client, "first-run", { type: "text-delta", id: "t2", delta: "Words the re-run writes again." }, { seq: 2 });
    await settle();
    client.emit("close", new CloseEvent("close"));

    // The re-run is offered first, then storage's copy, which holds only the committed steps.
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });
    respond(client, "rerun", { type: "start" }, { replay: true, seq: 0 });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "text-start", id: "t9" }, { seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Words the re-run writes again." }, { seq: 2 });
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Words the re-run writes again."]);
    unmount();
  });

  it("clears a socket-closed error once the turn is live again", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: [], resume: false, resyncOnReconnect: false, onError: () => {} });

    client.emit("open", new Event("open"));
    void chat.chat.sendMessage({ text: "Prepare a brief" });
    let request: { id: string } | undefined;
    for (let i = 0; i < 8 && !request; i++) {
      await tick();
      request = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request");
    }
    respond(client, request!.id, { type: "start", messageId: "a-reply" }, { continuation: false });
    respond(client, request!.id, { type: "text-start", id: "t1" }, { continuation: false });
    respond(client, request!.id, { type: "text-delta", id: "t1", delta: "Starting." }, { continuation: false });
    await settle();
    client.emit("close", new CloseEvent("close"));
    await settle();
    expect(chat.chat.status).toBe("error");

    client.emit("open", new Event("open"));
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [committedReply()] });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "start" }, { seq: 0 });
    respond(client, "rerun", { type: "text-start", id: "t2" }, { seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t2", delta: "Going on." }, { seq: 2 });
    await settle();

    expect(chat.chat.status).not.toBe("error");
    expect(chat.chat.error).toBeUndefined();
    unmount();
  });

  it("keeps one reply when a stalled step is sent again on the same socket", async () => {
    const { chat, client, unmount } = mountChat({ onError: () => {} });

    client.emit("open", new Event("open"));
    await settle();
    void chat.chat.sendMessage({ text: "Prepare a brief" });
    let request: { id: string } | undefined;
    for (let i = 0; i < 8 && !request; i++) {
      await tick();
      request = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request");
    }
    respond(client, request!.id, { type: "start", messageId: "a-reply" }, { continuation: false });
    respond(client, request!.id, { type: "text-start", id: "t1" }, { continuation: false });
    respond(client, request!.id, { type: "text-delta", id: "t1", delta: "Starting." }, { continuation: false });
    respond(client, request!.id, { type: "text-end", id: "t1" }, { continuation: false });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: request!.id, body: "", done: true });
    await settle();

    // The server sends the step again under a request of its own, on the socket that never dropped.
    respond(client, "retry", { type: "start" }, { seq: 0 });
    respond(client, "retry", { type: "text-start", id: "t2" }, { seq: 1 });
    respond(client, "retry", { type: "text-delta", id: "t2", delta: "Going on." }, { seq: 2 });
    finish(client, "retry");
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Going on."]);
    unmount();
  });

  /** Sends a question and answers with the request id the client gave it. */
  async function sendAndRequest(chat: ReturnType<typeof useAgentChat>, client: MockClientLike): Promise<string> {
    void chat.chat.sendMessage({ text: "Prepare a brief" });
    let request: { id: string } | undefined;
    for (let i = 0; i < 8 && !request; i++) {
      await tick();
      request = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request");
    }
    return request!.id;
  }

  const userTurn = (chat: ReturnType<typeof useAgentChat>) => chat.chat.messages.filter((m) => m.role === "user");

  function continueReply(client: MockClientLike, id: string, messageId: string, text: string) {
    const target = { messageId, continuation: true };
    respond(client, id, { type: "start" }, target);
    respond(client, id, { type: "text-start", id: "more" }, target);
    respond(client, id, { type: "text-delta", id: "more", delta: text }, target);
    respond(client, id, { type: "text-end", id: "more" }, target);
  }

  it.each(["sender", "observer"].flatMap(role =>
    ["withheld", "before retry", "after retry"].map(end => ({ role, end })),
  ))("continues the stored reply for the $role with the old end $end", async ({ role, end }) => {
    const { chat, client, unmount } = mountChat({
      initialMessages: role === "sender" ? [] : [userMessage("Prepare a brief")],
      resyncOnReconnect: false, onTerminalError: () => "ignore",
    });
    const id = role === "sender" ? await sendAndRequest(chat, client) : "original";
    const original = { continuation: false };
    respond(client, id, { type: "start", messageId: "a-reply" }, original);
    respond(client, id, { type: "text-start", id: "t" }, original);
    respond(client, id, { type: "text-delta", id: "t", delta: "Starting." }, original);
    respond(client, id, { type: "text-end", id: "t" }, original);
    respond(client, id, { type: "text-start", id: "draft" }, original);
    respond(client, id, { type: "text-delta", id: "draft", delta: "Interrupted draft." }, original);
    await settle();
    const question = userTurn(chat);
    client.emit("close", new CloseEvent("close"));
    await settle();
    await openAndProbe(client);
    const snapshot = { type: "cf_agent_chat_messages", messages: [...question, committedReply()] };
    // The server went back to the last completed step while the socket was away.
    client.emitMessage(snapshot);
    client.emitMessage({ type: "cf_agent_stream_resuming", id });
    await settle();
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Interrupted draft."]);
    client.emitMessage({ type: "cf_agent_chat_recovering", id, recovering: true });
    const terminal = { type: "cf_agent_use_chat_response", id, done: true, error: true, body: "Interrupted" };
    if (end === "before retry") client.emitMessage(terminal);
    continueReply(client, "retry", "a-reply", "OK");
    if (end === "after retry") client.emitMessage(terminal);
    finish(client, "retry");
    await settle();
    expect(assistants(chat).map(texts)).toEqual([["Starting.", "OK"]]);
    expect(partTypes(assistants(chat)[0])).toContain("tool-research");
    expect(chat.chat.status).toBe("ready");
    unmount();
  });

  it("keeps live text on a same-stream resume and rolls back only the interrupted continuation", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: [committedReply()], resyncOnReconnect: false });
    const snapshot = { type: "cf_agent_chat_messages", messages: [committedReply()] };
    continueReply(client, "first", "a-reply", " Live.");
    client.emit("close", new CloseEvent("close"));
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "first" });
    client.emitMessage(snapshot);
    respond(client, "first", { type: "start" }, { messageId: "a-reply", replay: true });
    endReplay(client, "first");
    client.emitMessage(snapshot);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", " Live."]);
    finish(client, "first");
    continueReply(client, "second", "a-reply", " Cut off.");
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", " Live.", " Cut off."]);
    client.emit("close", new CloseEvent("close"));
    await settle();
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "second" });
    client.emitMessage(snapshot);
    client.emitMessage({ ...snapshot, messages: [assistantMessage("Starting. Live.", "a-reply")] });
    continueReply(client, "retry", "a-reply", " Replacement is longer.");
    finish(client, "retry");
    expect(assistants(chat).map(texts)).toEqual([["Starting. Live.", " Replacement is longer."]]);
    unmount();
  });

  function holdHistoryRead() {
    let answer!: (messages: UIMessage[]) => void;
    const pending = new Promise<Response>(resolve => {
      answer = messages => resolve(Response.json(messages));
    });
    vi.stubGlobal("fetch", () => pending);
    return answer;
  }

  it.each([
    "withheld", "ignored", "a socket list supersedes a late read", "buffered live progress",
  ])("keeps a completed step drawn after reconnect (%s)", async mode => {
    const question = userMessage("Check the record.");
    const newerList = mode === "a socket list supersedes a late read";
    const read = newerList || mode === "buffered live progress" ? holdHistoryRead() : undefined;
    const { chat, client, unmount } = mountChat({
      initialMessages: [question], resyncOnReconnect: !!read, onTerminalError: () => "ignore",
    });
    try {
      const first = committedReply();
      const target = { messageId: first.id };
      const original = (chunk: unknown) => respond(client, "original", chunk, { continuation: false });
      original({ type: "start", messageId: first.id });
      original({ type: "start-step" });
      original({ type: "text-start", id: "one" });
      original({ type: "text-delta", id: "one", delta: "Starting." });
      original({ type: "text-end", id: "one" });
      original({ type: "finish-step" });
      client.emit("close", new CloseEvent("close"));
      await openAndProbe(client);
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "original" });
      if (mode !== "buffered live progress") client.emitMessage({ type: "cf_agent_chat_messages", messages: [question, first] });
      respond(client, "original", { type: "start" }, { ...target, replay: true });
      endReplay(client, "original");
      const live = (chunk: unknown) => respond(client, "original", chunk, target);
      live({ type: "start-step" });
      live({ type: "text-start", id: "two" });
      live({ type: "text-delta", id: "two", delta: "Found a match." });
      live({ type: "text-end", id: "two" });
      live({ type: "tool-input-available", toolName: "check", toolCallId: "check-2", input: {} });
      live({ type: "tool-output-available", toolCallId: "check-2", output: { ok: true } });
      live({ type: "finish-step" });
      const committed = { ...first, parts: [...(assistants(chat)[0]?.parts ?? [])] };
      live({ type: "start-step" });
      live({ type: "text-start", id: "three" });
      live({ type: "text-delta", id: "three", delta: "Draft" });
      if (mode === "ignored") {
        client.emitMessage({ type: "cf_agent_use_chat_response", id: "original", done: true, error: true, body: "Lost" });
      }
      if (newerList) {
        client.emitMessage({ type: "cf_agent_chat_messages", messages: [question, committed] });
      }
      if (read) {
        read([question, first]);
        await settle();
      }
      const expected = ["Starting.", "Found a match.", ...(newerList ? [] : ["Draft"]), "Done."];
      function checkReply() {
        expect(assistants(chat).map(texts)).toEqual([expected]);
        expect(assistants(chat)[0]?.parts).toContainEqual(expect.objectContaining({
          toolCallId: "check-2", state: "output-available", output: { ok: true },
        }));
      }
      continueReply(client, "next", first.id, "Done.");
      checkReply();
      finish(client, "next");
      checkReply();
    } finally {
      vi.unstubAllGlobals();
      unmount();
    }
  });

  it("continues from live text written since the snapshot after an ignored end", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [committedReply()], resyncOnReconnect: false, onTerminalError: () => "ignore",
    });
    continueReply(client, "middle", "a-reply", " Live.");
    client.emit("close", new CloseEvent("close"));
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [committedReply()] });
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "middle" });
    respond(client, "middle", { type: "start" }, { messageId: "a-reply", replay: true });
    endReplay(client, "middle");
    respond(client, "middle", { type: "text-start", id: "more" });
    respond(client, "middle", { type: "text-delta", id: "more", delta: " More." });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "middle", done: true, error: true, body: "Lost" });
    continueReply(client, "last", "a-reply", " End.");
    const expected = "Starting. Live. More. End.";
    expect(texts(assistants(chat)[0]).join("")).toBe(expected);
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [assistantMessage(expected, "a-reply")] });
    finish(client, "last");
    expect(texts(assistants(chat)[0]).join("")).toBe(expected);
    unmount();
  });

  it("keeps a reply updated over the socket while a history read is in flight", async () => {
    const read = holdHistoryRead();
    const { chat, client, unmount } = mountChat({ initialMessages: [committedReply()] });
    try {
      continueReply(client, "original", "a-reply", " Draft.");
      client.emit("close", new CloseEvent("close"));
      await openAndProbe(client);
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "original" });
      client.emitMessage({ type: "cf_agent_message_updated", message: assistantMessage("Verified.", "a-reply") });
      read([committedReply()]);
      await settle();
      continueReply(client, "next", "a-reply", " Done.");
      finish(client, "next");
      expect(assistants(chat).map(texts)).toEqual([["Verified.", " Done."]]);
    } finally {
      vi.unstubAllGlobals();
      unmount();
    }
  });

  it("keeps the tool continuation returned by a slow history read", async () => {
    const read = holdHistoryRead();
    const tool = { type: "tool-echo", toolCallId: "call", input: { word: "hello" } } as const;
    const pending: UIMessage = {
      id: "a-reply", role: "assistant", parts: [{ ...tool, state: "input-available" }],
    };
    const answered: UIMessage = {
      ...pending, parts: [{ ...tool, state: "output-available", output: "hello" }],
    };
    const { chat, client, unmount } = mountChat({ initialMessages: [pending] });
    try {
      vi.useFakeTimers();
      client.emit("close", new CloseEvent("close"));
      client.emit("open", new Event("open"));
      await pause();
      const probe = client.lastSentOfType("cf_agent_stream_resume_request");
      client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
      await pause();
      await chat.addToolOutput({ tool: "echo", toolCallId: "call", output: "hello" });
      client.emitMessage({ type: "cf_agent_message_updated", message: answered });
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "answer" });
      continueReply(client, "answer", pending.id, "The answer.");
      finish(client, "answer");
      await vi.advanceTimersByTimeAsync(3_100);
      expect(assistants(chat).map(texts)).toEqual([["The answer."]]);

      // The origin gets no final socket list. The read includes both the tool result and the reply.
      read([{ ...answered, parts: [...answered.parts, { type: "text", text: "The answer." }] }]);
      await pause();
      expect(assistants(chat).map(texts)).toEqual([["The answer."]]);
    } finally {
      vi.unstubAllGlobals();
      unmount();
    }
  });

  it.each(["a resumed step", "a socket update"])("keeps %s when older history lands after the reconnect deadline", async activity => {
    const live = activity === "a resumed step";
    const read = holdHistoryRead();
    const original = committedReply();
    const merge = vi.fn((shown: UIMessage[], stored: UIMessage[]) =>
      texts(shown[0]).join("").length > texts(stored[0]).join("").length ? shown : stored,
    );
    const { chat, client, unmount } = mountChat({ initialMessages: [original], mergeMessages: merge });
    try {
      respond(client, "original", { type: "start" }, { messageId: original.id });
      vi.useFakeTimers();
      client.emit("close", new CloseEvent("close"));
      client.emit("open", new Event("open"));
      await pause();
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "original" });
      respond(client, "original", { type: "start" }, { messageId: original.id, replay: true });
      endReplay(client, "original");
      await vi.advanceTimersByTimeAsync(3_100);
      if (live) {
        respond(client, "original", { type: "start-step" });
        respond(client, "original", { type: "text-start", id: "step" });
        respond(client, "original", { type: "text-delta", id: "step", delta: "Found a match." });
        respond(client, "original", { type: "text-end", id: "step" });
        respond(client, "original", { type: "finish-step" });
      } else {
        client.emitMessage({ type: "cf_agent_message_updated", message: assistantMessage("Verified result.", original.id) });
      }
      const expected = live ? ["Starting.", "Found a match."] : ["Verified result."];
      expect(assistants(chat).map(texts)).toEqual([expected]);
      read([original]);
      await pause();
      expect(merge.mock.calls.at(-1)?.[1]).toEqual([original]);
      expect(assistants(chat).map(texts)).toEqual([expected]);
      continueReply(client, "next", original.id, "Done.");
      expect(assistants(chat).map(texts)).toEqual([[...expected, "Done."]]);
      finish(client, "next");
      expect(assistants(chat).map(texts)).toEqual([[...expected, "Done."]]);
    } finally {
      vi.unstubAllGlobals();
      unmount();
    }
  });

  it("keeps two recovering replies separate when the newer one restarts first", async () => {
    const { chat, client, unmount } = mountChat({
      initialMessages: [assistantMessage("A", "a"), assistantMessage("B", "b")], resyncOnReconnect: false,
      // Both partials remain visible until their respective continuations start.
      mergeMessages: (shown) => shown,
    });
    for (const id of ["a", "b"]) {
      continueReply(client, id, id, " stale");
      client.emit("close", new CloseEvent("close"));
      await settle();
      await openAndProbe(client);
      client.emitMessage({ type: "cf_agent_stream_resuming", id });
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [assistantMessage("A", "a"), assistantMessage("B", "b")] });
      client.emitMessage({ type: "cf_agent_chat_recovering", id, recovering: true });
      await settle();
    }
    expect(assistants(chat).map(texts)).toEqual([["A", " stale"], ["B", " stale"]]);
    continueReply(client, "retry-b", "b", " second");
    finish(client, "retry-b");
    expect(assistants(chat).map(texts)).toEqual([["A", " stale"], ["B", " second"]]);
    continueReply(client, "retry-a", "a", " first");
    finish(client, "retry-a");
    expect(assistants(chat).map(texts)).toEqual([["A", " first"], ["B", " second"]]);
    unmount();
  });

  it("keeps text a replay drew before a second drop cut it short", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      resyncOnReconnect: false,
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    respond(client, "rerun", { type: "start" }, { replay: true, seq: 0 });
    respond(client, "rerun", { type: "text-start", id: "t9" }, { replay: true, seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Replayed." }, { replay: true, seq: 2 });
    await settle();

    // The socket drops before the replay ends, so none of it reached the transcript.
    client.emit("close", new CloseEvent("close"));
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });
    respond(client, "rerun", { type: "start" }, { replay: true, seq: 0 });
    respond(client, "rerun", { type: "text-start", id: "t9" }, { replay: true, seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Replayed." }, { replay: true, seq: 2 });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: " Live." }, { seq: 3 });
    await settle();

    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Replayed. Live."]);
    unmount();
  });

  it("keeps a part a transcript adds to the streaming reply when the turn's end follows it", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      initialMessages: [userMessage("Prepare a brief", "u1"), assistantMessage("Base.", "a-reply")],
    });

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "start" }, { seq: 0 });
    respond(client, "rerun", { type: "text-start", id: "t9" }, { seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Answer." }, { seq: 2 });
    await settle();

    // The same text, and one part this client never drew.
    const stored: UIMessage = { ...assistants(chat)[0]!, parts: [...assistants(chat)[0]!.parts, progressReport] };
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [userMessage("Prepare a brief", "u1"), stored] });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "rerun", body: "", done: true, continuation: true });
    await settle();

    expect(partTypes(assistants(chat)[0])).toContain("data-progress");
    expect(texts(assistants(chat)[0])).toEqual(["Base.", "Answer."]);
    unmount();
  });

  it("keeps one reply, with no text twice, when the socket blips under the client's own turn", async () => {
    const { chat, client, unmount } = mountChat({ onError: () => {}, resyncOnReconnect: false });

    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    const sent = await sendAndRequest(chat, client);
    const own = (chunk: unknown, extra: Record<string, unknown> = {}) =>
      respond(client, sent, chunk, { continuation: false, ...extra });
    own({ type: "start", messageId: "a-reply" }, { seq: 0 });
    own({ type: "text-start", id: "t1" }, { seq: 1 });
    own({ type: "text-delta", id: "t1", delta: "The fee is" }, { seq: 2 });
    await settle();

    client.emit("close", new CloseEvent("close"));
    await settle();
    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: sent });
    // Storage holds the question; the reply is not written until the turn ends.
    client.emitMessage({ type: "cf_agent_chat_messages", messages: userTurn(chat) });
    own({ type: "start", messageId: "a-reply" }, { replay: true, seq: 0 });
    own({ type: "text-start", id: "t1" }, { replay: true, seq: 1 });
    own({ type: "text-delta", id: "t1", delta: "The fee is" }, { replay: true, seq: 2 });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: sent, body: "", replay: true, replayComplete: true });
    await settle();
    expect(chat.chat.status).not.toBe("error");
    own({ type: "text-delta", id: "t1", delta: " four hundred dollars." }, { seq: 3 });
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["The fee is four hundred dollars."]);
    expect(chat.chat.status).not.toBe("error");
    unmount();
  });

  it("keeps the client's reply through a blip whose first replacement closed before its probe was answered", async () => {
    const { chat, client, unmount } = mountChat({ onError: () => {}, resyncOnReconnect: false });

    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    const sent = await sendAndRequest(chat, client);
    const own = (chunk: unknown, extra: Record<string, unknown> = {}) => respond(client, sent, chunk, { continuation: false, ...extra });
    own({ type: "start", messageId: "a-reply" }, { seq: 0 });
    own({ type: "text-start", id: "t1" }, { seq: 1 });
    own({ type: "text-delta", id: "t1", delta: "The fee is" }, { seq: 2 });
    await settle();

    vi.useFakeTimers();
    client.emit("close", new CloseEvent("close"));
    await pause();
    // A replacement that closes before the server answers its probe, which times out while the
    // socket is still away.
    client.emit("open", new Event("open"));
    await pause();
    client.emit("close", new CloseEvent("close"));
    await vi.advanceTimersByTimeAsync(6_000);

    client.emit("open", new Event("open"));
    await pause();
    client.emitMessage({ type: "cf_agent_chat_messages", messages: userTurn(chat) });
    await pause();
    expect(texts(assistants(chat)[0])).toEqual(["The fee is"]);

    client.emitMessage({ type: "cf_agent_stream_resuming", id: sent });
    own({ type: "start", messageId: "a-reply" }, { replay: true, seq: 0 });
    own({ type: "text-start", id: "t1" }, { replay: true, seq: 1 });
    own({ type: "text-delta", id: "t1", delta: "The fee is" }, { replay: true, seq: 2 });
    own({ type: "text-delta", id: "t1", delta: " four hundred" }, { replay: true, seq: 3 });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: sent, body: "", replay: true, replayComplete: true });
    own({ type: "text-delta", id: "t1", delta: " dollars." }, { seq: 4 });
    await pause();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["The fee is four hundred dollars."]);
    expect(chat.chat.status).not.toBe("error");
    unmount();
  });

  /** A run observed from the start that draws a step it never commits, then dies with the socket. */
  async function drawDeadStep(client: MockClientLike) {
    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "first-run" });
    endReplay(client, "first-run");
    respond(client, "first-run", { type: "start" }, { seq: 0 });
    respond(client, "first-run", { type: "text-start", id: "t2" }, { seq: 1 });
    respond(client, "first-run", { type: "text-delta", id: "t2", delta: "Words the re-run writes again." }, { seq: 2 });
    await settle();
    client.emit("close", new CloseEvent("close"));
    await openAndProbe(client);
  }

  function rerunsTheDeadStep(client: MockClientLike) {
    respond(client, "rerun", { type: "start" }, { replay: true, seq: 0 });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "text-start", id: "t9" }, { seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Words the re-run writes again." }, { seq: 2 });
  }

  it("shows a re-run's step once when storage arrives before the re-run is offered", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      resyncOnReconnect: false,
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await drawDeadStep(client);
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    rerunsTheDeadStep(client);
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Words the re-run writes again."]);
    unmount();
  });

  it("shows a re-run's step once when its chunks arrive before storage", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      resyncOnReconnect: false,
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await drawDeadStep(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    rerunsTheDeadStep(client);
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Starting.", "Words the re-run writes again."]);
    unmount();
  });

  it("drops a reply a dead run drew before storage held any of it, when the turn runs again", async () => {
    const { chat, client, unmount } = mountChat({ onError: () => {}, resyncOnReconnect: false });

    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    const sent = await sendAndRequest(chat, client);
    respond(client, sent, { type: "start", messageId: "a-reply" }, { continuation: false, seq: 0 });
    respond(client, sent, { type: "text-start", id: "t1" }, { continuation: false, seq: 1 });
    respond(client, sent, { type: "text-delta", id: "t1", delta: "Words the" }, { continuation: false, seq: 2 });
    await settle();
    client.emit("close", new CloseEvent("close"));
    await settle();

    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    client.emitMessage({ type: "cf_agent_chat_messages", messages: userTurn(chat) });
    respond(client, "rerun", { type: "start", messageId: "a-reply" }, { continuation: false, replay: true, seq: 0 });
    client.emitMessage({
      type: "cf_agent_use_chat_response",
      id: "rerun",
      body: "",
      replay: true,
      replayComplete: true,
    });
    respond(client, "rerun", { type: "text-start", id: "t9" }, { continuation: false, seq: 1 });
    respond(
      client,
      "rerun",
      { type: "text-delta", id: "t9", delta: "Words the re-run writes." },
      { continuation: false, seq: 2 },
    );
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Words the re-run writes."]);
    unmount();
  });

  /** Lets queued work run, by the fake clock when one is installed. */
  async function pause(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(1) : tick());
    }
  }

  /** A run observed from the start draws `Live.` into the stored reply, then the socket drops and reopens. */
  async function dropWhileDrawing(client: MockClientLike, beforeDrop?: () => void) {
    await openAndProbe(client);
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "run" });
    endReplay(client, "run");
    respond(client, "run", { type: "start" }, { seq: 0 });
    respond(client, "run", { type: "text-start", id: "t2" }, { seq: 1 });
    respond(client, "run", { type: "text-delta", id: "t2", delta: "Live." }, { seq: 2 });
    await settle();

    beforeDrop?.();
    client.emit("close", new CloseEvent("close"));
    client.emit("open", new Event("open"));
    await pause();
  }

  const baseReply = (parts: UIMessage["parts"] = [{ type: "text", text: "Base." }]): UIMessage => ({
    id: "a-reply",
    role: "assistant",
    parts,
  });

  function mountDrawn() {
    return mountChat({
      onError: () => {},
      resyncOnReconnect: false,
      initialMessages: [userMessage("Prepare a brief", "u1"), baseReply()],
    });
  }

  function rerunRewrites(client: MockClientLike) {
    respond(client, "rerun", { type: "start" }, { replay: true, seq: 0 });
    endReplay(client, "rerun");
    respond(client, "rerun", { type: "text-start", id: "t9" }, { seq: 1 });
    respond(client, "rerun", { type: "text-delta", id: "t9", delta: "Live. Final." }, { seq: 2 });
  }

  it("keeps a reply storage has not written when a second transcript arrives before the same stream is offered", async () => {
    const { chat, client, unmount } = mountDrawn();

    await dropWhileDrawing(client);
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [userMessage("Prepare a brief", "u1")] });
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [userMessage("Prepare a brief", "u1")] });
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "run" });
    respond(client, "run", { type: "start" }, { replay: true, seq: 0 });
    respond(client, "run", { type: "text-start", id: "t2" }, { replay: true, seq: 1 });
    respond(client, "run", { type: "text-delta", id: "t2", delta: "Live." }, { replay: true, seq: 2 });
    endReplay(client, "run");
    respond(client, "run", { type: "text-delta", id: "t2", delta: " Tail." }, { seq: 3 });
    await settle();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Base.", "Live. Tail."]);
    unmount();
  });

  it("settles against the later of two transcripts that arrive before a re-run is offered", async () => {
    const { chat, client, unmount } = mountDrawn();

    await dropWhileDrawing(client);
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), baseReply()],
    });
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [
        userMessage("Prepare a brief", "u1"),
        baseReply([{ type: "text", text: "Base. New." }, progressReport]),
      ],
    });
    expect(texts(assistants(chat)[0])).toEqual(["Base.", "Live."]);

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    await settle();

    expect(texts(assistants(chat)[0])).toEqual(["Base. New."]);
    expect(partTypes(assistants(chat)[0])).toContain("data-progress");
    unmount();
  });

  it.each([
    ["storage answers in time", false],
    ["storage answers late too", true],
  ])("shows a re-run's step once when it is offered after the reconnect deadline, %s", async (_, lateSnapshot) => {
    const { chat, client, unmount } = mountDrawn();

    await dropWhileDrawing(client, () => vi.useFakeTimers());
    const stored = { type: "cf_agent_chat_messages", messages: [userMessage("Prepare a brief", "u1"), baseReply()] };
    if (!lateSnapshot) {
      client.emitMessage(stored);
    }
    await vi.advanceTimersByTimeAsync(3_100);
    if (lateSnapshot) {
      client.emitMessage(stored);
    }

    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    rerunRewrites(client);
    await pause();

    expect(assistants(chat).map((m) => m.id)).toEqual(["a-reply"]);
    expect(texts(assistants(chat)[0])).toEqual(["Base.", "Live. Final."]);
    unmount();
  });

  it("keeps a finished stream's stored work and outcome when its final transcript arrives after its end", async () => {
    const { chat, client, unmount } = mountDrawn();

    await dropWhileDrawing(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "run" });
    respond(client, "run", { type: "start" }, { replay: true, seq: 0 });
    endReplay(client, "run");
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "run", body: "", done: true, continuation: true });
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [
        userMessage("Prepare a brief", "u1"),
        {
          ...baseReply([{ type: "text", text: "Base." }, { type: "text", text: "Live." }, progressReport]),
          metadata: { turn: "done" },
        },
      ],
    });
    await settle();

    expect(texts(assistants(chat)[0])).toEqual(["Base.", "Live."]);
    expect(partTypes(assistants(chat)[0])).toContain("data-progress");
    expect(assistants(chat)[0]?.metadata).toEqual({ turn: "done" });
    unmount();
  });

  it("keeps the text a stream drew past storage and the work storage added, when the same stream carries on", async () => {
    const { chat, client, unmount } = mountDrawn();

    await dropWhileDrawing(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "run" });
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), baseReply([{ type: "text", text: "Base." }, progressReport])],
    });
    respond(client, "run", { type: "start" }, { replay: true, seq: 0 });
    respond(client, "run", { type: "text-start", id: "t2" }, { replay: true, seq: 1 });
    respond(client, "run", { type: "text-delta", id: "t2", delta: "Live." }, { replay: true, seq: 2 });
    endReplay(client, "run");
    respond(client, "run", { type: "text-delta", id: "t2", delta: " Tail." }, { seq: 3 });
    await settle();

    expect(texts(assistants(chat)[0])).toEqual(["Base.", "Live. Tail."]);
    expect(partTypes(assistants(chat)[0])).toContain("data-progress");
    unmount();
  });

  it.each([
    ["the client clears it", true],
    ["the server clears it", false],
  ])("keeps history cleared during a reconnect cleared when %s", async (_, local) => {
    const { chat, client, unmount } = mountDrawn();

    await dropWhileDrawing(client);
    client.emitMessage({
      type: "cf_agent_chat_messages",
      messages: [userMessage("Prepare a brief", "u1"), baseReply()],
    });
    if (local) {
      chat.clearHistory();
    }
    client.emitMessage({ type: "cf_agent_chat_clear" });
    const probe = client.lastSentOfType<{ probeId: string }>("cf_agent_stream_resume_request");
    client.emitMessage({ type: "cf_agent_stream_resume_none", probeId: probe?.probeId });
    await settle();

    expect(chat.chat.messages).toEqual([]);
    unmount();
  });

  it("stops a re-run the client came back to", async () => {
    const { chat, client, unmount } = mountChat({
      onError: () => {},
      initialMessages: [userMessage("Prepare a brief", "u1"), committedReply()],
    });

    await openAndProbe(client);
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "rerun" });
    endReplay(client, "rerun");
    await settle();

    await chat.stop();

    expect(client.lastSentOfType<{ id: string }>("cf_agent_chat_request_cancel")?.id).toBe("rerun");
    unmount();
  });
});

describe("useAgentChat — named continuations", () => {
  it.each([true, false])("writes to the named reply even when it is missing (present: %s)", (present) => {
    const { client, chat, unmount } = mountChat({
      initialMessages: [...(present ? [assistantMessage("First", "target")] : []), assistantMessage("Other")],
    });
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "request" });
    for (const chunk of [
      { type: "start" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: " continued" },
    ]) {
      client.emitMessage({
        type: "cf_agent_use_chat_response", id: "request", body: JSON.stringify(chunk),
        continuation: true, messageId: "target", replay: true,
      });
    }
    const control = { type: "cf_agent_use_chat_response", id: "request", body: "", continuation: true };
    client.emitMessage({ ...control, replay: true, replayComplete: true });
    client.emitMessage({ ...control, done: true });
    expect(chat.chat.messages.find((m) => m.id === "a1")).toEqual(assistantMessage("Other"));
    expect(chat.chat.messages.find((m) => m.id === "target")?.parts.map(p => p.type === "text" && p.text))
      .toEqual(present ? ["First", " continued"] : [" continued"]);
    unmount();
  });
});

describe("useAgentChat — terminal errors", () => {
  const response = "cf_agent_use_chat_response";
  const failure = { type: response, body: "Interrupted", error: true, done: true, messageIds: ["u1"] };
  const partial = (client: MockSocket, id: string, replay = false) => {
    let seq = 0;
    for (const chunk of [
      { type: "start", messageId: "reply" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "Partial" },
    ]) {
      client.emitMessage({ type: response, id, seq: seq++, done: false, ...(replay && { replay }), body: JSON.stringify(chunk) });
    }
  };

  const question = userMessage("Hello");
  const reply = assistantMessage("Partial", "reply");
  const later = [userMessage("Next", "u2"), assistantMessage("Finished", "a2")];
  const replayedEnd = { ...failure, replay: true, outcome: "error" };
  const offer = async (client: MockSocket, id: string) => {
    const probeId = client.lastSentOfType("cf_agent_stream_resume_request")?.probeId;
    expect(probeId).toBeTruthy();
    client.emitMessage({ type: "cf_agent_stream_resuming", id, probeId });
    await tick();
    expect(client.lastSentOfType("cf_agent_stream_resume_ack")?.id).toBe(id);
  };

  function aiChat0123Replay(client: MockSocket, id: string, path: string) {
    if (path !== "end") partial(client, id, true);
    if (path === "liveAfter") client.emitMessage({ type: response, id, body: "", replay: true, replayComplete: true });
    return { ...failure, id };
  }

  function aiChat0126Replay(client: MockSocket, id: string, path: string) {
    if (path === "liveAfter") {
      partial(client, id, true);
      client.emitMessage({ type: response, id, body: "", replay: true, replayComplete: true });
      return { ...failure, id, outcome: "error" };
    }
    if (path === "clear") partial(client, id, true);
    return { ...replayedEnd, id };
  }

  const arrivals = [
    { path: "live", fails: true }, { path: "end", fails: true },
    { path: "saved", fails: true, only: 3 }, { path: "liveAfter", fails: true },
    { path: "load", fails: false }, { path: "blip", fails: false },
    { path: "repeat", fails: false }, { path: "cancel", fails: false },
    { path: "reader", fails: true }, { path: "explicit", fails: true },
    { path: "other", fails: false }, { path: "clear", fails: false },
    { path: "remoteClear", fails: false }, { path: "window", fails: false, only: 6 },
    { path: "unrelated", fails: true }, { path: "probe", fails: true, only: 6 },
    { path: "observedProbe", fails: false, only: 6 }, { path: "older", fails: true, only: 6 },
  ];
  const cases = arrivals.flatMap(({ path, fails, only }) =>
    (only ? [only] : [3, 6]).flatMap(version =>
      ["default", "fail", "ignore", "throw"].map(mode => ({ path, fails, version, mode })),
    ),
  );

  it.each(cases)("$path 0.12.$version $mode", async ({ path, fails, version, mode }) => {
    for (const continuation of [false, true]) {
      const onTerminalError = vi.fn<NonNullable<UseAgentChatOptions["onTerminalError"]>>(() => {
        if (mode === "throw") throw new Error("callback failure");
        return mode === "fail" ? "fail" : "ignore";
      });
      const onError = vi.fn();
      const observer = ["load", "window", "blip", "other", "observedProbe", "explicit"].includes(path);
      const { chat, client, unmount } = mountChat({
        initialMessages: observer && path !== "window" ? [question] : [], resyncOnReconnect: false, onError,
        onTerminalError: mode === "default" ? undefined : onTerminalError,
      });
      let id = "previous";
      let sent: Promise<void> | undefined;
      if (!observer) {
        sent = chat.chat.sendMessage(question);
        await tick();
        id = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request")!.id;
      }
      if (!observer || path === "other") {
        partial(client, id);
        await tick();
      }
      if (path === "observedProbe") client.emitMessage({ type: "cf_agent_stream_resuming", id });
      if (path === "repeat") {
        client.emitMessage({ ...failure, id });
        await sent;
        expect(chat.chat.status).toBe(mode === "ignore" ? "ready" : "error");
        chat.chat.clearError();
      }
      if (path === "cancel") await chat.stop();

      if (path === "remoteClear") client.emitMessage({ type: "cf_agent_chat_clear" });
      const cleared = path === "remoteClear" || path === "clear";
      const live = ["live", "cancel", "other", "remoteClear"].includes(path);
      const direct = path === "probe" || path === "observedProbe";
      const extra = path === "older" || (path === "blip" && version === 6) ? later : [];
      let end = { ...failure, id };
      if (live) {
        if (path === "cancel" && version === 6) end = { ...replayedEnd, id };
      } else {
        if (!["load", "window", "explicit"].includes(path)) {
          client.emit("close", new CloseEvent("close"));
          await sent;
        }
        if (path === "reader" || path === "explicit") sent = chat.chat.resumeStream();
        client.emit("open", new Event("open"));
        await tick();
        if (path !== "repeat") expect(onError).not.toHaveBeenCalled();
        if (!observer && path !== "repeat") {
          expect(client.lastSentOfType("cf_agent_stream_resume_request")?.requestIds).toEqual([id]);
        }
        if (!direct) await offer(client, id);
        if (version === 6 && path !== "liveAfter") {
          const messages = path === "window" ? [reply] : [question, reply, ...extra];
          client.emitMessage({ type: "cf_agent_chat_messages", messages });
          await tick();
        }
        if (path === "clear") chat.clearHistory();
        if (path === "unrelated") {
          client.emitMessage({ type: response, id: "other", body: "", replay: true, replayComplete: true });
        }
        end = version === 3 ? aiChat0123Replay(client, id, path) : aiChat0126Replay(client, id, path);
        if (path !== "repeat") expect(onError).not.toHaveBeenCalled();
      }

      client.emitMessage(end);
      if (direct) {
        await tick();
        const probeId = client.lastSentOfType("cf_agent_stream_resume_request")?.probeId;
        client.emitMessage({ type: "cf_agent_stream_resume_none", probeId });
      }
      await sent;
      await tick();
      const failed = fails && mode !== "ignore";
      expect(chat.chat.status).toBe(failed ? "error" : "ready");
      expect(chat.chat.error?.message).toBe(failed ? "Interrupted" : undefined);
      const before = cleared ? [] : path === "window" ? ["reply"] : ["u1", "reply", ...extra.map(m => m.id)];
      expect(chat.chat.messages.map(m => m.id)).toEqual(before);
      if (!cleared) expect(chat.chat.messages.find(m => m.id === "reply")?.parts[0]).toMatchObject({ text: "Partial" });
      client.emitMessage(end);
      await tick();
      expect(chat.chat.status).toBe(failed ? "error" : "ready");
      if (failed || (path === "repeat" && mode !== "ignore")) {
        expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Interrupted" }));
      } else expect(onError).not.toHaveBeenCalled();
      if (mode !== "default") expect(onTerminalError).toHaveBeenCalledExactlyOnceWith({ requestId: id, body: "Interrupted" });

      const next = cleared ? id : "next";
      for (const chunk of [
        { type: "start", messageId: continuation ? "reply" : "fresh" },
        { type: "text-start", id: "more" },
        { type: "text-delta", id: "more", delta: "Answer" },
      ]) {
        client.emitMessage({ type: response, id: next, body: JSON.stringify(chunk),
          ...(continuation && { continuation, messageId: "reply" }) });
      }
      const expected = continuation || cleared ? before :
        mode === "ignore" ? before.map(value => value === "reply" ? "fresh" : value) : [...before, "fresh"];
      if (!extra.length) expect(chat.chat.messages.map(m => m.id)).toEqual(expected);
      client.emitMessage({ type: response, id: next, body: "", done: true, continuation,
        ...(!continuation && { messageIds: [question.id] }) });
      expect(chat.chat.messages.map(m => m.id)).toEqual(expected);
      if (!cleared) {
        const updated = chat.chat.messages.find(m => m.id === (continuation ? "reply" : "fresh"));
        expect(updated?.parts.map(p => p.type === "text" && p.text)).toEqual(continuation ? ["Partial", "Answer"] : ["Answer"]);
        if (extra.length) expect(chat.chat.messages.find(m => m.id === "a2")).toEqual(later[1]);
      }
      unmount();
    }
  });

  function giveUp(client: MockClientLike) {
    const options = client.options;
    if (!options || typeof options !== "object" || !("onConnectionError" in options)
      || typeof options.onConnectionError !== "function") throw new Error("Missing connection error handler");
    options.onConnectionError(new Error("Connection failed"));
  }

  async function drop({ chat, client }: MountedChat) {
    const sent = chat.chat.sendMessage(question);
    await tick();
    const id = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request")!.id;
    partial(client, id);
    await tick();
    client.emit("close", new CloseEvent("close"));
    await sent;
    return id;
  }

  function answer(client: MockSocket, id: string, messageId: string) {
    for (const chunk of [
      { type: "start", messageId },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "Answer" },
    ]) client.emitMessage({ type: response, id, body: JSON.stringify(chunk) });
  }

  function complete(client: MockSocket, id: string, version: number, questionId = question.id) {
    client.emitMessage({ type: response, id, done: true, body: "",
      messageIds: [questionId], ...(version === 6 && { outcome: "completed" }) });
  }

  const recoveryCases = ["idle", "timeout", "flap", "giveUp", "idleEnd", "newer"].flatMap(path =>
    [3, 6].flatMap(version => ["success", "default", "fail", "ignore", "throw"]
      .filter(mode => path !== "idleEnd" || mode !== "success")
      .map(mode => ({ path, version, mode }))),
  );

  it.each(recoveryCases)("$path 0.12.$version $mode", async ({ path, version, mode }) => {
    const onTerminalError = vi.fn<NonNullable<UseAgentChatOptions["onTerminalError"]>>(() => {
      if (mode === "throw") throw new Error("callback failure");
      return mode === "fail" ? "fail" : "ignore";
    });
    const onError = vi.fn();
    const policy = mode !== "default" && mode !== "success";
    const mounted = mountChat({ initialMessages: [], resyncOnReconnect: false, onError,
      onTerminalError: policy ? onTerminalError : undefined });
    const { chat, client, unmount } = mounted;
    const id = await drop(mounted);
    const socketError = "WebSocket closed mid-stream";
    const reported = !["flap", "newer"].includes(path);
    if (path === "giveUp") {
      giveUp(client);
      expect(chat.chat.error?.message).toBe(socketError);
    }
    vi.useFakeTimers();
    client.emit("open", new Event("open"));
    await vi.advanceTimersByTimeAsync(0);
    if (path === "idle" || path === "idleEnd") {
      const probeId = client.lastSentOfType("cf_agent_stream_resume_request")?.probeId;
      client.emitMessage({ type: "cf_agent_stream_resume_none", probeId });
    }
    if (path === "flap") {
      client.emit("close", new CloseEvent("close"));
      client.emit("open", new Event("open"));
    }
    await vi.advanceTimersByTimeAsync(path === "timeout" ? 5300 : path === "newer" ? 0 : 3100);
    vi.useRealTimers();
    if (reported && path !== "giveUp") {
      expect(chat.chat.status).toBe("error");
      expect(chat.chat.error?.message).toBe(socketError);
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: socketError }));
    }
    await offer(client, id);
    let second: Promise<void> | undefined;
    let end = { ...failure, id };
    if (path === "idleEnd") {
      if (version === 6) client.emitMessage({ type: "cf_agent_chat_messages", messages: [question, reply] });
      end = version === 3 ? aiChat0123Replay(client, id, "saved") : aiChat0126Replay(client, id, "end");
    } else {
      end = version === 3 ? aiChat0123Replay(client, id, "liveAfter") : aiChat0126Replay(client, id, "liveAfter");
      if (path === "newer") {
        second = chat.chat.sendMessage(later[0]);
      } else {
        client.emitMessage({ type: response, id, seq: 3,
          body: JSON.stringify({ type: "text-delta", id: "text", delta: " more" }) });
      }
      await tick();
      expect(chat.chat.status).toBe(second ? "submitted" : "ready");
      expect(chat.chat.error).toBeUndefined();
      expect(chat.chat.messages[1]?.parts[0]).toMatchObject({ text: second ? "Partial" : "Partial more" });
    }
    if (!reported) expect(onError).not.toHaveBeenCalled();
    for (let n = 0; n < 2; n++) {
      if (mode === "success") complete(client, id, version);
      else client.emitMessage(end);
      await tick();
    }
    const failed = mode !== "success" && mode !== "ignore";
    expect(chat.chat.status).toBe(second ? "submitted" : failed ? "error" : "ready");
    expect(chat.chat.error?.message).toBe(!second && failed ? "Interrupted" : undefined);
    expect(chat.chat.messages.map(m => m.id)).toEqual(second ? ["u1", "reply", "u2"] : ["u1", "reply"]);
    expect(chat.chat.messages[1]?.parts[0]).toMatchObject({ text: second || path === "idleEnd" ? "Partial" : "Partial more" });
    if (reported || failed) {
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: reported ? socketError : "Interrupted" }));
    } else expect(onError).not.toHaveBeenCalled();
    if (policy) expect(onTerminalError).toHaveBeenCalledExactlyOnceWith({ requestId: id, body: "Interrupted" });
    else expect(onTerminalError).not.toHaveBeenCalled();
    if (second) {
      const next = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request")!.id;
      answer(client, next, "a2");
      complete(client, next, version, "u2");
      await second;
      expect(chat.chat.status).toBe("ready");
      expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", "reply", "u2", "a2"]);
    }
    unmount();
  });

  it.each([3, 6].flatMap(version => ["clean", "error"].map(end => ({ version, end }))))(
    "lateOffer 0.12.$version $end keeps the newer send pending and cancellable", async ({ version, end }) => {
      const onError = vi.fn();
      const onTerminalError = vi.fn<NonNullable<UseAgentChatOptions["onTerminalError"]>>(() => "fail");
      const mounted = mountChat({ initialMessages: [], resyncOnReconnect: false, onError, onTerminalError });
      const { chat, client, unmount } = mounted;
      const id = await drop(mounted);
      client.emit("open", new Event("open"));
      await tick();
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [question, reply] });
      const probeId = client.lastSentOfType("cf_agent_stream_resume_request")?.probeId;
      client.emitMessage({ type: "cf_agent_stream_resume_none", probeId });
      await tick();
      expect(chat.chat.error?.message).toBe("WebSocket closed mid-stream");
      const second = chat.chat.sendMessage(later[0]);
      await tick();
      const next = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request")!.id;
      await offer(client, id);
      const error = version === 3 ? aiChat0123Replay(client, id, "liveAfter") : aiChat0126Replay(client, id, "liveAfter");
      if (end === "clean") complete(client, id, version);
      else client.emitMessage(error);
      await tick();
      expect(chat.chat.status).toBe("submitted");
      expect(chat.chat.error).toBeUndefined();
      expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", "reply", "u2"]);
      expect(onError).toHaveBeenCalledOnce();
      expect(onTerminalError).toHaveBeenCalledTimes(end === "clean" ? 0 : 1);
      await chat.stop();
      expect(client.lastSentOfType("cf_agent_chat_request_cancel")?.id).toBe(next);
      await second;
      unmount();
    },
  );

  function observedChat(initialMessages: UIMessage[]) {
    const onError = vi.fn();
    const onTerminalError = vi.fn<NonNullable<UseAgentChatOptions["onTerminalError"]>>(() => "ignore");
    const mounted = mountChat({ initialMessages, resyncOnReconnect: false, onError, onTerminalError });
    function checkResult(decisions: number) {
      expect(mounted.chat.chat.status).toBe("ready");
      expect(mounted.chat.chat.error).toBeUndefined();
      expect(onError).not.toHaveBeenCalled();
      expect(onTerminalError).toHaveBeenCalledTimes(decisions);
    }
    return { ...mounted, checkResult };
  }

  it.each([3, 6])("betweenWithIds 0.12.%i ignore", (version) => {
    const { chat, client, unmount, checkResult } = observedChat([question]);
    partial(client, "previous");
    client.emitMessage({ ...failure, id: "previous" });
    client.emitMessage({ type: "cf_agent_chat_messages", messages: [question, reply, later[0]] });
    answer(client, "other", "a2");
    expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", "reply", "u2", "a2"]);
    complete(client, "other", version, "u2");
    expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", "reply", "u2", "a2"]);
    answer(client, "retry", "fresh");
    complete(client, "retry", version);
    expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", "fresh", "u2", "a2"]);
    checkResult(1);
    unmount();
  });

  it.each(["ambiguous", "unheld", "noOrigin"])("%s 0.12.6 ignore", async (path) => {
    const { chat, client, unmount, checkResult } = observedChat([]);
    client.emit("open", new Event("open"));
    await tick();
    await offer(client, "previous");
    const messages = path === "ambiguous" ? [question, reply, assistantMessage("Other")] : path === "noOrigin" ? [question, reply] : [question];
    client.emitMessage({ type: "cf_agent_chat_messages", messages });
    if (path === "unheld") chat.chat.messages = [question, reply];
    client.emitMessage({ ...replayedEnd, id: "previous", ...(path === "noOrigin" && { messageIds: undefined }) });
    answer(client, "retry", "fresh");
    complete(client, "retry", 6);
    expect(chat.chat.messages.map(m => m.id)).toEqual(path === "ambiguous"
      ? ["u1", "reply", "a1", "fresh"] : path === "noOrigin" ? ["u1", "fresh"] : ["u1", "reply", "fresh"]);
    checkResult(1);
    unmount();
  });

  it.each(["clearObserved", "clearLost"])("%s 0.12.6 default", async (path) => {
    const mounted = observedChat(path === "clearLost" ? [] : [question]);
    const { chat, client, unmount, checkResult } = mounted;
    let id = "previous";
    if (path === "clearLost") {
      id = await drop(mounted);
      client.emit("open", new Event("open"));
      await tick();
      await offer(client, id);
    } else partial(client, id);
    const sent = chat.chat.sendMessage(later[0]);
    await tick();
    chat.clearHistory();
    await sent;
    partial(client, id);
    complete(client, id, 6);
    expect(chat.chat.messages).toEqual([]);
    checkResult(0);
    unmount();
  });

  it.each(["different", "finished"])("%s 0.12.6 default", async (path) => {
    const mounted = observedChat([]);
    const { chat, client, unmount, checkResult } = mounted;
    const id = await drop(mounted);
    client.emit("open", new Event("open"));
    await tick();
    const offered = path === "different" ? "other" : id;
    await offer(client, offered);
    client.emitMessage({ type: "cf_agent_chat_messages", messages: offered === id ? [question, reply] : [question] });
    if (offered !== id) answer(client, offered, "a2");
    complete(client, offered, 6);
    await tick();
    giveUp(client);
    expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", offered === id ? "reply" : "a2"]);
    checkResult(0);
    unmount();
  });

  it("cancelledOffer 0.12.6 default", async () => {
    const { chat, client, unmount, checkResult } = observedChat([]);
    const sent = chat.chat.sendMessage(question);
    await tick();
    const id = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request")!.id;
    partial(client, id);
    await tick();
    await chat.stop();
    await sent;
    complete(client, id, 6);
    client.emitMessage({ type: "cf_agent_stream_resuming", id });
    expect(client.lastSentOfType("cf_agent_stream_resume_ack")?.id).toBe(id);
    partial(client, id);
    await chat.stop();
    expect(client.sent().filter(m => m.type === "cf_agent_chat_request_cancel")).toHaveLength(1);
    expect(chat.chat.messages.map(m => m.id)).toEqual(["u1", "reply"]);
    checkResult(0);
    unmount();
  });

  it.each(["default", "fail", "throw", "nonterminal"])("preserves normal error handling for %s", async (mode) => {
    const onTerminalError = vi.fn<NonNullable<UseAgentChatOptions["onTerminalError"]>>(() => {
      if (mode === "throw") throw new Error("callback failure");
      return mode === "fail" ? "fail" : "ignore";
    });
    const { chat, client, unmount } = mountChat({
      onTerminalError: mode === "default" ? undefined : onTerminalError,
    });
    const sent = chat.chat.sendMessage({ text: "Hello" });
    await tick();
    const id = client.lastSentOfType<{ id: string }>("cf_agent_use_chat_request")!.id;
    client.emitMessage({ ...failure, id, done: mode !== "nonterminal" });
    await sent;
    expect(chat.chat.status).toBe("error");
    expect(chat.chat.error?.message).toBe("Interrupted");
    expect(onTerminalError).toHaveBeenCalledTimes(mode === "fail" || mode === "throw" ? 1 : 0);
    unmount();
  });
});

it("replaces an interrupted partial on a fresh attempt and leaves the next turn alone", () => {
  const { chat, client, unmount } = mountChat({ onTerminalError: () => "ignore" });
  const reply = (id: string, text: string) => {
    for (const chunk of [
      { type: "start", messageId: id },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: text },
    ]) client.emitMessage({ type: "cf_agent_use_chat_response", id, body: JSON.stringify(chunk) });
  };
  reply("first", "Hel");
  client.emitMessage({ type: "cf_agent_use_chat_response", id: "first", done: true, error: true, body: "Retry" });
  expect(chat.chat.messages[0]?.parts[0]).toMatchObject({ text: "Hel" });
  reply("second", "Hello");
  client.emitMessage({ type: "cf_agent_use_chat_response", id: "second", done: true, body: "" });
  expect(chat.chat.messages.map((m) => m.id)).toEqual(["second"]);
  expect(chat.chat.messages[0]?.parts[0]).toMatchObject({ text: "Hello" });
  client.emitMessage({ type: "cf_agent_use_chat_response", id: "first", replay: true, done: true, error: true, body: "Retry" });
  reply("third", "New");
  expect(chat.chat.messages.map((m) => m.id)).toEqual(["second", "third"]);
  unmount();
});

describe("useAgentChat — interrupted resume", () => {
  it.each(["resume", "idle", "ignore"])("holds a socket failure until the probe answers %s", async (answer) => {
    const onError = vi.fn();
    const { chat, client, unmount } = mountChat({
      initialMessages: [], onError, resyncOnReconnect: false, onTerminalError: () => "ignore",
    });
    const resume = chat.chat.resumeStream();
    await tick();
    client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream" });
    client.emitMessage({ type: "cf_agent_use_chat_response", id: "stream", replay: true,
      body: JSON.stringify({ type: "start", messageId: "reply" }) });
    client.emit("close", new CloseEvent("close"));
    await resume;
    expect(onError).not.toHaveBeenCalled();
    expect(chat.chat.status).not.toBe("error");
    client.emit("open", new Event("open"));
    await tick();
    expect(client.lastSentOfType("cf_agent_stream_resume_request")?.requestIds).toEqual(["stream"]);
    if (answer === "idle") {
      client.emitMessage({ type: "cf_agent_stream_resume_none" });
    } else {
      client.emitMessage({ type: "cf_agent_stream_resuming", id: "stream" });
      await tick();
      expect(onError).not.toHaveBeenCalled();
      client.emitMessage({ type: "cf_agent_chat_messages", messages: [] });
      client.emitMessage({ type: "cf_agent_use_chat_response", id: "stream", done: true, replay: true,
        body: answer === "ignore" ? "Interrupted" : "", error: answer === "ignore" });
    }
    await tick();
    expect(onError).toHaveBeenCalledTimes(answer === "idle" ? 1 : 0);
    expect(chat.chat.status).toBe(answer === "idle" ? "error" : "ready");
    unmount();
  });
});

describe("useAgentChat — transcript lists", () => {
  it("draws queued messages last without resending them or counting them as stored", async () => {
    const { chat, client, unmount } = mountChat({ sendOnlyNewMessages: true });
    const first = userMessage("One");
    const queued = userMessage("Two", "u2");
    const list = { type: "cf_agent_chat_messages", messages: [first, queued] };
    client.emitMessage({ ...list, connect: true, queuedMessageIds: ["u2"] });
    expect(chat.lastMessageList.value).toEqual({ connect: true, queuedMessageIds: ["u2"] });
    expect(chat.chat.messages).toEqual([first]);
    expect(chat.messages.value).toEqual([first, queued]);
    void chat.chat.sendMessage(userMessage("Three", "u3"));
    await tick();
    const sent = client.lastSentOfType<{ init: { body: string } }>("cf_agent_use_chat_request")!;
    expect(JSON.parse(sent.init.body)).toMatchObject({ afterMessageId: "u1", messages: [userMessage("Three", "u3")] });
    client.emitMessage(list);
    expect(chat.lastMessageList.value?.connect).toBeUndefined();
    expect(chat.lastMessageList.value?.queuedMessageIds).toBeUndefined();
    expect(chat.chat.messages).toEqual(list.messages);
    expect(chat.messages.value).toEqual(list.messages);
    unmount();
  });

  it("preserves a buffered question only across the connect snapshot", async () => {
    const { chat, client, unmount } = mountChat();
    vi.spyOn(client, "send").mockImplementation(() => false);
    const question = userMessage("Hi");
    void chat.chat.sendMessage(question);
    await tick();
    const list = { type: "cf_agent_chat_messages", messages: [] };
    client.emitMessage({ ...list, connect: true });
    expect(chat.chat.messages).toEqual([question]);
    client.emitMessage(list);
    expect(chat.chat.messages).toEqual([]);
    unmount();
  });
});

describe("useAgentChat — client tool approval", () => {
  const request: UIMessage = {
    id: "reply", role: "assistant", parts: [{
      type: "tool-echo", toolCallId: "call", state: "approval-requested", input: { word: "hello" },
      approval: { id: "approval" },
    }],
  };

  it("runs a declared tool only in the approving tab and continues once at the result", async () => {
    const execute = vi.fn(() => "hello");
    const options = { initialMessages: [request], tools: { echo: { execute } } };
    const owner = mountChat(options);
    const observer = mountChat(options);
    await owner.chat.addToolApprovalResponse({ id: "approval", approved: true });
    const approved: UIMessage = { ...request, parts: [{
      type: "tool-echo", toolCallId: "call", state: "approval-responded", input: { word: "hello" },
      approval: { id: "approval", approved: true },
    }] };
    for (const { client } of [owner, observer]) {
      client.emitMessage({ type: "cf_agent_message_updated", message: approved });
    }
    await tick();
    expect(owner.client.lastSentOfType("cf_agent_tool_approval")).toMatchObject({
      approvalId: "approval", toolCallId: "call", approved: true, autoContinue: false,
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ word: "hello" });
    expect(owner.client.sent().filter((frame) => frame.type === "cf_agent_tool_result")).toMatchObject([
      { toolCallId: "call", output: "hello", autoContinue: true },
    ]);
    expect(observer.client.sent()).toEqual([]);
    owner.unmount();
    observer.unmount();
  });

  it("cancels the continuation once before the server assigns its request id", async () => {
    const { chat, client, unmount } = mountChat({ initialMessages: [request] });
    await chat.addToolApprovalResponse({ id: "approval", approved: true });
    await tick();
    expect(client.lastSentOfType("cf_agent_tool_approval")).toMatchObject({ approvalId: "approval", autoContinue: true });
    await chat.stop();
    expect(client.sent().filter((frame) => frame.type === "cf_agent_chat_request_cancel")).toEqual([
      { type: "cf_agent_chat_request_cancel", continuation: true },
    ]);
    unmount();
  });
});

it("cancels a pending turn before the first chunk", async () => {
  const { chat, client, unmount } = mountChat({ initialMessages: [] });
  client.emit("open", new Event("open"));
  await tick();
  client.emitMessage({ type: "cf_agent_stream_pending", id: "waiting" });
  await chat.stop();
  expect(client.lastSentOfType("cf_agent_chat_request_cancel")?.id).toBe("waiting");
  unmount();
});

it("keeps a cleared reply out of the transcript when more chunks arrive", () => {
  const { chat, client, unmount } = mountChat();
  const chunk = (body: object) => client.emitMessage({
    type: "cf_agent_use_chat_response", id: "stream", body: JSON.stringify(body),
  });
  chunk({ type: "start", messageId: "reply" });
  chat.clearHistory();
  chunk({ type: "text-start", id: "t" });
  chunk({ type: "text-delta", id: "t", delta: "late" });
  client.emitMessage({ type: "cf_agent_use_chat_response", id: "stream", body: "", done: true });
  expect(chat.chat.messages).toEqual([]);
  unmount();
});

it("keeps the stored prefix of a named continuation on the SDK resume reader", async () => {
  const onTerminalError = vi.fn<NonNullable<UseAgentChatOptions["onTerminalError"]>>(() => "ignore");
  const { chat, client, unmount } = mountChat({ initialMessages: [assistantMessage("Stored")], onTerminalError });
  const reader = chat.chat.resumeStream();
  await tick();
  client.emitMessage({ type: "cf_agent_stream_resuming", id: "reader" });
  client.emitMessage({ type: "cf_agent_chat_messages", messages: [assistantMessage("Stored")] });
  const frame = { type: "cf_agent_use_chat_response", id: "reader", continuation: true, replay: true };
  for (const chunk of [
    { type: "start" },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: " partial" },
  ]) client.emitMessage({ ...frame, messageId: "a1", body: JSON.stringify(chunk) });
  client.emitMessage({ ...frame, body: "", replayComplete: true });
  client.emitMessage({ type: frame.type, id: frame.id, body: "Interrupted", done: true, error: true });
  await reader;
  expect(onTerminalError).toHaveBeenCalledExactlyOnceWith({ requestId: "reader", body: "Interrupted" });
  expect(chat.chat.status).toBe("ready");
  expect(chat.chat.messages.map((m) => m.id)).toEqual(["a1"]);
  expect(chat.chat.messages[0]?.parts.map((p) => p.type === "text" && p.text)).toEqual(["Stored", " partial"]);
  unmount();
});

it("keeps the live reply ahead of the queue until the next turn starts", () => {
  const { chat, client, unmount } = mountChat({ initialMessages: [userMessage("One")] });
  for (const chunk of [
    { type: "start", messageId: "reply" },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "Hello" },
  ]) client.emitMessage({ type: "cf_agent_use_chat_response", id: "turn", body: JSON.stringify(chunk) });
  client.emitMessage({
    type: "cf_agent_chat_messages", messages: [userMessage("One"), userMessage("Two", "u2")],
    queuedMessageIds: ["u2"],
  });
  expect(chat.messages.value.map((m) => m.id)).toEqual(["u1", "reply", "u2"]);
  expect(chat.chat.messages.map((m) => m.id)).toEqual(["u1", "reply"]);
  unmount();
});
