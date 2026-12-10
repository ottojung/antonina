# Publishing the Antonina web bundle through the shared grant

This candidate makes `.github/workflows/web-deploy.yml` build-only as a derived
safety decision: merging to `main` must not automatically publish through the
retired endpoint/action or perform an unapproved live cutover. The direct user
instruction was to create PRs and merge more often while avoiding legacy
compatibility; that was not itself an instruction to disable automatic
publication. The workflow therefore builds the bundle with the locked Node
toolchain, verifies provenance, and runs the synthetic smoke only. Publication
remains this explicit manual operator procedure after owner-approved migration.
This procedure does not amend any intent record. It uses ordinary grant objects
and the ordinary merged admin/CLI; there is no Antonina-specific publication
endpoint, deploy action or credential.

## Preconditions

- Owner-approved migration and cutover for the board.
- The merged ordinary grant admin/CLI, the public program ID, and the deployed
  binary endpoint the app origin proxies (the exact `/_skrynia/` route).
- A scoped grant user token for the static prefix the admin assigns to Antonina
  (for example `apps/antonina/*`), carrying create/modify and the necessary list authority. Never the root
  issuer token, and never the board's own grant token.
- The exact commit to publish.

## Build and identify

```sh
git checkout --detach <COMMIT>
make build
cat build/version.json    # must name <COMMIT>
```

`make build` uses the locked `web/package-lock.json`. Do not hand-edit the
generated identity modules; the build writes them from the checkout.

## Publish and activate

Use the ordinary grant web admin's **release management** section, not its
raw object installer. The Vite build uses relative asset paths.

1. Supply the public program ID, binary endpoint and scoped grant token in
   the admin's session fields. Do not persist or log credentials.
2. Select application `antonina`, the full build commit as release ID, and
   every regular file under `build/`, preserving relative paths.
3. Install the release. The admin claims the manifest, creates immutable
   assets under `apps/antonina/releases/ID/`, verifies their digests and
   seals the ready manifest. Never modify sealed assets.
4. Install the standard app bootstrap at the stable application root if
   not already present. Activate the ready release using the admin's
   digest CAS on `apps/antonina/active.json`.
5. Verify the staged origin redirects to the selected release and that
   `version.json` names the exact commit. Run the browser smoke against
   the staged origin with synthetic board state. Only switch production
   routing with owner approval.

Rollback selects a previous ready immutable release with the same digest
CAS, rather than republishing or overwriting the previous bundle. For the
exact current admin operations see `skrynia-tools/web-admin-v3/README.md`.
