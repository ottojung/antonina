# Build identity and rollback

Board issue 76. This document is the operational half of that issue: how to
identify the running build, and how to return to the previous known-good one.

The code half is `scripts/build-identity.mjs`, which derives the identity from
Git and the package manifests at build time, and `web/build-identity-plugin.ts`,
which writes it into the web bundle. Nothing in this repository declares a
version-and-commit pair by hand.

## Current operational verification (issue #320, observed 2026-10-20)

At the successful issue-320 deployment, `main`, both installed CLIs, and the public board reported commit `db67f89ffbca967235be45039152f762e7d46394` (CLI 0.1.2, web 0.1.0). **These are dated observations, not permanently pinned current-version values**: query each host for the CLI, and read `version.json` from the built or manually published web bundle when verifying a web artifact.

One actual deployment trap was found on `marceline-dev`: the older executable `~/.openclaw/tools/node-v24.21.0/bin/antonina` was earlier on one shell's `PATH` than the newly installed `~/.local/bin/antonina`. Thus a successful install and a correct `~/.local/bin/antonina --version` did **not** guarantee that a bare `antonina` invoked the new build. Before calling a deployment healthy, run:

```sh
command -v antonina                     # reveals the winning PATH entry
antonina --version                      # what commands will actually execute
"$HOME/.local/bin/antonina" --version   # intended host-local installation
# In Bash, type -a antonina lists every matching executable on PATH.
```

If these resolve to different commits, make the intended bin directory take precedence in the process supervisor's environment or retire the stale installation; **do not** mark the host verified based solely on `npm install`. Never change or discard unrelated dirty developer worktrees to fix PATH precedence.


## Identifying what is running

### The CLI

```sh
antonina --version          # or -V
antonina --version --json   # same identity, machine-readable
```

The following is an **older recorded example**, not the current executable's output. `--version` exits 0 and reports the checked-out package's actual identity:

```
antonina 0.1.2 (079a5cc91776)
version 0.1.2
commit 079a5cc91776ed5fe4079c116ede2fd704fc4424
commit-source git
```

`commit` is the full 40-character object name. A 12-character prefix is a prefix;
matching it against a deployment record is not an identity. A build from a tree
with tracked modifications additionally prints `dirty true` and marks the short
commit `-dirty`, so a local build is never mistaken for a released one.

`--version` is a success. It exits 0. A real usage error, including
`antonina --version stray-argument`, exits 2. If you are scripting this:

```sh
set -e
revision="$(antonina --version --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).commit')"
```

### The web UI

The built bundle carries its identity in `version.json`. After manual publication, read that object back through the ordinary grant procedure in `docs/web-publication.md`:

```json
{
  "product": "antonina",
  "surface": "web",
  "version": "0.1.0",
  "commit": "079a5cc91776ed5fe4079c116ede2fd704fc4424",
  "shortCommit": "079a5cc91776",
  "dirty": false,
  "source": "git"
}
```

And the served page carries the same identity as an `antonina:build` meta tag,
visible in devtools or in a diagnostics screenshot:

```html
<meta name="antonina:build" content="0.1.0+079a5cc91776">
```

In the built artifact, `version.json` is the identity to record before manual
publication and to read back after it. The meta tag is for correlating a
screenshot with a revision; it carries the short commit only.

The CLI and the web report their own package's version and a shared commit. At
this revision those are 0.1.2 and 0.1.0 respectively, because
`packages/cli/package.json` and `web/package.json` declare different versions.
That disagreement is pre-existing and is recorded as its own follow-up rather
than fixed here: the two numbers are read from their own manifests, so each
surface is reporting the truth about itself, and a rollback target is chosen on
`commit`, which is unambiguous.

## What happens when Git metadata is unavailable

The commit is resolved from the first of these that yields one:

1. `ANTONINA_BUILD_COMMIT`, when set to a full 40-character lowercase object name.
2. `git rev-parse HEAD` in the repository root.

If neither yields one, the build **fails** with a non-zero exit and a message
naming both. There is no `unknown` sentinel and no fallback. This is deliberate:
an artifact that cannot name its revision is the exact condition this issue was
filed against, and producing one silently is worse than refusing to build.

The build also records the exact output of `git describe` and the source
commit time. These require tag ancestry and a commit object, not just the hash.
`.github/workflows/web-deploy.yml` therefore checks out full history and tags
(`fetch-depth: 0`), verifies `git describe` and `git show`, and passes the
revision to the locked Node build as `ANTONINA_BUILD_COMMIT`. As a derived
safety decision in this candidate, that workflow is build-only so merging
`main` cannot automatically publish through the retired endpoint/action or
perform an unapproved live cutover. The direct user instruction was to create
PRs and merge more often while avoiding legacy compatibility; it was not itself
an instruction to disable automatic publication. Publication is therefore an
explicit manual operator step through the ordinary grant admin/CLI, documented
in `docs/web-publication.md`.

When building outside a full Git checkout, supply all three provenance values:
`ANTONINA_BUILD_COMMIT`, `ANTONINA_BUILD_DESCRIBE`, and
`ANTONINA_BUILD_COMMIT_TIME`. The commit override alone is not enough when
`git describe` or `git show` cannot run; an unidentifiable version should fail
the build, not silently degrade.

A malformed `ANTONINA_BUILD_COMMIT` is an error, not a reason to fall through to
Git. Falling through would let a typo produce a build carrying a different
revision than the caller asked for, with nothing reporting the substitution.

`dirty` is asked of Git even when the commit came from the override, because
dirtiness is a property of the working tree. Where Git is entirely unavailable,
`dirty` is reported `false` and `commit-source` is `env`, which together say
"this came from an explicit value, and tree state was not inspected".

Locally, a build from a non-Git checkout must set the variable:

```sh
ANTONINA_BUILD_COMMIT="$(git rev-parse HEAD)" npm run build
```

## Rollback

The CLI and web have different rollback procedures. In both, the target is
chosen by **commit**, never by version string: a version can be re-tagged, a
commit cannot.

### Historical rollback example for issue #76 (not the current deployment)

Named here because the point of the issue is that this should not have to be
reconstructed during an incident:

| Surface | Current *at issue #76* | Previous known-good *at issue #76* | Anchor |
| --- | --- | --- | --- |
| CLI | `0.1.2` at `079a5cc` | `0.1.1` at `65caa73` | tag `v0.1.1` |
| CLI (further back) | | `0.1.0` at `6a7c832` | tag `v0.1.0` |
| Web | `0.1.0` at `079a5cc` | `65caa73` | ancestor of `origin/main` |

`v0.1.1` and `v0.1.0` are both ancestors of `origin/main`, so both are known-good
and both are reachable. `65caa73` is the merge that carries the 0.1.1 web and CLI
state, and it is the immediate predecessor of the current release line for
rollback purposes.

Confirm a target before rolling back to it:

```sh
git merge-base --is-ancestor v0.1.1 origin/main && echo "reachable"
```

### Rolling back the CLI

The CLI ships as a tarball built by `npm pack ./packages/cli`. There is no
registry, so a rollback is: check out the target, pack, install over the existing
install, and verify the identity came back.

```sh
git -C /path/to/antonina fetch origin
git -C /path/to/antonina checkout --detach v0.1.1
npm -C /path/to/antonina run bootstrap     # installs web/node_modules for tsc
npm -C /path/to/antonina run typecheck     # emits packages/cli/dist
npm -C /path/to/antonina pack ./packages/cli --pack-destination /tmp
```

Then, on the affected host, over the existing installation:

```sh
npm install --prefix /path/to/antonina-install /tmp/antonina-cli-0.1.1.tgz
```

Verify, and only then consider the rollback done:

```sh
/path/to/antonina-install/node_modules/.bin/antonina --version
# must print version 0.1.1 and commit 65caa735bbf00fab3acf092784d93e86fcc45280
```

In addition to verifying the chosen commit, run the **PATH-resolution check above** after any CLI install or rollback. A shadowing executable can make a correct reinstall appear to have failed, or can silently keep an old version running.

Two things this procedure depends on, stated plainly because they are what make
it fail:

- **The host has a build toolchain.** `typecheck` emits `dist`, so rolling back
  means building on a host with Node 22+ and the web toolchain bootstrapped. If
  the host cannot build, pack the tarball on a machine that can and copy it; the
  installed artifact does not need the toolchain, only the packing host does.
- **The target commit typechecks.** A rollback to a commit whose tree no longer
  builds is not a rollback. `npm run typecheck` above is the check, and it is
  worth running before touching the affected host rather than during the incident.

Then restore the source tree:

```sh
git -C /path/to/antonina checkout -
```

### Rolling back the web

Build the target commit and confirm the bundle identifies itself before manual
publication:

```sh
git clone /path/to/antonina /tmp/rollback
git -C /tmp/rollback checkout --detach <COMMIT>
make -C /tmp/rollback build
cat /tmp/rollback/build/version.json    # must name <COMMIT>
```

Then publish that exact bundle with the manual ordinary-grant procedure in
`docs/web-publication.md`, read its `version.json` back through the grant, and
confirm it names `<COMMIT>` before switching routing. The qualification
workflow does not publish the rollback.

### Known limits of this procedure

- The CLI rollback is not a release-management system. There are no channels,
  no promotion, and no artifact store; a rollback is a rebuild at a named commit
  plus a check that the identity came back.
- Web rollback requires the same owner-approved manual publication and routing
  decision as ordinary publication; building the target commit alone does not
  change the served bundle.
