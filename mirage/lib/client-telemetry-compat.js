// Preserve the legacy global used by inline handlers that read the browser's current event as e.event.
if (!('e' in globalThis)) globalThis.e = globalThis;
