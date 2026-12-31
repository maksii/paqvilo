/**
 * The record scripts/test-groups.mjs reads after a run: one JSON line for each test file that ended as a suite of a
 * group process, and one for each failed test. A group process that ends early leaves the files it never reached
 * without a line; test-groups.mjs then runs those files in processes of their own.
 */
const firstLine = (text) =>
  String(text ?? '')
    .split('\n')[0]
    .slice(0, 300);

export default async function* record(source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const failed = type === 'test:fail';
    const error = data.details?.error;
    // The suite of a test file in a group: a top-level suite whose process was started for a group entry.
    if (data.nesting === 0 && data.details?.type === 'suite' && data.entryFile)
      yield JSON.stringify({ entry: data.entryFile, suite: data.name, failed }) + '\n';
    // A suite or file that failed only because a test in it did adds nothing to the test's own line. A test marked
    // as still to do reports its failure and fails nothing: not its suite, its file or the run.
    if (!failed || error?.failureType === 'subtestsFailed' || data.todo !== undefined) continue;
    yield (
      JSON.stringify({
        entry: data.entryFile ?? data.file,
        failure: data.name,
        at: data.file === undefined ? undefined : `${data.file}:${data.line}:${data.column}`,
        message: firstLine(error?.cause?.message ?? error?.message),
        exit: error?.exitCode ?? error?.signal ?? undefined,
      }) + '\n'
    );
  }
}
