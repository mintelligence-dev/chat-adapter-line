# @m-intelligence/chat-adapter-line

> ตัวเชื่อม LINE Messaging API เข้ากับ Vercel Chat SDK ให้บอทที่เขียนด้วย Chat SDK หรือ eve คุยใน LINE ได้  
> The LINE adapter for Vercel Chat SDK: lets a bot built with Chat SDK or eve talk on LINE.

[![npm](https://img.shields.io/npm/v/@m-intelligence/chat-adapter-line?logo=npm)](https://www.npmjs.com/package/@m-intelligence/chat-adapter-line)
[![CI](https://github.com/mintelligence-dev/chat-adapter-line/actions/workflows/ci.yml/badge.svg)](https://github.com/mintelligence-dev/chat-adapter-line/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Chat SDK](https://img.shields.io/badge/Chat%20SDK-%E2%89%A54.41-black?logo=vercel)](https://chat-sdk.dev)
[![LINE](https://img.shields.io/badge/LINE-Messaging%20API-06C755?logo=line&logoColor=white)](https://developers.line.biz/en/docs/messaging-api/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org)

[ภาษาไทย](#ภาษาไทย) · [English](#english)

> เป็นไลบรารี ไม่ใช่แอป จึงไม่มีปุ่ม Deploy ดูตัวอย่างบอทที่ใช้งานจริงได้ที่ [eve-line-sales-extension](https://github.com/mintelligence-dev/eve-line-sales-extension) (บอทขายของ M Intelligence ที่ทำเป็น eve extension) · A library, not an app, so there is no Deploy button; [eve-line-sales-extension](https://github.com/mintelligence-dev/eve-line-sales-extension) is a bot built on it, packaged as an eve extension.

---

## ภาษาไทย

### ทำอะไรได้

1. **รับ webhook ของ LINE ครบทุกแบบ** ตรวจลายเซ็นทุกครั้ง ส่ง event เข้า hook ของ Chat SDK ที่ตรงกัน (`onDirectMessage`, `onAction` ฯลฯ) และ event ที่ Chat SDK ไม่มี hook ก็รับได้ผ่าน `onLineEvent`
2. **ตอบด้วย reply ก่อนเสมอ** เก็บ reply token ไว้ใน state ของ Chat SDK จึงตอบแบบไม่เสียโควตาได้แม้ตอบจาก function คนละตัว ถ้า token หมดอายุค่อยส่งแบบ push ซึ่ง retry ได้โดยไม่ส่งซ้ำ
3. **แปลงการ์ดของ Chat SDK เป็น Flex Message** ปุ่มที่เกิน 4 ปุ่ม และตัวเลือกของ select หรือ radio ไปเป็นปุ่มลัด (quick reply)
4. **แปลง Markdown ให้อ่านง่ายใน LINE** คำตอบสั้นเป็นข้อความธรรมดา คำตอบที่มีตาราง โค้ด หรือหลายหัวข้อเป็นการ์ด Flex และตัดข้อความยาวเกิน 5,000 ตัวอักษรโดยไม่ตัดกลางคำภาษาไทย
5. **ส่งข้อความแบบ LINE ได้ทุกชนิด** สติกเกอร์ ตำแหน่ง รูป วิดีโอ เสียง imagemap template Flex คูปอง และข้อความที่ mention คนหรือมีอีโมจิของ LINE ผ่าน `linePostable()` ถ้าใช้กับแพลตฟอร์มอื่นจะส่งเป็นข้อความสำรองแทน
6. **ใช้ความสามารถเฉพาะของ LINE** ตอบแบบอ้างข้อความ อ่านแล้ว จุดโหลด ข้อมูลโปรไฟล์และกลุ่ม broadcast / multicast / narrowcast rich menu และเช็คโควตา
7. **ไม่พึ่ง `@line/bot-sdk`** type ทั้งหมดเขียนจาก OpenAPI ของ LINE และใช้รูปแบบเดียวกับ adapter ทางการของ Chat SDK (`@chat-adapter/*`)

### หลักความถูกต้องและความปลอดภัย

| กฎ | บังคับใช้อย่างไร |
|---|---|
| webhook ปลอมไม่ได้ | ตรวจ `x-line-signature` ด้วย channel secret ก่อนทำอะไรทุกครั้ง (`src/signature.ts`) |
| event เดียวไม่ถูกประมวลผลซ้ำ | กันซ้ำด้วย `webhookEventId` ใน state รวมถึง postback ที่ Chat SDK ไม่กันซ้ำให้ (`src/events.ts`) |
| reply token ไม่ถูกใช้ซ้ำ | เก็บใน state และจองแบบ atomic ก่อนใช้ function สองตัวจึงใช้ token เดียวกันไม่ได้ (`src/reply-token.ts`) |
| push ไม่ส่งซ้ำ | ทุก push มี `X-Line-Retry-Key` retry ด้วย key เดิม และนับ `409` ของ LINE ว่าสำเร็จ · reply ที่ล้มแบบไม่รู้ผลจะไม่ถูกส่งซ้ำเป็น push (`src/delivery.ts`) |
| ข้อความผิดรูปแบบไม่ถูกส่งออกไป | ตรวจข้อจำกัดของ LINE ก่อนส่ง และบอกชื่อ property ที่ผิด (`src/limits.ts`, `src/format/messages.ts`) |
| ไม่ส่งผิด channel หรือผิดห้อง | thread ID มี bot user ID อยู่ด้วย thread ของ channel อื่นถูกปฏิเสธ · thread แบบ 1:1 ที่ไม่ใช่ user ID ถูกปฏิเสธ จึงไม่ส่งข้อความส่วนตัวเข้ากลุ่ม |
| ไฟล์ใหญ่ไม่ทำ function ค้าง | จำกัดขนาด (ค่าเริ่มต้น 100 MiB) และเวลาดาวน์โหลด (120 วินาที) ไฟล์ที่ LINE แจ้งว่าใหญ่เกินถูกปฏิเสธก่อนดาวน์โหลด |

### ติดตั้ง

ต้องใช้ **Node.js 22 ขึ้นไป** และ `chat` เวอร์ชัน 4.41 ขึ้นไป

```bash
npm i @m-intelligence/chat-adapter-line chat
```

ถ้าต้องการโค้ดล่าสุดที่ยังไม่ออก release ให้ติดตั้งจาก GitHub (script prepare จะ build ให้ตอนติดตั้ง): `npm i github:mintelligence-dev/chat-adapter-line chat`

### เริ่มใช้งาน

**กับ Chat SDK**

```typescript
import { Chat } from "chat";
import { createRedisState } from "@chat-adapter/state-redis";
import { createLineAdapter } from "@m-intelligence/chat-adapter-line";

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
import { createLineAdapter } from "@m-intelligence/chat-adapter-line";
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

### ตั้งค่า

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

### การส่งข้อความและค่าใช้จ่าย

LINE ส่งข้อความได้ 2 แบบที่ไม่เท่ากัน:

- **Reply** ใช้ `replyToken` ที่มากับ event ใช้ได้ครั้งเดียว ภายในราว 1 นาที และ**ไม่นับโควตา**
- **Push** ส่งเมื่อไหร่ก็ได้ แต่**นับโควตา** และ push เข้ากลุ่มนับตามจำนวนสมาชิก

handler มักตอบหลัง webhook จบไปแล้ว และอาจอยู่คนละ function adapter จึงเก็บ reply token ไว้ใน state แล้วจองก่อนใช้ `postMessage` ตอบด้วย reply ถ้ามี token และใช้ push ถ้าไม่มี · ถ้าโค้ดของคุณเองอาจส่งซ้ำ (เช่น workflow step ที่ retry) ให้ส่ง key ที่คงที่:

```typescript
await line.sendLineMessages(threadId, messages, { retryKey: stepUuid });
```

### Events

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

### ข้อความขาเข้าแบบมี type

ข้อความขาเข้าเป็น `LineMessage` อ่านข้อมูลของ LINE ได้ตรงๆ: `mentions`, `mentionsBot`, `mentionsAll`, `emojis`, `sticker`, `location`, `media`, `quoteToken`, `quotedMessageId`, `markAsReadToken` · ข้อความที่ผ่าน queue หรือ workflow มาแล้วใช้ `getLineMessageData(message)` แทน

### ข้อความแบบ LINE การ์ด และ Markdown

```typescript
import { lineLocation, linePostable, lineSticker } from "@m-intelligence/chat-adapter-line";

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

### ความสามารถอื่นของ LINE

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

### Thread ID และ Error

```text
line:{botUserId}:{sourceType}:{sourceId}
```

`botUserId` คือ `destination` ของ webhook thread ของคนละ channel จึงไม่ชนกัน ให้ใช้ `Chat` 1 ตัวต่อ 1 LINE channel · `sourceType` เป็น `user`, `group` หรือ `room` และ `isDM()` เป็นจริงเฉพาะ `user`

LINE ล้มจะ throw `LineApiError` ที่มีรหัส `AdapterError` แบบเดียวกับ adapter อื่น และ request ID ของ LINE · `429` throw `LineRateLimitError` ซึ่งต่อจาก `AdapterRateLimitError` ของ Chat SDK และมี `retryAfter` เมื่อ LINE ส่ง `Retry-After`

### ข้อจำกัดของ LINE

| ความสามารถ | สถานะ |
|---|---|
| ยกเลิกข้อความ (unsend) | เข้า `onMessageDeleted` และลบ token ที่เก็บไว้ แต่ประวัติแชตที่ Chat SDK เก็บไม่มี API ลบ ข้อความจึงค้างจนหมดอายุ ต้องลบใน store ของคุณเองใน handler |
| แก้หรือลบข้อความของบอท, reaction | LINE ไม่รองรับ adapter throw `NotImplementedError` |
| ประวัติข้อความ | LINE ไม่เปิดให้ดึง ใช้ `persistThreadHistory` ของ Chat SDK แทน |
| จุดโหลด | เฉพาะแชต 1:1 |
| Streaming | LINE แก้ข้อความไม่ได้ จึงส่งคำตอบครั้งเดียวตอนจบ |

### พัฒนาต่อ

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

### ร่วมพัฒนา

ยินดีรับ issue และ pull request ก่อนส่ง PR ให้รัน `npm test`, `npm run check` และ `npm run typecheck` ให้ผ่าน ถ้าเพิ่ม event ใหม่ ให้เพิ่ม fixture ใน `fixtures/webhooks/` บันทึกใน `sample-messages.md` และเพิ่มเทสต์ใน `src/tests/replay.test.ts` · ห้าม commit token หรือ secret · กติกาทั้งหมดอยู่ใน [CONTRIBUTING.md](CONTRIBUTING.md) และแจ้งช่องโหว่แบบส่วนตัวได้ตาม [SECURITY.md](SECURITY.md)

### สัญญาอนุญาต

เผยแพร่ภายใต้ [MIT License](LICENSE) © 2026 M Intelligence · เขียนโดย [Nattawut Tanthai](https://github.com/NattawutTanthai)  
นำไปใช้ แก้ไข และใช้เชิงพาณิชย์ได้ โดยต้องคงข้อความลิขสิทธิ์และสัญญาอนุญาตไว้ในสำเนาทุกชุด ซอฟต์แวร์นี้ให้ "ตามสภาพ" ไม่มีการรับประกันใดๆ

---

## English

### What it does

1. **Handles every LINE webhook event.** Signatures are verified every time, events go to the matching Chat SDK hook (`onDirectMessage`, `onAction`, …), and the ones Chat SDK has no hook for reach `onLineEvent`.
2. **Replies first.** Reply tokens are kept in the Chat SDK state, so answers go out as free replies even from a different function. When the token has expired it falls back to a push that can be retried without delivering twice.
3. **Renders Chat SDK cards as Flex Messages.** Buttons past the fourth, and every select or radio option, become quick replies.
4. **Makes Markdown readable on LINE.** Short answers stay plain text; answers with tables, code or several headings become Flex cards; text over 5,000 characters is split without cutting a Thai word in half.
5. **Sends every LINE message type:** stickers, locations, images, video, audio, imagemaps, templates, Flex, coupons, and text with mentions or LINE emoji, through `linePostable()`, which falls back to text on other platforms.
6. **Exposes LINE-only features:** quote replies, read receipts, the loading animation, profiles and group info, broadcast / multicast / narrowcast, rich menus, and quota.
7. **No `@line/bot-sdk` dependency.** Typings are hand-written from LINE's OpenAPI definitions, in the layout of the official `@chat-adapter/*` packages.

### Correctness and safety

| Rule | How it is enforced |
|---|---|
| Forged webhooks are rejected | `x-line-signature` is checked with the channel secret before anything else (`src/signature.ts`). |
| An event is never processed twice | Deduplicated by `webhookEventId` in state, including postbacks, which Chat SDK does not dedupe (`src/events.ts`). |
| A reply token is never spent twice | Stored in state and claimed atomically, so two functions can't use the same token (`src/reply-token.ts`). |
| A push is never delivered twice | Every push carries an `X-Line-Retry-Key`, retries reuse it, and LINE's `409` counts as success. A reply that fails ambiguously is not re-sent as a push (`src/delivery.ts`). |
| Malformed messages never leave | LINE's documented limits are checked before sending, naming the offending property (`src/limits.ts`, `src/format/messages.ts`). |
| Nothing goes to the wrong channel or room | Thread IDs carry the bot's user ID, so another channel's thread is refused. A 1:1 thread that doesn't name a user is refused, so private content can't land in a group. |
| Large files can't stall a function | Size (100 MiB by default) and time (120 s) limits on downloads; files LINE reports as too large are refused before any request. |

### Installing

Requires **Node.js 22+** and `chat` 4.41+.

```bash
npm i @m-intelligence/chat-adapter-line chat
```

For unreleased changes on `main`, install from GitHub instead (the prepare script builds on install): `npm i github:mintelligence-dev/chat-adapter-line chat`

### Usage

**With Chat SDK**

```typescript
import { Chat } from "chat";
import { createRedisState } from "@chat-adapter/state-redis";
import { createLineAdapter } from "@m-intelligence/chat-adapter-line";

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
import { createLineAdapter } from "@m-intelligence/chat-adapter-line";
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

### Configuration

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

### Delivery and cost

LINE has two ways to send a message, and they are not equivalent:

- **Reply** uses the `replyToken` that arrives with an event. It is single-use, valid for about a minute, and **does not** count against the quota.
- **Push** can be sent at any time and **is** metered; a push to a group counts once per member.

Handlers often post after the webhook has returned, in another function, so the adapter keeps each thread's reply token in state and claims it before use. `postMessage` replies when a token is available and pushes otherwise. When your own code may run a send twice (a retried workflow step or queue job), pass a stable key:

```typescript
await line.sendLineMessages(threadId, messages, { retryKey: stepUuid });
```

### Events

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

### Typed inbound data

Inbound messages are `LineMessage` instances whose getters read LINE-native data: `mentions`, `mentionsBot`, `mentionsAll`, `emojis`, `sticker`, `location`, `media`, `quoteToken`, `quotedMessageId`, and `markAsReadToken`. A message that came back from a queue or workflow is a plain `Message`; use `getLineMessageData(message)` there.

### Native messages, cards, and Markdown

```typescript
import { lineLocation, linePostable, lineSticker } from "@m-intelligence/chat-adapter-line";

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

### Platform features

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

### Thread IDs and errors

```text
line:{botUserId}:{sourceType}:{sourceId}
```

`botUserId` is the webhook's `destination`, so threads of different LINE channels never collide; run one `Chat` instance per LINE channel. `sourceType` is `user`, `group`, or `room`, and `isDM()` is true only for `user`.

LINE failures throw `LineApiError` with a shared `AdapterError` code and LINE's request ID. A `429` throws `LineRateLimitError`, which extends Chat SDK's `AdapterRateLimitError`, with `retryAfter` set when LINE sends `Retry-After`.

### Platform limits

| Capability | Status |
|---|---|
| Unsend | Reaches `onMessageDeleted` and drops the message's stored tokens. Chat SDK's persisted history has no delete API, so the text stays there until it expires; purge your own stores in the handler. |
| Edit / delete bot messages, reactions | Not supported by LINE; the adapter throws `NotImplementedError`. |
| Message history | Not exposed by LINE; use Chat SDK's `persistThreadHistory`. |
| Loading animation | 1:1 chats only. |
| Streaming | LINE can't edit messages, so each answer is sent once at the end. |

### Development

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

### Contributing

Issues and pull requests are welcome. Make sure `npm test`, `npm run check` and `npm run typecheck` pass before opening a PR. A new event needs a fixture in `fixtures/webhooks/`, a row in `sample-messages.md`, and a test in `src/tests/replay.test.ts`. Never commit tokens or secrets. See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules, the [Code of Conduct](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## License

Released under the [MIT License](LICENSE). Copyright © 2026 M Intelligence. Written by [Nattawut Tanthai](https://github.com/NattawutTanthai).
