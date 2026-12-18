# Publishing to npm

The package name `dsh-jupyter-lab-agent` is unscoped and was available on the public npm registry when this workflow was prepared. Re-check with `npm view dsh-jupyter-lab-agent version` before the first release.

## The first publish cannot use OIDC

npm attaches a trusted publisher to an **existing** package, so a brand-new package cannot be published by GitHub Actions OIDC alone. The first version needs either a local `npm publish` or a one-time npm token. After that, configure trusted publishing and delete the token.

## One-time first publish

### Option A — from a machine with Node and npm

```sh
npm login
npm publish --access public
```

Run this in the repository root. `private` is already removed, and `prepublishOnly` checks the two JavaScript entry points first. npm asks for the account's 2FA code when required.

### Option B — from GitHub Actions with a one-time token

1. On npmjs.com create a **granular access token** with read/write access for packages and **Bypass two-factor authentication** enabled. CI has no 2FA prompt.
2. In the GitHub repository: **Settings → Secrets and variables → Actions → New repository secret**, name `NPM_TOKEN`, value the token.
3. **Actions → Publish npm package → Run workflow** on `main`.

The workflow sees `NPM_TOKEN`, publishes without provenance, and then you should **delete the `NPM_TOKEN` secret** so the next run uses trusted publishing.

## Configure trusted publishing

After the package exists:

1. Open `https://www.npmjs.com/package/dsh-jupyter-lab-agent/access`.
2. **Trusted Publisher → GitHub Actions**.
3. Repository: `qwelongh/dsh-jupyter-lab-agent`.
4. Workflow filename: `publish.yml`.
5. Environment: leave empty (the workflow does not use a GitHub environment).

npm validates the trust on the first OIDC publish. GitHub expires unvalidated trusted-publisher configurations after 48 hours, so run a release soon after configuring.

## Subsequent releases

1. Bump `version` in `package.json` and `PLUGIN_VERSION` in `index.js`; update `CHANGELOG.md`.
2. Commit and push.
3. Create a GitHub **Release** with tag `vX.Y.Z` (matching `package.json`), or run the **Publish npm package** workflow manually.
4. The workflow publishes with `--provenance` through OIDC. No long-lived token is stored.

## Verify

```sh
npm view dsh-jupyter-lab-agent version
npm view dsh-jupyter-lab-agent dist.tarball
```

Then install it through the Harness CLI:

```sh
dsh plugin --profile <profile> add dsh-jupyter-lab-agent
```

## Notes

- The first-publish OIDC limitation is tracked in [npm/documentation#1926](https://github.com/npm/documentation/issues/1926).
- Never commit an npm token. The workflow only reads `secrets.NPM_TOKEN` and never prints it.
- `engines.dsh` is `>=0.2.2-rc.1 <0.4.0`. npm ignores that key, but a newer DSH may refuse to load the plugin until the range is updated after testing (0.3.0-rc.1 is allowed as of 0.4.2).
- If you prefer a scoped name such as `@qwelongh/dsh-jupyter-lab-agent`, update `name`, run `npm publish --access public`, and change the install command in the README.