# devmoods/actions

Reusable GitHub Actions workflows for devmoods projects.

- [`npm-release.yml`](.github/workflows/npm-release.yml) opens a PR that bumps
  the versions of npm packages.
- [`npm-publish.yml`](.github/workflows/npm-publish.yml) publishes the new
  versions to npm when that PR is merged, and makes a tag and a GitHub release
  for each.

They work for one package in the root of a repo (like devmoods/fetch and
devmoods/ui), for many packages with one version (devmoods/forms), and for
many packages with a version each (devmoods/express-extras). npm and pnpm both
work.

## How a release works

1. Run the Release workflow on `main`. Pick the bump (and, with independent
   versioning, the packages).
2. It opens a PR that bumps the versions in `package.json` and shows the
   release notes. CI runs on the PR, since the push uses a deploy key.
3. Merge the PR when CI passes. The Publish workflow runs, since a
   `package.json` changed on `main`:
   - `build` finds the versions without a tag, installs, builds, and packs
     the ones that are not on npm yet. It can not log in to npm.
   - `publish` reads the names and versions from the commit, checks each
     packed file, and publishes it with npm trusted publishing (no npm
     token). It installs and builds nothing.
   - `release` makes the tags and the GitHub releases.

If Publish fails, merge a fix if the code needs one, and run Publish by hand
on `main`. It does not publish a version twice: a new run only publishes what
is missing on npm, and tags a version that is on npm already on the commit it
was published from (the `gitHead` the build job writes into each package).

## Versioning

`versioning: fixed` (default): all packages have the same version. A release
bumps all of them, and makes one tag, like `v1.2.3`, with release notes from
GitHub (`--generate-notes`).

`versioning: independent`: each package has its own version, and a tag like
`@devmoods/config@1.2.3`. The notes list the commits that changed the package
folder since its last tag, without the bump commits. In the Release workflow,
`release` names the packages to release:

- `express-extras` or `@devmoods/express-extras`: the name, with or without
  the scope.
- `config:patch express-extras`: a bump for one package. The others get the
  `bump` input.
- `changed` (or `changed:patch`): every package with commits in its folder
  since its last tag. A package you name keeps its own bump.

A package that uses a bumped package through `workspace:` in `dependencies`,
`peerDependencies` or `optionalDependencies` gets a patch bump too, since npm
gets the exact version of the other package. A plain range, like `^1.2.0`,
gives no bump: keep the lowest version in it right by hand. Merge one bump PR
before you run Release for other packages: two open bump PRs can bump the
same package.

Only `x.y.z` versions work. From `0.x`, `major` goes to `1.0.0`.

## Use it in a repo

Pin the workflows to a tag of this repo, like `@v1`, or to a full commit SHA.
The script the workflows run is inside the workflow files, so it always has
the same version.

### One package in the root (fetch, ui)

`.github/workflows/release.yml`:

```yaml
name: Release

on:
  workflow_dispatch:
    inputs:
      bump:
        # Leave out major, and make that bump PR by hand, if you want
        description: Which part of the version to bump
        type: choice
        options: [minor, patch, major]
        default: minor

permissions: {}

# Two runs at the same time could both open a PR for the same branch
concurrency:
  group: release
  queue: max

jobs:
  release:
    uses: devmoods/actions/.github/workflows/npm-release.yml@v1
    permissions:
      contents: write
      pull-requests: write
    with:
      bump: ${{ inputs.bump }}
    secrets:
      RELEASE_DEPLOY_KEY: ${{ secrets.RELEASE_DEPLOY_KEY }}
```

`.github/workflows/publish.yml` (keep this file name: npm trusted publishing
checks it):

```yaml
name: Publish

on:
  push:
    branches: [main]
    paths: [package.json]
  # Publish by hand when a build failed and the fix did not change package.json
  workflow_dispatch:

permissions: {}

# One run at a time. A run can wait for approval, so let the next runs wait in
# line instead of cancelling them, or a version could be skipped.
concurrency:
  group: publish
  queue: max

jobs:
  publish:
    uses: devmoods/actions/.github/workflows/npm-publish.yml@v1
    permissions:
      contents: write
      id-token: write
    with:
      # Update the list when files in package.json or the build output change
      files: |
        LICENSE
        README.md
        package.json
        dist/fetch.cjs
        dist/fetch.d.cts
        dist/fetch.d.ts
        dist/fetch.js
```

### Many packages with one version (forms)

Like above, with `packages` in both workflows:

```yaml
    with:
      packages: packages/*
      pnpm-version: '12' # No packageManager in package.json
      files: |
        LICENSE
        README.md
        package.json
        dist/cjs/index.d.ts
        dist/cjs/index.js
        dist/es/index.d.mts
        dist/es/index.mjs
        dist/es/**/*.mjs
```

and `paths: ['packages/*/package.json']` in the `push` trigger of Publish.

### Many packages with a version each (express-extras)

Release:

```yaml
on:
  workflow_dispatch:
    inputs:
      packages:
        description: >-
          Packages to release, like "express-extras" or "config:patch express-extras".
          "changed" adds the packages with commits since their last release.
        type: string
        required: true
      bump:
        description: Bump for the packages without one after ":"
        type: choice
        options: [minor, patch, major]
        default: minor

jobs:
  release:
    uses: devmoods/actions/.github/workflows/npm-release.yml@v1
    permissions:
      contents: write
      pull-requests: write
    with:
      packages: packages/@devmoods/*
      versioning: independent
      release: ${{ inputs.packages }}
      bump: ${{ inputs.bump }}
    secrets:
      RELEASE_DEPLOY_KEY: ${{ secrets.RELEASE_DEPLOY_KEY }}
```

Publish, with `paths: ['packages/@devmoods/*/package.json']`:

```yaml
jobs:
  publish:
    uses: devmoods/actions/.github/workflows/npm-publish.yml@v1
    permissions:
      contents: write
      id-token: write
    with:
      packages: packages/@devmoods/*
      versioning: independent
```

## Inputs

Both workflows:

| Input | Default | |
| --- | --- | --- |
| `packages` | `.` | Folders of the packages, split by spaces, commas or new lines. A `*` matches part of a folder name, like `packages/*`, and leaves out private packages, `node_modules` and folders that start with a dot. Each package comes after the packages it uses. |
| `versioning` | `fixed` | `fixed` or `independent`, see above. |
| `node-version` | `26.x` | Node.js version. Its npm must be 11.5.1 or newer for trusted publishing. |
| `branch` | `main` | Only release and publish from this branch. |

`npm-release.yml`:

| Input | Default | |
| --- | --- | --- |
| `bump` | (required) | `patch`, `minor` or `major`. |
| `release` | | Only with `independent`: the packages to release, see above. |
| secret `RELEASE_DEPLOY_KEY` | (required) | Private SSH key of a deploy key with write access. |

`npm-publish.yml`:

| Input | Default | |
| --- | --- | --- |
| `files` | | The files each package must have, one per line, relative to the package folder. A line with `*` allows the files it matches (`*` in one folder, `**/` in any folders). A line without `*` is a file that must be there. `package.json` must always be there. Empty allows any files, but not `npm-shrinkwrap.json` or `binding.gyp`. The same list is used for all packages. |
| `build` | | A command that builds all packages. Empty runs `npm run build` or `pnpm run build` in each package folder that has a build script, each after the packages it uses. |
| `pnpm-version` | | pnpm version, when `package.json` has no `packageManager`. |
| `environment` | `npm` | The GitHub environment npm trusts. |

pnpm is used when the repo has `pnpm-lock.yaml`, else npm with
`package-lock.json`.

## Set up a repo

Once per repo:

1. GitHub → Settings → Environments → `npm`: deployment branches only
   `main`. Add required reviewers too, if the plan allows it.
2. GitHub → Settings → Deploy keys: add a key with write access. Then
   Secrets and variables → Actions: the private key in the repo secret
   `RELEASE_DEPLOY_KEY`.
3. GitHub → Settings → Actions → General: "Allow GitHub Actions to create and
   approve pull requests".
4. npmjs.com → each package → Settings → Trusted publisher: the repo, the
   workflow `publish.yml` (the file in the repo, not the one here) and the
   environment `npm`. npm can only set this up for a package that exists, so
   publish a new package once by hand first (see below).
5. npmjs.com → each package → Settings → Publishing access: "Require
   two-factor authentication and disallow tokens".

Set 1 before 4. If npm asks for the environment before it exists, publish
fails.

Each package needs `"repository"` with the URL of the repo, and the package
folder as `directory` when it is not in the root:

```json
"repository": {
  "type": "git",
  "url": "https://github.com/devmoods/express-extras.git",
  "directory": "packages/@devmoods/config"
}
```

npm checks it when it publishes, so the workflows check it first.

While this repo is private, other repos can only use its workflows when
Settings → Actions → General → Access here is "Accessible from repositories
in the devmoods organization".

The deploy key is a repo secret, so a workflow on any branch can read it.
That is fine while `main` has no branch rules (the free plan has none for
private repos), since anyone who can push a branch can push to `main` too. If
`main` gets rules, move the secret to an environment that only `main` can
deploy to.

### Steps 4 and 5 with the npm CLI

`npm trust` needs npm 11.15.0 or newer (`npm --version`), 2FA on your npm
account, and a login with `npm login`. A token that skips 2FA does not work.
It asks for 2FA.

```sh
npm trust github @devmoods/fetch --repo devmoods/fetch --file publish.yml --env npm --allow-publish
npm access set mfa=publish @devmoods/fetch  # Require 2FA and disallow tokens
npm trust list @devmoods/fetch              # check it
```

`--file` is only the file name, not `.github/workflows/publish.yml`. Without
`--repo`, npm reads the repo from `package.json` in the current folder.
`--dry-run` shows what it would do.

A package can only have one trusted publisher. To change it, remove the old
one first:

```sh
npm trust list @devmoods/fetch                # shows the id
npm trust revoke @devmoods/fetch --id <id>
```

For many packages, loop over them. `--yes` skips the question. When npm asks
for 2FA in the browser, you can choose to skip 2FA for the next 5 minutes.
npm says to wait 2 seconds between calls, to not hit its rate limit:

```sh
for pkg in @devmoods/config @devmoods/express-extras; do
  npm trust github "$pkg" --repo devmoods/express-extras --file publish.yml --env npm --allow-publish --yes
  npm access set mfa=publish "$pkg"
  sleep 2
done
```

### Publish a new package the first time

From a clean checkout of `main`, build, and in the package folder:

```sh
npm publish --access public  # pnpm publish --access public if it has workspace: versions
```

Then make the tag for that version by hand, like `v1.0.0` or
`@devmoods/config@1.0.0`, on the commit you published from, and set up steps
4 and 5. Without the tag, Publish tries to tag the version itself, and stops
if npm does not know the commit.

With versioning `independent`, or for the first package in a repo, Publish
runs and fails for the new package when it lands on `main`, since npm has no
trusted publisher for it yet. Packages that come after it in the same run
are not published either, and a new run fails the same way. So publish it by
hand and tag it right after the merge, before you release other packages,
and then run Publish again if it failed.

With versioning `fixed`, the tag for the version usually exists already, so
Publish does nothing on the merge and fails at the next release instead.
Publish the new package by hand (no tag needed) before the next release.

## Publish from GitHub, not from your machine

From your machine, `npm publish` uses your npm login, which is saved in
`~/.npmrc`. Any code that runs as you can read it: install scripts of any
package you install, editor plugins, other tools. Worms like Shai-Hulud
(2025) stole npm tokens like this and published bad versions of the
packages. It is also hard to know what you publish: files that are not
committed, an old build, or a build from another branch.

With trusted publishing there is no npm token to steal. For each run,
GitHub gives the job a short-lived OIDC token that says which repo, workflow
file and environment it comes from. npm only swaps it for a publish token
when all three match the trusted publisher, and that token only lasts a few
minutes. The `npm` environment only lets `main` deploy, so the code must be
on `main`, and required reviewers, if you set them, must approve the run.
The version on npm then comes from a known commit (`gitHead`), and npm adds
provenance when the repo is public.

What is left to trust:

- Anyone who can push to `main` can publish, after an approval if the
  `npm` environment has required reviewers. Guard `main` and
  `publish.yml` like an npm password.
- Code from dependencies runs in the `build` job, so it can change `dist/`.
  The `publish` job stops it from changing more, see below.
- Your npm account still owns the packages. With 2FA and "disallow tokens"
  (`mfa=publish`), a stolen login can not publish without your second
  factor. Publish by hand only for the first version of a new package.

## What the publish job checks

Code from dependencies runs in the `build` job, so the `publish` job does not
trust what it gets from there. Before npm reads a packed file, it checks:

- It is a plain file, and npm's own tar lists only regular files under
  `package/`, each once, with good names, matching `files`.
- npm's own pacote, with the options `npm publish` uses, reads the right
  name, version and `gitHead`, no `publishConfig` other than
  `{"access": "public"}`, and no `workspace:` versions.
- The rest of `package.json` is the same as in the commit, but for the
  changes `pnpm pack` makes on purpose (`workspace:` versions, the
  `packageManager` and `pnpm` fields, and scripts that only run when packing
  or publishing). So the build can not add a `postinstall` script, a
  dependency or a `bin`.

This stops a bad dependency from changing where, or under which name, the
packages are published. It does not check what is in `dist/`: the build can
still change that.

`npm publish` runs with `--ignore-scripts`, outside the checkout, so no
package script or `.npmrc` from the repo is used.

## Work on this repo

The logic is in [`src/release.mjs`](src/release.mjs), with tests in
`src/release.test.mjs`. The workflows are made from `templates/`: the line
`#include src/release.mjs` is replaced by the script. Other repos can not
check out this private repo, so the workflows carry the script.

```sh
node --test 'src/*.test.mjs'  # tests
node scripts/generate.mjs     # write .github/workflows/npm-*.yml
```

Do not edit `.github/workflows/npm-*.yml` by hand. CI fails when they are not
made from the templates.

All actions are pinned to a full commit SHA, with the version in a comment.
Update the SHA and the comment together, in `templates/`.

To release a new version of the workflows, run the Tag workflow on `main`
when CI has passed. It tags the commit, like `v1.1.0`, moves `v1` to it, and
makes a GitHub release. The first run makes `v1.0.0`. Pick `major` (`v2`)
for changes that need the callers to change.
