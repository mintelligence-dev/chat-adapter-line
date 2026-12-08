# @mintelligence/chat-adapter-line

> ตัวเชื่อม LINE Messaging API เข้ากับ Vercel Chat SDK ให้บอทที่เขียนด้วย Chat SDK หรือ eve คุยใน LINE ได้

[![npm](https://img.shields.io/npm/v/@mintelligence/chat-adapter-line?logo=npm)](https://www.npmjs.com/package/@mintelligence/chat-adapter-line)
[![CI](https://github.com/mintelligence-dev/chat-adapter-line/actions/workflows/ci.yml/badge.svg)](https://github.com/mintelligence-dev/chat-adapter-line/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Chat SDK](https://img.shields.io/badge/Chat%20SDK-%E2%89%A54.41-black?logo=vercel)](https://chat-sdk.dev)
[![LINE](https://img.shields.io/badge/LINE-Messaging%20API-06C755?logo=line&logoColor=white)](https://developers.line.biz/en/docs/messaging-api/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org)

> เปลี่ยนชื่อแล้ว: เดิมแพ็กเกจนี้ชื่อ `@m-intelligence/chat-adapter-line` ดู[บันทึกการเปลี่ยนแปลง](CHANGELOG.md)

[English](README.md) · **ภาษาไทย**

> เป็นไลบรารี ไม่ใช่แอป จึงไม่มีปุ่ม Deploy ดูตัวอย่างบอทที่ใช้งานจริงได้ที่ [eve-line-sales-extension](https://github.com/mintelligence-dev/eve-line-sales-extension) (บอทขายของ M Intelligence ที่ทำเป็น eve extension)

## ทำอะไรได้

1. **รับ webhook ของ LINE ครบทุกแบบ** ตรวจลายเซ็นทุกครั้ง ส่ง event เข้า hook ของ Chat SDK ที่ตรงกัน (`onDirectMessage`, `onAction` ฯลฯ) และ event ที่ Chat SDK ไม่มี hook ก็รับได้ผ่าน `onLineEvent`
2. **ตอบด้วย reply ก่อนเสมอ** เก็บ reply token ไว้ใน state ของ Chat SDK จึงตอบแบบไม่เสียโควตาได้แม้ตอบจาก function คนละตัว ถ้า token หมดอายุค่อยส่งแบบ push ซึ่ง retry ได้โดยไม่ส่งซ้ำ
3. **แปลงการ์ดของ Chat SDK เป็น Flex Message** ปุ่มที่เกิน 4 ปุ่ม และตัวเลือกของ select หรือ radio ไปเป็นปุ่มลัด (quick reply)
4. **แปลง Markdown ให้อ่านง่ายใน LINE** คำตอบสั้นเป็นข้อความธรรมดา คำตอบที่มีตาราง โค้ด หรือหลายหัวข้อเป็นการ์ด Flex และตัดข้อความยาวเกิน 5,000 ตัวอักษรโดยไม่ตัดกลางคำภาษาไทย
5. **ส่งข้อความแบบ LINE ได้ทุกชนิด** สติกเกอร์ ตำแหน่ง รูป วิดีโอ เสียง imagemap template Flex คูปอง และข้อความที่ mention คนหรือมีอีโมจิของ LINE ผ่าน `linePostable()` ถ้าใช้กับแพลตฟอร์มอื่นจะส่งเป็นข้อความสำรองแทน
6. **ใช้ความสามารถเฉพาะของ LINE** ตอบแบบอ้างข้อความ อ่านแล้ว จุดโหลด ข้อมูลโปรไฟล์และกลุ่ม broadcast / multicast / narrowcast rich menu และเช็คโควตา
7. **ไม่พึ่ง `@line/bot-sdk`** type ทั้งหมดเขียนจาก OpenAPI ของ LINE และใช้รูปแบบเดียวกับ adapter ทางการของ Chat SDK (`@chat-adapter/*`)

## หลักความถูกต้องและความปลอดภัย

| กฎ | บังคับใช้อย่างไร |
|---|---|
| webhook ปลอมไม่ได้ | ตรวจ `x-line-signature` ด้วย channel secret ก่อนทำอะไรทุกครั้ง (`src/signature.ts`) |
| event เดียวไม่ถูกประมวลผลซ้ำ | กันซ้ำด้วย `webhookEventId` ใน state รวมถึง postback ที่ Chat SDK ไม่กันซ้ำให้ (`src/events.ts`) |
| reply token ไม่ถูกใช้ซ้ำ | เก็บใน state และจองแบบ atomic ก่อนใช้ function สองตัวจึงใช้ token เดียวกันไม่ได้ (`src/reply-token.ts`) |
| push ไม่ส่งซ้ำ | ทุก push มี `X-Line-Retry-Key` retry ด้วย key เดิม และนับ `409` ของ LINE ว่าสำเร็จ · reply ที่ล้มแบบไม่รู้ผลจะไม่ถูกส่งซ้ำเป็น push (`src/delivery.ts`) |
| ข้อความผิดรูปแบบไม่ถูกส่งออกไป | ตรวจข้อจำกัดของ LINE ก่อนส่ง และบอกชื่อ property ที่ผิด (`src/limits.ts`, `src/format/messages.ts`) |
| ไม่ส่งผิด channel หรือผิดห้อง | thread ID มี bot user ID อยู่ด้วย thread ของ channel อื่นถูกปฏิเสธ · thread แบบ 1:1 ที่ไม่ใช่ user ID ถูกปฏิเสธ จึงไม่ส่งข้อความส่วนตัวเข้ากลุ่ม |
| ไฟล์ใหญ่ไม่ทำ function ค้าง | จำกัดขนาด (ค่าเริ่มต้น 100 MiB) และเวลาดาวน์โหลด (120 วินาที) ไฟล์ที่ LINE แจ้งว่าใหญ่เกินถูกปฏิเสธก่อนดาวน์โหลด |

## ติดตั้ง

ต้องใช้ **Node.js 22 ขึ้นไป** และ `chat` เวอร์ชัน 4.41 ขึ้นไป

```bash
npm i @mintelligence/chat-adapter-line chat
```

ถ้าต้องการโค้ดล่าสุดที่ยังไม่ออก release ให้ติดตั้งจาก GitHub (script prepare จะ build ให้ตอนติดตั้ง): `npm i github:mintelligence-dev/chat-adapter-line chat`

## เริ่มใช้งาน

**กับ Chat SDK**

```typescript
import { Chat } from "chat";
import { createRedisState } from "@chat-adapter/state-redis";
import { createLineAdapter } from "@mintelligence/chat-adapter-line";

export const bot = new Chat({
  userName: "mybot",
  adapters: { line: createLineAdapter() },
  // reply token, quote token และเครื่องหมายกันซ้ำเก็บที่นี่ บน serverless ต้องใช้ store ที่แชร์กันได้
  state: createRedisState({ url: process.env.REDIS_URL }),
});

bot.onDirectMessage(async (thread, message) => {
  await thread.startTyping();
  await thread.post({ markdown: `สวัสดีครับคุณ ${message.author.fullName}` });
});
```

```typescript title="app/api/webhooks/line/route.ts"
import { after } from "next/server";
import { bot } from "@/lib/bot";

export async function POST(request: Request): Promise<Response> {
  return bot.webhooks.line(request, { waitUntil: (task) => after(() => task) });
}
```

**กับ eve** ส่ง adapter เข้า `chatSdkChannel` แล้ว eve สร้าง webhook ที่ `/eve/v1/line` ให้

```typescript title="agent/channels/line.ts"
import { createRedisState } from "@chat-adapter/state-redis";
import { createLineAdapter } from "@mintelligence/chat-adapter-line";
import { chatSdkChannel } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  adapters: { line: createLineAdapter() },
  state: createRedisState({ url: process.env.REDIS_URL }),
  streaming: false, // LINE แก้ข้อความไม่ได้ จึงส่งคำตอบครั้งเดียว
  userName: "mybot",
});

bot.onDirectMessage(async (thread, message) => {
  await thread.subscribe();
  await send(message.text, { thread });
});

export default channel;
```

แล้วตั้ง Webhook URL ใน [LINE Developers Console](https://developers.line.biz/console/) และเปิด **Use webhook** · LINE ส่งแค่ `POST` ไม่มีขั้นยืนยัน webhook ให้ตอบ

## ตั้งค่า

`createLineAdapter()` อ่าน `LINE_CHANNEL_ACCESS_TOKEN` และ `LINE_CHANNEL_SECRET` จาก environment เองถ้าไม่ส่งค่ามา

| Option | Env สำรอง | ใช้ทำอะไร |
|---|---|---|
| `channelAccessToken` | `LINE_CHANNEL_ACCESS_TOKEN` | token เรียก Messaging API |
| `getChannelAccessToken` | — | ฟังก์ชันคืน token สำหรับ token ที่หมุนหรืออายุสั้น ใช้แทน `channelAccessToken` |
| `channelSecret` | `LINE_CHANNEL_SECRET` | ใช้ตรวจ `x-line-signature` ห้ามว่าง |
| `botUserId` | `LINE_BOT_USER_ID` | user ID ของบอท ถ้าไม่ใส่ ดึงจาก `/v2/bot/info` ตอนเริ่ม |
| `userName` | `LINE_BOT_USERNAME` | ชื่อบอทใน Chat SDK (ค่าเริ่มต้น `line-bot`) |
| `markdownRendering` | — | `auto` (ค่าเริ่มต้น), `flex` หรือ `text` |
| `uploadFile` | — | อัปโหลดไฟล์ไปที่ที่มี URL เพื่อส่ง `files` (LINE ไม่มี endpoint อัปโหลด) |
| `resolveProfiles` | — | ดึงชื่อผู้ส่ง (เก็บ cache ใน state) ค่าเริ่มต้น `true` |
| `respondToAllMentions` | — | นับ `@All` ในกลุ่มว่า mention บอท ค่าเริ่มต้น `false` |
| `loadingSeconds` | — | ระยะเวลาจุดโหลดต่อครั้ง 5–60 วินาที (ค่าเริ่มต้น 20) |
| `sender` | — | `{ name, iconUrl }` ที่แสดงกับทุกข้อความขาออก |
| `notificationDisabled` | — | ส่ง push แบบไม่แจ้งเตือน ค่าเริ่มต้น `false` |
| `pushRetries` | — | จำนวนครั้งที่ retry push เมื่อเจอ 5xx หรือเครือข่ายล้ม (ค่าเริ่มต้น 2) |
| `replyTokenTtlMs` | — | อายุ reply token (ค่าเริ่มต้น 55,000 ms) |
| `eventDedupeTtlMs` | — | จำ event ที่ทำไปแล้วนานเท่าไร (ค่าเริ่มต้น 24 ชม.) |
| `requestTimeoutMs` | — | เวลารอ Messaging API ต่อครั้ง (ค่าเริ่มต้น 10 วินาที) |
| `maxDownloadBytes`, `downloadTimeoutMs` | — | ขนาดและเวลาดาวน์โหลดไฟล์ขาเข้าสูงสุด (100 MiB, 120 วินาที) |
| `apiUrl`, `blobApiUrl` | — | URL ของ API สำหรับ proxy และเทสต์ |
| `logger` | — | logger ของ Chat SDK |

## การส่งข้อความและค่าใช้จ่าย

LINE ส่งข้อความได้ 2 แบบที่ไม่เท่ากัน:

- **Reply** ใช้ `replyToken` ที่มากับ event ใช้ได้ครั้งเดียว ภายในราว 1 นาที และ**ไม่นับโควตา**
- **Push** ส่งเมื่อไหร่ก็ได้ แต่**นับโควตา** และ push เข้ากลุ่มนับตามจำนวนสมาชิก

handler มักตอบหลัง webhook จบไปแล้ว และอาจอยู่คนละ function adapter จึงเก็บ reply token ไว้ใน state แล้วจองก่อนใช้ `postMessage` ตอบด้วย reply ถ้ามี token และใช้ push ถ้าไม่มี · ถ้าโค้ดของคุณเองอาจส่งซ้ำ (เช่น workflow step ที่ retry) ให้ส่ง key ที่คงที่:

```typescript
await line.sendLineMessages(threadId, messages, { retryKey: stepUuid });
```

## Events

| event ของ LINE | Chat SDK |
|---|---|
| `message` | `onDirectMessage`, `onNewMention`, `onSubscribedMessage`, … |
| `messageEdited` (กลุ่ม) | `onMessageUpdated` ทิ้งการแก้ที่มาไม่เรียงลำดับ ฉบับใหม่สุดชนะ |
| `unsend` | `onMessageDeleted` |
| `postback` | `onAction` |
| `follow`, `join` | `onInstalled` |
| `unfollow`, `leave` | `onUninstalled` |
| `memberJoined` | `onMemberJoinedChannel` (เรียกครั้งละสมาชิก) |
| อื่นๆ ทั้งหมด | `adapter.onLineEvent(type, handler)` |

Chat SDK ที่เก่ากว่า 4.41 ไม่มี `onMessageUpdated`, `onMessageDeleted`, `onInstalled`, `onUninstalled` (eve 0.49 ใช้ Chat SDK 4.34 อยู่ข้างใน) adapter จะข้าม hook เหล่านี้แทนที่จะทำให้ webhook ล้ม และ event ยังเข้า `onLineEvent` ได้

```typescript
const line = bot.getAdapter("line");

line.onLineEvent("join", async (event, { threadId }) => {
  if (threadId) await bot.thread(threadId).post("สวัสดีทุกคนครับ");
});
```

ถ้า state ล่มจนส่งต่อ event ไม่ได้ webhook จะตอบ `503` หลังทำ event อื่นในชุดเสร็จ เพื่อให้ LINE ส่งมาใหม่เมื่อเปิด [webhook redelivery](https://developers.line.biz/en/docs/messaging-api/receiving-messages/#webhook-redelivery) ไว้

## ข้อความขาเข้าแบบมี type

ข้อความขาเข้าเป็น `LineMessage` อ่านข้อมูลของ LINE ได้ตรงๆ: `mentions`, `mentionsBot`, `mentionsAll`, `emojis`, `sticker`, `location`, `media`, `quoteToken`, `quotedMessageId`, `markAsReadToken` · ข้อความที่ผ่าน queue หรือ workflow มาแล้วใช้ `getLineMessageData(message)` แทน

## ข้อความแบบ LINE การ์ด และ Markdown

```typescript
import { lineLocation, linePostable, lineSticker } from "@mintelligence/chat-adapter-line";

await thread.post(
  linePostable(
    [lineSticker("446", "1988"), lineLocation({ title: "ออฟฟิศ", address: "กรุงเทพฯ", latitude: 13.75, longitude: 100.5 })],
    { fallbackText: "เจอกันที่ออฟฟิศครับ" }
  )
);
```

- **builder ตรวจข้อจำกัดของ LINE ก่อนส่ง** · ผ่าน `thread.post()` ต้องห่อด้วย `linePostable()` เพราะ Chat SDK รับเฉพาะรูปแบบของตัวเอง ส่วน `adapter.sendLineMessages()` รับข้อความ LINE ตรงๆ
- **การ์ดของ Chat SDK** เป็น Flex bubble 1 อัน: `imageUrl` เป็นรูปหัวการ์ด field เป็นแถว 2 คอลัมน์ ตารางเป็นตาราง ปุ่มอยู่ด้านล่าง
- **postback เกิน 300 ตัวอักษร** ถูกเก็บใน state 7 วันแล้วอ้างด้วย key สั้นๆ กดแล้วได้ action ID และค่าเดิมกลับมาเสมอ · postback ที่ adapter ไม่ได้สร้าง (rich menu, LIFF) ส่งผ่านมาเป็นข้อความดิบ
- **Markdown (`auto`)** คำตอบทั่วไปเป็นข้อความธรรมดา คำตอบที่มีตาราง โค้ด หรือหลายหัวข้อเป็นการ์ด Flex · การ์ด Flex กดค้างคัดลอกไม่ได้ ถ้าผู้ใช้ต้องคัดลอกโค้ดหรือตัวเลข ตั้ง `markdownRendering: "text"`
- **ไฟล์ขาเข้า** (รูป วิดีโอ เสียง ไฟล์) โหลดเมื่อเรียก `fetchData()` และรอ LINE แปลงไฟล์เสร็จก่อน · **ไฟล์ขาออก** ต้องมี HTTPS URL ถ้าเป็นไฟล์ดิบให้ตั้ง `uploadFile` (เช่นอัปโหลดขึ้น Vercel Blob)

## ความสามารถอื่นของ LINE

| ความสามารถ | API |
|---|---|
| ตอบแบบอ้างข้อความ | `thread.reply(message, …)` / `adapter.reply(threadId, messageId, …)` |
| อ่านแล้ว | `thread.markAsRead()` / `adapter.markAsRead(threadId, messageId)` |
| จุดโหลด | `thread.startTyping()` ต่ออายุให้จนกว่าจะตอบ (เฉพาะแชต 1:1) |
| ผู้ใช้ | `adapter.getUser(userId)`, `adapter.openDM(userId)` |
| ห้องแชต | `adapter.fetchThread()`, `adapter.fetchChannelInfo()` (ชื่อกลุ่ม จำนวนสมาชิก), `adapter.leaveChat(threadId)` |
| ส่งหลายคน | `adapter.broadcast()`, `adapter.multicast()` (แบ่งชุดเองเมื่อเกิน 500 คน), `adapter.narrowcast()` + `getNarrowcastProgress()` |
| Rich menu | `adapter.linkRichMenu()`, `unlinkRichMenu()`, `getUserRichMenuId()`, ผูกหรือยกเลิกทีละหลายคน, rich menu เริ่มต้น |
| Account link | `adapter.issueLinkToken(userId)` |
| โควตา | `adapter.getMessageQuota()` |
| ตรวจข้อความ | `adapter.validateMessages(kind, messages)` ใช้ตัวตรวจของ LINE เอง ไม่ส่งข้อความ |
| ปุ่มลัดใต้คำตอบ | `adapter.renderLineMessages(postable)` คืนสิ่งที่ `postMessage` จะส่ง แล้วเติมปุ่มด้วย `withQuickReplies()` และส่งด้วย `adapter.sendLineMessages()` |
| API อื่นทั้งหมด | `adapter.callApi(path, init)` ใช้ credential timeout และการแปลง error ของ adapter · `rawBody` สำหรับอัปโหลดไฟล์ เช่นรูป rich menu |
| ผู้ติดตาม | `for await (const id of adapter.followerIds())` |

## Thread ID และ Error

```text
line:{botUserId}:{sourceType}:{sourceId}
```

`botUserId` คือ `destination` ของ webhook thread ของคนละ channel จึงไม่ชนกัน ให้ใช้ `Chat` 1 ตัวต่อ 1 LINE channel · `sourceType` เป็น `user`, `group` หรือ `room` และ `isDM()` เป็นจริงเฉพาะ `user`

LINE ล้มจะ throw `LineApiError` ที่มีรหัส `AdapterError` แบบเดียวกับ adapter อื่น และ request ID ของ LINE · `429` throw `LineRateLimitError` ซึ่งต่อจาก `AdapterRateLimitError` ของ Chat SDK และมี `retryAfter` เมื่อ LINE ส่ง `Retry-After`

## ข้อจำกัดของ LINE

| ความสามารถ | สถานะ |
|---|---|
| ยกเลิกข้อความ (unsend) | เข้า `onMessageDeleted` และลบ token ที่เก็บไว้ แต่ประวัติแชตที่ Chat SDK เก็บไม่มี API ลบ ข้อความจึงค้างจนหมดอายุ ต้องลบใน store ของคุณเองใน handler |
| แก้หรือลบข้อความของบอท, reaction | LINE ไม่รองรับ adapter throw `NotImplementedError` |
| ประวัติข้อความ | LINE ไม่เปิดให้ดึง ใช้ `persistThreadHistory` ของ Chat SDK แทน |
| จุดโหลด | เฉพาะแชต 1:1 |
| Streaming | LINE แก้ข้อความไม่ได้ จึงส่งคำตอบครั้งเดียวตอนจบ |

## พัฒนาต่อ

```bash
npm install
npm test          # vitest 1,589 กรณี รวม contract test ของ Chat SDK, integration กับ Chat จริง และ replay webhook ตัวอย่างทุกไฟล์
npm run check     # Ultracite (Biome) ตรวจ lint และ format แบบเดียวกับ vercel/chat · npm run fix แก้ให้อัตโนมัติ
npm run typecheck
npm run build     # tsup (ESM + d.ts)
```

```
src/
  index.ts        LineAdapter + createLineAdapter
  types.ts        type ของ LINE API (เขียนจาก OpenAPI) และ LineAdapterConfig
  api.ts          ตัวเรียก HTTP: token, retry key, request ID
  errors.ts       LineApiError, LineRateLimitError
  signature.ts    ตรวจ x-line-signature
  thread-id.ts    line:{botUserId}:{sourceType}:{sourceId}
  events.ts       กันซ้ำ เรียงลำดับการแก้ไข onLineEvent และแปลง event ให้ Chat SDK
  delivery.ts     reply → push, แบ่งชุด, retry, broadcast/multicast/narrowcast
  reply-token.ts  ที่เก็บ reply token ใช้ครั้งเดียว
  postback.ts     เข้ารหัสและถอด postback, เก็บใน state เมื่อเกิน 300 ตัวอักษร
  limits.ts       ข้อจำกัดของ LINE ที่ทุกส่วนใช้ร่วมกัน
  media.ts        ไฟล์ขาเข้าและขาออก
  platform.ts     โปรไฟล์ กลุ่ม จุดโหลด อ่านแล้ว rich menu โควตา
  format/         หน้าตาข้อความใน LINE: messages, line-message, cards, markdown, rich, text, flex
  tests/          เทสต์ทั้งหมด ไฟล์ละ module
fixtures/webhooks/  webhook ตัวอย่างของ LINE ครบทุกแบบ (อธิบายใน sample-messages.md)
```

แนวทางเขียนโค้ดอยู่ใน [AGENTS.md](AGENTS.md) และประวัติการเปลี่ยนแปลงอยู่ใน [CHANGELOG.md](CHANGELOG.md)

## ร่วมพัฒนา

ยินดีรับ issue และ pull request ก่อนส่ง PR ให้รัน `npm test`, `npm run check` และ `npm run typecheck` ให้ผ่าน ถ้าเพิ่ม event ใหม่ ให้เพิ่ม fixture ใน `fixtures/webhooks/` บันทึกใน `sample-messages.md` และเพิ่มเทสต์ใน `src/tests/replay.test.ts` · ห้าม commit token หรือ secret · กติกาทั้งหมดอยู่ใน [CONTRIBUTING.md](CONTRIBUTING.md) และแจ้งช่องโหว่แบบส่วนตัวได้ตาม [SECURITY.md](SECURITY.md)

## สัญญาอนุญาต

เผยแพร่ภายใต้ [MIT License](LICENSE) © 2026 M Intelligence · เขียนโดย [Nattawut Tanthai](https://github.com/NattawutTanthai)  
นำไปใช้ แก้ไข และใช้เชิงพาณิชย์ได้ โดยต้องคงข้อความลิขสิทธิ์และสัญญาอนุญาตไว้ในสำเนาทุกชุด ซอฟต์แวร์นี้ให้ "ตามสภาพ" ไม่มีการรับประกันใดๆ
