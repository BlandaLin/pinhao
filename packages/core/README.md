# Core service

[createService](service.mjs) owns project state in SQLite, work scheduling and
accepted text revisions. File dialogs and launching a game belong to the
desktop host, not to this service.

The [desktop service worker](../../apps/desktop/electron/service-worker.mjs)
is the reference for constructing the service: it supplies the native
`worker`, secret-storage hooks and change notifications. When a DSH runtime
is available, it injects `adaptationProvider` for technical adaptation.
Without it, adaptation reports `DSH_RUNTIME_NOT_CONFIGURED`. `provider` is
the separate text-model interface; it does not select the technical runner.

See the [DSH runtime contract](../../docs/product/DSH_RUNTIME.md) for technical
execution and the [text delivery contract](../../docs/product/TEXT_EXECUTION.md)
for translation, proofreading and recovery. For build and test commands, use
the [desktop development guide](../../apps/desktop/README.md).
