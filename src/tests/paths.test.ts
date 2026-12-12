import { expect, it } from "vitest";
import { effectScope } from "vue";
import { useAgentChat } from "../use-agent-chat";

it.each([
  [{ basePath: "/chat/", path: "live" }, "/chat/live"],
  [{ basePath: "/" }, "/"],
  [{ prefix: "/custom/" }, "/custom/test-agent/room"],
] as const)("builds the socket path from %o without empty segments", (path, expected) => {
  const scope = effectScope();
  try {
    const session = scope.run(() => useAgentChat({
      client: { agent: "TestAgent", name: "room", host: "localhost:9999", startClosed: true, ...path },
    }));
    expect(new URL(session!.socket.roomUrl).pathname).toBe(expected);
  } finally {
    scope.stop();
  }
});
