# @mintelligence/chat-adapter-line

## 0.3.1

- A bare URL inside text (for example `Edit it here: https://…`) is shown once, on its button, instead of both in the text and on the button. A link with its own label still reads in the text and labels its button. A URL alone on its line is unchanged: it is the tappable text.

## 0.3.0 under the new name

The package moves to M Intelligence's npm scope: `@m-intelligence/chat-adapter-line` is now `@mintelligence/chat-adapter-line`. The first release under the new name is 0.3.0, the same code as `@m-intelligence/chat-adapter-line` 0.3.0. The old package stays on npm, deprecated, with a pointer to the new name. To move, replace the package name in `package.json` and in your imports; nothing else changes.

## 0.3.0

First release on npm.

- Require Node.js 22 or newer. Node 20 reached end of life in April 2026, and its `Intl.Segmenter` breaks Thai words several hundred times slower than Node 22 and later, so splitting a long text could take seconds.

## 0.2.0

### Minor Changes

- Handle every LINE webhook event type. `messageEdited` reaches `onMessageUpdated` (stale out-of-order edits are dropped), `unsend` reaches `onMessageDeleted`, `follow`/`join` reach `onInstalled`, `unfollow`/`leave` reach `onUninstalled`, and `memberJoined` reaches `onMemberJoinedChannel`. Every event — including beacon, accountLink, membership, videoPlayComplete, module, and standby-mode traffic — is available through `adapter.onLineEvent(type, handler)` and `adapter.onAnyLineEvent(handler)`.
- Deduplicate webhook events by `webhookEventId` instead of trusting `isRedelivery`, so a redelivery whose first attempt never ran is still processed and postbacks are never dispatched twice. Webhook-verification probes are ignored.
- Make pushes idempotent: every push, multicast, narrowcast, and broadcast carries an `X-Line-Retry-Key`, 5xx and network failures are retried with the same key, and LINE's `409` counts as success. A reply that fails ambiguously is never re-sent as a push.
- Claim reply tokens atomically in the state adapter, so two serverless instances can never spend the same token.
- Send native LINE messages — text v2 with mentions and LINE emoji, stickers, locations, images, videos, audio, imagemaps, templates, Flex, and coupons — through the portable `linePostable()` PostableObject, which falls back to text on other adapters. Object-literal postables in the shape other LINE adapters accept work through `adapter.postMessage()`.
- Render Markdown with tables, code blocks, or several headings as Flex bubbles (`markdownRendering: "auto"`, the default), and split plain text on paragraph, line, sentence, or Thai word boundaries.
- Render card text Markdown in Flex as styled spans (bold, italic, strikethrough, inline code) instead of literal markers.
- Render every card element as Flex: fields as two-column rows, tables as grids, images, links, dividers, button styles, and up to 40-character button labels. Extra buttons, selects, and radio options become quick replies, and quick replies always move to the last message of a send.
- Send outbound media: attachments with HTTPS URLs go out as image, video, or audio messages, and binary `files` are hosted through the new `uploadFile` option.
- Inbound attachments wait for video/audio transcoding, never send the channel token to externally hosted content, and can be rebuilt with `rehydrateAttachment` after a message is serialized.
- Implement `reply` (LINE quote reply), `markAsRead` (read receipts by token), `getUser`, `openDM`, `fetchChannelInfo` (group name and member count), `postChannelMessage`, `postObject`, `endTyping`, and `getChannelVisibility`.
- Resolve author display names from LINE profiles (cached in state), configurable with `resolveProfiles`.
- Keep the loading indicator up for the whole reply instead of one 20-second animation (`loadingSeconds` configures each request).
- Add `broadcast`, `multicast` (auto-chunked past 500 recipients), `narrowcast` and `getNarrowcastProgress`, rich menu linking and defaults, `getMessageQuota`, `issueLinkToken`, `followerIds`, `memberIds`, `leaveChat`, `validateMessages`, and webhook diagnostics.
- Add `getChannelAccessToken` for rotating tokens, `botUserId`, `sender`, `notificationDisabled`, `pushRetries`, and `eventDedupeTtlMs` options.
- `@All` no longer counts as a bot mention unless `respondToAllMentions` is on.
- Forward message types newer than the adapter to handlers as `[type]` text with the raw payload.
- Add `adapter.callApi()` for Messaging API endpoints the adapter does not wrap, including binary uploads (`rawBody`) such as rich menu images.
- Add a caller-supplied `retryKey` to `sendLineMessages()`, so a send repeated by a retried workflow step or queue job is delivered once.
- Map LINE failures to `LineApiError`, whose `code` follows the shared `AdapterError` taxonomy and which carries LINE's request IDs and error details. A 429 throws `LineRateLimitError`, which extends the shared `AdapterRateLimitError`, so `instanceof AdapterRateLimitError` works across adapters.
- Dispatch inbound messages as `LineMessage`, whose getters expose mentions, emoji, stickers, locations, media metadata, quote and read tokens; `getLineMessageData(message)` reads the same data from serialized or rehydrated messages.
- Give a sticker without sender text up to three of LINE's keywords in its text form (`[Sticker: Bye, Goodbye, See you]`), so a bot can tell what the sticker means.
- Add `adapter.renderLineMessages(postable)`, which returns the LINE messages `postMessage` would send without sending them, so a bot can add quick replies or other LINE-only fields to an answer before `sendLineMessages()`.

### Patch Changes

- Skip Chat SDK hooks the running Chat SDK does not provide instead of failing the webhook with a 503. eve 0.49 bundles Chat SDK 4.34, which has no `processMessageDeleted`, `processMessageUpdated`, `processInstalled` or `processUninstalled`. LINE event handlers still receive the event.
- Normalize `tel:` links written with spaces; keep bare origins as written.
- Lower the default request timeout to 10 seconds, inside a reply token's ~1-minute life.
- Lint with Ultracite (Biome) using the same rules as vercel/chat; CI runs `npm run check`.

- Raise the Flex `altText` limit to LINE's documented 1,500 characters.
- Refuse a blank channel secret, which anyone could sign webhooks with.
- Require `chat` 4.41 or later.

## 0.1.0

- Initial LINE adapter: signed webhooks, state-backed reply tokens with push fallback, Flex cards with quick-reply overflow, postback parking past 300 characters, inbound media, and the loading indicator.
