# Contributing to Skiplec

English · [简体中文](CONTRIBUTING.zh-CN.md)

## Open an issue

Search [existing issues](https://github.com/huiyuanXP/skiplec-public/issues) first. Use the [bug report or feature request form](https://github.com/huiyuanXP/skiplec-public/issues/new/choose). For bugs, include a minimal example and remove keys, personal data and private course material from logs and screenshots. For features, describe the task you want to complete and your current workaround.

If you are not sure what to work on, see [ROADMAP.md](ROADMAP.md) and issues labeled `good first issue`. For a larger change, open an issue to discuss it first.

Report security problems privately as described in [SECURITY.md](SECURITY.md).

## Run locally

See the [code tour](docs/code-tour.md) to learn where each part lives.

Start with the [Docker prerequisites](README.md#install). For frontend work, install Node.js 24, npm and pnpm. Run these commands in a Bash shell at the repository root.

```bash
npm ci
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml up -d --build
VITE_AUTH_MODE=local VITE_PROXY_TARGET=http://localhost:8010 pnpm dev
```

Open the URL printed by Vite (usually <http://localhost:5173>). The development overlay mounts `backend/` for live reload and exposes the API on localhost port 8010. The proxy in `vite.config.ts` reads `VITE_PROXY_TARGET`. See [the deployment guide](deploy/README.md) for the other local ports and volume mounts.

## Check your changes

Run the relevant checks before editing to establish a baseline. After editing, run the focused tests and repeat the affected checks. The [testing guide](docs/testing.md) maps changes to tests and explains how the Docker test stack works.

```bash
./scripts/ci.sh contracts  # documentation, automation and shared contracts
./scripts/ci.sh frontend   # UI, client code and browser tests
./scripts/ci.sh backend    # API, workers and persistence
./scripts/ci.sh build      # production build
```

## Submit a pull request

Keep each pull request focused on one change. Link the issue if there is one, explain the user impact, and include steps to verify the result. Add regression tests for changed behavior, update the relevant documentation ([one language is enough](#documentation-languages)) and include screenshots for visible UI changes. List the commands you ran, their results and any checks you skipped.

Read the terms below and include the exact agreement sentence at the end of this file in your pull request description.

## Documentation languages

Public documents come in pairs: `X.md` is English and `X.zh-CN.md` is Chinese. You can write in either language and change only that version. A maintainer updates the other one before the change is published. On pull requests, `scripts/check_docs.py` lists the differences between the two versions as warnings, so they do not fail CI. When you run the check locally, set `DOCS_LANGUAGE_MISMATCH=warn` to get the same result.

If you update both versions, use the terms in the [glossary](CONTEXT.md).

## What happens to your pull request

1. We review and discuss your pull request here, and CI runs on it.
2. This repository is generated from our main development repository, so accepted changes first go into that repository and appear here with the next update.
3. When the update is published, we link the commit that contains your change in your pull request and close it. GitHub shows it as **Closed** instead of **Merged**, which means your change is accepted. If we do not accept a pull request, we explain why before closing it.
4. Credit: the public commit has a `Co-authored-by` line with the name and email from your commits. When that email is linked to your GitHub account, the commit shows your avatar and counts toward your contributions. To keep your email private, commit with your GitHub noreply address ([set your commit email address](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address)).

## Contributor terms

By submitting a contribution to Skiplec, you agree that:

1. You wrote the contribution, or you have the right to submit it under these terms.
2. You keep the copyright in your contribution.
3. You grant the Licensor named in `LICENSE` a perpetual, worldwide, non-exclusive, royalty-free, irrevocable, transferable license to use, copy, modify, publish, distribute, make available over a network, sublicense, and sell your contribution, and to license it under any terms, including commercial terms and hosted services.
4. You grant the Licensor and recipients of Skiplec a perpetual, irrevocable, worldwide, royalty-free patent license to make, use, offer, sell, import, and otherwise transfer your contribution, alone or combined with Skiplec. The Licensor may sublicense it, including to users of hosted services. For other recipients, it applies only to use permitted by `LICENSE`.
5. The public receives your contribution under `LICENSE`.
6. Your contribution is provided "as is", without warranty of any kind.

State your agreement in the pull request: `I have read and agree to the Skiplec contributor terms.`
