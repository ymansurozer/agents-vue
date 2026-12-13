import { Chat } from "@ai-sdk/vue";
import type { ChatInit, ChatStatus, UIMessage } from "ai";

export interface LostRequest {
  streamId: string;
  messageId?: string;
  socketError?: Error;
  failureReported?: boolean;
}

/** A dropped reader can resume on the next socket. Hold its failure against that request. */
export class ResumableChat<Message extends UIMessage> extends Chat<Message> {
  private replayedError?: Error;
  private readonly reportError: ChatInit<Message>["onError"];

  constructor(
    init: ChatInit<Message>,
    private readonly lostReader: () => LostRequest | undefined,
    selectReply: (shown: Message | undefined, incoming: Message) => Message,
  ) {
    super({
      ...init,
      onError: (error) => {
        const lost = lostReader();
        if (lost && error.message === "WebSocket closed mid-stream") {
          lost.socketError = error;
        } else {
          init.onError?.(error);
        }
      },
    });
    this.reportError = init.onError;
    // The SDK writes the originating reader directly, including buffered
    // chunks that can arrive after a more complete socket snapshot.
    const replace = this.state.replaceMessage.bind(this.state);
    this.state.replaceMessage = (index, incoming) => replace(index, selectReply(this.state.messages[index], incoming));
  }

  protected override setStatus(next: { status: ChatStatus; error?: Error }) {
    // The SDK resolves an empty probe after delivering its terminal frames.
    if (next.status === "ready" && this.error && this.error === this.replayedError) return;
    if (next.error && next.error === this.lostReader()?.socketError) {
      super.setStatus({ status: "submitted" });
    } else {
      super.setStatus(next);
    }
  }

  settle(error?: Error, notify = true) {
    this.replayedError = error;
    super.setStatus(error ? { status: "error", error } : { status: "ready" });
    if (error && notify) this.reportError?.(error);
  }
}
