/**
 * Native LINE messages for Chat SDK bots.
 *
 * - Builders for every outbound message type the Messaging API accepts
 *   (text, text v2 with mentions and LINE emoji, sticker, image, video,
 *   audio, location, Flex, imagemap, template, coupon), plus quick replies,
 *   actions, and sender overrides.
 * - {@link validateLineMessage}: one validator for every outbound type that
 *   enforces LINE's documented limits before a request is spent on a `400`.
 *   Every error names the offending property path, e.g.
 *   `messages[2].quickReply.items[0].action.label`.
 * - {@link LineMessagesPostable}: a Chat SDK `PostableObject`, so
 *   `thread.post(linePostable(...))` sends native LINE content on LINE and
 *   readable text on every other platform.
 * - {@link nativePostableToMessages}: the object-literal postables other LINE
 *   adapters accept (`{ flex }`, `{ image }`, `{ sticker }`, …), so bots
 *   written for them keep working.
 *
 * Builders validate what they return, so an invalid message fails where it is
 * built rather than when LINE rejects the request.
 *
 * URLs: LINE wants every URL percent-encoded as UTF-8 and counts its length
 * limits (2000 for media, icons, and thumbnails; 1000 for links) on that
 * form. Builders percent-encode the URLs they are given — a Thai path or a
 * space becomes `%E0%B8%…` or `%20`, and the spaces written in a `tel:`
 * number are dropped — and check the encoded result, exactly as cards and
 * rich answers do. Message objects passed in whole (to
 * {@link validateLineMessage}, {@link linePostable}, or `{ lineMessages }`)
 * are checked but never rewritten: non-ASCII is accepted and measured as it
 * will be once encoded, while raw whitespace is refused, because it does not
 * survive as a URL.
 *
 * The limits and URL rules shared with cards and rich answers live in
 * `limits.ts`; the ones only native messages need are defined below.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#message-objects
 * @see https://developers.line.biz/en/reference/messaging-api/#action-objects
 */

import { ValidationError } from "@chat-adapter/shared";
import type { Adapter, PostableObject, PostableObjectContext } from "chat";
import {
  ACTION_LABEL_LIMIT,
  ACTION_TEXT_LIMIT,
  ALT_TEXT_LIMIT,
  encodeLineUrl,
  encodeLinkUri,
  FLEX_ACTION_LABEL_LIMIT,
  LINE_MEDIA_URL_LIMIT,
  MEDIA_URL_SCHEMES,
  QUICK_REPLY_ITEM_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  SENDER_NAME_LIMIT,
  URI_ACTION_LIMIT,
  URI_ACTION_SCHEMES,
} from "../limits";
import type {
  LineAction,
  LineAudioMessage,
  LineCameraAction,
  LineCameraRollAction,
  LineClipboardAction,
  LineCouponMessage,
  LineDatetimePickerAction,
  LineFlexContainer,
  LineFlexMessage,
  LineImageMessage,
  LineImagemapAction,
  LineImagemapMessage,
  LineLocationAction,
  LineLocationMessage,
  LineMessageAction,
  LineOutboundMessage,
  LinePostbackAction,
  LineQuickReplyItem,
  LineRichMenuSwitchAction,
  LineSender,
  LineStickerMessage,
  LineSubstitution,
  LineTemplate,
  LineTemplateMessage,
  LineTextMessage,
  LineTextV2Message,
  LineUriAction,
  LineVideoMessage,
} from "../types";
import {
  FLEX_BUBBLE_BYTES_LIMIT,
  FLEX_CAROUSEL_BUBBLE_LIMIT,
  FLEX_CAROUSEL_BYTES_LIMIT,
  fitsFlexLimits,
  flexByteSize,
} from "./flex";
import { LINE_TEXT_LIMIT } from "./text";

// ---------------------------------------------------------------------------
// Limits (Messaging API reference: message objects and action objects)
// ---------------------------------------------------------------------------

/**
 * Quick reply limits, defined in `limits.ts` with the rest of the rules
 * cards and rich answers share:
 * - `QUICK_REPLY_ITEM_LIMIT` (13): quick reply buttons per message
 * - `QUICK_REPLY_LABEL_LIMIT` (20): quick reply labels, which are required
 */
export { QUICK_REPLY_ITEM_LIMIT, QUICK_REPLY_LABEL_LIMIT } from "../limits";

/** Text message (v2): substitution objects per message. */
const SUBSTITUTION_LIMIT = 100;

/** Text message (v2): mentions substituted per message. */
const MENTION_LIMIT = 20;

/** LINE emoji per message, in both `text.emojis` and text message (v2). */
const EMOJI_LIMIT = 20;

/** Placeholder a legacy text message replaces with a LINE emoji. */
const EMOJI_PLACEHOLDER = "$";

const LOCATION_TEXT_LIMIT = 100;
const TRACKING_ID_LIMIT = 100;
const DELIVERY_TAG_LIMIT = 30;
const MAX_LATITUDE = 90;
const MAX_LONGITUDE = 180;

const CLIPBOARD_TEXT_LIMIT = 1000;
const RICH_MENU_ALIAS_ID_LIMIT = 32;

/** Image carousel labels are shorter than the 20 other templates allow. */
const IMAGE_CAROUSEL_LABEL_LIMIT = 12;

const IMAGEMAP_BASE_WIDTH = 1040;
const IMAGEMAP_ACTION_LIMIT = 50;
const IMAGEMAP_LABEL_LIMIT = 100;
const IMAGEMAP_MESSAGE_TEXT_LIMIT = 400;
const IMAGEMAP_LINK_LABEL_LIMIT = 30;

const TEMPLATE_TITLE_LIMIT = 40;
const BUTTONS_TEXT_LIMIT = 160;
const BUTTONS_ACTION_LIMIT = 4;
const CONFIRM_TEXT_LIMIT = 240;
const CONFIRM_ACTION_COUNT = 2;
const CAROUSEL_COLUMN_LIMIT = 10;
const CAROUSEL_TEXT_LIMIT = 120;
const CAROUSEL_ACTION_LIMIT = 3;

/** Template text shrinks to 60 characters once an image or title takes room. */
const TEMPLATE_TEXT_WITH_MEDIA_LIMIT = 60;

/** Text message (v2) keys: half-width alphanumerics and `_`, at most 20. */
const SUBSTITUTION_KEY = /^[\dA-Za-z_]{1,20}$/;

/** Video `trackingId`: half-width alphanumerics and `-.=,+*()%$&;:@{}!?<>[]`. */
const TRACKING_ID = /^[\dA-Za-z\-.=,+*()%$&;:@{}!?<>[\]]+$/;

/** Coupon `deliveryTag`: half-width alphanumerics and `_`. */
const DELIVERY_TAG = /^[\dA-Za-z_]+$/;

/** RFC 3339 `full-date`. */
const DATE_VALUE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** RFC 3339 `time-hour:time-minute`. */
const TIME_VALUE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Datetime picker value once its `t` separator is upper-cased. */
const DATETIME_VALUE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/;

/** Whitespace, which a URL LINE receives must carry percent-encoded. */
const WHITESPACE = /\s/;

/** A percent-escape such as `%E0`. */
const PERCENT_ESCAPE = /%[\dA-Fa-f]{2}/;

/** Message types that accept `quoteToken`. */
const QUOTABLE_TYPES: ReadonlySet<string> = new Set([
  "sticker",
  "text",
  "textV2",
]);

// ---------------------------------------------------------------------------
// Validation primitives
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reject input, naming the property path that broke the rule. */
function fail(path: string, problem: string): never {
  throw new ValidationError("line", `${path} ${problem}`);
}

function expectRecord(value: unknown, path: string): UnknownRecord {
  if (!isRecord(value)) {
    fail(path, "must be an object");
  }
  return value;
}

interface StringRule {
  /** Accept `""`; only where LINE documents a minimum length of 0. */
  allowEmpty?: boolean;
  /** Why the limit applies, appended to the length error. */
  context?: string;
  /** Most UTF-16 code units, the unit LINE counts characters in. */
  max?: number;
}

/**
 * Require a string. Required strings must not be empty: LINE has nothing to
 * render or send for them.
 */
function expectString(
  value: unknown,
  path: string,
  rule: StringRule = {}
): string {
  if (typeof value !== "string") {
    fail(path, "must be a string");
  }
  if (value.length === 0 && !rule.allowEmpty) {
    fail(path, "must not be empty");
  }
  if (rule.max !== undefined && value.length > rule.max) {
    const context = rule.context ? ` ${rule.context}` : "";
    fail(
      path,
      `must be at most ${rule.max} characters${context} (got ${value.length})`
    );
  }
  return value;
}

function optionalString(
  value: unknown,
  path: string,
  rule: StringRule = {}
): string | undefined {
  return value === undefined ? undefined : expectString(value, path, rule);
}

function expectInteger(value: unknown, path: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    fail(path, "must be an integer");
  }
  if (value < min) {
    fail(path, `must be ${min} or more (got ${value})`);
  }
  return value;
}

function expectArray(
  value: unknown,
  path: string,
  max = Number.POSITIVE_INFINITY,
  min = 0
): unknown[] {
  if (!Array.isArray(value)) {
    fail(path, "must be an array");
  }
  if (value.length < min) {
    fail(
      path,
      min === 1
        ? "must not be empty"
        : `must hold at least ${min} items (got ${value.length})`
    );
  }
  if (value.length > max) {
    fail(path, `must hold at most ${max} items (got ${value.length})`);
  }
  return value;
}

function expectOneOf<const T extends readonly string[]>(
  value: unknown,
  path: string,
  allowed: T
): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    fail(
      path,
      `must be one of ${allowed.map((item) => `"${item}"`).join(", ")}`
    );
  }
  return value as T[number];
}

function protocolOf(value: string): string | undefined {
  try {
    return new URL(value).protocol;
  } catch {
    return undefined;
  }
}

interface UrlRule {
  /** Most characters, counted on the percent-encoded URL. */
  max: number;
  /** Error when the scheme is not one of `schemes`. */
  schemeProblem: string;
  schemes: ReadonlySet<string>;
}

/**
 * Check a URL that is sent as written. It cannot be rewritten here, so the
 * rules follow what LINE will see: non-ASCII is accepted, since it still
 * makes a valid URL once percent-encoded, but whitespace is refused — even
 * in a `tel:` number, whose spaces only a builder drops — and the limit
 * applies to the longer of the URL and its encoded form, since an encoded
 * form can also be shorter (`/a/../b` becomes `/b`).
 */
function expectUrl(value: unknown, path: string, rule: UrlRule): string {
  const url = expectString(value, path);
  const protocol = protocolOf(url);
  if (protocol === undefined || !rule.schemes.has(protocol)) {
    fail(path, rule.schemeProblem);
  }
  if (WHITESPACE.test(url)) {
    fail(
      path,
      "must not contain whitespace; LINE wants URLs percent-encoded (a space is %20)"
    );
  }
  const encoded = encodeLineUrl(url) ?? url;
  const length = Math.max(url.length, encoded.length);
  if (length > rule.max) {
    // Say why a URL that looks short is counted long.
    const context = PERCENT_ESCAPE.test(encoded) ? " once percent-encoded" : "";
    fail(
      path,
      `must be at most ${rule.max} characters${context} (got ${length})`
    );
  }
  return url;
}

/**
 * A URL LINE downloads itself: HTTPS, at most 2000 characters once
 * percent-encoded.
 */
function expectHttpsUrl(value: unknown, path: string): string {
  return expectUrl(value, path, {
    max: LINE_MEDIA_URL_LIMIT,
    schemeProblem: "must be an HTTPS URL",
    schemes: MEDIA_URL_SCHEMES,
  });
}

/**
 * An http, https, line, or tel URI LINE opens; at most 1000 characters once
 * percent-encoded.
 */
function expectLinkUri(value: unknown, path: string): string {
  return expectUrl(value, path, {
    max: URI_ACTION_LIMIT,
    schemeProblem: "must be an http, https, line, or tel URI",
    schemes: URI_ACTION_SCHEMES,
  });
}

// ---------------------------------------------------------------------------
// URL encoding for builders
// ---------------------------------------------------------------------------

/**
 * Percent-encode a URL handed to a builder. A value that is not an absolute
 * URL is returned as is, for the validator to reject with its usual message.
 */
function encodeUrl(value: string): string;
function encodeUrl(value: unknown): unknown;
function encodeUrl(value: unknown): unknown {
  return typeof value === "string" ? (encodeLineUrl(value) ?? value) : value;
}

/**
 * {@link encodeUrl} for a link LINE opens: also drops the spaces written in a
 * `tel:` number, as cards and rich answers do ({@link encodeLinkUri}).
 */
function encodeLink(value: string): string;
function encodeLink(value: unknown): unknown;
function encodeLink(value: unknown): unknown {
  return typeof value === "string" ? (encodeLinkUri(value) ?? value) : value;
}

/** A copy of `record` with its string `keys` passed through `encode`. */
function encodeFields(
  record: UnknownRecord,
  keys: readonly string[],
  encode: (value: unknown) => unknown = encodeUrl
): UnknownRecord {
  const copy: UnknownRecord = { ...record };
  for (const key of keys) {
    if (typeof copy[key] === "string") {
      copy[key] = encode(copy[key]);
    }
  }
  return copy;
}

/** A copy of a URI action with its URIs encoded; other values unchanged. */
function encodeAction(action: unknown): unknown {
  if (!isRecord(action) || action.type !== "uri") {
    return action;
  }
  const copy = encodeFields(action, ["uri"], encodeLink);
  if (isRecord(action.altUri)) {
    copy.altUri = encodeFields(action.altUri, ["desktop"], encodeLink);
  }
  return copy;
}

/** A copy of a quick reply button with its icon and action URLs encoded. */
function encodeQuickReplyItem(item: unknown): unknown {
  if (!isRecord(item)) {
    return item;
  }
  const copy = encodeFields(item, ["imageUrl"]);
  if (item.action !== undefined) {
    copy.action = encodeAction(item.action);
  }
  return copy;
}

/**
 * A copy of a template, or one of its carousel columns, with its image URLs
 * and the URIs of its actions encoded.
 */
function encodeTemplateCard(card: UnknownRecord): UnknownRecord {
  const copy = encodeFields(card, ["imageUrl", "thumbnailImageUrl"]);
  if (card.defaultAction !== undefined) {
    copy.defaultAction = encodeAction(card.defaultAction);
  }
  if (card.action !== undefined) {
    copy.action = encodeAction(card.action);
  }
  if (Array.isArray(card.actions)) {
    copy.actions = card.actions.map((action) => encodeAction(action));
  }
  return copy;
}

/** A copy of a template with every URL in it encoded. */
function encodeTemplate(template: unknown): unknown {
  if (!isRecord(template)) {
    return template;
  }
  const copy = encodeTemplateCard(template);
  if (Array.isArray(template.columns)) {
    copy.columns = template.columns.map((column) =>
      isRecord(column) ? encodeTemplateCard(column) : column
    );
  }
  return copy;
}

/** Media URL fields of image, video, audio, and imagemap video objects. */
const MEDIA_URL_FIELDS = ["originalContentUrl", "previewImageUrl"] as const;

function expectCoordinate(value: unknown, path: string, limit: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(path, "must be a finite number");
  }
  if (Math.abs(value) > limit) {
    fail(path, `must be between -${limit} and ${limit} (got ${value})`);
  }
  return value;
}

/** True when `offset` falls between the two halves of a surrogate pair. */
function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) {
    return false;
  }
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return (
    before >= 0xd8_00 &&
    before <= 0xdb_ff &&
    after >= 0xdc_00 &&
    after <= 0xdf_ff
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Action types usable in template messages and Flex Messages. */
const MESSAGE_ACTION_TYPES = [
  "clipboard",
  "datetimepicker",
  "message",
  "postback",
  "uri",
] as const;

/** Quick reply buttons may also open the camera, camera roll, or location. */
const QUICK_REPLY_ACTION_TYPES = [
  ...MESSAGE_ACTION_TYPES,
  "camera",
  "cameraRoll",
  "location",
] as const;

/** Every action type; `richmenuswitch` works in rich menus only. */
const ACTION_TYPES = [...QUICK_REPLY_ACTION_TYPES, "richmenuswitch"] as const;

const INPUT_OPTIONS = [
  "closeRichMenu",
  "openKeyboard",
  "openRichMenu",
  "openVoice",
] as const;

/**
 * Where an action sits. LINE's label rules and allowed action types depend on
 * it (see "Specifications of the label" in the action objects reference).
 */
type ActionPlacement =
  | "flex"
  | "flexButton"
  | "imageCarousel"
  | "quickReply"
  | "template"
  | "templateDefault";

interface PlacementRule {
  labelLimit: number;
  labelRequired: boolean;
  types: readonly string[];
  where: string;
}

const PLACEMENT_RULES: Record<ActionPlacement, PlacementRule> = {
  flex: {
    labelLimit: FLEX_ACTION_LABEL_LIMIT,
    labelRequired: false,
    types: MESSAGE_ACTION_TYPES,
    where: "Flex Messages",
  },
  flexButton: {
    labelLimit: FLEX_ACTION_LABEL_LIMIT,
    labelRequired: true,
    types: MESSAGE_ACTION_TYPES,
    where: "Flex buttons",
  },
  imageCarousel: {
    labelLimit: IMAGE_CAROUSEL_LABEL_LIMIT,
    labelRequired: false,
    types: MESSAGE_ACTION_TYPES,
    where: "image carousel templates",
  },
  quickReply: {
    labelLimit: QUICK_REPLY_LABEL_LIMIT,
    labelRequired: true,
    types: QUICK_REPLY_ACTION_TYPES,
    where: "quick replies",
  },
  template: {
    labelLimit: ACTION_LABEL_LIMIT,
    labelRequired: true,
    types: MESSAGE_ACTION_TYPES,
    where: "template messages",
  },
  // A template's `defaultAction` fires on a tap of the image or text, so it
  // has no button whose label must be shown.
  templateDefault: {
    labelLimit: ACTION_LABEL_LIMIT,
    labelRequired: false,
    types: MESSAGE_ACTION_TYPES,
    where: "template messages",
  },
};

type PickerMode = LineDatetimePickerAction["mode"];

const PICKER_MODES = ["date", "datetime", "time"] as const;

/** Earliest and latest values LINE's picker accepts, per mode. */
const PICKER_RANGE: Record<PickerMode, readonly [string, string]> = {
  date: ["1900-01-01", "2100-12-31"],
  datetime: ["1900-01-01T00:00", "2100-12-31T23:59"],
  time: ["00:00", "23:59"],
};

const PICKER_EXAMPLE: Record<PickerMode, string> = {
  date: "2017-06-18",
  datetime: "2017-06-18T06:15",
  time: "06:15",
};

function isDateValue(value: string): boolean {
  const match = DATE_VALUE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Day 0 of the next month is the last day of this one.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth;
}

function isPickerValue(value: string, mode: PickerMode): boolean {
  if (mode === "date") {
    return isDateValue(value);
  }
  if (mode === "time") {
    return TIME_VALUE.test(value);
  }
  const match = DATETIME_VALUE.exec(value);
  return (
    match !== null &&
    isDateValue(match[1] ?? "") &&
    TIME_VALUE.test(match[2] ?? "")
  );
}

/**
 * Check a picker `initial`/`min`/`max` value and return it with an upper-case
 * `T`, so values compare correctly as strings.
 */
function optionalPickerValue(
  value: unknown,
  path: string,
  mode: PickerMode
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  // LINE accepts `2017-06-18t06:15` as well as `2017-06-18T06:15`.
  const normalized = expectString(value, path).replace("t", "T");
  if (!isPickerValue(normalized, mode)) {
    fail(path, `must be a ${mode} value like ${PICKER_EXAMPLE[mode]}`);
  }
  const [earliest, latest] = PICKER_RANGE[mode];
  if (normalized < earliest || normalized > latest) {
    fail(path, `must be between ${earliest} and ${latest}`);
  }
  return normalized;
}

function validateDatetimePicker(action: UnknownRecord, path: string): void {
  expectString(action.data, `${path}.data`, {
    allowEmpty: true,
    max: ACTION_TEXT_LIMIT,
  });
  const mode = expectOneOf(action.mode, `${path}.mode`, PICKER_MODES);
  optionalPickerValue(action.initial, `${path}.initial`, mode);
  const min = optionalPickerValue(action.min, `${path}.min`, mode);
  const max = optionalPickerValue(action.max, `${path}.max`, mode);
  if (min !== undefined && max !== undefined && max <= min) {
    fail(`${path}.max`, `must be later than min (${min})`);
  }
}

/**
 * Check an action's own fields. Where it may be placed — and so how long its
 * label may be — is checked by {@link validateAction}.
 */
function validateActionFields(
  value: unknown,
  path: string
): UnknownRecord & { type: (typeof ACTION_TYPES)[number] } {
  const action = expectRecord(value, path);
  const type = expectOneOf(action.type, `${path}.type`, ACTION_TYPES);
  // 40 is the longest label any placement allows (Flex); placements narrow it.
  let labelLimit = FLEX_ACTION_LABEL_LIMIT;
  let labelRequired = false;

  switch (type) {
    case "postback": {
      expectString(action.data, `${path}.data`, {
        allowEmpty: true,
        max: ACTION_TEXT_LIMIT,
      });
      optionalString(action.displayText, `${path}.displayText`, {
        max: ACTION_TEXT_LIMIT,
      });
      optionalString(action.text, `${path}.text`, { max: ACTION_TEXT_LIMIT });
      if (action.displayText !== undefined && action.text !== undefined) {
        fail(`${path}.text`, 'cannot be set together with "displayText"');
      }
      if (action.inputOption !== undefined) {
        expectOneOf(action.inputOption, `${path}.inputOption`, INPUT_OPTIONS);
      }
      optionalString(action.fillInText, `${path}.fillInText`, {
        max: ACTION_TEXT_LIMIT,
      });
      break;
    }
    case "message":
      expectString(action.text, `${path}.text`, { max: ACTION_TEXT_LIMIT });
      break;
    case "uri": {
      expectLinkUri(action.uri, `${path}.uri`);
      if (action.altUri !== undefined) {
        const altUri = expectRecord(action.altUri, `${path}.altUri`);
        if (altUri.desktop !== undefined) {
          expectLinkUri(altUri.desktop, `${path}.altUri.desktop`);
        }
      }
      break;
    }
    case "datetimepicker":
      validateDatetimePicker(action, path);
      break;
    case "clipboard":
      expectString(action.clipboardText, `${path}.clipboardText`, {
        max: CLIPBOARD_TEXT_LIMIT,
      });
      break;
    case "camera":
    case "cameraRoll":
    case "location":
      // Quick-reply-only buttons always show their label.
      labelLimit = ACTION_LABEL_LIMIT;
      labelRequired = true;
      break;
    case "richmenuswitch":
      expectString(action.richMenuAliasId, `${path}.richMenuAliasId`, {
        max: RICH_MENU_ALIAS_ID_LIMIT,
      });
      expectString(action.data, `${path}.data`, {
        allowEmpty: true,
        max: ACTION_TEXT_LIMIT,
      });
      labelLimit = ACTION_LABEL_LIMIT;
      break;
    default:
      // Unreachable: `expectOneOf` has refused every other action type.
      break;
  }

  if (labelRequired) {
    expectString(action.label, `${path}.label`, { max: labelLimit });
  } else {
    optionalString(action.label, `${path}.label`, { max: labelLimit });
  }
  return { ...action, type };
}

/** Check an action and whether LINE allows it where it is placed. */
function validateAction(
  value: unknown,
  path: string,
  placement: ActionPlacement
): void {
  const action = validateActionFields(value, path);
  const rule = PLACEMENT_RULES[placement];

  if (!rule.types.includes(action.type)) {
    fail(
      `${path}.type`,
      action.type === "richmenuswitch"
        ? `"richmenuswitch" actions only work in rich menus, not ${rule.where}`
        : `"${action.type}" actions only work in quick replies, not ${rule.where}`
    );
  }

  if (typeof action.label !== "string") {
    if (rule.labelRequired) {
      fail(`${path}.label`, `is required in ${rule.where}`);
    }
    return;
  }
  if (action.label.length > rule.labelLimit) {
    fail(
      `${path}.label`,
      `must be at most ${rule.labelLimit} characters in ${rule.where} (got ${action.label.length})`
    );
  }
}

// ---------------------------------------------------------------------------
// Quick replies and sender
// ---------------------------------------------------------------------------

function validateQuickReplyItem(value: unknown, path: string): void {
  const item = expectRecord(value, path);
  if (item.type !== "action") {
    fail(`${path}.type`, 'must be "action"');
  }
  if (item.imageUrl !== undefined) {
    expectHttpsUrl(item.imageUrl, `${path}.imageUrl`);
  }
  validateAction(item.action, `${path}.action`, "quickReply");
}

function validateQuickReply(value: unknown, path: string): void {
  const quickReply = expectRecord(value, path);
  const items = expectArray(
    quickReply.items,
    `${path}.items`,
    QUICK_REPLY_ITEM_LIMIT
  );
  for (const [index, item] of items.entries()) {
    validateQuickReplyItem(item, `${path}.items[${index}]`);
  }
}

function validateSender(value: unknown, path: string): void {
  const sender = expectRecord(value, path);
  optionalString(sender.name, `${path}.name`, { max: SENDER_NAME_LIMIT });
  if (sender.iconUrl !== undefined) {
    expectHttpsUrl(sender.iconUrl, `${path}.iconUrl`);
  }
}

// ---------------------------------------------------------------------------
// Text message (v2) placeholders
// ---------------------------------------------------------------------------

type TextV2Token =
  | { kind: "literal"; text: string }
  | { key: string; kind: "placeholder" };

/**
 * Split text message (v2) `text` into literal runs and `{key}` placeholders.
 *
 * A scanner rather than a regex: `{{` and `}}` are escaped braces, so
 * `{{key}}` is literal text, not a placeholder. Braces must pair up, as LINE
 * requires.
 */
function tokenizeTextV2(text: string, path: string): TextV2Token[] {
  const tokens: TextV2Token[] = [];
  let literal = "";
  let index = 0;

  while (index < text.length) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);
    if ((char === "{" && next === "{") || (char === "}" && next === "}")) {
      literal += char;
      index += 2;
      continue;
    }
    if (char === "}") {
      fail(
        path,
        `has an unmatched "}" at index ${index}; write "}}" for a literal brace`
      );
    }
    if (char !== "{") {
      literal += char;
      index += 1;
      continue;
    }

    const close = text.indexOf("}", index + 1);
    if (close === -1) {
      fail(
        path,
        `has an unmatched "{" at index ${index}; write "{{" for a literal brace`
      );
    }
    const key = text.slice(index + 1, close);
    if (!SUBSTITUTION_KEY.test(key)) {
      fail(
        path,
        `has an invalid placeholder "{${key}}" at index ${index}; keys are 1-20 letters, digits, or underscores`
      );
    }
    if (literal) {
      tokens.push({ kind: "literal", text: literal });
      literal = "";
    }
    tokens.push({ key, kind: "placeholder" });
    index = close + 1;
  }

  if (literal) {
    tokens.push({ kind: "literal", text: literal });
  }
  return tokens;
}

function validateSubstitution(value: unknown, path: string): void {
  const entry = expectRecord(value, path);
  const type = expectOneOf(entry.type, `${path}.type`, [
    "emoji",
    "mention",
  ] as const);
  if (type === "emoji") {
    expectString(entry.productId, `${path}.productId`);
    expectString(entry.emojiId, `${path}.emojiId`);
    return;
  }
  const mentionee = expectRecord(entry.mentionee, `${path}.mentionee`);
  const target = expectOneOf(mentionee.type, `${path}.mentionee.type`, [
    "all",
    "user",
  ] as const);
  if (target === "user") {
    expectString(mentionee.userId, `${path}.mentionee.userId`);
  }
}

// ---------------------------------------------------------------------------
// Message validators
// ---------------------------------------------------------------------------

function describeCharAt(text: string, index: number): string {
  const char = text[index];
  return char === undefined ? "past the end of the text" : `"${char}"`;
}

function validateText(message: UnknownRecord, path: string): void {
  const text = expectString(message.text, `${path}.text`, {
    max: LINE_TEXT_LIMIT,
  });
  if (message.emojis === undefined) {
    return;
  }
  const emojis = expectArray(message.emojis, `${path}.emojis`, EMOJI_LIMIT);
  const seen = new Set<number>();
  for (const [position, value] of emojis.entries()) {
    const itemPath = `${path}.emojis[${position}]`;
    const emoji = expectRecord(value, itemPath);
    const index = expectInteger(emoji.index, `${itemPath}.index`, 0);
    // LINE answers 400 when an index does not land on a `$`.
    if (text[index] !== EMOJI_PLACEHOLDER) {
      fail(
        `${itemPath}.index`,
        `must point at a "$" in the text (index ${index} is ${describeCharAt(text, index)})`
      );
    }
    if (seen.has(index)) {
      fail(`${itemPath}.index`, `repeats index ${index}`);
    }
    seen.add(index);
    expectString(emoji.productId, `${itemPath}.productId`);
    expectString(emoji.emojiId, `${itemPath}.emojiId`);
  }
}

function validateTextV2(message: UnknownRecord, path: string): void {
  const text = expectString(message.text, `${path}.text`, {
    max: LINE_TEXT_LIMIT,
  });
  const tokens = tokenizeTextV2(text, `${path}.text`);
  const substitution: UnknownRecord =
    message.substitution === undefined
      ? {}
      : expectRecord(message.substitution, `${path}.substitution`);

  const keys = Object.keys(substitution);
  if (keys.length > SUBSTITUTION_LIMIT) {
    fail(
      `${path}.substitution`,
      `must hold at most ${SUBSTITUTION_LIMIT} entries (got ${keys.length})`
    );
  }
  for (const key of keys) {
    const entryPath = `${path}.substitution.${key}`;
    if (!SUBSTITUTION_KEY.test(key)) {
      fail(
        entryPath,
        "has an invalid key; keys are 1-20 letters, digits, or underscores"
      );
    }
    validateSubstitution(substitution[key], entryPath);
  }

  // LINE caps substituted mentions and emoji per message, so a key used twice
  // counts twice.
  const used = new Set<string>();
  let mentions = 0;
  let emojis = 0;
  for (const token of tokens) {
    if (token.kind === "literal") {
      continue;
    }
    if (!Object.hasOwn(substitution, token.key)) {
      fail(
        `${path}.text`,
        `uses {${token.key}} but substitution has no "${token.key}" entry`
      );
    }
    used.add(token.key);
    const entry = substitution[token.key] as LineSubstitution;
    if (entry.type === "mention") {
      mentions += 1;
    } else {
      emojis += 1;
    }
  }
  for (const key of keys) {
    if (!used.has(key)) {
      fail(`${path}.substitution.${key}`, "is never used in the text");
    }
  }
  if (mentions > MENTION_LIMIT) {
    fail(
      `${path}.text`,
      `may hold at most ${MENTION_LIMIT} mentions (got ${mentions})`
    );
  }
  if (emojis > EMOJI_LIMIT) {
    fail(
      `${path}.text`,
      `may hold at most ${EMOJI_LIMIT} LINE emoji (got ${emojis})`
    );
  }
}

function validateSticker(message: UnknownRecord, path: string): void {
  expectString(message.packageId, `${path}.packageId`);
  expectString(message.stickerId, `${path}.stickerId`);
}

function validateImage(message: UnknownRecord, path: string): void {
  expectHttpsUrl(message.originalContentUrl, `${path}.originalContentUrl`);
  expectHttpsUrl(message.previewImageUrl, `${path}.previewImageUrl`);
}

function validateVideo(message: UnknownRecord, path: string): void {
  validateImage(message, path);
  if (message.trackingId === undefined) {
    return;
  }
  const trackingId = expectString(message.trackingId, `${path}.trackingId`, {
    max: TRACKING_ID_LIMIT,
  });
  if (!TRACKING_ID.test(trackingId)) {
    fail(
      `${path}.trackingId`,
      "may only hold letters, digits, and -.=,+*()%$&;:@{}!?<>[]"
    );
  }
}

function validateAudio(message: UnknownRecord, path: string): void {
  expectHttpsUrl(message.originalContentUrl, `${path}.originalContentUrl`);
  expectInteger(message.duration, `${path}.duration`, 0);
}

function validateLocation(message: UnknownRecord, path: string): void {
  expectString(message.title, `${path}.title`, { max: LOCATION_TEXT_LIMIT });
  expectString(message.address, `${path}.address`, {
    max: LOCATION_TEXT_LIMIT,
  });
  expectCoordinate(message.latitude, `${path}.latitude`, MAX_LATITUDE);
  expectCoordinate(message.longitude, `${path}.longitude`, MAX_LONGITUDE);
}

function validateCoupon(message: UnknownRecord, path: string): void {
  expectString(message.couponId, `${path}.couponId`);
  if (message.deliveryTag === undefined) {
    return;
  }
  const tag = expectString(message.deliveryTag, `${path}.deliveryTag`, {
    max: DELIVERY_TAG_LIMIT,
  });
  if (!DELIVERY_TAG.test(tag)) {
    fail(
      `${path}.deliveryTag`,
      "may only hold letters, digits, and underscores"
    );
  }
}

/**
 * Walk a Flex component tree and check the actions in it. The LINE Platform
 * validates layout properties itself; actions are checked here because their
 * limits are easy to cross with user-supplied labels and data.
 */
function validateFlexComponent(value: unknown, path: string): void {
  const component = expectRecord(value, path);
  if (component.action !== undefined) {
    validateAction(
      component.action,
      `${path}.action`,
      component.type === "button" ? "flexButton" : "flex"
    );
  }
  if (Array.isArray(component.contents)) {
    for (const [index, child] of component.contents.entries()) {
      validateFlexComponent(child, `${path}.contents[${index}]`);
    }
  }
  if (component.altContent !== undefined) {
    validateFlexComponent(component.altContent, `${path}.altContent`);
  }
}

const BUBBLE_SECTIONS = ["header", "hero", "body", "footer"] as const;

function validateFlexBubble(bubble: UnknownRecord, path: string): void {
  if (bubble.action !== undefined) {
    validateAction(bubble.action, `${path}.action`, "flex");
  }
  for (const section of BUBBLE_SECTIONS) {
    if (bubble[section] !== undefined) {
      validateFlexComponent(bubble[section], `${path}.${section}`);
    }
  }
}

/** Check a Flex container's shape, actions, and JSON size limits. */
function validateFlexContainer(value: unknown, path: string): void {
  const container = expectRecord(value, path);
  const type = expectOneOf(container.type, `${path}.type`, [
    "bubble",
    "carousel",
  ] as const);

  // Check the shape first: `fitsFlexLimits` walks `contents` as bubbles.
  const bubbles: unknown[] =
    type === "bubble"
      ? [container]
      : expectArray(
          container.contents,
          `${path}.contents`,
          FLEX_CAROUSEL_BUBBLE_LIMIT,
          1
        );
  for (const [index, bubble] of bubbles.entries()) {
    const bubblePath = type === "bubble" ? path : `${path}.contents[${index}]`;
    const record = expectRecord(bubble, bubblePath);
    if (record.type !== "bubble") {
      fail(`${bubblePath}.type`, 'must be "bubble"');
    }
    validateFlexBubble(record, bubblePath);
  }

  if (fitsFlexLimits(container as unknown as LineFlexContainer)) {
    return;
  }
  // Name the limit that was crossed.
  for (const [index, bubble] of bubbles.entries()) {
    const size = flexByteSize(bubble);
    if (size > FLEX_BUBBLE_BYTES_LIMIT) {
      fail(
        type === "bubble" ? path : `${path}.contents[${index}]`,
        `is ${size} bytes of JSON; a bubble may be at most ${FLEX_BUBBLE_BYTES_LIMIT}`
      );
    }
  }
  fail(
    path,
    `is ${flexByteSize(container)} bytes of JSON; a carousel may be at most ${FLEX_CAROUSEL_BYTES_LIMIT}`
  );
}

function validateFlex(message: UnknownRecord, path: string): void {
  expectString(message.altText, `${path}.altText`, { max: ALT_TEXT_LIMIT });
  validateFlexContainer(message.contents, `${path}.contents`);
}

function validateArea(value: unknown, path: string): void {
  const area = expectRecord(value, path);
  expectInteger(area.x, `${path}.x`, 0);
  expectInteger(area.y, `${path}.y`, 0);
  expectInteger(area.width, `${path}.width`, 1);
  expectInteger(area.height, `${path}.height`, 1);
}

function validateImagemapAction(value: unknown, path: string): void {
  const action = expectRecord(value, path);
  const type = expectOneOf(action.type, `${path}.type`, [
    "clipboard",
    "message",
    "uri",
  ] as const);
  // Imagemap labels are only read aloud by accessibility features.
  optionalString(action.label, `${path}.label`, { max: IMAGEMAP_LABEL_LIMIT });
  if (type === "uri") {
    expectLinkUri(action.linkUri, `${path}.linkUri`);
  } else if (type === "message") {
    expectString(action.text, `${path}.text`, {
      max: IMAGEMAP_MESSAGE_TEXT_LIMIT,
    });
  } else {
    expectString(action.clipboardText, `${path}.clipboardText`, {
      max: CLIPBOARD_TEXT_LIMIT,
    });
  }
  validateArea(action.area, `${path}.area`);
}

function validateImagemapVideo(value: unknown, path: string): void {
  const video = expectRecord(value, path);
  expectHttpsUrl(video.originalContentUrl, `${path}.originalContentUrl`);
  expectHttpsUrl(video.previewImageUrl, `${path}.previewImageUrl`);
  validateArea(video.area, `${path}.area`);
  if (video.externalLink === undefined) {
    return;
  }
  const link = expectRecord(video.externalLink, `${path}.externalLink`);
  expectLinkUri(link.linkUri, `${path}.externalLink.linkUri`);
  expectString(link.label, `${path}.externalLink.label`, {
    max: IMAGEMAP_LINK_LABEL_LIMIT,
  });
}

function validateImagemap(message: UnknownRecord, path: string): void {
  expectHttpsUrl(message.baseUrl, `${path}.baseUrl`);
  expectString(message.altText, `${path}.altText`, { max: ALT_TEXT_LIMIT });
  const baseSize = expectRecord(message.baseSize, `${path}.baseSize`);
  const width = expectInteger(baseSize.width, `${path}.baseSize.width`, 1);
  if (width !== IMAGEMAP_BASE_WIDTH) {
    fail(
      `${path}.baseSize.width`,
      `must be ${IMAGEMAP_BASE_WIDTH}; LINE scales imagemaps from a ${IMAGEMAP_BASE_WIDTH}-pixel-wide base (got ${width})`
    );
  }
  expectInteger(baseSize.height, `${path}.baseSize.height`, 1);
  const actions = expectArray(
    message.actions,
    `${path}.actions`,
    IMAGEMAP_ACTION_LIMIT
  );
  for (const [index, action] of actions.entries()) {
    validateImagemapAction(action, `${path}.actions[${index}]`);
  }
  if (message.video !== undefined) {
    validateImagemapVideo(message.video, `${path}.video`);
  }
}

/** Shared by buttons templates and carousel columns. */
function validateTemplateImage(template: UnknownRecord, path: string): void {
  if (template.imageAspectRatio !== undefined) {
    expectOneOf(template.imageAspectRatio, `${path}.imageAspectRatio`, [
      "rectangle",
      "square",
    ] as const);
  }
  if (template.imageSize !== undefined) {
    expectOneOf(template.imageSize, `${path}.imageSize`, [
      "contain",
      "cover",
    ] as const);
  }
}

/**
 * Check a buttons template or a carousel column: optional image and title,
 * text that shrinks when either is present, and up to `actionLimit` actions.
 */
function validateTemplateCard(
  card: UnknownRecord,
  path: string,
  textLimit: number,
  actionLimit: number
): unknown[] {
  if (card.thumbnailImageUrl !== undefined) {
    expectHttpsUrl(card.thumbnailImageUrl, `${path}.thumbnailImageUrl`);
  }
  optionalString(card.title, `${path}.title`, { max: TEMPLATE_TITLE_LIMIT });
  const hasMedia =
    card.thumbnailImageUrl !== undefined || card.title !== undefined;
  expectString(card.text, `${path}.text`, {
    context: hasMedia ? "with an image or title" : undefined,
    max: hasMedia ? TEMPLATE_TEXT_WITH_MEDIA_LIMIT : textLimit,
  });
  if (card.defaultAction !== undefined) {
    validateAction(
      card.defaultAction,
      `${path}.defaultAction`,
      "templateDefault"
    );
  }
  const actions = expectArray(card.actions, `${path}.actions`, actionLimit);
  for (const [index, action] of actions.entries()) {
    validateAction(action, `${path}.actions[${index}]`, "template");
  }
  return actions;
}

function validateCarouselTemplate(template: UnknownRecord, path: string): void {
  validateTemplateImage(template, path);
  const columns = expectArray(
    template.columns,
    `${path}.columns`,
    CAROUSEL_COLUMN_LIMIT,
    1
  );
  let first: { actions: number; image: boolean; title: boolean } | undefined;
  for (const [index, value] of columns.entries()) {
    const columnPath = `${path}.columns[${index}]`;
    const column = expectRecord(value, columnPath);
    const actions = validateTemplateCard(
      column,
      columnPath,
      CAROUSEL_TEXT_LIMIT,
      CAROUSEL_ACTION_LIMIT
    );
    const shape = {
      actions: actions.length,
      image: column.thumbnailImageUrl !== undefined,
      title: column.title !== undefined,
    };
    first ??= shape;
    // LINE requires every column to match the first one.
    if (shape.actions !== first.actions) {
      fail(
        `${columnPath}.actions`,
        `must hold ${first.actions} actions like columns[0] (got ${shape.actions}); every carousel column needs the same number`
      );
    }
    if (shape.image !== first.image) {
      fail(
        `${columnPath}.thumbnailImageUrl`,
        `must be ${first.image ? "set" : "left out"} like columns[0]; carousel columns all have an image or none do`
      );
    }
    if (shape.title !== first.title) {
      fail(
        `${columnPath}.title`,
        `must be ${first.title ? "set" : "left out"} like columns[0]; carousel columns all have a title or none do`
      );
    }
  }
}

function validateTemplate(value: unknown, path: string): void {
  const template = expectRecord(value, path);
  const type = expectOneOf(template.type, `${path}.type`, [
    "buttons",
    "carousel",
    "confirm",
    "image_carousel",
  ] as const);

  switch (type) {
    case "buttons":
      validateTemplateImage(template, path);
      validateTemplateCard(
        template,
        path,
        BUTTONS_TEXT_LIMIT,
        BUTTONS_ACTION_LIMIT
      );
      break;
    case "confirm": {
      expectString(template.text, `${path}.text`, { max: CONFIRM_TEXT_LIMIT });
      const actions = expectArray(template.actions, `${path}.actions`);
      if (actions.length !== CONFIRM_ACTION_COUNT) {
        fail(
          `${path}.actions`,
          `must hold exactly ${CONFIRM_ACTION_COUNT} actions (got ${actions.length})`
        );
      }
      for (const [index, action] of actions.entries()) {
        validateAction(action, `${path}.actions[${index}]`, "template");
      }
      break;
    }
    case "carousel":
      validateCarouselTemplate(template, path);
      break;
    case "image_carousel": {
      const columns = expectArray(
        template.columns,
        `${path}.columns`,
        CAROUSEL_COLUMN_LIMIT,
        1
      );
      for (const [index, value] of columns.entries()) {
        const columnPath = `${path}.columns[${index}]`;
        const column = expectRecord(value, columnPath);
        expectHttpsUrl(column.imageUrl, `${columnPath}.imageUrl`);
        validateAction(column.action, `${columnPath}.action`, "imageCarousel");
      }
      break;
    }
    default:
      // Unreachable: `expectOneOf` has refused every other template type.
      break;
  }
}

function validateTemplateMessage(message: UnknownRecord, path: string): void {
  expectString(message.altText, `${path}.altText`, { max: ALT_TEXT_LIMIT });
  validateTemplate(message.template, `${path}.template`);
}

type MessageValidator = (message: UnknownRecord, path: string) => void;

const MESSAGE_VALIDATORS: ReadonlyMap<string, MessageValidator> = new Map<
  LineOutboundMessage["type"],
  MessageValidator
>([
  ["audio", validateAudio],
  ["coupon", validateCoupon],
  ["flex", validateFlex],
  ["image", validateImage],
  ["imagemap", validateImagemap],
  ["location", validateLocation],
  ["sticker", validateSticker],
  ["template", validateTemplateMessage],
  ["text", validateText],
  ["textV2", validateTextV2],
  ["video", validateVideo],
]);

/**
 * Check one outbound message object against LINE's documented limits.
 *
 * Covers every message type, plus the common `quickReply`, `sender`, and
 * `quoteToken` properties. Flex layout properties are left to the LINE
 * Platform; Flex actions and JSON size are checked here.
 *
 * URLs are checked as written, never rewritten: a non-ASCII URL (a Thai
 * path) passes and has LINE's limit applied to its percent-encoded length,
 * while whitespace in a URL is refused. Messages made with the builders
 * already carry their URLs percent-encoded.
 *
 * @param message - The message object to check
 * @param path - Property path used in error messages. @default "message"
 * @throws ValidationError naming the offending property path, e.g.
 *   `message.quickReply.items[0].action.label must be at most 20 characters in quick replies (got 21)`
 */
export function validateLineMessage(
  message: unknown,
  path = "message"
): asserts message is LineOutboundMessage {
  const record = expectRecord(message, path);
  const { type } = record;
  const validate =
    typeof type === "string" ? MESSAGE_VALIDATORS.get(type) : undefined;
  if (typeof type !== "string" || validate === undefined) {
    const types = [...MESSAGE_VALIDATORS.keys()].map((item) => `"${item}"`);
    fail(`${path}.type`, `must be one of ${types.join(", ")}`);
  }
  validate(record, path);

  if (record.quoteToken !== undefined) {
    if (!QUOTABLE_TYPES.has(type)) {
      fail(
        `${path}.quoteToken`,
        "is only accepted on text, textV2, and sticker messages"
      );
    }
    expectString(record.quoteToken, `${path}.quoteToken`);
  }
  if (record.quickReply !== undefined) {
    validateQuickReply(record.quickReply, `${path}.quickReply`);
  }
  if (record.sender !== undefined) {
    validateSender(record.sender, `${path}.sender`);
  }
}

/**
 * Check a list of outbound messages; errors name the item, e.g.
 * `messages[2].text`.
 *
 * Only an empty list is rejected for its size: delivery splits longer lists
 * into requests of five.
 *
 * @param messages - The message objects to check
 * @param path - Property path of the list. @default "messages"
 * @throws ValidationError naming the offending property path
 */
export function validateLineMessages(
  messages: unknown,
  path = "messages"
): asserts messages is LineOutboundMessage[] {
  const list = expectArray(messages, path, Number.POSITIVE_INFINITY, 1);
  for (const [index, message] of list.entries()) {
    validateLineMessage(message, `${path}[${index}]`);
  }
}

// ---------------------------------------------------------------------------
// Text builders
// ---------------------------------------------------------------------------

/**
 * Escape literal text for a text message (v2), where `{` and `}` delimit
 * placeholders: each brace is doubled.
 *
 * @example
 * ```ts
 * lineTextV2(`${escapeTextV2(userInput)} {user}`, { user: lineMention(id) });
 * ```
 */
export function escapeTextV2(text: string): string {
  return text.replaceAll("{", "{{").replaceAll("}", "}}");
}

/** Text message (v2) substitution that mentions one user of a group or room. */
export function lineMention(userId: string): LineSubstitution {
  const substitution: LineSubstitution = {
    mentionee: { type: "user", userId },
    type: "mention",
  };
  validateSubstitution(substitution, "mention");
  return substitution;
}

/** Text message (v2) substitution that mentions everyone in a group or room. */
export function lineMentionAll(): LineSubstitution {
  return { mentionee: { type: "all" }, type: "mention" };
}

/**
 * Text message (v2) substitution for a LINE emoji.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/emoji-list/
 */
export function lineEmoji(
  productId: string,
  emojiId: string
): LineSubstitution {
  const substitution: LineSubstitution = { emojiId, productId, type: "emoji" };
  validateSubstitution(substitution, "emoji");
  return substitution;
}

/** Options shared by the text builders. */
export interface LineQuoteOptions {
  /** Quote token of the message to quote (from an inbound or sent message). */
  quoteToken?: string;
}

/**
 * Build a text message (v2) from a template with `{key}` placeholders.
 *
 * The template is used as written: escape literal text with
 * {@link escapeTextV2} before splicing it in. Every placeholder needs a
 * substitution and every substitution must be used.
 *
 * Mentions only work in replies and pushes to groups and rooms.
 *
 * @example
 * ```ts
 * lineTextV2("Welcome, {user}! {laugh}", {
 *   laugh: lineEmoji("5a8555cfe6256cc92ea23c2a", "002"),
 *   user: lineMention(userId),
 * });
 * ```
 * @throws ValidationError for unpaired braces, unknown or unused keys,
 *   more than 100 substitutions, more than 20 mentions or 20 emoji, or
 *   text over 5000 characters
 */
export function lineTextV2(
  template: string,
  substitution: Record<string, LineSubstitution> = {},
  options: LineQuoteOptions = {}
): LineTextV2Message {
  const message: LineTextV2Message = { text: template, type: "textV2" };
  if (Object.keys(substitution ?? {}).length > 0) {
    message.substitution = { ...substitution };
  }
  if (options.quoteToken !== undefined) {
    message.quoteToken = options.quoteToken;
  }
  validateLineMessage(message);
  return message;
}

/**
 * A mention placed over a run of the text, e.g. the `@Alice` in
 * `"Hi @Alice"`. Set exactly one of `userId` and `all: true`.
 */
export interface LineMentionSpan {
  /** Mention everyone in the group or room. */
  all?: boolean;
  /** Offset of the first replaced character, in UTF-16 code units. */
  index: number;
  /** Replaced characters, in UTF-16 code units. */
  length: number;
  /** User to mention. */
  userId?: string;
}

/**
 * A LINE emoji placed over a run of the text. With the default `length` of 1
 * it replaces one character, such as a `$` placeholder.
 */
export interface LineEmojiSpan {
  emojiId: string;
  /** Offset of the first replaced character, in UTF-16 code units. */
  index: number;
  /**
   * Replaced characters, in UTF-16 code units. A Unicode emoji outside the
   * BMP, such as `😀`, takes 2.
   *
   * @default 1
   */
  length?: number;
  productId: string;
}

/** Options for {@link lineText}. */
export interface LineTextOptions extends LineQuoteOptions {
  /** LINE emoji placed over runs of the text; at most 20. */
  emojis?: LineEmojiSpan[];
  /** Mentions placed over runs of the text; at most 20. */
  mentions?: LineMentionSpan[];
}

interface TextSpan {
  index: number;
  length: number;
  path: string;
  substitution: LineSubstitution;
}

function readSpan(
  span: UnknownRecord,
  text: string,
  path: string,
  defaultLength?: number
): { index: number; length: number } {
  const index = expectInteger(span.index, `${path}.index`, 0);
  const length =
    span.length === undefined && defaultLength !== undefined
      ? defaultLength
      : expectInteger(span.length, `${path}.length`, 1);
  if (index + length > text.length) {
    fail(
      path,
      `runs past the end of the text (index ${index} + length ${length} > ${text.length})`
    );
  }
  if (
    splitsSurrogatePair(text, index) ||
    splitsSurrogatePair(text, index + length)
  ) {
    fail(
      path,
      "splits a surrogate pair; offsets count UTF-16 code units, and emoji outside the BMP take two"
    );
  }
  return { index, length };
}

/** Validate mention and emoji spans and return them in text order. */
function collectSpans(text: string, options: LineTextOptions): TextSpan[] {
  const spans: TextSpan[] = [];

  const mentions =
    options.mentions === undefined
      ? []
      : expectArray(options.mentions, "mentions", MENTION_LIMIT);
  for (const [position, value] of mentions.entries()) {
    const path = `mentions[${position}]`;
    const mention = expectRecord(value, path);
    const span = readSpan(mention, text, path);
    const all = mention.all === true;
    if ((mention.userId !== undefined) === all) {
      fail(path, 'must set exactly one of "userId" or "all: true"');
    }
    spans.push({
      ...span,
      path,
      substitution: all
        ? lineMentionAll()
        : {
            mentionee: {
              type: "user",
              userId: expectString(mention.userId, `${path}.userId`),
            },
            type: "mention",
          },
    });
  }

  const emojis =
    options.emojis === undefined
      ? []
      : expectArray(options.emojis, "emojis", EMOJI_LIMIT);
  for (const [position, value] of emojis.entries()) {
    const path = `emojis[${position}]`;
    const emoji = expectRecord(value, path);
    const span = readSpan(emoji, text, path, 1);
    spans.push({
      ...span,
      path,
      substitution: {
        emojiId: expectString(emoji.emojiId, `${path}.emojiId`),
        productId: expectString(emoji.productId, `${path}.productId`),
        type: "emoji",
      },
    });
  }

  spans.sort((a, b) => a.index - b.index);
  let previous: TextSpan | undefined;
  for (const span of spans) {
    if (previous && span.index < previous.index + previous.length) {
      fail(span.path, `overlaps ${previous.path}`);
    }
    previous = span;
  }
  return spans;
}

/**
 * Build a text message, with mentions and LINE emoji placed by offset.
 *
 * Without mentions or emoji this is a plain `text` message. Otherwise the
 * spans become `{mention0}` / `{emoji0}` placeholders in a text message (v2),
 * with the remaining text escaped, so offsets can come straight from the text
 * (`text.indexOf("@Alice")`).
 *
 * Mentions only work in replies and pushes to groups and rooms.
 *
 * @example
 * ```ts
 * const text = "Hi @Alice $";
 * lineText(text, {
 *   emojis: [
 *     { emojiId: "001", index: text.indexOf("$"), productId: "5ac1bfd5040ab15980c9b435" },
 *   ],
 *   mentions: [{ index: text.indexOf("@Alice"), length: 6, userId: "U4af4980629..." }],
 * });
 * ```
 * @throws ValidationError for out-of-range or overlapping spans, spans that
 *   split a surrogate pair, more than 20 mentions or 20 emoji, or text over
 *   5000 characters once encoded
 */
export function lineText(
  text: string,
  options: LineTextOptions = {}
): LineTextMessage | LineTextV2Message {
  const spans = collectSpans(text, options);

  if (spans.length === 0) {
    const message: LineTextMessage = { text, type: "text" };
    if (options.quoteToken !== undefined) {
      message.quoteToken = options.quoteToken;
    }
    validateLineMessage(message);
    return message;
  }

  const substitution: Record<string, LineSubstitution> = {};
  let encoded = "";
  let cursor = 0;
  let mentionCount = 0;
  let emojiCount = 0;
  for (const span of spans) {
    let key: string;
    if (span.substitution.type === "mention") {
      key = `mention${mentionCount}`;
      mentionCount += 1;
    } else {
      key = `emoji${emojiCount}`;
      emojiCount += 1;
    }
    encoded += `${escapeTextV2(text.slice(cursor, span.index))}{${key}}`;
    substitution[key] = span.substitution;
    cursor = span.index + span.length;
  }
  encoded += escapeTextV2(text.slice(cursor));

  const message: LineTextV2Message = {
    substitution,
    text: encoded,
    type: "textV2",
  };
  if (options.quoteToken !== undefined) {
    message.quoteToken = options.quoteToken;
  }
  // The 5000-character limit applies to the encoded text LINE receives.
  validateLineMessage(message);
  return message;
}

// ---------------------------------------------------------------------------
// Other message builders
// ---------------------------------------------------------------------------

/**
 * Sticker message. Bots can only send the stickers listed in LINE's sticker
 * definitions.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/sticker-list/
 */
export function lineSticker(
  packageId: string,
  stickerId: string,
  options: LineQuoteOptions = {}
): LineStickerMessage {
  const message: LineStickerMessage = { packageId, stickerId, type: "sticker" };
  if (options.quoteToken !== undefined) {
    message.quoteToken = options.quoteToken;
  }
  validateLineMessage(message);
  return message;
}

/**
 * Image message. LINE downloads both URLs itself, so they must be public
 * HTTPS URLs of at most 2000 characters once percent-encoded (JPEG or PNG;
 * 10 MB original, 1 MB preview). Both are returned percent-encoded.
 *
 * @param url - Full-size image
 * @param previewUrl - Preview shown in the chat. @default url
 */
export function lineImage(
  url: string,
  previewUrl: string = url
): LineImageMessage {
  const message: LineImageMessage = {
    originalContentUrl: encodeUrl(url),
    previewImageUrl: encodeUrl(previewUrl),
    type: "image",
  };
  validateLineMessage(message);
  return message;
}

/**
 * Video message (mp4, at most 200 MB) with a JPEG or PNG preview image.
 * Both URLs are returned percent-encoded and must fit 2000 characters in
 * that form.
 *
 * Set `trackingId` to receive a `videoPlayComplete` webhook event when a user
 * finishes the video. LINE rejects `trackingId` in group and room chats.
 */
export function lineVideo(
  url: string,
  previewUrl: string,
  options: { trackingId?: string } = {}
): LineVideoMessage {
  const message: LineVideoMessage = {
    originalContentUrl: encodeUrl(url),
    previewImageUrl: encodeUrl(previewUrl),
    type: "video",
  };
  if (options.trackingId !== undefined) {
    message.trackingId = options.trackingId;
  }
  validateLineMessage(message);
  return message;
}

/**
 * Audio message (mp3 or m4a, at most 200 MB). LINE draws the player from
 * `durationMs` and cannot read it from the file. The URL is returned
 * percent-encoded and must fit 2000 characters in that form.
 */
export function lineAudio(url: string, durationMs: number): LineAudioMessage {
  const message: LineAudioMessage = {
    duration: durationMs,
    originalContentUrl: encodeUrl(url),
    type: "audio",
  };
  validateLineMessage(message);
  return message;
}

/**
 * Location message: a map pin with a title and an address of at most 100
 * characters each.
 */
export function lineLocation(
  location: Pick<
    LineLocationMessage,
    "address" | "latitude" | "longitude" | "title"
  >
): LineLocationMessage {
  const message: LineLocationMessage = {
    address: location.address,
    latitude: location.latitude,
    longitude: location.longitude,
    title: location.title,
    type: "location",
  };
  validateLineMessage(message);
  return message;
}

/**
 * Flex Message from a bubble or carousel container.
 *
 * @param altText - Notification and chat-list text, 1–1500 characters
 * @param contents - Bubble (JSON at most 30 KB) or carousel (at most 12
 *   bubbles, 50 KB)
 */
export function lineFlex(
  altText: string,
  contents: LineFlexContainer
): LineFlexMessage {
  const message: LineFlexMessage = { altText, contents, type: "flex" };
  validateLineMessage(message);
  return message;
}

/** Input for {@link lineImagemap}: an imagemap message without its `type`. */
export interface LineImagemapInput {
  /** Tappable areas; at most 50. */
  actions: LineImagemapAction[];
  /** Notification and chat-list text, 1–1500 characters. */
  altText: string;
  /** Base image size. `width` defaults to 1040, the width LINE requires. */
  baseSize: { height: number; width?: number };
  /**
   * HTTPS base URL without a file extension. LINE appends `/240`, `/300`,
   * `/460`, `/700`, or `/1040` to fetch the size it needs.
   */
  baseUrl: string;
  /** Video played inside the imagemap. */
  video?: LineImagemapMessage["video"];
}

/** A copy of an imagemap action with its link encoded. */
function encodeImagemapAction(action: unknown): unknown {
  return isRecord(action) && action.type === "uri"
    ? encodeFields(action, ["linkUri"], encodeLink)
    : action;
}

/** A copy of an imagemap video with its URLs and link encoded. */
function encodeImagemapVideo(video: unknown): unknown {
  if (!isRecord(video)) {
    return video;
  }
  const copy = encodeFields(video, MEDIA_URL_FIELDS);
  if (isRecord(video.externalLink)) {
    copy.externalLink = encodeFields(
      video.externalLink,
      ["linkUri"],
      encodeLink
    );
  }
  return copy;
}

/**
 * Build the imagemap message object (unvalidated) from builder input, with
 * every URL percent-encoded.
 */
function toImagemapMessage(input: UnknownRecord): UnknownRecord {
  const baseSize = isRecord(input.baseSize)
    ? {
        height: input.baseSize.height,
        width: input.baseSize.width ?? IMAGEMAP_BASE_WIDTH,
      }
    : input.baseSize;
  const message: UnknownRecord = {
    actions: Array.isArray(input.actions)
      ? input.actions.map((action) => encodeImagemapAction(action))
      : input.actions,
    altText: input.altText,
    baseSize,
    baseUrl: encodeUrl(input.baseUrl),
    type: "imagemap",
  };
  if (input.video !== undefined) {
    message.video = encodeImagemapVideo(input.video);
  }
  return message;
}

/**
 * Imagemap message: an image with tappable areas, optionally playing a video.
 *
 * Every URL — `baseUrl`, the video's, and each link — is returned
 * percent-encoded and must fit LINE's limit in that form.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#imagemap-message
 */
export function lineImagemap(input: LineImagemapInput): LineImagemapMessage {
  const message = toImagemapMessage({ ...input });
  validateLineMessage(message);
  return message as unknown as LineImagemapMessage;
}

/**
 * Template message: buttons, confirm, carousel, or image carousel.
 *
 * Image URLs and the URIs of URI actions, default actions included, are
 * returned percent-encoded; the template passed in is not modified.
 *
 * @param altText - Notification and chat-list text, 1–1500 characters
 * @see https://developers.line.biz/en/reference/messaging-api/#template-messages
 */
export function lineTemplate(
  altText: string,
  template: LineTemplate
): LineTemplateMessage {
  const message: LineTemplateMessage = {
    altText,
    template: encodeTemplate(template) as LineTemplate,
    type: "template",
  };
  validateLineMessage(message);
  return message;
}

/** Options for {@link lineCoupon}. */
export interface LineCouponOptions {
  /**
   * Delivery route shown in LINE Official Account Manager insights: at most
   * 30 letters, digits, or underscores.
   */
  deliveryTag?: string;
}

/** Coupon message for a coupon created with the coupon API. */
export function lineCoupon(
  couponId: string,
  options: LineCouponOptions = {}
): LineCouponMessage & LineCouponOptions {
  const message: LineCouponMessage & LineCouponOptions = {
    couponId,
    type: "coupon",
  };
  if (options.deliveryTag !== undefined) {
    message.deliveryTag = options.deliveryTag;
  }
  validateLineMessage(message);
  return message;
}

// ---------------------------------------------------------------------------
// Actions and quick replies
// ---------------------------------------------------------------------------

function checkedAction<T extends LineAction>(action: T): T {
  validateActionFields(action, "action");
  return action;
}

/**
 * Postback action: sends `data` to the bot in a `postback` webhook event.
 *
 * Labels may run to 20 characters in quick replies and templates and to 40
 * in Flex Messages; the container a label ends up in enforces its limit.
 *
 * @param data - Returned in `postback.data`, at most 300 characters
 */
export function postbackAction(
  label: string,
  data: string,
  options: Pick<
    LinePostbackAction,
    "displayText" | "fillInText" | "inputOption"
  > = {}
): LinePostbackAction {
  const action: LinePostbackAction = { data, label, type: "postback" };
  if (options.displayText !== undefined) {
    action.displayText = options.displayText;
  }
  if (options.inputOption !== undefined) {
    action.inputOption = options.inputOption;
  }
  if (options.fillInText !== undefined) {
    action.fillInText = options.fillInText;
  }
  return checkedAction(action);
}

/**
 * Message action: the user sends `text` as a chat message.
 *
 * @param text - Text the user sends, at most 300 characters. @default label
 */
export function messageAction(
  label: string,
  text: string = label
): LineMessageAction {
  return checkedAction({ label, text, type: "message" });
}

/**
 * URI action: opens an http, https, line, or tel URI (at most 1000
 * characters once percent-encoded) in LINE's in-app browser. Both URIs are
 * returned percent-encoded, and the spaces people write in a `tel:` number
 * are dropped (`tel:+66 2 123 4567` dials `tel:+6621234567`) — the same link
 * a card or a rich answer would make.
 *
 * `desktopUri` replaces the URI on LINE for macOS and Windows; LINE ignores
 * it in quick replies.
 */
export function uriAction(
  label: string,
  uri: string,
  options: { desktopUri?: string } = {}
): LineUriAction {
  const action: LineUriAction = { label, type: "uri", uri: encodeLink(uri) };
  if (options.desktopUri !== undefined) {
    action.altUri = { desktop: encodeLink(options.desktopUri) };
  }
  return checkedAction(action);
}

/**
 * Datetime picker action: the user picks a date, time, or both, and the bot
 * receives it in a `postback` event's `params`.
 *
 * Values use `2017-06-18` (date), `06:15` (time), or `2017-06-18T06:15`
 * (datetime), between 1900-01-01T00:00 and 2100-12-31T23:59.
 */
export function datetimePickerAction(
  label: string,
  data: string,
  mode: LineDatetimePickerAction["mode"],
  options: Pick<LineDatetimePickerAction, "initial" | "max" | "min"> = {}
): LineDatetimePickerAction {
  const action: LineDatetimePickerAction = {
    data,
    label,
    mode,
    type: "datetimepicker",
  };
  if (options.initial !== undefined) {
    action.initial = options.initial;
  }
  if (options.min !== undefined) {
    action.min = options.min;
  }
  if (options.max !== undefined) {
    action.max = options.max;
  }
  return checkedAction(action);
}

/** Camera action: opens the camera. Quick replies only; label ≤ 20. */
export function cameraAction(label: string): LineCameraAction {
  return checkedAction({ label, type: "camera" });
}

/** Camera roll action. Quick replies only; label ≤ 20 characters. */
export function cameraRollAction(label: string): LineCameraRollAction {
  return checkedAction({ label, type: "cameraRoll" });
}

/** Location picker action. Quick replies only; label ≤ 20 characters. */
export function locationAction(label: string): LineLocationAction {
  return checkedAction({ label, type: "location" });
}

/**
 * Clipboard action: copies `clipboardText` (1–1000 characters) to the
 * user's clipboard. Needs LINE 14.0.0 or later.
 */
export function clipboardAction(
  label: string,
  clipboardText: string
): LineClipboardAction {
  return checkedAction({ clipboardText, label, type: "clipboard" });
}

/**
 * Rich menu switch action: switches to the rich menu behind an alias and
 * sends `data` in a `postback` event. Works in rich menus only.
 *
 * @param richMenuAliasId - Alias to switch to, at most 32 characters
 * @param data - Returned in `postback.data`, at most 300 characters
 * @param label - Read aloud by accessibility features, at most 20 characters
 */
export function richMenuSwitchAction(
  richMenuAliasId: string,
  data: string,
  label?: string
): LineRichMenuSwitchAction {
  const action: LineRichMenuSwitchAction = {
    data,
    richMenuAliasId,
    type: "richmenuswitch",
  };
  if (label !== undefined) {
    action.label = label;
  }
  return checkedAction(action);
}

/**
 * Quick reply button. The icon URL and a URI action's URIs are returned
 * percent-encoded.
 *
 * @param action - Postback, message, URI, datetime picker, camera, camera
 *   roll, location, or clipboard action, with a label of at most 20
 *   characters
 * @param imageUrl - HTTPS icon (PNG, 1:1) shown at the start of the button,
 *   at most 2000 characters once percent-encoded
 */
export function quickReplyItem(
  action: LineAction,
  imageUrl?: string
): LineQuickReplyItem {
  const item: LineQuickReplyItem = {
    action: encodeAction(action) as LineAction,
    type: "action",
  };
  if (imageUrl !== undefined) {
    item.imageUrl = encodeUrl(imageUrl);
  }
  validateQuickReplyItem(item, "quickReplyItem");
  return item;
}

/**
 * Return a copy of `message` with quick reply buttons, replacing any it had.
 * An empty list removes them.
 *
 * LINE shows the quick replies of the last message in a send only. Icon URLs
 * and URI actions' URIs are percent-encoded in the copy.
 *
 * @param items - At most 13 buttons; bare actions are wrapped as buttons
 */
export function withQuickReplies<T extends LineOutboundMessage>(
  message: T,
  items: ReadonlyArray<LineAction | LineQuickReplyItem>
): T {
  const { quickReply: _replaced, ...rest } = message;
  if (items.length === 0) {
    return rest as T;
  }
  const quickReply = {
    items: items.map(
      (item): LineQuickReplyItem =>
        item.type === "action"
          ? (encodeQuickReplyItem(item) as LineQuickReplyItem)
          : { action: encodeAction(item) as LineAction, type: "action" }
    ),
  };
  validateQuickReply(quickReply, "quickReply");
  return { ...rest, quickReply } as T;
}

/**
 * Return a copy of `message` shown under a different display name and icon.
 *
 * @param sender - `name` of at most 20 characters (LINE rejects some words,
 *   such as "LINE"); `iconUrl` an HTTPS PNG URL of at most 2000 characters
 *   once percent-encoded, which the copy carries encoded
 */
export function withSender<T extends LineOutboundMessage>(
  message: T,
  sender: LineSender
): T {
  return { ...message, sender: normalizeSender(sender) };
}

/**
 * Validate a sender and return it with `iconUrl` percent-encoded — the form
 * LINE fetches. Used for per-message senders and the adapter's default.
 *
 * @throws ValidationError when `name` is over 20 characters or `iconUrl` is
 *   not an HTTPS URL of at most 2000 characters once encoded
 */
export function normalizeSender(sender: LineSender): LineSender {
  const encoded: unknown = isRecord(sender)
    ? encodeFields(sender, ["iconUrl"])
    : sender;
  validateSender(encoded, "sender");
  return encoded as LineSender;
}

// ---------------------------------------------------------------------------
// Fallback text
// ---------------------------------------------------------------------------

function substitutionFallback(
  substitution: Record<string, LineSubstitution> | undefined,
  key: string
): string {
  const entry =
    substitution && Object.hasOwn(substitution, key)
      ? substitution[key]
      : undefined;
  if (!entry) {
    return `{${key}}`;
  }
  if (entry.type === "emoji") {
    return "(emoji)";
  }
  return entry.mentionee.type === "all" ? "@All" : "@user";
}

function textV2Fallback(message: LineTextV2Message): string {
  let tokens: TextV2Token[];
  try {
    tokens = tokenizeTextV2(message.text, "text");
  } catch {
    // Fallback text is best effort; malformed text is shown as written.
    return message.text;
  }
  return tokens
    .map((token) =>
      token.kind === "literal"
        ? token.text
        : substitutionFallback(message.substitution, token.key)
    )
    .join("");
}

function textFallback(message: LineTextMessage): string {
  const emojiIndexes = new Set(
    (message.emojis ?? []).map((emoji) => emoji.index)
  );
  if (emojiIndexes.size === 0) {
    return message.text;
  }
  // Walk UTF-16 code units so emoji indexes line up with LINE's offsets.
  let text = "";
  for (let index = 0; index < message.text.length; index += 1) {
    const char = message.text.charAt(index);
    text +=
      char === EMOJI_PLACEHOLDER && emojiIndexes.has(index) ? "(emoji)" : char;
  }
  return text;
}

/** Google Maps link for a location, readable on any platform. */
function mapsLink(latitude: number, longitude: number): string {
  return `https://www.google.com/maps?q=${latitude},${longitude}`;
}

/**
 * Readable text for a LINE message, for platforms that cannot render it.
 *
 * - text: the text, with mentions as `@user` / `@All` and LINE emoji as
 *   `(emoji)`
 * - sticker: `[Sticker]`; coupon: `[Coupon]`
 * - image, video, audio: the content URL
 * - location: title, address, and a Google Maps link
 * - Flex, template, imagemap: the alt text
 */
export function lineMessageFallbackText(message: LineOutboundMessage): string {
  switch (message.type) {
    case "text":
      return textFallback(message);
    case "textV2":
      return textV2Fallback(message);
    case "sticker":
      return "[Sticker]";
    case "image":
    case "video":
    case "audio":
      return message.originalContentUrl;
    case "location":
      return [
        message.title,
        message.address,
        mapsLink(message.latitude, message.longitude),
      ]
        .filter(Boolean)
        .join("\n");
    case "flex":
    case "imagemap":
    case "template":
      return message.altText;
    case "coupon":
      return "[Coupon]";
    default:
      return "";
  }
}

// ---------------------------------------------------------------------------
// Chat SDK postable object
// ---------------------------------------------------------------------------

/** `PostableObject.kind` of {@link LineMessagesPostable}. */
export const LINE_MESSAGES_KIND = "line.messages";

/** Data a {@link LineMessagesPostable} hands to `Adapter.postObject`. */
export interface LineMessagesPostData {
  messages: LineOutboundMessage[];
}

/** Options for {@link linePostable}. */
export interface LinePostableOptions {
  /**
   * Text posted on platforms other than LINE. Defaults to each message's
   * {@link lineMessageFallbackText}, separated by blank lines.
   */
  fallbackText?: string;
}

/** Chat SDK's postable-object brand, checked by `isPostableObject`. */
const POSTABLE_OBJECT = Symbol.for("chat.postable");

function copyMessage(message: LineOutboundMessage): LineOutboundMessage {
  // Shallow copies keep callers' message objects safe from the adapter
  // setting top-level fields such as `quoteToken` or `quickReply`.
  return { ...message };
}

/**
 * Native LINE messages as a Chat SDK `PostableObject`.
 *
 * `thread.post(postable)` sends the messages as-is through the LINE adapter's
 * `postObject`, and posts {@link LineMessagesPostable.getFallbackText} on any
 * other platform. Build one with {@link linePostable}.
 */
export class LineMessagesPostable
  implements PostableObject<LineMessagesPostData>
{
  readonly $$typeof: symbol = POSTABLE_OBJECT;
  readonly kind = LINE_MESSAGES_KIND;
  private readonly messages: LineOutboundMessage[];
  private readonly fallbackText: string | undefined;
  private context: PostableObjectContext | undefined;

  /**
   * @throws ValidationError when `messages` is empty or a message breaks one
   *   of LINE's limits
   */
  constructor(
    messages: readonly LineOutboundMessage[],
    options: LinePostableOptions = {}
  ) {
    validateLineMessages(messages);
    this.messages = messages.map(copyMessage);
    this.fallbackText = options.fallbackText || undefined;
  }

  /** Text for platforms that cannot render LINE messages. */
  getFallbackText(): string {
    // Every valid message has non-empty fallback text, and the constructor
    // only accepts valid messages.
    return (
      this.fallbackText ??
      this.messages.map(lineMessageFallbackText).filter(Boolean).join("\n\n")
    );
  }

  /** Fresh copies of the messages, safe for the adapter to adjust. */
  getPostData(): LineMessagesPostData {
    return { messages: this.messages.map(copyMessage) };
  }

  /** Only the LINE adapter can send LINE message objects. */
  isSupported(adapter: Adapter): boolean {
    return adapter.name === "line";
  }

  /** Records where the messages (or their fallback text) were posted. */
  onPosted(context: PostableObjectContext): void {
    this.context = context;
  }

  /** Where the post landed, or undefined before it was posted. */
  get postedContext(): PostableObjectContext | undefined {
    return this.context;
  }

  /** ID of the posted message, or `""` before posting. */
  get id(): string {
    return this.context?.messageId ?? "";
  }

  /** Thread the messages were posted to, or `""` before posting. */
  get threadId(): string {
    return this.context?.threadId ?? "";
  }
}

/**
 * Wrap native LINE messages for `thread.post`. Validates eagerly, so an
 * invalid message throws here rather than mid-send.
 *
 * @example
 * ```ts
 * await thread.post(
 *   linePostable([
 *     lineSticker("446", "1988"),
 *     withQuickReplies(lineText("Rate us"), [
 *       messageAction("👍"),
 *       messageAction("👎"),
 *     ]),
 *   ])
 * );
 * ```
 */
export function linePostable(
  messages: LineOutboundMessage | readonly LineOutboundMessage[],
  options: LinePostableOptions = {}
): LineMessagesPostable {
  const list: readonly LineOutboundMessage[] = isMessageList(messages)
    ? messages
    : [messages];
  return new LineMessagesPostable(list, options);
}

function isMessageList(
  value: LineOutboundMessage | readonly LineOutboundMessage[]
): value is readonly LineOutboundMessage[] {
  return Array.isArray(value);
}

/**
 * Type guard for `postObject` data of kind {@link LINE_MESSAGES_KIND}: an
 * object whose `messages` is an array of objects with a string `type`.
 * Use {@link validateLineMessages} for the full check.
 */
export function isLineMessagesPostData(
  value: unknown
): value is LineMessagesPostData {
  return (
    isRecord(value) &&
    Array.isArray(value.messages) &&
    value.messages.every(
      (message) => isRecord(message) && typeof message.type === "string"
    )
  );
}

// ---------------------------------------------------------------------------
// Object-literal postables
// ---------------------------------------------------------------------------

/**
 * Native postable keys, in dispatch order. An object with several of them is
 * read by the first.
 */
const NATIVE_KEYS = [
  "lineMessages",
  "flex",
  "imagemap",
  "template",
  "audio",
  "image",
  "video",
  "location",
  "sticker",
  "text",
] as const;

type NativeKey = (typeof NATIVE_KEYS)[number];

/** Keys of Chat SDK postables, which render through the normal pipeline. */
const CHAT_POSTABLE_KEYS = ["ast", "card", "markdown"] as const;

function readTextOptions(postable: UnknownRecord): LineTextOptions {
  const options: LineTextOptions = {};
  if (postable.quoteToken !== undefined) {
    options.quoteToken = expectString(postable.quoteToken, "quoteToken");
  }
  if (postable.mentions !== undefined) {
    options.mentions = expectArray(
      postable.mentions,
      "mentions"
    ) as LineMentionSpan[];
  }
  if (postable.emojis !== undefined) {
    options.emojis = expectArray(postable.emojis, "emojis") as LineEmojiSpan[];
  }
  return options;
}

/**
 * Reject LINE text options a message type cannot carry, rather than
 * silently dropping them.
 */
function rejectTextOptions(
  options: LineTextOptions,
  key: NativeKey,
  quotable: boolean
): void {
  if (!quotable && options.quoteToken !== undefined) {
    fail(
      "quoteToken",
      `cannot be used with ${key}; LINE quotes only from text, textV2, and sticker messages`
    );
  }
  if ((options.mentions?.length ?? 0) > 0) {
    fail("mentions", `cannot be used with ${key}; mentions ride on text`);
  }
  if ((options.emojis?.length ?? 0) > 0) {
    fail("emojis", `cannot be used with ${key}; LINE emoji ride on text`);
  }
}

/** Files on a native postable would be dropped, so they are rejected. */
function rejectFiles(postable: UnknownRecord, key: string): void {
  for (const field of ["attachments", "files"] as const) {
    const value = postable[field];
    if (Array.isArray(value) ? value.length > 0 : value !== undefined) {
      fail(field, `cannot be combined with ${key}; post them separately`);
    }
  }
}

function checkedMessage(
  candidate: UnknownRecord,
  path: string
): LineOutboundMessage {
  validateLineMessage(candidate, path);
  return candidate;
}

/** Copy the defined `keys` of `record`; unknown fields are not sent to LINE. */
function pick(record: UnknownRecord, keys: readonly string[]): UnknownRecord {
  const picked: UnknownRecord = {};
  for (const key of keys) {
    if (record[key] !== undefined) {
      picked[key] = record[key];
    }
  }
  return picked;
}

/** Fields each flat native shape copies onto its message. */
const NATIVE_FIELDS = {
  audio: ["duration", "originalContentUrl"],
  flex: ["altText", "contents"],
  location: ["address", "latitude", "longitude", "title"],
  template: ["altText", "template"],
  video: ["originalContentUrl", "previewImageUrl", "trackingId"],
} as const;

/** Build and check the message for one native postable shape. */
function nativeMessage(
  key: Exclude<NativeKey, "lineMessages" | "text">,
  postable: UnknownRecord,
  quoteToken: string | undefined
): LineOutboundMessage {
  const value = postable[key];
  let candidate: UnknownRecord;

  switch (key) {
    case "image": {
      // `{ image: "https://…" }` is shorthand for one URL used for both sizes.
      const image =
        typeof value === "string"
          ? { originalContentUrl: value }
          : expectRecord(value, key);
      candidate = {
        originalContentUrl: encodeUrl(image.originalContentUrl),
        previewImageUrl: encodeUrl(
          image.previewImageUrl ?? image.originalContentUrl
        ),
        type: "image",
      };
      break;
    }
    case "imagemap":
      candidate = toImagemapMessage(expectRecord(value, key));
      break;
    case "sticker":
      // `resourceType`, echoed from an inbound sticker, is not part of an
      // outbound sticker message, so only the IDs are sent.
      candidate = {
        ...pick(expectRecord(value, key), ["packageId", "stickerId"]),
        type: "sticker",
      };
      if (quoteToken !== undefined) {
        candidate.quoteToken = quoteToken;
      }
      break;
    default:
      // These shapes are built here, so their URLs are encoded like a
      // builder's; Flex and location messages carry none of these fields.
      candidate = {
        ...encodeFields(
          pick(expectRecord(value, key), NATIVE_FIELDS[key]),
          MEDIA_URL_FIELDS
        ),
        type: key,
      };
      if (key === "template") {
        candidate.template = encodeTemplate(candidate.template);
      }
  }
  return checkedMessage(candidate, key);
}

/**
 * Convert an object-literal native postable into LINE messages.
 *
 * Accepts the shapes other LINE adapters for Chat SDK accept, so bots written
 * for them work unchanged:
 *
 * - `{ text, quoteToken?, mentions?, emojis? }` — see {@link lineText}
 * - `{ raw, quoteToken?, mentions?, emojis? }` with at least one LINE option
 *   (a plain `{ raw }` is a Chat SDK postable)
 * - `{ flex: { altText, contents } }`
 * - `{ image: { originalContentUrl, previewImageUrl? } }` or `{ image: url }`
 * - `{ video: { originalContentUrl, previewImageUrl, trackingId? } }`
 * - `{ audio: { originalContentUrl, duration } }`
 * - `{ location: { title, address, latitude, longitude } }`
 * - `{ sticker: { packageId, stickerId }, quoteToken? }`
 * - `{ imagemap: LineImagemapInput }`, `{ template: { altText, template } }`
 * - `{ lineMessages: LineOutboundMessage[] }`, or a {@link LineMessagesPostable}
 * - a bare LINE message object, e.g. `{ type: "sticker", packageId, stickerId }`
 *
 * Returns copies, safe to adjust. The `{ image }`, `{ video }`, `{ audio }`,
 * `{ imagemap }`, and `{ template }` shapes are built here, so their URLs
 * come back percent-encoded, as from the builders; `{ lineMessages }` and
 * bare message objects are sent as written (see {@link validateLineMessage}).
 * Returns null for everything else — strings, `{ markdown }`, `{ raw }`,
 * `{ ast }`, `{ card }`, and card elements — so Chat SDK postables render as
 * usual.
 *
 * @throws ValidationError when a native shape is malformed, breaks a LINE
 *   limit, or carries options its message type cannot (`quoteToken` on an
 *   image, mentions on a sticker, `files` on any native shape)
 */
export function nativePostableToMessages(
  message: unknown
): LineOutboundMessage[] | null {
  if (message instanceof LineMessagesPostable) {
    return message.getPostData().messages;
  }
  if (!isRecord(message)) {
    return null;
  }
  if (typeof message.type === "string") {
    // A bare LINE message object such as `{ type: "sticker", … }`. Card
    // elements (`type: "card"`) and other typed objects are not LINE's.
    if (!MESSAGE_VALIDATORS.has(message.type)) {
      return null;
    }
    rejectFiles(message, `a ${message.type} message`);
    // Empty Chat SDK file lists are allowed but are not LINE properties.
    const { attachments: _attachments, files: _files, ...rest } = message;
    return [checkedMessage(rest, "message")];
  }
  if (CHAT_POSTABLE_KEYS.some((key) => key in message)) {
    return null;
  }

  const key = NATIVE_KEYS.find((candidate) => candidate in message);
  if (key === undefined) {
    // `{ raw, mentions }` is verbatim text, so its offsets hold.
    const hasTextOptions =
      message.quoteToken !== undefined ||
      message.mentions !== undefined ||
      message.emojis !== undefined;
    if (typeof message.raw !== "string" || !hasTextOptions) {
      return null;
    }
    rejectFiles(message, "raw text with LINE options");
    return [lineText(message.raw, readTextOptions(message))];
  }

  const options = readTextOptions(message);
  rejectFiles(message, key);

  if (key === "text") {
    return [lineText(expectString(message.text, "text"), options)];
  }
  if (key === "lineMessages") {
    rejectTextOptions(options, key, false);
    const list = message.lineMessages;
    validateLineMessages(list, "lineMessages");
    return list.map(copyMessage);
  }
  rejectTextOptions(options, key, key === "sticker");
  return [nativeMessage(key, message, options.quoteToken)];
}

// ---------------------------------------------------------------------------
// Helpers for the adapter
// ---------------------------------------------------------------------------

/** True for text, textV2, and sticker messages, which accept `quoteToken`. */
export function isQuotableMessage(
  message: LineOutboundMessage
): message is LineStickerMessage | LineTextMessage | LineTextV2Message {
  return QUOTABLE_TYPES.has(message.type);
}

/**
 * True when a message mentions someone. LINE only substitutes mentions in
 * replies and pushes to groups and rooms, so multicast, narrowcast, and
 * broadcast should reject these messages.
 */
export function hasMentionSubstitution(
  messages: readonly LineOutboundMessage[]
): boolean {
  return messages.some(
    (message) =>
      message.type === "textV2" &&
      Object.values(message.substitution ?? {}).some(
        (entry) => entry.type === "mention"
      )
  );
}

/**
 * The `quoteToken` on a Chat SDK postable such as
 * `{ markdown, quoteToken }`. Those render through the normal pipeline, so
 * the adapter applies the quote to the first quotable message it produces.
 *
 * @throws ValidationError when `quoteToken` is present but not a non-empty string
 */
export function postableQuoteToken(message: unknown): string | undefined {
  if (!isRecord(message) || message.quoteToken === undefined) {
    return undefined;
  }
  return expectString(message.quoteToken, "quoteToken");
}
