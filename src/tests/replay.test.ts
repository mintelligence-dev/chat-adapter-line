/**
 * Replay tests.
 *
 * Every fixture in `fixtures/webhooks/` is signed and pushed through
 * `handleWebhook` exactly as LINE would deliver it, so parser changes are
 * checked against the full event surface rather than one hand-written payload.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMockChatInstance,
  createMockLogger,
  createMockState,
} from "@chat-adapter/tests";
import type { ChatInstance, Message } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LineAdapter, type LineRawMessage } from "../index";
import { computeSignature } from "../signature";

const SECRET = "replay-channel-secret";
const DESTINATION = "U4af4980629e6c8f3e2b1e5b7f3e6a111";
const FIXTURE_DIR = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "webhooks"
);
const JSON_EXTENSION_PATTERN = /\.json$/;
/** A 1:1 thread ID of the channel the fixtures were delivered to. */
const DM_THREAD_PATTERN = /^line:U4af4980629e6c8f3e2b1e5b7f3e6a111:user:/;

const fixtureNames = readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.replace(JSON_EXTENSION_PATTERN, ""))
  .sort();

/** Load a fixture as the raw JSON string LINE would post. */
function fixtureBody(name: string): string {
  return readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf-8");
}

function signedRequest(body: string): Request {
  return new Request("https://example.com/api/webhooks/line", {
    body,
    headers: {
      "content-type": "application/json",
      "x-line-signature": computeSignature(SECRET, body),
    },
    method: "POST",
  });
}

async function harness() {
  const chat = createMockChatInstance({ state: createMockState() });
  const adapter = new LineAdapter({
    botUserId: DESTINATION,
    channelAccessToken: "replay-token",
    channelSecret: SECRET,
    logger: createMockLogger(),
    resolveProfiles: false,
  });
  await adapter.initialize(chat);
  return { adapter, chat };
}

const mockCalls = (fn: unknown): unknown[][] =>
  (fn as ReturnType<typeof vi.fn>).mock.calls;

/** Messages handed to processMessage, with factories resolved. */
async function messagesOf(
  chat: ChatInstance
): Promise<Array<{ message: Message<LineRawMessage>; threadId: string }>> {
  const out: Array<{ message: Message<LineRawMessage>; threadId: string }> = [];
  for (const [, threadId, messageOrFactory] of mockCalls(chat.processMessage)) {
    const message =
      typeof messageOrFactory === "function"
        ? await (messageOrFactory as () => Promise<Message<LineRawMessage>>)()
        : (messageOrFactory as Message<LineRawMessage>);
    out.push({ message, threadId: threadId as string });
  }
  return out;
}

/** Actions handed to processAction. */
const actionsOf = (chat: ChatInstance): Record<string, unknown>[] =>
  mockCalls(chat.processAction).map(
    ([event]) => event as Record<string, unknown>
  );

/** Replay one fixture and return what the adapter dispatched. */
async function replay(name: string) {
  const h = await harness();
  const response = await h.adapter.handleWebhook(
    signedRequest(fixtureBody(name))
  );
  return { ...h, response };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ sentMessages: [{ id: "sent" }] }), {
          status: 200,
        })
      )
    )
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("every fixture", () => {
  it("covers the documented event surface", () => {
    // Guards against a fixture being deleted without the docs noticing.
    expect(fixtureNames.length).toBeGreaterThanOrEqual(25);
  });

  for (const name of fixtureNames) {
    it(`${name} is accepted and answered with 200`, async () => {
      const { response } = await replay(name);

      // LINE redelivers anything that is not 2xx, so no fixture may fail.
      expect(response.status).toBe(200);
    });
  }
});

describe("message fixtures", () => {
  it("parses a Thai text DM", async () => {
    const { chat } = await replay("text-dm");
    const messages = await messagesOf(chat);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.message.text).toBe("สวัสดีครับ อยากสอบถามบริการ");
    expect(messages[0]?.threadId).toMatch(DM_THREAD_PATTERN);
    expect(messages[0]?.message.isMention).toBe(false);
  });

  it("flags a structured mention of the bot in a group", async () => {
    const { chat } = await replay("text-group-mention");
    const messages = await messagesOf(chat);

    expect(messages[0]?.message.isMention).toBe(true);
    expect(messages[0]?.threadId).toContain(":group:");
  });

  it("does not treat a bare @All as a bot mention by default", async () => {
    const { chat } = await replay("text-group-mention-all");
    const messages = await messagesOf(chat);

    expect(messages[0]?.message.isMention).toBe(false);
  });

  it("routes a multi-person room to its own thread", async () => {
    const { chat } = await replay("text-room");
    const messages = await messagesOf(chat);

    expect(messages[0]?.threadId).toContain(":room:");
  });

  it("keeps the raw event reachable for platform-specific handling", async () => {
    const { chat } = await replay("text-quoted");
    const messages = await messagesOf(chat);

    expect(messages[0]?.message.raw.event?.message).toMatchObject({
      quotedMessageId: "468789577898262530",
    });
  });

  it("exposes image, file, and audio as lazy, rehydratable attachments", async () => {
    for (const [name, type] of [
      ["image", "image"],
      ["file", "file"],
      ["audio", "audio"],
    ] as const) {
      const { adapter, chat } = await replay(name);
      const messages = await messagesOf(chat);
      const attachments = messages[0]?.message.attachments ?? [];

      expect(attachments, name).toHaveLength(1);
      expect(attachments[0]?.type, name).toBe(type);
      expect(typeof attachments[0]?.fetchData, name).toBe("function");

      const revived = adapter.rehydrateAttachment(
        JSON.parse(JSON.stringify(attachments[0]))
      );
      expect(typeof revived.fetchData, name).toBe("function");
    }
  });

  it("names a file attachment after the uploaded file", async () => {
    const { chat } = await replay("file");
    const messages = await messagesOf(chat);

    expect(messages[0]?.message.attachments[0]?.name).toBe("quotation.pdf");
    expect(messages[0]?.message.text).toBe("[File: quotation.pdf]");
  });

  it("renders location and sticker as readable text", async () => {
    const location = await messagesOf((await replay("location")).chat);
    expect(location[0]?.message.text).toBe(
      "[Location: M Intelligence (13.7563, 100.5018)]"
    );

    const sticker = await messagesOf((await replay("sticker")).chat);
    expect(sticker[0]?.message.text).toBe("[Sticker: Thank you]");
  });

  it("dispatches every message in a batch", async () => {
    const { chat } = await replay("batch-mixed");
    const messages = await messagesOf(chat);

    expect(messages.map((entry) => entry.message.text)).toEqual([
      "first",
      "second",
    ]);
  });

  it("processes a redelivery whose first attempt never ran", async () => {
    const { chat } = await replay("redelivery");
    const messages = await messagesOf(chat);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.message.raw.event?.deliveryContext?.isRedelivery).toBe(
      true
    );
  });

  it("drops the same event when LINE delivers it twice", async () => {
    const { adapter, chat } = await harness();
    const body = fixtureBody("text-dm");

    await adapter.handleWebhook(signedRequest(body));
    await adapter.handleWebhook(signedRequest(body));

    expect(mockCalls(chat.processMessage)).toHaveLength(1);
  });
});

describe("postback fixtures", () => {
  it("recovers the action ID and value from inline data", async () => {
    const { chat } = await replay("postback-inline");
    const actions = actionsOf(chat);

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      actionId: "contact-sales",
      value: "lead-77",
    });
  });

  it("passes a rich-menu postback through unchanged", async () => {
    const { chat } = await replay("postback-foreign");

    expect(actionsOf(chat)[0]).toMatchObject({
      actionId: "richmenu-open-help",
      value: "richmenu-open-help",
    });
  });

  it("keeps datetime-picker params on the raw event", async () => {
    const { chat } = await replay("postback-datetime");
    const actions = actionsOf(chat);

    expect(actions[0]?.actionId).toBe("pick-slot");
    const raw = actions[0]?.raw as
      | { postback: { params: Record<string, string> } }
      | undefined;
    expect(raw?.postback.params).toEqual({ datetime: "2026-09-10T14:00" });
  });
});

describe("lifecycle fixtures map to Chat SDK hooks", () => {
  it("follow and join install the bot; unfollow uninstalls it", async () => {
    for (const [name, handler, action] of [
      ["follow", "processInstalled", "add"],
      ["join-group", "processInstalled", "add"],
      ["unfollow", "processUninstalled", "remove"],
    ] as const) {
      const { chat } = await replay(name);
      const calls = mockCalls(chat[handler]);

      expect(calls, name).toHaveLength(1);
      expect(calls[0]?.[0], name).toMatchObject({ action });
    }
  });

  it("member-joined reaches onMemberJoinedChannel with the group thread", async () => {
    const { chat } = await replay("member-joined");
    const calls = mockCalls(chat.processMemberJoinedChannel);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      channelId:
        "line:U4af4980629e6c8f3e2b1e5b7f3e6a111:group:Ca56f94637cc4347f13c68ea2f1b1b111",
      userId: "U80696558e1aa831182e6f5fa1b1b1111",
    });
  });

  it("unsend reaches onMessageDeleted", async () => {
    const { chat } = await replay("unsend");

    expect(mockCalls(chat.processMessageDeleted)[0]?.[0]).toMatchObject({
      messageId: "468789577898262530",
    });
  });

  it("message-edited reaches onMessageUpdated with the new text", async () => {
    const { chat } = await replay("message-edited");
    const calls = mockCalls(chat.processMessageUpdated);

    expect(calls).toHaveLength(1);
    const event = calls[0]?.[0] as {
      message: () => Promise<Message<LineRawMessage>>;
    };
    const message = await event.message();
    expect(message.text).toBe("ขอแก้ไข: ประชุมเลื่อนเป็นบ่ายสองโมง");
    expect(message.metadata.edited).toBe(true);
  });

  it("keeps a follow event's reply token so the greeting is free", async () => {
    // Fixture timestamps are fixed; LINE retires tokens of events older
    // than 20 minutes, so replay as if the event had just arrived.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_735_689_600_000 + 1000);
    const { adapter, chat } = await replay("follow");
    expect(mockCalls(chat.processMessage)).toHaveLength(0);

    await adapter.postMessage(
      "line:U4af4980629e6c8f3e2b1e5b7f3e6a111:user:U80696558e1aa831182e6f5fa1b1b1111",
      "ยินดีที่ได้รู้จักครับ"
    );

    const [url, init] =
      (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toContain("/v2/bot/message/reply");
    expect(JSON.parse((init as { body: string }).body).replyToken).toBe(
      "ff3779fba3b349968c5d07db31eab56f"
    );
  });

  it("answers the console's verification POST, which carries no events", async () => {
    const { chat, response } = await replay("verify-empty");

    expect(response.status).toBe(200);
    expect(mockCalls(chat.processMessage)).toHaveLength(0);
  });

  it("skips a source with no addressable ID instead of throwing", async () => {
    const { chat, response } = await replay("source-without-id");

    expect(response.status).toBe(200);
    expect(mockCalls(chat.processMessage)).toHaveLength(0);
  });
});
