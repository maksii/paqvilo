// The difference of two texts as a person reviews it, and as the smallest `replace` of a correction that makes it.
import { diffLines } from '../../lense/line-diff.mjs';
import { replacedText } from './corrections-apply.mjs';

const CONTEXT = 2;
const MAX_LINES = 60;
const MAX_LINE = 200;
const MAX_STEPS = 20;
const MAX_STEP_CONTEXT = 6;

/** The changed ranges with `context` equal lines around each; ranges that then meet are one. */
function blocksOf(hunks, { before, after }, context) {
  const blocks = [];
  for (const { aStart, aEnd, bStart, bEnd } of hunks) {
    const lead = Math.min(context, aStart, bStart);
    const tail = Math.min(context, before.length - aEnd, after.length - bEnd);
    const block = { aStart: aStart - lead, aEnd: aEnd + tail, bStart: bStart - lead, bEnd: bEnd + tail };
    const last = blocks.at(-1);
    if (last && block.aStart <= last.aEnd) Object.assign(last, { aEnd: block.aEnd, bEnd: block.bEnd });
    else blocks.push(block);
  }
  return blocks;
}

const cut = (line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}… (${line.length} characters)` : line);

/** The lines of one block: `  ` before an equal line, `- ` before one of the old text and `+ ` before one of the new. */
function blockLines({ aStart, aEnd, bStart }, hunks, { before, after }) {
  const lines = [`@@ line ${aStart + 1}, now line ${bStart + 1} @@`];
  const add = (sign, texts) => lines.push(...texts.map((line) => `${sign} ${cut(line)}`.trimEnd()));
  let at = aStart;
  for (const hunk of hunks.filter((each) => each.aStart >= aStart && each.aEnd <= aEnd)) {
    add(' ', before.slice(at, hunk.aStart));
    add('-', before.slice(hunk.aStart, hunk.aEnd));
    add('+', after.slice(hunk.bStart, hunk.bEnd));
    at = hunk.aEnd;
  }
  add(' ', before.slice(at, aEnd));
  return lines;
}

const hasLongLine = ({ aStart, aEnd, bStart, bEnd }, { before, after }) =>
  [...before.slice(aStart, aEnd), ...after.slice(bStart, bEnd)].some((line) => line.length > MAX_LINE);

/**
 * The changed lines of two texts with a little context: `{ removed, added, lines, omitted, isWhole }`. `omitted`
 * counts the lines of the difference beyond the limit, and `isWhole` tells that no line is left out or cut. Null when neither text has more than one line: then the values tell it all.
 */
export function textDifference(from, to) {
  if (!from.includes('\n') && !to.includes('\n')) return null;
  const texts = { before: from.split('\n'), after: to.split('\n') };
  const hunks = diffLines(texts.before, texts.after);
  const lines = blocksOf(hunks, texts, CONTEXT).flatMap((block) => blockLines(block, hunks, texts));
  return {
    removed: hunks.reduce((sum, { aStart, aEnd }) => sum + aEnd - aStart, 0),
    added: hunks.reduce((sum, { bStart, bEnd }) => sum + bEnd - bStart, 0),
    lines: lines.slice(0, MAX_LINES),
    omitted: Math.max(0, lines.length - MAX_LINES),
    isWhole: lines.length <= MAX_LINES && !hunks.some((hunk) => hasLongLine(hunk, texts)),
  };
}

/** Whether these steps make `to` of `from`, and find nothing left to do in `to`. */
const fits = (steps, from, to) => {
  const result = replacedText(from, steps);
  return result.status === 'applied' && result.text === to && replacedText(to, steps).status === 'not-needed';
};

/**
 * The steps of a `replace` that make `to` of `from`, or null when the whole text is the better correction: too many
 * changes, or steps that hold as much as half of the text. Each step has just as many equal lines around the change as it
 * needs to be found once.
 */
export function replacementSteps(from, to) {
  const texts = { before: from.split('\n'), after: to.split('\n') };
  const hunks = diffLines(texts.before, texts.after);
  for (let context = 0; context <= MAX_STEP_CONTEXT; context++) {
    const steps = blocksOf(hunks, texts, context).map(({ aStart, aEnd, bStart, bEnd }) => ({
      find: texts.before.slice(aStart, aEnd).join('\n'),
      with: texts.after.slice(bStart, bEnd).join('\n'),
    }));
    const size = steps.reduce((sum, step) => sum + step.find.length + step.with.length, 0);
    if (size * 2 > to.length) return null;
    // A step without a text to find or to leave would not tell a repaired source from one that changed in another way.
    const isWhole = steps.every((step) => step.find.trim() && step.with.trim());
    const counted = steps.map((step) => ({ ...step, count: 1 }));
    if (steps.length <= MAX_STEPS && isWhole && fits(counted, from, to)) return steps;
  }
  return null;
}
