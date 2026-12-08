# @mintelligence/chat-adapter-line

> The LINE adapter for Vercel Chat SDK: lets a bot built with Chat SDK or eve talk on LINE.

[![npm](https://img.shields.io/npm/v/@mintelligence/chat-adapter-line?logo=npm)](https://www.npmjs.com/package/@mintelligence/chat-adapter-line)
[![CI](https://github.com/mintelligence-dev/chat-adapter-line/actions/workflows/ci.yml/badge.svg)](https://github.com/mintelligence-dev/chat-adapter-line/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Chat SDK](https://img.shields.io/badge/Chat%20SDK-%E2%89%A54.41-black?logo=vercel)](https://chat-sdk.dev)
[![LINE](https://img.shields.io/badge/LINE-Messaging%20API-06C755?logo=line&logoColor=white)](https://developers.line.biz/en/docs/messaging-api/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org)

> Renamed: this package was `@m-intelligence/chat-adapter-line`. See the [changelog](CHANGELOG.md).

**English** · [ภาษาไทย](README.th.md)

> A library, not an app, so there is no Deploy button. [eve-line-sales-extension](https://github.com/mintelligence-dev/eve-line-sales-extension) is a bot built on it, packaged as an eve extension.

## What it does

1. **Handles every LINE webhook event.** Signatures are verified every time, events go to the matching Chat SDK hook (`onDirectMessage`, `onAction`, …), and the ones Chat SDK has no hook for reach `onLineEvent`.
2. **Replies first.** Reply tokens are kept in the Chat SDK state, so answers go out as free replies even from a different function. When the token has expired it falls back to a push that can be retried without delivering twice.
3. **Renders Chat SDK cards as Flex Messages.** Buttons past the fourth, and every select or radio option, become quick replies.
4. **Makes Markdown readable on LINE.** Short answers stay plain text; answers with tables, code or several headings become Flex cards; text over 5,000 characters is split without cutting a Thai word in half.
5. **Sends every LINE message type:** stickers, locations, images, video, audio, imagemaps, templates, Flex, coupons, and text with mentions or LINE emoji, through `linePostable()`, which falls back to text on other platforms.
6. **Exposes LINE-only features:** quote replies, read receipts, the loading animation, profiles and group info, broadcast / multicast / narrowcast, rich menus, and quota.
7. **No `@line/bot-sdk` dependency.** Typings are hand-written from LINE's OpenAPI definitions, in the layout of the official `@chat-adapter/*` packages.

## Correctness and safety

| Rule | How it is enforced |
|---|---|
| Forged webhooks are rejected | `x-line-signature` is checked with the channel secret before anything else (`src/signature.ts`). |
| An event is never processed twice | Deduplicated by `webhookEventId` in state, including postbacks, which Chat SDK does not dedupe (`src/events.ts`). |
| A reply token is never spent twice | Stored in state and claimed atomically, so two functions can't use the same token (`src/reply-token.ts`). |
| A push is never delivered twice | Every push carries an `X-Line-Retry-Key`, retries reuse it, and LINE's `409` counts as success. A reply that fails ambiguously is not re-sent as a push (`src/delivery.ts`). |
| Malformed messages never leave | LINE's documented limits are checked before sending, naming the offending property (`src/limits.ts`, `src/format/messages.ts`). |
| Nothing goes to the wrong channel or room | Thread IDs carry the bot's user ID, so another channel's thread is refused. A 1:1 thread that doesn't name a user is refused, so private content can't land in a group. |
| Large files can't stall a function | Size (100 MiB by default) and time (120 s) limits on downloads; files LINE reports as too large are refused before any request. |

## Installing

Requires **Node.js 22+** and `chat` 4.41+.

```bash
npm i @mintelligence/chat-adapter-line chat
```

For unreleased changes on `main`, install from GitHub instead (the prepare script builds on install): `npm i github:mintelligence-dev/chat-adapter-line chat`

## Usage

**With Chat SDK**

```typescript
import { Chat } from "chat";
import { createRedisState } from "@chat-adapter/state-redis";
import { createLineAdapter } from "@mintelligence/chat-adapter-line";

export const bot = new Chat({
  userName: "mybot",
  adapters: { line: createLineAdapter() },
  // Reply tokens, quote tokens, and dedupe markers live here; on serverless use a shared store.
  state: createRedisState({ url: process.env.REDIS_URL }),
});

bot.onDirectMessage(async (thread, message) => {
  await thread.startTyping();
  await thread.post({ markdown: `Hi ${message.author.fullName}!` });
});
```

```typescript title="app/api/webhooks/line/route.ts"
import { after } from "next/server";
import { bot } from "@/lib/bot";

export async function POST(request: Request): Promise<Response> {
  return bot.webhooks.line(request, { waitUntil: (task) => after(() => task) });
}
```

**With eve:** pass the adapter to `chatSdkChannel`, and eve serves the webhook at `/eve/v1/line`.

```typescript title="agent/channels/line.ts"
import { createRedisState } from "@chat-adapter/state-redis";
import { createLineAdapter } from "@mintelligence/chat-adapter-line";
import { chatSdkChannel } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  adapters: { line: createLineAdapter() },
  state: createRedisState({ url: process.env.REDIS_URL }),
  streaming: false, // LINE can't edit messages, so each answer is sent once
  userName: "mybot",
});

bot.onDirectMessage(async (thread, message) => {
  await thread.subscribe();
  await send(message.text, { thread });
});

export default channel;
```

Then set the Webhook URL in the [LINE Developers Console](https://developers.line.biz/console/) and turn on **Use webhook**. LINE only sends `POST`; there is no verification handshake to answer.

## Configuration

`createLineAdapter()` reads `LINE_CHANNEL_ACCESS_TOKEN` and `LINE_CHANNEL_SECRET` from the environment when no config is passed.

| Option | Env fallback | Description |
|---|---|---|
| `channelAccessToken` | `LINE_CHANNEL_ACCESS_TOKEN` | Channel access token, used as the API bearer token. |
| `getChannelAccessToken` | — | Async token provider for rotating or short-lived tokens. Wins over `channelAccessToken`. |
| `channelSecret` | `LINE_CHANNEL_SECRET` | Verifies `x-line-signature`. Must not be blank. |
| `botUserId` | `LINE_BOT_USER_ID` | The bot's user ID. Fetched from `/v2/bot/info` at startup when omitted. |
| `userName` | `LINE_BOT_USERNAME` | Bot display name used by Chat SDK. Defaults to `line-bot`. |
| `markdownRendering` | — | `auto` (default), `flex`, or `text`. |
| `uploadFile` | — | Hosts outbound binaries so `files` can be sent (LINE has no upload endpoint). |
| `resolveProfiles` | — | Look up author display names (cached in state). Defaults to `true`. |
| `respondToAllMentions` | — | Treat `@All` in a group as a mention of the bot. Defaults to `false`. |
| `loadingSeconds` | — | Loading-indicator duration per request, 5–60. Defaults to `20`. |
| `sender` | — | Default `{ name, iconUrl }` shown on every outbound message. |
| `notificationDisabled` | — | Send pushes silently. Defaults to `false`. |
| `pushRetries` | — | Retries for pushes that hit a 5xx or network error. Defaults to `2`. |
| `replyTokenTtlMs` | — | How long a reply token stays usable. Defaults to `55000`. |
| `eventDedupeTtlMs` | — | How long processed webhook event IDs are remembered. Defaults to 24 h. |
| `requestTimeoutMs` | — | Deadline for each Messaging API request. Defaults to 10 s. |
| `maxDownloadBytes`, `downloadTimeoutMs` | — | Largest inbound download and its deadline (100 MiB, 120 s). |
| `apiUrl`, `blobApiUrl` | — | API base URLs, for proxies and tests. |
| `logger` | — | Custom Chat SDK logger. |

## Delivery and cost

LINE has two ways to send a message, and they are not equivalent:

- **Reply** uses the `replyToken` that arrives with an event. It is single-use, valid for about a minute, and **does not** count against the quota.
- **Push** can be sent at any time and **is** metered; a push to a group counts once per member.

Handlers often post after the webhook has returned, in another function, so the adapter keeps each thread's reply token in state and claims it before use. `postMessage` replies when a token is available and pushes otherwise. When your own code may run a send twice (a retried workflow step or queue job), pass a stable key:

```typescript
await line.sendLineMessages(threadId, messages, { retryKey: stepUuid });
```

## Events

| LINE event | Chat SDK |
|---|---|
| `message` | `onDirectMessage`, `onNewMention`, `onSubscribedMessage`, … |
| `messageEdited` (groups) | `onMessageUpdated`; out-of-order edits are dropped, newest wins |
| `unsend` | `onMessageDeleted` |
| `postback` | `onAction` |
| `follow`, `join` | `onInstalled` |
| `unfollow`, `leave` | `onUninstalled` |
| `memberJoined` | `onMemberJoinedChannel` (one call per member) |
| everything else | `adapter.onLineEvent(type, handler)` |

A Chat SDK runtime older than 4.41 has no `onMessageUpdated`, `onMessageDeleted`, `onInstalled` or `onUninstalled` (eve 0.49 bundles Chat SDK 4.34). The adapter then skips those hooks rather than failing the webhook, and the events still reach `onLineEvent`.

```typescript
const line = bot.getAdapter("line");

line.onLineEvent("join", async (event, { threadId }) => {
  if (threadId) await bot.thread(threadId).post("Hello, everyone!");
});
```

If an event can't be handed off because the state store is down, the webhook answers `503` after the rest of the batch, so LINE redelivers it when [webhook redelivery](https://developers.line.biz/en/docs/messaging-api/receiving-messages/#webhook-redelivery) is on.

## Typed inbound data

Inbound messages are `LineMessage` instances whose getters read LINE-native data: `mentions`, `mentionsBot`, `mentionsAll`, `emojis`, `sticker`, `location`, `media`, `quoteToken`, `quotedMessageId`, and `markAsReadToken`. A message that came back from a queue or workflow is a plain `Message`; use `getLineMessageData(message)` there.

## Native messages, cards, and Markdown

```typescript
import { lineLocation, linePostable, lineSticker } from "@mintelligence/chat-adapter-line";

await thread.post(
  linePostable(
    [lineSticker("446", "1988"), lineLocation({ title: "Office", address: "Bangkok", latitude: 13.75, longitude: 100.5 })],
    { fallbackText: "See you at the office!" }
  )
);
```

- **Builders validate LINE's limits before sending.** Through `thread.post()`, wrap them in `linePostable()`, since Chat SDK only accepts its own postable shapes; `adapter.sendLineMessages()` takes LINE message objects directly.
- **A Chat SDK card** becomes one Flex bubble: `imageUrl` is the hero, fields are two-column rows, tables are grids, buttons sit in the footer.
- **Postbacks over 300 characters** are parked in state for 7 days behind a short key, so a tap always resolves to the original action ID and value. Postbacks the adapter didn't create (rich menus, LIFF) pass through raw.
- **Markdown (`auto`):** casual answers stay plain text; tables, code or several headings become Flex. Flex bubbles can't be long-pressed to copy, so use `markdownRendering: "text"` when users need to copy code or numbers.
- **Inbound media** (image, video, audio, file) downloads on `fetchData()`, waiting for LINE to finish transcoding. **Outbound media** needs an HTTPS URL; for raw `files`, set `uploadFile` (e.g. to Vercel Blob).

## Platform features

| Capability | API |
|---|---|
| Quote reply | `thread.reply(message, …)` / `adapter.reply(threadId, messageId, …)` |
| Read receipts | `thread.markAsRead()` / `adapter.markAsRead(threadId, messageId)` |
| Loading animation | `thread.startTyping()`, refreshed until the reply is sent (1:1 chats only) |
| Users | `adapter.getUser(userId)`, `adapter.openDM(userId)` |
| Conversations | `adapter.fetchThread()`, `adapter.fetchChannelInfo()` (group name, member count), `adapter.leaveChat(threadId)` |
| Broadcast | `adapter.broadcast()`, `adapter.multicast()` (auto-chunked past 500 users), `adapter.narrowcast()` + `getNarrowcastProgress()` |
| Rich menus | `adapter.linkRichMenu()`, `unlinkRichMenu()`, `getUserRichMenuId()`, bulk link/unlink, default rich menu |
| Account link | `adapter.issueLinkToken(userId)` |
| Quota | `adapter.getMessageQuota()` |
| Validation | `adapter.validateMessages(kind, messages)`, LINE's own validator; nothing is sent |
| Quick replies on answers | `adapter.renderLineMessages(postable)` returns what `postMessage` would send; add chips with `withQuickReplies()` and send with `adapter.sendLineMessages()` |
| Anything else | `adapter.callApi(path, init)` with the adapter's credentials, timeouts, and error mapping; `rawBody` for binary uploads such as rich menu images |
| Followers | `for await (const id of adapter.followerIds())` |

## Thread IDs and errors

```text
line:{botUserId}:{sourceType}:{sourceId}
```

`botUserId` is the webhook's `destination`, so threads of different LINE channels never collide; run one `Chat` instance per LINE channel. `sourceType` is `user`, `group`, or `room`, and `isDM()` is true only for `user`.

LINE failures throw `LineApiError` with a shared `AdapterError` code and LINE's request ID. A `429` throws `LineRateLimitError`, which extends Chat SDK's `AdapterRateLimitError`, with `retryAfter` set when LINE sends `Retry-After`.

## Platform limits

| Capability | Status |
|---|---|
| Unsend | Reaches `onMessageDeleted` and drops the message's stored tokens. Chat SDK's persisted history has no delete API, so the text stays there until it expires; purge your own stores in the handler. |
| Edit / delete bot messages, reactions | Not supported by LINE; the adapter throws `NotImplementedError`. |
| Message history | Not exposed by LINE; use Chat SDK's `persistThreadHistory`. |
| Loading animation | 1:1 chats only. |
| Streaming | LINE can't edit messages, so each answer is sent once at the end. |

## Development

```bash
npm install
npm test          # vitest, 1,589 tests: Chat SDK contract tests, a real-Chat integration suite, and a replay of every fixture
npm run check     # Ultracite (Biome) lint + format, the same setup as vercel/chat; npm run fix applies safe fixes
npm run typecheck
npm run build     # tsup (ESM + d.ts)
```

```
src/
  index.ts        LineAdapter + createLineAdapter
  types.ts        LINE API typings (from the OpenAPI spec) and LineAdapterConfig
  api.ts          HTTP wrapper: tokens, retry keys, request IDs
  errors.ts       LineApiError, LineRateLimitError
  signature.ts    x-line-signature verification
  thread-id.ts    line:{botUserId}:{sourceType}:{sourceId}
  events.ts       dedupe, edit ordering, onLineEvent, Chat SDK event mappers
  delivery.ts     reply → push, batching, retries, broadcast/multicast/narrowcast
  reply-token.ts  single-use reply-token store
  postback.ts     postback encode/decode, parked in state past 300 characters
  limits.ts       LINE limits shared by every module
  media.ts        inbound and outbound media
  platform.ts     profiles, groups, loading, read receipts, rich menus, quota
  format/         how messages look on LINE: messages, line-message, cards, markdown, rich, text, flex
  tests/          every test, one file per module
fixtures/webhooks/  a LINE webhook body for every event type (documented in sample-messages.md)
```

Conventions are in [AGENTS.md](AGENTS.md) and the release history in [CHANGELOG.md](CHANGELOG.md).

## Contributing

Issues and pull requests are welcome. Make sure `npm test`, `npm run check` and `npm run typecheck` pass before opening a PR. A new event needs a fixture in `fixtures/webhooks/`, a row in `sample-messages.md`, and a test in `src/tests/replay.test.ts`. Never commit tokens or secrets. See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules, the [Code of Conduct](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## License

Released under the [MIT License](LICENSE). Copyright © 2026 M Intelligence. Written by [Nattawut Tanthai](https://github.com/NattawutTanthai).
