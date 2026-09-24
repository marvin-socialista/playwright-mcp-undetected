# Install procedure, written for an agent

You are setting up `playwright-mcp-undetected` on this machine. Read this file top to bottom before running anything. [`README.md`](README.md) has the reasoning and the measurements, this file has the procedure.

**What you are installing:** an MCP server that drives the user's own, logged-in Chrome through the Playwright Extension, patched so that `Runtime.enable` is not left on. That single CDP command is what makes an attached browser detectable. See README for the evidence.

---

## Before you start, check these

1. **Node 20 or newer.** `node -v`
2. **Google Chrome is installed.** On macOS `/Applications/Google Chrome.app`, on Linux `google-chrome`.
3. **The Playwright Extension is installed in the Chrome profile the user actually uses.** Verify, do not assume:
   - macOS: `ls ~/Library/Application\ Support/Google/Chrome/*/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm`
   - Linux: `ls ~/.config/google-chrome/*/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm`
   - If it is missing, stop and give the user this link: https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm . The server refuses to start without it.
4. **An MCP client.** These steps use the `claude` CLI. For another client, register the same command and env in its own config.

If any check fails, say so and stop. Do not improvise a workaround, and in particular do not fall back to a launched browser with a fake fingerprint. That is the thing this repo exists to avoid.

---

## Step 1. Install and patch

```sh
./install.sh
```

It is idempotent. It will:

- create `~/.playwright-mcp-undetected` (override with `PREFIX=...`)
- copy `cdp-mask.js`, `patch-runtime-toggle.mjs` and `patch-extension-upload.mjs` there
- `npm i @playwright/mcp@0.0.79` (override with `MCP_VERSION=...`)
- apply the Runtime toggle patch to `node_modules/playwright-core/lib/coreBundle.js`, then the upload patch (that order, the first rewrites the bundle from its pristine copy)
- write `mcp-config.json` with an absolute path to `cdp-mask.js`
- print the `claude mcp add` command for step 3

**If a patch step fails** with `marker not found`, the Playwright version in that MCP release has moved the code. Do not try to force it. Report the failure, and tell the user their options: pin to `0.0.79` (`MCP_VERSION=0.0.79 ./install.sh`), or update the failing patcher in `src/` against the new layout. Half a patch is worse than none.

## Step 2. Get the pairing token (optional but recommended)

Ask the user for it, do not go looking for it in their browser storage:

> Open the Playwright Extension in Chrome, start a connection so the connect dialog appears, and copy the token it shows.

- **Token given:** put it in the server env as `PLAYWRIGHT_MCP_EXTENSION_TOKEN`. The server then connects silently and attaches to the connect tab itself, so no existing tab is hijacked.
- **No token:** register without it. Every connection then shows an approval dialog where the user picks a tab. Everything still works, it is one click per session.

Never write the token into a file inside this repo. It belongs in the MCP client config only.

## Step 3. Register the server

```sh
claude mcp add --scope user playwright-ext \
  -e PLAYWRIGHT_MCP_EXTENSION_TOKEN=<token> \
  -- node "$HOME/.playwright-mcp-undetected/node_modules/@playwright/mcp/cli.js" \
     --extension --browser chrome \
     --config "$HOME/.playwright-mcp-undetected/mcp-config.json"
```

Drop the `-e` line if there is no token. Then check it: `claude mcp get playwright-ext` should say Connected.

**The tools only appear after the MCP client restarts.** Tell the user that explicitly, and do not claim the setup is finished until they have restarted and the tools show up.

## Step 4. Verify, and report what you actually measured

```sh
node verify/smoke.mjs    # nothing broke
node verify/verify.mjs   # nothing leaks
```

Both take an optional `--cli <path>` if the install prefix was changed.

Report the real output. If `verify.mjs` says a probe is still true, say so plainly rather than presenting the install as a success. Useful things to check in that case:

- Is the server actually running the patched build, not `npx @playwright/mcp@latest`? Check `claude mcp get playwright-ext`.
- Did `--config` reach the server, so `cdp-mask.js` is loaded? Init scripts only apply to documents loaded after connecting, so a tab that was already open needs a reload.
- Did the patch apply? `grep -c _rbRuntimeEnable ~/.playwright-mcp-undetected/node_modules/playwright-core/lib/coreBundle.js` should be 3.
- If only the `file upload` smoke check fails with `DOM.setFileInputFiles: Not allowed`, the upload patch is missing: `grep -c 'isLocal: false, timeout: 0, noDefaults' ~/.playwright-mcp-undetected/node_modules/playwright-core/lib/coreBundle.js` should be 1.

---

## Things to tell the user, not bury

- **`browser_console_messages` will be empty.** That is by design: console forwarding is a CDP feature and it is off. The in-page buffer replaces it:
  ```js
  // browser_evaluate
  () => window[Object.getOwnPropertySymbols(window).find(s => s.description === 'pwlog')]()
  ```
- **The build is pinned.** It no longer follows `@latest`. Updating means `npm i @playwright/mcp@<version>` in the prefix, then re-running both patchers, `patch-runtime-toggle.mjs` first. Mention this whenever Playwright versions come up later.
- **File uploads work, within limits.** `browser_file_upload` needs absolute paths under the directory the session was started in, at most 50 MiB per call, and no whole-directory inputs. If a click times out waiting for an element to be stable, the attached tab is in the background: `browser_tabs select` it first.
- **This drives their real, logged-in browser.** Navigation happens in their own window and a shared tab carries their sessions. Say which browser you are using when you use it.
- **What is not covered:** IP reputation, TLS and HTTP/2 fingerprints, behavioural signals, CAPTCHAs. If a site blocks anyway, say that it is blocked. Do not start faking timers, hardware values or fingerprints on top: fabricating values that contradict the real machine is what creates new tells, and it undoes the entire point of driving a genuine browser.

## If you are asked to extend this

- The remaining theoretical hole is the short window at document start where `Runtime` is briefly on (technique 3). The fix with no window at all is rebrowser's technique 1, a binding in the main world to learn the context id. Porting that into the bundle is the natural next contribution.
- Do not add fingerprint spoofing to `cdp-mask.js`. It has exactly one job: make sure no `Error` reaches the native console binding, in the page and in workers. Keep it that size and keep every hook a `Proxy` over the native function so `toString`, `name` and `length` stay honest.
