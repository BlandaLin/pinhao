import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [tier, ...testArgs] = process.argv.slice(2);
if (!['all', 'fast', 'extended'].includes(tier)) {
  throw new Error('Usage: node scripts/test-ci.mjs all|fast|extended');
}

const technicalPatterns = ['packages/technical/*.test.mjs', 'packages/technical/adaptation/*.test.mjs'];
const evalPattern = 'tests/evals/technical/*.test.mjs';
const desktopTests = 'apps/desktop/electron/tests';
const appPatterns = [
  'packages/core/*.test.mjs', ...technicalPatterns, 'packages/runtime/*.test.mjs',
  'packages/runtime/script/*.test.mjs', 'packages/images/*.test.mjs', `${desktopTests}/*.test.mjs`, evalPattern,
];
const promotedCoreTests = [
  'service-contracts', 'local-text-recovery', 'review-interruption', 'service-glossary-recovery',
  'transient-pause', 'service', 'service-review-recovery', 'service-review-concurrency', 'service-text-send-budget',
].map(name => `packages/core/${name}.test.mjs`);
const fastPatterns = [
  ...[
    'adaptation-flow', 'adaptation-merge-flow', 'adaptation-pool-flow', 'adaptation-results',
    'adaptation-zero', 'adapter-merge', 'adaptive-worker', 'available-text', 'connection-test',
    'generated-partial', 'glossary', 'glossary-scale', 'lifecycle', 'native-handoff',
    'native-recovery', 'native-text-contract', 'native-tools', 'provider', 'request-budget-regression', 'store',
    'store-runtime-stats', 'task-index', 'translation-review-repair', 'service-pool-admission',
  ].map(name => `packages/core/${name}.test.mjs`),
  ...promotedCoreTests,
  ...[
    'appearance', 'assist-view', 'credential-preflight', 'export', 'native-revision',
    'public-source', 'secrets', 'ui-errors', 'unity-resources',
  ].map(name => `${desktopTests}/${name}.test.mjs`),
  ...technicalPatterns, evalPattern,
];

const expand = patterns => patterns.flatMap(pattern => {
  const matches = globSync(pattern, { cwd: root });
  if (!matches.length) throw new Error(`No test files match ${pattern}`);
  return matches.map(file => file.split(path.sep).join('/'));
});
const appTests = expand(appPatterns);
const fastTests = expand(fastPatterns);
const fastFiles = new Set(fastTests);
const extendedTests = [...appTests.filter(file => !fastFiles.has(file)), ...expand(['scripts/*.test.mjs'])];
for (const file of fastFiles) {
  assert.ok(appTests.includes(file), `Fast test is outside the application test suite: ${file}`);
}
const tierFiles = [...fastTests, ...extendedTests];
assert.equal(new Set(tierFiles).size, tierFiles.length, 'Each test file must belong to exactly one CI tier');
assert.equal(new Set(promotedCoreTests).size, 9, 'Exactly nine core tests must be promoted');
for (const file of promotedCoreTests) assert.ok(fastFiles.has(file), `Promoted core test missing from fast CI: ${file}`);

let files = appTests;
if (tier === 'fast') {
  files = fastTests;
  console.log('[fast CI] Remaining Node and script tests belong to extended CI. Engine and tutorial tests use the tool-ready job, and Electron UI uses a dedicated job. Technical evaluations use offline fixtures.');
  if (!existsSync(path.join(root, 'local/runtime/python/python.exe'))) {
    console.log('[fast CI] The native failure host test skips without bundled Windows Python. Other Python-backed tests use PINHAO_TEST_PYTHON if configured.');
  }
} else if (tier === 'extended') {
  files = extendedTests;
  console.log('[extended CI] Fast CI already covers its selected Node tests. Engine and tutorial tests use the tool-ready job, and Electron UI uses a dedicated job.');
  if (!process.env.PINHAO_TEST_PYTHON && !existsSync(path.join(root, 'local/runtime/python/python.exe'))) {
    console.log('[extended CI] The managed-exit test may skip because bundled Python is unavailable and PINHAO_TEST_PYTHON is unset.');
  }
}

const args = ['--test', '--test-concurrency=2'];
if (tier !== 'all') {
  console.log(`[test ${tier}] Running ${files.length} Node test files with TAP skip details.`);
  args.push('--test-reporter=tap');
}
const result = spawnSync(process.execPath, [...args, ...files, ...testArgs],
  { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.signal) throw new Error(`Node tests terminated by ${result.signal}`);
process.exitCode = result.status;
