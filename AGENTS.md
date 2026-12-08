# Agent notes

## Review guidelines

These apply to automated PR reviews (Codex and other bots).

- Report only P0 and P1 issues: bugs a real user or caller will hit on the path this change touches, security holes, data loss, or money errors.
- Do not report P2 or P3 findings, style, naming, missing tests, or extra hardening.
- Leave out any finding that needs a contrived input or a case that nothing in the code or real data produces.
