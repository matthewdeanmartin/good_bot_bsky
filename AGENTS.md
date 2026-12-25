# Good Bot for Bluesky

[CONTRIBUTING.md](CONTRIBUTING.md) has setup, checks and project conventions.
[spec/README.md](spec/README.md) records decisions. Update changed decisions
with the code. Contributor and reader skills are under `.agents/skills/`.
Shared workspace guidance lives in `C:\github\AGENTS.md`.

This began as a copy of [good_bot](https://github.com/matthewdeanmartin/good_bot),
the Mastodon version. They are separate products. Do not add Bluesky features
there or Mastodon features here.

## Delivery

- Commit, push and deploy only when the owner asks. Never add co-signatures.
- Omitting ENV targets production. Production always needs explicit approval.
- Use synthetic fixtures for tests, never live accounts.
