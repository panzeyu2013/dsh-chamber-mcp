import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

// The cold RAM cache has no timings. Start the slow real stdio mount suite
// first so the smaller unit suites can fill the remaining workers.
class MountFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files)
    const priority = (file: TestSpecification) => Number(file.moduleId.endsWith('/upstream-mount-gate.spec.ts'))
    return ordered.sort((a, b) => priority(b) - priority(a))
  }
}

export default defineConfig({
  cacheDir: process.env.DSH_VITEST_CACHE,
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx,mjs}'],
    environment: 'node',
    // Keep every spec file in its own child process (env/global isolation) and
    // let independent files run concurrently; the heavy server/manager groups
    // are split into separate files so they actually occupy separate workers.
    pool: 'forks',
    sequence: { sequencer: MountFirst },
    setupFiles: ['./tests/support/setup.ts'],
    fileParallelism: true,
    minWorkers: 1,
    maxWorkers: Number(process.env.DSH_TEST_JOBS) || undefined,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: process.env.DSH_VITEST_REPORTS ?? '.coverage',
      thresholds: {
        statements: 94,
        branches: 87,
        functions: 93,
        lines: 94,
      },
    },
  },
})
