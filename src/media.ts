/**
 * Inbound and outbound media.
 *
 * Inbound: LINE keeps what users send behind the data API, so every media
 * attachment carries a lazy `fetchData` plus string-only `fetchMetadata` —
 * enough to rebuild `fetchData` after Chat SDK serialized the message for a
 * queue or workflow. Video and audio cannot be downloaded until LINE finishes
 * transcoding them. Content a LIFF app hosted itself (`contentProvider.type:
 * "external"`) is fetched from its own server, never with the channel token.
 *
 * Every download is capped at `maxDownloadBytes` and bounded by
 * `downloadTimeoutMs` (see `LineApiOptions`); a file whose reported size is
 * over the cap is refused before anything is downloaded.
 *
 * Outbound: LINE has no upload endpoint. Image, video, and audio messages
 * carry HTTPS URLs that LINE fetches itself, so binaries are hosted first
 * through the `uploadFile` hook, and anything LINE cannot show natively goes
 * out as a link line instead. LINE wants those URLs percent-encoded as UTF-8
 * and measures its 2000-character limit on that form, so every URL is
 * encoded ({@link encodeLineUrl}) before it is measured and sent.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#get-content
 * @see https://developers.line.biz/en/reference/messaging-api/#image-message
 */

import {
  AdapterError,
  type AttachmentTransport,
  downloadAttachment,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import type { Attachment, FileUpload, Logger } from "chat";
import {
  downloadLineContent,
  downloadTooLargeError,
  type LineApiOptions,
  requestLineApi,
  resolveDownloadLimits,
} from "./api";
import type {
  LineAudioMessageContent,
  LineFileMessageContent,
  LineHostedMedia,
  LineImageMessageContent,
  LineLocationMessageContent,
  LineMessageContent,
  LineOutboundMessage,
  LineTranscodingResponse,
  LineUploadFile,
  LineVideoMessageContent,
} from "./types";

// ---------------------------------------------------------------------------
// Limits and lookup tables
// ---------------------------------------------------------------------------

/** Message types whose binary LINE serves through the content API. */
export type LineMediaKind = "audio" | "file" | "image" | "video";

/**
 * Longest `originalContentUrl` or `previewImageUrl` LINE accepts, counted
 * on the percent-encoded URL.
 */
export const LINE_MEDIA_URL_LIMIT = 2000;

/** Largest image (JPEG or PNG) an image message may point to, in bytes. */
export const LINE_IMAGE_BYTES_LIMIT = 10 * 1024 * 1024;

/** Largest video (mp4) a video message may point to, in bytes. */
export const LINE_VIDEO_BYTES_LIMIT = 200 * 1024 * 1024;

/** Largest audio file (m4a or mp3) an audio message may point to, in bytes. */
export const LINE_AUDIO_BYTES_LIMIT = 200 * 1024 * 1024;

const MEGABYTE = 1024 * 1024;
const DEFAULT_TRANSCODING_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;

const NO_UPLOADER_REASON =
  "LINE has no upload endpoint; configure uploadFile to send binary files";

const FILE_EXTENSION = /\.([\da-z]+)$/i;
const WHITESPACE = /\s+/g;

/**
 * The formats LINE can send natively: JPEG and PNG images, mp4 video, and
 * m4a or mp3 audio, under every MIME spelling those commonly arrive with.
 */
const NATIVE_KIND_BY_MIME_TYPE = new Map<string, LineMediaKind>([
  ["audio/m4a", "audio"],
  ["audio/mp3", "audio"],
  ["audio/mp4", "audio"],
  ["audio/mpeg", "audio"],
  ["audio/x-m4a", "audio"],
  ["image/jpeg", "image"],
  ["image/jpg", "image"],
  ["image/png", "image"],
  ["video/mp4", "video"],
]);

/** MIME types for common extensions, for items known only by name. */
const MIME_TYPE_BY_EXTENSION = new Map<string, string>([
  ["aac", "audio/aac"],
  ["csv", "text/csv"],
  ["doc", "application/msword"],
  [
    "docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  ["gif", "image/gif"],
  ["heic", "image/heic"],
  ["htm", "text/html"],
  ["html", "text/html"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["json", "application/json"],
  ["m4a", "audio/mp4"],
  ["md", "text/markdown"],
  ["mov", "video/quicktime"],
  ["mp3", "audio/mpeg"],
  ["mp4", "video/mp4"],
  ["ogg", "audio/ogg"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["ppt", "application/vnd.ms-powerpoint"],
  [
    "pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
  ["rar", "application/vnd.rar"],
  ["svg", "image/svg+xml"],
  ["txt", "text/plain"],
  ["wav", "audio/wav"],
  ["webm", "video/webm"],
  ["webp", "image/webp"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["zip", "application/zip"],
]);

/**
 * What LINE serves user-sent media as. LINE's own SDK samples save this
 * content as `.jpg`, `.mp4`, and `.m4a`; `audio/mp4` is the registered MIME
 * type for m4a.
 */
const INBOUND_MIME_TYPES = {
  audio: "audio/mp4",
  image: "image/jpeg",
  video: "video/mp4",
} as const;

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** What the media helpers need from the adapter. */
export interface LineMediaDeps {
  /** Credentials and base URLs. Downloads go to `blobApiUrl`. */
  api: LineApiOptions;
  logger: Logger;
  /**
   * Transport for content hosted outside LINE. Defaults to the SSRF-safe
   * HTTPS transport of `downloadAttachment`; replace it to route those
   * downloads through an egress proxy.
   */
  transport?: AttachmentTransport;
}

/** Options for {@link downloadMessageContent}. */
export interface DownloadMessageContentOptions {
  /**
   * URL of content a LIFF app hosted itself (`contentProvider.type:
   * "external"`). It is downloaded directly, without LINE credentials.
   */
  externalUrl?: string;
  /** Message type. Video and audio wait for LINE to finish transcoding. */
  kind?: LineMediaKind;
  /** Clock for the transcoding deadline. Tests replace it with a fake one. */
  now?: () => number;
  /** Delay between transcoding status checks. @default 1000 */
  pollIntervalMs?: number;
  /**
   * Size of the content in bytes, when known — a file message's `fileSize`.
   * Content over `maxDownloadBytes` is then refused before anything is
   * downloaded.
   */
  size?: number;
  /** Waits between status checks. Tests replace it to skip real delays. */
  sleep?: (ms: number) => Promise<void>;
  /** Longest wait for transcoding before giving up. @default 30000 */
  transcodingTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Inbound attachments
// ---------------------------------------------------------------------------

/**
 * Build Chat SDK attachments for an inbound message.
 *
 * - image, video, audio, file → one attachment with a lazy `fetchData`
 * - location → a map link, shaped like the official WhatsApp adapter's
 * - text and stickers → none
 *
 * `fetchMetadata` holds only strings so it survives JSON serialization:
 * `lineMessageId`, `lineContentType` (the LINE message type), and for media
 * `lineContentProvider` (`line` or `external`). It also carries `durationMs`
 * and, for external content, `previewUrl` — the hints
 * {@link outboundMediaToMessages} reads to send the attachment back out.
 */
export function buildInboundAttachments(
  content: LineMessageContent,
  deps: LineMediaDeps
): Attachment[] {
  switch (content.type) {
    case "audio":
    case "image":
    case "video":
      return [buildMediaAttachment(content, deps)];
    case "file":
      return [buildFileAttachment(content, deps)];
    case "location":
      return buildLocationAttachments(content);
    default:
      return [];
  }
}

function buildMediaAttachment(
  content:
    | LineAudioMessageContent
    | LineImageMessageContent
    | LineVideoMessageContent,
  deps: LineMediaDeps
): Attachment {
  const kind = content.type;
  const messageId = content.id;
  const provider = content.contentProvider;
  const external = provider?.type === "external";
  const externalUrl = external ? provider.originalContentUrl : undefined;

  const fetchMetadata: Record<string, string> = {
    lineContentProvider: provider?.type ?? "line",
    lineContentType: kind,
    lineMessageId: messageId,
  };
  // Only external content has a preview anyone can fetch without a token.
  if (externalUrl && provider?.previewImageUrl) {
    fetchMetadata.previewUrl = provider.previewImageUrl;
  }
  const durationMs = readDuration(
    content.type === "image" ? undefined : content.duration
  );
  if (durationMs !== undefined) {
    fetchMetadata.durationMs = String(durationMs);
  }

  const attachment: Attachment = {
    fetchData: contentFetcher(deps, messageId, { external, externalUrl, kind }),
    fetchMetadata,
    mimeType: externalUrl
      ? guessExternalMimeType(externalUrl, kind)
      : INBOUND_MIME_TYPES[kind],
    name: `${kind}-${messageId}`,
    type: kind,
  };
  if (externalUrl) {
    attachment.url = externalUrl;
  }
  return attachment;
}

function buildFileAttachment(
  content: LineFileMessageContent,
  deps: LineMediaDeps
): Attachment {
  const messageId = content.id;
  const name = content.fileName || `file-${messageId}`;
  const size =
    Number.isFinite(content.fileSize) && content.fileSize >= 0
      ? content.fileSize
      : undefined;
  const attachment: Attachment = {
    // A file over `maxDownloadBytes` is refused from its reported size, so
    // Chat SDK reading a huge `.txt` for an AI prompt costs no download.
    fetchData: contentFetcher(deps, messageId, { kind: "file", size }),
    fetchMetadata: { lineContentType: "file", lineMessageId: messageId },
    mimeType: mimeTypeFromName(name) ?? "application/octet-stream",
    name,
    type: "file",
  };
  if (size !== undefined) {
    attachment.size = size;
  }
  return attachment;
}

/**
 * A location becomes a map link with the same shape the official WhatsApp
 * adapter uses, so bots can recognize locations alike on both platforms.
 */
function buildLocationAttachments(
  content: LineLocationMessageContent
): Attachment[] {
  const { latitude, longitude } = content;
  if (!(Number.isFinite(latitude) && Number.isFinite(longitude))) {
    return [];
  }
  return [
    {
      mimeType: "application/geo+json",
      name: content.title || content.address || "Location",
      type: "file",
      url: `https://www.google.com/maps?q=${latitude},${longitude}`,
    },
  ];
}

/** Trust a hosted file's extension only when it agrees with the message type. */
function guessExternalMimeType(
  url: string,
  kind: keyof typeof INBOUND_MIME_TYPES
): string {
  const guess = mimeTypeFromUrl(url);
  return guess?.startsWith(`${kind}/`) ? guess : INBOUND_MIME_TYPES[kind];
}

/**
 * Rebuild `fetchData` on an attachment restored from JSON.
 *
 * Chat SDK serializes messages for queues and workflows, which drops
 * functions; `fetchMetadata` survives and says where the content lives.
 * Attachments this adapter did not build are returned unchanged.
 */
export function rehydrateLineAttachment(
  attachment: Attachment,
  deps: LineMediaDeps
): Attachment {
  const metadata = attachment.fetchMetadata;
  const messageId = metadata?.lineMessageId;
  if (!messageId) {
    return attachment;
  }

  const external = metadata?.lineContentProvider === "external";
  return {
    ...attachment,
    fetchData: contentFetcher(deps, messageId, {
      external,
      externalUrl: external ? attachment.url : undefined,
      kind: toMediaKind(metadata?.lineContentType),
      size: attachment.size,
    }),
  };
}

/**
 * The lazy download behind an inbound attachment, shared by fresh and
 * rehydrated attachments so both behave the same.
 */
function contentFetcher(
  deps: LineMediaDeps,
  messageId: string,
  source: {
    external?: boolean;
    externalUrl?: string;
    kind?: LineMediaKind;
    size?: number;
  }
): () => Promise<Buffer> {
  const { external, externalUrl, kind, size } = source;
  return () => {
    // LINE does not store content a LIFF app hosted itself, so without the
    // app's URL there is nothing to download — and the content endpoint must
    // not be asked for it.
    if (external && !externalUrl) {
      return Promise.reject(
        new ValidationError(
          "line",
          `LINE message ${messageId} is hosted outside LINE, but its attachment has no URL`
        )
      );
    }
    return downloadMessageContent(deps, messageId, { externalUrl, kind, size });
  };
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/**
 * Download the binary of an inbound image, video, audio, or file message.
 *
 * LINE transcodes video and audio after delivery and serves them only once
 * that succeeds, so their preparation status is polled first. External
 * content is downloaded from its own URL with no LINE credentials attached,
 * through `downloadAttachment` (HTTPS only, internal addresses refused, every
 * redirect revalidated).
 *
 * Every download is capped at `deps.api.maxDownloadBytes` (100 MiB by
 * default) and bounded by `deps.api.downloadTimeoutMs` (two minutes by
 * default). External images, video, and audio are also capped at what LINE
 * accepts for their type.
 *
 * @throws ValidationError when `messageId` is empty, or the content is over
 * `maxDownloadBytes` — known from `options.size` before anything is
 * downloaded, otherwise from the response
 * @throws AdapterError with code `NOT_FOUND` when LINE failed to transcode
 * @throws NetworkError when transcoding outlasts `transcodingTimeoutMs`, the
 * download fails in transit or times out, or external content is over its
 * cap
 * @throws LineApiError when LINE rejects a request, e.g. 404 once the
 * content has expired
 */
export async function downloadMessageContent(
  deps: LineMediaDeps,
  messageId: string,
  options: DownloadMessageContentOptions = {}
): Promise<Buffer> {
  const path = contentPath(messageId);
  const { maxBytes } = resolveDownloadLimits(deps.api);
  if (options.size !== undefined && options.size > maxBytes) {
    throw downloadTooLargeError(
      `LINE message ${messageId}`,
      maxBytes,
      options.size
    );
  }
  if (options.externalUrl) {
    return await downloadExternalContent(
      deps,
      messageId,
      options.externalUrl,
      options.kind
    );
  }
  if (options.kind === "video" || options.kind === "audio") {
    await waitForTranscoding(deps, messageId, options.kind, options);
  }
  const { data } = await downloadLineContent(deps.api, path);
  return data;
}

/**
 * Download the preview image LINE generated for an inbound image or video.
 *
 * @throws ValidationError when `messageId` is empty
 * @throws LineApiError when LINE rejects the request
 */
export async function downloadMessagePreview(
  deps: LineMediaDeps,
  messageId: string
): Promise<Buffer> {
  const { data } = await downloadLineContent(
    deps.api,
    `${contentPath(messageId)}/preview`
  );
  return data;
}

function contentPath(messageId: string): string {
  if (!messageId) {
    throw new ValidationError(
      "line",
      "A message ID is required to download LINE content"
    );
  }
  // IDs come back from serialized metadata, so keep them inside the path.
  return `/v2/bot/message/${encodeURIComponent(messageId)}/content`;
}

async function downloadExternalContent(
  deps: LineMediaDeps,
  messageId: string,
  url: string,
  kind: LineMediaKind | undefined
): Promise<Buffer> {
  const { maxBytes, timeoutMs } = resolveDownloadLimits(deps.api);
  // LINE never accepts larger media for these message types.
  const typeLimit = kind ? bytesLimit(kind) : undefined;
  try {
    // No headers on purpose: the channel access token must never travel to
    // a host LINE does not run.
    return await downloadAttachment(url, {
      adapter: "line",
      limit: Math.min(maxBytes, typeLimit ?? Number.POSITIVE_INFINITY),
      timeoutMs,
      transport: deps.transport,
    });
  } catch (error) {
    if (error instanceof AdapterError) {
      throw error;
    }
    throw new NetworkError(
      "line",
      `Downloading the external content of LINE message ${messageId} failed`,
      error instanceof Error ? error : undefined
    );
  }
}

/**
 * Poll the transcoding status until LINE reports the content ready.
 *
 * The deadline is wall-clock time, so slow status responses count too.
 */
async function waitForTranscoding(
  deps: LineMediaDeps,
  messageId: string,
  kind: "audio" | "video",
  options: DownloadMessageContentOptions
): Promise<void> {
  const timeoutMs =
    options.transcodingTimeoutMs ?? DEFAULT_TRANSCODING_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const path = `${contentPath(messageId)}/transcoding`;
  const deadline = now() + timeoutMs;

  let status = await fetchTranscodingStatus(deps, path);
  while (status === "processing") {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new NetworkError(
        "line",
        `Timed out after ${timeoutMs} ms waiting for LINE to transcode ${kind} ${messageId}`
      );
    }
    deps.logger.debug("Waiting for LINE to transcode content", {
      kind,
      messageId,
    });
    await sleep(Math.min(pollIntervalMs, remaining));
    status = await fetchTranscodingStatus(deps, path);
  }

  if (status === "failed") {
    throw new AdapterError(
      `LINE failed to transcode ${kind} ${messageId}, so it cannot be downloaded`,
      "line",
      "NOT_FOUND"
    );
  }
  // "succeeded" — or a status newer than this adapter, in which case the
  // content request itself accepts or rejects the download.
}

async function fetchTranscodingStatus(
  deps: LineMediaDeps,
  path: string
): Promise<string | undefined> {
  const { data } = await requestLineApi<LineTranscodingResponse>(
    deps.api,
    path,
    { blob: true }
  );
  return data?.status;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ---------------------------------------------------------------------------
// Outbound media
// ---------------------------------------------------------------------------

/**
 * What `uploadFile` may return. `durationMs` lets an uploaded audio file go
 * out as an audio message, which LINE cannot send without its length.
 */
export interface LineHostedAudio extends LineHostedMedia {
  /** Length of the audio in milliseconds. */
  durationMs?: number;
}

/** A file or attachment that could not be delivered in any form. */
export interface LineDroppedMedia {
  /** File name, URL, or type — whatever identifies the item best. */
  name: string;
  /** Why it was dropped, for logs. */
  reason: string;
}

/** Outcome of {@link outboundMediaToMessages}. */
export interface LineOutboundMedia {
  /** Items that could not be delivered in any form. */
  dropped: LineDroppedMedia[];
  /** `📎 name: url` lines for media LINE cannot show natively. */
  linkLines: string[];
  /** Native image, video, and audio messages, in input order. */
  messages: LineOutboundMessage[];
}

/** What {@link outboundMediaToMessages} needs from the adapter. */
export interface LineOutboundMediaDeps {
  logger: Logger;
  /** Hosts binaries so LINE can fetch them. Without it, binaries are dropped. */
  uploadFile?: LineUploadFile;
}

/** What one file or attachment turned into. */
type Delivery =
  | { line: string; type: "link" }
  | { message: LineOutboundMessage; type: "message" }
  | { reason: string; type: "dropped" };

/** A URL LINE can fetch, plus what it needs to show it natively. */
interface HostedMedia {
  durationMs?: number;
  kind: LineMediaKind;
  /** The URL as given, shown in a link line. */
  link: string;
  name?: string;
  /** Percent-encoded HTTPS preview URL that fits LINE's limit. */
  previewUrl?: string;
  /** Size in bytes, when known. */
  size?: number;
  /** Percent-encoded HTTPS URL that fits LINE's limit. */
  url: string;
}

/** A binary that `uploadFile` has to host before LINE can fetch it. */
interface UploadCandidate {
  durationMs?: number;
  kind: LineMediaKind;
  load: () => FileUpload | Promise<FileUpload>;
  name: string;
  previewUrl?: string;
  /** Declared size in bytes, used when the loaded data's size is unknown. */
  size?: number;
}

/**
 * Turn outbound `files` and `attachments` into LINE messages.
 *
 * LINE has no upload endpoint, so every image, video, and audio message
 * points at an HTTPS URL that LINE fetches itself:
 *
 * - an attachment with an HTTPS URL of at most 2000 characters once
 *   percent-encoded is sent without hosting
 * - a file, or an attachment with only `data` or `fetchData`, is hosted
 *   through `uploadFile` first, which must return an HTTPS URL; without
 *   `uploadFile` it is dropped
 * - JPEG and PNG become image messages, previewed by `previewUrl` or the
 *   image itself; mp4 becomes a video message when a preview image URL is
 *   known; m4a and mp3 become audio messages when their duration is known
 * - everything else becomes a `📎 name: url` link line: other formats, media
 *   missing what LINE requires, media over LINE's size limits (images 10 MB,
 *   video and audio 200 MB), and plain-HTTP or overlong URLs
 *
 * Messages carry every URL percent-encoded as UTF-8 ({@link encodeLineUrl}),
 * as LINE requires, and the 2000-character limit is measured on that form:
 * a Thai path that fits raw can be too long once encoded, and then goes out
 * as a link line. Link lines show the URL as it was given, for people to
 * read.
 *
 * Preview and duration come from `fetchMetadata.previewUrl` and
 * `fetchMetadata.durationMs` on attachments, or from what `uploadFile`
 * returns (see {@link LineHostedAudio}). An image with no preview of its own
 * is previewed by itself: LINE documents a 1 MB preview limit but fetches the
 * URL only when the chat shows it, so the send is not refused.
 *
 * Files come before attachments and each keeps its input order. One bad item
 * never fails the batch: it lands in `dropped`, which this function does not
 * log. `messages` is not capped at LINE's five per request.
 */
export async function outboundMediaToMessages(
  input: { attachments?: Attachment[]; files?: FileUpload[] },
  deps: LineOutboundMediaDeps
): Promise<LineOutboundMedia> {
  const result: LineOutboundMedia = {
    dropped: [],
    linkLines: [],
    messages: [],
  };

  // Sequential on purpose: results keep their input order and `uploadFile`
  // never sees a burst of concurrent uploads.
  // The label is read inside `try` too: one malformed item must not throw.
  for (const file of input.files ?? []) {
    let name = "file";
    try {
      name = fileLabel(file);
      record(result, name, await deliverFile(file, deps));
    } catch (error) {
      result.dropped.push({ name, reason: errorMessage(error) });
    }
  }
  for (const attachment of input.attachments ?? []) {
    let name = "attachment";
    try {
      name = attachmentLabel(attachment);
      record(result, name, await deliverAttachment(attachment, deps));
    } catch (error) {
      result.dropped.push({ name, reason: errorMessage(error) });
    }
  }

  return result;
}

function record(
  result: LineOutboundMedia,
  name: string,
  delivery: Delivery
): void {
  switch (delivery.type) {
    case "message":
      result.messages.push(delivery.message);
      return;
    case "link":
      result.linkLines.push(delivery.line);
      return;
    case "dropped":
      result.dropped.push({ name, reason: delivery.reason });
      return;
    default:
      return;
  }
}

async function deliverFile(
  file: FileUpload,
  deps: LineOutboundMediaDeps
): Promise<Delivery> {
  const mimeType = file.mimeType ?? mimeTypeFromName(file.filename);
  return await deliverUpload(
    {
      kind: mimeType ? mimeTypeToLineKind(mimeType) : "file",
      load: () => file,
      name: fileLabel(file),
    },
    deps
  );
}

async function deliverAttachment(
  attachment: Attachment,
  deps: LineOutboundMediaDeps
): Promise<Delivery> {
  const kind = attachmentKind(attachment);
  const name = attachment.name?.trim() || undefined;
  const hints = {
    durationMs: readDuration(attachment.fetchMetadata?.durationMs),
    previewUrl: toLineMediaUrl(attachment.fetchMetadata?.previewUrl),
  };
  const { url } = attachment;

  // A URL LINE can fetch itself needs no hosting.
  const mediaUrl = toLineMediaUrl(url);
  if (url !== undefined && mediaUrl !== undefined) {
    return deliverHosted(
      { ...hints, kind, link: url, name, size: attachment.size, url: mediaUrl },
      deps.logger
    );
  }

  const hasData =
    attachment.data !== undefined || attachment.fetchData !== undefined;
  if (hasData && deps.uploadFile) {
    const fileName = name ?? fileNameFromUrl(url) ?? attachment.type;
    const uploaded = await deliverUpload(
      {
        ...hints,
        kind,
        load: () => loadAttachment(attachment, fileName),
        name: fileName,
        size: attachment.size,
      },
      deps
    );
    if (uploaded.type !== "dropped" || !isWebUrl(url)) {
      return uploaded;
    }
    deps.logger.debug("Hosting LINE media failed; sending it as a link", {
      name,
      reason: uploaded.reason,
    });
  }

  // Plain HTTP, or a URL too long for a media message, still works as a link.
  if (isWebUrl(url)) {
    return { line: linkLine(name, url), type: "link" };
  }
  return dropped(
    hasData ? NO_UPLOADER_REASON : "The attachment has neither a URL nor data"
  );
}

async function deliverUpload(
  candidate: UploadCandidate,
  deps: LineOutboundMediaDeps
): Promise<Delivery> {
  const { uploadFile } = deps;
  if (!uploadFile) {
    return dropped(NO_UPLOADER_REASON);
  }

  let file: FileUpload;
  try {
    file = await candidate.load();
  } catch (error) {
    return dropped(`Reading the data failed: ${errorMessage(error)}`);
  }

  let hosted: LineHostedAudio | undefined;
  try {
    hosted = readHostedMedia(await uploadFile(file));
  } catch (error) {
    return dropped(`uploadFile failed: ${errorMessage(error)}`);
  }
  if (!(hosted && parseWebUrl(hosted.url)?.protocol === "https:")) {
    return dropped("uploadFile must return an HTTPS URL");
  }

  const url = toLineMediaUrl(hosted.url);
  if (url === undefined) {
    // Hosted, but too long for a media message once percent-encoded; a link
    // still reaches the file.
    return deliverLink(
      candidate.name,
      hosted.url,
      `The URL is over ${LINE_MEDIA_URL_LIMIT} characters once percent-encoded`,
      deps.logger
    );
  }

  return deliverHosted(
    {
      durationMs: readDuration(hosted.durationMs) ?? candidate.durationMs,
      kind: candidate.kind,
      link: hosted.url,
      name: candidate.name,
      previewUrl: toLineMediaUrl(hosted.previewUrl) ?? candidate.previewUrl,
      // Media over LINE's size limits is still hosted: it goes out as a link
      // line, the same way an oversized attachment URL or a PDF does.
      size: byteLength(file.data) ?? candidate.size,
      url,
    },
    deps.logger
  );
}

function deliverHosted(media: HostedMedia, logger: Logger): Delivery {
  const native = toNativeMessage(media);
  if ("message" in native) {
    return { message: native.message, type: "message" };
  }
  return deliverLink(media.name, media.link, native.reason, logger);
}

function deliverLink(
  name: string | undefined,
  url: string,
  reason: string,
  logger: Logger
): Delivery {
  logger.debug("Sending LINE media as a link", { name, reason });
  return { line: linkLine(name, url), type: "link" };
}

/** Build the native message, or say why LINE cannot show the media natively. */
function toNativeMessage(
  media: HostedMedia
): { message: LineOutboundMessage } | { reason: string } {
  const sizeProblem = sizeLimitProblem(media.kind, media.size);
  if (sizeProblem) {
    return { reason: sizeProblem };
  }

  switch (media.kind) {
    case "image":
      return {
        message: {
          originalContentUrl: media.url,
          previewImageUrl: media.previewUrl ?? media.url,
          type: "image",
        },
      };
    case "video":
      return media.previewUrl
        ? {
            message: {
              originalContentUrl: media.url,
              previewImageUrl: media.previewUrl,
              type: "video",
            },
          }
        : { reason: "A video message needs a preview image URL" };
    case "audio":
      return media.durationMs
        ? {
            message: {
              duration: media.durationMs,
              originalContentUrl: media.url,
              type: "audio",
            },
          }
        : { reason: "An audio message needs the audio's duration" };
    default:
      return { reason: "LINE has no message type for this format" };
  }
}

async function loadAttachment(
  attachment: Attachment,
  filename: string
): Promise<FileUpload> {
  const data = attachment.data ?? (await attachment.fetchData?.());
  if (data === undefined) {
    throw new ValidationError("line", "The attachment has no data");
  }
  return { data, filename, mimeType: attachmentMimeType(attachment) };
}

/** Accept what `uploadFile` returned only in a shape this module knows. */
function readHostedMedia(value: unknown): LineHostedAudio | undefined {
  if (typeof value === "string") {
    return { url: value };
  }
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as LineHostedMedia).url === "string"
  ) {
    return value as LineHostedAudio;
  }
  return undefined;
}

function dropped(reason: string): Delivery {
  return { reason, type: "dropped" };
}

function linkLine(name: string | undefined, url: string): string {
  const label = name?.replace(WHITESPACE, " ").trim();
  return label ? `📎 ${label}: ${url}` : `📎 ${url}`;
}

function fileLabel(file: FileUpload): string {
  return file.filename || "file";
}

function attachmentLabel(attachment: Attachment): string {
  return (
    attachment.name?.trim() ||
    (isWebUrl(attachment.url) ? attachment.url : undefined) ||
    `${attachment.type} attachment`
  );
}

// ---------------------------------------------------------------------------
// Formats, sizes, and URLs
// ---------------------------------------------------------------------------

/**
 * Map a MIME type to the LINE message type that can carry it.
 *
 * LINE sends only JPEG and PNG images, mp4 video, and m4a or mp3 audio
 * natively; anything else is a `file`, delivered as a link. Parameters such
 * as `; codecs=…` and letter case are ignored.
 */
export function mimeTypeToLineKind(mimeType: string): LineMediaKind {
  const essence = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  return NATIVE_KIND_BY_MIME_TYPE.get(essence) ?? "file";
}

/**
 * The MIME type decides; without one, a recognized extension in the name or
 * URL; without either, the attachment's declared type.
 */
function attachmentKind(attachment: Attachment): LineMediaKind {
  const mimeType = attachmentMimeType(attachment);
  if (mimeType) {
    return mimeTypeToLineKind(mimeType);
  }
  return toMediaKind(attachment.type) ?? "file";
}

function attachmentMimeType(attachment: Attachment): string | undefined {
  return (
    attachment.mimeType ??
    mimeTypeFromName(attachment.name) ??
    mimeTypeFromUrl(attachment.url)
  );
}

function mimeTypeFromName(name: string | undefined): string | undefined {
  const extension = name ? FILE_EXTENSION.exec(name)?.[1] : undefined;
  return extension
    ? MIME_TYPE_BY_EXTENSION.get(extension.toLowerCase())
    : undefined;
}

function mimeTypeFromUrl(url: string | undefined): string | undefined {
  return mimeTypeFromName(parseWebUrl(url)?.pathname);
}

function fileNameFromUrl(url: string | undefined): string | undefined {
  const segment = parseWebUrl(url)?.pathname.split("/").pop();
  if (!segment) {
    return undefined;
  }
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function toMediaKind(value: string | undefined): LineMediaKind | undefined {
  return value === "audio" ||
    value === "file" ||
    value === "image" ||
    value === "video"
    ? value
    : undefined;
}

function bytesLimit(kind: LineMediaKind): number | undefined {
  switch (kind) {
    case "image":
      return LINE_IMAGE_BYTES_LIMIT;
    case "video":
      return LINE_VIDEO_BYTES_LIMIT;
    case "audio":
      return LINE_AUDIO_BYTES_LIMIT;
    default:
      return undefined;
  }
}

function sizeLimitProblem(
  kind: LineMediaKind,
  size: number | undefined
): string | undefined {
  const limit = bytesLimit(kind);
  if (limit === undefined || size === undefined || size <= limit) {
    return undefined;
  }
  return `The ${kind} is ${size} bytes; LINE accepts at most ${limit / MEGABYTE} MB`;
}

function byteLength(data: unknown): number | undefined {
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return data.byteLength;
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.size;
  }
  return undefined;
}

/**
 * Positive whole milliseconds, from a number or its string form (the shape
 * `fetchMetadata` stores).
 */
function readDuration(value: unknown): number | undefined {
  const ms = typeof value === "string" ? Number(value) : value;
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return undefined;
  }
  const rounded = Math.round(ms);
  return rounded > 0 ? rounded : undefined;
}

/**
 * Percent-encode a URL the way LINE requires: path, query, and fragment as
 * UTF-8 percent-escapes and an internationalized host in punycode — the
 * WHATWG URL serialization browsers send. A Thai path or a space arrives as
 * `%E0%B8%…` or `%20`, and an already-encoded URL comes back unchanged.
 * LINE measures its URL length limits on this form.
 *
 * A bare origin keeps its missing trailing slash: LINE appends `/1040` and
 * friends to an imagemap `baseUrl`, which must not turn into `//1040`.
 *
 * @returns The encoded URL, or undefined when `value` is not an absolute URL
 * @see https://developers.line.biz/en/reference/messaging-api/#url-encoding
 */
export function encodeLineUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const { href } = url;
  const addedSlash =
    url.pathname === "/" &&
    href.endsWith("/") &&
    !value.trimEnd().endsWith("/");
  return addedSlash ? href.slice(0, -1) : href;
}

/**
 * The URL LINE fetches media from: HTTPS and at most 2000 characters once
 * percent-encoded. Returns the encoded form, or undefined when LINE could
 * not fetch the URL.
 */
function toLineMediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const encoded = encodeLineUrl(value);
  return encoded?.startsWith("https:") && encoded.length <= LINE_MEDIA_URL_LIMIT
    ? encoded
    : undefined;
}

function isWebUrl(value: unknown): value is string {
  return typeof value === "string" && parseWebUrl(value) !== undefined;
}

function parseWebUrl(value: string | undefined): URL | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
