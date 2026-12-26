import vm from 'node:vm';

/**
 * A hosted site refuses a server logic with the `delete` operator: the Web API answers 400 and the Liquid tag 500, and the
 * same file without the operator runs (recorded, two runs, with the operator in the called function; here it counts in
 * the whole file). Learn names more restricted words; what a site does with them is not recorded, so they run here.
 */
const WORD = /(?<![\p{ID_Continue}$\\]|\u200c|\u200d)delete(?![\p{ID_Continue}$\\]|\u200c|\u200d)/gu;

const compiles = (code) => {
  try {
    new vm.Script(code, { filename: 'server-logic.js' }); // NOSONAR: compiled to learn whether it parses, never run
    return true;
  } catch {
    return false;
  }
};

/**
 * The first line that uses the `delete` operator, or null. The JavaScript parser of Node.js decides for each place that
 * spells the word: only an operator can be written twice (`delete delete x.a`) and cannot be two numbers (`0 0 x.a`). A
 * string, a comment, a template and a regular expression take both spellings, a property or method name takes neither. A
 * file with a syntax error has no answer here: running it reports the error.
 */
export function deleteOperatorLine(code) {
  for (const { index } of code.matchAll(WORD)) {
    const before = code.slice(0, index),
      after = code.slice(index + 'delete'.length);
    if (compiles(`${before}delete delete${after}`) && !compiles(`${before}0 0${after}`))
      return before.split(/\r\n|[\n\r\u2028\u2029]/).length;
  }
  return null;
}
