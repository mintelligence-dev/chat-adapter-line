/**
 * LINE Messaging API typings.
 *
 * Hand-written from the official OpenAPI definitions so the adapter carries no
 * runtime dependency on `@line/bot-sdk`:
 * - https://github.com/line/line-openapi/blob/main/messaging-api.yml
 * - https://github.com/line/line-openapi/blob/main/webhook.yml
 */

import type { FileUpload, Logger, StateAdapter } from "chat";

// ---------------------------------------------------------------------------
// Adapter configuration
// ---------------------------------------------------------------------------

/**
 * How Markdown replies are rendered.
 *
 * - `auto` — plain text, upgraded to a Flex bubble when the Markdown holds a
 *   table, a code block, or headings that plain text would flatten badly
 * - `flex` — always render Markdown as Flex bubbles
 * - `text` — always render plain text
 */
export type LineMarkdownRendering = "auto" | "flex" | "text";

/** Where an uploaded binary can be fetched from once hosted. */
export interface LineHostedMedia {
  /** HTTPS URL of a preview image (images and videos). Defaults to `url`. */
  previewUrl?: string;
  /** HTTPS URL LINE downloads the original content from. */
  url: string;
}

/**
 * Hosts an outbound binary so LINE can fetch it.
 *
 * LINE has no upload endpoint: image, video, and audio messages carry HTTPS
 * URLs. Return a URL (for example from Vercel Blob or S3) to deliver `files`
 * that would otherwise be dropped.
 */
export type LineUploadFile = (
  file: FileUpload
) => Promise<LineHostedMedia | string>;

/** Configuration accepted by `createLineAdapter`. */
export interface LineAdapterConfig {
  /** Override the Messaging API base URL. Defaults to `https://api.line.me`. */
  apiUrl?: string;
  /** Override the data (blob) API base URL. Defaults to `https://api-data.line.me`. */
  blobApiUrl?: string;
  /**
   * The bot's own user ID. When set, `initialize` skips the bot-info lookup;
   * otherwise it is fetched there, or learned from the first webhook's
   * `destination` when that lookup fails. Falls back to `LINE_BOT_USER_ID`.
   * Threads of any other bot user ID are refused.
   */
  botUserId?: string;
  /** Long-lived channel access token. Falls back to `LINE_CHANNEL_ACCESS_TOKEN`. */
  channelAccessToken?: string;
  /** Channel secret used to verify `x-line-signature`. Falls back to `LINE_CHANNEL_SECRET`. */
  channelSecret?: string;
  /**
   * Deadline for one content download (message content, previews, LIFF-hosted
   * files), in milliseconds.
   *
   * @default 120000
   */
  downloadTimeoutMs?: number;
  /**
   * How long a processed webhook event ID is remembered, in milliseconds.
   *
   * LINE redelivers events the bot did not acknowledge. Remembering event IDs
   * lets redeliveries through when the first attempt never ran, while still
   * dropping true duplicates.
   *
   * @default 86400000 (24 hours)
   */
  eventDedupeTtlMs?: number;
  /**
   * Resolves a channel access token per request, for rotating or short-lived
   * tokens (channel access token v2.1, stateless tokens). Takes precedence
   * over `channelAccessToken`.
   */
  getChannelAccessToken?: () => Promise<string> | string;
  /**
   * Seconds the loading animation runs per request (5–60, multiple of 5).
   *
   * @default 20
   */
  loadingSeconds?: number;
  /** Custom logger. Defaults to Chat SDK's `ConsoleLogger`. */
  logger?: Logger;
  /** How Markdown replies render. @default "auto" */
  markdownRendering?: LineMarkdownRendering;
  /**
   * Largest inbound content download, in bytes. Files over it are refused
   * before any request when LINE reported their size; `Infinity` turns the
   * cap off.
   *
   * @default 104857600 (100 MiB)
   */
  maxDownloadBytes?: number;
  /** Send pushes without a notification sound. @default false */
  notificationDisabled?: boolean;
  /**
   * Retries for push requests that fail with a 5xx or a network error.
   *
   * Every push carries an `X-Line-Retry-Key`, so a retried request is never
   * delivered twice: LINE answers `409` when the first attempt already went
   * through, and the adapter treats that as success.
   *
   * @default 2
   */
  pushRetries?: number;
  /**
   * How long a reply token stays usable, in milliseconds.
   *
   * LINE invalidates reply tokens shortly after delivery, so the default keeps
   * a safety margin under the documented window.
   *
   * @default 55000
   */
  replyTokenTtlMs?: number;
  /**
   * Deadline for every other Messaging API request, in milliseconds. A timed
   * out push is retried with the same retry key, so it never sends twice.
   *
   * @default 10000
   */
  requestTimeoutMs?: number;
  /**
   * Look up display names for message authors.
   *
   * Profiles are cached in the state adapter, and the lookup runs inside the
   * message factory so the webhook is acknowledged without waiting for it.
   *
   * @default true
   */
  resolveProfiles?: boolean;
  /**
   * Treat `@All` in a group as a mention of the bot, so `onNewMention` fires
   * for every announcement. Off by default, like the official Discord
   * adapter's `@everyone` handling: only a mention of the bot itself counts.
   *
   * @default false
   */
  respondToAllMentions?: boolean;
  /** Default display name and icon for every outbound message. */
  sender?: LineSender;
  /** Hosts outbound `files` so they can be sent as image, video, or audio messages. */
  uploadFile?: LineUploadFile;
  /** Bot display name used by Chat SDK. Falls back to `LINE_BOT_USERNAME`. */
  userName?: string;
}

// ---------------------------------------------------------------------------
// Thread identity
// ---------------------------------------------------------------------------

/** LINE conversation kinds. A `user` source is a 1:1 chat. */
export type LineSourceType = "group" | "room" | "user";

/**
 * Decoded LINE thread identity.
 *
 * Encoded form: `line:{botUserId}:{sourceType}:{sourceId}`, where `botUserId`
 * is the webhook's `destination` (the bot's own user ID), so threads of
 * different LINE channels never collide.
 */
export interface LineThreadId {
  /** Bot user ID the event was delivered to (webhook `destination`). */
  botUserId: string;
  /** User, group, or room ID depending on `sourceType`. */
  sourceId: string;
  sourceType: LineSourceType;
}

// ---------------------------------------------------------------------------
// Webhook payloads (webhook.yml)
// ---------------------------------------------------------------------------

/** Event source. `userId` is absent for some group/room events. */
export interface LineSource {
  groupId?: string;
  roomId?: string;
  type: LineSourceType;
  userId?: string;
}

/** Whether LINE re-sent this event after a delivery failure. */
export interface LineDeliveryContext {
  isRedelivery: boolean;
}

/** Channel state: `standby` when another channel holds chat control. */
export type LineEventMode = "active" | "standby";

/** LINE emoji occurrence inside inbound message text. */
export interface LineEmoji {
  emojiId: string;
  index: number;
  length: number;
  productId: string;
}

/** One mentionee inside inbound message text. */
export interface LineMentionee {
  index: number;
  /** True when the mentioned user is this bot. */
  isSelf?: boolean;
  length: number;
  type: "all" | "user";
  /** Present when `type` is `user` and the mentioned account allows lookup. */
  userId?: string;
}

/** `mention` property of an inbound text message. */
export interface LineMention {
  mentionees: LineMentionee[];
}

/** Where LINE stores the binary for a media message. */
export interface LineContentProvider {
  originalContentUrl?: string;
  previewImageUrl?: string;
  type: "external" | "line";
}

/** Grouping for images sent together. */
export interface LineImageSet {
  id: string;
  index?: number;
  total?: number;
}

/** How LINE renders a sticker. */
export type LineStickerResourceType =
  | "ANIMATION"
  | "ANIMATION_SOUND"
  | "CUSTOM"
  | "MESSAGE"
  | "NAME_TEXT"
  | "PER_STICKER_TEXT"
  | "POPUP"
  | "POPUP_SOUND"
  | "SOUND"
  | "STATIC";

interface LineMessageContentBase {
  id: string;
  /** Token for `POST /v2/bot/chat/markAsRead`. */
  markAsReadToken?: string;
  type: string;
}

export interface LineTextMessageContent extends LineMessageContentBase {
  emojis?: LineEmoji[];
  mention?: LineMention;
  quotedMessageId?: string;
  quoteToken?: string;
  text: string;
  type: "text";
}

export interface LineImageMessageContent extends LineMessageContentBase {
  contentProvider: LineContentProvider;
  imageSet?: LineImageSet;
  quoteToken?: string;
  type: "image";
}

export interface LineVideoMessageContent extends LineMessageContentBase {
  contentProvider: LineContentProvider;
  /** Length in milliseconds. */
  duration?: number;
  quoteToken?: string;
  type: "video";
}

export interface LineAudioMessageContent extends LineMessageContentBase {
  contentProvider: LineContentProvider;
  /** Length in milliseconds. */
  duration?: number;
  type: "audio";
}

export interface LineFileMessageContent extends LineMessageContentBase {
  fileName: string;
  fileSize: number;
  type: "file";
}

export interface LineLocationMessageContent extends LineMessageContentBase {
  address?: string;
  latitude: number;
  longitude: number;
  title?: string;
  type: "location";
}

export interface LineStickerMessageContent extends LineMessageContentBase {
  keywords?: string[];
  packageId: string;
  quotedMessageId?: string;
  quoteToken?: string;
  stickerId: string;
  stickerResourceType: LineStickerResourceType | (string & {});
  /** Text the sender typed, on personalized sticker types. */
  text?: string;
  type: "sticker";
}

/**
 * Inbound media content (image, video, audio, or file).
 *
 * @deprecated Narrow on `type` and use the specific content interface.
 */
export type LineMediaMessageContent =
  | LineAudioMessageContent
  | LineFileMessageContent
  | LineImageMessageContent
  | LineVideoMessageContent;

/** Any inbound message content. */
export type LineMessageContent =
  | LineAudioMessageContent
  | LineFileMessageContent
  | LineImageMessageContent
  | LineLocationMessageContent
  | LineStickerMessageContent
  | LineTextMessageContent
  | LineVideoMessageContent;

/** Fields every webhook event carries. */
export interface LineEventBase {
  deliveryContext?: LineDeliveryContext;
  mode?: LineEventMode;
  source?: LineSource;
  /** Event time in milliseconds. */
  timestamp: number;
  type: string;
  /** ULID that uniquely identifies the event, stable across redeliveries. */
  webhookEventId?: string;
}

export interface LineMessageEvent extends LineEventBase {
  message: LineMessageContent;
  replyToken?: string;
  type: "message";
}

/** A user edited a text message. Only delivered from group chats. */
export interface LineMessageEditedEvent extends LineEventBase {
  message: LineMessageContent;
  replyToken?: string;
  type: "messageEdited";
}

export interface LineUnsendEvent extends LineEventBase {
  type: "unsend";
  unsend: { messageId: string };
}

export interface LineFollowEvent extends LineEventBase {
  /** `isUnblocked` is true when the user unblocked rather than newly added the bot. */
  follow?: { isUnblocked: boolean };
  replyToken?: string;
  type: "follow";
}

export interface LineUnfollowEvent extends LineEventBase {
  type: "unfollow";
}

export interface LineJoinEvent extends LineEventBase {
  replyToken?: string;
  type: "join";
}

export interface LineLeaveEvent extends LineEventBase {
  type: "leave";
}

/** A user in a group or room the bot is in. */
export interface LineMemberSource {
  type: "user";
  userId: string;
}

export interface LineMemberJoinedEvent extends LineEventBase {
  joined: { members: LineMemberSource[] };
  replyToken?: string;
  type: "memberJoined";
}

export interface LineMemberLeftEvent extends LineEventBase {
  left: { members: LineMemberSource[] };
  type: "memberLeft";
}

/** Date/time picker and rich-menu-switch results on a postback. */
export interface LinePostbackParams {
  date?: string;
  datetime?: string;
  newRichMenuAliasId?: string;
  status?: string;
  time?: string;
}

export interface LinePostbackEvent extends LineEventBase {
  postback: { data: string; params?: LinePostbackParams };
  replyToken?: string;
  type: "postback";
}

export interface LineVideoPlayCompleteEvent extends LineEventBase {
  replyToken?: string;
  type: "videoPlayComplete";
  videoPlayComplete: { trackingId: string };
}

export interface LineBeaconEvent extends LineEventBase {
  beacon: { dm?: string; hwid: string; type: "banner" | "enter" | "stay" };
  replyToken?: string;
  type: "beacon";
}

export interface LineAccountLinkEvent extends LineEventBase {
  link: { nonce: string; result: "failed" | "ok" };
  replyToken?: string;
  type: "accountLink";
}

export interface LineMembershipEvent extends LineEventBase {
  membership: { membershipId: number; type: "joined" | "left" | "renewed" };
  replyToken?: string;
  type: "membership";
}

export interface LineModuleEvent extends LineEventBase {
  module: {
    botId: string;
    reason?: string;
    scopes?: string[];
    type: "attached" | "detached";
  };
  type: "module";
}

export interface LineActivatedEvent extends LineEventBase {
  chatControl: { expireAt: number };
  type: "activated";
}

export interface LineDeactivatedEvent extends LineEventBase {
  type: "deactivated";
}

export interface LineBotSuspendedEvent extends LineEventBase {
  type: "botSuspended";
}

export interface LineBotResumedEvent extends LineEventBase {
  type: "botResumed";
}

export interface LineDeliveryEvent extends LineEventBase {
  delivery: { data: string };
  type: "delivery";
}

/** Every webhook event type in the LINE spec. */
export type LineKnownEvent =
  | LineAccountLinkEvent
  | LineActivatedEvent
  | LineBeaconEvent
  | LineBotResumedEvent
  | LineBotSuspendedEvent
  | LineDeactivatedEvent
  | LineDeliveryEvent
  | LineFollowEvent
  | LineJoinEvent
  | LineLeaveEvent
  | LineMemberJoinedEvent
  | LineMemberLeftEvent
  | LineMembershipEvent
  | LineMessageEditedEvent
  | LineMessageEvent
  | LineModuleEvent
  | LinePostbackEvent
  | LineUnfollowEvent
  | LineUnsendEvent
  | LineVideoPlayCompleteEvent;

/** Webhook event type names. */
export type LineEventType = LineKnownEvent["type"];

/** Look up the event interface for a type name. */
export type LineEventOf<T extends LineEventType> = Extract<
  LineKnownEvent,
  { type: T }
>;

/** Any webhook event, including types newer than this adapter. */
export type LineEvent = LineEventBase | LineKnownEvent;

/** Body of a LINE webhook request. */
export interface LineWebhookPayload {
  /** Bot user ID that received the events. */
  destination: string;
  events: LineEvent[];
}

// ---------------------------------------------------------------------------
// Outbound messages (messaging-api.yml)
// ---------------------------------------------------------------------------

/** Per-message display name and icon override. */
export interface LineSender {
  /** HTTPS icon URL, at most 2000 characters. */
  iconUrl?: string;
  /** Display name, at most 20 characters. Words such as `LINE` are rejected. */
  name?: string;
}

export interface LinePostbackAction {
  data: string;
  displayText?: string;
  fillInText?: string;
  inputOption?: "closeRichMenu" | "openKeyboard" | "openRichMenu" | "openVoice";
  label?: string;
  type: "postback";
}

export interface LineMessageAction {
  label?: string;
  text: string;
  type: "message";
}

export interface LineUriAction {
  altUri?: { desktop?: string };
  label?: string;
  type: "uri";
  uri: string;
}

export interface LineDatetimePickerAction {
  data: string;
  initial?: string;
  label?: string;
  max?: string;
  min?: string;
  mode: "date" | "datetime" | "time";
  type: "datetimepicker";
}

export interface LineCameraAction {
  label: string;
  type: "camera";
}

export interface LineCameraRollAction {
  label: string;
  type: "cameraRoll";
}

export interface LineLocationAction {
  label: string;
  type: "location";
}

export interface LineClipboardAction {
  clipboardText: string;
  label?: string;
  type: "clipboard";
}

export interface LineRichMenuSwitchAction {
  data: string;
  label?: string;
  richMenuAliasId: string;
  type: "richmenuswitch";
}

/** Any action object. */
export type LineAction =
  | LineCameraAction
  | LineCameraRollAction
  | LineClipboardAction
  | LineDatetimePickerAction
  | LineLocationAction
  | LineMessageAction
  | LinePostbackAction
  | LineRichMenuSwitchAction
  | LineUriAction;

/** Quick reply button attached to an outbound message. */
export interface LineQuickReplyItem {
  action: LineAction;
  /** HTTPS icon URL shown at the start of the button. */
  imageUrl?: string;
  type: "action";
}

export interface LineQuickReply {
  /** At most 13 items. */
  items: LineQuickReplyItem[];
}

interface LineOutboundBase {
  quickReply?: LineQuickReply;
  sender?: LineSender;
  type: string;
}

/** Native LINE emoji placed at `index` (a `$` in the text). */
export interface LineOutboundEmoji {
  emojiId: string;
  index: number;
  productId: string;
}

export interface LineTextMessage extends LineOutboundBase {
  emojis?: LineOutboundEmoji[];
  quoteToken?: string;
  text: string;
  type: "text";
}

/** Mention or emoji substitution for a `{key}` placeholder in a `textV2` message. */
export type LineSubstitution =
  | {
      mentionee: { type: "all" } | { type: "user"; userId: string };
      type: "mention";
    }
  | { emojiId: string; productId: string; type: "emoji" };

export interface LineTextV2Message extends LineOutboundBase {
  quoteToken?: string;
  substitution?: Record<string, LineSubstitution>;
  text: string;
  type: "textV2";
}

export interface LineStickerMessage extends LineOutboundBase {
  packageId: string;
  quoteToken?: string;
  stickerId: string;
  type: "sticker";
}

export interface LineImageMessage extends LineOutboundBase {
  originalContentUrl: string;
  previewImageUrl: string;
  type: "image";
}

export interface LineVideoMessage extends LineOutboundBase {
  originalContentUrl: string;
  previewImageUrl: string;
  /** Enables `videoPlayComplete` webhook events for this video. */
  trackingId?: string;
  type: "video";
}

export interface LineAudioMessage extends LineOutboundBase {
  /** Length in milliseconds. */
  duration: number;
  originalContentUrl: string;
  type: "audio";
}

export interface LineLocationMessage extends LineOutboundBase {
  address: string;
  latitude: number;
  longitude: number;
  title: string;
  type: "location";
}

/** Tappable region on an imagemap, in base-size pixels. */
export interface LineImagemapArea {
  height: number;
  width: number;
  x: number;
  y: number;
}

export type LineImagemapAction =
  | { area: LineImagemapArea; label?: string; linkUri: string; type: "uri" }
  | { area: LineImagemapArea; label?: string; text: string; type: "message" }
  | {
      area: LineImagemapArea;
      clipboardText: string;
      label?: string;
      type: "clipboard";
    };

export interface LineImagemapMessage extends LineOutboundBase {
  actions: LineImagemapAction[];
  altText: string;
  baseSize: { height: number; width: number };
  baseUrl: string;
  type: "imagemap";
  video?: {
    area: LineImagemapArea;
    externalLink?: { label: string; linkUri: string };
    originalContentUrl: string;
    previewImageUrl: string;
  };
}

/** Buttons, confirm, carousel, or image-carousel template. */
export interface LineTemplate {
  type: "buttons" | "carousel" | "confirm" | "image_carousel";
  [key: string]: unknown;
}

export interface LineTemplateMessage extends LineOutboundBase {
  altText: string;
  template: LineTemplate;
  type: "template";
}

// --- Flex ------------------------------------------------------------------

/** Flex component. The LINE Platform validates the full component tree. */
export interface LineFlexComponent {
  type:
    | "box"
    | "button"
    | "filler"
    | "icon"
    | "image"
    | "separator"
    | "span"
    | "text"
    | "video";
  [key: string]: unknown;
}

/** Flex box: a layout container for other components. */
export interface LineFlexBox extends LineFlexComponent {
  contents: LineFlexComponent[];
  layout: "baseline" | "horizontal" | "vertical";
  type: "box";
}

/** Flex bubble: one message card. */
export interface LineFlexBubble {
  action?: LineAction;
  body?: LineFlexBox;
  direction?: "ltr" | "rtl";
  footer?: LineFlexBox;
  header?: LineFlexBox;
  hero?: LineFlexComponent;
  size?: "deca" | "giga" | "hecto" | "kilo" | "mega" | "micro" | "nano";
  styles?: Record<string, unknown>;
  type: "bubble";
}

/** Flex carousel: up to 12 bubbles side by side. */
export interface LineFlexCarousel {
  contents: LineFlexBubble[];
  type: "carousel";
}

export type LineFlexContainer = LineFlexBubble | LineFlexCarousel;

export interface LineFlexMessage extends LineOutboundBase {
  /** Notification and chat-list text, at most 1,500 characters. */
  altText: string;
  contents: LineFlexContainer | Record<string, unknown>;
  type: "flex";
}

export interface LineCouponMessage extends LineOutboundBase {
  couponId: string;
  type: "coupon";
}

/** Any outbound message object. */
export type LineOutboundMessage =
  | LineAudioMessage
  | LineCouponMessage
  | LineFlexMessage
  | LineImageMessage
  | LineImagemapMessage
  | LineLocationMessage
  | LineStickerMessage
  | LineTemplateMessage
  | LineTextMessage
  | LineTextV2Message
  | LineVideoMessage;

// ---------------------------------------------------------------------------
// Requests and responses
// ---------------------------------------------------------------------------

/** `POST /v2/bot/message/reply` body. `messages` accepts 1–5 items. */
export interface LineReplyRequest {
  messages: LineOutboundMessage[];
  notificationDisabled?: boolean;
  replyToken: string;
}

/** `POST /v2/bot/message/push` body. `messages` accepts 1–5 items. */
export interface LinePushRequest {
  customAggregationUnits?: string[];
  messages: LineOutboundMessage[];
  notificationDisabled?: boolean;
  to: string;
}

/** One message LINE accepted. */
export interface LineSentMessage {
  id: string;
  quoteToken?: string;
}

/** Response shared by reply and push. */
export interface LineSendResponse {
  sentMessages: LineSentMessage[];
}

/** `GET /v2/bot/profile/{userId}` response. */
export interface LineProfileResponse {
  displayName: string;
  language?: string;
  pictureUrl?: string;
  statusMessage?: string;
  userId: string;
}

/** `GET /v2/bot/group/{groupId}/member/{userId}` (and room) response. */
export interface LineMemberProfileResponse {
  displayName: string;
  pictureUrl?: string;
  userId: string;
}

/** `GET /v2/bot/group/{groupId}/summary` response. */
export interface LineGroupSummaryResponse {
  groupId: string;
  groupName: string;
  pictureUrl?: string;
}

/** `GET /v2/bot/group/{groupId}/members/count` (and room) response. */
export interface LineMemberCountResponse {
  count: number;
}

/** `GET /v2/bot/info` response. */
export interface LineBotInfoResponse {
  basicId: string;
  chatMode: "bot" | "chat";
  displayName: string;
  markAsReadMode: "auto" | "manual";
  pictureUrl?: string;
  premiumId?: string;
  userId: string;
}

/** `GET /v2/bot/message/quota` response. */
export interface LineMessageQuotaResponse {
  type: "limited" | "none";
  value?: number;
}

/** `GET /v2/bot/message/quota/consumption` response. */
export interface LineQuotaConsumptionResponse {
  totalUsage: number;
}

/** `GET /v2/bot/followers/ids` and `members/ids` page. */
export interface LineUserIdsPage {
  next?: string;
  userIds: string[];
}

/** `GET /v2/bot/message/{messageId}/content/transcoding` response. */
export interface LineTranscodingResponse {
  status: "failed" | "processing" | "succeeded";
}

/** `GET /v2/bot/message/progress/narrowcast` response. */
export interface LineNarrowcastProgressResponse {
  acceptedTime?: string;
  completedTime?: string;
  errorCode?: number;
  failedDescription?: string;
  failureCount?: number;
  phase: "failed" | "succeeded" | "sending" | "waiting";
  successCount?: number;
  targetCount?: number;
}

/** `POST /v2/bot/user/{userId}/linkToken` response. */
export interface LineLinkTokenResponse {
  linkToken: string;
}

/** `GET /v2/bot/user/{userId}/richmenu` response. */
export interface LineRichMenuIdResponse {
  richMenuId: string;
}

/** LINE error body returned with 4xx responses. */
export interface LineErrorResponse {
  details?: Array<{ message?: string; property?: string }>;
  message: string;
  /** Present on `409` when a retry key was already accepted. */
  sentMessages?: LineSentMessage[];
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** State surface the adapter's stores need. */
export type LineStateAdapter = Pick<
  StateAdapter,
  "delete" | "get" | "set" | "setIfNotExists"
>;
