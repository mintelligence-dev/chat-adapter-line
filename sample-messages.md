# Sample webhook payloads

Every file in [`fixtures/webhooks/`](fixtures/webhooks) is a complete LINE
webhook body. [`src/tests/replay.test.ts`](src/tests/replay.test.ts) signs each one and
pushes it through `handleWebhook`, so the parser is checked against the whole
event surface rather than a single hand-written payload.

**These payloads are synthesized from the official schemas**
([webhook.yml](https://github.com/line/line-openapi/blob/main/webhook.yml)),
not captured from production traffic. IDs, tokens, and quote tokens are
placeholders shaped like the real thing. When you add support for a new event
subtype, add a fixture here in the same style and assert its behaviour in
`replay.test.ts`.

## Fixtures

| File | Event | Source |
| --- | --- | --- |
| `account-link-failed.json` | accountLink / failed | user |
| `account-link-ok.json` | accountLink / ok | user |
| `activated.json` | activated (module channel) | user |
| `audio.json` | message / audio | user |
| `batch-mixed.json` | message / text, 2 events | group, user |
| `beacon.json` | beacon / enter | user |
| `bot-resumed.json` | botResumed (module channel) | — |
| `bot-suspended.json` | botSuspended (module channel) | — |
| `deactivated.json` | deactivated (module channel) | user |
| `delivery.json` | delivery (LINE notification message) | — |
| `file.json` | message / file | user |
| `follow-unblocked.json` | follow, `isUnblocked: true` | user |
| `follow.json` | follow | user |
| `image-external.json` | message / image | user |
| `image-set.json` | message / image, 2 images in one `imageSet` | user |
| `image.json` | message / image | user |
| `join-group.json` | join | group |
| `leave-group.json` | leave | group |
| `location.json` | message / location | user |
| `member-joined.json` | memberJoined | group |
| `member-left.json` | memberLeft | group |
| `membership-joined.json` | membership / joined | user |
| `membership-left.json` | membership / left | user |
| `membership-renewed.json` | membership / renewed | user |
| `message-edited-group.json` | messageEdited / text | group |
| `message-edited-out-of-order.json` | messageEdited / text, 2 edits, newest first | group |
| `message-edited.json` | messageEdited / text | group |
| `module-attached.json` | module / attached | — |
| `module-detached.json` | module / detached | — |
| `postback-date.json` | postback, date picker | user |
| `postback-datetime.json` | postback, datetime picker | user |
| `postback-foreign.json` | postback, rich menu payload | user |
| `postback-inline.json` | postback, adapter-encoded payload | user |
| `postback-redelivery.json` | postback, redelivery | user |
| `postback-richmenu-switch.json` | postback, rich menu switch | user |
| `postback-time.json` | postback, time picker | user |
| `redelivery.json` | message / text, redelivery | user |
| `source-without-id.json` | message / text | group |
| `sticker.json` | message / sticker | user |
| `text-dm.json` | message / text | user |
| `text-group-mention-all-and-users.json` | message / text, `@All` plus user mentions | group |
| `text-group-mention-all.json` | message / text | group |
| `text-group-mention.json` | message / text | group |
| `text-quoted.json` | message / text | user |
| `text-room.json` | message / text | room |
| `text-standby.json` | message / text, `mode: standby` | user |
| `text-with-emoji.json` | message / text | user |
| `unfollow.json` | unfollow | user |
| `unsend.json` | unsend | user |
| `verify-dummy-tokens.json` | message / text + sticker, verify-probe reply tokens | user |
| `verify-empty.json` | — (empty batch) | — |
| `video-play-complete.json` | videoPlayComplete | user |
| `video.json` | message / video | user |

## What each group covers

**Text** — `text-dm` (Thai text, 1:1), `text-group-mention` (structured
mention of the bot via `isSelf`), `text-group-mention-all` (`@All`),
`text-group-mention-all-and-users` (`@All` mixed with user mentions),
`text-room` (multi-person chat), `text-with-emoji` (LINE emoji with an
`emojis` index array), `text-quoted` (`quotedMessageId` set).

**Media** — `image` (LINE-hosted), `image-set` (two images sent together,
sharing an `imageSet`), `image-external` (hosted elsewhere, so
`contentProvider.originalContentUrl` is present), `video`, `file` (with
`fileName` and `fileSize`), `audio` (with `duration`). All become lazy,
rehydratable attachments; the binary is only fetched when a handler asks,
and video/audio wait for LINE's transcoding first.

**Other message types** — `location` (lat/long plus title and address),
`sticker` (with `keywords` and a `text` alias).

**Postbacks** — `postback-inline` (payload this adapter encoded),
`postback-foreign` (a rich-menu payload it did not, which passes through),
`postback-date`, `postback-time`, `postback-datetime` (picker results in
`params`), `postback-richmenu-switch` (rich menu alias switch result),
`postback-redelivery` (a redelivered click, deduplicated by
`webhookEventId`).

**Lifecycle → Chat SDK hooks** — `follow` and `follow-unblocked`
(`onInstalled`), `unfollow` (`onUninstalled`), `join-group`
(`onInstalled`), `leave-group` (`onUninstalled`), `member-joined`
(`onMemberJoinedChannel`), `unsend` (`onMessageDeleted`),
`message-edited` / `message-edited-group` (`onMessageUpdated`),
`message-edited-out-of-order` (the older edit arrives last and is dropped).
`member-left` reaches `onLineEvent` only — Chat SDK has no hook for it.

**LINE-only events** (reach `onLineEvent`) — `beacon`,
`account-link-ok`, `account-link-failed`, `membership-joined`,
`membership-left`, `membership-renewed`, `video-play-complete`,
`module-attached`, `module-detached`, `activated`, `deactivated`,
`bot-suspended`, `bot-resumed`, `delivery`.

**Edge cases** — `redelivery` (`deliveryContext.isRedelivery: true`, which
LINE sends after a non-2xx response; processed when the first attempt never
ran), `batch-mixed` (two events across two threads in one request),
`text-standby` (another channel holds chat control: visible to
`onLineEvent`, never dispatched to Chat SDK), `verify-empty` (what the LINE
Developers Console sends when you press *Verify* — an empty `events`
array), `verify-dummy-tokens` (probe events carrying all-zero / all-`f`
reply tokens, which are ignored), `source-without-id` (a group source with
no `groupId`, which must be skipped rather than crash the batch).

## Sample responses

`POST /v2/bot/message/reply` and `POST /v2/bot/message/push` both answer:

```json
{
  "sentMessages": [
    { "id": "461230966842064897", "quoteToken": "IStG5h1Tz7b..." }
  ]
}
```

`POST /v2/bot/chat/loading/start` answers `202` with an empty body.

`GET /v2/bot/profile/{userId}`:

```json
{
  "userId": "U80696558e1aa831182e6f5fa1b1b1111",
  "displayName": "Sample User",
  "pictureUrl": "https://profile.line-scdn.net/placeholder",
  "language": "th"
}
```

`GET /v2/bot/group/{groupId}/summary`:

```json
{
  "groupId": "Ca56f94637cc4347f13c68ea2f1b1b111",
  "groupName": "M Intelligence — Support",
  "pictureUrl": "https://profile.line-scdn.net/placeholder"
}
```

A spent reply token comes back as `400`:

```json
{ "message": "Invalid reply token" }
```

The adapter detects that exact message and retries the send as a push.
