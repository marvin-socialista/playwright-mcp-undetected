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
// Revert by restoring coreBundle.prepatch.js over coreBundle.js.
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
        this._rbScheduleDisable(120);
      }
      _rbScheduleDisable(delay) {
        if (!this._rbRuntimeOn) return;
        if (this._rbDisableTimer) clearTimeout(this._rbDisableTimer);
        this._rbDisableTimer = setTimeout(() => {
          this._rbDisableTimer = void 0;
          if (!this._rbRuntimeOn) return;
          this._rbRuntimeOn = false;
          try { this._client._sendMayFail("Runtime.disable"); } catch (e) {}
        }, delay);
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

writeFileSync(bundle, s)
console.log('patched: Runtime enable/disable toggle installed in ' + bundle)
