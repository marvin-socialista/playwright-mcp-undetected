// Patch Playwright's bundled Chromium FrameSession so Runtime stays disabled
// while a page runs: enable it, let the execution contexts announce themselves,
// then disable again immediately.
//
// Why: Runtime.enable is the single reason a CDP-driven Chrome is detectable.
// It makes console calls get forwarded (so formatting an Error calls
// Error.prepareStackTrace, the classic probe) and it makes V8 collect full stack
// traces, so the cost of new Error().stack grows with call depth. Measured on a
// scratch profile: with Runtime.enable r2 = 0.35 / 0.79 / 0.80 and 2 to 6 times
// the cost, without it r2 ~ 0.00 and cost flat, same as a browser with nothing
// attached at all.
//
// This is the "enableDisable" technique from rebrowser-patches, ported by hand
// because their patcher only knows Playwright's old unbundled file layout and
// fails on anything that ships lib/coreBundle.js.
//
// Cost: CDP no longer forwards console messages, so browser_console_messages
// stays empty. cdp-mask.js keeps an in-page buffer to make up for it.
//
// Usage, after every `npm i @playwright/mcp@...` in this folder:
//   node patch-runtime-toggle.mjs node_modules/playwright-core/lib/coreBundle.js
//   node patch-extension-upload.mjs node_modules/playwright-core/lib/coreBundle.js
// in that order: this script rewrites coreBundle.js from the pristine copy, so it
// drops the upload patch, which is why that one runs second.
// Revert both by restoring coreBundle.prepatch.js over coreBundle.js.
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'

const bundle = process.argv[2]
if (!bundle) throw new Error('usage: node patch-runtime-toggle.mjs <path to coreBundle.js>')
const backup = bundle.replace(/\.js$/, '.prepatch.js')
if (!existsSync(backup)) copyFileSync(bundle, backup)
let s = readFileSync(backup, 'utf8')

// 1. The initial enable becomes enable-then-disable.
const initMarker = `          lifecycleEventsEnabled = this._client.send("Page.setLifecycleEventsEnabled", { enabled: true }),
          this._client.send("Runtime.enable", {}),`
if (!s.includes(initMarker)) throw new Error('init marker not found, Playwright layout changed')
s = s.replace(initMarker, `          lifecycleEventsEnabled = this._client.send("Page.setLifecycleEventsEnabled", { enabled: true }),
          this._rbRuntimeEnable(),`)

// 2. Re-enable when a new document commits, so its contexts are announced.
const navMarker = `      _onFrameNavigated(framePayload, initial) {
        if (this._eventBelongsToStaleFrame(framePayload.id))
          return;`
if (!s.includes(navMarker)) throw new Error('nav marker not found, Playwright layout changed')
s = s.replace(navMarker, `      async _rbRuntimeEnable() {
        this._rbContextsSeen = 0;
        if (this._rbDisableTimer) { clearTimeout(this._rbDisableTimer); this._rbDisableTimer = void 0; }
        this._rbRuntimeOn = true;
        try { await this._client.send("Runtime.enable", {}); } catch (e) { this._rbRuntimeOn = false; return; }
        // Every context that exists has been announced by the time enable returns, so
        // close at once. Only wait when the utility world is still missing, which
        // happens on initial page creation, while the page is paused anyway.
        this._rbScheduleDisable(this._rbContextsSeen >= 2 ? 0 : 120);
      }
      _rbScheduleDisable(delay) {
        if (!this._rbRuntimeOn) return;
        if (this._rbDisableTimer) clearTimeout(this._rbDisableTimer);
        this._rbDisableTimer = void 0;
        const off = () => {
          this._rbDisableTimer = void 0;
          if (!this._rbRuntimeOn) return;
          this._rbRuntimeOn = false;
          try { this._client._sendMayFail("Runtime.disable"); } catch (e) {}
        };
        if (delay <= 0) off();
        else this._rbDisableTimer = setTimeout(off, delay);
      }
      _onFrameNavigated(framePayload, initial) {
        if (this._eventBelongsToStaleFrame(framePayload.id))
          return;
        if (!initial) void this._rbRuntimeEnable();`)

// 3. Once the main world and the utility world have both reported in, there is
//    nothing left to wait for, so close the window immediately.
const ctxMarker = `        this._contextIdToContext.set(contextPayload.id, context2);
      }`
if (!s.includes(ctxMarker)) throw new Error('context marker not found, Playwright layout changed')
s = s.replace(ctxMarker, `        this._contextIdToContext.set(contextPayload.id, context2);
        this._rbContextsSeen = (this._rbContextsSeen || 0) + 1;
        this._rbScheduleDisable(this._rbContextsSeen >= 2 ? 0 : 60);
      }`)

// 4. Dedicated workers. Stock Playwright enables Runtime on every worker session and
//    never turns it off, so a probe inside a worker still sees the debugger (measured
//    2026-09-11: isAutomatedWithCDPInWebWorker on every load). Enable, and once the
//    worker's context has been announced disable again, and only then let it run.
//    Commands on one session are handled in order, so the worker script starts with
//    Runtime already off. The timeout covers a context that only appears on resume.
const workerMarker = `        session2._sendMayFail("Runtime.enable");
        this._crPage._networkManager.addSession(session2, this._page.frameManager.frame(event.targetInfo.parentFrameId ?? this._targetId) ?? void 0).catch(() => {
        });
        session2._sendMayFail("Runtime.runIfWaitingForDebugger");`
if (!s.includes(workerMarker)) throw new Error('worker marker not found, Playwright layout changed')
s = s.replace(workerMarker, `        session2._sendMayFail("Runtime.enable");
        this._crPage._networkManager.addSession(session2, this._page.frameManager.frame(event.targetInfo.parentFrameId ?? this._targetId) ?? void 0).catch(() => {
        });
        let rbResumed = false;
        const rbResume = () => { if (rbResumed) return; rbResumed = true; session2._sendMayFail("Runtime.runIfWaitingForDebugger"); };
        session2.once("Runtime.executionContextCreated", () => { session2._sendMayFail("Runtime.disable"); rbResume(); });
        setTimeout(rbResume, 100);`)

// 5. Service workers, same treatment, including the restart after a crash.
const swMarker = `        session2.send("Runtime.enable", {}).catch((e) => {
        });
        session2.send("Runtime.runIfWaitingForDebugger").catch((e) => {
        });
        session2.on("Inspector.targetReloadedAfterCrash", () => {
          session2._sendMayFail("Runtime.runIfWaitingForDebugger", {});
        });`
if (!s.includes(swMarker)) throw new Error('service worker marker not found, Playwright layout changed')
s = s.replace(swMarker, `        const rbStart = () => {
          let rbResumed = false;
          const rbResume = () => { if (rbResumed) return; rbResumed = true; session2._sendMayFail("Runtime.runIfWaitingForDebugger", {}); };
          session2.once("Runtime.executionContextCreated", () => { session2._sendMayFail("Runtime.disable"); rbResume(); });
          session2._sendMayFail("Runtime.enable", {});
          setTimeout(rbResume, 100);
        };
        rbStart();
        session2.on("Inspector.targetReloadedAfterCrash", rbStart);`)

writeFileSync(bundle, s)
console.log('patched: Runtime enable/disable toggle installed in ' + bundle)
