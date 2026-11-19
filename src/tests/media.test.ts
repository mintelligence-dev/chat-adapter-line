import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import {
  AdapterError,
  type AttachmentTransport,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import { createMockLogger } from "@chat-adapter/tests";
import type { Attachment, FileUpload } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_DOWNLOAD_BYTES, type LineApiOptions } from "../api";
import { LineApiError } from "../errors";
import {
  buildInboundAttachments,
  downloadMessageContent,
  downloadMessagePreview,
  encodeLineUrl,
  LINE_AUDIO_BYTES_LIMIT,
  LINE_IMAGE_BYTES_LIMIT,
  LINE_MEDIA_URL_LIMIT,
  LINE_VIDEO_BYTES_LIMIT,
  type LineMediaDeps,
  type LineOutboundMediaDeps,
  mimeTypeToLineKind,
  outboundMediaToMessages,
  rehydrateLineAttachment,
} from "../media";
import type {
  LineAudioMessageContent,
  LineFileMessageContent,
  LineImageMessageContent,
  LineLocationMessageContent,
  LineMessageContent,
  LineUploadFile,
  LineVideoMessageContent,
} from "../types";

const TOKEN = "test-access-token";
const API: LineApiOptions = {
  apiUrl: "https://api.line.me",
  blobApiUrl: "https://api-data.line.me",
  channelAccessToken: TOKEN,
};
const DATA_HOST = "api-data.line.me";
const CDN = "https://cdn.example.com";

const contentPath = (messageId: string): string =>
  `/v2/bot/message/${messageId}/content`;

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

const fetchMock = vi.fn<FetchFn>();

/** Route requests by path. Each call builds a fresh Response. */
function route(handlers: Record<string, () => Response>): void {
  fetchMock.mockImplementation(async (input) => {
    const { pathname } = new URL(input);
    const handler = handlers[pathname];
    if (!handler) {
      throw new Error(`Unexpected request to ${pathname}`);
    }
    return handler();
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function binary(text: string, contentType = "application/octet-stream") {
  return () =>
    new Response(text, {
      headers: { "content-type": contentType },
      status: 200,
    });
}

/** Transcoding statuses in order; the last one repeats. */
function transcoding(...statuses: string[]): () => Response {
  return () =>
    json({ status: statuses.length > 1 ? statuses.shift() : statuses[0] });
}

interface SentRequest {
  headers: Record<string, string>;
  method: string;
  url: URL;
}

function sent(): SentRequest[] {
  return fetchMock.mock.calls.map(([input, init]) => ({
    headers: (init.headers ?? {}) as Record<string, string>,
    method: init.method ?? "GET",
    url: new URL(input),
  }));
}

function sentPaths(): string[] {
  return sent().map((request) => request.url.pathname);
}

// ---------------------------------------------------------------------------
// External-content transport stub
// ---------------------------------------------------------------------------

interface TransportCall {
  headers?: Record<string, string>;
  url: string;
}

/** A transport that answers every hop with `body`, recording what it was sent. */
function fakeTransport(
  calls: TransportCall[],
  body = Buffer.from("external-bytes"),
  headers: Record<string, string> = {}
): AttachmentTransport {
  return (url, _signal, requestHeaders) => {
    calls.push({ headers: requestHeaders, url: url.toString() });
    const response = Object.assign(Readable.from([body]), {
      headers: { "content-length": String(body.length), ...headers },
      statusCode: 200,
      statusMessage: "OK",
    });
    return Promise.resolve(response as unknown as IncomingMessage);
  };
}

function makeDeps(overrides: Partial<LineMediaDeps> = {}): LineMediaDeps {
  return { api: API, logger: createMockLogger(), ...overrides };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Fixtures (shaped like webhook.yml message contents)
// ---------------------------------------------------------------------------

const lineImage: LineImageMessageContent = {
  contentProvider: { type: "line" },
  id: "100001",
  quoteToken: "q-image",
  type: "image",
};

const lineVideo: LineVideoMessageContent = {
  contentProvider: { type: "line" },
  duration: 12_345,
  id: "100002",
  quoteToken: "q-video",
  type: "video",
};

const lineAudio: LineAudioMessageContent = {
  contentProvider: { type: "line" },
  duration: 4200,
  id: "100003",
  type: "audio",
};

const lineFile: LineFileMessageContent = {
  fileName: "Quarterly Report.pdf",
  fileSize: 52_431,
  id: "100004",
  type: "file",
};

const EXTERNAL_URL = "https://liff.example.com/uploads/photo.png";
const EXTERNAL_PREVIEW = "https://liff.example.com/uploads/photo-preview.png";

const externalImage: LineImageMessageContent = {
  contentProvider: {
    originalContentUrl: EXTERNAL_URL,
    previewImageUrl: EXTERNAL_PREVIEW,
    type: "external",
  },
  id: "200001",
  quoteToken: "q-external",
  type: "image",
};

const location: LineLocationMessageContent = {
  address: "1-3 Kioicho, Chiyoda-ku, Tokyo",
  id: "100005",
  latitude: 35.678_806,
  longitude: 139.738_419,
  title: "LINE Tokyo Office",
  type: "location",
};

/** The single attachment built from `content`; throws unless exactly one. */
function onlyAttachment(content: LineMessageContent, deps = makeDeps()) {
  const attachments = buildInboundAttachments(content, deps);
  if (attachments.length !== 1) {
    throw new Error(`Expected one attachment, got ${attachments.length}`);
  }
  return attachments[0] as Attachment;
}

// ---------------------------------------------------------------------------
// buildInboundAttachments
// ---------------------------------------------------------------------------

describe("buildInboundAttachments", () => {
  it("builds a lazy image attachment that downloads from the data API", async () => {
    route({ [contentPath("100001")]: binary("jpeg-bytes", "image/jpeg") });
    const attachment = onlyAttachment(lineImage);

    expect(attachment).toMatchObject({
      fetchMetadata: {
        lineContentProvider: "line",
        lineContentType: "image",
        lineMessageId: "100001",
      },
      mimeType: "image/jpeg",
      name: "image-100001",
      type: "image",
    });
    expect(attachment.url).toBeUndefined();
    expect(attachment.size).toBeUndefined();
    // Nothing is downloaded until the bot asks for the data.
    expect(fetchMock).not.toHaveBeenCalled();

    const data = await attachment.fetchData?.();
    expect(Buffer.from(data as Buffer).toString()).toBe("jpeg-bytes");

    const [request] = sent();
    expect(request?.url.host).toBe(DATA_HOST);
    expect(request?.url.pathname).toBe(contentPath("100001"));
    expect(request?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent()).toHaveLength(1);
  });

  it("waits for a video to finish transcoding before downloading it", async () => {
    route({
      [`${contentPath("100002")}/transcoding`]: transcoding("succeeded"),
      [contentPath("100002")]: binary("mp4-bytes", "video/mp4"),
    });
    const attachment = onlyAttachment(lineVideo);

    expect(attachment).toMatchObject({
      fetchMetadata: {
        durationMs: "12345",
        lineContentProvider: "line",
        lineContentType: "video",
        lineMessageId: "100002",
      },
      mimeType: "video/mp4",
      name: "video-100002",
      type: "video",
    });

    const data = await attachment.fetchData?.();
    expect(Buffer.from(data as Buffer).toString()).toBe("mp4-bytes");
    expect(sentPaths()).toEqual([
      `${contentPath("100002")}/transcoding`,
      contentPath("100002"),
    ]);
    expect(sent().every((request) => request.url.host === DATA_HOST)).toBe(
      true
    );
  });

  it("builds an audio attachment carrying its duration", async () => {
    route({
      [`${contentPath("100003")}/transcoding`]: transcoding("succeeded"),
      [contentPath("100003")]: binary("m4a-bytes", "audio/x-m4a"),
    });
    const attachment = onlyAttachment(lineAudio);

    expect(attachment).toMatchObject({
      fetchMetadata: {
        durationMs: "4200",
        lineContentType: "audio",
        lineMessageId: "100003",
      },
      mimeType: "audio/mp4",
      name: "audio-100003",
      type: "audio",
    });
    await attachment.fetchData?.();
    expect(sentPaths()[0]).toBe(`${contentPath("100003")}/transcoding`);
  });

  it("omits a missing or meaningless duration", () => {
    const { duration: _omit, ...withoutDuration } = lineAudio;
    expect(
      onlyAttachment(withoutDuration).fetchMetadata?.durationMs
    ).toBeUndefined();
    expect(
      onlyAttachment({ ...lineVideo, duration: 0 }).fetchMetadata?.durationMs
    ).toBeUndefined();
  });

  it("names a file after the user's file and records its size", async () => {
    route({ [contentPath("100004")]: binary("%PDF-1.7") });
    const attachment = onlyAttachment(lineFile);

    expect(attachment).toMatchObject({
      fetchMetadata: { lineContentType: "file", lineMessageId: "100004" },
      mimeType: "application/pdf",
      name: "Quarterly Report.pdf",
      size: 52_431,
      type: "file",
    });

    await attachment.fetchData?.();
    // Files are never transcoded, so there is no status check.
    expect(sentPaths()).toEqual([contentPath("100004")]);
  });

  it("falls back to a generic name and MIME type for files", () => {
    const attachment = onlyAttachment({
      ...lineFile,
      fileName: "",
      id: "100009",
    });
    expect(attachment.name).toBe("file-100009");
    expect(attachment.mimeType).toBe("application/octet-stream");

    expect(
      onlyAttachment({ ...lineFile, fileName: "archive.unknownext" }).mimeType
    ).toBe("application/octet-stream");
  });

  it("drops a file size LINE did not report sensibly", () => {
    expect(
      onlyAttachment({ ...lineFile, fileSize: Number.NaN }).size
    ).toBeUndefined();
    expect(onlyAttachment({ ...lineFile, fileSize: -1 }).size).toBeUndefined();
  });

  it("links external content and downloads it without the channel token", async () => {
    const calls: TransportCall[] = [];
    const attachment = onlyAttachment(
      externalImage,
      makeDeps({ transport: fakeTransport(calls) })
    );

    expect(attachment).toMatchObject({
      fetchMetadata: {
        lineContentProvider: "external",
        lineContentType: "image",
        lineMessageId: "200001",
        previewUrl: EXTERNAL_PREVIEW,
      },
      mimeType: "image/png",
      name: "image-200001",
      type: "image",
      url: EXTERNAL_URL,
    });

    const data = await attachment.fetchData?.();
    expect(Buffer.from(data as Buffer).toString()).toBe("external-bytes");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(EXTERNAL_URL);
    const headerNames = Object.keys(calls[0]?.headers ?? {}).map((name) =>
      name.toLowerCase()
    );
    expect(headerNames).not.toContain("authorization");
    expect(JSON.stringify(calls[0]?.headers)).not.toContain(TOKEN);
    // LINE's API is never involved for content a LIFF app hosts itself.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not poll transcoding for external video", async () => {
    const calls: TransportCall[] = [];
    const attachment = onlyAttachment(
      {
        contentProvider: {
          originalContentUrl: "https://liff.example.com/clip.mp4",
          previewImageUrl: "https://liff.example.com/clip.jpg",
          type: "external",
        },
        duration: 9000,
        id: "200002",
        quoteToken: "q",
        type: "video",
      },
      makeDeps({ transport: fakeTransport(calls) })
    );

    expect(attachment.mimeType).toBe("video/mp4");
    await attachment.fetchData?.();
    expect(calls.map((call) => call.url)).toEqual([
      "https://liff.example.com/clip.mp4",
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores an external file extension that contradicts the message type", () => {
    const attachment = onlyAttachment({
      ...externalImage,
      contentProvider: {
        originalContentUrl: "https://liff.example.com/clip.mp4",
        type: "external",
      },
    });
    expect(attachment.mimeType).toBe("image/jpeg");
    expect(attachment.fetchMetadata?.previewUrl).toBeUndefined();
  });

  it("refuses to download external content that has no URL", async () => {
    const attachment = onlyAttachment({
      ...externalImage,
      contentProvider: { type: "external" },
    });

    expect(attachment.url).toBeUndefined();
    await expect(attachment.fetchData?.()).rejects.toThrow(ValidationError);
    // The content endpoint does not serve externally hosted content.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("turns a location into a map link like the WhatsApp adapter", () => {
    expect(buildInboundAttachments(location, makeDeps())).toEqual([
      {
        mimeType: "application/geo+json",
        name: "LINE Tokyo Office",
        type: "file",
        url: "https://www.google.com/maps?q=35.678806,139.738419",
      },
    ]);
  });

  it("names a location by its address, then generically", () => {
    const { title: _title, ...untitled } = location;
    expect(onlyAttachment(untitled).name).toBe(location.address);

    const { address: _address, ...bare } = untitled;
    expect(onlyAttachment(bare).name).toBe("Location");
  });

  it("skips a location without usable coordinates", () => {
    expect(
      buildInboundAttachments({ ...location, latitude: Number.NaN }, makeDeps())
    ).toEqual([]);
  });

  it("returns no attachments for text and stickers", () => {
    const deps = makeDeps();
    expect(
      buildInboundAttachments(
        { id: "1", quoteToken: "q", text: "hello", type: "text" },
        deps
      )
    ).toEqual([]);
    expect(
      buildInboundAttachments(
        {
          id: "2",
          packageId: "446",
          quoteToken: "q",
          stickerId: "1988",
          stickerResourceType: "STATIC",
          type: "sticker",
        },
        deps
      )
    ).toEqual([]);
  });

  it("keeps only strings in fetchMetadata", () => {
    const deps = makeDeps();
    for (const content of [lineImage, lineVideo, lineAudio, lineFile]) {
      const metadata = onlyAttachment(content, deps).fetchMetadata ?? {};
      expect(Object.keys(metadata).length).toBeGreaterThan(0);
      for (const value of Object.values(metadata)) {
        expect(typeof value).toBe("string");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// rehydrateLineAttachment
// ---------------------------------------------------------------------------

/** What Chat SDK keeps of an attachment after queueing it as JSON. */
function roundTrip(attachment: Attachment): Attachment {
  return JSON.parse(JSON.stringify(attachment)) as Attachment;
}

describe("rehydrateLineAttachment", () => {
  it("restores fetchData after a JSON round-trip", async () => {
    route({ [contentPath("100001")]: binary("jpeg-bytes", "image/jpeg") });
    const deps = makeDeps();
    const serialized = roundTrip(onlyAttachment(lineImage, deps));
    expect(serialized.fetchData).toBeUndefined();

    const restored = rehydrateLineAttachment(serialized, deps);
    expect(restored).toMatchObject({
      fetchMetadata: serialized.fetchMetadata,
      mimeType: "image/jpeg",
      name: "image-100001",
      type: "image",
    });

    const data = await restored.fetchData?.();
    expect(Buffer.from(data as Buffer).toString()).toBe("jpeg-bytes");
    expect(sentPaths()).toEqual([contentPath("100001")]);
  });

  it("keeps waiting for transcoding on a restored video", async () => {
    route({
      [`${contentPath("100002")}/transcoding`]: transcoding("succeeded"),
      [contentPath("100002")]: binary("mp4-bytes"),
    });
    const deps = makeDeps();
    const restored = rehydrateLineAttachment(
      roundTrip(onlyAttachment(lineVideo, deps)),
      deps
    );

    await restored.fetchData?.();
    expect(sentPaths()).toEqual([
      `${contentPath("100002")}/transcoding`,
      contentPath("100002"),
    ]);
  });

  it("restores a file download", async () => {
    route({ [contentPath("100004")]: binary("%PDF-1.7") });
    const deps = makeDeps();
    const restored = rehydrateLineAttachment(
      roundTrip(onlyAttachment(lineFile, deps)),
      deps
    );

    const data = await restored.fetchData?.();
    expect(Buffer.from(data as Buffer).toString()).toBe("%PDF-1.7");
    expect(restored.size).toBe(52_431);
  });

  it("restores external content from its URL, still without the token", async () => {
    const calls: TransportCall[] = [];
    const deps = makeDeps({ transport: fakeTransport(calls) });
    const restored = rehydrateLineAttachment(
      roundTrip(onlyAttachment(externalImage, deps)),
      deps
    );

    await restored.fetchData?.();
    expect(calls.map((call) => call.url)).toEqual([EXTERNAL_URL]);
    expect(JSON.stringify(calls[0]?.headers)).not.toContain(TOKEN);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses external content whose URL was lost", async () => {
    const deps = makeDeps();
    const { url: _url, ...withoutUrl } = roundTrip(
      onlyAttachment(externalImage, deps)
    );

    const restored = rehydrateLineAttachment(withoutUrl, deps);
    await expect(restored.fetchData?.()).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns attachments it did not build unchanged", () => {
    const deps = makeDeps();
    const foreign: Attachment = {
      fetchMetadata: { mediaId: "wamid.123" },
      type: "image",
    };
    const plain: Attachment = { type: "file", url: `${CDN}/a.pdf` };
    const mapLink = buildInboundAttachments(location, deps)[0] as Attachment;

    expect(rehydrateLineAttachment(foreign, deps)).toBe(foreign);
    expect(rehydrateLineAttachment(plain, deps)).toBe(plain);
    expect(rehydrateLineAttachment(mapLink, deps)).toBe(mapLink);
  });
});

// ---------------------------------------------------------------------------
// downloadMessageContent / downloadMessagePreview
// ---------------------------------------------------------------------------

describe("downloadMessageContent", () => {
  const VIDEO_ID = "325708";
  const statusPath = `${contentPath(VIDEO_ID)}/transcoding`;

  /** A clock that only moves when the injected sleep or a request moves it. */
  function fakeClock() {
    const clock = { now: 0 };
    const sleep = vi.fn((ms: number) => {
      clock.now += ms;
      return Promise.resolve();
    });
    return { clock, now: () => clock.now, sleep };
  }

  it("downloads image content directly, with the channel token", async () => {
    route({ [contentPath("42")]: binary("bytes") });

    const data = await downloadMessageContent(makeDeps(), "42", {
      kind: "image",
    });

    expect(data.toString()).toBe("bytes");
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent()[0]?.method).toBe("GET");
  });

  it("encodes the message ID into the path", async () => {
    route({ "/v2/bot/message/a%2Fb/content": binary("bytes") });
    await downloadMessageContent(makeDeps(), "a/b");
    expect(sentPaths()).toEqual(["/v2/bot/message/a%2Fb/content"]);
  });

  it("rejects an empty message ID", async () => {
    await expect(downloadMessageContent(makeDeps(), "")).rejects.toThrow(
      ValidationError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("polls transcoding until LINE reports success", async () => {
    const { now, sleep } = fakeClock();
    route({
      [statusPath]: transcoding("processing", "processing", "succeeded"),
      [contentPath(VIDEO_ID)]: binary("video"),
    });

    const data = await downloadMessageContent(makeDeps(), VIDEO_ID, {
      kind: "video",
      now,
      pollIntervalMs: 500,
      sleep,
    });

    expect(data.toString()).toBe("video");
    expect(sentPaths()).toEqual([
      statusPath,
      statusPath,
      statusPath,
      contentPath(VIDEO_ID),
    ]);
    expect(sleep.mock.calls).toEqual([[500], [500]]);
    // The status check goes to the data API like the download.
    expect(sent()[0]?.url.host).toBe(DATA_HOST);
  });

  it("polls transcoding for audio too", async () => {
    route({
      [statusPath]: transcoding("succeeded"),
      [contentPath(VIDEO_ID)]: binary("audio"),
    });
    await downloadMessageContent(makeDeps(), VIDEO_ID, { kind: "audio" });
    expect(sentPaths()).toEqual([statusPath, contentPath(VIDEO_ID)]);
  });

  it("does not poll without a kind that LINE transcodes", async () => {
    route({ [contentPath(VIDEO_ID)]: binary("raw") });
    await downloadMessageContent(makeDeps(), VIDEO_ID);
    await downloadMessageContent(makeDeps(), VIDEO_ID, { kind: "file" });
    expect(sentPaths()).toEqual([contentPath(VIDEO_ID), contentPath(VIDEO_ID)]);
  });

  it("fails when LINE could not transcode the content", async () => {
    const { now, sleep } = fakeClock();
    route({ [statusPath]: transcoding("processing", "failed") });

    const error = await downloadMessageContent(makeDeps(), VIDEO_ID, {
      kind: "video",
      now,
      sleep,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ adapter: "line", code: "NOT_FOUND" });
    expect(sentPaths()).toEqual([statusPath, statusPath]);
  });

  it("times out when transcoding outlasts the deadline", async () => {
    const { now, sleep } = fakeClock();
    route({ [statusPath]: transcoding("processing") });

    await expect(
      downloadMessageContent(makeDeps(), VIDEO_ID, {
        kind: "video",
        now,
        pollIntervalMs: 1000,
        sleep,
        transcodingTimeoutMs: 2500,
      })
    ).rejects.toThrow(NetworkError);

    // The last wait is cut short so the deadline is not overshot.
    expect(sleep.mock.calls).toEqual([[1000], [1000], [500]]);
    expect(sentPaths()).toEqual(new Array(4).fill(statusPath));
  });

  it("waits 30 seconds by default", async () => {
    const { now, sleep } = fakeClock();
    route({ [statusPath]: transcoding("processing") });

    await expect(
      downloadMessageContent(makeDeps(), VIDEO_ID, {
        kind: "audio",
        now,
        sleep,
      })
    ).rejects.toThrow("30000 ms");

    expect(sleep).toHaveBeenCalledTimes(30);
    expect(sleep.mock.calls.every(([ms]) => ms === 1000)).toBe(true);
  });

  it("counts slow status responses toward the deadline", async () => {
    const { clock, now, sleep } = fakeClock();
    fetchMock.mockImplementation(async () => {
      clock.now += 20_000;
      return json({ status: "processing" });
    });

    await expect(
      downloadMessageContent(makeDeps(), VIDEO_ID, {
        kind: "video",
        now,
        sleep,
      })
    ).rejects.toThrow(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up at once with a zero timeout", async () => {
    route({ [statusPath]: transcoding("processing") });
    const sleep = vi.fn(() => Promise.resolve());

    await expect(
      downloadMessageContent(makeDeps(), VIDEO_ID, {
        kind: "video",
        sleep,
        transcodingTimeoutMs: 0,
      })
    ).rejects.toThrow(NetworkError);
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lets the download decide on a status newer than this adapter", async () => {
    route({
      [statusPath]: transcoding("queued"),
      [contentPath(VIDEO_ID)]: binary("video"),
    });
    const data = await downloadMessageContent(makeDeps(), VIDEO_ID, {
      kind: "video",
    });
    expect(data.toString()).toBe("video");
  });

  it("surfaces LINE errors such as expired content", async () => {
    route({
      [statusPath]: () => json({ message: "Not found" }, 404),
    });
    const error = await downloadMessageContent(makeDeps(), VIDEO_ID, {
      kind: "video",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({ status: 404 });
  });

  describe("external content", () => {
    it("never sends LINE credentials to the external host", async () => {
      const calls: TransportCall[] = [];
      const data = await downloadMessageContent(
        makeDeps({ transport: fakeTransport(calls) }),
        "1",
        { externalUrl: EXTERNAL_URL, kind: "image" }
      );

      expect(data.toString()).toBe("external-bytes");
      expect(calls).toHaveLength(1);
      for (const [name, value] of Object.entries(calls[0]?.headers ?? {})) {
        expect(name.toLowerCase()).not.toBe("authorization");
        expect(value).not.toContain(TOKEN);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses internal addresses and plain HTTP before connecting", async () => {
      const calls: TransportCall[] = [];
      const deps = makeDeps({ transport: fakeTransport(calls) });

      for (const externalUrl of [
        "https://127.0.0.1/photo.png",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/photo.png",
        "http://liff.example.com/photo.png",
      ]) {
        await expect(
          downloadMessageContent(deps, "1", { externalUrl, kind: "image" })
        ).rejects.toThrow(NetworkError);
      }
      expect(calls).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("caps external images at LINE's 10 MB image limit", async () => {
      const calls: TransportCall[] = [];
      const deps = makeDeps({
        transport: fakeTransport(calls, Buffer.from("x"), {
          "content-length": String(LINE_IMAGE_BYTES_LIMIT + 1),
        }),
      });

      await expect(
        downloadMessageContent(deps, "1", {
          externalUrl: EXTERNAL_URL,
          kind: "image",
        })
      ).rejects.toThrow(NetworkError);
    });

    it("wraps transport failures in a NetworkError", async () => {
      const deps = makeDeps({
        transport: () => Promise.reject(new Error("socket hang up")),
      });

      const error = await downloadMessageContent(deps, "77", {
        externalUrl: EXTERNAL_URL,
        kind: "video",
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(NetworkError);
      expect((error as Error).message).toContain("77");
    });
  });
});

// ---------------------------------------------------------------------------
// Download size cap and deadline
// ---------------------------------------------------------------------------

describe("download limits", () => {
  /** Deps whose downloads are capped at `maxDownloadBytes`. */
  function capped(maxDownloadBytes: number, api: Partial<LineApiOptions> = {}) {
    return makeDeps({ api: { ...API, ...api, maxDownloadBytes } });
  }

  /** A fetch that never answers and fails only when its deadline aborts it. */
  function hangUntilAborted(): void {
    fetchMock.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        })
    );
  }

  it("refuses a file over maxDownloadBytes from its reported size, without downloading it", async () => {
    route({ [contentPath(lineFile.id)]: binary("%PDF") });
    const deps = capped(1000);

    const huge = onlyAttachment({ ...lineFile, fileSize: 1001 }, deps);
    const error = await huge.fetchData?.().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).adapter).toBe("line");
    expect((error as Error).message).toBe(
      `LINE message ${lineFile.id} is 1001 bytes, over the download limit of 1000 bytes (maxDownloadBytes)`
    );
    expect(fetchMock).not.toHaveBeenCalled();

    const fits = onlyAttachment({ ...lineFile, fileSize: 1000 }, deps);
    expect((await fits.fetchData?.())?.toString()).toBe("%PDF");
  });

  it("caps files at 100 MiB by default", async () => {
    const huge = onlyAttachment({
      ...lineFile,
      fileName: "dump.txt",
      fileSize: DEFAULT_MAX_DOWNLOAD_BYTES + 1,
    });
    expect(huge.mimeType).toBe("text/plain");
    await expect(huge.fetchData?.()).rejects.toThrow(
      `over the download limit of ${DEFAULT_MAX_DOWNLOAD_BYTES} bytes`
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still refuses an oversized file after a JSON round-trip", async () => {
    const deps = capped(1000);
    const restored = rehydrateLineAttachment(
      roundTrip(onlyAttachment({ ...lineFile, fileSize: 5000 }, deps)),
      deps
    );
    await expect(restored.fetchData?.()).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a known size before polling transcoding", async () => {
    await expect(
      downloadMessageContent(capped(10), "325708", { kind: "video", size: 11 })
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cuts off LINE content over the cap when its size was not known", async () => {
    route({
      [contentPath("42")]: () =>
        new Response("x".repeat(11), {
          headers: { "content-length": "11" },
          status: 200,
        }),
      [contentPath("43")]: () => new Response("x".repeat(11), { status: 200 }),
      [`${contentPath("43")}/preview`]: () =>
        new Response("x".repeat(11), { status: 200 }),
    });
    const deps = capped(10);

    await expect(downloadMessageContent(deps, "42")).rejects.toThrow(
      ValidationError
    );
    await expect(downloadMessageContent(deps, "43")).rejects.toThrow(
      ValidationError
    );
    await expect(downloadMessagePreview(deps, "43")).rejects.toThrow(
      ValidationError
    );
  });

  it("bounds LINE downloads by downloadTimeoutMs", async () => {
    hangUntilAborted();
    const deps = makeDeps({
      api: { ...API, downloadTimeoutMs: 20, requestTimeoutMs: 60_000 },
    });

    const error = await downloadMessageContent(deps, "42").catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toContain(
      "timed out after 20 ms (downloadTimeoutMs)"
    );
  });

  it("caps external content at maxDownloadBytes", async () => {
    const calls: TransportCall[] = [];
    const over = makeDeps({
      api: { ...API, maxDownloadBytes: 10 },
      transport: fakeTransport(calls, Buffer.from("x".repeat(11))),
    });
    await expect(
      downloadMessageContent(over, "1", {
        externalUrl: EXTERNAL_URL,
        kind: "video",
      })
    ).rejects.toThrow(NetworkError);

    const fits = makeDeps({
      api: { ...API, maxDownloadBytes: 10 },
      transport: fakeTransport(calls, Buffer.from("x".repeat(10))),
    });
    const data = await downloadMessageContent(fits, "1", {
      externalUrl: EXTERNAL_URL,
      kind: "video",
    });
    expect(data).toHaveLength(10);
  });

  it("bounds external downloads by downloadTimeoutMs", async () => {
    const deps = makeDeps({
      api: { ...API, downloadTimeoutMs: 20 },
      // Never answers, as a stalled host would.
      transport: () => new Promise<IncomingMessage>(() => undefined),
    });

    const error = await downloadMessageContent(deps, "1", {
      externalUrl: EXTERNAL_URL,
      kind: "image",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toContain("Timed out");
  });
});

describe("downloadMessagePreview", () => {
  it("downloads the preview LINE generated", async () => {
    route({ [`${contentPath("100001")}/preview`]: binary("preview") });

    const data = await downloadMessagePreview(makeDeps(), "100001");

    expect(data.toString()).toBe("preview");
    expect(sent()[0]?.url.host).toBe(DATA_HOST);
    expect(sent()[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("rejects an empty message ID", async () => {
    await expect(downloadMessagePreview(makeDeps(), "")).rejects.toThrow(
      ValidationError
    );
  });

  it("surfaces LINE errors", async () => {
    route({
      [`${contentPath("9")}/preview`]: () =>
        json({ message: "Not found" }, 404),
    });
    await expect(downloadMessagePreview(makeDeps(), "9")).rejects.toThrow(
      LineApiError
    );
  });
});

// ---------------------------------------------------------------------------
// encodeLineUrl
// ---------------------------------------------------------------------------

describe("encodeLineUrl", () => {
  const thai = (text: string) => encodeURIComponent(text);

  it.each([
    [
      "https://cdn.example.com/รูป/a b.png",
      `https://cdn.example.com/${thai("รูป")}/a%20b.png`,
    ],
    [
      "https://cdn.example.com/x?q=ค่า&r=1 2#ส่วน",
      `https://cdn.example.com/x?q=${thai("ค่า")}&r=1%202#${thai("ส่วน")}`,
    ],
    ["https://cdn.example.com/a%20b.png", "https://cdn.example.com/a%20b.png"],
    [
      `https://cdn.example.com/${thai("รูป")}.png`,
      `https://cdn.example.com/${thai("รูป")}.png`,
    ],
    ["https://ตัวอย่าง.ไทย/a.png", "https://xn--72c1a1bt4awk9o.xn--o3cw4h/a.png"],
    ["HTTPS://CDN.Example.com/A.png", "https://cdn.example.com/A.png"],
    ["https://img.example.com", "https://img.example.com"],
    ["https://img.example.com/", "https://img.example.com/"],
    ["https://img.example.com?v=1", "https://img.example.com/?v=1"],
    ["line://ti/p/@linedevelopers", "line://ti/p/@linedevelopers"],
  ])("encodes %s", (input, output) => {
    expect(encodeLineUrl(input)).toBe(output);
  });

  it("returns undefined for values that are not absolute URLs", () => {
    for (const value of ["", "not a url", "/relative/photo.png", "https://"]) {
      expect(encodeLineUrl(value)).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// mimeTypeToLineKind
// ---------------------------------------------------------------------------

describe("mimeTypeToLineKind", () => {
  it.each([
    ["image/jpeg", "image"],
    ["image/jpg", "image"],
    ["image/png", "image"],
    ["IMAGE/PNG", "image"],
    ["image/jpeg; charset=binary", "image"],
    ["video/mp4", "video"],
    ["video/mp4; codecs=avc1", "video"],
    ["audio/mpeg", "audio"],
    ["audio/mp3", "audio"],
    ["audio/mp4", "audio"],
    ["audio/m4a", "audio"],
    ["audio/x-m4a", "audio"],
    ["image/gif", "file"],
    ["image/webp", "file"],
    ["image/heic", "file"],
    ["video/quicktime", "file"],
    ["video/webm", "file"],
    ["audio/ogg", "file"],
    ["audio/wav", "file"],
    ["application/pdf", "file"],
    ["", "file"],
  ] as const)("maps %j to %s", (mimeType, kind) => {
    expect(mimeTypeToLineKind(mimeType)).toBe(kind);
  });
});

// ---------------------------------------------------------------------------
// outboundMediaToMessages
// ---------------------------------------------------------------------------

describe("outboundMediaToMessages", () => {
  const uploader = (
    hosted: (file: FileUpload) => Awaited<ReturnType<LineUploadFile>>
  ) => vi.fn<LineUploadFile>((file) => Promise.resolve(hosted(file)));

  const hostAt = (file: FileUpload) => `${CDN}/${file.filename}`;

  function outboundDeps(
    uploadFile?: LineUploadFile
  ): LineOutboundMediaDeps & { logger: ReturnType<typeof createMockLogger> } {
    return { logger: createMockLogger(), uploadFile };
  }

  async function routeOne(attachment: Attachment, uploadFile?: LineUploadFile) {
    return await outboundMediaToMessages(
      { attachments: [attachment] },
      outboundDeps(uploadFile)
    );
  }

  describe("attachments with an HTTPS URL", () => {
    it("sends JPEG and PNG as image messages previewed by themselves", async () => {
      const result = await routeOne({
        mimeType: "image/png",
        type: "image",
        url: `${CDN}/chart.png`,
      });

      expect(result).toEqual({
        dropped: [],
        linkLines: [],
        messages: [
          {
            originalContentUrl: `${CDN}/chart.png`,
            previewImageUrl: `${CDN}/chart.png`,
            type: "image",
          },
        ],
      });
    });

    it("uses the preview URL from fetchMetadata when it is usable", async () => {
      const withPreview = await routeOne({
        fetchMetadata: { previewUrl: `${CDN}/chart-small.png` },
        mimeType: "image/jpeg",
        type: "image",
        url: `${CDN}/chart.jpg`,
      });
      expect(withPreview.messages[0]).toMatchObject({
        previewImageUrl: `${CDN}/chart-small.png`,
      });

      const insecurePreview = await routeOne({
        fetchMetadata: { previewUrl: "http://cdn.example.com/small.png" },
        mimeType: "image/jpeg",
        type: "image",
        url: `${CDN}/chart.jpg`,
      });
      expect(insecurePreview.messages[0]).toMatchObject({
        previewImageUrl: `${CDN}/chart.jpg`,
      });
    });

    it("sends mp4 as a video only when a preview image is known", async () => {
      const video = await routeOne({
        fetchMetadata: { previewUrl: `${CDN}/clip.jpg` },
        mimeType: "video/mp4",
        name: "clip.mp4",
        type: "video",
        url: `${CDN}/clip.mp4`,
      });
      expect(video.messages).toEqual([
        {
          originalContentUrl: `${CDN}/clip.mp4`,
          previewImageUrl: `${CDN}/clip.jpg`,
          type: "video",
        },
      ]);

      const noPreview = await routeOne({
        mimeType: "video/mp4",
        name: "clip.mp4",
        type: "video",
        url: `${CDN}/clip.mp4`,
      });
      expect(noPreview.messages).toEqual([]);
      expect(noPreview.linkLines).toEqual([`📎 clip.mp4: ${CDN}/clip.mp4`]);
    });

    it("sends m4a and mp3 as audio only when the duration is known", async () => {
      const audio = await routeOne({
        fetchMetadata: { durationMs: "61000" },
        mimeType: "audio/mpeg",
        name: "voice.mp3",
        type: "audio",
        url: `${CDN}/voice.mp3`,
      });
      expect(audio.messages).toEqual([
        {
          duration: 61_000,
          originalContentUrl: `${CDN}/voice.mp3`,
          type: "audio",
        },
      ]);

      for (const durationMs of [undefined, "0", "-5", "abc"]) {
        const result = await routeOne({
          fetchMetadata: durationMs === undefined ? undefined : { durationMs },
          mimeType: "audio/mpeg",
          name: "voice.mp3",
          type: "audio",
          url: `${CDN}/voice.mp3`,
        });
        expect(result.messages).toEqual([]);
        expect(result.linkLines).toEqual([`📎 voice.mp3: ${CDN}/voice.mp3`]);
      }
    });

    it("sends everything else as a link line", async () => {
      const result = await outboundMediaToMessages(
        {
          attachments: [
            {
              mimeType: "application/pdf",
              name: "report.pdf",
              type: "file",
              url: `${CDN}/report.pdf`,
            },
            {
              mimeType: "image/gif",
              name: "party.gif",
              type: "image",
              url: `${CDN}/party.gif`,
            },
            { type: "file", url: `${CDN}/no-name` },
            {
              name: "  multi\nline   name ",
              type: "file",
              url: `${CDN}/x.zip`,
            },
          ],
        },
        outboundDeps()
      );

      expect(result.messages).toEqual([]);
      expect(result.dropped).toEqual([]);
      expect(result.linkLines).toEqual([
        `📎 report.pdf: ${CDN}/report.pdf`,
        `📎 party.gif: ${CDN}/party.gif`,
        `📎 ${CDN}/no-name`,
        `📎 multi line name: ${CDN}/x.zip`,
      ]);
    });

    it("infers the format from the name or URL when no MIME type is given", async () => {
      const fromUrl = await routeOne({ type: "file", url: `${CDN}/photo.PNG` });
      expect(fromUrl.messages[0]).toMatchObject({ type: "image" });

      const fromName = await routeOne({
        name: "scan.pdf",
        type: "image",
        url: `${CDN}/blob/123`,
      });
      expect(fromName.linkLines).toEqual([`📎 scan.pdf: ${CDN}/blob/123`]);
    });

    it("trusts the declared type when nothing names the format", async () => {
      const result = await routeOne({
        type: "image",
        url: `${CDN}/media?id=42`,
      });
      expect(result.messages).toEqual([
        {
          originalContentUrl: `${CDN}/media?id=42`,
          previewImageUrl: `${CDN}/media?id=42`,
          type: "image",
        },
      ]);
    });

    it("links plain-HTTP URLs, which LINE will not fetch", async () => {
      const result = await routeOne({
        mimeType: "image/jpeg",
        name: "photo.jpg",
        type: "image",
        url: "http://cdn.example.com/photo.jpg",
      });
      expect(result.messages).toEqual([]);
      expect(result.linkLines).toEqual([
        "📎 photo.jpg: http://cdn.example.com/photo.jpg",
      ]);
    });

    it("links URLs longer than LINE's 2000-character limit", async () => {
      const base = `${CDN}/`;
      const urlOfLength = (length: number) =>
        `${base}${"a".repeat(length - base.length - 4)}.jpg`;

      const atLimit = await routeOne({
        type: "image",
        url: urlOfLength(LINE_MEDIA_URL_LIMIT),
      });
      expect(atLimit.messages).toHaveLength(1);

      const overLimit = await routeOne({
        type: "image",
        url: urlOfLength(LINE_MEDIA_URL_LIMIT + 1),
      });
      expect(overLimit.messages).toEqual([]);
      expect(overLimit.linkLines).toHaveLength(1);
    });

    it("links media over LINE's size limits", async () => {
      const image = (size: number): Attachment => ({
        mimeType: "image/jpeg",
        name: "big.jpg",
        size,
        type: "image",
        url: `${CDN}/big.jpg`,
      });

      expect(
        (await routeOne(image(LINE_IMAGE_BYTES_LIMIT))).messages
      ).toHaveLength(1);

      const oversizeImage = await routeOne(image(LINE_IMAGE_BYTES_LIMIT + 1));
      expect(oversizeImage.messages).toEqual([]);
      expect(oversizeImage.linkLines).toEqual([`📎 big.jpg: ${CDN}/big.jpg`]);

      const oversizeVideo = await routeOne({
        fetchMetadata: { previewUrl: `${CDN}/v.jpg` },
        mimeType: "video/mp4",
        name: "long.mp4",
        size: LINE_VIDEO_BYTES_LIMIT + 1,
        type: "video",
        url: `${CDN}/long.mp4`,
      });
      expect(oversizeVideo.linkLines).toEqual([`📎 long.mp4: ${CDN}/long.mp4`]);

      const oversizeAudio = await routeOne({
        fetchMetadata: { durationMs: "1000" },
        mimeType: "audio/mp4",
        name: "long.m4a",
        size: LINE_AUDIO_BYTES_LIMIT + 1,
        type: "audio",
        url: `${CDN}/long.m4a`,
      });
      expect(oversizeAudio.linkLines).toEqual([`📎 long.m4a: ${CDN}/long.m4a`]);
    });

    it("does not upload what LINE can already fetch", async () => {
      const uploadFile = uploader(hostAt);
      await routeOne(
        {
          data: Buffer.from("png"),
          mimeType: "image/png",
          type: "image",
          url: `${CDN}/chart.png`,
        },
        uploadFile
      );
      expect(uploadFile).not.toHaveBeenCalled();
    });
  });

  describe("attachments without a usable URL", () => {
    it("drops data it cannot host without uploadFile", async () => {
      const result = await routeOne({
        data: Buffer.from("png"),
        mimeType: "image/png",
        name: "chart.png",
        type: "image",
      });
      expect(result.messages).toEqual([]);
      expect(result.linkLines).toEqual([]);
      expect(result.dropped).toEqual([
        { name: "chart.png", reason: expect.stringContaining("uploadFile") },
      ]);
    });

    it("drops an attachment with neither a URL nor data", async () => {
      const result = await routeOne({ type: "file" });
      expect(result.dropped).toEqual([
        {
          name: "file attachment",
          reason: "The attachment has neither a URL nor data",
        },
      ]);
    });

    it("links a plain-HTTP attachment when nothing can host its data", async () => {
      const result = await routeOne({
        data: Buffer.from("png"),
        mimeType: "image/png",
        name: "chart.png",
        type: "image",
        url: "http://intranet.example.com/chart.png",
      });
      expect(result.linkLines).toEqual([
        "📎 chart.png: http://intranet.example.com/chart.png",
      ]);
    });

    it("hosts data through uploadFile and sends it natively", async () => {
      const uploadFile = uploader(hostAt);
      const result = await routeOne(
        {
          data: Buffer.from("png-bytes"),
          mimeType: "image/png",
          name: "chart.png",
          type: "image",
        },
        uploadFile
      );

      expect(uploadFile).toHaveBeenCalledTimes(1);
      const [file] = uploadFile.mock.calls[0] ?? [];
      expect(file?.filename).toBe("chart.png");
      expect(file?.mimeType).toBe("image/png");
      expect(Buffer.from(file?.data as Buffer).toString()).toBe("png-bytes");
      expect(result.messages).toEqual([
        {
          originalContentUrl: `${CDN}/chart.png`,
          previewImageUrl: `${CDN}/chart.png`,
          type: "image",
        },
      ]);
    });

    it("hosts a plain-HTTP attachment's data instead of linking it", async () => {
      const uploadFile = uploader(hostAt);
      const result = await routeOne(
        {
          data: Buffer.from("png"),
          mimeType: "image/png",
          type: "image",
          url: "http://intranet.example.com/files/chart.png",
        },
        uploadFile
      );
      // Named after the URL's last path segment.
      expect(uploadFile.mock.calls[0]?.[0].filename).toBe("chart.png");
      expect(result.messages).toEqual([
        {
          originalContentUrl: `${CDN}/chart.png`,
          previewImageUrl: `${CDN}/chart.png`,
          type: "image",
        },
      ]);
    });

    it("falls back to the link when hosting fails", async () => {
      const uploadFile = vi.fn<LineUploadFile>(() =>
        Promise.reject(new Error("blob store down"))
      );
      const result = await routeOne(
        {
          data: Buffer.from("png"),
          mimeType: "image/png",
          name: "chart.png",
          type: "image",
          url: "http://intranet.example.com/chart.png",
        },
        uploadFile
      );
      expect(result.dropped).toEqual([]);
      expect(result.linkLines).toEqual([
        "📎 chart.png: http://intranet.example.com/chart.png",
      ]);
    });

    it("drops an attachment whose data cannot be read", async () => {
      const result = await routeOne(
        {
          fetchData: () => Promise.reject(new Error("expired")),
          mimeType: "image/png",
          name: "chart.png",
          type: "image",
        },
        uploader(hostAt)
      );
      expect(result.dropped).toEqual([
        { name: "chart.png", reason: "Reading the data failed: expired" },
      ]);
    });

    it("re-sends an inbound LINE audio natively, keeping its duration", async () => {
      route({
        [`${contentPath("100003")}/transcoding`]: transcoding("succeeded"),
        [contentPath("100003")]: binary("m4a-bytes"),
      });
      const deps = makeDeps();
      const inbound = rehydrateLineAttachment(
        roundTrip(onlyAttachment(lineAudio, deps)),
        deps
      );
      const uploadFile = uploader(() => `${CDN}/voice.m4a`);

      const result = await routeOne(inbound, uploadFile);

      const [file] = uploadFile.mock.calls[0] ?? [];
      expect(file?.filename).toBe("audio-100003");
      expect(file?.mimeType).toBe("audio/mp4");
      expect(Buffer.from(file?.data as Buffer).toString()).toBe("m4a-bytes");
      expect(result.messages).toEqual([
        {
          duration: 4200,
          originalContentUrl: `${CDN}/voice.m4a`,
          type: "audio",
        },
      ]);
    });
  });

  describe("files", () => {
    const png: FileUpload = {
      data: Buffer.from("png-bytes"),
      filename: "chart.png",
      mimeType: "image/png",
    };

    it("drops files when no uploadFile is configured", async () => {
      const result = await outboundMediaToMessages(
        { files: [png] },
        outboundDeps()
      );
      expect(result).toEqual({
        dropped: [
          { name: "chart.png", reason: expect.stringContaining("uploadFile") },
        ],
        linkLines: [],
        messages: [],
      });
    });

    it("sends an image hosted at a returned URL", async () => {
      const uploadFile = uploader(hostAt);
      const result = await outboundMediaToMessages(
        { files: [png] },
        outboundDeps(uploadFile)
      );

      expect(uploadFile).toHaveBeenCalledWith(png);
      expect(result.messages).toEqual([
        {
          originalContentUrl: `${CDN}/chart.png`,
          previewImageUrl: `${CDN}/chart.png`,
          type: "image",
        },
      ]);
    });

    it("infers the format from the file name", async () => {
      const result = await outboundMediaToMessages(
        { files: [{ data: Buffer.from("x"), filename: "PHOTO.JPG" }] },
        outboundDeps(uploader(hostAt))
      );
      expect(result.messages[0]).toMatchObject({ type: "image" });
    });

    it("sends a video when uploadFile returns a preview image", async () => {
      const video: FileUpload = {
        data: Buffer.from("mp4"),
        filename: "clip.mp4",
        mimeType: "video/mp4",
      };

      const withPreview = await outboundMediaToMessages(
        { files: [video] },
        outboundDeps(
          uploader(() => ({
            previewUrl: `${CDN}/clip.jpg`,
            url: `${CDN}/clip.mp4`,
          }))
        )
      );
      expect(withPreview.messages).toEqual([
        {
          originalContentUrl: `${CDN}/clip.mp4`,
          previewImageUrl: `${CDN}/clip.jpg`,
          type: "video",
        },
      ]);

      const urlOnly = await outboundMediaToMessages(
        { files: [video] },
        outboundDeps(uploader(hostAt))
      );
      expect(urlOnly.messages).toEqual([]);
      expect(urlOnly.linkLines).toEqual([`📎 clip.mp4: ${CDN}/clip.mp4`]);
    });

    it("sends audio when uploadFile reports its duration", async () => {
      const voice: FileUpload = {
        data: Buffer.from("mp3"),
        filename: "voice.mp3",
        mimeType: "audio/mpeg",
      };

      const withDuration = await outboundMediaToMessages(
        { files: [voice] },
        outboundDeps(
          uploader(() => ({ durationMs: 3200.4, url: `${CDN}/voice.mp3` }))
        )
      );
      expect(withDuration.messages).toEqual([
        {
          duration: 3200,
          originalContentUrl: `${CDN}/voice.mp3`,
          type: "audio",
        },
      ]);

      const urlOnly = await outboundMediaToMessages(
        { files: [voice] },
        outboundDeps(uploader(hostAt))
      );
      expect(urlOnly.linkLines).toEqual([`📎 voice.mp3: ${CDN}/voice.mp3`]);
    });

    it("hosts other formats and links them", async () => {
      const result = await outboundMediaToMessages(
        {
          files: [
            {
              data: Buffer.from("%PDF"),
              filename: "invoice.pdf",
              mimeType: "application/pdf",
            },
          ],
        },
        outboundDeps(uploader(hostAt))
      );
      expect(result.messages).toEqual([]);
      expect(result.linkLines).toEqual([`📎 invoice.pdf: ${CDN}/invoice.pdf`]);
    });

    it("links hosted media over LINE's size limits", async () => {
      const deps = outboundDeps(uploader(hostAt));
      const atLimit = await outboundMediaToMessages(
        {
          files: [
            {
              data: Buffer.alloc(LINE_IMAGE_BYTES_LIMIT),
              filename: "exact.png",
              mimeType: "image/png",
            },
          ],
        },
        deps
      );
      expect(atLimit.messages).toHaveLength(1);

      const oversize = await outboundMediaToMessages(
        {
          files: [
            {
              data: Buffer.alloc(LINE_IMAGE_BYTES_LIMIT + 1),
              filename: "huge.png",
              mimeType: "image/png",
            },
            {
              // A Blob reports its size without holding 200 MB in the test.
              data: Object.defineProperty(new Blob([]), "size", {
                value: LINE_VIDEO_BYTES_LIMIT + 1,
              }),
              filename: "huge.mp4",
              mimeType: "video/mp4",
            },
          ],
        },
        outboundDeps(
          uploader((file) => ({
            previewUrl: `${CDN}/preview.jpg`,
            url: hostAt(file),
          }))
        )
      );
      expect(oversize.messages).toEqual([]);
      expect(oversize.dropped).toEqual([]);
      expect(oversize.linkLines).toEqual([
        `📎 huge.png: ${CDN}/huge.png`,
        `📎 huge.mp4: ${CDN}/huge.mp4`,
      ]);
    });

    it("drops a file whose upload fails, and keeps going", async () => {
      const uploadFile = vi.fn<LineUploadFile>((file) =>
        file.filename === "broken.png"
          ? Promise.reject(new Error("quota exceeded"))
          : Promise.resolve(hostAt(file))
      );
      const result = await outboundMediaToMessages(
        {
          files: [{ ...png, filename: "broken.png" }, png],
        },
        outboundDeps(uploadFile)
      );

      expect(result.dropped).toEqual([
        { name: "broken.png", reason: "uploadFile failed: quota exceeded" },
      ]);
      expect(result.messages).toHaveLength(1);
    });

    it("drops a file when uploadFile returns no usable HTTPS URL", async () => {
      for (const hosted of [
        "http://cdn.example.com/chart.png",
        "not a url",
        { previewUrl: `${CDN}/p.png` },
        42,
        undefined,
      ]) {
        const result = await outboundMediaToMessages(
          { files: [png] },
          outboundDeps(
            vi.fn<LineUploadFile>(() =>
              Promise.resolve(hosted as Awaited<ReturnType<LineUploadFile>>)
            )
          )
        );
        expect(result.messages).toEqual([]);
        expect(result.dropped).toEqual([
          { name: "chart.png", reason: expect.stringContaining("HTTPS URL") },
        ]);
      }
    });

    it("links a hosted file whose URL is too long once percent-encoded", async () => {
      const tooLong = `${CDN}/${"a".repeat(LINE_MEDIA_URL_LIMIT)}`;
      // 628 characters as returned, 5428 once encoded.
      const thai = `${CDN}/${"ก".repeat(600)}.png`;

      for (const url of [tooLong, thai]) {
        const deps = outboundDeps(uploader(() => url));
        const result = await outboundMediaToMessages({ files: [png] }, deps);

        expect(result.dropped).toEqual([]);
        expect(result.messages).toEqual([]);
        expect(result.linkLines).toEqual([`📎 chart.png: ${url}`]);
        expect(deps.logger.debug).toHaveBeenCalledWith(
          "Sending LINE media as a link",
          {
            name: "chart.png",
            reason: "The URL is over 2000 characters once percent-encoded",
          }
        );
      }
    });
  });

  describe("percent-encoded URLs", () => {
    const THAI = "รูปภาพ";
    const THAI_ENCODED = encodeURIComponent(THAI);
    /** `https://cdn.example.com/<THAI>/my <name>`, as a user might write it. */
    const raw = (name: string) => `${CDN}/${THAI}/my ${name}`;
    /** The same URL percent-encoded, as LINE must receive it. */
    const encoded = (name: string) => `${CDN}/${THAI_ENCODED}/my%20${name}`;

    /** An image URL of Thai characters exactly `length` characters long once encoded. */
    function imageUrlEncodedTo(length: number): string {
      const base = `${CDN}/`;
      const room = length - base.length - ".png".length;
      const thai = Math.floor(room / 9);
      return `${base}${"ก".repeat(thai)}${"a".repeat(room - thai * 9)}.png`;
    }

    it("sends attachment URLs percent-encoded", async () => {
      const result = await outboundMediaToMessages(
        {
          attachments: [
            { mimeType: "image/png", type: "image", url: raw("photo.png") },
            {
              fetchMetadata: { previewUrl: raw("clip.jpg") },
              mimeType: "video/mp4",
              type: "video",
              url: raw("clip.mp4"),
            },
            {
              fetchMetadata: { durationMs: "1000" },
              mimeType: "audio/mpeg",
              type: "audio",
              url: raw("voice.mp3"),
            },
          ],
        },
        outboundDeps()
      );

      expect(result.dropped).toEqual([]);
      expect(result.linkLines).toEqual([]);
      expect(result.messages).toEqual([
        {
          originalContentUrl: encoded("photo.png"),
          previewImageUrl: encoded("photo.png"),
          type: "image",
        },
        {
          originalContentUrl: encoded("clip.mp4"),
          previewImageUrl: encoded("clip.jpg"),
          type: "video",
        },
        {
          duration: 1000,
          originalContentUrl: encoded("voice.mp3"),
          type: "audio",
        },
      ]);
    });

    it("sends URLs from uploadFile percent-encoded", async () => {
      const result = await outboundMediaToMessages(
        {
          files: [
            {
              data: Buffer.from("1"),
              filename: "photo.png",
              mimeType: "image/png",
            },
            {
              data: Buffer.from("2"),
              filename: "clip.mp4",
              mimeType: "video/mp4",
            },
            {
              data: Buffer.from("3"),
              filename: "voice.mp3",
              mimeType: "audio/mpeg",
            },
          ],
        },
        outboundDeps(
          uploader((file) => ({
            durationMs: 1000,
            previewUrl: raw("preview.jpg"),
            url: raw(file.filename),
          }))
        )
      );

      expect(result.messages).toEqual([
        {
          originalContentUrl: encoded("photo.png"),
          previewImageUrl: encoded("preview.jpg"),
          type: "image",
        },
        {
          originalContentUrl: encoded("clip.mp4"),
          previewImageUrl: encoded("preview.jpg"),
          type: "video",
        },
        {
          duration: 1000,
          originalContentUrl: encoded("voice.mp3"),
          type: "audio",
        },
      ]);
    });

    it("leaves already-encoded URLs as they are", async () => {
      const result = await routeOne({
        mimeType: "image/png",
        type: "image",
        url: encoded("photo.png"),
      });
      expect(result.messages).toEqual([
        {
          originalContentUrl: encoded("photo.png"),
          previewImageUrl: encoded("photo.png"),
          type: "image",
        },
      ]);
    });

    it("measures the 2000-character limit on the encoded URL", async () => {
      const atLimit = imageUrlEncodedTo(LINE_MEDIA_URL_LIMIT);
      expect(new URL(atLimit).href).toHaveLength(LINE_MEDIA_URL_LIMIT);
      const fits = await routeOne({ type: "image", url: atLimit });
      expect(fits.messages).toEqual([
        {
          originalContentUrl: new URL(atLimit).href,
          previewImageUrl: new URL(atLimit).href,
          type: "image",
        },
      ]);

      const overLimit = imageUrlEncodedTo(LINE_MEDIA_URL_LIMIT + 1);
      const over = await routeOne({ type: "image", url: overLimit });
      expect(over.messages).toEqual([]);
      expect(over.linkLines).toEqual([`📎 ${overLimit}`]);
    });

    it("links media that fits raw but is too long once encoded, showing the URL as given", async () => {
      // 628 characters as written, 5428 once encoded.
      const url = `${CDN}/${"ก".repeat(600)}.png`;
      expect(url.length).toBeLessThan(LINE_MEDIA_URL_LIMIT);

      const result = await routeOne({
        mimeType: "image/png",
        name: "photo.png",
        type: "image",
        url,
      });

      expect(result.messages).toEqual([]);
      expect(result.dropped).toEqual([]);
      expect(result.linkLines).toEqual([`📎 photo.png: ${url}`]);
    });

    it("rehosts data whose URL is too long once encoded", async () => {
      const uploadFile = uploader(hostAt);
      const result = await routeOne(
        {
          data: Buffer.from("png"),
          mimeType: "image/png",
          name: "photo.png",
          type: "image",
          url: `${CDN}/${"ก".repeat(600)}.png`,
        },
        uploadFile
      );
      expect(uploadFile).toHaveBeenCalledTimes(1);
      expect(result.messages).toEqual([
        {
          originalContentUrl: `${CDN}/photo.png`,
          previewImageUrl: `${CDN}/photo.png`,
          type: "image",
        },
      ]);
    });

    it("ignores a preview URL that is too long once encoded", async () => {
      const longPreview = `${CDN}/${"ก".repeat(600)}.jpg`;

      const image = await routeOne({
        fetchMetadata: { previewUrl: longPreview },
        mimeType: "image/png",
        type: "image",
        url: raw("photo.png"),
      });
      expect(image.messages).toEqual([
        {
          originalContentUrl: encoded("photo.png"),
          previewImageUrl: encoded("photo.png"),
          type: "image",
        },
      ]);

      const video = await routeOne({
        fetchMetadata: { previewUrl: longPreview },
        mimeType: "video/mp4",
        name: "clip.mp4",
        type: "video",
        url: raw("clip.mp4"),
      });
      expect(video.messages).toEqual([]);
      expect(video.linkLines).toEqual([`📎 clip.mp4: ${raw("clip.mp4")}`]);
    });
  });

  it("keeps input order, files before attachments", async () => {
    const result = await outboundMediaToMessages(
      {
        attachments: [
          { mimeType: "image/png", type: "image", url: `${CDN}/a1.png` },
          { name: "a2.pdf", type: "file", url: `${CDN}/a2.pdf` },
          { mimeType: "image/png", type: "image", url: `${CDN}/a3.png` },
        ],
        files: [
          { data: Buffer.from("1"), filename: "f1.png", mimeType: "image/png" },
          {
            data: Buffer.from("2"),
            filename: "f2.txt",
            mimeType: "text/plain",
          },
          {
            data: Buffer.from("3"),
            filename: "f3.jpg",
            mimeType: "image/jpeg",
          },
        ],
      },
      outboundDeps(uploader(hostAt))
    );

    expect(
      result.messages.map((message) =>
        "originalContentUrl" in message ? message.originalContentUrl : null
      )
    ).toEqual([
      `${CDN}/f1.png`,
      `${CDN}/f3.jpg`,
      `${CDN}/a1.png`,
      `${CDN}/a3.png`,
    ]);
    expect(result.linkLines).toEqual([
      `📎 f2.txt: ${CDN}/f2.txt`,
      `📎 a2.pdf: ${CDN}/a2.pdf`,
    ]);
  });

  it("never throws for a malformed item", async () => {
    const result = await outboundMediaToMessages(
      {
        attachments: [
          null as unknown as Attachment,
          { mimeType: "image/png", type: "image", url: `${CDN}/ok.png` },
        ],
        files: [null as unknown as FileUpload],
      },
      outboundDeps(uploader(hostAt))
    );

    expect(result.messages).toHaveLength(1);
    expect(result.dropped.map((item) => item.name)).toEqual([
      "file",
      "attachment",
    ]);
  });

  it("does not cap messages at LINE's five per request", async () => {
    const attachments = Array.from(
      { length: 7 },
      (_, index): Attachment => ({
        mimeType: "image/jpeg",
        type: "image",
        url: `${CDN}/${index}.jpg`,
      })
    );
    const result = await outboundMediaToMessages(
      { attachments },
      outboundDeps()
    );
    expect(result.messages).toHaveLength(7);
  });

  it("returns empty results for empty input", async () => {
    expect(await outboundMediaToMessages({}, outboundDeps())).toEqual({
      dropped: [],
      linkLines: [],
      messages: [],
    });
  });

  it("logs why media went out as a link", async () => {
    const deps = outboundDeps();
    await outboundMediaToMessages(
      {
        attachments: [
          {
            mimeType: "video/mp4",
            name: "clip.mp4",
            type: "video",
            url: `${CDN}/clip.mp4`,
          },
        ],
      },
      deps
    );
    expect(deps.logger.debug).toHaveBeenCalledWith(
      "Sending LINE media as a link",
      { name: "clip.mp4", reason: "A video message needs a preview image URL" }
    );
  });
});
