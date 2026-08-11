# Agents

The install procedure for an AI agent lives in [`CLAUDE.md`](CLAUDE.md). It applies to any agent, not just Claude Code: the file name is what Claude Code loads automatically.

Read it before running anything in this repo, and read [`README.md`](README.md) for why the fix looks the way it does.

Two rules that matter more than the steps:

1. **Report what you measured, not what you hoped.** `verify/verify.mjs` prints pass or FAIL per probe. If something still leaks, say so.
2. **Never respond to a detection by faking values.** No spoofed user agent, GPU, core count, timers or languages. The entire point is that the browser is genuinely the user's. Fabricated values that contradict the real machine are what create new tells. If a site blocks anyway, say it is blocked.
