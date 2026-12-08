/**
 * LINE-native data on inbound messages.
 *
 * Chat SDK's `Message` has no slot for what LINE adds to a message: structured
 * mentions, LINE emoji, stickers, locations, media metadata, and the quote and
 * read tokens. All of it is already on `message.raw` (the webhook event), so
 * this module derives it from there instead of copying it onto the message:
 *
 * - {@link getLineMessageData} reads it from any message whose `raw` holds a
 *   LINE webhook event, including the plain `Message` objects Chat SDK
 *   rebuilds when a message comes back from a queue, a workflow step, or
 *   `JSON.parse(…, reviver)`.
 * - {@link LineMessage} is the `Message` the adapter hands to handlers, with
 *   the same data as typed getters. The getters live on the prototype, so a
 *   `LineMessage` serializes exactly like a plain `Message`, and they read
 *   `raw` on every access, so they never go stale.
 *
 * Thread history is the exception: Chat SDK drops `raw` when it persists a
 * message to history, so messages read back from there carry no LINE data and
 * {@link getLineMessageData} returns null for them.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#message-event
 */

import { Message } from "chat";
import type { LineRawMessage } from "../index";
import type { LineMediaKind } from "../media";
import type {
  LineContentProvider,
  LineEmoji,
  LineImageSet,
  LineMessageContent,
  LineSource,
  LineSourceType,
  LineStickerMessageContent,
} from "../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A mention LINE reported on an inbound text message. */
export interface LineInboundMention {
  /** Where the mention text (for example `@Alice`) starts in the message text. */
  index: number;
  /**
   * True when the mentioned user is this bot: LINE flagged the mention with
   * `isSelf`, or the mentioned user ID is the webhook's `destination` (the
   * bot's own user ID). Always false for `@All`.
   */
  isSelf: boolean;
  /** Length of the mention text. */
  length: number;
  /** `user` for one person, `all` for `@All`. */
  type: "all" | "user";
  /**
   * The mentioned user's ID. Only on `user` mentions, and only when that user
   * lets the bot see their profile.
   */
  userId?: string;
}

/** The sticker on an inbound sticker message. */
export interface LineInboundSticker {
  /**
   * Up to 15 words describing the sticker. LINE picks them at random on each
   * event when the sticker has more, so they can differ between events.
   */
  keywords?: string[];
  packageId: string;
  /**
   * How LINE renders the sticker (`stickerResourceType`). `STATIC` when the
   * event leaves it out, as payloads from before the field existed do.
   */
  resourceType: LineStickerMessageContent["stickerResourceType"];
  stickerId: string;
  /** Text the sender typed, on message stickers. */
  text?: string;
}

/** The place on an inbound location message. */
export interface LineInboundLocation {
  address?: string;
  latitude: number;
  longitude: number;
  title?: string;
}

/**
 * What LINE reported about the content of an inbound image, video, audio, or
 * file message. It describes the content without downloading it; the
 * message's attachment fetches the content itself.
 */
export interface LineInboundMedia {
  /**
   * Where the content lives. `external` content was hosted by a LIFF app and
   * carries its URLs; anything else (including every file) is on LINE.
   */
  contentProvider: LineContentProvider;
  /** Length in milliseconds, on video and audio. */
  duration?: number;
  /** File name, on files. */
  fileName?: string;
  /** Size in bytes, on files. */
  fileSize?: number;
  /** The set this image belongs to, when several images were sent together. */
  imageSet?: LineImageSet;
  kind: LineMediaKind;
}

/**
 * What LINE reported about an inbound message beyond what Chat SDK's
 * `Message` models. Returned by {@link getLineMessageData}.
 *
 * Optional fields are absent, never `undefined`, when LINE did not send them.
 */
export interface LineMessageData {
  /** True for a `messageEdited` event: the new version of an earlier message. */
  edited: boolean;
  /**
   * LINE emoji in the text, in the order LINE reported them. The text keeps
   * each emoji's placeholder, such as `(love)`.
   */
  emojis: LineEmoji[];
  /** True when LINE resent the event because an earlier delivery failed. */
  isRedelivery: boolean;
  location?: LineInboundLocation;
  /** Token for marking the message as read. */
  markAsReadToken?: string;
  media?: LineInboundMedia;
  /** Mentions in the text, in the order LINE reported them. */
  mentions: LineInboundMention[];
  /** True when the text mentions `@All`. */
  mentionsAll: boolean;
  /**
   * True when a mention names this bot. `@All` alone does not count (see
   * `mentionsAll`); `message.isMention` counts it only when the adapter's
   * `respondToAllMentions` is on.
   */
  mentionsBot: boolean;
  /** LINE's message ID, the same value as `message.id`. */
  messageId: string;
  /** ID of the earlier message this one quotes. */
  quotedMessageId?: string;
  /** Token for quoting this message in a reply (text, image, video, sticker). */
  quoteToken?: string;
  /** Where the message was sent: a 1:1 chat, a group, or a multi-person chat. */
  source: LineSource;
  sticker?: LineInboundSticker;
  /** The message text, on text messages. */
  text?: string;
  /** LINE's content type. */
  type: LineMessageContent["type"];
  /** The webhook event's ID, stable across redeliveries. */
  webhookEventId?: string;
}

// ---------------------------------------------------------------------------
// Reading raw payloads
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

/** Webhook event types that carry a message. */
const MESSAGE_EVENT_TYPES: ReadonlySet<unknown> = new Set([
  "message",
  "messageEdited",
]);

/** Inbound content types this module understands. */
const CONTENT_TYPES: ReadonlySet<unknown> = new Set<LineMessageContent["type"]>(
  ["audio", "file", "image", "location", "sticker", "text", "video"]
);

const SOURCE_TYPES: ReadonlySet<unknown> = new Set<LineSourceType>([
  "group",
  "room",
  "user",
]);

/** The base sticker type, reported for stickers that predate the field. */
const DEFAULT_STICKER_RESOURCE_TYPE = "STATIC";

/**
 * Marks {@link LineMessage} instances on the prototype. A registered symbol,
 * so instances from another copy of this package are recognized too. The key
 * keeps the package's former name (`@m-intelligence/...`) so instances from
 * releases published under that name are recognized as well.
 */
const LINE_MESSAGE_BRAND = Symbol.for(
  "@m-intelligence/chat-adapter-line.LineMessage"
);

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContentType(value: unknown): value is LineMessageContent["type"] {
  return CONTENT_TYPES.has(value);
}

function isSourceType(value: unknown): value is LineSourceType {
  return SOURCE_TYPES.has(value);
}

/** The elements of an array, or none for anything else. */
function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A non-empty string, or undefined. */
function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A non-negative integer (an offset, a size, or a duration), or undefined. */
function countOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function finiteNumberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readSource(value: unknown): LineSource | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const type = value.type;
  if (!isSourceType(type)) {
    return undefined;
  }
  const source: LineSource = { type };
  const userId = stringOf(value.userId);
  if (userId) {
    source.userId = userId;
  }
  const groupId = stringOf(value.groupId);
  if (groupId) {
    source.groupId = groupId;
  }
  const roomId = stringOf(value.roomId);
  if (roomId) {
    source.roomId = roomId;
  }
  return source;
}

/** Mentionees with a usable position; unknown mentionee types are skipped. */
function readMentions(
  content: UnknownRecord,
  botUserId: string | undefined
): LineInboundMention[] {
  const mention = content.mention;
  const mentions: LineInboundMention[] = [];
  for (const entry of arrayOf(isRecord(mention) ? mention.mentionees : null)) {
    if (!isRecord(entry)) {
      continue;
    }
    const index = countOf(entry.index);
    const length = countOf(entry.length);
    if (index === undefined || !length) {
      continue;
    }
    if (entry.type === "all") {
      mentions.push({ index, isSelf: false, length, type: "all" });
    } else if (entry.type === "user") {
      const userId = stringOf(entry.userId);
      const isSelf =
        entry.isSelf === true || (userId !== undefined && userId === botUserId);
      mentions.push(
        userId
          ? { index, isSelf, length, type: "user", userId }
          : { index, isSelf, length, type: "user" }
      );
    }
  }
  return mentions;
}

function readEmojis(content: UnknownRecord): LineEmoji[] {
  const emojis: LineEmoji[] = [];
  for (const entry of arrayOf(content.emojis)) {
    if (!isRecord(entry)) {
      continue;
    }
    const index = countOf(entry.index);
    const length = countOf(entry.length);
    const productId = stringOf(entry.productId);
    const emojiId = stringOf(entry.emojiId);
    if (index === undefined || !length || !productId || !emojiId) {
      continue;
    }
    emojis.push({ emojiId, index, length, productId });
  }
  return emojis;
}

function readSticker(content: UnknownRecord): LineInboundSticker | undefined {
  const packageId = stringOf(content.packageId);
  const stickerId = stringOf(content.stickerId);
  if (!(packageId && stickerId)) {
    return undefined;
  }
  const sticker: LineInboundSticker = {
    packageId,
    resourceType:
      stringOf(content.stickerResourceType) ?? DEFAULT_STICKER_RESOURCE_TYPE,
    stickerId,
  };
  if (Array.isArray(content.keywords)) {
    sticker.keywords = arrayOf(content.keywords).filter(
      (keyword): keyword is string => typeof keyword === "string"
    );
  }
  const text = stringOf(content.text);
  if (text) {
    sticker.text = text;
  }
  return sticker;
}

function readLocation(content: UnknownRecord): LineInboundLocation | undefined {
  const latitude = finiteNumberOf(content.latitude);
  const longitude = finiteNumberOf(content.longitude);
  if (latitude === undefined || longitude === undefined) {
    return undefined;
  }
  const location: LineInboundLocation = { latitude, longitude };
  const title = stringOf(content.title);
  if (title) {
    location.title = title;
  }
  const address = stringOf(content.address);
  if (address) {
    location.address = address;
  }
  return location;
}

/** LINE hosts the content unless the provider says `external`. */
function readContentProvider(value: unknown): LineContentProvider {
  if (!isRecord(value) || value.type !== "external") {
    return { type: "line" };
  }
  const provider: LineContentProvider = { type: "external" };
  const originalContentUrl = stringOf(value.originalContentUrl);
  if (originalContentUrl) {
    provider.originalContentUrl = originalContentUrl;
  }
  const previewImageUrl = stringOf(value.previewImageUrl);
  if (previewImageUrl) {
    provider.previewImageUrl = previewImageUrl;
  }
  return provider;
}

function readImageSet(value: unknown): LineImageSet | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = stringOf(value.id);
  if (!id) {
    return undefined;
  }
  const imageSet: LineImageSet = { id };
  const index = countOf(value.index);
  if (index !== undefined) {
    imageSet.index = index;
  }
  const total = countOf(value.total);
  if (total !== undefined) {
    imageSet.total = total;
  }
  return imageSet;
}

/** Each field is read where LINE sends it, so the kinds need no branching. */
function readMedia(
  content: UnknownRecord,
  kind: LineMediaKind
): LineInboundMedia {
  const media: LineInboundMedia = {
    contentProvider: readContentProvider(content.contentProvider),
    kind,
  };
  const duration = countOf(content.duration);
  if (duration !== undefined) {
    media.duration = duration;
  }
  const fileName = stringOf(content.fileName);
  if (fileName) {
    media.fileName = fileName;
  }
  const fileSize = countOf(content.fileSize);
  if (fileSize !== undefined) {
    media.fileSize = fileSize;
  }
  const imageSet = readImageSet(content.imageSet);
  if (imageSet) {
    media.imageSet = imageSet;
  }
  return media;
}

/**
 * LINE-native data of an inbound message, derived from `message.raw`.
 *
 * Works on a {@link LineMessage}, on the plain `Message` Chat SDK rebuilds
 * from a queue, a workflow step, or `JSON.parse(…, reviver)`, and on the
 * serialized form itself (`message.toJSON()`). Every call returns fresh
 * objects, so changing the result never changes the message.
 *
 * @returns The data, or null when `raw` holds no inbound LINE message event:
 *   a message the bot sent, a message read back from thread history (Chat
 *   SDK drops `raw` there), or a payload of another shape
 *
 * @example
 * ```typescript
 * chat.onSubscribedMessage(async (thread, message) => {
 *   const line = getLineMessageData(message);
 *   if (line?.sticker) {
 *     await thread.post(`Sticker ${line.sticker.stickerId}`);
 *   }
 * });
 * ```
 */
export function getLineMessageData(
  message: Message<unknown> | { raw?: unknown }
): LineMessageData | null {
  const raw: unknown =
    typeof message === "object" && message !== null ? message.raw : undefined;
  if (!isRecord(raw)) {
    return null;
  }
  const event = raw.event;
  if (!(isRecord(event) && MESSAGE_EVENT_TYPES.has(event.type))) {
    return null;
  }
  const content = event.message;
  if (!isRecord(content)) {
    return null;
  }
  const messageId = stringOf(content.id);
  const type = content.type;
  const source = readSource(raw.source) ?? readSource(event.source);
  if (!(messageId && isContentType(type) && source)) {
    return null;
  }

  const mentions = readMentions(content, stringOf(raw.destination));
  const data: LineMessageData = {
    edited: event.type === "messageEdited",
    emojis: readEmojis(content),
    isRedelivery:
      isRecord(event.deliveryContext) &&
      event.deliveryContext.isRedelivery === true,
    mentions,
    mentionsAll: mentions.some((mention) => mention.type === "all"),
    mentionsBot: mentions.some((mention) => mention.isSelf),
    messageId,
    source,
    type,
  };

  switch (type) {
    case "text":
      if (typeof content.text === "string") {
        data.text = content.text;
      }
      break;
    case "sticker": {
      const sticker = readSticker(content);
      if (sticker) {
        data.sticker = sticker;
      }
      break;
    }
    case "location": {
      const location = readLocation(content);
      if (location) {
        data.location = location;
      }
      break;
    }
    default:
      data.media = readMedia(content, type);
  }

  const quoteToken = stringOf(content.quoteToken);
  if (quoteToken) {
    data.quoteToken = quoteToken;
  }
  const quotedMessageId = stringOf(content.quotedMessageId);
  if (quotedMessageId) {
    data.quotedMessageId = quotedMessageId;
  }
  const markAsReadToken = stringOf(content.markAsReadToken);
  if (markAsReadToken) {
    data.markAsReadToken = markAsReadToken;
  }
  const webhookEventId = stringOf(event.webhookEventId);
  if (webhookEventId) {
    data.webhookEventId = webhookEventId;
  }
  return data;
}

// ---------------------------------------------------------------------------
// LineMessage
// ---------------------------------------------------------------------------

/**
 * An inbound LINE message: Chat SDK's `Message` with typed getters for what
 * LINE adds to it.
 *
 * The getters are computed from `raw` by {@link getLineMessageData} on every
 * read, so they stay correct when `raw` changes, and the class adds no
 * properties of its own: a `LineMessage` serializes exactly like a plain
 * `Message`. Chat SDK revives serialized messages (queues, workflow steps,
 * `reviver`) as plain `Message` objects, and the inherited `fromJSON` does the
 * same; read their LINE data with {@link getLineMessageData}, which handles
 * both.
 *
 * @example
 * ```typescript
 * chat.onNewMention(async (thread, message) => {
 *   if (isLineMessage(message) && message.mentionsBot) {
 *     await thread.post("You called?");
 *   }
 * });
 * ```
 */
export class LineMessage<TRaw = LineRawMessage> extends Message<TRaw> {
  /** LINE emoji in the text, in the order LINE reported them. */
  get emojis(): LineEmoji[] {
    return getLineMessageData(this)?.emojis ?? [];
  }

  /** The place, on a location message. */
  get location(): LineInboundLocation | undefined {
    return getLineMessageData(this)?.location;
  }

  /** Token for marking the message as read. */
  get markAsReadToken(): string | undefined {
    return getLineMessageData(this)?.markAsReadToken;
  }

  /**
   * What LINE reported about the content of an image, video, audio, or file
   * message. `attachments[0]` fetches the content itself.
   */
  get media(): LineInboundMedia | undefined {
    return getLineMessageData(this)?.media;
  }

  /** Mentions in the text, in the order LINE reported them. */
  get mentions(): LineInboundMention[] {
    return getLineMessageData(this)?.mentions ?? [];
  }

  /** True when the text mentions `@All`. */
  get mentionsAll(): boolean {
    return getLineMessageData(this)?.mentionsAll ?? false;
  }

  /** True when a mention names this bot; `@All` alone does not count. */
  get mentionsBot(): boolean {
    return getLineMessageData(this)?.mentionsBot ?? false;
  }

  /**
   * Token for quoting this message in a reply. LINE issues one for text,
   * image, video, and sticker messages.
   */
  get quoteToken(): string | undefined {
    return getLineMessageData(this)?.quoteToken;
  }

  /** ID of the earlier message this one quotes. */
  get quotedMessageId(): string | undefined {
    return getLineMessageData(this)?.quotedMessageId;
  }

  /** The sticker, on a sticker message. */
  get sticker(): LineInboundSticker | undefined {
    return getLineMessageData(this)?.sticker;
  }
}

// Non-enumerable and on the prototype, so instances stay plain-Message shaped.
Object.defineProperty(LineMessage.prototype, LINE_MESSAGE_BRAND, {
  value: true,
});

/**
 * True when `value` is a {@link LineMessage}, including one built by another
 * copy of this package.
 *
 * A message Chat SDK revived from JSON is a plain `Message`, so this returns
 * false for it; {@link getLineMessageData} still reads its LINE data.
 */
export function isLineMessage(value: unknown): value is LineMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, LINE_MESSAGE_BRAND) === true
  );
}
