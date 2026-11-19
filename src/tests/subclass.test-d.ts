import { describe, expectTypeOf, it } from "vitest";
import { LineAdapter } from "../index";
import type { LineMessageEvent, LineWebhookPayload } from "../types";

describe("subclass extensibility", () => {
  it("exposes protected members and methods to subclasses", () => {
    class TestSubclass extends LineAdapter {
      checkAccess() {
        // Compile-time check: if any of these revert to `private`, this fails to type-check.
        return [
          this.api,
          this.delivery,
          this.formatConverter,
          this.lineEvents,
          this.logger,
          this.profiles,
          this.replyTokens,
          this.verifyRequestSignature,
        ] as const;
      }

      checkMethods(payload: LineWebhookPayload, event: LineMessageEvent) {
        return [
          () => this.handleEvent(payload.destination, event),
          () => this.buildMessage(payload.destination, event, "line:U:user:U"),
          () => this.toLineMessages("hello"),
        ];
      }
    }
    expectTypeOf(TestSubclass.prototype.checkAccess).toBeFunction();
    expectTypeOf(TestSubclass.prototype.checkMethods).toBeFunction();
  });
});
