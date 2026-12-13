/** Per-test process-state reset for HOST specs only: the module-level cleanup
 * latch is a HOST property, while each vitest case boots its own fresh
 * application root. Without resetting it, a case that intentionally creates an
 * unconfirmed teardown pollutes the reused server names of later cases in the
 * same file. Cross-manager latch scenarios stay inside one test and are
 * unaffected. */
import { beforeEach } from 'vitest'

/** Specs whose subjects can touch src/manager.ts: the whole host half plus the
 * host-route acceptance suite. Everything else (client/jsdom including
 * tests/acceptance/section.acceptance.spec.tsx, pure contract specs) must NOT
 * load the host manager just because the setup file ran. */
const MANAGER_SPEC = /[\\/]tests[\\/](?:host[\\/]|acceptance[\\/]host-route\.)/

/** Specs under tests/host/ that stay independent of the host module graph:
 * release-workflow exercises scripts/ only, icon-check reads scripts/ and the
 * client icon asset, and import-gate is the package-level runtime-dependency
 * gate over package metadata and src/ sources. None touch src/manager.ts, so
 * the per-test latch reset is skipped for them too. */
const HOST_INDEPENDENT_SPEC = /[\\/](?:release-workflow|icon-check|import-gate)\.spec\.ts$/

beforeEach(async (context) => {
  const file = context.task.file.filepath
  if (HOST_INDEPENDENT_SPEC.test(file) || !MANAGER_SPEC.test(file)) return
  // Deferred so the module is only evaluated by the host specs that need it;
  // the reset clears the single process-wide cleanup store and nothing else.
  try {
    const mod = await import('../../src/manager.js')
    // A spec may PARTIALLY mock the manager module (vi.mock without the reset
    // export); Vitest's mock namespace THROWS when such an export is accessed,
    // so the probe lives in the try and a partial mock is a no-op here.
    if (typeof mod.resetCleanupLatchesForTests !== 'function') return
    mod.resetCleanupLatchesForTests()
  } catch {
    /* partial manager mock: no latch reset export to call */
  }
})
