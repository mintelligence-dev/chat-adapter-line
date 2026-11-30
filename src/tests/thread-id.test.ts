import { describe, expect, it } from "vitest";
import {
  decodeThreadId,
  encodeThreadId,
  isDM,
  sourceIdOf,
  threadIdFromSource,
} from "../thread-id";

describe("encodeThreadId / decodeThreadId", () => {
  it("round-trips a 1:1 thread", () => {
    const data = {
      botUserId: "Ubot123",
      sourceId: "Uuser456",
      sourceType: "user" as const,
    };
    const threadId = encodeThreadId(data);

    expect(threadId).toBe("line:Ubot123:user:Uuser456");
    expect(decodeThreadId(threadId)).toEqual(data);
  });

  it("round-trips group and room threads", () => {
    for (const sourceType of ["group", "room"] as const) {
      const data = { botUserId: "Ubot", sourceId: "Cabc", sourceType };
      expect(decodeThreadId(encodeThreadId(data))).toEqual(data);
    }
  });

  it("rejects malformed thread IDs", () => {
    for (const bad of [
      "line:Ubot:user",
      "slack:C1:user:U1",
      "line::user:U1",
      "line:Ubot:channel:U1",
      "",
    ]) {
      expect(() => decodeThreadId(bad)).toThrow();
    }
  });
});

describe("isDM", () => {
  it("is true only for user sources", () => {
    expect(isDM("line:Ubot:user:U1")).toBe(true);
    expect(isDM("line:Ubot:group:C1")).toBe(false);
    expect(isDM("line:Ubot:room:R1")).toBe(false);
  });
});

describe("sourceIdOf", () => {
  it("picks the ID matching the source type", () => {
    expect(sourceIdOf({ type: "user", userId: "U1" })).toBe("U1");
    expect(sourceIdOf({ groupId: "C1", type: "group", userId: "U1" })).toBe(
      "C1"
    );
    expect(sourceIdOf({ roomId: "R1", type: "room" })).toBe("R1");
  });

  it("returns null when the ID is absent", () => {
    expect(sourceIdOf({ type: "group" })).toBeNull();
  });
});

describe("threadIdFromSource", () => {
  it("builds a thread ID from a webhook source", () => {
    expect(threadIdFromSource("Ubot", { groupId: "C1", type: "group" })).toBe(
      "line:Ubot:group:C1"
    );
  });

  it("returns null for an unaddressable source", () => {
    expect(threadIdFromSource("Ubot", { type: "user" })).toBeNull();
  });
});
