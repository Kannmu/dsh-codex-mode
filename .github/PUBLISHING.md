# Publishing `@kannmu/dsh-codex-mode` to npm

## One-time setup

In the npm package settings, add a Trusted Publisher with these values (case-sensitive):

| Field | Value |
| --- | --- |
| Publisher | GitHub Actions |
| Label (optional) | `Kannmu/dsh-codex-mode` |
| Organization or user | `Kannmu` |
| Repository | `dsh-codex-mode` |
| Workflow filename | `publish.yml` |
| Environment name | `npm-publish` |
| Allow `npm publish` | Checked |
| Allow `npm dist-tag` | Unchecked |

Select **Set up connection**. The GitHub environment allows deployments only from `main`. No npm token or GitHub Actions secret is needed.

## Verify or publish

In GitHub **Actions → Publish to npm → Run workflow**, select `main`. Leave the version blank to run the Windows, macOS and Linux tests and produce the `npm-package` artifact without publishing. To publish, commit the intended new stable version in both `package.json` and `package-lock.json` to `main`, then enter that exact version. The version must be newer than npm's `latest` and not already published. The publish job uses OIDC and publishes the tarball packed on Windows in the same run, only after all three platforms pass.

Equivalent commands using GitHub CLI:

```powershell
gh workflow run publish.yml --repo Kannmu/dsh-codex-mode --ref main -f version=
# Only when ready to publish the version committed on main:
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
gh workflow run publish.yml --repo Kannmu/dsh-codex-mode --ref main -f "version=$version"
```

A blank version skips npm authorization and publication. A release run finishes with a separate read-only verification job using the original Windows artifact. If registry propagation times out, rerun only the failed verification job.

## Agent verification commands

Use Node 24, npm and tar from the repository root. Neither command publishes anything.

```sh
# Pack, check the manifest and lock, inspect the file list and compare an isolated installation with source
npm run --silent verify-release
# From the release commit, use the original npm-package artifact downloaded from Actions
npm run --silent verify-release -- --published --version X.Y.Z --package-dir ./npm-package
```

The package directory must contain exactly one `.tgz`. Repacking on another OS can change its digest. The offline install disables scripts and skips DSH peer dependencies. The published check waits up to five minutes (`--timeout-ms 300000`) for npm latest and the tarball, then verifies SHA-512 against both registry metadata and downloaded bytes. A digest mismatch fails immediately. Exit code 0 returns a JSON summary on stdout. Diagnostics go to stderr and failures exit nonzero.
