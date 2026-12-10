import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// The build identity generator calls plain `git describe`, not `git describe
// --always`. A checkout with only the current commit lacks the annotated tags
// and ancestry it needs, so the qualification job checks out full history and
// verifies the metadata before building.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(join(root, '.github/workflows/web-deploy.yml'), 'utf8');

function qualifyJob(yaml) {
  return yaml.split(/^  qualify:\s*$/m)[1]?.split(/^  [A-Za-z0-9_-]+:\s*$/m)[0] ?? '';
}

function checkoutDepth(yaml) {
  const steps = qualifyJob(yaml).split(/^      - /m);
  const checkout = steps.find((step) => /^uses: actions\/checkout@v\d+\s*$/m.test(step));
  return checkout?.match(/^          fetch-depth: (\d+)\s*$/m)?.[1] ?? null;
}

test('qualification checkout fetches history and tags for build identity', () => {
  assert.equal(checkoutDepth(workflow), '0',
    'the qualification job must use fetch-depth: 0 so git describe can see annotated tags');
});

test('the checkout guard rejects a shallow qualification', () => {
  assert.equal(checkoutDepth(workflow.replace('fetch-depth: 0', 'fetch-depth: 1')), '1');
  assert.notEqual(checkoutDepth(workflow.replace('fetch-depth: 0', 'fetch-depth: 1')), '0');
  assert.equal(checkoutDepth(workflow.replace('          fetch-depth: 0\n', '')), null);
});

test('qualification verifies the exact Git metadata required by the builder', () => {
  const job = qualifyJob(workflow);
  assert.match(job, /^      - name: Verify checkout provenance\s*$/m);
  assert.match(job, /^          test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"\s*$/m);
  assert.match(job, /^          git describe\s*$/m);
  assert.match(job, /^          git show -s --format=%cI "\$GITHUB_SHA"\s*$/m);
});

test('the build uses the current locked Node toolchain, not a retired builder image', () => {
  const job = qualifyJob(workflow);
  assert.match(job, /^      - uses: actions\/setup-node@v6\s*$/m);
  assert.match(job, /^          node-version: "22"\s*$/m);
  assert.match(job, /^          cache-dependency-path: web\/package-lock\.json\s*$/m);
  assert.match(job, /^        run: make build\s*$/m);
  assert.doesNotMatch(job, /ghcr\.io\/ottojung\/skrynia-builder/);
  assert.doesNotMatch(job, /docker run/);
});

test('the workflow qualifies and never publishes or reads a live board', () => {
  // Derived safety decision for this candidate: merging main must not
  // automatically publish through the retired endpoint/action before an
  // owner-approved migration. No deploy action, production credential,
  // namespace endpoint, or live probe remains in this workflow.
  assert.doesNotMatch(workflow, /ottojung\/Skrynia\/action\/deploy/);
  assert.doesNotMatch(workflow, /\$\{\{ secrets\./);
  assert.doesNotMatch(workflow, /vau\.place\/_skrynia/);
  assert.doesNotMatch(workflow, /curl/);
  assert.doesNotMatch(workflow, /ANTONINA_BOARD_TRUST_ANCHOR|ANTONINA_BOARD_CREDENTIAL/);
  assert.doesNotMatch(workflow, /^      - name: Deploy$/m);
  // What remains is the real synthetic smoke over the built artifact.
  assert.match(qualifyJob(workflow), /^        run: npm run test:deploy-smoke\s*$/m);
});

test('the built identity is verified before the synthetic smoke', () => {
  const job = qualifyJob(workflow);
  const identity = job.indexOf('name: Verify built identity');
  const smoke = job.indexOf('name: Synthetic smoke');
  assert.ok(identity >= 0, 'the qualification does not verify the built identity');
  assert.ok(smoke > identity, 'the smoke must run against the verified artifact');
});
