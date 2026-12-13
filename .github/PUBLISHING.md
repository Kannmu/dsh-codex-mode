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

A run with no version does not exercise npm authorization. Verify a release with `npm view @kannmu/dsh-codex-mode@latest version --prefer-online`.
