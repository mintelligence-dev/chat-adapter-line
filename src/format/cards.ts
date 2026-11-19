/**
 * Chat SDK card → LINE Flex Message conversion.
 *
 * A card becomes one Flex bubble laid out the way LINE's own templates are:
 * the card image as a full-width hero, a bold title and muted subtitle at the
 * top of the body, fields as two-column label/value rows, tables as a real
 * grid, and buttons stacked in the footer.
 *
 * LINE has no select menus, input fields, charts, or disabled buttons, so
 * those degrade — select options to quick replies, inputs and charts to text,
 * disabled buttons to inert labels — and each loss is reported in
 * {@link CardToFlexResult.warnings} instead of vanishing silently.
 *
 * Conversion runs in two phases. Actions are encoded once, because encoding
 * may park oversized postback payloads in state. The bubble is then assembled
 * by pure functions — and, when it exceeds LINE's 30 KB bubble limit,
 * assembled again without images, then with tables and fields collapsed to
 * text.
 *
 * Card text is Markdown, as on Slack and Google Chat: `**bold**`, `_italic_`,
 * `~~strike~~`, and `` `code` `` render as styled spans — the same rendering
 * rich answers use — and no marker is ever shown.
 *
 * Every URL is normalized before it is measured: LINE wants URLs
 * percent-encoded as UTF-8 and applies its length limits to that form, so a
 * Thai path that fits raw can still be too long to send. The limits and URL
 * rules come from `limits.ts`, shared with rich answers and native messages.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/using-flex-messages/
 * @see https://developers.line.biz/en/reference/messaging-api/#flex-message
 * @see https://developers.line.biz/en/reference/messaging-api/#url-encoding
 */

import type {
  ActionsElement,
  ButtonElement,
  ButtonStyle,
  CardChild,
  CardElement,
  ChartElement,
  DateInputElement,
  ExternalSelectElement,
  FieldElement,
  FieldsElement,
  ImageElement,
  LinkButtonElement,
  LinkElement,
  NumberInputElement,
  RadioSelectElement,
  SelectElement,
  TableAlignment,
  TableElement,
  TextElement,
  TextInputElement,
} from "chat";
import {
  cardChildToFallbackText,
  chartElementToFallbackText,
  convertEmojiPlaceholders,
} from "chat";
import {
  ACTION_TEXT_LIMIT,
  ALT_TEXT_LIMIT,
  FLEX_ACTION_LABEL_LIMIT,
  LINE_MEDIA_URL_LIMIT,
  QUICK_REPLY_ITEM_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  toActionUri,
  toFlexImageUrl,
  URI_ACTION_LIMIT,
} from "../limits";
import { encodePostback } from "../postback";
import type {
  LineAction,
  LineDatetimePickerAction,
  LineFlexBox,
  LineFlexBubble,
  LineFlexComponent,
  LineFlexMessage,
  LineQuickReplyItem,
  LineStateAdapter,
} from "../types";
import {
  COLOR_LINK,
  COLOR_MUTED,
  FLEX_BUBBLE_BYTES_LIMIT,
  flexBox,
  flexBubble,
  flexButton,
  flexByteSize,
  flexImage,
  flexRichText,
  flexSeparator,
  flexSpan,
  flexTable,
  flexText,
  truncate,
} from "./flex";
import { markdownToFlexComponents } from "./rich";

/**
 * The card limits under their earlier names, kept for existing imports. Each
 * is defined once in `limits.ts` (or `media.ts` for the URL limit) and shared
 * with rich answers and native messages:
 * - `ALT_TEXT_LIMIT` (1500): Flex Message `altText`
 * - `QUICK_REPLY_LIMIT` (13): quick reply buttons per message
 * - `QUICK_REPLY_LABEL_LIMIT` (20): quick reply labels
 * - `DISPLAY_TEXT_LIMIT` (300): postback `displayText`
 * - `URI_ACTION_LIMIT` (1000): URI action `uri`, once percent-encoded
 * - `FLEX_IMAGE_URL_LIMIT` (2000): Flex image `url`, once percent-encoded
 */
export {
  ACTION_TEXT_LIMIT as DISPLAY_TEXT_LIMIT,
  ALT_TEXT_LIMIT,
  LINE_MEDIA_URL_LIMIT as FLEX_IMAGE_URL_LIMIT,
  QUICK_REPLY_ITEM_LIMIT as QUICK_REPLY_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  URI_ACTION_LIMIT,
} from "../limits";
export { truncate } from "./flex";

/**
 * Buttons the footer shows before the rest move to quick replies. LINE sets
 * no such limit, but past four, stacked buttons push the card's content off a
 * phone screen.
 */
export const FOOTER_BUTTON_LIMIT = 4;

/** Button color for `danger` actions; LINE's own primary color is green. */
export const COLOR_DANGER = "#d93025";

/** Fill behind a disabled button's inert label. */
const COLOR_DISABLED_BACKGROUND = "#f0f0f0";

/** Alt text of last resort; LINE rejects an empty one. */
const DEFAULT_ALT_TEXT = "Card";

/** Aspect ratio of hero and body images, the proportion LINE's own templates use. */
const IMAGE_ASPECT_RATIO = "20:13";

/** Longest URL quoted verbatim in a warning. */
const WARNING_URL_LIMIT = 80;

/** Why an image URL cannot be a Flex image, for warnings. */
const FLEX_IMAGE_RULE = `Flex only shows JPEG and PNG images served over HTTPS, with URLs of up to ${LINE_MEDIA_URL_LIMIT} characters`;

/** Why a URL cannot be a URI action, for warnings. */
const URI_ACTION_RULE = `LINE only opens http, https, line, and tel links of up to ${URI_ACTION_LIMIT} characters once percent-encoded`;

/** Separator between cells when a table collapses to text. */
const CELL_SEPARATOR = " | ";

/** The date picker's `initial` format. */
const LINE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Earliest year the LINE date picker accepts. */
const DATE_PICKER_MIN_YEAR = 1900;

/** Latest year the LINE date picker accepts. */
const DATE_PICKER_MAX_YEAR = 2100;

/** Flex `align` value for each Chat SDK table alignment. */
const FLEX_ALIGN: Record<TableAlignment, "center" | "end" | "start"> = {
  center: "center",
  left: "start",
  right: "end",
};

/** Options for {@link cardToFlex}. */
export interface CardToFlexOptions {
  /** Text shown in notifications, chat lists, and clients that cannot render Flex. */
  altText: string;
  /** State adapter used to park oversized postback payloads. */
  state: LineStateAdapter | null;
}

/** Result of {@link cardToFlex}. */
export interface CardToFlexResult {
  /** The Flex message to send. */
  message: LineFlexMessage;
  /**
   * True when the bubble exceeds LINE's 30 KB limit even after dropping
   * images and collapsing tables. Send text instead; `quickReplies` then
   * carries every button, footer buttons first, so none are lost.
   */
  oversized: boolean;
  /** Quick replies for actions the bubble could not host, at most 13. */
  quickReplies: LineQuickReplyItem[];
  /** One reason per element LINE could not show as written. */
  warnings: string[];
}

/** One option flattened out of a select or radio-select element. */
export interface CardSelectOption {
  /** ID of the select the option belongs to; dispatched as the action ID. */
  id: string;
  /** Option label. */
  label: string;
  /** Option value; dispatched as the action value. */
  value: string;
}

/**
 * An action child LINE has no equivalent for: a text, number, or
 * external-select input, or a type newer than this adapter.
 */
export interface UnsupportedActionElement {
  id?: string;
  label?: string;
  placeholder?: string;
  type: string;
}

/** One interactive element found in a card, in document order. */
export type CardAction =
  | { element: ButtonElement; kind: "button" }
  | { element: DateInputElement; kind: "date-picker" }
  | { element: LinkButtonElement; kind: "link-button" }
  | { element: RadioSelectElement | SelectElement; kind: "select" }
  | { element: UnsupportedActionElement; kind: "unsupported" };

/** Result of {@link collectActions}. */
export interface CollectedActions {
  /** Every interactive element, in document order. */
  actions: CardAction[];
  /** Buttons and link buttons, in document order. */
  buttons: (ButtonElement | LinkButtonElement)[];
  /** Select and radio-select options, flattened, in document order. */
  selects: CardSelectOption[];
}

/**
 * Children an `Actions` element can hold at runtime. The SDK types four, but
 * JSX `<Actions>` does not validate its children, so modal inputs reach
 * adapters too.
 */
type ActionChild =
  | ActionsElement["children"][number]
  | DateInputElement
  | ExternalSelectElement
  | NumberInputElement
  | TextInputElement;

/** Records why an element could not be shown as written. */
type Warn = (message: string) => void;

/** Which parts of the card to render; later degrade steps turn parts off. */
interface RenderMode {
  /** Render tables and fields as compact text instead of grids and rows. */
  compact: boolean;
  /** Keep the hero and image children. */
  images: boolean;
}

/** An encoded action, ready for the footer or the quick reply bar. */
interface ActionSlot {
  /** Footer component; absent for select options. */
  button?: LineFlexComponent;
  /** Label, for warnings. */
  label: string;
  /** Buttons prefer the footer; select options only exist as quick replies. */
  placement: "footer" | "quick-reply";
  /** Quick reply form; absent for disabled buttons, which a quick reply cannot show. */
  quickReply?: LineQuickReplyItem;
}

const FULL_RENDER: RenderMode = { compact: false, images: true };

/** Ways to shrink a bubble that exceeds the size limit, tried in order. */
const DEGRADE_STEPS: { mode: RenderMode; note: string }[] = [
  { mode: { compact: false, images: false }, note: "images were dropped" },
  {
    mode: { compact: true, images: false },
    note: "tables and fields were collapsed to text",
  },
];

/** Warning sink for degrade passes, whose element warnings were already recorded. */
const ignoreWarning: Warn = () => undefined;

/**
 * Convert a card into a Flex message plus any overflow quick replies.
 *
 * @param card - The card element to render
 * @param options - Alt text and the state adapter for parked postbacks
 * @throws ValidationError when an action ID is empty, or too long for a
 *   postback with no state adapter to park it in
 */
export async function cardToFlex(
  card: CardElement,
  options: CardToFlexOptions
): Promise<CardToFlexResult> {
  const warnings: string[] = [];
  const warn: Warn = (message) => {
    if (!warnings.includes(message)) {
      warnings.push(message);
    }
  };

  const { actions } = collectActions(card.children);
  const slots = await encodeActions(actions, options.state, warn);
  const footerSlots = slots
    .filter((slot) => slot.placement === "footer")
    .slice(0, FOOTER_BUTTON_LIMIT);
  const footer = footerSlots.flatMap((slot) =>
    slot.button ? [slot.button] : []
  );

  const { bubble, oversized } = fitBubble(card, footer, warn);
  const quickReplies = quickRepliesFor(slots, footerSlots, oversized, warn);

  return {
    message: {
      altText: altTextFor(card, options.altText),
      contents: bubble,
      type: "flex",
    },
    oversized,
    quickReplies,
    warnings,
  };
}

/**
 * Collect every interactive element in a card, at any nesting depth.
 *
 * @param children - The card's children
 */
export function collectActions(children: CardChild[]): CollectedActions {
  const actions: CardAction[] = [];

  const walk = (nodes: unknown[]): void => {
    for (const node of elementsIn(nodes)) {
      const element = node as CardChild;
      if (element.type === "section") {
        walk(element.children);
      } else if (element.type === "actions") {
        for (const child of elementsIn(element.children)) {
          actions.push(classifyAction(child as ActionChild));
        }
      }
    }
  };
  walk(children);

  const buttons: (ButtonElement | LinkButtonElement)[] = [];
  const selects: CardSelectOption[] = [];
  for (const action of actions) {
    if (action.kind === "button" || action.kind === "link-button") {
      buttons.push(action.element);
    } else if (action.kind === "select") {
      for (const option of action.element.options) {
        selects.push({
          id: action.element.id,
          label: option.label,
          value: option.value,
        });
      }
    }
  }

  return { actions, buttons, selects };
}

/** Name an action child by what LINE can do with it. */
function classifyAction(child: ActionChild): CardAction {
  switch (child.type) {
    case "button":
      return { element: child, kind: "button" };
    case "link-button":
      return { element: child, kind: "link-button" };
    case "select":
    case "radio_select":
      return { element: child, kind: "select" };
    case "date_input":
      return { element: child, kind: "date-picker" };
    default:
      return {
        element: child as unknown as UnsupportedActionElement,
        kind: "unsupported",
      };
  }
}

// ---------------------------------------------------------------------------
// Phase A: encode actions (async, runs once)
// ---------------------------------------------------------------------------

/** Encode every action into footer and quick-reply forms. */
async function encodeActions(
  actions: CardAction[],
  state: LineStateAdapter | null,
  warn: Warn
): Promise<ActionSlot[]> {
  const slots: ActionSlot[] = [];
  for (const action of actions) {
    switch (action.kind) {
      case "button":
        slots.push(await buttonSlot(action.element, state, warn));
        break;
      case "link-button": {
        const slot = linkButtonSlot(action.element, warn);
        if (slot) {
          slots.push(slot);
        }
        break;
      }
      case "date-picker":
        slots.push(await datePickerSlot(action.element, state, warn));
        break;
      case "select":
        slots.push(...(await selectSlots(action.element, state, warn)));
        break;
      default:
        warn(unsupportedActionWarning(action.element));
    }
  }
  return slots;
}

/**
 * A button becomes a postback.
 *
 * `callbackUrl` needs no handling here: Chat SDK swaps it for a token in
 * `value` before the card reaches the adapter, and the value round-trips
 * byte-exact. `tooltip` is Teams-only.
 */
async function buttonSlot(
  button: ButtonElement,
  state: LineStateAdapter | null,
  warn: Warn
): Promise<ActionSlot> {
  const label = labelOf(button.label, button.id);

  if (button.disabled) {
    warn(
      `Button "${label}" is disabled; Flex buttons cannot be, so it is shown as an inert label.`
    );
    return { button: inertButton(label), label, placement: "footer" };
  }
  if (button.actionType === "modal") {
    warn(
      `Button "${label}" opens a modal, which LINE cannot show; it sends a regular postback.`
    );
  }

  const { data, encoding } = await encodePostback(
    button.id,
    button.value,
    state
  );
  if (encoding === "value-dropped") {
    warn(valueDroppedWarning(label));
  }

  const displayText = truncate(label, ACTION_TEXT_LIMIT);
  const { props, style } = appearanceOf(button.style);
  return {
    button: flexButton(
      {
        data,
        displayText,
        label: truncate(label, FLEX_ACTION_LABEL_LIMIT),
        type: "postback",
      },
      style,
      props
    ),
    label,
    placement: "footer",
    quickReply: quickReplyOf({
      data,
      displayText,
      label: truncate(label, QUICK_REPLY_LABEL_LIMIT),
      type: "postback",
    }),
  };
}

/** A link button becomes a URI action, or text when LINE cannot open its URL. */
function linkButtonSlot(
  button: LinkButtonElement,
  warn: Warn
): ActionSlot | null {
  const label = labelOf(button.label, button.url);
  const uri = toActionUri(button.url);

  if (!uri) {
    // renderActionPrompts shows the label and URL as body text instead; both
    // decide with toActionUri, so the link never shows twice or vanishes.
    warn(`Link button "${label}" shown as text: ${URI_ACTION_RULE}.`);
    return null;
  }

  const { props, style } = appearanceOf(button.style);
  return {
    button: flexButton(
      { label: truncate(label, FLEX_ACTION_LABEL_LIMIT), type: "uri", uri },
      style,
      props
    ),
    label,
    placement: "footer",
    quickReply: quickReplyOf({
      label: truncate(label, QUICK_REPLY_LABEL_LIMIT),
      type: "uri",
      uri,
    }),
  };
}

/**
 * A date input becomes LINE's native date picker.
 *
 * The picked date arrives in `event.postback.params.date`;
 * `decodePostbackData` reports it as the action value.
 */
async function datePickerSlot(
  input: DateInputElement,
  state: LineStateAdapter | null,
  warn: Warn
): Promise<ActionSlot> {
  const label = labelOf(input.label, input.id);
  const { data } = await encodePostback(input.id, undefined, state);

  const action: LineDatetimePickerAction = {
    data,
    label: truncate(label, FLEX_ACTION_LABEL_LIMIT),
    mode: "date",
    type: "datetimepicker",
  };
  if (input.initialValue) {
    if (isPickerDate(input.initialValue)) {
      action.initial = input.initialValue;
    } else {
      warn(
        `Date input "${label}" starts empty: LINE needs an initial date between ${DATE_PICKER_MIN_YEAR}-01-01 and ${DATE_PICKER_MAX_YEAR}-12-31 as YYYY-MM-DD, got "${input.initialValue}".`
      );
    }
  }

  return {
    button: flexButton(action, "secondary"),
    label,
    placement: "footer",
    quickReply: quickReplyOf({
      ...action,
      label: truncate(label, QUICK_REPLY_LABEL_LIMIT),
    }),
  };
}

/**
 * Select and radio-select options become quick replies, the closest LINE
 * affordance; each dispatches the select's ID with the option's value.
 */
async function selectSlots(
  select: RadioSelectElement | SelectElement,
  state: LineStateAdapter | null,
  warn: Warn
): Promise<ActionSlot[]> {
  const name = labelOf(select.label, select.id);
  if (select.options.length === 0) {
    warn(`Select "${name}" has no options to offer.`);
    return [];
  }
  warn(`Select "${name}" offered as quick replies: Flex has no select menu.`);

  const slots: ActionSlot[] = [];
  for (const option of select.options) {
    const label = labelOf(option.label, option.value);
    const { data, encoding } = await encodePostback(
      select.id,
      option.value,
      state
    );
    if (encoding === "value-dropped") {
      warn(valueDroppedWarning(label));
    }
    slots.push({
      label,
      placement: "quick-reply",
      quickReply: quickReplyOf({
        data,
        displayText: truncate(label, ACTION_TEXT_LIMIT),
        label: truncate(label, QUICK_REPLY_LABEL_LIMIT),
        type: "postback",
      }),
    });
  }
  return slots;
}

/** Explain why an input element became a prompt line. */
function unsupportedActionWarning(element: UnsupportedActionElement): string {
  const name = labelOf(element.label, element.id ?? element.type);
  switch (element.type) {
    case "text_input":
    case "number_input":
      return `Input "${name}" shown as a prompt: LINE has no input fields, so the answer arrives as an ordinary message.`;
    case "external_select":
      return `External select "${name}" shown as a prompt: LINE cannot load options on demand.`;
    default:
      return element.label
        ? `Unsupported action "${element.type}" shown as text.`
        : `Unsupported action "${element.type}" omitted.`;
  }
}

function valueDroppedWarning(label: string): string {
  return `Value of "${label}" dropped: its postback exceeds LINE's 300-character limit and no state adapter is available to park it.`;
}

/** Flex button style for a Chat SDK button style. */
function appearanceOf(style: ButtonStyle | undefined): {
  props: Record<string, unknown>;
  style: "primary" | "secondary";
} {
  switch (style) {
    case "primary":
      return { props: {}, style: "primary" };
    case "danger":
      return { props: { color: COLOR_DANGER }, style: "primary" };
    default:
      return { props: {}, style: "secondary" };
  }
}

/**
 * A disabled button. Flex buttons always carry a live action, so this is a
 * box shaped like a small button holding a muted, non-interactive label.
 */
function inertButton(label: string): LineFlexComponent {
  return flexBox(
    "vertical",
    [
      flexText(label, {
        align: "center",
        color: COLOR_MUTED,
        size: "sm",
        wrap: false,
      }),
    ],
    {
      backgroundColor: COLOR_DISABLED_BACKGROUND,
      cornerRadius: "md",
      height: "40px",
      justifyContent: "center",
    }
  );
}

function quickReplyOf(action: LineAction): LineQuickReplyItem {
  return { action, type: "action" };
}

/**
 * Footer buttons first when the card goes out as text, then everything that
 * did not fit the footer — capped at {@link QUICK_REPLY_ITEM_LIMIT}.
 */
function quickRepliesFor(
  slots: ActionSlot[],
  footerSlots: ActionSlot[],
  oversized: boolean,
  warn: Warn
): LineQuickReplyItem[] {
  const rest = slots.filter((slot) => !footerSlots.includes(slot));
  const queue = oversized ? [...footerSlots, ...rest] : rest;

  const items: LineQuickReplyItem[] = [];
  const moved: string[] = [];
  const dropped: string[] = [];

  for (const slot of queue) {
    if (!slot.quickReply) {
      warn(
        oversized
          ? `Disabled button "${slot.label}" omitted from the quick replies: a quick reply cannot be disabled.`
          : `Disabled button "${slot.label}" omitted: it does not fit the footer, and a quick reply cannot be disabled.`
      );
      continue;
    }
    if (items.length >= QUICK_REPLY_ITEM_LIMIT) {
      dropped.push(slot.label);
      continue;
    }
    items.push(slot.quickReply);
    if (!oversized && slot.placement === "footer") {
      moved.push(slot.label);
    }
  }

  if (moved.length > 0) {
    warn(
      `${moved.length === 1 ? "Button" : "Buttons"} ${quoteList(moved)} moved to quick replies: the footer holds ${FOOTER_BUTTON_LIMIT} buttons.`
    );
  }
  if (dropped.length > 0) {
    warn(
      `Quick replies are capped at ${QUICK_REPLY_ITEM_LIMIT}; dropped ${quoteList(dropped)}.`
    );
  }
  return items;
}

// ---------------------------------------------------------------------------
// Phase B: assemble the bubble (pure, re-run while degrading)
// ---------------------------------------------------------------------------

/** Assemble the bubble, degrading until it fits LINE's size limit. */
function fitBubble(
  card: CardElement,
  footer: LineFlexComponent[],
  warn: Warn
): { bubble: LineFlexBubble; oversized: boolean } {
  let bubble = assembleBubble(card, footer, FULL_RENDER, warn);
  let size = flexByteSize(bubble);
  const steps: string[] = [];

  for (const step of DEGRADE_STEPS) {
    if (size <= FLEX_BUBBLE_BYTES_LIMIT) {
      break;
    }
    const smaller = assembleBubble(card, footer, step.mode, ignoreWarning);
    const smallerSize = flexByteSize(smaller);
    if (smallerSize < size) {
      steps.push(step.note);
    }
    bubble = smaller;
    size = smallerSize;
  }

  if (steps.length > 0) {
    warn(
      `Card exceeded LINE's ${FLEX_BUBBLE_BYTES_LIMIT}-byte bubble limit, so ${steps.join(" and ")}.`
    );
  }
  const oversized = size > FLEX_BUBBLE_BYTES_LIMIT;
  if (oversized) {
    warn(
      `Card is ${size} bytes even after degrading, over LINE's ${FLEX_BUBBLE_BYTES_LIMIT}-byte bubble limit; send it as text.`
    );
  }
  return { bubble, oversized };
}

function assembleBubble(
  card: CardElement,
  footer: LineFlexComponent[],
  mode: RenderMode,
  warn: Warn
): LineFlexBubble {
  // The hero sits above the body, so its warning comes first too.
  const hero = heroOf(card, mode, warn);
  const body: LineFlexComponent[] = [];
  if (card.title) {
    body.push(flexText(toUnicode(card.title), { size: "lg", weight: "bold" }));
  }
  if (card.subtitle) {
    body.push(
      flexText(toUnicode(card.subtitle), { color: COLOR_MUTED, size: "sm" })
    );
  }
  body.push(...renderChildren(card.children, mode, warn));

  return flexBubble({
    body,
    footer,
    hero,
    // "full" asks for a wider card; giga is LINE's widest bubble.
    size: card.width === "full" ? "giga" : undefined,
  });
}

/**
 * The card image as a full-width hero. A hero is decoration, so one Flex
 * cannot show is dropped rather than turned into a link above the title.
 */
function heroOf(
  card: CardElement,
  mode: RenderMode,
  warn: Warn
): LineFlexComponent | undefined {
  if (!card.imageUrl) {
    return undefined;
  }
  const url = toFlexImageUrl(card.imageUrl);
  if (!url) {
    warn(`Hero image ${quoteUrl(card.imageUrl)} omitted: ${FLEX_IMAGE_RULE}.`);
    return undefined;
  }
  return mode.images
    ? flexImage(url, { aspectMode: "cover", aspectRatio: IMAGE_ASPECT_RATIO })
    : undefined;
}

/**
 * Render children in order. JSX keeps bare text as a string
 * (`<Card>Hello</Card>`), which renders as text; `null`, `undefined`, and
 * booleans are conditional children left empty on purpose.
 */
function renderChildren(
  children: CardChild[],
  mode: RenderMode,
  warn: Warn
): LineFlexComponent[] {
  const out: LineFlexComponent[] = [];
  for (const child of listOf(children)) {
    if (typeof child === "string" || typeof child === "number") {
      out.push(...bareText(child));
    } else if (typeof child === "object" && child !== null) {
      out.push(...renderChild(child as CardChild, mode, warn));
    }
  }
  return out;
}

/** Bare JSX text as a text component; blank text renders nothing. */
function bareText(value: string | number): LineFlexComponent[] {
  const text = toUnicode(value);
  return text.trim() ? [flexText(text, { size: "sm" })] : [];
}

function renderChild(
  child: CardChild,
  mode: RenderMode,
  warn: Warn
): LineFlexComponent[] {
  switch (child.type) {
    case "text":
      return renderText(child);
    case "image":
      return renderImage(child, mode, warn);
    case "divider":
      return [flexSeparator()];
    case "link":
      return [renderLink(child, warn)];
    case "fields":
      return renderFields(child, mode);
    case "table":
      return renderTable(child, mode);
    case "chart":
      return renderChart(child, warn);
    case "section":
      return renderChildren(child.children, mode, warn);
    case "actions":
      // Buttons live in the footer; only what cannot be a button shows here.
      return renderActionPrompts(child);
    default:
      return renderUnknown(child, warn);
  }
}

/**
 * Card text is Markdown, so it renders as a rich answer's paragraphs do:
 * styled spans with no markers, a button under a paragraph for each link,
 * and lists, quotes, and code blocks with their layout. The text fallback
 * flattens the same Markdown, so both read alike. `bold` and `muted` style
 * the whole text; blank text renders nothing.
 */
function renderText(element: TextElement): LineFlexComponent[] {
  return markdownToFlexComponents(toUnicode(element.content), {
    bold: element.style === "bold",
    color: element.style === "muted" ? COLOR_MUTED : undefined,
    size: "sm",
  });
}

/**
 * A body image is content, not decoration: one Flex cannot show — an http
 * URL, a GIF — becomes a link to it, labelled with its alt text, so the
 * reader can still open it.
 */
function renderImage(
  element: ImageElement,
  mode: RenderMode,
  warn: Warn
): LineFlexComponent[] {
  const url = toFlexImageUrl(element.url);
  if (url) {
    // `fit` shows the whole image, uncropped.
    return mode.images
      ? [flexImage(url, { aspectMode: "fit", aspectRatio: IMAGE_ASPECT_RATIO })]
      : [];
  }

  const uri = toActionUri(element.url);
  if (uri) {
    warn(`Image ${quoteUrl(element.url)} shown as a link: ${FLEX_IMAGE_RULE}.`);
    return [linkText(labelOf(element.alt, element.url), uri)];
  }
  warn(`Image ${quoteUrl(element.url)} omitted: ${FLEX_IMAGE_RULE}.`);
  return [];
}

/** A link is tappable text, or plain text when LINE cannot open its URL. */
function renderLink(element: LinkElement, warn: Warn): LineFlexComponent {
  const label = labelOf(element.label, element.url);
  const uri = toActionUri(element.url);
  if (!uri) {
    warn(`Link "${label}" shown as plain text: ${URI_ACTION_RULE}.`);
    return flexText(`${label} (${element.url})`, { size: "sm" });
  }
  return linkText(label, uri);
}

/** Underlined link-colored text; Flex text components can carry an action. */
function linkText(label: string, uri: string): LineFlexComponent {
  return {
    ...flexText(label, {
      color: COLOR_LINK,
      decoration: "underline",
      size: "sm",
    }),
    action: {
      label: truncate(label, FLEX_ACTION_LABEL_LIMIT),
      type: "uri",
      uri,
    },
  };
}

/** Fields as two-column rows — muted label, value — like LINE's receipt templates. */
function renderFields(
  element: FieldsElement,
  mode: RenderMode
): LineFlexComponent[] {
  const fields = elementsIn(element.children) as FieldElement[];
  if (fields.length === 0) {
    return [];
  }
  if (mode.compact) {
    const lines = fields.map(
      (field) => `${toUnicode(field.label)}: ${toUnicode(field.value)}`
    );
    return [flexText(lines.join("\n"), { size: "sm" })];
  }
  return [flexBox("vertical", fields.map(renderFieldRow), { spacing: "sm" })];
}

function renderFieldRow(field: FieldElement): LineFlexBox {
  return flexBox(
    "baseline",
    [
      flexText(toUnicode(field.label), {
        color: COLOR_MUTED,
        flex: 2,
        size: "sm",
      }),
      flexText(toUnicode(field.value), { flex: 5, size: "sm" }),
    ],
    { spacing: "sm" }
  );
}

/**
 * Tables render as a Flex grid, with `align` and `widths` applied to its
 * columns. `gridLines`, `gridStyle`, and `verticalAlign` are Teams-only and
 * `pageSize` is Slack-only, per the SDK.
 */
function renderTable(
  element: TableElement,
  mode: RenderMode
): LineFlexComponent[] {
  const headers = listOf(element.headers).map(toUnicode);
  const rows = listOf(element.rows).map((row) => listOf(row).map(toUnicode));
  const caption = element.caption ? toUnicode(element.caption) : undefined;

  return mode.compact
    ? compactTable(headers, rows, caption)
    : styleColumns(flexTable(headers, rows, { caption }), element);
}

/**
 * A table collapsed to as few components as possible: the caption, the bold
 * header row, and one text holding every row. Cells are joined rather than
 * padded into ASCII columns, because Flex text has no monospace font and
 * padding would not line up anyway.
 */
function compactTable(
  headers: string[],
  rows: string[][],
  caption: string | undefined
): LineFlexComponent[] {
  const out: LineFlexComponent[] = [];
  if (caption) {
    out.push(flexText(caption, { size: "sm", weight: "bold" }));
  }
  if (headers.length > 0) {
    out.push(
      flexText(headers.join(CELL_SEPARATOR), { size: "xs", weight: "bold" })
    );
  }
  if (rows.length > 0) {
    out.push(
      flexText(rows.map((row) => row.join(CELL_SEPARATOR)).join("\n"), {
        size: "xs",
      })
    );
  }
  return out;
}

/**
 * Apply column alignment and relative widths to the grid rows `flexTable`
 * builds (horizontal boxes, one text cell per column). Wide tables render as
 * stacked `header: value` lines, where neither applies.
 *
 * The SDK documents `widths` as Teams-only, but a positive integer weight is
 * exactly what a Flex `flex` property takes, so LINE honors it too.
 */
function styleColumns(
  components: LineFlexComponent[],
  element: TableElement
): LineFlexComponent[] {
  const align = element.align ?? [];
  const widths = element.widths ?? [];
  if (!(align.some((value) => value !== "left") || widths.some(isWeight))) {
    return components;
  }

  for (const row of gridRows(components)) {
    for (const [index, cell] of row.contents.entries()) {
      const alignment = align[index];
      if (alignment && alignment !== "left") {
        cell.align = FLEX_ALIGN[alignment];
      }
      const weight = widths[index];
      if (weight !== undefined && isWeight(weight)) {
        cell.flex = weight;
      }
    }
  }
  return components;
}

/** The horizontal row boxes inside the grid boxes `flexTable` returns. */
function gridRows(components: LineFlexComponent[]): LineFlexBox[] {
  const rows: LineFlexBox[] = [];
  for (const component of components) {
    if (component.type !== "box") {
      continue;
    }
    for (const row of (component as LineFlexBox).contents) {
      if (row.type === "box" && (row as LineFlexBox).layout === "horizontal") {
        rows.push(row as LineFlexBox);
      }
    }
  }
  return rows;
}

/** True for a usable relative column width: a positive integer. */
function isWeight(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

/** Charts become the SDK's text fallback: a bold title over the data table. */
function renderChart(element: ChartElement, warn: Warn): LineFlexComponent[] {
  warn(
    `Chart "${element.title}" rendered as text: Flex has no chart component.`
  );
  const [title = "", ...lines] = toUnicode(
    chartElementToFallbackText(element)
  ).split("\n");
  const out = [flexText(title, { size: "sm", weight: "bold" })];
  if (lines.length > 0) {
    out.push(flexText(lines.join("\n"), { size: "xs" }));
  }
  return out;
}

/**
 * Body lines for action children that cannot be footer buttons, so their
 * prompt stays visible: a select's label and current choice above its quick
 * replies, an input's label and placeholder, or a link LINE cannot open.
 */
function renderActionPrompts(element: ActionsElement): LineFlexComponent[] {
  const out: LineFlexComponent[] = [];
  for (const node of listOf(element.children)) {
    if (typeof node === "string" || typeof node === "number") {
      out.push(...bareText(node));
      continue;
    }
    if (typeof node !== "object" || node === null) {
      continue;
    }
    const child = node as ActionChild;
    switch (child.type) {
      case "button":
      case "date_input":
        break;
      case "link-button":
        // Same test as linkButtonSlot: a link LINE cannot open is text here.
        if (!toActionUri(child.url)) {
          out.push(
            flexText(`${labelOf(child.label, child.url)} (${child.url})`, {
              size: "sm",
            })
          );
        }
        break;
      case "select":
      case "radio_select": {
        const current = child.options.find(
          (option) => option.value === child.initialOption
        );
        const placeholder =
          child.type === "select" ? child.placeholder : undefined;
        out.push(...promptLine(child.label, current?.label ?? placeholder));
        break;
      }
      case "text_input":
      case "number_input":
      case "external_select":
        out.push(...promptLine(child.label, child.placeholder));
        break;
      default: {
        const { label } = child as unknown as UnsupportedActionElement;
        if (typeof label === "string" && label.trim()) {
          out.push(flexText(toUnicode(label), { size: "sm" }));
        }
      }
    }
  }
  return out;
}

/** A bold label with an optional muted hint on the same line. */
function promptLine(
  label: string | undefined,
  hint: string | undefined
): LineFlexComponent[] {
  const text = toUnicode(label ?? "").trim();
  const detail = toUnicode(hint ?? "").trim();
  if (!detail) {
    return text ? [flexText(text, { size: "sm", weight: "bold" })] : [];
  }
  if (!text) {
    return [flexText(detail, { color: COLOR_MUTED, size: "sm" })];
  }
  return [
    flexRichText(
      [
        flexSpan(text, { weight: "bold" }),
        flexSpan(`  ${detail}`, { color: COLOR_MUTED }),
      ],
      { size: "sm" }
    ),
  ];
}

/** A child type newer than this adapter: show the SDK's fallback text. */
function renderUnknown(child: CardChild, warn: Warn): LineFlexComponent[] {
  const { type } = child as { type?: unknown };
  const text = cardChildToFallbackText(child);
  if (!text) {
    warn(`Unsupported card element "${String(type)}" omitted.`);
    return [];
  }
  warn(`Unsupported card element "${String(type)}" rendered as text.`);
  return [flexText(toUnicode(text), { size: "sm" })];
}

// ---------------------------------------------------------------------------
// Text and URL helpers
// ---------------------------------------------------------------------------

/**
 * Replace Chat SDK emoji placeholders (`{{emoji:thumbs_up}}`) with Unicode,
 * which LINE renders natively. The SDK has no `line` key; `gchat` is its
 * plain-Unicode target.
 *
 * Takes any value: cards built without TypeScript often hold numbers — a
 * quantity column, a numeric field — which would otherwise crash here.
 */
function toUnicode(text: unknown): string {
  return convertEmojiPlaceholders(asText(text), "gchat");
}

/** A value as display text: numbers spelled out, nothing for null. */
function asText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return value === null || value === undefined ? "" : String(value);
}

/** An array property, or an empty array when a hand-built element lacks it. */
function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The element objects in a children array. A builder call such as
 * `[flag && Text("…")]` leaves `false` or `null` behind; those render
 * nothing, on purpose.
 */
function elementsIn(children: unknown): object[] {
  return listOf(children).filter(
    (child): child is object => typeof child === "object" && child !== null
  );
}

/** A visible label: the element's own, else a fallback such as its ID. */
function labelOf(label: string | undefined, fallback: string): string {
  return toUnicode(label).trim() || asText(fallback).trim() || "…";
}

/** Alt text: the caller's, else the title or subtitle, within LINE's limit. */
function altTextFor(card: CardElement, altText: string): string {
  const text =
    [altText, card.title, card.subtitle]
      .map((candidate) => toUnicode(candidate ?? "").trim())
      .find((candidate) => candidate.length > 0) ?? DEFAULT_ALT_TEXT;
  return truncate(text, ALT_TEXT_LIMIT);
}

/** True for a real calendar date the LINE date picker accepts. */
function isPickerDate(value: string): boolean {
  const match = LINE_DATE.exec(value);
  if (!match) {
    return false;
  }
  const [year, month, day] = match.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  if (year < DATE_PICKER_MIN_YEAR || year > DATE_PICKER_MAX_YEAR) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function quoteUrl(url: string): string {
  return `"${truncate(url, WARNING_URL_LIMIT)}"`;
}

function quoteList(labels: string[]): string {
  return labels.map((label) => `"${label}"`).join(", ");
}
