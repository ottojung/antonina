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
  (for example `apps/antonina/*`), carrying create/modify/delete. Never the root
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

## Publish

1. Keep the token in a private regular file (0600). Never pass it as argv and
   never write it into the repository.
2. Publish every regular file under `build/` at the app's static prefix,
   preserving relative paths. Start with grant `create` (create-only). If an
   object already exists, `get` it and compare its bytes and SHA-256 with the
   local file before deciding it is the same; never overwrite on an uncertain
   outcome.
3. For an intentional replacement, use `modify` with the current object's
   SHA-256 as the precondition, one object at a time. A precondition refusal
   means someone else changed it: re-read, review, and retry deliberately.
4. Read every published object back with public `get` and verify length and
   SHA-256 against the local file. Publish `index.html` and `version.json` last.
5. Publish only the built bundle: no source, tests, credentials, tokens or
   private state.

The release kit's CLI form; its `--help` is authoritative for the precondition
flag names:

```sh
skrynia-grant-cli --endpoint "$ENDPOINT" --program-id "$PROGRAM_ID" \
  create --key "apps/antonina/index.html" --token-file "$TOKEN_FILE" --file build/index.html

skrynia-grant-cli --endpoint "$ENDPOINT" --program-id "$PROGRAM_ID" \
  get --key "apps/antonina/index.html" --out /tmp/index.html
```

The merged web admin performs the same ordinary grant operations; the prefix
and precondition flag are whatever that admin/CLI reports for this deployment.

## Verify before routing

- Public `get` of the app's `version.json` names `<COMMIT>`.
- The synthetic/browser smoke passes against the staged origin.
- Only then switch routing, with owner approval. Rollback republishes the prior
  verified bundle; it is not a runtime compatibility branch.
