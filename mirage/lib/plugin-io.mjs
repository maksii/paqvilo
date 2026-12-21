// A mixed SDK/HTTP pipeline only suspends when the current operation has asynchronous I/O pending.
export function* awaitPluginIo(value) {
  return typeof value?.then === 'function' ? yield value : value;
}

/** Synchronous SDK calls drive the generator through to completion. The HTTP and job drivers can also yield
 * a wait, resuming the very same invocation (including its SDK savepoints, deadline and finally blocks). */
export function drivePluginIo(steps) {
  const resume = (next) =>
    next.done
      ? next.value
      : next.value.then(
          (answer) => resume(steps.next(answer)),
          (error) => resume(steps.throw(error)),
        );
  return resume(steps.next());
}
