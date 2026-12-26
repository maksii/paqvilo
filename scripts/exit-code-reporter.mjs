/**
 * A second test reporter beside the readable one. It names how the process of a failed test file ended, which the spec reporter
 * leaves out: a file whose process crashes before its first test shows nothing but 'test failed' there.
 */
export default async function* exitCodes(source) {
  for await (const { type, data } of source) {
    const { exitCode, signal } = data?.details?.error ?? {};
    if (type !== 'test:fail' || (exitCode == null && signal == null)) continue;
    const end = signal ? `signal ${signal}` : `exit code ${exitCode}`;
    yield `Test process of ${data.name} ended with ${end} after ${Math.round(data.details.duration_ms)} ms.\n`;
  }
}
