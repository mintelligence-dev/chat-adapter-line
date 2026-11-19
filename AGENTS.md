# AGENTS.md — `@m-intelligence/chat-adapter-line`

Guidance for coding agents working in this repository.

## Overview

A [Chat SDK](https://chat-sdk.dev) adapter for the LINE Messaging API. It mirrors the layout and conventions of the official `@chat-adapter/*` packages in [vercel/chat](https://github.com/vercel/chat) (`adapter-whatsapp` is the closest precedent) so the code can be reviewed against them. It covers:

- Signed webhook intake for every LINE event type, deduplicated by `webhookEventId`.
- Reply-token-first delivery (tokens live in the Chat SDK state adapter and are claimed atomically) with an idempotent push fallback (`X-Line-Retry-Key`, retries, `409` = success).
- Chat SDK hooks for LINE events: messages, edits, unsend, postbacks, follow/join, unfollow/leave, memberJoined; `onLineEvent` for the rest.
- Native LINE messages (stickers, locations, media, imagemaps, templates, Flex, text v2 mentions and emoji) through a portable `PostableObject`.
- Cards → Flex bubbles, rich Markdown → Flex bubbles, Thai-aware text splitting.
- Media in both directions, quote replies, read receipts, profiles, group info, broadcast/multicast/narrowcast, rich menus, quota, account link.

## Directory layout

```
src/
  index.ts        # LineAdapter + createLineAdapter: intake, rendering choices, delivery wiring
  types.ts        # LINE API typings, hand-written from the OpenAPI spec, and LineAdapterConfig
  api.ts          # fetch wrapper: token resolution, retry keys, request IDs
  errors.ts       # LineApiError + LineRateLimitError (shared AdapterError taxonomy) + predicates
  signature.ts    # x-line-signature verification
  thread-id.ts    # line:{botUserId}:{sourceType}:{sourceId}
  events.ts       # dedupe, edit ordering, onLineEvent registry, Chat SDK event mappers
  delivery.ts     # reply → push, batching, retries, broadcast/multicast/narrowcast
  reply-token.ts  # state-backed single-use reply-token store
  postback.ts     # postback data encode/decode, state parking over 300 chars
  limits.ts       # LINE limits and URL rules shared by cards, rich answers, and native messages
  media.ts        # inbound attachments (rehydratable), transcoding, outbound media
  platform.ts     # profiles (cached), group info, loading, read receipts, rich menus, quota
  format/         # how messages look on LINE
    messages.ts     # native LINE message builders, validation, LineMessagesPostable
    line-message.ts # LineMessage getters + getLineMessageData (typed LINE-native inbound data)
    cards.ts        # card → Flex bubble + quick replies
    markdown.ts     # LineFormatConverter (mdast ↔ LINE plain text)
    rich.ts         # Markdown → Flex bubbles for structured answers
    text.ts         # Thai-aware splitting at LINE's 5,000-character limit
    flex.ts         # Flex building blocks and size limits
  tests/          # every test, one file per module
    contract.test.ts    # @chat-adapter/tests thread-id + self-message contracts
    replay.test.ts      # replays every fixture through handleWebhook
    subclass.test-d.ts  # protected members stay reachable for subclasses
fixtures/
  webhooks/*.json # complete LINE webhook bodies (see sample-messages.md)
```

## Commands

```bash
npm test          # vitest (+ type tests)
npm run check     # Ultracite (Biome) lint/format — `npm run fix` applies safe fixes
npm run typecheck # tsc --noEmit
npm run build     # tsup (ESM + d.ts)
```

## Conventions

- **No `@line/bot-sdk` dependency.** Typings are hand-written in `types.ts` from the official OpenAPI definitions ([messaging-api.yml](https://github.com/line/line-openapi/blob/main/messaging-api.yml), [webhook.yml](https://github.com/line/line-openapi/blob/main/webhook.yml)). Extend `types.ts` rather than pulling the SDK — the official adapters follow the same rule.
- Every HTTP call goes through `api.ts`. A 429 throws `LineRateLimitError` (extends the shared `AdapterRateLimitError`, with `retryAfter` and LINE's request IDs); other non-2xx responses throw `LineApiError`, whose `code` follows the shared taxonomy (`AUTH_FAILED`, `PERMISSION_DENIED`, `NOT_FOUND`, `VALIDATION_ERROR`, `CONFLICT`); transport failures and timeouts throw `NetworkError`; bad input throws `ValidationError`.
- Named exports only. JSDoc on every export. Top-level regex literals. Protected (not private) members on `LineAdapter`, checked by `subclass.test-d.ts`.
- LINE limits and URL rules live in `limits.ts` (and `format/flex.ts`/`media.ts`, which it re-exports); never redefine a limit in another module.
- State keys are namespaced `line:<purpose>:<id>`: `reply-token`, `reply-token-claim`, `event`, `edit`, `msg` (quote/read tokens), `postback`, `profile`.

## Platform constraints worth remembering

- **Reply tokens are single-use and short-lived** (about a minute). They live in the state adapter, never in process memory — a serverless cold start would otherwise turn every reply into a metered push. `take()` claims a token with `setIfNotExists` so two instances cannot spend it twice.
- **Never re-send an ambiguous reply as a push.** A reply that times out may have been delivered; pushing would duplicate it.
- **Pushes carry `X-Line-Retry-Key`.** Retries reuse the key; `409` means LINE already accepted it. Only push, multicast, narrowcast, and broadcast accept the header.
- **No GET handshake.** LINE verifies webhooks by signature only; the console's "Verify" button sends a POST with an empty `events` array, and some probes carry an all-zero reply token.
- **Signature covers the raw body.** Read the request body once as text and use that same string for both verification and parsing.
- **Redelivery.** LINE redelivers events that were not answered with 2xx (when redelivery is on). Dedupe on `webhookEventId` — never drop `isRedelivery` events outright, they may be the only delivery that ran. A transient intake failure (state down) releases the claim and makes the webhook answer `503`; a `ValidationError` is deterministic and is acknowledged with `200`. Token storage (reply, quote, read) is best effort and must never lose the message.
- **Never use a group or room ID as a user.** LINE omits `userId` for some group senders; authors then get an `unknown-…` placeholder, `openDM` accepts only `U` + 32 hex IDs, and `deliver` refuses a 1:1 thread that does not name a user.
- **One channel per adapter.** Chat SDK routes every `line:` thread to the adapter registered as `line`; threads whose `botUserId` differs are refused.
- **`messageEdited` is group-only and may arrive out of order** — the largest `timestamp` wins.
- **No outbound media upload.** Image, video, and audio messages take HTTPS URLs; `uploadFile` hosts binaries. Audio needs a duration, video a preview image.
- **Quick replies show only on the last message** of a send.
- **`thread.post()` only accepts Chat SDK postable shapes.** LINE-native content goes through `linePostable()` (a `PostableObject`); object literals work only through `adapter.postMessage()`.
- **Three source types.** `user`, `group`, and `room`. The loading indicator works only in `user` chats.
- **Postback data is capped at 300 characters.** `postback.ts` inlines what fits and parks the rest in state.
- **Flex limits:** `altText` ≤ 1,500, bubble JSON ≤ 30 KB, carousel ≤ 12 bubbles and 50 KB, action labels ≤ 40 (≤ 20 in quick replies).

## Adding event support

1. Add a fixture to `fixtures/webhooks/` shaped like the schema in [webhook.yml](https://github.com/line/line-openapi/blob/main/webhook.yml).
2. Document it in the table in `sample-messages.md`.
3. Map it in `events.ts` (and `LineAdapter.dispatchToChat` when Chat SDK has a hook), and assert it in `src/tests/replay.test.ts`.

## Not implemented

- Editing or deleting bot messages and reactions — LINE has no API; the adapter throws `NotImplementedError`.
- Modals and slash commands — LINE has no equivalent (LIFF apps are out of scope).
- Rich menu creation and image upload — use the LINE Official Account Manager or the API directly; the adapter links, unlinks, and defaults menus.
