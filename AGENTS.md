# SMC agent notes

Static site. See `.cursor/skills/verify-SMC/SKILL.md`.

## Verification and guardrails

Before claiming a change is done, prove it with `.cursor/skills/verify-SMC/SKILL.md` (evidence in `/tmp/verify-SMC-evidence/`).

| Rule | Enforced by |
| --- | --- |
| Images, scripts, CSS and data referenced by `mainPage.html` exist (case-sensitive; history: image files renamed between versions) | `node scripts/check-repo.mjs` (localRefs), run in CI |
| Data files loaded from `static/plot.js` exist | `scripts/check-repo.custom.mjs`, run in CI |
