/* Local equivalent of the platform's client log wrapper on a site without telemetry: the classes that page scripts call are
 * there, and every call does nothing, as on a hosted site whose telemetry is off. Nothing is collected or sent. */
(() => {
  const ignore = () => undefined;
  const withoutEffect = (Class, names) => {
    for (const name of names) Object.defineProperty(Class.prototype, name, { value: ignore, writable: true });
    return Class;
  };
  class ClientLogWrapper {} // NOSONAR: withoutEffect() gives the class its methods
  class BlockPerfTrackWrapper {} // NOSONAR: withoutEffect() gives the class its methods
  const Logger = withoutEffect(ClientLogWrapper, ['traceInfo', 'traceWarning', 'traceError', 'traceServerError']);
  const Tracker = withoutEffect(BlockPerfTrackWrapper, ['start', 'stop']);
  Logger.getLogger = () => (globalThis.clientLogWrapper ||= new Logger());
  Logger.prototype.getBlockPerfTracker = () => new Tracker();
  globalThis.ClientLogWrapper ??= Logger;
  globalThis.BlockPerfTrackWrapper ??= Tracker;
  globalThis.Helper ??= class Helper {
    static isTelemetryEnabled() {
      return false;
    }
  };
})();
