import { Chat } from "@ai-sdk/vue";
import type { ChatInit, ChatStatus, UIMessage } from "ai";

/** A dropped reader can resume on the next socket. Hold its failure until the probe answers. */
export class ResumableChat<Message extends UIMessage> extends Chat<Message> {
  heldSocketError?: Error;
  private readonly reportError: ChatInit<Message>["onError"];

  constructor(init: ChatInit<Message>, canResume: () => boolean) {
    super({
      ...init,
      onError: (error) => {
        if (canResume() && error.message === "WebSocket closed mid-stream") {
          this.heldSocketError = error;
        } else {
          init.onError?.(error);
        }
      },
    });
    this.reportError = init.onError;
  }

  protected override setStatus(next: { status: ChatStatus; error?: Error }) {
    if (next.error && next.error === this.heldSocketError) {
      super.setStatus({ status: "submitted" });
    } else {
      super.setStatus(next);
    }
  }

  settleSocketError(failed: boolean) {
    const error = this.heldSocketError;
    if (!error) return;
    this.heldSocketError = undefined;
    super.setStatus(failed ? { status: "error", error } : { status: "ready" });
    if (failed) this.reportError?.(error);
  }
}
