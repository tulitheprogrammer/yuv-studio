// One description of what each edit operation in shared/ops.ts accepts.
//
// Both doors into the timeline read this file: the REST route POST /api/projects/:id/ops validates its
// arguments with it (server/index.ts), and the MCP tools build their inputSchema from it (server/mcp.ts).
// There is no second shape list, so a field one door accepts the other accepts too.
//
// A shape here is deliberately no stricter than the operation behind it. Where the operation tolerates
// something - an optional argument it defaults, a number sent as a numeric string - the shape tolerates
// it too, because a caller that works today must keep working. What the shapes are for is the argument
// that is simply wrong: a time of "abc", a layout name that does not exist, a blend mode that is not one.
//
// Three habits of the operations are part of what they accept:
//  - Optional fields are read with `?? default`, so a client may send null for "not set". Optional
//    fields here are nullish.
//  - Numbers are read with Number() and ordinary arithmetic, so "1.5" has always worked. Numbers here
//    take a number, or a string that is exactly a number. A string that is not a number is left as it
//    is, so it fails with the usual `expected number, received string`.
//  - A few fields are required by the operation to exist, but default them when absent (a clip patch,
//    a caption's text, a list of clips to delete). The MCP tools keep those required to match the
//    documented tool surface; the REST route fills the same default the operation would, and
//    `REST_DEFAULTS` below is that list, in one place.
// Objects are loose: a key this map does not know reaches the operation untouched, so an argument added
// later needs no change here to keep working. Validation never rewrites the arguments (the doors pass the
// original args on), so nothing that arrives today arrives differently.
import { z } from 'zod';
import { EASES } from './geometry';
import { CAPTION_PRESETS, LAYOUTS, TRANSITIONS } from './presets';
import type { OpName } from './ops';

const oneOf = <T extends string>(values: readonly T[]) => z.enum(values as unknown as [T, ...T[]]);

/** A number, or a string that is exactly a number (see the note at the top). */
const num = () =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v), z.number());

const numOpt = () => num().nullish();
const strOpt = () => z.string().nullish();
const boolOpt = () => z.boolean().nullish();

/** x, y, scale, rotation, opacity. Loose, so a transform field added later passes through. */
const transform = z.looseObject({
  x: numOpt(),
  y: numOpt(),
  scale: numOpt(),
  rotation: numOpt(),
  opacity: numOpt(),
});

/** brightness, contrast, saturation, blur. */
const fx = z.looseObject({
  brightness: numOpt(),
  contrast: numOpt(),
  saturation: numOpt(),
  blur: numOpt(),
});

const transition = z.looseObject({
  type: oneOf(TRANSITIONS.map((t) => t.id)).nullish(),
  duration: numOpt(),
});

/**
 * Style overrides for titles and captions, left fully open on purpose. It is a grab bag of a dozen
 * optional look fields (fontFamily, highlight, animIn, gradient, shadow...), it is only ever read to
 * paint text, and a wrong value there cannot corrupt the timeline the way a wrong clip time does.
 * Typing it here would risk rejecting looks the operations accept today, for no gain.
 */
const style = z.looseObject({});

const blend = () => z.enum(['normal', 'screen', 'multiply', 'overlay', 'lighten']);

/** What update_clip (and edit_caption) accept in their patch. Loose: fields not listed still pass. */
const clipPatch = z.looseObject({
  start: numOpt(),
  duration: numOpt(),
  in: numOpt(),
  speed: numOpt(),
  volume: numOpt(),
  muted: boolOpt(),
  fadeIn: numOpt(),
  fadeOut: numOpt(),
  text: strOpt(),
  name: strOpt(),
  blend: blend().nullish(),
  transform: transform.nullish(),
  fx: fx.nullish(),
  tin: transition.nullish(),
  tout: transition.nullish(),
  style: style.nullish(),
  keyframes: z.array(z.looseObject({ t: numOpt(), ease: oneOf(EASES).nullish() })).nullish(),
});

/** What update_track accepts in its patch. `index` moves the layer. */
const trackPatch = z.looseObject({ name: strOpt(), muted: boolOpt(), hidden: boolOpt(), index: numOpt() });

const brandColors = z.looseObject({ primary: strOpt(), accent: strOpt(), light: strOpt(), dark: strOpt() });
const brandFonts = z.looseObject({ heading: strOpt(), body: strOpt() });
const brandFields = {
  id: strOpt(),
  name: strOpt(),
  colors: brandColors.nullish(),
  fonts: brandFonts.nullish(),
  captionPreset: oneOf(CAPTION_PRESETS.map((p) => p.id)).nullish(),
  cta: strOpt(),
};

/** Every op in shared/ops.ts, with the arguments it accepts. `satisfies` keeps the two tables in step. */
export const OP_ARGS = {
  set_project: z.looseObject({ name: strOpt(), width: numOpt(), height: numOpt(), fps: numOpt() }),
  reshape: z.looseObject({ width: num(), height: num(), mode: z.enum(['fill', 'fit']).nullish() }),
  add_track: z.looseObject({ kind: z.enum(['video', 'audio', 'text', 'caption']), name: strOpt() }),
  remove_track: z.looseObject({ trackId: z.string() }),
  update_track: z.looseObject({ trackId: z.string(), patch: trackPatch }),
  move_track: z.looseObject({ trackId: z.string(), index: num() }),
  add_clip: z.looseObject({
    assetId: z.string(),
    start: numOpt(),
    trackId: strOpt(),
    broll: boolOpt(),
    in: numOpt().describe('Offset into the source, seconds'),
    duration: numOpt(),
  }),
  add_text: z.looseObject({
    text: z.string(),
    preset: strOpt(),
    start: num(),
    duration: numOpt(),
    trackId: strOpt(),
    /** The MCP add_text tool takes x, y and scale as a shortcut and folds them into transform. */
    x: numOpt(),
    y: numOpt(),
    scale: numOpt(),
    transform: transform.nullish(),
    style: style.nullish().describe('Overrides: fontFamily, fontWeight, fontSize, color, bgColor, strokeColor, strokeWidth, animIn, animOut...'),
  }),
  update_clip: z.looseObject({ clipId: z.string(), patch: clipPatch }),
  set_keyframe: z.looseObject({
    clipId: z.string(),
    time: num().describe('Timeline time, seconds'),
    transform: transform.nullish(),
    ease: oneOf(EASES).nullish(),
  }),
  remove_keyframes: z.looseObject({ clipId: z.string(), time: numOpt() }),
  add_zoom: z.looseObject({
    clipId: z.string(),
    start: numOpt().describe('Timeline time the zoom starts. Default: the start of the clip'),
    end: numOpt().describe('Timeline time the picture is back to normal'),
    scale: numOpt().describe('Default 1.5'),
    x: numOpt(),
    y: numOpt(),
    ramp: numOpt().describe('Seconds each move takes. Default 0.6'),
    ease: oneOf(EASES).nullish().describe('Default ease-in-out'),
  }),
  apply_layout: z.looseObject({ layout: oneOf(LAYOUTS.map((l) => l.id)) }),
  set_watermark: z.looseObject({
    assetId: strOpt(),
    corner: z.enum(['tl', 'tr', 'bl', 'br']).nullish(),
    size: numOpt(),
    opacity: numOpt(),
    margin: numOpt(),
    remove: boolOpt(),
  }),
  set_brand_style: z.looseObject({ ...brandFields, remove: boolOpt(), brand: z.looseObject(brandFields).nullish() }),
  add_bumper: z.looseObject({ kind: z.enum(['intro', 'outro']), logoAssetId: strOpt(), backgroundAssetId: strOpt(), duration: numOpt(), text: strOpt() }),
  insert_clip: z.looseObject({
    clipId: z.string(),
    start: num().describe('Timeline time to put it in at'),
    trackId: strOpt(),
    ripple: boolOpt(),
    /** Where the clip was before a drag; the op falls back to the clip's current place when absent. */
    from: z.looseObject({ trackId: z.string(), start: num() }).nullish(),
  }),
  set_speed: z.looseObject({ clipId: z.string(), speed: num(), ripple: boolOpt() }),
  detach_audio: z.looseObject({ clipId: z.string() }),
  move_clip_to_new_track: z.looseObject({ clipId: z.string(), where: z.enum(['above', 'below']), start: numOpt() }),
  move_clip: z.looseObject({ clipId: z.string(), start: num(), trackId: strOpt() }),
  trim_clip: z.looseObject({ clipId: z.string(), edge: z.enum(['start', 'end']), time: num() }),
  split: z.looseObject({ time: num(), clipId: strOpt(), clipIds: z.array(z.string()).nullish() }),
  delete_clips: z.looseObject({ clipIds: z.array(z.string()), clipId: strOpt(), ripple: boolOpt() }),
  cut_range: z.looseObject({ start: num(), end: num(), trackIds: z.array(z.string()).nullish() }),
  duplicate_clip: z.looseObject({ clipId: z.string() }),
  move_keyframe: z.looseObject({ clipId: z.string(), from: num(), to: num() }),
  set_blend: z.looseObject({ clipId: z.string(), blend: blend() }),
  add_overlay: z.looseObject({ assetId: z.string(), start: numOpt(), duration: numOpt(), blend: blend().nullish() }),
  set_caption_style: z.looseObject({ trackId: strOpt(), preset: strOpt(), style: style.nullish(), transform: transform.nullish() }),
  remove_asset: z.looseObject({ assetId: z.string() }),
  add_caption: z.looseObject({ start: num(), text: z.string(), duration: numOpt(), trackId: strOpt() }),
  merge_captions: z.looseObject({ clipId: z.string() }),
  replace_in_captions: z.looseObject({ find: z.string(), replace: z.string(), trackId: strOpt() }),
} satisfies Record<OpName, z.ZodType>;

/** The op names, in table order, for error messages. */
export const OP_NAMES = Object.keys(OP_ARGS) as OpName[];

export const isOpName = (name: unknown): name is OpName => typeof name === 'string' && Object.hasOwn(OP_ARGS, name);

/**
 * Arguments an operation defaults when they are absent, but which the MCP tools declare required (and
 * have for as long as they have existed). The REST route fills these before checking, so it accepts
 * exactly the calls the operations accept, e.g. `update_clip` with no patch, `delete_clips` with no
 * list, or a caption with no text. The MCP tools do not need this: the SDK rejects the absence first.
 */
export const REST_DEFAULTS: Partial<Record<OpName, Record<string, unknown>>> = {
  add_text: { text: '' },
  update_clip: { patch: {} },
  update_track: { patch: {} },
  delete_clips: { clipIds: [] },
  add_caption: { text: '' },
  replace_in_captions: { replace: '' },
};

/** Fill the defaults the operations themselves apply, without touching anything that was sent. */
export function withRestDefaults(name: string, args: unknown): Record<string, unknown> {
  const given = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const defaults = isOpName(name) ? REST_DEFAULTS[name] : undefined;
  if (!defaults) return given;
  const out = { ...given };
  for (const [key, value] of Object.entries(defaults)) if (out[key] === undefined) out[key] = value;
  return out;
}

export type OpArgsCheck = { ok: true } | { ok: false; error: string };

/**
 * Validate the arguments of one op the way the REST route does, i.e. with the defaults the operation
 * itself applies, and name the offending field:
 * `Invalid args for "add_clip": start: Invalid input: expected number, received string`.
 * The MCP tools do not call this; they use OP_ARGS directly as their inputSchema, so the MCP SDK
 * reports the very same zod message inside its -32602.
 */
export function checkOpArgs(name: string, args: unknown): OpArgsCheck {
  if (!isOpName(name)) return { ok: false, error: `Unknown op "${name}". Available: ${OP_NAMES.join(', ')}` };
  const parsed = OP_ARGS[name].safeParse(withRestDefaults(name, args));
  if (parsed.success) return { ok: true };
  const issues = parsed.error.issues;
  const fields = issues.slice(0, 3).map((i) => `${i.path.length ? i.path.join('.') : 'args'}: ${i.message}`);
  const more = issues.length > 3 ? ` (and ${issues.length - 3} more)` : '';
  return { ok: false, error: `Invalid args for "${name}": ${fields.join('; ')}${more}` };
}
