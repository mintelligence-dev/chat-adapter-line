/**
 * LINE Messaging API adapter for Chat SDK.
 *
 * Covers signed webhook intake for every LINE event type, reply-token-first
 * delivery with an idempotent push fallback, 1:1 / group / multi-person
 * routing, structured mentions, native LINE messages, Flex rendering for
 * cards and rich Markdown, media in both directions, read receipts, quote
 * replies, and the loading indicator as a typing signal.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/
 */

import {
  extractCard,
  extractFiles,
  extractPostableAttachments,
  ValidationError,
} from "@chat-adapter/shared";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  Author,
  CardElement,
  ChannelInfo,
  ChannelVisibility,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  RawMessage,
  Root,
  StreamChunk,
  StreamOptions,
  ThreadInfo,
  UserInfo,
  WebhookOptions,
} from "chat";
import {
  ConsoleLogger,
  type Message,
  NotImplementedError,
  parseMarkdown,
} from "chat";
import {
  callLineApi,
  DEFAULT_API_URL,
  DEFAULT_BLOB_API_URL,
  type LineApiOptions,
  type LineRequestInit,
} from "./api";
import {
  type LineBroadcastOptions,
  type LineBulkRequest,
  LineDelivery,
  type LineDeliveryResult,
  type LineMulticastOptions,
  type LineMulticastResult,
  type LineNarrowcastOptions,
  type LineSendOptions,
  MESSAGES_PER_REQUEST,
} from "./delivery";
import { isRateLimited } from "./errors";
import {
  isSelfEvent,
  isVerifyProbeEvent,
  type LineAnyEventHandler,
  LineEditOrderGuard,
  LineEventDeduper,
  type LineEventHandler,
  LineEventHandlers,
  replyTokenOf,
  toInstallationEvent,
  toMemberJoinedEvents,
  toMessageDeletedEvent,
} from "./events";
import { cardToFlex } from "./format/cards";
import { LineMessage } from "./format/line-message";
import { LineFormatConverter } from "./format/markdown";
import {
  hasMentionSubstitution,
  isLineMessagesPostData,
  isQuotableMessage,
  LINE_MESSAGES_KIND,
  nativePostableToMessages,
  postableQuoteToken,
  validateLineMessages,
} from "./format/messages";
import { markdownToFlex, shouldRenderFlex } from "./format/rich";
import { LINE_TEXT_LIMIT, splitText } from "./format/text";
import {
  buildInboundAttachments,
  type DownloadMessageContentOptions,
  downloadMessageContent,
  downloadMessagePreview,
  outboundMediaToMessages,
  rehydrateLineAttachment,
} from "./media";
import {
  cancelDefaultRichMenu,
  DEFAULT_LOADING_SECONDS,
  getBotInfo,
  getDefaultRichMenuId,
  getGroupSummary,
  getMemberCount,
  getMessageQuota,
  getRichMenuIdOfUser,
  getWebhookEndpoint,
  issueLinkToken,
  iterateFollowerIds,
  iterateMemberIds,
  type LineMessageQuota,
  type LineMessageValidationKind,
  LineProfileCache,
  type LineWebhookEndpointResponse,
  type LineWebhookTestResponse,
  leaveChat,
  linkRichMenuToUser,
  linkRichMenuToUsers,
  markAsReadByToken,
  normalizeLoadingSeconds,
  setDefaultRichMenu,
  showLoadingAnimation,
  testWebhookEndpoint,
  unlinkRichMenuFromUser,
  unlinkRichMenuFromUsers,
  validateMessages,
} from "./platform";
import { decodePostbackData } from "./postback";
import { DEFAULT_REPLY_TOKEN_TTL_MS, ReplyTokenStore } from "./reply-token";
import { LINE_SIGNATURE_HEADER, verifySignature } from "./signature";
import {
  decodeThreadId,
  encodeThreadId,
  isDM,
  isLineUserId,
  threadIdFromSource,
} from "./thread-id";
import type {
  LineAdapterConfig,
  LineEvent,
  LineEventType,
  LineFollowEvent,
  LineJoinEvent,
  LineLeaveEvent,
  LineMarkdownRendering,
  LineMemberJoinedEvent,
  LineMessageContent,
  LineMessageEditedEvent,
  LineMessageEvent,
  LineNarrowcastProgressResponse,
  LineOutboundMessage,
  LinePostbackEvent,
  LineSentMessage,
  LineSource,
  LineStateAdapter,
  LineThreadId,
  LineUnfollowEvent,
  LineUnsendEvent,
  LineWebhookPayload,
} from "./types";

/**
 * Longest a typing session keeps refreshing the loading indicator. Bounds
 * the indicator when a handler starts typing but never posts.
 */
const TYPING_MAX_MS = 2 * 60 * 1000;

/** How long inbound quote and read tokens stay resolvable by message ID. */
const MESSAGE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Sticker keywords kept in a sticker's text form; LINE sends up to 15. */
const STICKER_KEYWORD_LIMIT = 3;

/** State key holding an inbound message's quote and read tokens. */
const messageTokenKey = (messageId: string): string => `line:msg:${messageId}`;

/** Tokens LINE attached to an inbound message. */
interface StoredMessageTokens {
  markAsReadToken?: string;
  quoteToken?: string;
}

/**
 * Raw payload exposed on `message.raw`.
 *
 * `event` is the webhook event for inbound messages. Outbound sends have no
 * inbound event, so it is absent there and `sentMessages` carries the IDs LINE
 * assigned instead.
 */
export interface LineRawMessage {
  destination: string;
  event?: LineMessageEditedEvent | LineMessageEvent;
  /** `x-line-request-id` of each request an outbound post took. */
  requestIds?: string[];
  sentMessages?: LineSentMessage[];
  source: LineSource;
}

/** One typing session's refresh timer. */
interface TypingSession {
  startedAt: number;
  timer: ReturnType<typeof setInterval>;
}

/**
 * LINE adapter.
 *
 * Threads are channel-scoped (`lockScope: "channel"`) because LINE has no
 * per-message threading — a group chat is one conversation. Message history is
 * persisted by the SDK since LINE exposes no history API.
 */
export class LineAdapter implements Adapter<LineThreadId, LineRawMessage> {
  readonly name = "line";
  readonly lockScope = "channel" as const;
  readonly persistThreadHistory = true;
  readonly userName: string;

  protected readonly api: LineApiOptions;
  protected readonly channelSecret: string;
  protected readonly delivery: LineDelivery;
  protected readonly deduper: LineEventDeduper;
  protected readonly editGuard: LineEditOrderGuard;
  protected readonly formatConverter = new LineFormatConverter();
  protected readonly lineEvents = new LineEventHandlers();
  protected readonly loadingSeconds: number;
  protected readonly markdownRendering: LineMarkdownRendering;
  protected readonly profiles: LineProfileCache;
  protected readonly replyTokens: ReplyTokenStore;
  protected readonly resolveProfiles: boolean;
  protected readonly respondToAllMentions: boolean;
  protected readonly typing = new Map<string, TypingSession>();
  protected readonly uploadFile: LineAdapterConfig["uploadFile"];
  protected chat: ChatInstance | null = null;
  protected logger: Logger;
  protected _botUserId: string | null;
  private readonly customLogger: boolean;

  /** The bot's own user ID: configured, fetched at init, or learned from `destination`. */
  get botUserId(): string | undefined {
    return this._botUserId ?? undefined;
  }

  constructor(
    config: LineAdapterConfig & {
      channelSecret: string;
    }
  ) {
    if (!(config.channelAccessToken || config.getChannelAccessToken)) {
      throw new ValidationError(
        "line",
        "A channel access token is required (channelAccessToken or getChannelAccessToken)"
      );
    }
    if (!config.channelSecret?.trim()) {
      // An empty secret is a valid HMAC key anyone can sign with.
      throw new ValidationError(
        "line",
        "channelSecret must be a non-empty string"
      );
    }

    this.api = {
      apiUrl: config.apiUrl ?? DEFAULT_API_URL,
      blobApiUrl: config.blobApiUrl ?? DEFAULT_BLOB_API_URL,
      channelAccessToken: config.channelAccessToken,
      downloadTimeoutMs: config.downloadTimeoutMs,
      getChannelAccessToken: config.getChannelAccessToken,
      maxDownloadBytes: config.maxDownloadBytes,
      requestTimeoutMs: config.requestTimeoutMs,
    };
    this.channelSecret = config.channelSecret;
    this.customLogger = config.logger !== undefined;
    this.logger = config.logger ?? new ConsoleLogger();
    this.userName =
      config.userName ?? process.env.LINE_BOT_USERNAME ?? "line-bot";
    this._botUserId = config.botUserId ?? process.env.LINE_BOT_USER_ID ?? null;
    this.loadingSeconds = normalizeLoadingSeconds(
      config.loadingSeconds ?? DEFAULT_LOADING_SECONDS
    );
    this.markdownRendering = config.markdownRendering ?? "auto";
    this.resolveProfiles = config.resolveProfiles ?? true;
    this.respondToAllMentions = config.respondToAllMentions ?? false;
    this.uploadFile = config.uploadFile;

    const getState = (): LineStateAdapter | null => this.state();
    this.replyTokens = new ReplyTokenStore({
      getState,
      ttlMs: config.replyTokenTtlMs ?? DEFAULT_REPLY_TOKEN_TTL_MS,
    });
    this.delivery = new LineDelivery({
      api: this.api,
      logger: this.logger,
      notificationDisabled: config.notificationDisabled,
      pushRetries: config.pushRetries,
      replyTokens: this.replyTokens,
      sender: config.sender,
    });
    this.profiles = new LineProfileCache({
      api: this.api,
      getState,
      logger: this.logger,
    });
    this.deduper = new LineEventDeduper({
      getState,
      ttlMs: config.eventDedupeTtlMs,
    });
    this.editGuard = new LineEditOrderGuard({ getState });
  }

  /**
   * Store the Chat instance so state and dispatch become available, and learn
   * the bot's user ID when it was not configured.
   *
   * Never throws: Chat SDK replays a failed initialization to every later
   * webhook, so a transient bot-info failure must not take the bot down. The
   * first webhook's `destination` supplies the ID instead.
   */
  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    if (!this.customLogger) {
      this.logger = chat.getLogger("line");
    }

    if (!this._botUserId) {
      try {
        const info = await getBotInfo(this.api);
        this._botUserId = info.userId;
      } catch (error) {
        this.logger.warn(
          "LINE bot info lookup failed; the bot user ID will come from the first webhook",
          { error: errorMessage(error) }
        );
      }
    }

    this.logger.info("LINE adapter initialized", {
      botUserId: this._botUserId ?? undefined,
    });
  }

  /** Stop typing refreshers and detach from Chat. */
  async disconnect(): Promise<void> {
    for (const threadId of [...this.typing.keys()]) {
      this.stopTypingSession(threadId);
    }
    this.chat = null;
  }

  // ===========================================================================
  // Webhook intake
  // ===========================================================================

  /**
   * Handle an inbound webhook request.
   *
   * LINE only ever POSTs, always with `x-line-signature`. The body is read
   * once as text: the same string is used for both verification and parsing,
   * since re-serializing it would invalidate the signature. Handlers run
   * through `waitUntil`, so the 200 goes back before any bot logic finishes.
   */
  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const body = await request.text();
    const signature = request.headers.get(LINE_SIGNATURE_HEADER);

    if (!this.verifyRequestSignature(body, signature)) {
      this.logger.warn("LINE webhook signature verification failed");
      return new Response("Unauthorized", { status: 401 });
    }

    let payload: LineWebhookPayload;
    try {
      payload = JSON.parse(body) as LineWebhookPayload;
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (typeof payload.destination === "string" && payload.destination) {
      this._botUserId ??= payload.destination;
    }

    // One failing event never stops the rest of the batch. A transient
    // intake failure (state adapter down) answers 503 once the batch is done,
    // so LINE redelivers it when redelivery is enabled; events that already
    // went through are dropped by the deduper. A ValidationError is
    // deterministic, so it is logged and acknowledged instead.
    let transientFailure = false;
    for (const event of payload.events ?? []) {
      try {
        await this.handleEvent(payload.destination, event, options);
      } catch (error) {
        const deterministic = error instanceof ValidationError;
        transientFailure ||= !deterministic;
        this.logger[deterministic ? "warn" : "error"](
          "LINE event handling failed",
          {
            error: errorMessage(error),
            type: event.type,
            webhookEventId: event.webhookEventId,
          }
        );
      }
    }

    return transientFailure
      ? new Response("Service Unavailable", { status: 503 })
      : new Response("OK", { status: 200 });
  }

  /** Constant-time check of `x-line-signature` against the raw body. */
  protected verifyRequestSignature(
    body: string,
    signature: string | null
  ): boolean {
    return verifySignature(this.channelSecret, body, signature);
  }

  /**
   * Route one webhook event.
   *
   * Order matters: duplicates are dropped before anything else, the reply
   * token is stored before dispatch so a handler can use it, and LINE-level
   * event handlers run once the event is handed off — so a redelivery after
   * a failed hand-off does not run them twice. They see every event,
   * including standby-mode ones that never reach Chat SDK.
   */
  protected async handleEvent(
    destination: string,
    event: LineEvent,
    options?: WebhookOptions
  ): Promise<void> {
    if (isVerifyProbeEvent(event)) {
      // The console's "Verify" button sends events from a user that does not
      // exist, with a placeholder reply token; bot logic must never see them.
      this.logger.debug("LINE webhook verification probe acknowledged");
      return;
    }

    if (!(await this.deduper.claim(event))) {
      this.logger.debug("LINE duplicate webhook event skipped", {
        type: event.type,
        webhookEventId: event.webhookEventId,
      });
      return;
    }

    const threadId = event.source
      ? threadIdFromSource(destination, event.source)
      : null;
    const dispatchLineEvent = (): void =>
      this.lineEvents.dispatch(
        event,
        { destination, threadId },
        options,
        this.logger
      );

    try {
      if (!threadId) {
        this.logger.debug("LINE event without addressable source", {
          type: event.type,
        });
      } else if (event.mode === "standby") {
        // Another channel holds chat control; this bot only observes.
      } else {
        await this.storeReplyToken(threadId, event);
        await this.dispatchToChat(destination, event, threadId, options);
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        // Deterministic: a redelivery would fail the same way, so the claim
        // stays and LINE handlers still see the raw event.
        dispatchLineEvent();
      } else {
        // Transient: release the claim so a redelivery runs it again.
        await this.deduper.release(event);
      }
      throw error;
    }

    dispatchLineEvent();
  }

  /**
   * Remember an event's reply token for the thread.
   *
   * Best effort: the token only makes the next send free, and the send falls
   * back to push without it, so a state failure here must not lose the
   * message itself.
   */
  protected async storeReplyToken(
    threadId: string,
    event: LineEvent
  ): Promise<void> {
    const replyToken = replyTokenOf(event);
    if (!replyToken) {
      return;
    }
    try {
      await this.replyTokens.set(threadId, replyToken, event.timestamp);
    } catch (error) {
      this.logger.warn(
        "LINE reply token could not be stored; replies will push",
        {
          error: errorMessage(error),
          threadId,
        }
      );
    }
  }

  /** Send an event to the matching Chat SDK entry point. */
  protected async dispatchToChat(
    destination: string,
    event: LineEvent,
    threadId: string,
    options?: WebhookOptions
  ): Promise<void> {
    const chat = this.chat;
    if (!chat) {
      this.logger.warn("LINE event dropped: adapter not initialized", {
        type: event.type,
      });
      return;
    }

    switch (event.type) {
      case "message":
        await this.handleMessageEvent(
          destination,
          event as LineMessageEvent,
          threadId,
          options
        );
        return;
      case "messageEdited":
        await this.handleMessageEdited(
          destination,
          event as LineMessageEditedEvent,
          threadId,
          options
        );
        return;
      case "postback":
        await this.handlePostback(
          threadId,
          event as LinePostbackEvent,
          options
        );
        return;
      case "unsend":
        await this.forgetMessageTokens(
          (event as LineUnsendEvent).unsend?.messageId
        );
        // Chat SDK runtimes older than 4.41 lack this hook and the edit,
        // install, and member-join hooks (eve 0.49 bundles 4.34). Skip them
        // so the webhook still succeeds; onLineEvent handlers see the event.
        chat.processMessageDeleted?.(
          toMessageDeletedEvent(event as LineUnsendEvent, {
            adapter: this,
            channelId: this.channelIdFromThreadId(threadId),
            threadId,
          }),
          options
        );
        return;
      case "follow":
      case "join":
        if (event.type === "follow") {
          // A user who unblocks the bot may have a cached 404 profile.
          await this.profiles.invalidate(event.source);
        }
        chat.processInstalled?.(
          toInstallationEvent(event as LineFollowEvent | LineJoinEvent, {
            adapter: this,
            threadId,
          }) as Parameters<NonNullable<ChatInstance["processInstalled"]>>[0],
          options
        );
        return;
      case "unfollow":
      case "leave":
        chat.processUninstalled?.(
          toInstallationEvent(event as LineLeaveEvent | LineUnfollowEvent, {
            adapter: this,
            threadId,
          }) as Parameters<NonNullable<ChatInstance["processUninstalled"]>>[0],
          options
        );
        return;
      case "memberJoined":
        for (const joined of toMemberJoinedEvents(
          event as LineMemberJoinedEvent,
          { adapter: this, threadId }
        )) {
          chat.processMemberJoinedChannel?.(joined, options);
        }
        return;
      default:
        this.logger.debug("LINE event has no Chat SDK counterpart", {
          type: event.type,
        });
    }
  }

  /** Dispatch an inbound message, resolving the author's name off the hot path. */
  protected async handleMessageEvent(
    destination: string,
    event: LineMessageEvent,
    threadId: string,
    options?: WebhookOptions
  ): Promise<void> {
    if (isSelfEvent(event, this._botUserId ?? destination)) {
      this.logger.debug("LINE message from the bot itself ignored");
      return;
    }
    if (this.extractText(event.message) === null) {
      this.logger.debug("LINE message type not supported", {
        type: event.message.type,
      });
      return;
    }

    await this.rememberMessageTokens(event.message);

    // A factory keeps the profile lookup out of the webhook's critical path:
    // Chat SDK resolves it inside the task it hands to `waitUntil`.
    this.chat?.processMessage(
      this,
      threadId,
      () => this.createMessage(destination, event, threadId),
      options
    );
  }

  /**
   * Dispatch an edited message.
   *
   * LINE may deliver edits out of order; only an edit newer than every one
   * already seen for the message reaches handlers.
   */
  protected async handleMessageEdited(
    destination: string,
    event: LineMessageEditedEvent,
    threadId: string,
    options?: WebhookOptions
  ): Promise<void> {
    if (!event.message?.id) {
      this.logger.debug("LINE messageEdited event without a message skipped");
      return;
    }
    // Before the guard: nothing fallible may run after the guard records the
    // edit, or a redelivery of this same edit would be dropped as stale.
    await this.rememberMessageTokens(event.message);
    if (!(await this.editGuard.accept(event.message.id, event.timestamp))) {
      this.logger.debug("LINE stale messageEdited event skipped", {
        messageId: event.message.id,
      });
      return;
    }

    this.chat?.processMessageUpdated?.(
      {
        adapter: this,
        message: () => this.createMessage(destination, event, threadId),
        threadId,
      },
      options
    );
  }

  /**
   * Dispatch a button click.
   *
   * LINE reports clicks as `postback` events carrying only the `data` string
   * the adapter put on the action, so the action ID and value are recovered
   * from that string (or from state, for payloads too large to inline).
   */
  protected async handlePostback(
    threadId: string,
    event: LinePostbackEvent,
    options?: WebhookOptions
  ): Promise<void> {
    const { actionId, expired, value } = await decodePostbackData(
      event.postback?.data,
      this.state(),
      event.postback?.params
    );
    if (expired) {
      // Still dispatched, so a catch-all action handler can tell the user
      // the button has expired.
      this.logger.warn("LINE postback payload expired", { actionId });
    }

    this.chat?.processAction(
      {
        actionId,
        adapter: this,
        // Postback events carry no message ID; the event ID is the only
        // stable identifier LINE provides for the interaction.
        messageId: event.webhookEventId ?? "",
        raw: event,
        threadId,
        user: this.author(event.source as LineSource),
        value,
      },
      options
    );
  }

  /**
   * Keep quote and read tokens addressable by message ID for `reply` and
   * `markAsRead`.
   *
   * Merged into what is already stored: a `messageEdited` event carries a new
   * quote token but no read token, which must not erase the original one.
   * Best effort — a state failure only costs the quote or the read receipt.
   */
  protected async rememberMessageTokens(
    content: LineMessageContent
  ): Promise<void> {
    const tokens: StoredMessageTokens = {};
    if ("quoteToken" in content && content.quoteToken) {
      tokens.quoteToken = content.quoteToken;
    }
    if (content.markAsReadToken) {
      tokens.markAsReadToken = content.markAsReadToken;
    }
    const state = this.state();
    if (!state || Object.keys(tokens).length === 0) {
      return;
    }
    try {
      const key = messageTokenKey(content.id);
      const existing = await state.get<StoredMessageTokens>(key);
      await state.set(key, { ...existing, ...tokens }, MESSAGE_TOKEN_TTL_MS);
    } catch (error) {
      this.logger.warn("LINE message tokens could not be stored", {
        error: errorMessage(error),
        messageId: content.id,
      });
    }
  }

  /**
   * Drop the stored tokens of an unsent message. LINE asks that unsent
   * content not be used again; the message text itself stays in Chat SDK's
   * persisted thread history until that expires (see the README).
   */
  protected async forgetMessageTokens(
    messageId: string | undefined
  ): Promise<void> {
    if (!messageId) {
      return;
    }
    try {
      await this.state()?.delete(messageTokenKey(messageId));
    } catch (error) {
      this.logger.warn("LINE message tokens could not be deleted", {
        error: errorMessage(error),
        messageId,
      });
    }
  }

  /** Build a message, enriching the author with their LINE display name. */
  protected async createMessage(
    destination: string,
    event: LineMessageEditedEvent | LineMessageEvent,
    threadId: string
  ): Promise<LineMessage<LineRawMessage>> {
    const source = event.source as LineSource;
    const profile = this.resolveProfiles
      ? await this.profiles.resolveSource(source)
      : null;
    const message = this.buildMessage(destination, event, threadId, profile);
    if (!message) {
      throw new ValidationError("line", "Unsupported LINE message payload");
    }
    return message;
  }

  /** Build a normalized message, or null for content this adapter skips. */
  protected buildMessage(
    destination: string,
    event: LineMessageEditedEvent | LineMessageEvent,
    threadId: string,
    profile?: { displayName: string; pictureUrl?: string } | null
  ): LineMessage<LineRawMessage> | null {
    const text = this.extractText(event.message);
    if (text === null) {
      return null;
    }

    const source = event.source as LineSource;
    const edited = event.type === "messageEdited";

    return new LineMessage<LineRawMessage>({
      attachments: buildInboundAttachments(event.message, {
        api: this.api,
        logger: this.logger,
      }),
      author: this.author(source, profile ?? undefined),
      formatted: this.formatConverter.toAst(text),
      id: event.message.id,
      isMention: this.isBotMentioned(event.message),
      metadata: {
        dateSent: new Date(event.timestamp),
        edited,
        ...(edited ? { editedAt: new Date(event.timestamp) } : {}),
      },
      raw: { destination, event, source },
      text,
      threadId,
    });
  }

  /** Author info from the event source, plus the profile when one resolved. */
  protected author(
    source: LineSource,
    profile?: { displayName: string; pictureUrl?: string }
  ): Author {
    // LINE omits userId for some group and room senders (LINE for PC, no
    // profile consent). The conversation ID must never stand in for the user:
    // a DM "to the author" would then go to the whole group. The placeholder
    // is scoped to the conversation and can never be routed to.
    const userId =
      source.userId ??
      `unknown-${source.groupId ?? source.roomId ?? source.type}`;
    const isMe = userId === this._botUserId;
    return {
      fullName: profile?.displayName ?? userId,
      // LINE webhooks only carry messages from people (and never echo the
      // bot's own sends), so every other author is a human.
      isBot: isMe,
      isMe,
      userId,
      userName: profile?.displayName ?? userId,
    };
  }

  /**
   * True when the bot is mentioned.
   *
   * LINE reports mentions structurally, so this needs no text matching: a
   * mentionee is the bot when `isSelf` is set or its user ID is the bot's.
   * `@All` counts only with `respondToAllMentions`, so group announcements
   * do not wake the bot by default.
   */
  protected isBotMentioned(content: LineMessageContent): boolean {
    if (content.type !== "text") {
      return false;
    }

    const mentionees = content.mention?.mentionees;
    if (!mentionees?.length) {
      return false;
    }

    return mentionees.some(
      (mentionee) =>
        mentionee.isSelf === true ||
        (mentionee.type === "all" && this.respondToAllMentions) ||
        (this._botUserId !== null && mentionee.userId === this._botUserId)
    );
  }

  /** Plain-text rendering of inbound content, or null when unsupported. */
  protected extractText(content: LineMessageContent): string | null {
    switch (content.type) {
      case "text":
        return content.text;
      case "image":
        return "[Image]";
      case "video":
        return "[Video]";
      case "audio":
        return "[Audio]";
      case "file":
        return `[File: ${content.fileName ?? "file"}]`;
      case "location": {
        const label = content.title ?? content.address ?? "Location";
        return `[Location: ${label} (${content.latitude}, ${content.longitude})]`;
      }
      case "sticker": {
        // Personalized stickers carry what the sender typed; most others
        // carry LINE's keywords, which tell a bot what the sticker means.
        const label =
          content.text ||
          content.keywords?.slice(0, STICKER_KEYWORD_LIMIT).join(", ");
        return label ? `[Sticker: ${label}]` : "[Sticker]";
      }
      default: {
        // A message type newer than this adapter still reaches handlers,
        // with its raw payload, instead of vanishing.
        const type = (content as { type?: unknown }).type;
        return typeof type === "string" && type ? `[${type}]` : null;
      }
    }
  }

  // ===========================================================================
  // Sending
  // ===========================================================================

  /**
   * Post a message to a thread.
   *
   * Uses the thread's pending reply token when one is available — replies do
   * not consume the push-message quota — and falls back to an idempotent push
   * when the token is missing, expired, or already spent.
   */
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<LineRawMessage>> {
    return this.deliver(threadId, await this.toLineMessages(message));
  }

  /**
   * Reply to a specific message as a LINE quote reply.
   *
   * The quoted message's `quoteToken` is looked up from the webhook that
   * delivered it; when LINE gave none (or it has expired from state) the reply
   * is posted without a quote rather than failing.
   */
  async reply(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<LineRawMessage>> {
    const messages = await this.toLineMessages(message);
    const quoteToken = (await this.messageTokens(messageId))?.quoteToken;
    const target = messages.find(isQuotableMessage);

    if (quoteToken && target) {
      target.quoteToken ??= quoteToken;
    } else {
      this.logger.debug("LINE reply posted without a quote", {
        hasQuotableMessage: target !== undefined,
        hasQuoteToken: quoteToken !== undefined,
        messageId,
      });
    }

    return this.deliver(threadId, messages);
  }

  /**
   * Post a Chat SDK postable object.
   *
   * `line.messages` objects (see `linePostable`) carry native LINE message
   * objects; every other kind is unsupported on LINE.
   */
  async postObject(
    threadId: string,
    kind: string,
    data: unknown
  ): Promise<RawMessage<LineRawMessage>> {
    if (kind !== LINE_MESSAGES_KIND || !isLineMessagesPostData(data)) {
      throw new NotImplementedError(
        `LINE cannot post "${kind}" objects`,
        "postObject"
      );
    }
    validateLineMessages(data.messages);
    return this.deliver(threadId, data.messages);
  }

  /** A LINE conversation is its own channel, so this posts to the thread. */
  async postChannelMessage(
    channelId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<LineRawMessage>> {
    return this.postMessage(channelId, message);
  }

  /**
   * Send LINE message objects as-is (reply token first, then push).
   *
   * Pass `retryKey` (a UUID) when the same send may run twice — a retried
   * workflow step or queue job: LINE then delivers it once.
   *
   * @example
   * ```ts
   * await adapter.sendLineMessages(threadId, [
   *   lineSticker("446", "1988"),
   *   lineLocation({ title: "Office", address: "…", latitude: 13.7, longitude: 100.5 }),
   * ]);
   * ```
   */
  async sendLineMessages(
    threadId: string,
    messages: LineOutboundMessage | LineOutboundMessage[],
    options?: LineSendOptions
  ): Promise<RawMessage<LineRawMessage>> {
    const list = Array.isArray(messages) ? messages : [messages];
    validateLineMessages(list);
    return this.deliver(threadId, list, options);
  }

  /**
   * Render a Chat SDK postable into the LINE messages `postMessage` would
   * send, without sending anything.
   *
   * Use it to add LINE-only fields, such as quick replies, to an ordinary
   * Markdown answer before sending it with {@link sendLineMessages}. Markdown
   * renders as plain text, or as Flex when it carries tables, code, or
   * several headings, exactly as in `postMessage`.
   *
   * @example
   * ```typescript
   * const messages = await adapter.renderLineMessages({ markdown: answer });
   * const last = messages.length - 1;
   * messages[last] = withQuickReplies(messages[last], followUps);
   * await adapter.sendLineMessages(threadId, messages);
   * ```
   */
  async renderLineMessages(
    message: AdapterPostableMessage
  ): Promise<LineOutboundMessage[]> {
    return await this.toLineMessages(message);
  }

  /**
   * Stream a reply.
   *
   * LINE cannot edit a sent message, so the stream is collected and sent once
   * it ends — rendered exactly like a `markdown` post, Flex included. In 1:1
   * chats the loading indicator stays up for the whole generation instead of
   * expiring after one animation.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<LineRawMessage>> {
    await this.startTyping(threadId);

    let markdown = "";
    try {
      for await (const chunk of textStream) {
        if (options?.signal?.aborted) {
          break;
        }
        if (typeof chunk === "string") {
          markdown += chunk;
        } else if (chunk.type === "markdown_text") {
          markdown += chunk.text;
        }
      }
    } finally {
      this.stopTypingSession(threadId);
    }

    if (!markdown.trim()) {
      this.logger.debug("LINE stream produced no content; nothing sent", {
        threadId,
      });
      return {
        id: "",
        raw: this.outboundRaw(threadId, { requestIds: [], sentMessages: [] }),
        threadId,
      };
    }

    return this.postMessage(threadId, { markdown });
  }

  /**
   * Convert a Chat SDK postable into LINE message objects.
   *
   * LINE-native object literals pass straight through. Cards render as a Flex
   * bubble (with overflow buttons as quick replies), Markdown renders as plain
   * text or — when it carries tables, code, or structure — as Flex bubbles,
   * and `files` / `attachments` become image, video, or audio messages.
   */
  protected async toLineMessages(
    message: AdapterPostableMessage
  ): Promise<LineOutboundMessage[]> {
    const native = nativePostableToMessages(message);
    if (native) {
      validateLineMessages(native);
      return native;
    }

    const media =
      typeof message === "string"
        ? null
        : await outboundMediaToMessages(
            {
              attachments: extractPostableAttachments(message),
              files: extractFiles(message),
            },
            { logger: this.logger, uploadFile: this.uploadFile }
          );
    for (const item of media?.dropped ?? []) {
      this.logger.warn("LINE could not send a file", item);
    }

    const card = extractCard(message);
    const body = card
      ? await this.cardMessages(card, message, media?.linkLines ?? [])
      : this.textMessages(message, media?.linkLines ?? []);

    const messages = [...body, ...(media?.messages ?? [])];
    if (messages.length === 0) {
      throw new ValidationError("line", "Cannot post an empty message");
    }

    // `{ markdown, quoteToken }` and friends: other LINE adapters accept a
    // quote token on any postable, so it rides on the first quotable message.
    const quoteToken = postableQuoteToken(message);
    const quotable = quoteToken ? messages.find(isQuotableMessage) : undefined;
    if (quotable) {
      quotable.quoteToken ??= quoteToken;
    }

    return messages;
  }

  /** Render a card as Flex, falling back to text when it cannot fit. */
  protected async cardMessages(
    card: CardElement,
    original: AdapterPostableMessage,
    linkLines: string[]
  ): Promise<LineOutboundMessage[]> {
    // The converter's card fallback is plain text (no `**` markers), with
    // emoji placeholders already turned into Unicode.
    const fallbackText =
      typeof original === "object" &&
      "fallbackText" in original &&
      original.fallbackText
        ? original.fallbackText
        : this.formatConverter.renderPostable(card);

    const result = await cardToFlex(card, {
      altText: fallbackText,
      state: this.state(),
    });
    if (result.warnings.length > 0) {
      this.logger.warn("LINE card degraded", { warnings: result.warnings });
    }

    if (result.oversized) {
      // cardToFlex moves every button into the quick replies in this case,
      // so the text fallback keeps the card interactive.
      this.logger.warn("LINE card too large for a Flex bubble; sent as text");
      const text = this.plainTextMessages(
        [fallbackText, ...linkLines].join("\n\n")
      );
      const last = text.at(-1);
      if (last && result.quickReplies.length > 0) {
        last.quickReply = { items: result.quickReplies };
      }
      return text;
    }

    const flex =
      result.quickReplies.length > 0
        ? { ...result.message, quickReply: { items: result.quickReplies } }
        : result.message;

    return linkLines.length > 0
      ? [flex, ...this.plainTextMessages(linkLines.join("\n"))]
      : [flex];
  }

  /** Render text-like postables: raw text stays raw, Markdown may become Flex. */
  protected textMessages(
    message: AdapterPostableMessage,
    linkLines: string[]
  ): LineOutboundMessage[] {
    const ast = postableAst(message);
    // renderPostable flattens Markdown and turns emoji placeholders into
    // Unicode; raw text passes through untouched.
    const textMessages = (): LineOutboundMessage[] =>
      this.plainTextMessages(
        [this.formatConverter.renderPostable(message), ...linkLines]
          .filter(Boolean)
          .join("\n\n")
      );

    if (ast && shouldRenderFlex(ast, this.markdownRendering)) {
      const flex = markdownToFlex(ast);
      const withLinks =
        linkLines.length > 0
          ? [...flex, ...this.plainTextMessages(linkLines.join("\n"))]
          : flex;
      // Every request after the first is a metered push. When Flex needs
      // more requests than plain text would, plain text wins.
      if (flex.length > 0 && withLinks.length <= MESSAGES_PER_REQUEST) {
        return withLinks;
      }
      if (flex.length > 0) {
        const text = textMessages();
        return text.length < withLinks.length ? text : withLinks;
      }
    }

    return textMessages();
  }

  /** Split plain text into LINE text messages, dropping blank chunks. */
  protected plainTextMessages(text: string): LineOutboundMessage[] {
    return splitText(text, LINE_TEXT_LIMIT)
      .filter((chunk) => chunk.trim().length > 0)
      .map((chunk) => ({ text: chunk, type: "text" as const }));
  }

  /** Deliver messages and shape the result as a Chat SDK raw message. */
  protected async deliver(
    threadId: string,
    messages: LineOutboundMessage[],
    options?: LineSendOptions
  ): Promise<RawMessage<LineRawMessage>> {
    const { sourceId, sourceType } = this.ownThread(threadId);
    if (sourceType === "user" && !sourceId.startsWith("U")) {
      // A group or room ID in a 1:1 thread would push private content to
      // the whole conversation.
      throw new ValidationError(
        "line",
        `Refusing to send: 1:1 thread ${threadId} does not name a LINE user`
      );
    }
    if (sourceType === "user" && hasMentionSubstitution(messages)) {
      throw new ValidationError(
        "line",
        "LINE only renders mentions in group chats and multi-person chats, not 1:1 chats"
      );
    }

    // LINE hides the loading animation as soon as a message arrives.
    this.stopTypingSession(threadId);
    // Every path ends here, so quick replies land on the last message even
    // for hand-built LINE messages and postable objects.
    const outgoing = moveQuickRepliesToLast(
      sourceType === "user"
        ? messages
        : withoutTrackingIds(messages, this.logger)
    );
    const result = await this.delivery.send(
      threadId,
      sourceId,
      outgoing,
      options
    );
    return {
      id: result.sentMessages[0]?.id ?? "",
      raw: this.outboundRaw(threadId, result),
      threadId,
    };
  }

  /** Raw payload for an outbound post. */
  protected outboundRaw(
    threadId: string,
    result: Pick<LineDeliveryResult, "requestIds" | "sentMessages">
  ): LineRawMessage {
    return {
      destination: decodeThreadId(threadId).botUserId,
      requestIds: result.requestIds,
      sentMessages: result.sentMessages,
      source: this.sourceOf(threadId),
    };
  }

  // ===========================================================================
  // Typing and read receipts
  // ===========================================================================

  /**
   * Show the loading indicator and keep it up until the reply is sent.
   *
   * One LINE animation lasts `loadingSeconds`; an agent turn often runs
   * longer, so the adapter re-requests it just before it expires until a
   * message is delivered, `endTyping` is called, or two minutes pass. LINE
   * only supports the indicator in 1:1 chats, so group and multi-person
   * threads are a deliberate no-op.
   */
  async startTyping(threadId: string, _status?: string): Promise<void> {
    if (!(isDM(threadId) && this.isOwnThread(threadId))) {
      return;
    }

    const existing = this.typing.get(threadId);
    if (existing) {
      return;
    }

    const chatId = this.sourceIdOf(threadId);
    const show = async (): Promise<void> => {
      try {
        await showLoadingAnimation(this.api, chatId, this.loadingSeconds);
      } catch (error) {
        // A missing indicator must never break a reply.
        this.logger.debug("LINE loading indicator failed", {
          error: errorMessage(error),
        });
      }
    };

    const startedAt = Date.now();
    const refreshMs = Math.max(this.loadingSeconds - 2, 3) * 1000;
    const timer = setInterval(() => {
      if (Date.now() - startedAt > TYPING_MAX_MS) {
        this.stopTypingSession(threadId);
        return;
      }
      show().catch(() => undefined);
    }, refreshMs);
    // Never keep a process alive just to refresh an indicator.
    timer.unref?.();
    this.typing.set(threadId, { startedAt, timer });

    await show();
  }

  /** Stop refreshing the loading indicator (LINE hides it on the next message). */
  async endTyping(threadId: string): Promise<void> {
    this.stopTypingSession(threadId);
  }

  /** Clear a thread's typing refresher, if any. */
  protected stopTypingSession(threadId: string): void {
    const session = this.typing.get(threadId);
    if (session) {
      clearInterval(session.timer);
      this.typing.delete(threadId);
    }
  }

  /**
   * Mark an inbound message (and everything before it) as read.
   *
   * Uses the `markAsReadToken` LINE attached to the message: from
   * `message.raw` when the caller passes the message, otherwise from state.
   *
   * @throws ValidationError when no token is known for the message
   */
  async markAsRead(
    threadId: string,
    messageId: string,
    message?: Message<LineRawMessage>
  ): Promise<void> {
    this.ownThread(threadId);
    const fromRaw = message?.raw?.event?.message?.markAsReadToken;
    const token =
      fromRaw ?? (await this.messageTokens(messageId))?.markAsReadToken;

    if (!token) {
      throw new ValidationError(
        "line",
        `No markAsReadToken is known for message ${messageId} in ${threadId}`
      );
    }

    await markAsReadByToken(this.api, token);
  }

  // ===========================================================================
  // Users, threads, and channels
  // ===========================================================================

  /** Look up a LINE user's profile. Returns null when the user is not a friend. */
  async getUser(userId: string): Promise<UserInfo | null> {
    const profile = await this.profiles.getUserProfile(userId);
    if (!profile) {
      return null;
    }
    return {
      avatarUrl: profile.pictureUrl,
      fullName: profile.displayName,
      isBot: false,
      userId: profile.userId,
      userName: profile.displayName,
    };
  }

  /**
   * Thread ID for a 1:1 chat with a user.
   *
   * LINE needs no API call to open a DM; the user must have added the bot as
   * a friend for pushes to arrive.
   */
  async openDM(userId: string): Promise<string> {
    if (!isLineUserId(userId)) {
      throw new ValidationError(
        "line",
        `Cannot open a 1:1 chat with "${userId}": not a LINE user ID (U followed by 32 hex digits)`
      );
    }
    return encodeThreadId({
      botUserId: await this.requireBotUserId(),
      sourceId: userId,
      sourceType: "user",
    });
  }

  /** Fetch thread metadata: profile for 1:1, summary and size for groups. */
  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const info = await this.fetchChannelInfo(threadId);
    return {
      channelId: this.channelIdFromThreadId(threadId),
      channelName: info.name,
      channelVisibility: "private",
      id: threadId,
      isDM: info.isDM,
      metadata: info.metadata,
    };
  }

  /** Channel metadata. A LINE conversation is its own channel. */
  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const { sourceId, sourceType } = decodeThreadId(channelId);
    const info: ChannelInfo = {
      channelVisibility: "private",
      id: channelId,
      isDM: sourceType === "user",
      metadata: { sourceId, sourceType },
    };

    if (sourceType === "user") {
      const profile = await this.profiles.getUserProfile(sourceId);
      return {
        ...info,
        memberCount: 2,
        metadata: { ...info.metadata, pictureUrl: profile?.pictureUrl },
        name: profile?.displayName,
      };
    }

    // Both lookups are best effort: a bot that left the chat, or an account
    // without the member-count feature, still gets usable channel info.
    const [summary, memberCount] = await Promise.all([
      sourceType === "group"
        ? getGroupSummary(this.api, sourceId).catch((error: unknown) => {
            if (isRateLimited(error)) {
              throw error;
            }
            this.logger.debug("LINE group summary unavailable", {
              error: errorMessage(error),
            });
            return null;
          })
        : null,
      getMemberCount(this.api, sourceType, sourceId).catch((error: unknown) => {
        if (isRateLimited(error)) {
          throw error;
        }
        this.logger.debug("LINE member count unavailable", {
          error: errorMessage(error),
        });
        return undefined;
      }),
    ]);

    return {
      ...info,
      memberCount,
      metadata: { ...info.metadata, pictureUrl: summary?.pictureUrl },
      name: summary?.groupName,
    };
  }

  /** LINE chats are always private conversations. */
  getChannelVisibility(_threadId: string): ChannelVisibility {
    return "private";
  }

  /** LINE exposes no message-history API; the SDK persists history instead. */
  fetchMessages(
    _threadId: string,
    _options?: FetchOptions
  ): Promise<FetchResult<LineRawMessage>> {
    return Promise.resolve({ messages: [] });
  }

  // ===========================================================================
  // Media
  // ===========================================================================

  /** Rebuild `fetchData` on an attachment that was serialized (queues, workflows). */
  rehydrateAttachment(attachment: Attachment): Attachment {
    return rehydrateLineAttachment(attachment, {
      api: this.api,
      logger: this.logger,
    });
  }

  /**
   * Download an inbound message's binary.
   *
   * Pass `kind: "video"` or `"audio"` to wait for LINE to finish transcoding
   * first. Attachments built by this adapter already do this in `fetchData`.
   */
  async downloadContent(
    messageId: string,
    options?: DownloadMessageContentOptions
  ): Promise<Buffer> {
    return downloadMessageContent(
      { api: this.api, logger: this.logger },
      messageId,
      options
    );
  }

  /** Download the preview image LINE generated for an inbound image or video. */
  async downloadPreview(messageId: string): Promise<Buffer> {
    return downloadMessagePreview(
      { api: this.api, logger: this.logger },
      messageId
    );
  }

  // ===========================================================================
  // LINE-specific
  // ===========================================================================

  /**
   * Subscribe to a raw LINE webhook event type — including the ones Chat SDK
   * has no hook for (beacon, accountLink, membership, videoPlayComplete, …).
   * Handlers run after the webhook is acknowledged and never affect it.
   *
   * @returns A function that removes the handler
   */
  onLineEvent<T extends LineEventType>(
    type: T,
    handler: LineEventHandler<T>
  ): () => void {
    return this.lineEvents.on(type, handler);
  }

  /**
   * Subscribe to every raw LINE webhook event, including types newer than
   * this adapter's typings.
   *
   * @returns A function that removes the handler
   */
  onAnyLineEvent(handler: LineAnyEventHandler): () => void {
    return this.lineEvents.onAny(handler);
  }

  /**
   * Call any Messaging API endpoint with this adapter's credentials,
   * timeouts, and error mapping — for APIs the adapter does not wrap, such
   * as rich menu creation, audiences, or insights.
   *
   * @example
   * ```ts
   * const { richMenuId } = await line.callApi<{ richMenuId: string }>(
   *   "/v2/bot/richmenu",
   *   { body: richMenu }
   * );
   * ```
   * @returns The parsed JSON body, or null for an empty one
   * @throws LineRateLimitError (an `AdapterRateLimitError`) on 429,
   *   LineApiError for other non-2xx responses, NetworkError in transit
   */
  async callApi<T = unknown>(
    path: string,
    init?: LineRequestInit
  ): Promise<T | null> {
    return callLineApi<T>(this.api, path, init);
  }

  /**
   * Send to every friend of the bot (`/v2/bot/message/broadcast`).
   *
   * Accepts any Chat SDK postable (rendered like `postMessage`) or LINE
   * message objects. Never touches reply tokens. The request carries an
   * `X-Line-Retry-Key`, so retrying with the returned key cannot deliver twice.
   */
  async broadcast(
    message: AdapterPostableMessage | LineOutboundMessage[],
    options?: LineBroadcastOptions
  ): Promise<LineBulkRequest> {
    return this.delivery.broadcast(await this.bulkMessages(message), options);
  }

  /**
   * Send to a list of user IDs (`/v2/bot/message/multicast`).
   *
   * Lists longer than LINE's 500-recipient cap are split into several
   * requests automatically.
   */
  async multicast(
    userIds: readonly string[],
    message: AdapterPostableMessage | LineOutboundMessage[],
    options?: LineMulticastOptions
  ): Promise<LineMulticastResult> {
    return this.delivery.multicast(
      [...userIds],
      await this.bulkMessages(message),
      options
    );
  }

  /**
   * Send to an audience or demographic segment (`/v2/bot/message/narrowcast`).
   * Narrowcasts are processed asynchronously; poll {@link getNarrowcastProgress}
   * with the returned `requestId`.
   */
  async narrowcast(
    message: AdapterPostableMessage | LineOutboundMessage[],
    options?: LineNarrowcastOptions
  ): Promise<LineBulkRequest> {
    return this.delivery.narrowcast(await this.bulkMessages(message), options);
  }

  /** Delivery progress of a narrowcast. */
  async getNarrowcastProgress(
    requestId: string
  ): Promise<LineNarrowcastProgressResponse> {
    return this.delivery.getNarrowcastProgress(requestId);
  }

  /** Ask LINE to validate message objects for an endpoint without sending them. */
  async validateMessages(
    kind: LineMessageValidationKind,
    messages: LineOutboundMessage[]
  ): Promise<void> {
    await validateMessages(this.api, kind, messages);
  }

  /** This month's message quota and how much of it is used. */
  async getMessageQuota(): Promise<LineMessageQuota> {
    return getMessageQuota(this.api);
  }

  /** Make the bot leave a group or multi-person chat. */
  async leaveChat(threadId: string): Promise<void> {
    const { sourceId, sourceType } = decodeThreadId(threadId);
    if (sourceType === "user") {
      throw new ValidationError("line", "A bot cannot leave a 1:1 chat");
    }
    await leaveChat(this.api, sourceType, sourceId);
  }

  /** Issue an account-link token for a user (valid for 10 minutes, single use). */
  async issueLinkToken(userId: string): Promise<string> {
    return issueLinkToken(this.api, userId);
  }

  /** Iterate the user IDs of every friend of the bot. */
  followerIds(options?: { limit?: number }): AsyncGenerator<string> {
    return iterateFollowerIds(this.api, options);
  }

  /** Iterate the member user IDs of a group or multi-person chat. */
  memberIds(threadId: string): AsyncGenerator<string> {
    const { sourceId, sourceType } = decodeThreadId(threadId);
    if (sourceType === "user") {
      throw new ValidationError("line", "A 1:1 chat has no member list");
    }
    return iterateMemberIds(this.api, sourceType, sourceId);
  }

  /** Link a rich menu to one user. */
  async linkRichMenu(userId: string, richMenuId: string): Promise<void> {
    await linkRichMenuToUser(this.api, userId, richMenuId);
  }

  /** Link a rich menu to many users (split into LINE's bulk-request size). */
  async linkRichMenuToUsers(
    richMenuId: string,
    userIds: readonly string[]
  ): Promise<void> {
    await linkRichMenuToUsers(this.api, richMenuId, userIds);
  }

  /** Remove a user's per-user rich menu. */
  async unlinkRichMenu(userId: string): Promise<void> {
    await unlinkRichMenuFromUser(this.api, userId);
  }

  /** Remove the per-user rich menu of many users. */
  async unlinkRichMenuFromUsers(userIds: readonly string[]): Promise<void> {
    await unlinkRichMenuFromUsers(this.api, userIds);
  }

  /** The rich menu linked to a user, or null when they have none. */
  async getUserRichMenuId(userId: string): Promise<string | null> {
    return getRichMenuIdOfUser(this.api, userId);
  }

  /** Set the rich menu every user sees unless they have their own. */
  async setDefaultRichMenu(richMenuId: string): Promise<void> {
    await setDefaultRichMenu(this.api, richMenuId);
  }

  /** The default rich menu, or null when none is set. */
  async getDefaultRichMenuId(): Promise<string | null> {
    return getDefaultRichMenuId(this.api);
  }

  /** Clear the default rich menu. */
  async cancelDefaultRichMenu(): Promise<void> {
    await cancelDefaultRichMenu(this.api);
  }

  /** The webhook URL configured in the LINE Developers Console. */
  async getWebhookEndpoint(): Promise<LineWebhookEndpointResponse> {
    return getWebhookEndpoint(this.api);
  }

  /** Ask LINE to send a test webhook to the configured (or given) URL. */
  async testWebhookEndpoint(
    endpoint?: string
  ): Promise<LineWebhookTestResponse> {
    return testWebhookEndpoint(this.api, endpoint);
  }

  /** Messages for a bulk send: LINE objects as-is, postables rendered. */
  protected async bulkMessages(
    message: AdapterPostableMessage | LineOutboundMessage[]
  ): Promise<LineOutboundMessage[]> {
    let messages: LineOutboundMessage[];
    if (Array.isArray(message)) {
      validateLineMessages(message);
      messages = message;
    } else {
      messages = await this.toLineMessages(message);
    }
    if (hasMentionSubstitution(messages)) {
      throw new ValidationError(
        "line",
        "LINE only renders mentions on reply and push messages, not broadcast, multicast, or narrowcast"
      );
    }
    return moveQuickRepliesToLast(messages);
  }

  // ===========================================================================
  // Thread IDs, parsing, formatting
  // ===========================================================================

  encodeThreadId(data: LineThreadId): string {
    return encodeThreadId(data);
  }

  decodeThreadId(threadId: string): LineThreadId {
    return decodeThreadId(threadId);
  }

  /** A LINE conversation is its own channel — bot plus source identifies it. */
  channelIdFromThreadId(threadId: string): string {
    return encodeThreadId(decodeThreadId(threadId));
  }

  isDM(threadId: string): boolean {
    return isDM(threadId);
  }

  parseMessage(raw: LineRawMessage): Message<LineRawMessage> {
    if (!raw.event) {
      throw new ValidationError(
        "line",
        "Cannot parse a LINE payload without an inbound event"
      );
    }

    const message = this.buildMessage(
      raw.destination,
      raw.event,
      threadIdFromSource(raw.destination, raw.source) ?? ""
    );

    if (!message) {
      throw new ValidationError("line", "Unsupported LINE message payload");
    }

    return message;
  }

  renderFormatted(content: FormattedContent): string {
    return typeof content === "string"
      ? content
      : this.formatConverter.fromAst(content);
  }

  /**
   * LINE has no edit API.
   *
   * Thrown as `NotImplementedError`, Chat SDK's error for a capability the
   * platform lacks. Streamed replies never need it: `stream()` collects the
   * answer and posts it once.
   */
  editMessage(): Promise<RawMessage<LineRawMessage>> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support editing messages",
        "editMessage"
      )
    );
  }

  /** LINE has no delete API for bot messages. */
  deleteMessage(): Promise<void> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support deleting messages",
        "deleteMessage"
      )
    );
  }

  /** LINE bots cannot add reactions. */
  addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support bot reactions",
        "addReaction"
      )
    );
  }

  /** LINE bots cannot remove reactions. */
  removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support bot reactions",
        "removeReaction"
      )
    );
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  /**
   * Decode a thread ID and make sure it belongs to this bot's channel.
   *
   * Chat SDK routes every `line:` thread to the adapter registered as `line`,
   * so a thread from another LINE channel would otherwise be sent with this
   * channel's credentials (and spend that channel's reply token). Skipped
   * while the bot's user ID is still unknown.
   *
   * @throws ValidationError for a thread of another LINE channel
   */
  protected ownThread(threadId: string): LineThreadId {
    const decoded = decodeThreadId(threadId);
    if (this._botUserId && decoded.botUserId !== this._botUserId) {
      throw new ValidationError(
        "line",
        `Thread ${threadId} belongs to LINE channel ${decoded.botUserId}, not this adapter's ${this._botUserId}`
      );
    }
    return decoded;
  }

  /** True when the thread belongs to this bot's channel (or the bot is unknown). */
  protected isOwnThread(threadId: string): boolean {
    const { botUserId } = decodeThreadId(threadId);
    return !this._botUserId || botUserId === this._botUserId;
  }

  /** Push target for a thread: the user, group, or room ID. */
  protected sourceIdOf(threadId: string): string {
    return decodeThreadId(threadId).sourceId;
  }

  /** Reconstruct an event source from a thread ID. */
  protected sourceOf(threadId: string): LineSource {
    const { sourceId, sourceType } = decodeThreadId(threadId);
    switch (sourceType) {
      case "group":
        return { groupId: sourceId, type: "group" };
      case "room":
        return { roomId: sourceId, type: "room" };
      default:
        return { type: "user", userId: sourceId };
    }
  }

  /** Quote and read tokens stored for an inbound message. */
  protected async messageTokens(
    messageId: string
  ): Promise<StoredMessageTokens | null> {
    return (
      (await this.state()?.get<StoredMessageTokens>(
        messageTokenKey(messageId)
      )) ?? null
    );
  }

  /** The bot's user ID, fetching it when it is not known yet. */
  protected async requireBotUserId(): Promise<string> {
    if (!this._botUserId) {
      this._botUserId = (await getBotInfo(this.api)).userId;
    }
    return this._botUserId;
  }

  /** State adapter, or null before `initialize`. */
  protected state(): LineStateAdapter | null {
    return this.chat?.getState() ?? null;
  }
}

/**
 * Drop video `trackingId`s for a group or multi-person chat, where LINE
 * refuses them; the video itself is still sent.
 */
function withoutTrackingIds(
  messages: LineOutboundMessage[],
  logger: Logger
): LineOutboundMessage[] {
  return messages.map((message) => {
    if (message.type !== "video" || message.trackingId === undefined) {
      return message;
    }
    logger.debug("LINE video trackingId dropped outside a 1:1 chat");
    const { trackingId: _trackingId, ...video } = message;
    return video;
  });
}

/**
 * LINE only shows the quick reply of the last message in a chat, so the
 * newest quick reply in a send moves onto its final message and the others
 * are dropped (LINE would never display them).
 */
function moveQuickRepliesToLast(
  messages: LineOutboundMessage[]
): LineOutboundMessage[] {
  // tsconfig targets ES2022, which predates Array#findLast.
  const quickReply = [...messages]
    .reverse()
    .find((message) => message.quickReply)?.quickReply;
  const last = messages.length - 1;
  if (!quickReply || messages[last]?.quickReply === quickReply) {
    return messages;
  }
  return messages.map((message, index) => {
    const { quickReply: _dropped, ...rest } = message;
    return index === last ? { ...rest, quickReply } : rest;
  });
}

/** Markdown AST of a postable, or null for raw text. */
function postableAst(message: AdapterPostableMessage): Root | null {
  if (typeof message === "string") {
    return null;
  }
  if ("markdown" in message) {
    // markdownToFlex converts emoji placeholders itself (and leaves code alone).
    return parseMarkdown(message.markdown);
  }
  if ("ast" in message) {
    return message.ast;
  }
  return null;
}

/** Error text for logs. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create a LINE adapter.
 *
 * Credentials fall back to `LINE_CHANNEL_ACCESS_TOKEN` and
 * `LINE_CHANNEL_SECRET` when not passed explicitly.
 *
 * @throws ValidationError when either credential is missing
 */
export function createLineAdapter(config?: LineAdapterConfig): LineAdapter {
  const channelAccessToken =
    config?.channelAccessToken ?? process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const channelSecret =
    config?.channelSecret ?? process.env.LINE_CHANNEL_SECRET;

  const missing: string[] = [];
  if (!(channelAccessToken || config?.getChannelAccessToken)) {
    missing.push("channelAccessToken (or LINE_CHANNEL_ACCESS_TOKEN)");
  }
  if (!channelSecret?.trim()) {
    missing.push("channelSecret (or LINE_CHANNEL_SECRET)");
  }

  if (missing.length > 0) {
    throw new ValidationError(
      "line",
      `Missing LINE configuration: ${missing.join(", ")}. Get credentials at https://developers.line.biz/console/`
    );
  }

  return new LineAdapter({
    ...config,
    channelAccessToken,
    channelSecret: channelSecret as string,
  });
}

export type {
  LineApiOptions,
  LineApiResult,
  LineDownloadLimits,
  LineRequestInit,
} from "./api";
export {
  callLineApi,
  DEFAULT_API_URL,
  DEFAULT_BLOB_API_URL,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  downloadLineContent,
  requestLineApi,
} from "./api";
export type {
  LineAgeDemographic,
  LineBroadcastOptions,
  LineBulkRequest,
  LineDeliveryOptions,
  LineDeliveryResult,
  LineDemographicFilter,
  LineMulticastOptions,
  LineMulticastResult,
  LineNarrowcastFilter,
  LineNarrowcastLimit,
  LineNarrowcastOptions,
  LineNarrowcastRecipient,
  LineSendOptions,
  LineSubscriptionPeriodDemographic,
} from "./delivery";
export {
  DEFAULT_PUSH_RETRIES,
  LineDelivery,
  MESSAGES_PER_REQUEST,
  MULTICAST_RECIPIENT_LIMIT,
} from "./delivery";
export type { LineErrorCode } from "./errors";
export {
  INVALID_REPLY_TOKEN_MESSAGE,
  isInvalidReplyToken,
  isRateLimited,
  isRetryableLineError,
  isRetryKeyAccepted,
  LineApiError,
  LineRateLimitError,
} from "./errors";
export type {
  LineAnyEventHandler,
  LineEventContext,
  LineEventHandler,
} from "./events";
export {
  DUMMY_REPLY_TOKEN_PATTERN,
  isDummyReplyToken,
  isKnownLineEventType,
  LINE_EVENT_TYPES,
} from "./events";
export type { CardToFlexOptions, CardToFlexResult } from "./format/cards";
export {
  ALT_TEXT_LIMIT,
  cardToFlex,
  collectActions,
  FOOTER_BUTTON_LIMIT,
  QUICK_REPLY_LIMIT,
} from "./format/cards";
export {
  FLEX_ACTION_LABEL_LIMIT,
  FLEX_ALT_TEXT_LIMIT,
  FLEX_BUBBLE_BYTES_LIMIT,
  FLEX_CAROUSEL_BUBBLE_LIMIT,
  FLEX_CAROUSEL_BYTES_LIMIT,
  fitsFlexLimits,
  flexBox,
  flexBubble,
  flexButton,
  flexImage,
  flexRichText,
  flexSeparator,
  flexSpan,
  flexTable,
  flexText,
} from "./format/flex";
export type {
  LineInboundLocation,
  LineInboundMedia,
  LineInboundMention,
  LineInboundSticker,
  LineMessageData,
} from "./format/line-message";
export {
  getLineMessageData,
  isLineMessage,
  LineMessage,
} from "./format/line-message";
export { LineFormatConverter, markdownToLineText } from "./format/markdown";
export type {
  LineCouponOptions,
  LineEmojiSpan,
  LineImagemapInput,
  LineMentionSpan,
  LineMessagesPostData,
  LinePostableOptions,
  LineQuoteOptions,
  LineTextOptions,
} from "./format/messages";
export {
  cameraAction,
  cameraRollAction,
  clipboardAction,
  datetimePickerAction,
  escapeTextV2,
  hasMentionSubstitution,
  isLineMessagesPostData,
  isQuotableMessage,
  LINE_MESSAGES_KIND,
  LineMessagesPostable,
  lineAudio,
  lineCoupon,
  lineEmoji,
  lineFlex,
  lineImage,
  lineImagemap,
  lineLocation,
  lineMention,
  lineMentionAll,
  lineMessageFallbackText,
  linePostable,
  lineSticker,
  lineTemplate,
  lineText,
  lineTextV2,
  lineVideo,
  locationAction,
  messageAction,
  nativePostableToMessages,
  postableQuoteToken,
  postbackAction,
  QUICK_REPLY_ITEM_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  quickReplyItem,
  richMenuSwitchAction,
  uriAction,
  validateLineMessage,
  validateLineMessages,
  withQuickReplies,
  withSender,
} from "./format/messages";
export type { MarkdownFlexStyle, MarkdownToFlexOptions } from "./format/rich";
export {
  COLOR_INLINE_CODE,
  markdownToFlex,
  markdownToFlexComponents,
  shouldRenderFlex,
} from "./format/rich";
export { LINE_TEXT_LIMIT, splitText } from "./format/text";
export {
  ACTION_LABEL_LIMIT,
  ACTION_TEXT_LIMIT,
  encodeLinkUri,
  MEDIA_URL_SCHEMES,
  SENDER_NAME_LIMIT,
  toActionUri,
  toFlexImageUrl,
  URI_ACTION_LIMIT,
  URI_ACTION_SCHEMES,
} from "./limits";
export type {
  DownloadMessageContentOptions,
  LineHostedAudio,
  LineMediaKind,
} from "./media";
export {
  encodeLineUrl,
  LINE_AUDIO_BYTES_LIMIT,
  LINE_IMAGE_BYTES_LIMIT,
  LINE_MEDIA_URL_LIMIT,
  LINE_VIDEO_BYTES_LIMIT,
  mimeTypeToLineKind,
} from "./media";
export type {
  LineAuthorProfile,
  LineMessageQuota,
  LineMessageValidationKind,
  LineWebhookEndpointResponse,
  LineWebhookTestResponse,
} from "./platform";
export {
  LineProfileCache,
  LOADING_SECONDS_MAX,
  LOADING_SECONDS_MIN,
  normalizeLoadingSeconds,
} from "./platform";
export type { DecodedPostback, EncodedPostback } from "./postback";
export {
  decodePostbackData,
  encodePostback,
  encodePostbackData,
  PARKED_PAYLOAD_TTL_MS,
  POSTBACK_DATA_LIMIT,
  parkedPayloadKey,
} from "./postback";
export {
  DEFAULT_REPLY_TOKEN_TTL_MS,
  ReplyTokenStore,
  replyTokenKey,
} from "./reply-token";
export {
  computeSignature,
  LINE_SIGNATURE_HEADER,
  verifySignature,
} from "./signature";
export {
  decodeThreadId,
  encodeThreadId,
  isDM,
  isLineUserId,
  LINE_USER_ID_PATTERN,
  sourceIdOf,
  threadIdFromSource,
} from "./thread-id";
export type * from "./types";
