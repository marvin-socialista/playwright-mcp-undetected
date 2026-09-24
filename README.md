# playwright-mcp-undetected

Let an AI agent drive **your own, logged-in Chrome** through [Playwright MCP](https://github.com/microsoft/playwright-mcp) and the Playwright Extension, without the browser announcing that it is being automated.

No fake user agents, no spoofed GPU, no lying about hardware. The browser really is yours. This repo removes the one thing that still gives it away: the DevTools protocol.

---

## The problem

Playwright MCP has an `--extension` mode. Instead of launching a throwaway Chromium, it attaches to the Chrome you actually use, through the [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm). Your profile, your logins, your history, your real fingerprint.

That already beats every stealth plugin. Measured through the extension:

```
webdriver  false (boolean, native)   ua       Chrome/151.0.0.0, no automation token
languages  your real Accept-Language q-list   tz  your real timezone
cores      real                      gpu      real (Apple M4 Pro, ANGLE Metal)
```

And yet `deviceandbrowserinfo.com/are_you_a_bot` still said **"You are a bot!"**. Its raw output pointed at exactly three signals out of twenty-two:

```
isBot: true
  isAutomatedWithCDP:              true
  isAutomatedWithCDPInWebWorker:   true
  hasInconsistentTimingResolution: true
  every other signal:              false
```

`isPlaywright`, `hasWebdriverTrue`, `isHeadlessChrome`, `hasInconsistentChromeObject`, `isWebGLInconsistent`, `hasInconsistentClientHints`: all false. Nothing about the browser or the profile gave it away. The protocol attachment did.

### What those probes actually do

**The console probe.** A CDP client with `Runtime.enable` gets console calls forwarded to it. Forwarding an `Error` means V8 has to format its stack, and formatting consults `Error.prepareStackTrace`. So a page can set that hook itself and watch it fire:

```js
let seen = false
const original = Error.prepareStackTrace
Error.prepareStackTrace = function () { seen = true; return original }
console.log(new Error(''))
// seen === true only when something is listening on the protocol
```

The same test runs inside a web worker, because Playwright attaches to workers too.

**The stack-cost probe.** Despite its name, `hasInconsistentTimingResolution` has nothing to do with timer granularity. It recurses 10 to 200 frames deep, times `new Error()` plus reading `.stack`, and regresses cost against depth. With `Runtime.enable` on, V8 collects full stack traces, so the cost grows with depth and the fit is good.

### Where it comes from, measured

Raw CDP, scratch profiles, one variable at a time, three samples each. Low r² means cost does not track call depth, which is what an unattached browser looks like.

| what was done to Chrome | console probe | r² | total cost |
| --- | --- | --- | --- |
| nothing, plain Chrome | false | 0.01 / 0.00 / 0.00 | 0.16 / 0.17 / 0.07 ms |
| `--remote-debugging-port`, nobody connected | false | 0.00 / 0.00 / 0.00 | 0.18 / 0.18 / 0.15 ms |
| attached to the page target, no domain enabled | false | 0.00 / 0.04 / 0.03 | 0.07 / 0.08 / 0.05 ms |
| **`Runtime.enable`** | **true** | **0.35 / 0.79 / 0.80** | **0.94 / 0.40 / 0.46 ms** |
| enable, then `Runtime.disable` | false | 0.03 / 0.00 / 0.05 | 0.21 / 0.18 / 0.06 ms |

**Attaching a debugger costs nothing and hides nothing. `Runtime.enable` causes both signals, and disabling it restores baseline completely.**

`Error.stackTraceLimit` is not a way out: at 0 the slope stays positive (r² 0.25), so the inspector's own capture ignores the JS-visible limit.

Reproduce it yourself, no install needed:

```sh
node verify/attribution.mjs
```

---

## The fix

Two parts against detection, plus one that makes file uploads work, all in `src/`.

### 1. `cdp-mask.js`, an init script

Leaves `Error.prepareStackTrace` completely alone and instead makes sure no `Error` object ever reaches the native console binding, so there is no stack to format. The same shield is prepended into worker blobs by proxying `Blob`, `URL.createObjectURL` and `Worker`.

Every hook is a `Proxy` over the native function, so `name`, `length` and `prototype` stay correct, and a `Function.prototype.toString` router keeps `console.log.toString()` reporting `function log() { [native code] }`.

| | `isAutomatedWithCDP` | `isAutomatedWithCDPInWebWorker` |
| --- | --- | --- |
| without it | true | true |
| with it | **false** | **false** |

### 2. `patch-runtime-toggle.mjs`, a patch for the bundled Playwright

Keeps `Runtime` disabled while a page runs: enable it, let the execution contexts announce themselves, disable it again immediately, repeat on every committed navigation. This is technique 3 from [rebrowser-patches](https://github.com/rebrowser/rebrowser-patches), ported by hand.

Why ported: rebrowser's patcher edits `lib/server/chromium/crPage.js`, and current Playwright ships everything inside a single `lib/coreBundle.js`, so it exits with `cannot find file to patch`.

Why a toggle and not a removal: **deleting `Runtime.enable` outright breaks 7 of 10 tools**, measured. Playwright learns its execution contexts from those events, so evaluate, snapshot, screenshot and console all time out. Only navigation survives.

The window is kept as short as it can be. Once both the main world and Playwright's utility world have reported in, which is normally already the case by the time `Runtime.enable` returns, it closes at once. The 120 ms fallback only remains for the initial page, which is paused at that point anyway. An earlier version always rescheduled the disable to 120 ms, and since it reopens on every frame navigation, iframes included, `Runtime` was on for exactly the moment a detector's own iframe ran its probes.

Workers get the same treatment. Stock Playwright enables `Runtime` on every dedicated and service worker and never turns it off, so a probe inside a worker still saw the debugger. The patch enables it, waits for the worker's context to be announced, disables it, and only then lets the worker script start. Commands on one session run in order, so the worker never runs with `Runtime` on.

### 3. `patch-extension-upload.mjs`, file uploads in extension mode

Stock `--extension` mode fails every `browser_file_upload` with:

```
fileChooser.setFiles: Protocol error (DOM.setFileInputFiles): Not allowed
```

That "Not allowed" comes from Chrome, not Playwright. `DOM.setFileInputFiles` reads local files on the browser side, and Chrome refuses it for every `chrome.debugger` client, so that an extension cannot read arbitrary files through DevTools. No patch on the Playwright side can lift that.

What can be changed is which route Playwright takes. The extension connects with `connectOverCDP(..., { isLocal: true })`, which tells Playwright the browser shares its filesystem, so it hands Chrome the paths. The patch flips that to `isLocal: false`, which is simply true here: the browser sits on the far side of a relay. Playwright then takes the route it already uses for remote browsers: read the file in the server process, ship the bytes, build a `File` in the page with `DataTransfer`, assign `input.files` and fire `input` and `change`. Nothing else in the bundle reads that flag.

Limits, all inherited from that route: 50 MiB per call, summed over the files. `browser_drop` with file paths shares that cap. `webkitdirectory` inputs (whole-directory uploads) still need `DOM.setFileInputFiles` and stay unsupported.

### Result

Six page loads out of six on the finished setup:

```
You are human!   isBot false   isAutomatedWithCDP false
                 isAutomatedWithCDPInWebWorker false
                 hasInconsistentTimingResolution false      all 22 signals false
```

`bot.sannysoft.com` stays clean, CreepJS reports 0% headless and 0% stealth, and browserscan.net says Normal. `nowsecure.nl` loads too, although as of 11 September 2026 it no longer serves a Cloudflare challenge at all, so that one proves little.

Re-measured on 24 September 2026 with the worker fix and the shorter window, through `verify/verify.mjs`: both console probes false, stack cost r² 0.05, deviceandbrowserinfo "You are human!", sannysoft 58 rows clean, browserscan Normal.

---

## Requirements

- Node 20 or newer (developed on 24)
- Google Chrome (developed on 151)
- The [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm) installed in the Chrome profile you actually use
- An MCP client. Claude Code is what the instructions assume, but any MCP client works
- Developed and measured on macOS. The install script is POSIX shell, so Linux should be fine, Windows needs the manual route

---

## Install

### With your agent

Clone it and let the agent read the repo. [`CLAUDE.md`](CLAUDE.md) contains a step-by-step install procedure written for an agent, including how to verify its own work.

```sh
git clone https://github.com/marvin-socialista/playwright-mcp-undetected
cd playwright-mcp-undetected
claude
```

Then say: *"Read CLAUDE.md and set this up for me."*

### By hand

```sh
./install.sh
```

It installs a pinned `@playwright/mcp` into `~/.playwright-mcp-undetected`, applies both patches, writes an MCP config that points at `cdp-mask.js`, and prints the exact `claude mcp add` command to register it.

Then restart your MCP client so it picks up the new server.

### About the pairing token

The extension shows a token in its connect dialog. It lives in that page's `localStorage['auth-token']` and survives restarts, changing only when you click "Regenerate token" (after which Chrome needs a restart).

- **With** `PLAYWRIGHT_MCP_EXTENSION_TOKEN` set to it, the server connects silently and attaches to the connect tab itself, so none of your existing tabs is touched.
- **Without** it, you get the approval dialog and pick a tab by hand. That is one click more, and arguably the safer default.

---

## Verify

```sh
node verify/verify.mjs      # detection probes and live verdicts from four detectors
node verify/smoke.mjs       # 10-point functional test, so you know nothing broke
node verify/attribution.mjs # proves the cause, works without installing anything
```

`verify.mjs` drives your real Chrome, so a tab will open and navigate. It ends on `about:blank`.

---

## What it costs

**Console messages.** With `Runtime` disabled while the page runs, CDP no longer forwards console output, so `browser_console_messages` comes back empty. That was the only difference against a stock server across a 10-point smoke test. `cdp-mask.js` keeps a 300-entry in-page buffer instead, behind a `Symbol` rather than a window property, so a page enumerating globals does not trip over it:

```js
// browser_evaluate
() => window[Object.getOwnPropertySymbols(window).find(s => s.description === 'pwlog')]()
// [{ level: 'warn', text: 'hello' }, { level: 'error', text: 'Error: boom' }]
```

**A pinned version.** The patched build no longer follows `@latest`. To move it forward:

```sh
cd ~/.playwright-mcp-undetected
npm i @playwright/mcp@<version>
node patch-runtime-toggle.mjs node_modules/playwright-core/lib/coreBundle.js
node patch-extension-upload.mjs node_modules/playwright-core/lib/coreBundle.js
```

In that order: the first rewrites the bundle from the pristine copy, the second edits it in place and is a no-op when already applied. Both patchers assert on their anchors and refuse rather than half-patching if Playwright's layout moves. `coreBundle.prepatch.js` beside them is the pristine copy, restore it to revert both. To drop the whole thing, point your MCP server back at `npx -y @playwright/mcp@latest`.

**File uploads need a path in the working directory.** The MCP server's own workspace check refuses a path outside the directory the session was started in ("File access denied"), before any of the above runs. Separately, in extension mode `browser_click` and `browser_hover` can time out "waiting for element to be ... stable" when the attached tab is in the background, because Chrome stops animation frames there. `browser_tabs select` on that tab brings it forward.

**A theoretical race.** Technique 3 has a short window at document start where `Runtime` is on, now only until the new document's contexts have announced themselves. The mask closes the console probe deterministically regardless, and the stack-cost probe measures clean, but a detector that probes in the first milliseconds of a document could still see it. Technique 1 from rebrowser (a binding in the main world) has no window at all and would be the better port if someone wants to do it.

---

## What this is not

- **Not a general cloak.** IP reputation, TLS and HTTP/2 fingerprints, behavioural analysis, mouse and keyboard timing, CAPTCHA challenges: all untouched. This fixes protocol-level detection, nothing else.
- **Not tested against every vendor.** The verdicts here come from one detection stack plus four public test pages. Cloudflare's and DataDome's production configurations are not the same thing as their public demos.
- **Not a licence to hammer other people's sites.** It drives the browser you are logged into everywhere. A shared tab exposes that session to the client, and anything you do runs as you. Automate what you are allowed to automate, respect terms of service and rate limits, and keep it to your own accounts.

---

## Credits

- [rebrowser-patches](https://github.com/rebrowser/rebrowser-patches) for the analysis of the `Runtime.enable` leak and the three techniques, one of which this ports by hand.
- [Antoine Vastel](https://antoinevastel.com/) and `deviceandbrowserinfo.com`, whose test page is the reference detector used throughout, and whose probes are quoted here.
- [Microsoft Playwright](https://github.com/microsoft/playwright) and the Playwright Extension, which make the whole real-Chrome path possible.
- [DataDome's write-up](https://datadome.co/threat-research/how-new-headless-chrome-the-cdp-signal-are-impacting-bot-detection/) on the CDP signal.

## License

MIT, see [LICENSE](LICENSE).

## Buy me a coffee

If this saved you an afternoon of bisecting CDP domains: [buymeacoffee.com/socialista](https://buymeacoffee.com/socialista)
