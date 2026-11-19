/**
 * LINE message-object limits and URL rules, in one place.
 *
 * Cards (`cards.ts`), rich Markdown answers (`rich.ts`), and the native
 * message builders and validator (`messages.ts`) all emit actions, quick
 * replies, alt text, links, and image URLs. Each takes the shared limits and
 * URL rules from this module, so a link a card makes tappable is tappable in
 * a rich answer too, and `uriAction` accepts it.
 *
 * Every number is defined once: the Flex limits in `flex.ts`, the 2000-character
 * URL limit in `media.ts`, the rest here. This module re-exports the first two
 * so callers need one import.
 *
 * Renderers and builders normalize a URL — percent-encoding it as LINE asks —
 * and measure that form ({@link encodeLinkUri}, {@link toActionUri},
 * {@link toFlexImageUrl}). `validateLineMessage` checks message objects as
 * written and never rewrites them, so it refuses what a builder would fix,
 * such as a space in a `tel:` URI.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#action-objects
 * @see https://developers.line.biz/en/reference/messaging-api/#quick-reply
 * @see https://developers.line.biz/en/reference/messaging-api/#url-encoding
 */

import { encodeLineUrl, LINE_MEDIA_URL_LIMIT } from "./media";

/**
 * Re-exported so every rule comes from one import:
 * - `ALT_TEXT_LIMIT` (1500): Flex, template, and imagemap `altText`
 * - `FLEX_ACTION_LABEL_LIMIT` (40): action labels inside Flex Messages
 * - `LINE_MEDIA_URL_LIMIT` (2000): every URL LINE fetches itself — media and
 *   previews, Flex images, quick reply and sender icons, template
 *   thumbnails, imagemap base URLs — counted once percent-encoded
 * - `encodeLineUrl`: the percent-encoding LINE wants for every URL
 */
export {
  FLEX_ACTION_LABEL_LIMIT,
  FLEX_ALT_TEXT_LIMIT as ALT_TEXT_LIMIT,
} from "./format/flex";
export { encodeLineUrl, LINE_MEDIA_URL_LIMIT } from "./media";

/**
 * Action labels outside Flex Messages: template buttons, quick replies, and
 * the camera, camera roll, location, and rich menu switch actions.
 */
export const ACTION_LABEL_LIMIT = 20;

/**
 * Postback `data`, `displayText`, `text`, and `fillInText`; message action
 * `text`; datetime picker and rich menu switch `data`.
 */
export const ACTION_TEXT_LIMIT = 300;

/** Most quick reply buttons one message carries. */
export const QUICK_REPLY_ITEM_LIMIT = 13;

/** Longest quick reply button label. Quick reply buttons require a label. */
export const QUICK_REPLY_LABEL_LIMIT = ACTION_LABEL_LIMIT;

/** `sender.name` limit. */
export const SENDER_NAME_LIMIT = 20;

/**
 * URI action `uri`, `altUri.desktop`, and imagemap `linkUri`, counted on the
 * percent-encoded URI.
 */
export const URI_ACTION_LIMIT = 1000;

/**
 * Schemes a URI action, or an imagemap link, may open: "The available
 * schemes are http, https, line, and tel" (Messaging API reference, URI
 * action). Links on any other scheme, `mailto:` included, stay text.
 */
export const URI_ACTION_SCHEMES: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "line:",
  "tel:",
]);

/** LINE fetches media, Flex images, icons, and thumbnails over HTTPS only. */
export const MEDIA_URL_SCHEMES: ReadonlySet<string> = new Set(["https:"]);

/** A `tel:` URI, perhaps after leading whitespace. */
const TEL_URI = /^\s*tel:/i;

/** Whitespace, which no valid URI contains. */
const WHITESPACE = /\s/;
const WHITESPACE_RUN = /\s+/g;

/**
 * Flex images must be JPEG or PNG (FlexImage in messaging-api.yml). A URL
 * whose path plainly names another format would render as a blank box.
 */
const NON_FLEX_IMAGE_PATH = /\.(?:avif|bmp|gif|heic|ico|svg|tiff?|webp)$/i;

/**
 * Percent-encode a link the way LINE wants it ({@link encodeLineUrl}), after
 * dropping the spaces people write in phone numbers. RFC 3966 allows only
 * `-`, `.`, `(`, and `)` as visual separators in a `tel:` URI, and the digits
 * dial the same without the spaces; an http or https URL has its spaces
 * percent-encoded instead.
 *
 * @example
 * ```typescript
 * encodeLinkUri("tel:+66 2 123 4567"); // "tel:+6621234567"
 * encodeLinkUri("https://example.com/my file"); // "https://example.com/my%20file"
 * ```
 *
 * @returns The encoded URI, or undefined when `value` is not an absolute URL
 */
export function encodeLinkUri(value: string): string | undefined {
  return encodeLineUrl(
    TEL_URI.test(value) ? value.replace(WHITESPACE_RUN, "") : value
  );
}

/**
 * The `uri` a URI action should carry, or undefined when LINE cannot open the
 * link: it must parse as an absolute URL on the http, https, line, or tel
 * scheme and fit {@link URI_ACTION_LIMIT} characters once encoded
 * ({@link encodeLinkUri}). Whitespace left after encoding — a space inside a
 * `line:` URI, say — also rules a link out, since LINE wants a valid URI.
 *
 * A link that only fits raw is ruled out: LINE counts the encoded form and
 * would reject the whole message.
 */
export function toActionUri(value: string): string | undefined {
  const uri = encodeLinkUri(value);
  if (
    uri === undefined ||
    !URI_ACTION_SCHEMES.has(schemeOf(uri)) ||
    uri.length > URI_ACTION_LIMIT ||
    WHITESPACE.test(uri)
  ) {
    return undefined;
  }
  return uri;
}

/**
 * The `url` a Flex image component can show, or undefined: HTTPS, at most
 * {@link LINE_MEDIA_URL_LIMIT} characters once percent-encoded, and not
 * plainly a format other than JPEG or PNG. The format check reads the path's
 * extension only; an extensionless URL is trusted.
 */
export function toFlexImageUrl(value: string): string | undefined {
  const url = encodeLineUrl(value);
  if (
    url === undefined ||
    !MEDIA_URL_SCHEMES.has(schemeOf(url)) ||
    url.length > LINE_MEDIA_URL_LIMIT ||
    WHITESPACE.test(url) ||
    NON_FLEX_IMAGE_PATH.test(new URL(url).pathname)
  ) {
    return undefined;
  }
  return url;
}

/** The scheme of a serialized URL, colon included: `https:`. */
function schemeOf(url: string): string {
  return url.slice(0, url.indexOf(":") + 1);
}
