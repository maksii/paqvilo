# netfx-json evidence

The `netfx-json` surface compares Paqvilo's `System.Web.Extensions`
([clr-compat-system-web-extensions.cs](../../lib/clr-compat-system-web-extensions.cs)), which the .NET plug-in host places
beside a .NET Framework plug-in on macOS and Linux, with the .NET Framework's own `JavaScriptSerializer`.

- **Oracle:** `System.Web.Extensions` 4.0.0.0 of the .NET Framework 4.8.1 (release 534296) on Windows, executed
  unmodified.
- **Corpus:** [netfx-json-corpus.mjs](netfx-json-corpus.mjs): serialization of values, collections, objects, cycles and
  depth limits, every UTF-16 code unit in blocks of 4096, parsing of valid and invalid JSON, conversion to typed targets,
  converters and type resolvers. Every value is invented.
- **Driver:** [netfx-json-driver.cs](netfx-json-driver.cs), the same C# 5 source on both sides. It reads its cases and
  writes its results with its own JSON code, so the serializer under test never formats an expected value. The local time
  zone is pinned to UTC, as in the Dataverse sandbox.
- **Recording:** `node mirage/test/parity/capture-netfx-json.mjs <id> <out.json>` on Windows compiles the driver with the
  .NET Framework compiler and runs each case in a process of its own: the .NET Framework orders reflected members by a
  per-process cache that earlier cases would fill. Two recordings (`run-1`, `run-2`, 2026-11-28) were identical and
  built the case file with `scripts/parity-cases.mjs build`. Two more (`run-3`, `run-4`, 2026-12-03) of the extended
  corpus were identical too, repeated every earlier case and added 100: converters of base classes, the digits of
  `double` and `float`, relative `Uri` escapes, type ids of further types, and error texts.
- **Replay:** [adapters/netfx-json.mjs](adapters/netfx-json.mjs) compiles the driver and the compatible assembly with the
  .NET SDK and replays every case in one driver process.
