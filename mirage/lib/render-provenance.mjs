import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parse } from 'parse5';

const buffers = new WeakMap();
const bindings = new WeakMap();
const objectSources = new WeakMap();
const PROVENANCE_ATTRIBUTE = 'data-paqvilo-source';
// The source intervals one buffer records. A table of 5000 rows (a FetchXML page) with 50 outputs stays below it. The
// text after the limit is one opaque interval, which proves nothing (pushRenderInterval).
export const RENDER_INTERVAL_LIMIT = 500_000;
const NO_CONTRIBUTORS = Object.freeze([]);

// What the toolkit adds to rendered portal output, shared by every live-versus-local comparison. Provenance annotations
// (data-paqvilo-source, data-paqvilo-script) sit on portal elements: the attribute is ignored and the element kept.
// Any other data-paqvilo-* attribute marks an element the toolkit injected (runtime and client scripts, form
// configuration, frame readiness, the PCF debugger), and data-sim-* attributes are local runtime annotations.
// Plain data, so in-page snapshot functions (page.evaluate) can receive the same definition.
export const TOOLKIT_MARKUP = Object.freeze({
  attributePattern: '^data-(?:paqvilo|sim)-',
  elementPattern: '^data-paqvilo-',
  annotations: Object.freeze([PROVENANCE_ATTRIBUTE, 'data-paqvilo-script']),
});
const toolkitAttribute = new RegExp(TOOLKIT_MARKUP.attributePattern, 'i'),
  toolkitElement = new RegExp(TOOLKIT_MARKUP.elementPattern, 'i');
/** True for an attribute only the toolkit adds to rendered markup. */
export const isToolkitAttribute = (name) => toolkitAttribute.test(name);
/** True for an element the toolkit injected, given its attribute names. */
export const isToolkitElement = (names) =>
  names.some((name) => toolkitElement.test(name) && !TOOLKIT_MARKUP.annotations.includes(name.toLowerCase()));
/** True for a response header only the local runtime sends: diagnostics, provenance, script proof and trace id. */
export const isToolkitHeader = (name) => /^x-(?:sim-|paqvilo-|trace-id$)/i.test(name);

export function scriptLineStarts(text, maxLines = 16384) {
  const lineStarts = [0];
  let truncated = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.codePointAt(index);
    if (code === 13 || code === 10 || code === 0x2028 || code === 0x2029) {
      if (code === 13 && text.codePointAt(index + 1) === 10) index++;
      if (lineStarts.length >= maxLines) {
        truncated = true;
        break;
      }
      lineStarts.push(index + 1);
    }
  }
  return { lineStarts, linesTruncated: truncated };
}
function parsedInlineScript(raw, mappings) {
  const runs = [];
  let text = '',
    cursor = 0;
  for (const match of raw.matchAll(/\r\n?|\0/g)) {
    if (match.index > cursor) {
      runs.push({ start: cursor, end: match.index, generatedStart: text.length });
      text += raw.slice(cursor, match.index);
    }
    text += match[0] === '\0' ? '\uFFFD' : '\n';
    cursor = match.index + match[0].length;
  }
  if (cursor < raw.length) {
    runs.push({ start: cursor, end: raw.length, generatedStart: text.length });
    text += raw.slice(cursor);
  }
  const normalized = [];
  let mappingsTruncated = false;
  for (const mapping of mappings)
    for (const run of runs) {
      const start = Math.max(mapping.generatedStart, run.start),
        end = Math.min(mapping.generatedEnd, run.end);
      if (end <= start) continue;
      if (normalized.length >= 4096) {
        mappingsTruncated = true;
        continue;
      }
      normalized.push({
        ...mapping,
        generatedStart: run.generatedStart + start - run.start,
        generatedEnd: run.generatedStart + end - run.start,
        sourceStart: mapping.sourceStart + start - mapping.generatedStart,
        sourceEnd: mapping.sourceStart + end - mapping.generatedStart,
      });
    }
  return { text, mappings: normalized, mappingsTruncated };
}

// traces / span: the trace store and the page's render span; each invocation then opens a render-template span under the
// enclosing invocation's span (templateSpan), else under the render span.
export function createRenderTrace({
  sourceRevision = null,
  renderId = randomUUID(),
  limits = {},
  traces = null,
  span = null,
} = {}) {
  return {
    renderId,
    sourceRevision,
    traces,
    span,
    templateSpan: null,
    source: null,
    node: null,
    invocation: null,
    ordinal: 0,
    invocations: [],
    maxIntervals: limits.intervals ?? RENDER_INTERVAL_LIMIT,
    complete: true,
  };
}

// What a buffer or a fragment recorded, by fragment: { parts, partCount, markParts, markCount, count, marked, length,
// overflow, sources, open, nested, limit }. `parts` holds intervals and replays, `count` the intervals they stand for;
// `sources` the exported sources they name and `open` those of literal text that no invocation printed yet.
const recordings = new WeakMap();
/**
 * A fragment printed at `start`, kept as a reference to its recording: a capture that appends to itself in a loop then
 * copies nothing per turn (flattenParts copies the intervals of the value that is used). `printed` (source id ->
 * invocation) and `records` are the state of the place that printed it, at that moment.
 */
class Replay {
  constructor(recording, start, printed, records) {
    this.recording = recording;
    this.start = start;
    this.printed = printed;
    this.records = records;
  }
}
const isUnprinted = (span) => span.mapping === 'literal' && span.invocationId == null && Boolean(span.sourceRefId);
function noteSource(recording, span) {
  if (span.sourceRefId) recording.sources.add(span.sourceRefId);
  if (isUnprinted(span)) recording.open.add(span.sourceRefId);
}
function recordingOf(fragment) {
  const known = recordings.get(fragment);
  if (known) return known;
  const parts = fragment.intervals ?? [],
    markParts = fragment.marks ?? [];
  const recording = {
    parts,
    partCount: parts.length,
    markParts,
    markCount: markParts.length,
    count: parts.length,
    marked: markParts.length > 0,
    sources: new Set(),
    open: new Set(),
  };
  for (const span of parts) noteSource(recording, span);
  recordings.set(fragment, recording);
  return recording;
}
/** The ids of the exported sources a fragment's intervals name, each once. */
export const fragmentSourceIds = (fragment) => [...recordingOf(fragment).sources];

/** A part's interval (or record mark) as the replays around it print it. */
function replayedSpan(span, { start, printed, records }) {
  const invocation = printed && isUnprinted(span) ? printed.get(span.sourceRefId) : null;
  const recordContexts = records ? mergeRecordContexts(span.recordContexts, records) : null;
  return {
    ...span,
    start: start + span.start,
    end: start + span.end,
    ...(invocation ? { invocationId: invocation.id } : {}),
    ...(recordContexts?.length ? { recordContexts } : {}),
  };
}
const replayedMark = (mark, { start, records }) => ({
  start: start + mark.start,
  end: start + mark.end,
  records: mergeRecordContexts(mark.records, records),
});
// The frame of a replay inside `frame`: the innermost print of a source names it, the records of every place add up.
function replayFrame({ recording, start, printed, records }, frame, marks) {
  let names = printed ?? frame.printed;
  if (printed && frame.printed) names = new Map([...frame.printed, ...printed]);
  return {
    parts: marks ? recording.markParts : recording.parts,
    at: 0,
    end: marks ? recording.markCount : recording.partCount,
    start: frame.start + start,
    printed: names,
    records: records && frame.records ? mergeRecordContexts(records, frame.records) : (records ?? frame.records),
  };
}
/**
 * The intervals (or, with `marks`, the record marks) that `parts` from index `from` on stand for, at most `limit`. A
 * loop, not a recursion: a capture built in a loop nests one replay per turn.
 */
function flattenParts(parts, end, { from = 0, limit = Infinity, marks = false } = {}) {
  const result = [];
  const frames = [{ parts, at: from, end, start: 0, printed: null, records: null }];
  while (frames.length) {
    const frame = frames.at(-1);
    if (frame.at >= frame.end) {
      frames.pop();
      continue;
    }
    const part = frame.parts[frame.at++];
    if (part instanceof Replay) {
      frames.push(replayFrame(part, frame, marks));
      continue;
    }
    if (result.length >= limit) break;
    if (frames.length === 1) result.push(part);
    else result.push(marks ? replayedMark(part, frame) : replayedSpan(part, frame));
  }
  return result;
}
function recordedIntervals({ parts, partCount, nested, overflow, length, limit }) {
  if (!nested && overflow == null && partCount === parts.length) return parts;
  const intervals = flattenParts(parts, partCount, { limit });
  if (overflow != null)
    intervals.push({ start: overflow, end: length, sourceSpan: null, mapping: 'derived', opaque: true });
  return intervals;
}

/**
 * Records one interval of the buffer's text. Past the limit nothing more is recorded: the text from there on is one
 * opaque interval, so what follows (data included) never looks like text that only the platform could have written.
 */
function pushRenderInterval(state, trace, span) {
  if (state.overflow != null) return;
  if (state.count >= trace.maxIntervals) {
    state.count++;
    state.overflow = Math.min(span.start, state.length);
    trace.complete = false;
    return;
  }
  state.count++;
  state.parts.push(span);
  noteSource(state, span);
}

// Text of another source that the code being rendered prints as it is (a snippet, a setting's value, a page copy
// through an output): the place that printed it is that code, as the include tag is for an included template.
// Returns source id -> invocation for the sources of `recording` that no invocation printed yet, or null.
function printedInvocations(recording, trace) {
  if (!recording.open.size || !trace.source || !trace.invocation || !trace.node?.span) return null;
  const callSite = renderCallSite({ source: trace.source, node: trace.node });
  if (!callSite) return null;
  const printed = new Map();
  for (const sourceRefId of recording.open) {
    if (sourceRefId === trace.source.id || trace.invocations.length >= trace.maxIntervals) continue;
    const invocation = { id: ++trace.ordinal, parentId: trace.invocation.id, sourceRefId, callSite };
    trace.invocations.push(invocation);
    printed.set(sourceRefId, invocation);
  }
  return printed.size ? printed : null;
}

function appendReplay(state, trace, recording) {
  const printed = printedInvocations(recording, trace);
  const replay = new Replay(recording, state.length, printed, trace.records?.length ? trace.records : null);
  if (recording.marked) {
    state.markParts.push(replay);
    state.marked = true;
  }
  if (!recording.count || state.overflow != null) return;
  state.count += recording.count;
  if (state.count > trace.maxIntervals) {
    state.overflow = state.length;
    trace.complete = false;
  }
  state.parts.push(replay);
  state.nested = true;
  for (const sourceRefId of recording.sources) state.sources.add(sourceRefId);
  for (const sourceRefId of recording.open) if (!printed?.has(sourceRefId)) state.open.add(sourceRefId);
}

/** Record contexts ({ sourceRefId }) of both lists, each source once, in order. */
export function mergeRecordContexts(...lists) {
  const seen = new Set(),
    merged = [];
  for (const list of lists)
    for (const context of list ?? [])
      if (context?.sourceRefId && !seen.has(context.sourceRefId)) {
        seen.add(context.sourceRefId);
        merged.push(context);
      }
  return merged;
}

// The source runs of a literal token's text ({ start, end } in the text, sourceStart in the parsed source), or null
// when the token's span does not account for every character of the text.
function literalRuns(span, text) {
  if (!span) return null;
  if (span.segments)
    return span.segments.reduce((total, run) => total + run.end - run.start, 0) === text.length &&
      span.segments.at(-1).end === text.length
      ? span.segments
      : null;
  return span.end - span.start === text.length ? [{ start: 0, end: text.length, sourceStart: span.start }] : null;
}

const IDENTITY_OFFSET_MAP = [{ start: 0, end: Number.MAX_SAFE_INTEGER, sourceStart: 0 }];

function appendMappedRenderIntervals(state, trace, text) {
  const span = trace.node.span;
  const runs = trace.node.mapping === 'literal' ? literalRuns(span, text) : null;
  // Text that is no copy of its place, such as a filter the site wrote into plain text (liquid-request-text.mjs), is derived.
  const mapping = span && !runs ? 'derived' : trace.node.mapping;
  const offsetMap = trace.source.offsetMap ?? (span?.segments ? IDENTITY_OFFSET_MAP : null);
  const maps =
    offsetMap && runs
      ? runs.flatMap((run) =>
          offsetMap.flatMap((map) => {
            const runEnd = run.sourceStart + run.end - run.start;
            const start = Math.max(run.sourceStart, map.start),
              end = Math.min(runEnd, map.end);
            return end > start
              ? [
                  {
                    start: state.length + run.start + start - run.sourceStart,
                    end: state.length + run.start + end - run.sourceStart,
                    sourceSpan: {
                      start: map.sourceStart + start - map.start,
                      end: map.sourceStart + end - map.start,
                    },
                  },
                ]
              : [];
          }),
        )
      : [{ start: state.length, end: state.length + text.length, sourceSpan: span }];
  const recordContexts = mergeRecordContexts(trace.records, trace.node.recordContexts);
  const records = recordContexts.length ? { recordContexts } : {};
  for (const mapped of maps)
    pushRenderInterval(state, trace, {
      start: state.length,
      end: state.length + text.length,
      sourceRefId: trace.source.id,
      sourceSpan: trace.node.span,
      mapping,
      invocationId: trace.invocation?.id,
      contributors: trace.node.contributors ?? NO_CONTRIBUTORS,
      ...records,
      ...mapped,
    });
}

function appendRenderBufferValue(value, state, trace) {
  const text = String(value);
  const replay = state.replay ? recordingOf(state.replay) : null;
  if (replay) appendReplay(state, trace, replay);
  else if (trace.source && trace.node) appendMappedRenderIntervals(state, trace, text);
  // The data records the pushed text was rendered for (a loop item, a record member) name the elements a platform region
  // binds (withPlatformRegion); a replayed fragment brings the marks of its own rendering.
  if (!replay?.marked && text && (trace.records?.length || trace.node?.recordContexts?.length)) {
    state.markParts.push({
      start: state.length,
      end: state.length + text.length,
      records: mergeRecordContexts(trace.records, trace.node?.recordContexts),
    });
    state.marked = true;
  }
  state.length += text.length;
}

export function createRenderBuffer(context) {
  const trace = context?.provenance;
  const out = [];
  if (!trace) return out;
  const state = {
    trace,
    length: 0,
    parts: [],
    markParts: [],
    count: 0,
    marked: false,
    nested: false,
    overflow: null,
    sources: new Set(),
    open: new Set(),
    replay: null,
  };
  buffers.set(out, state);
  Object.defineProperty(out, 'push', {
    value(...values) {
      for (const value of values) appendRenderBufferValue(value, state, trace);
      return Array.prototype.push.apply(out, values);
    },
  });
  return out;
}
/** An enumerable property whose value is computed by its first read. */
function lazyProperty(read) {
  let value;
  return { enumerable: true, configurable: true, get: () => (value ??= read()) };
}
export function renderFragment(buffer) {
  const state = buffers.get(buffer),
    text = buffer.join('');
  if (!state) return { text, intervals: [], complete: true, invocations: [] };
  const recording = {
    ...state,
    partCount: state.parts.length,
    markCount: state.markParts.length,
    limit: state.trace.maxIntervals,
  };
  const fragment = Object.defineProperties(
    { text, complete: state.trace.complete, invocations: state.trace.invocations },
    {
      intervals: lazyProperty(() => recordedIntervals(recording)),
      ...(recording.marked
        ? { marks: lazyProperty(() => flattenParts(recording.markParts, recording.markCount, { marks: true })) }
        : {}),
    },
  );
  recordings.set(fragment, recording);
  return fragment;
}
/** The part of `spans` within the first `length` characters: a span that crosses the end is cut there. */
export function clipRenderSpans(spans, length) {
  return spans.flatMap((span) => {
    if (span.end <= length) return [span];
    return span.start >= length || span.mapping === 'platform' ? [] : [headOf(span, length)];
  });
}
export function appendRenderFragment(buffer, fragment) {
  const state = buffers.get(buffer);
  if (state) state.replay = fragment;
  try {
    buffer.push(fragment.text);
  } finally {
    if (state) state.replay = null;
  }
}

/** The span, in its exported source, of the node that a trace renders; null when no source holds it. */
export function renderCallSite(previous) {
  const callerSpan = previous.node?.span;
  const callerMap = previous.source?.offsetMap?.find(
    (map) => callerSpan && map.start <= callerSpan.start && map.end >= callerSpan.end,
  );
  if (previous.source?.offsetMap) {
    if (callerMap)
      return {
        start: callerMap.sourceStart + callerSpan.start - callerMap.start,
        end: callerMap.sourceStart + callerSpan.end - callerMap.start,
      };
    return null;
  }
  return callerSpan ?? null;
}

export async function withRenderSource(context, source, run) {
  const trace = context.provenance;
  if (!trace) return run();
  // The slot of the source this context renders (liquid.mjs renderSourceFragment), read by its first invocation only.
  const slot = context.renderSlot;
  context.renderSlot = null;
  const previous = {
    source: trace.source,
    node: trace.node,
    invocation: trace.invocation,
    templateSpan: trace.templateSpan,
  };
  const callSite = renderCallSite(previous);
  const invocation = {
    id: ++trace.ordinal,
    parentId: previous.invocation?.id ?? null,
    sourceRefId: source?.id ?? null,
    callSite,
  };
  if (trace.invocations.length < trace.maxIntervals) trace.invocations.push(invocation);
  else trace.complete = false;
  trace.source = source;
  trace.node = null;
  trace.invocation = invocation;
  // A source without a reference is named by its slot ('snippet Head/Bottom'); an empty source still gets its span (the
  // slot is real work), marked empty. Under an overflow handle (a full trace: traceId, no spanId) the store refuses the span.
  const parent = previous.templateSpan ?? trace.span;
  const sourceOrigin = () => {
    if (invocation.sourceRefId) return 'export';
    if (slot?.empty || slot?.missing) return 'missing';
    return 'built-in';
  };
  const span = parent?.traceId
    ? trace.traces.start({
        kind: 'render-template',
        name: source ? [source.kind, source.name].filter(Boolean).join(' ') || source.id : (slot?.name ?? 'template'),
        module: 'liquid',
        operation: 'render',
        parentSpanId: parent.spanId ?? null,
        traceId: parent.traceId,
        attributes: {
          sourceRefId: invocation.sourceRefId,
          // Where the template text came from (D-M-4, the Rendered tab): an exported source (resolvable through
          // /_sim/api/render-sources), a built-in template or layout, or a source the export lacks (an empty slot, a
          // missing include).
          sourceOrigin: sourceOrigin(),
          ...(callSite ? { callSite: `${callSite.start}-${callSite.end}` } : {}),
          ...(slot?.empty ? { empty: true } : {}),
        },
      })
    : null;
  if (span) trace.templateSpan = span;
  try {
    return await (span ? trace.traces.run(span, run) : run());
  } catch (error) {
    span?.fail(error);
    throw error;
  } finally {
    span?.end();
    Object.assign(trace, previous);
  }
}
export async function withRenderNode(context, span, mapping, run) {
  const trace = context.provenance;
  if (!trace) return run();
  const previous = trace.node;
  trace.node = { span, mapping };
  try {
    return await run();
  } finally {
    trace.node = previous;
  }
}
/** Appends `spans` to `target`, each moved `base` characters later. */
function pushShifted(target, spans, base) {
  for (const span of spans ?? []) target.push({ ...span, start: base + span.start, end: base + span.end });
}
export function joinRenderFragments(...parts) {
  let text = '';
  const intervals = [];
  let invocations = [];
  let complete = true;
  const marks = [];
  for (const part of parts) {
    if (typeof part === 'string') text += part;
    else if (part) {
      if (part.invocations?.length) invocations = part.invocations;
      if (part.complete === false) complete = false;
      pushShifted(intervals, part.intervals, text.length);
      pushShifted(marks, part.marks, text.length);
      text += part.text;
    }
  }
  return { text, intervals, invocations, complete, ...(marks.length ? { marks } : {}) };
}
/** A host edit preserves only the proved unchanged prefix/suffix, never a text-search reassociation. */
export function transformRenderFragment(fragment, text) {
  if (fragment.text === text) return fragment;
  let prefix = 0,
    suffix = 0;
  while (prefix < fragment.text.length && prefix < text.length && fragment.text[prefix] === text[prefix]) prefix++;
  while (
    suffix < fragment.text.length - prefix &&
    suffix < text.length - prefix &&
    fragment.text.at(-1 - suffix) === text.at(-1 - suffix)
  )
    suffix++;
  const delta = text.length - fragment.text.length,
    changedEnd = fragment.text.length - suffix;
  return {
    ...fragment,
    text,
    intervals: fragment.intervals.flatMap((span) => {
      if (span.end <= prefix) return [span];
      if (span.start >= changedEnd) return [{ ...span, start: span.start + delta, end: span.end + delta }];
      // Text past the interval limit stays unknown on both sides of the change, and so is the changed text.
      return span.opaque
        ? [{ ...span, start: Math.min(span.start, prefix), end: Math.max(span.end, changedEnd) + delta }]
        : [];
    }),
  };
}

/** `span` with the given start or end; the source span, when it has one, is cut by as much. */
function cutSpan(span, { start = span.start, end = span.end }, sourceSpan) {
  return {
    ...span,
    start,
    end,
    ...(span.sourceSpan ? { sourceSpan: { ...span.sourceSpan, ...sourceSpan(span) } } : {}),
  };
}
const headOf = (span, at) =>
  cutSpan(span, { end: at }, ({ sourceSpan }) => ({ end: sourceSpan.start + at - span.start }));
const tailOf = (span, from, at, end) =>
  cutSpan(span, { start: at, end }, ({ sourceSpan }) => ({ start: sourceSpan.start + from - span.start }));

function applyOneRenderEdit(result, edit) {
  const delta = edit.text.length - (edit.end - edit.start),
    intervals = [];
  for (const span of result.intervals) {
    if (span.end <= edit.start) intervals.push(span);
    else if (span.start >= edit.end) intervals.push({ ...span, start: span.start + delta, end: span.end + delta });
    else {
      if (span.start < edit.start) intervals.push(headOf(span, edit.start));
      if (span.end > edit.end) intervals.push(tailOf(span, edit.end, edit.start + edit.text.length, span.end + delta));
    }
  }
  for (const span of edit.intervals ?? [])
    intervals.push({ ...span, start: span.start + edit.start, end: span.end + edit.start });
  return { ...result, text: result.text.slice(0, edit.start) + edit.text + result.text.slice(edit.end), intervals };
}

export function applyRenderEdits(fragment, edits) {
  const ordered = [...edits].sort((a, b) => b.start - a.start);
  if (!ordered.length) return fragment;
  if (separateEdits(fragment, ordered)) return applySeparateEdits(fragment, ordered.toReversed());
  let result = fragment;
  for (const edit of ordered) result = applyOneRenderEdit(result, edit);
  return result;
}

// Whether edits (from the last to the first) can be applied in one pass. Where two of them touch, an empty span between
// them has no side of its own: its place depends on the order they are applied in.
function separateEdits(fragment, ordered) {
  const gaps = ordered.slice(1).map((edit, index) => ordered[index].start - edit.end);
  if (gaps.every((gap) => gap > 0)) return true;
  const empty = (span) => span.start >= span.end;
  return (
    gaps.every((gap) => gap >= 0) &&
    !fragment.intervals.some(empty) &&
    !ordered.some((edit) => edit.intervals?.some(empty))
  );
}

/**
 * Edits that do not overlap, in text order, applied in one pass: the result is that of applying them one by one from the
 * end, without copying the text and every span for each of them.
 */
function applySeparateEdits(fragment, edits) {
  const pieces = [];
  // By how much the text up to each edit has moved.
  const moved = [0];
  let at = 0;
  for (const edit of edits) {
    pieces.push(fragment.text.slice(at, edit.start), edit.text);
    at = edit.end;
    moved.push(moved.at(-1) + edit.text.length - (edit.end - edit.start));
  }
  pieces.push(fragment.text.slice(at));
  // How many of the first `limit` edits stand before a span.
  const editsBefore = (span, limit) => {
    let lo = 0;
    let hi = limit;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (span.end > edits[mid].start && span.start >= edits[mid].end) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const intervals = [];
  // Adds a span, cut where one of the first `limit` edits replaces a part of it.
  const place = (span, limit) => {
    let index = editsBefore(span, limit);
    if (index === limit || span.end <= edits[index].start) {
      const delta = moved[index];
      intervals.push(delta ? { ...span, start: span.start + delta, end: span.end + delta } : span);
      return;
    }
    const add = (start, end) => {
      if (start >= end) return;
      const cut = cutSpan(span, { start, end }, ({ sourceSpan }) => ({
        ...(start > span.start ? { start: sourceSpan.start + start - span.start } : {}),
        ...(end < span.end ? { end: sourceSpan.start + end - span.start } : {}),
      }));
      intervals.push({ ...cut, start: start + moved[index], end: end + moved[index] });
    };
    let start = span.start;
    for (; index < limit && edits[index].start < span.end; index++) {
      add(start, edits[index].start);
      start = edits[index].end;
    }
    add(start, span.end);
  };
  for (const span of fragment.intervals) place(span, edits.length);
  for (let index = edits.length - 1; index >= 0; index--)
    for (const span of edits[index].intervals ?? [])
      place({ ...span, start: span.start + edits[index].start, end: span.end + edits[index].start }, index);
  return { ...fragment, text: pieces.join(''), intervals };
}

// Elements whose content the HTML tokenizer reads as text (parse5 with scripting enabled), so a `<` inside is no tag.
const RAW_TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
]);
const isSpace = (char) => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';

function scanAttributeValue(text, at) {
  const quote = text[at];
  if (quote === '"' || quote === "'") {
    const end = text.indexOf(quote, at + 1);
    return end < 0 ? null : { value: text.slice(at + 1, end), next: end + 1 };
  }
  let end = at;
  while (end < text.length && !isSpace(text[end]) && text[end] !== '>') end++;
  return { value: text.slice(at, end), next: end };
}

const skipSpaces = (text, from) => {
  let index = from;
  while (index < text.length && isSpace(text[index])) index++;
  return index;
};

// One attribute whose name starts at `at`: { name, value, next } (`next` follows the name or the value), or null when
// its quoted value is unterminated.
function scanAttribute(text, at) {
  let index = at + 1;
  while (index < text.length && !isSpace(text[index]) && !'/>='.includes(text[index])) index++;
  const name = text.slice(at, index).toLowerCase();
  let cursor = skipSpaces(text, index);
  if (text[cursor] !== '=') return { name, value: '', next: index };
  cursor = skipSpaces(text, cursor + 1);
  const scanned = scanAttributeValue(text, cursor);
  if (!scanned) return null;
  return { name, value: scanned.value, next: scanned.next };
}

// One start tag at `at` (text[at] is '<' followed by a letter): { start, end, tag, attributes }, or null when unterminated.
function scanStartTag(text, at) {
  let index = at + 1;
  while (index < text.length && !isSpace(text[index]) && text[index] !== '/' && text[index] !== '>') index++;
  const tag = text.slice(at + 1, index).toLowerCase(),
    attributes = [];
  for (;;) {
    while (index < text.length && (isSpace(text[index]) || text[index] === '/')) index++;
    if (index >= text.length) return null;
    if (text[index] === '>') return { start: at, end: index + 1, tag, attributes };
    const attribute = scanAttribute(text, index);
    if (!attribute) return null;
    attributes.push({ name: attribute.name, value: attribute.value });
    index = attribute.next;
  }
}

// Where the scan resumes after a comment, a declaration, a processing instruction or an end tag at `open`; -1 for a
// start tag candidate or a lone `<`.
function skipMarkup(text, open, next) {
  if (text.startsWith('<!--', open)) {
    const end = text.indexOf('-->', open + 4);
    return end < 0 ? text.length : end + 3;
  }
  if (next === '!' || next === '?' || next === '/') {
    const end = text.indexOf('>', open + 1);
    return end < 0 ? text.length : end + 1;
  }
  return -1;
}

// Where the scan resumes after a raw-text element's start tag: at its end tag, or the end of the text.
function rawTextEnd(text, tag, from) {
  const close = new RegExp(String.raw`</${tag}[\s/>]`, 'gi');
  close.lastIndex = from;
  const found = close.exec(text);
  return found ? found.index : text.length;
}

/** The start tags of HTML text as the HTML tokenizer reads them, outside comments and raw-text element content. */
export function scanStartTags(text) {
  const tags = [];
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open < 0) break;
    const next = text[open + 1] ?? '';
    const skipped = skipMarkup(text, open, next);
    if (skipped >= 0) index = skipped;
    else if (/[A-Za-z]/.test(next)) {
      const tag = scanStartTag(text, open);
      if (!tag) break;
      tags.push(tag);
      index = RAW_TEXT_ELEMENTS.has(tag.tag) ? rawTextEnd(text, tag.tag, tag.end) : tag.end;
    } else index = open + 1;
  }
  return tags;
}

function lastStartingAtOrBefore(rows, offset) {
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (rows[mid].start <= offset) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

/**
 * Platform intervals ({ mapping: 'platform', start, end, tag, attributes, component, sourceRefIds, contextSourceRefId,
 * recordContexts }) for the start tags of `text` (at `offset` in the buffer) that the platform generated: every tag
 * whose opening `<` no interval of an exported source (and no inner platform region, and no text past the interval
 * limit) already accounts for.
 * `platform` is { component, sourceRefIds?, contextSourceRefId?, recordContexts? } or a function of the scanned tag that
 * returns one (null leaves the tag unbound). `intervals` are the buffer's intervals over the text, `marks` its record
 * marks ({ start, end, records }).
 */
export function platformTagIntervals(text, platform, { offset = 0, intervals = [], marks = [] } = {}) {
  const tags = scanStartTags(text);
  const owned = new Set();
  for (const span of intervals) {
    if (span.mapping !== 'platform' && !span.sourceRefId && !span.opaque) continue;
    let index = lastStartingAtOrBefore(tags, span.start - offset - 1) + 1;
    for (; index < tags.length && tags[index].start + offset < span.end; index++) owned.add(index);
  }
  const sortedMarks = [...marks].sort((a, b) => a.start - b.start);
  const result = [];
  tags.forEach((tag, index) => {
    if (owned.has(index)) return;
    const descriptor = typeof platform === 'function' ? platform(tag) : platform;
    if (!descriptor?.component?.key) return;
    const start = tag.start + offset;
    const at = lastStartingAtOrBefore(sortedMarks, start);
    const mark = sortedMarks[at];
    // Records whose values the start tag itself writes (an attribute value from a placement, an ad, a poll).
    const inner = [];
    for (let next = at + 1; next < sortedMarks.length && sortedMarks[next].start < tag.end + offset; next++)
      inner.push(sortedMarks[next].records);
    const recordContexts = mergeRecordContexts(
      descriptor.recordContexts,
      mark && mark.end > start ? mark.records : null,
      ...inner,
    );
    const id = tag.attributes.find((attribute) => attribute.name === 'id');
    result.push({
      start,
      end: tag.end + offset,
      mapping: 'platform',
      tag: tag.tag,
      attributes: id && !id.value.includes('&') ? [id] : [],
      component: descriptor.component,
      sourceRefIds: [...new Set((descriptor.sourceRefIds ?? []).filter(Boolean))],
      ...(descriptor.contextSourceRefId ? { contextSourceRefId: descriptor.contextSourceRefId } : {}),
      ...(descriptor.host ? { host: descriptor.host } : {}),
      ...(descriptor.generatedByInclude ? { generatedByInclude: true } : {}),
      ...(recordContexts.length ? { recordContexts } : {}),
    });
  });
  return result;
}

/** A fragment of platform-generated markup: every start tag bound to the platform component that generated it. */
export function platformFragment(text, platform) {
  const value = String(text ?? '');
  return { text: value, intervals: value ? platformTagIntervals(value, platform) : [] };
}

/** The same fragment with platform intervals added for the start tags no exported source accounts for. */
export function withPlatformTags(fragment, platform) {
  const added = platformTagIntervals(fragment.text, platform, {
    intervals: fragment.intervals,
    marks: fragment.marks,
  });
  return added.length ? { ...fragment, intervals: [...fragment.intervals, ...added] } : fragment;
}

/**
 * Runs `run` (which renders into `out`) as a platform region: afterwards every start tag it wrote that no exported
 * source accounts for is bound to `platform` ({ component, sourceRefIds? } or a function of the tag). The context of a
 * region is the exported source that rendered it, or that of the enclosing region.
 */
export async function withPlatformRegion(context, out, platform, run) {
  const trace = context?.provenance,
    state = buffers.get(out);
  if (!trace || !state) return run();
  const startLength = state.length,
    startIndex = out.length,
    startParts = state.parts.length,
    startMarks = state.markParts.length;
  const contextSourceRefId = trace.source?.id ?? trace.platformContext ?? null;
  // A runtime template standing in for an exported record without text (liquid.mjs generatedByInclude): its tags are
  // the include tag's, at that tag's place in the source that rendered it.
  const callSite =
    platform?.generatedByInclude && trace.source?.id
      ? renderCallSite({ source: trace.source, node: trace.node })
      : null;
  if (callSite)
    platform = { ...platform, host: { sourceRefId: trace.source.id, start: callSite.start, end: callSite.end } };
  const previous = trace.platformContext;
  trace.platformContext = contextSourceRefId;
  try {
    return await run();
  } finally {
    trace.platformContext = previous;
    const text = out.slice(startIndex).join('');
    // Past the interval limit the writer of a tag is not known, so none is bound to the platform.
    if (state.overflow == null && text.length === state.length - startLength) {
      const withContext = (descriptor) =>
        descriptor && !descriptor.contextSourceRefId && contextSourceRefId
          ? { ...descriptor, contextSourceRefId }
          : descriptor;
      const added = platformTagIntervals(
        text,
        typeof platform === 'function' ? (tag) => withContext(platform(tag)) : withContext(platform),
        {
          offset: startLength,
          intervals: flattenParts(state.parts, state.parts.length, { from: startParts }),
          marks: flattenParts(state.markParts, state.markParts.length, { from: startMarks, marks: true }),
        },
      );
      for (const span of added) pushRenderInterval(state, trace, span);
    }
  }
}

const recordSources = new WeakMap();
/** Names the data records ({ sourceRefId }) an object of the Liquid model stands for (a web link, a page, a marker). */
export function setRecordSources(object, records) {
  const list = (records ?? []).filter((record) => record?.sourceRefId);
  if (object && typeof object === 'object' && list.length) recordSources.set(object, list);
}
export const recordSourcesOf = (object) =>
  object && typeof object === 'object' ? (recordSources.get(object) ?? null) : null;

/** Runs `run` with `records` added to the data records the current output is rendered for. */
export async function withRenderRecords(context, records, run) {
  const trace = context?.provenance;
  if (!trace || !records?.length) return run();
  const previous = trace.records;
  trace.records = mergeRecordContexts(previous, records);
  try {
    return await run();
  } finally {
    trace.records = previous;
  }
}

/**
 * The one edit ({ start, end, text } in `before`) that turns `before` into `after`, for a host change of one contiguous
 * region (an inserted or replaced element). The unchanged prefix ends after a tag's `>` and the unchanged suffix starts
 * at a `<`, so an edit never splits a start tag between old and new markup (an inserted `<li>` before an existing
 * `<li>` is the inserted element, not a rotation of the two).
 */
export function markupEdit(before, after) {
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  if (prefix === before.length && prefix === after.length) return null;
  while (prefix > 0 && before[prefix - 1] !== '>') prefix--;
  let suffix = 0;
  while (suffix < limit - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
  while (suffix > 0 && before[before.length - suffix] !== '<') suffix--;
  return { start: prefix, end: before.length - suffix, text: after.slice(prefix, after.length - suffix) };
}
export function setBindingFragment(scope, name, fragment) {
  if (!bindings.has(scope)) bindings.set(scope, new Map());
  if (fragment) bindings.get(scope).set(String(name).toLowerCase(), fragment);
  else bindings.get(scope).delete(String(name).toLowerCase());
}
export function getBindingFragment(context, name) {
  if (!/^[\w-]+$/.test(name ?? '')) return null;
  for (const scope of context.scopes) if (scope.has(name)) return bindings.get(scope)?.get(name.toLowerCase()) ?? null;
  return null;
}
export function setObjectSource(object, properties, source) {
  if (!source) return;
  if (!objectSources.has(object)) objectSources.set(object, new Map());
  for (const property of properties) objectSources.get(object).set(property, source);
}
export function objectSourceFragment(object, property, value) {
  const source = objectSources.get(object)?.get(property);
  if (!source || typeof value !== 'string' || (source.renderedText ?? source.text) !== value) return null;
  const offsets = source.offsetMap ?? [{ start: 0, end: value.length, sourceStart: 0 }];
  return {
    text: value,
    intervals: offsets.map((offset) => ({
      start: offset.start,
      end: offset.end,
      sourceRefId: source.id,
      sourceSpan: { start: offset.sourceStart, end: offset.sourceStart + offset.end - offset.start },
      mapping: 'literal',
    })),
  };
}
export const getObjectSource = (object, property) => objectSources.get(object)?.get(property) ?? null;

function overlappingIntervals(intervals, start, end) {
  let low = 0,
    high = intervals.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (intervals[mid].end <= start) low = mid + 1;
    else high = mid;
  }
  const result = [];
  for (let i = low; i < intervals.length && intervals[i].start < end; i++) result.push(intervals[i]);
  return result;
}

function addRenderBinding(state, binding, inertTemplateId) {
  state.entries.push({ ...binding, ...(inertTemplateId ? { inertTemplateId } : {}) });
}

function isExecutableInlineScript(node, inertTemplateId, location, endTag) {
  return (
    node.tagName === 'script' &&
    !inertTemplateId &&
    location &&
    endTag &&
    !node.attrs.some((attr) => attr.name === 'src') &&
    /^(?:module|(?:text|application)\/(?:java|ecma)script)?$/i.test(
      node.attrs.find((attr) => attr.name === 'type')?.value ?? '',
    )
  );
}

function collectInlineScriptMappings(state, start, end) {
  const mappings = [];
  for (const span of overlappingIntervals(state.intervals, start, end)) {
    if (span.mapping !== 'literal' || !span.sourceSpan) continue;
    const source = state.sources.get(span.sourceRefId),
      mappedStart = Math.max(start, span.start),
      mappedEnd = Math.min(end, span.end);
    const sourceStart = span.sourceSpan.start + mappedStart - span.start,
      sourceEnd = sourceStart + mappedEnd - mappedStart;
    if (
      !source ||
      source.ambiguous ||
      state.fragment.text.slice(mappedStart, mappedEnd) !== source.text.slice(sourceStart, sourceEnd)
    )
      continue;
    mappings.push({
      generatedStart: mappedStart - start,
      generatedEnd: mappedEnd - start,
      sourceRefId: source.id,
      sourceStart,
      sourceEnd,
    });
    const { text: _text, file: _file, sourceDir: _root, ...ref } = source; // NOSONAR: binding is excluded from the rest object or is a placeholder
    state.refs.set(ref.id, ref);
  }
  return mappings;
}

function addInlineScriptDebugUrl(script, body, mappings, sources) {
  const debugUrl = [...body.matchAll(/(?:^|\n)\/\/# sourceURL=(\S+)/g)].at(-1)?.[1];
  if (!debugUrl) return;
  try {
    const url = new URL(debugUrl);
    if (
      url.protocol === 'file:' &&
      (!url.search || /^\?inline=\d+$/.test(url.search)) &&
      mappings.some((mapping) => {
        const file = sources.get(mapping.sourceRefId)?.file;
        return file && pathToFileURL(file).pathname === url.pathname;
      })
    ) {
      script.debugUrl = url.href.split('?')[0];
      script.debugUrlKey = createHash('sha256').update(debugUrl).digest('hex');
    }
  } catch {
    /* An authored URL cannot grant a local source mapping. */
  }
}

function processInlineScriptNode(node, location, endTag, inertTemplateId, state) {
  if (!isExecutableInlineScript(node, inertTemplateId, location, endTag)) return true;
  const body = state.fragment.text.slice(location.endOffset, endTag.startOffset),
    mappings = collectInlineScriptMappings(state, location.endOffset, endTag.startOffset);
  if (!mappings.length) return true;
  // A document can hold more inline scripts than this many proofs: the rest run without one, and the proof says so.
  if (state.scripts.length >= 128) {
    state.scriptProofsOmitted++;
    return true;
  }
  const id = state.proofId + ':script:' + state.scripts.length;
  const parsed = parsedInlineScript(body, mappings);
  const actualText = (node.childNodes ?? []).map((child) => (child.nodeName === '#text' ? child.value : '')).join('');
  if (actualText !== parsed.text) return false;
  const script = {
    id,
    generatedHash: createHash('sha256').update(parsed.text, 'utf8').digest('hex'),
    hashAlgorithm: 'sha256-utf8',
    mappings: parsed.mappings,
    mappingsTruncated: parsed.mappingsTruncated,
    ...scriptLineStarts(parsed.text),
  };
  const at = attributeOffset(node, location, state.fragment.text);
  if (at < 0) return true;
  addInlineScriptDebugUrl(script, body, mappings, state.sources);
  state.scripts.push(script);
  const existing = node.sourceCodeLocation.attrs?.['data-paqvilo-script'];
  if (existing) state.edits.push({ start: existing.startOffset, end: existing.endOffset, text: '' });
  state.edits.push({ start: at, end: at, text: ` data-paqvilo-script="${id}"` });
  return true;
}

// A document can hold more elements than this many bindings: the rest stay unbound and the proof says it is incomplete.
const MAX_BINDINGS = 20000;
const RELEVANT_ATTRIBUTE =
  /^(?:id|name|type|data-(?:entityname|formid|viewid|listid|control-id|control-name|pcf-schema|pcf-control|pcf-name))$/;

/**
 * Where an attribute the toolkit adds to a start tag goes (a binding stamp, a script proof id, a nonce, a nonce
 * marker): directly after the tag name, where the inserted ` name="value"` always begins a new attribute. A later
 * offset can fall inside the tag's own syntax: before the `>` of `<script x=>` the browser reads the insertion as the
 * value of x. -1 when the text at the start tag is not `<` and the element's tag name (nothing can be added there).
 */
function attributeOffset(node, location, text) {
  const at = location.startOffset + 1 + node.tagName.length;
  return text[location.startOffset] === '<' &&
    text.slice(location.startOffset + 1, at).toLowerCase() === node.tagName.toLowerCase()
    ? at
    : -1;
}

/**
 * `text` with `edits` ({ start, end, text }, in the coordinates of `text`, not overlapping) applied in one pass: each
 * character of `text` is copied once, whatever the number of edits. Insertions at the same offset end up in the reverse
 * order of `edits`, as applying them one at a time from the end of the text puts them.
 */
function applyTextEdits(text, edits) {
  const ordered = edits.map((edit, at) => ({ edit, at })).sort((a, b) => a.edit.start - b.edit.start || b.at - a.at);
  const parts = [];
  let cursor = 0;
  for (const { edit } of ordered) {
    if (edit.start < cursor || edit.end < edit.start) throw new RangeError('Overlapping document edits');
    parts.push(text.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

// One id per bound element of a document: 64 random bits in base64url (11 characters, never a `:`, so never equal to
// a script proof's or a local head asset's id). Nothing in it is sequential or shared with another element, so the id
// one element carries says nothing about the id of any other. The bits are drawn in batches of BINDING_ID_BATCH ids
// (one call per 2048 elements), and an id is never handed out twice in one document.
const BINDING_ID_BYTES = 8,
  BINDING_ID_BATCH = 2048;
const nextBindingId = (state) => {
  const at = state.ordinal++ % BINDING_ID_BATCH;
  if (at === 0) state.bindingIdBytes = randomBytes(BINDING_ID_BYTES * BINDING_ID_BATCH);
  state.bindingIds ??= new Set();
  let id = state.bindingIdBytes.toString('base64url', at * BINDING_ID_BYTES, (at + 1) * BINDING_ID_BYTES);
  while (state.bindingIds.has(id)) id = randomBytes(BINDING_ID_BYTES).toString('base64url');
  state.bindingIds.add(id);
  return id;
};

function stampNode(node, location, state, id) {
  state.nodeIds.set(node, id);
  // Content of a closed shadow root carries no mark (only its component could read one): its binding names its place
  // under its host instead (`sealed`), which Inspect reads through the DevTools protocol (lense/dom-pierce.mjs).
  const sealed = state.sealedPaths.get(node);
  if (sealed) {
    const entry = state.entries.at(-1);
    if (entry?.id === id) entry.sealed = sealed;
    return;
  }
  const existing = node.sourceCodeLocation.attrs?.[PROVENANCE_ATTRIBUTE];
  const at = attributeOffset(node, location, state.fragment.text);
  if (at < 0) return;
  if (existing) state.edits.push({ start: existing.startOffset, end: existing.endOffset, text: '' });
  state.edits.push({ start: at, end: at, text: ` ${PROVENANCE_ATTRIBUTE}="${id}"` });
}

function rememberSourceRef(state, source) {
  const { text: _text, file: _file, sourceDir: _root, ...ref } = source; // NOSONAR: binding is excluded from the rest object or is a placeholder
  state.refs.set(source.id, ref);
}

/**
 * The data records behind what the spans wrote (a web link, a site marker, a page of the breadcrumb, a website
 * language): named beside the source as context of the binding just added.
 */
function addRecordContexts(state, spans) {
  const entry = state.entries.at(-1);
  const seen = new Set((entry.contexts ?? []).map((context) => context.sourceRefId));
  for (const span of spans)
    for (const record of span.recordContexts ?? []) {
      const source = state.sources.get(record.sourceRefId);
      if (!source || seen.has(source.id) || seen.size >= 24) continue;
      seen.add(source.id);
      entry.contexts ??= [];
      entry.contexts.push({ sourceRefId: source.id, relationship: 'data-record' });
      rememberSourceRef(state, source);
    }
}

/** A region of a source with its 1-based line and column, from line starts computed once per source. */
function sourceRegion(state, source, start, end) {
  let starts = state.lineStarts.get(source.id);
  if (!starts) {
    starts = [0];
    for (const match of source.text.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
    state.lineStarts.set(source.id, starts);
  }
  let low = 0,
    high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= start) low = middle;
    else high = middle - 1;
  }
  return { start, end, line: low + 1, column: start - starts[low] + 1 };
}

// The contexts of a platform component: its own context source (with the host region when that is the hosting source),
// then the hosting source when it is another one.
function platformContexts(span, hostContext) {
  const contexts = [];
  const hosted = hostContext?.sourceRefId === span.contextSourceRefId;
  if (span.contextSourceRefId) contexts.push(hosted ? hostContext : { sourceRefId: span.contextSourceRefId });
  if (hostContext && !hosted) contexts.push(hostContext);
  return contexts;
}

function bindPlatformNode(node, location, contributing, inertTemplateId, state) {
  const platforms = contributing.filter(
    (span) =>
      span.mapping === 'platform' &&
      span.start === location.startOffset &&
      span.end === location.endOffset &&
      // parse5 gives SVG elements their mixed-case names (foreignObject); the producer names the tag as written.
      String(span.tag).toLowerCase() === node.tagName.toLowerCase(),
  );
  if (state.channel !== 'mirage-render' || platforms.length !== 1) return false;
  const span = platforms[0],
    attributes = span.attributes ?? [],
    sourceIds = (span.sourceRefIds ?? []).filter((id) => state.sources.has(id));
  if (
    !span.component?.key ||
    !attributes.every((attribute) =>
      node.attrs.some((actual) => actual.name === attribute.name && actual.value === attribute.value),
    )
  )
    return false;
  const id = nextBindingId(state);
  // The Liquid tag of the hosting source that rendered the component (its entityform, entitylist or include tag),
  // as the renderer recorded it. The component's configuration is its source; this is the place in a template or
  // page copy that asks for it.
  const host = span.host && state.sources.has(span.host.sourceRefId) ? span.host : null;
  const hostContext = host
    ? {
        sourceRefId: host.sourceRefId,
        region: sourceRegion(state, state.sources.get(host.sourceRefId), host.start, host.end),
      }
    : null;
  // Written by a runtime template the export holds only as a record: generated by the include tag, as served.
  if (span.generatedByInclude && hostContext) {
    addRenderBinding(
      state,
      {
        id,
        tag: node.tagName,
        attributes: (node.attrs ?? []).filter((a) => /^(?:id|name|type)$/.test(a.name)),
        mapping: 'derived',
        sourceRefIds: [hostContext.sourceRefId],
        sourceRefId: hostContext.sourceRefId,
        region: hostContext.region,
        liquid: [{ kind: 'tag', name: 'include' }],
      },
      inertTemplateId,
    );
    addRecordContexts(state, [span]);
    rememberSourceRef(state, state.sources.get(hostContext.sourceRefId));
    stampNode(node, location, state, id);
    return true;
  }
  const contexts = platformContexts(span, hostContext);
  addRenderBinding(
    state,
    {
      id,
      tag: node.tagName,
      attributes,
      mapping: 'platform',
      component: span.component,
      sourceRefIds: sourceIds,
      ...(contexts.length ? { contexts } : {}),
    },
    inertTemplateId,
  );
  for (const sourceId of [...sourceIds, span.contextSourceRefId, hostContext?.sourceRefId].filter(Boolean)) {
    const source = state.sources.get(sourceId);
    if (source) rememberSourceRef(state, source);
  }
  addRecordContexts(state, [span]);
  stampNode(node, location, state, id);
  return true;
}

function isExactLiteralSource(span, location, state) {
  const source = state.sources.get(span.sourceRefId);
  const sourceStart = span.sourceSpan?.start + location.startOffset - span.start;
  return Boolean(
    source &&
    !source.ambiguous &&
    Number.isSafeInteger(sourceStart) &&
    source.text.slice(sourceStart, sourceStart + location.endOffset - location.startOffset) ===
      state.fragment.text.slice(location.startOffset, location.endOffset),
  );
}

function addLiteralInvocationContexts(span, state) {
  const contexts = [];
  let invocation = state.invocations.get(span.invocationId);
  const seen = new Set();
  while (invocation?.parentId && contexts.length < 16 && !seen.has(invocation.parentId)) {
    seen.add(invocation.parentId);
    const parent = state.invocations.get(invocation.parentId);
    const contextSource = parent && state.sources.get(parent.sourceRefId);
    if (contextSource) {
      contexts.push({ sourceRefId: contextSource.id, region: invocation.callSite, invocationId: parent.id });
      const { text: _text, file: _file, sourceDir: _root, ...ref } = contextSource; // NOSONAR: binding is excluded from the rest object or is a placeholder
      state.refs.set(ref.id, ref);
    }
    invocation = parent;
  }
  if (contexts.length) state.entries.at(-1).contexts = contexts;
}

function bindLiteralNode(node, location, contributing, inertTemplateId, state, enabled) {
  const spans = contributing.filter(
    (span) => span.start <= location.startOffset && span.end >= location.endOffset && span.mapping === 'literal',
  );
  if (!enabled || spans.length !== 1) return false;
  const span = spans[0];
  if (!isExactLiteralSource(span, location, state)) return false;
  const source = state.sources.get(span.sourceRefId);
  const sourceStart = span.sourceSpan?.start + location.startOffset - span.start;
  const id = nextBindingId(state);
  const attrs = (node.attrs ?? []).filter((a) => RELEVANT_ATTRIBUTE.test(a.name));
  const region = sourceRegion(state, source, sourceStart, sourceStart + location.endOffset - location.startOffset);
  addRenderBinding(
    state,
    {
      id,
      tag: node.tagName,
      attributes: attrs,
      sourceRefId: source.id,
      region,
      invocationId: span.invocationId,
      mapping: 'literal',
    },
    inertTemplateId,
  );
  addLiteralInvocationContexts(span, state);
  addRecordContexts(state, [span]);
  rememberSourceRef(state, source);
  stampNode(node, location, state, id);
  return true;
}

/**
 * A start tag one source wrote with Liquid inside it (`<a href="{{ url }}" class="x">`): its first and last
 * characters are literals of the same source in the same invocation, and everything between them came from that
 * source's own Liquid code. The tag is that source's tag: the region runs from its `<` to its `>` in the file.
 */
function bindTemplateTagNode(node, location, contributing, inertTemplateId, state) {
  if (contributing.length < 2) return false;
  const first = contributing[0],
    last = contributing.at(-1);
  if (first.mapping !== 'literal' || last.mapping !== 'literal' || !first.sourceSpan || !last.sourceSpan) return false;
  if (first.start > location.startOffset || last.end < location.endOffset) return false;
  const source = state.sources.get(first.sourceRefId);
  if (!source || source.ambiguous) return false;
  for (let i = 0; i < contributing.length; i++) {
    const span = contributing[i];
    if (span.sourceRefId !== first.sourceRefId || span.invocationId !== first.invocationId) return false;
    // Output without an interval between two spans has no known writer.
    if (i > 0 && span.start > contributing[i - 1].end) return false;
  }
  const text = state.fragment.text;
  const head = text.slice(location.startOffset, first.end),
    headStart = first.sourceSpan.start + location.startOffset - first.start;
  const tail = text.slice(last.start, location.endOffset),
    tailStart = last.sourceSpan.start;
  if (
    !Number.isSafeInteger(headStart) ||
    !Number.isSafeInteger(tailStart) ||
    tailStart + tail.length <= headStart ||
    source.text.slice(headStart, headStart + head.length) !== head ||
    source.text.slice(tailStart, tailStart + tail.length) !== tail
  )
    return false;
  const id = nextBindingId(state);
  addRenderBinding(
    state,
    {
      id,
      tag: node.tagName,
      attributes: [],
      sourceRefId: source.id,
      region: sourceRegion(state, source, headStart, tailStart + tail.length),
      invocationId: first.invocationId,
      mapping: 'literal',
      dynamic: true,
    },
    inertTemplateId,
  );
  addLiteralInvocationContexts(first, state);
  addRecordContexts(state, contributing);
  rememberSourceRef(state, source);
  stampNode(node, location, state, id);
  return true;
}

function bindDerivedNode(node, location, contributing, inertTemplateId, state) {
  if (state.channel !== 'mirage-render') return false;
  const known = contributing.filter((span) => state.sources.has(span.sourceRefId));
  const contributors = [
    ...new Set(
      contributing
        .flatMap((span) => [span.sourceRefId, ...(span.contributors ?? [])])
        .filter((id) => state.sources.has(id)),
    ),
  ];
  if (!contributors.length) return false;
  const id = nextBindingId(state);
  const conflicting = contributors.some((sourceId) => state.sources.get(sourceId)?.ambiguous);
  // One source's Liquid code wrote the whole start tag: the region is that code (an output, a tag, a filter chain).
  const writers = new Set(known.map((span) => span.sourceRefId));
  const writer = writers.size === 1 ? state.sources.get(known[0].sourceRefId) : null;
  const spans = known.map((span) => span.sourceSpan).filter(Boolean);
  const located =
    !conflicting &&
    writer &&
    spans.length === known.length &&
    spans.every((span) => Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end));
  addRenderBinding(
    state,
    {
      id,
      tag: node.tagName,
      attributes: (node.attrs ?? []).filter((a) => /^(?:id|name|type)$/.test(a.name)),
      mapping: conflicting ? 'conflicting' : 'derived',
      sourceRefIds: contributors,
      ...(located
        ? {
            sourceRefId: writer.id,
            region: sourceRegion(
              state,
              writer,
              Math.min(...spans.map((span) => span.start)),
              Math.max(...spans.map((span) => span.end)),
            ),
          }
        : {}),
    },
    inertTemplateId,
  );
  if (located && known[0].invocationId != null) addLiteralInvocationContexts(known[0], state);
  addRecordContexts(state, contributing);
  for (const sourceId of contributors) rememberSourceRef(state, state.sources.get(sourceId));
  stampNode(node, location, state, id);
  return true;
}

/** The binding of a served node by the caller's mapping, or null (adding the sources it names to `used`). */
function servedBinding(node, served, id, sourceOf, used, state) {
  if (served.mapping === 'aligned' || served.mapping === 'generated' || served.mapping === 'drift')
    return servedSourceBinding(node, served, id, sourceOf, used, state);
  if (served.mapping === 'conflict') return servedConflictBinding(node, served, id, sourceOf, used);
  if (served.mapping === 'shell')
    return {
      id,
      tag: node.tagName,
      attributes: [],
      mapping: 'platform',
      origin: 'served',
      component: { kind: 'platform-shell', key: 'platform-shell:page', name: 'Page shell' },
      sourceRefIds: [],
    };
  return null;
}

// A served node aligned with one exported source region: literal when the text matches, else derived or drifted.
function servedSourceBinding(node, served, id, sourceOf, used, state) {
  const source = sourceOf(served.sourceRefId);
  if (!source || !served.region) return null;
  used.push(source);
  const region = sourceRegion(state, source, served.region.start, served.region.end);
  return served.mapping === 'aligned'
    ? {
        id,
        tag: node.tagName,
        attributes: (node.attrs ?? []).filter((a) => RELEVANT_ATTRIBUTE.test(a.name)),
        sourceRefId: source.id,
        region,
        mapping: 'literal',
        origin: 'served',
        ...(served.placement ? { placement: served.placement } : {}),
        ...(served.dynamic ? { dynamic: true } : {}),
        ...(served.oneOf ? { oneOf: served.oneOf } : {}),
      }
    : {
        id,
        tag: node.tagName,
        attributes: [],
        sourceRefId: source.id,
        sourceRefIds: [source.id],
        region,
        mapping: 'derived',
        origin: 'served',
        ...(served.liquid?.length ? { liquid: served.liquid } : {}),
        // The served document holds this element where the local source holds nothing: the deployed copy differs.
        ...(served.mapping === 'drift' ? { drift: true } : {}),
      };
}

// A served node that two or more exported sources claim.
function servedConflictBinding(node, served, id, sourceOf, used) {
  const sources = (served.sourceRefIds ?? []).map(sourceOf).filter(Boolean);
  if (sources.length < 2) return null;
  used.push(...sources);
  return {
    id,
    tag: node.tagName,
    attributes: [],
    mapping: 'conflicting',
    origin: 'served',
    sourceRefIds: sources.map((source) => source.id),
  };
}

/** The contexts of a served node that name an exported source and region (adding those sources to `used`). */
function servedContexts(served, sourceOf, used, state) {
  const contexts = [];
  for (const context of served.contexts ?? []) {
    const source = sourceOf(context.sourceRefId);
    if (!source || !context.region) continue;
    used.push(source);
    contexts.push({
      sourceRefId: source.id,
      region: sourceRegion(state, source, context.region.start, context.region.end),
    });
  }
  return contexts;
}

/**
 * A binding the caller worked out for this start tag by other means than render intervals (Lense aligning a served
 * live document with the export, lense/response-alignment.mjs). `tagBindings` maps a start tag's offset to
 * `{ end, tag, mapping, ... }`; the tag must be exactly the one the caller saw.
 */
function bindServedNode(node, location, inertTemplateId, state) {
  const served = state.tagBindings?.get(location.startOffset);
  if (!served || served.end !== location.endOffset || served.tag !== node.tagName.toLowerCase()) return false;
  const sourceOf = (sourceRefId) => {
    const source = state.sources.get(sourceRefId);
    return source && !source.ambiguous ? source : null;
  };
  const id = nextBindingId(state);
  const used = [];
  const binding = servedBinding(node, served, id, sourceOf, used, state);
  if (!binding) return false;
  const contexts = servedContexts(served, sourceOf, used, state);
  if (contexts.length) binding.contexts = contexts;
  addRenderBinding(state, binding, inertTemplateId);
  for (const source of used) rememberSourceRef(state, source);
  stampNode(node, location, state, id);
  return true;
}

function visitRenderNode(node, inertTemplateId, state, inert) {
  const location = node.sourceCodeLocation?.startTag,
    endTag = node.sourceCodeLocation?.endTag;
  // A script inside a template element is not run when the document loads, bound template or not. A script of a closed
  // shadow root gets no proof id: like a mark, only its component could read it.
  if (
    !state.sealedPaths.has(node) &&
    !processInlineScriptNode(node, location, endTag, inertTemplateId ?? (inert ? 'inert' : null), state)
  )
    return;
  if (!location || !node.tagName) return;
  const contributing = overlappingIntervals(state.intervals, location.startOffset, location.endOffset);
  if (state.entries.length >= MAX_BINDINGS) {
    state.complete = false;
    state.omitted++;
    return;
  }
  let bound = bindPlatformNode(node, location, contributing, inertTemplateId, state);
  if (!bound) bound = bindLiteralNode(node, location, contributing, inertTemplateId, state, true);
  if (!bound) bound = bindTemplateTagNode(node, location, contributing, inertTemplateId, state);
  if (!bound) bound = bindServedNode(node, location, inertTemplateId, state);
  if (!bound) bound = bindDerivedNode(node, location, contributing, inertTemplateId, state);
  if (!bound) state.unbound++;
}

// Queues the element children of `parent` (a closed shadow root's content or one of its elements) with their place:
// the host's binding id and the element index path from the root. A template inside it is left out.
function sealedChildren(parent, place, state, pending) {
  let index = 0;
  for (const child of parent.childNodes ?? []) {
    if (!child.tagName) continue;
    const path = [...place.path, index++];
    if (child.tagName === 'template' || path.length > 64) continue;
    state.sealedPaths.set(child, { host: place.host, path: path.join('.') });
    pending.push({ node: child, inertTemplateId: null, inert: false, sealed: { host: place.host, path } });
  }
}

// Binds every element of the parsed document, depth first in document order: template contents and declared shadow
// roots included.
function bindRenderTree(tree, state) {
  const pending = [{ node: tree, inertTemplateId: null, inert: false }],
    entries = state.entries;
  while (pending.length) {
    const { node, inertTemplateId, inert, sealed } = pending.pop(),
      previous = entries.length;
    visitRenderNode(node, inertTemplateId, state, inert);
    // An element of a closed shadow root: its children keep their place under the same host.
    if (sealed) {
      sealedChildren(node, sealed, state, pending);
      continue;
    }
    for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--)
      pending.push({ node: node.childNodes[i], inertTemplateId, inert });
    if (node.content) queueTemplateContent(node, { inertTemplateId, inert, previous }, state, pending);
  }
}

// The content of a template element: bound to the template element's own identity when it has one. A template element
// without a binding (its tag came from a source the export does not hold) still has content to name. A template that
// declares a shadow root is not held back: the parser attaches its content to the host as a shadow tree, where it is
// live markup like any other (its scripts run).
function queueTemplateContent(node, { inertTemplateId, inert, previous }, state, pending) {
  const shadowMode = ((node.attrs ?? []).find((attr) => attr.name === 'shadowrootmode')?.value ?? '').toLowerCase();
  if (shadowMode === 'open') pending.push({ node: node.content, inertTemplateId, inert });
  // A closed shadow root is a boundary nothing outside its component reads: its content gets no marks, which only the
  // component itself could see. Its elements are bound by their place under the host instead: the element index path
  // from the shadow root (sealedChildren), the host's binding id naming the root.
  else if (shadowMode === 'closed') {
    const host = state.nodeIds.get(node.parentNode);
    if (host && !state.sealedPaths.has(node)) sealedChildren(node.content, { host, path: [] }, state, pending);
  } else
    pending.push({
      node: node.content,
      inertTemplateId: state.entries.length > previous ? state.entries.at(-1).id : inertTemplateId,
      inert: true,
    });
}

/**
 * Finalize only after Liquid evaluation. No wrappers and no parse/serialize rewriting.
 * `tagBindings` (optional) carries bindings found outside the render trace, by start-tag offset; see bindServedNode.
 * `scriptNonce` ({ nonce, pending, trust? }, optional) also decides the script nonces of a nonce policy
 * (applyScriptNonces): the result then has `scriptPolicy`, kept out of the published proof. `trust` is the fragment of
 * the same text the decisions read instead of `fragment`: a document whose provenance binds every unowned tag to the
 * platform (platformDocumentFragment) is decided on what its builder proved before that pass; a `trust` of another
 * text proves nothing.
 */
export function finalizePortalProvenance({
  fragment,
  index,
  proofId = randomUUID(),
  channel = 'mirage-render',
  tagBindings = null,
  scriptNonce = null,
}) {
  const tree = parse(fragment.text, { sourceCodeLocationInfo: true });
  const edits = [],
    entries = [],
    scripts = [];
  const refs = new Map();
  const invocations = new Map((fragment.invocations ?? []).map((item) => [item.id, item]));
  const intervals = [...fragment.intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const state = {
    fragment,
    sources: index.renderSources ?? index.sources,
    edits,
    entries,
    scripts,
    refs,
    invocations,
    intervals,
    proofId,
    channel,
    tagBindings,
    ordinal: 0,
    lineStarts: new Map(),
    // The binding id of each bound element, and the place of each element of a closed shadow root under its host.
    nodeIds: new Map(),
    sealedPaths: new Map(),
    // Elements left without a binding: none could be made (unbound) or the binding limit was reached (omitted).
    unbound: 0,
    omitted: 0,
    scriptProofsOmitted: 0,
    complete: fragment.complete !== false,
  };
  bindRenderTree(tree, state);
  const scriptPolicy = addScriptNonceEdits(tree, fragment, index, scriptNonce, edits);
  // Nothing of the parse is kept in the proof but the bindings.
  state.nodeIds.clear();
  state.sealedPaths.clear();
  const html = applyTextEdits(fragment.text, edits);
  const result = {
    html,
    provenance: {
      version: 1,
      channel,
      proofId,
      sourceRevision: index.sourceRevision,
      bindings: entries,
      sourceRefs: [...refs.values()],
      scriptProofs: scripts,
      complete: state.complete,
      unbound: state.unbound,
      omitted: state.omitted,
      ...(state.scriptProofsOmitted ? { scriptProofsOmitted: state.scriptProofsOmitted } : {}),
    },
  };
  result.provenance = refreshScriptProofLocations(html, result.provenance);
  result.scriptPolicy = scriptPolicy;
  return result;
}

// ---- Script nonces of a nonce Content-Security-Policy (lib/response-headers.mjs siteUsesScriptNonce)
//
// Learn ("Manage your site's Content Security Policy") documents that the platform adds the per-request nonce to
// "inline script tags from trusted sources", injects it "into inline scripts rendered through Liquid templates after
// rendering", and secures inline event handlers "through automatic hash generation". A post-render injection cannot
// tell a script the maker wrote from a script element that a record field printed without | escape; the hosted
// treatment of such data is not documented. The local choice is the safe one: a nonce (or a handler hash) is given only
// to an element whose start tag render provenance proves was written by
// - the exported source (every character of the start tag is verified literal source text: a web template, a content
//   snippet, a page copy, custom JavaScript), or
// - the platform's own code (a platform interval on exactly that start tag: the page shell, the custom JavaScript and
//   CSS wrappers, a form, list or code component, a compatibility adapter). Built-in template and rewrite-layout
//   regions are excluded: they are Liquid renderings without a source, whose unbound tags may be data.
// An inline script also needs its end tag from the same kind of writer, so a value inside it cannot close it and open
// another one. Authored external scripts get no nonce: their host must be in script-src, as Learn's troubleshooting says.
// Everything else (data, unverified or partly interpolated script tags) is withheld and reported. The toolkit's own
// scripts injected after rendering are found by `nonceInjectedScripts`.
// Hosted sites (session F3, two runs) give the nonce to every script element of a rendered page, also one a record field,
// a snippet or a built string writes, and an authored external one, and hash every inline handler, also one a record
// writes. A site records that as observed.scriptNonceScope "every-script" (`everyScript`): every script element whose
// start tag can carry the attribute then gets the nonce and every handler its hash. The default keeps the decisions
// above (fail-closed).
const UNPROVEN_PLATFORM_KINDS = new Set(['builtin-template', 'page-template']);
const EVENT_HANDLER_ATTRIBUTE = /^on[a-z]+$/;
const EXECUTABLE_SCRIPT_TYPE = /^(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script)?$/i;
const MAX_HANDLER_HASHES = 256;

// Elements whose content parse5 (8.1) and current browsers parse differently. parse5 reads the content of a select with
// the earlier "in select" insertion mode, which ignores <svg>, <math>, <button> or <datalist> there; browsers with the
// customizable select (Chromium 158) insert them, so an <svg> a record writes inside a select opens foreign content
// around the scripts after it while parse5 still sees HTML-namespace scripts. option, optgroup, datalist and
// selectedcontent share that content model.
const SELECT_CONTENT_ELEMENTS = new Set(['select', 'option', 'optgroup', 'datalist', 'selectedcontent']);

/**
 * The parse5 element nodes of a tree, template contents included (a script cloned out of a template runs). Each node
 * with a SELECT_CONTENT_ELEMENTS ancestor is also added to `insideSelect` when it is given.
 */
function elementNodes(tree, insideSelect = null) {
  const nodes = [],
    pending = [[tree, false]];
  while (pending.length) {
    const [node, inside] = pending.pop();
    if (node.tagName) nodes.push(node);
    if (inside) insideSelect?.add(node);
    const below = inside || SELECT_CONTENT_ELEMENTS.has(node.tagName);
    for (const child of node.childNodes ?? []) pending.push([child, below]);
    if (node.content) pending.push([node.content, below]);
  }
  return nodes;
}

/** The intervals overlapping each of `probes` (sorted, disjoint { start, end }), as an array parallel to them. */
function intervalsOfProbes(intervals, probes) {
  const result = probes.map(() => []);
  for (const span of intervals) {
    let low = 0,
      high = probes.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (probes[mid].end <= span.start) low = mid + 1;
      else high = mid;
    }
    for (let at = low; at < probes.length && probes[at].start < span.end; at++) result[at].push(span);
  }
  return result;
}

/** The part of a literal span inside [start, end) when it is the exact text of its exported source there, else null. */
function verifiedLiteralPiece(span, start, end, state) {
  if (span.mapping !== 'literal' || !span.sourceSpan) return null;
  const source = state.sources?.get(span.sourceRefId);
  const from = Math.max(start, span.start),
    to = Math.min(end, span.end);
  if (!source || source.ambiguous || to <= from) return null;
  const sourceStart = span.sourceSpan.start + from - span.start;
  if (!Number.isSafeInteger(sourceStart)) return null;
  return source.text.slice(sourceStart, sourceStart + to - from) === state.text.slice(from, to) ? { from, to } : null;
}

/** True when verified literal source text accounts for every character of [start, end). */
function literalCovers(spans, start, end, state) {
  const pieces = spans
    .map((span) => verifiedLiteralPiece(span, start, end, state))
    .filter(Boolean)
    .sort((a, b) => a.from - b.from);
  let cursor = start;
  for (const piece of pieces) {
    if (piece.from > cursor) return false;
    cursor = Math.max(cursor, piece.to);
  }
  return cursor >= end;
}

const isProvenPlatform = (span) =>
  span.mapping === 'platform' && span.component?.key && !UNPROVEN_PLATFORM_KINDS.has(span.component.kind);

/** Who wrote a start tag: "platform" (its own platform interval), "source" (verified literal source), else null. */
function startTagWriter(spans, location, tagName, state) {
  const platform = spans.some(
    (span) =>
      isProvenPlatform(span) &&
      span.start === location.startOffset &&
      span.end === location.endOffset &&
      String(span.tag).toLowerCase() === tagName,
  );
  if (platform) return 'platform';
  return literalCovers(spans, location.startOffset, location.endOffset, state) ? 'source' : null;
}

/** True when an inline script's end tag comes from its start tag's writer, not from text written inside it. */
function endTagFromWriter(spans, location, elementStart, writer, state) {
  if (writer === 'source') return literalCovers(spans, location.startOffset, location.endOffset, state);
  // A platform script's end tag: no output that began inside the element (a value it embeds) wrote any of it, and it is
  // not past the interval limit, where such output is not known.
  return spans.every(
    (span) =>
      !span.opaque &&
      (span.start <= elementStart ||
        isProvenPlatform(span) ||
        verifiedLiteralPiece(span, location.startOffset, location.endOffset, state)),
  );
}

function attributeRange(node, name) {
  return node.sourceCodeLocation?.startTag?.attrs?.[name] ?? null;
}

/**
 * The elements a nonce policy decides (scripts, and elements with inline handlers), in document order. A handler is
 * `merged` when its tag's source text does not write it: the parser moves the attributes of a later <html> or <body>
 * tag (one a record can print) onto the document's first one, which may be source text.
 */
function policyElements(tree) {
  const elements = [],
    insideSelect = new Set();
  for (const node of elementNodes(tree, insideSelect)) {
    const location = node.sourceCodeLocation?.startTag;
    if (!location) continue;
    const script = node.tagName === 'script';
    const title = node.tagName === 'title' && Boolean(node.sourceCodeLocation.endTag);
    const handlers = (node.attrs ?? [])
      .filter((attr) => EVENT_HANDLER_ATTRIBUTE.test(attr.name))
      .map((attr) => (location.attrs?.[attr.name] ? attr : { ...attr, merged: true }));
    if (script || title || handlers.length)
      elements.push({
        node,
        location,
        script,
        title,
        handlers,
        selectContent: insideSelect.has(node),
        start: [],
        end: [],
        content: [],
      });
  }
  return elements.sort((a, b) => a.location.startOffset - b.location.startOffset);
}

// A script element outside the HTML namespace (an SVG script): the parser reads its content as markup, so character
// references in it decode and a value printed with | escape (or | json) can end a string literal the source opened.
// A script inside select content is decided the same way: a browser may parse it as foreign content where parse5
// does not (SELECT_CONTENT_ELEMENTS).
const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const isForeignScript = (element) =>
  element.script && (element.node.namespaceURI !== HTML_NAMESPACE || element.selectContent);
// The content of a foreign script whose children are all text (no element or comment is inside it).
const foreignTextContent = (element) => {
  const endTag = element.node.sourceCodeLocation.endTag;
  if (!endTag || !(element.node.childNodes ?? []).every((child) => child.nodeName === '#text')) return null;
  return endTag.startOffset > element.location.endOffset
    ? { start: element.location.endOffset, end: endTag.startOffset }
    : null;
};

/**
 * Gives each element the intervals over its start tag (`start`) and, for a script, over its end tag (`end`) and, for a
 * foreign script with text content, over that content (`content`). The probes are disjoint: a start or end tag holds no
 * other tag, and a text-only content holds none either.
 */
function assignCoverage(elements, intervals) {
  const probes = [];
  for (const element of elements) {
    probes.push({ start: element.location.startOffset, end: element.location.endOffset, element, part: 'start' });
    const endTag = element.script ? element.node.sourceCodeLocation.endTag : null;
    if (endTag) probes.push({ start: endTag.startOffset, end: endTag.endOffset, element, part: 'end' });
    const content = isForeignScript(element) ? foreignTextContent(element) : null;
    if (content) probes.push({ ...content, element, part: 'content' });
  }
  probes.sort((a, b) => a.start - b.start);
  const covering = intervalsOfProbes(intervals, probes);
  probes.forEach((probe, at) => {
    probe.element[probe.part] = covering[at];
  });
}

/**
 * True when the writer of a foreign script's tags also wrote all of its content: verified literal source text for the
 * source, nothing but proven platform output or verified literal text for the platform. Whoever opened the foreign
 * context (an `<svg>` a record printed before an authored script) cannot then change what the script runs.
 */
function foreignContentFromWriter(element, writer, state) {
  const range = foreignTextContent(element);
  if (!range) return (element.node.childNodes ?? []).length === 0;
  if (writer === 'source') return literalCovers(element.content, range.start, range.end, state);
  return element.content.every(
    (span) => isProvenPlatform(span) || verifiedLiteralPiece(span, range.start, range.end, state),
  );
}

/** A script's decision: { trusted } or { reason } (withheld), or { external } for an authored external script. */
function scriptDecision(element, writer, state) {
  const { node, location, end } = element;
  const endTag = node.sourceCodeLocation.endTag;
  if (!writer) return { reason: 'unaccounted' };
  // An SVG script loads its file from href.
  const foreign = isForeignScript(element);
  if (node.attrs.some((attr) => attr.name === 'src' || (foreign && attr.name === 'href')))
    return writer === 'platform' ? { trusted: true } : { external: true };
  if (!endTag) return { reason: 'unterminated' };
  if (!endTagFromWriter(end, endTag, location.startOffset, writer, state)) return { reason: 'end-tag' };
  if (foreign && !foreignContentFromWriter(element, writer, state)) return { reason: 'foreign-content' };
  return { trusted: true };
}

// A data block (application/json, a client template) never runs: it needs no nonce and is not reported.
const runs = (node) =>
  node.attrs.some((attr) => attr.name === 'src') ||
  EXECUTABLE_SCRIPT_TYPE.test((node.attrs.find((attr) => attr.name === 'type')?.value ?? '').trim());

/**
 * Hashes the inline handlers that a proved start tag writes itself (up to MAX_HANDLER_HASHES); withholds the others,
 * merged ones included.
 */
function decideHandlers({ location, handlers }, writer, hashes, withheld, everyScript = false) {
  for (const handler of handlers) {
    const hashable = everyScript || (Boolean(writer) && !handler.merged);
    if (hashable && hashes.size < MAX_HANDLER_HASHES) {
      addHandlerHash(hashes, handler.value, writer);
      continue;
    }
    withheld.push({
      kind: 'handler',
      attribute: handler.name,
      offset: location.startOffset,
      ...handlerWithheldReason(hashable, handler),
    });
  }
}
/** Records a handler's hash in the group it first appears in: the platform's handlers, then the page's. */
function addHandlerHash(hashes, value, writer) {
  const hash = createHash('sha256').update(value, 'utf8').digest('base64');
  if (!hashes.has(hash)) hashes.set(hash, writer === 'platform' ? 0 : 1);
}
/** Why a handler got no hash: the hash limit, a merged attribute, or (no reason) an unproved writer. */
function handlerWithheldReason(hashable, handler) {
  if (hashable) return { reason: 'limit' };
  return handler.merged ? { reason: 'merged' } : {};
}

/**
 * The edits of one script's decision: the nonce (replacing an authored one) or the pending marker. Both go directly
 * after the tag name (attributeOffset): a start tag whose text is not `<script` gets neither and so no nonce.
 */
function decideScript({ node, location }, decided, { nonce, pending, edits, policy, text }) {
  const at = attributeOffset(node, location, text);
  const decision = at < 0 && decided.trusted ? { reason: 'start-tag' } : decided;
  if (decision.external) policy.external++;
  if (decision.reason && runs(node))
    policy.withheld.push({ kind: 'script', offset: location.startOffset, reason: decision.reason });
  if (at < 0) return;
  if (!decision.trusted) {
    edits.push({ start: at, end: at, text: ` ${pending}` });
    return;
  }
  // An authored nonce attribute would win as the first one; the response's nonce replaces it.
  const existing = attributeRange(node, 'nonce');
  if (existing) edits.push({ start: existing.startOffset, end: existing.endOffset, text: '' });
  edits.push({ start: at, end: at, text: ` nonce="${nonce}"` });
  policy.nonced++;
}

/**
 * A site adds the nonce to a script tag of a page title before it encodes the title (recorded 2026-12-24, two runs), so
 * the text of the platform's own `<title>` shows it. That text runs nothing.
 */
function titleScriptEdits({ node, location }, text, nonce) {
  const inside = text.slice(location.endOffset, node.sourceCodeLocation.endTag.startOffset);
  return [...inside.matchAll(/&lt;script(?=\s|\/|&gt;)/gi)].map(({ 0: tag, index }) => {
    const at = location.endOffset + index + tag.length;
    return { start: at, end: at, text: ` nonce=&quot;${nonce}&quot;` };
  });
}

/**
 * The script nonce and handler hash decisions for the elements of a parsed render fragment (parse5 tree with source
 * locations over `fragment.text`). `nonce` is the response's nonce; `pending` names the attribute that marks every
 * script left without it, so nonceInjectedScripts can tell them from scripts the toolkit adds later.
 * Returns { edits, scriptPolicy: { handlerHashes, handlerHashGroups, nonced, withheld, external, limited? } }
 * (`limited`: an element is withheld because the render passed RENDER_INTERVAL_LIMIT, not for what wrote it):
 * `handlerHashGroups` holds the hashes of the platform's handlers, then those of the page's own (non-empty groups),
 * as hosted pages list them (session F3).
 */
function scriptNonceDecisions(tree, fragment, index, { nonce, pending, everyScript = false }) {
  const state = { sources: index?.renderSources ?? index?.sources, text: fragment.text };
  const elements = policyElements(tree);
  assignCoverage(elements, fragment.intervals ?? []);
  const edits = [],
    hashes = new Map(),
    policy = {
      handlerHashes: [],
      handlerHashGroups: [],
      nonced: 0,
      withheld: [],
      external: 0,
    };
  // Withheld for the interval limit: its text is past the limit, or in a platform region that reached the limit and so
  // names no writer. A script that data writes before the limit is withheld for the data.
  const pastLimit = ({ start, end, content }) =>
    fragment.complete === false && (!start.length || [start, end, content].flat().some((span) => span.opaque));
  for (const element of elements) {
    const withheldBefore = policy.withheld.length;
    const writer = startTagWriter(element.start, element.location, element.node.tagName, state);
    decideHandlers(element, writer, hashes, policy.withheld, everyScript);
    if (element.title && writer === 'platform') edits.push(...titleScriptEdits(element, fragment.text, nonce));
    if (element.script)
      decideScript(element, everyScript ? { trusted: true } : scriptDecision(element, writer, state), {
        nonce,
        pending,
        edits,
        policy,
        text: fragment.text,
      });
    if (!everyScript && policy.withheld.length > withheldBefore && pastLimit(element)) policy.limited = true;
  }
  const groups = [0, 1].map((group) => [...hashes].filter(([, of]) => of === group).map(([hash]) => hash));
  policy.handlerHashGroups = groups.filter((group) => group.length);
  policy.handlerHashes = policy.handlerHashGroups.flat();
  return { edits, scriptPolicy: policy };
}

/** Adds the nonce decisions' edits to `edits` and returns their scriptPolicy; undefined without `scriptNonce`. */
function addScriptNonceEdits(tree, fragment, index, scriptNonce, edits) {
  if (!scriptNonce) return undefined;
  const { trust = fragment } = scriptNonce;
  const proved = trust.text === fragment.text ? trust : { text: fragment.text, intervals: [] };
  const decided = scriptNonceDecisions(tree, proved, index, scriptNonce);
  edits.push(...decided.edits);
  return decided.scriptPolicy;
}

/** A fresh pending-marker attribute name: unpredictable, so no rendered text can carry it in advance. */
export const scriptNoncePendingAttribute = () => `data-paqvilo-nonce-pending-${randomBytes(12).toString('hex')}`;

/**
 * A fresh attribute name for the scripts the toolkit injects into one response after its rendered scripts were decided
 * (lib/document-injection.mjs scriptMarker): nonceInjectedScripts gives the nonce to these scripts only.
 */
export const scriptNonceInjectedAttribute = () => `data-paqvilo-nonce-injected-${randomBytes(12).toString('hex')}`;

/**
 * The rendered document of `fragment` with script nonces (see above) and without render provenance: for responses that
 * publish no provenance proof. `edits` ({ start, end, text, intervals? }) are host edits applied first
 * (applyRenderEdits). Returns { html, scriptPolicy }.
 */
export function applyScriptNonces({ fragment, index, nonce, pending, everyScript = false, edits = [] }) {
  const edited = edits.length ? applyRenderEdits(fragment, edits) : fragment;
  const tree = parse(edited.text, { sourceCodeLocationInfo: true });
  const decided = scriptNonceDecisions(tree, edited, index, { nonce, pending, everyScript });
  return { html: applyTextEdits(edited.text, decided.edits), scriptPolicy: decided.scriptPolicy };
}

/** The edits of one script of a final response body (nonceInjectedScripts): its markers removed, maybe its nonce. */
function injectedScriptEdits(node, html, { nonce, pending, injected }) {
  const marker = pending ? attributeRange(node, pending) : null,
    mark = injected ? attributeRange(node, injected) : null;
  // A marker went in as " <name>": it is removed with that space.
  const removal = (range) => ({
    start: html[range.startOffset - 1] === ' ' ? range.startOffset - 1 : range.startOffset,
    end: range.endOffset,
    text: '',
  });
  const edits = marker ? [removal(marker)] : [];
  if (!mark) return edits;
  if (marker) return [...edits, removal(mark)];
  const existing = attributeRange(node, 'nonce');
  if (existing) edits.push({ start: existing.startOffset, end: existing.endOffset, text: '' });
  edits.push({ start: mark.startOffset, end: mark.endOffset, text: `nonce="${nonce}"` });
  return edits;
}

/**
 * The final response body of a document whose rendered scripts were decided (applyScriptNonces or
 * finalizePortalProvenance with `scriptNonce`). It fails closed: a script gets the nonce here only when it carries
 * `injected` (scriptNonceInjectedAttribute), the attribute the toolkit's injectors put on the scripts they add after
 * the decisions (its runtime, the pages client API, compatibility adapters, local head scripts, frame readiness), the
 * platform-equivalent part of the local runtime. A script that carries neither that attribute nor the nonce stays
 * without it, whatever wrote it, as does one that also carries the pending marker. Both markers are removed.
 */
export function nonceInjectedScripts(html, { nonce, pending, injected = null }) {
  const tree = parse(html, { sourceCodeLocationInfo: true });
  const edits = [];
  for (const node of elementNodes(tree))
    if (node.tagName === 'script' && node.sourceCodeLocation?.startTag)
      edits.push(...injectedScriptEdits(node, html, { nonce, pending, injected }));
  let body = applyTextEdits(html, edits);
  // A marker name is random per response: one left anywhere else (never a script's attribute) is the toolkit's.
  for (const name of [pending, injected]) if (name && body.includes(name)) body = body.replaceAll(` ${name}`, '');
  return body;
}

/** Revalidate known script identities after explicit host HTML edits; never search by source text. */
function indexScriptNode(node, nodes) {
  if (node.tagName !== 'script') return;
  const id = node.attrs.find((attr) => attr.name === 'data-paqvilo-script')?.value;
  if (id) nodes.set(id, nodes.has(id) ? null : node);
}

function refreshedScriptProof(script, nodes) {
  const node = nodes.get(script.id),
    start = node?.sourceCodeLocation?.startTag,
    end = node?.sourceCodeLocation?.endTag;
  if (!start || !end) return null;
  const actualText = (node.childNodes ?? []).map((child) => (child.nodeName === '#text' ? child.value : '')).join('');
  if (createHash('sha256').update(actualText, 'utf8').digest('hex') !== script.generatedHash) return null;
  return {
    ...script,
    documentStart: { line: start.endLine - 1, column: start.endCol - 1 },
    documentEnd: { line: end.startLine - 1, column: end.startCol - 1 },
  };
}

export function refreshScriptProofLocations(html, proof) {
  if (!proof.scriptProofs?.length) return proof;
  const nodes = new Map(),
    tree = parse(html, { sourceCodeLocationInfo: true }),
    pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    indexScriptNode(node, nodes);
    for (const child of node.childNodes ?? []) pending.push(child);
    // A script of a declared shadow root has a proof and stands in its template's content.
    if (node.content) pending.push(node.content);
  }
  const scripts = [];
  for (const script of proof.scriptProofs) {
    const refreshed = refreshedScriptProof(script, nodes);
    if (refreshed) scripts.push(refreshed);
  }
  return { ...proof, scriptProofs: scripts };
}

/**
 * Appends component output that the current node rendered (a Liquid component tag): the interval the node's own output
 * gets (as a plain push records it, so the hosting source stays attributed) and, over it, the fragment's intervals
 * (platform intervals of the component's elements, literal intervals of exported text inside it).
 */
export function appendHostedRenderFragment(buffer, fragment) {
  const state = buffers.get(buffer);
  if (state?.trace.source && state.trace.node) appendMappedRenderIntervals(state, state.trace, fragment.text);
  appendRenderFragment(buffer, fragment);
}

/**
 * applyRenderEdits for edits that remove or replace text inside start tags (an attribute the host moves elsewhere): a
 * platform interval that contains an edit keeps covering its, now shorter or longer, start tag; every other interval is
 * cut around the edit. Edits are { start, end, text } in the fragment's text and must not overlap.
 */
export function applyElementRenderEdits(fragment, edits) {
  let intervals = fragment.intervals ?? [],
    marks = fragment.marks ?? null,
    text = fragment.text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    const delta = edit.text.length - (edit.end - edit.start);
    intervals = intervals.flatMap((span) => {
      if (span.end <= edit.start) return [span];
      if (span.start >= edit.end) return [{ ...span, start: span.start + delta, end: span.end + delta }];
      if (span.mapping === 'platform')
        return span.start < edit.start && span.end > edit.end ? [{ ...span, end: span.end + delta }] : [];
      const pieces = [];
      if (span.start < edit.start) pieces.push(headOf(span, edit.start));
      if (span.end > edit.end) pieces.push(tailOf(span, edit.end, edit.start + edit.text.length, span.end + delta));
      return pieces;
    });
    if (marks)
      marks = marks.flatMap((mark) => {
        if (mark.end <= edit.start) return [mark];
        if (mark.start >= edit.end) return [{ ...mark, start: mark.start + delta, end: mark.end + delta }];
        return mark.start <= edit.start && mark.end >= edit.end ? [{ ...mark, end: mark.end + delta }] : [];
      });
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { ...fragment, text, intervals, ...(marks ? { marks } : {}) };
}
