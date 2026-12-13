import { StreamAccumulator as AgentAccumulator } from "./stream-accumulator";
import type { StreamChunkData } from "agents/chat";
import type { UIMessageChunk } from "ai";

type ExtraPart = Extract<UIMessageChunk, { type: "custom" | "reasoning-file" }>;

function isExtraPart(chunk: StreamChunkData): chunk is StreamChunkData & ExtraPart {
  return (chunk.type === "custom" && typeof chunk.kind === "string" && chunk.kind.includes("."))
    || (chunk.type === "reasoning-file" && typeof chunk.mediaType === "string" && typeof chunk.url === "string");
}

// Fill gaps in the agent accumulator until it handles these AI SDK chunks itself.
export class StreamAccumulator extends AgentAccumulator {
  override applyChunk(chunk: StreamChunkData) {
    const result = super.applyChunk(chunk);
    if (result.handled) return result;
    if (isExtraPart(chunk)) {
      this.parts.push(chunk);
    } else if (chunk.type === "reset-step") {
      while (this.parts.length && this.parts.at(-1)?.type !== "step-start") this.parts.pop();
    } else if (chunk.type === "tool-approval-response" && chunk.approvalId && typeof chunk.approved === "boolean") {
      const tool = this.parts.find(part => "approval" in part && part.approval?.id === chunk.approvalId);
      if (!tool || !("approval" in tool) || tool.state !== "approval-requested") return result;
      Object.assign(tool, {
        state: "approval-responded",
        approval: {
          ...tool.approval,
          approved: chunk.approved,
          ...(typeof chunk.reason === "string" && { reason: chunk.reason }),
        },
        ...(chunk.providerExecuted != null && { providerExecuted: chunk.providerExecuted }),
        ...(chunk.providerMetadata != null && { callProviderMetadata: chunk.providerMetadata }),
      });
    } else {
      return result;
    }
    return { handled: true };
  }
}
