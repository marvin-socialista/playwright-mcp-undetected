// Make browser_file_upload work in --extension mode.
//
// Why: the extension factory connects to the relay with
//   playwright.chromium.connectOverCDP(relay.cdpEndpoint(), { isLocal: true, ... })
// and isLocal keeps browser._isBrowserCollocatedWithServer at true. With that flag on,
// prepareFilesForUpload leaves local paths as paths, and _setInputFiles hands them to
// Chrome with DOM.setFileInputFiles. Chrome refuses that command for every
// chrome.debugger client ("Not allowed": an extension must not be able to read
// arbitrary local files through DevTools), so every upload failed with
//   fileChooser.setFiles: Protocol error (DOM.setFileInputFiles): Not allowed
//
// The browser really is on the far side of a relay, so tell Playwright so. With the
// flag off it takes the route it already uses for remote browsers: read the file in the
// server process, ship the bytes as a payload, build a File in the page with
// DataTransfer, assign input.files and fire input/change. No DevTools file access, and
// react-dropzone style inputs see an ordinary change event.
//
// Cost: Playwright caps that route at 50 MiB per call (>= fails, summed over the files),
// and webkitdirectory (directory) uploads still need DOM.setFileInputFiles and stay
// unsupported in extension mode. browser_drop with file paths goes through the same
// prepareFilesForUpload, so it now shares that cap too; under it, its in-page payload is
// byte-identical to before. Nothing else reads _isBrowserCollocatedWithServer in this bundle.
//
// Usage, after every `npm i @playwright/mcp@...` in this folder and AFTER
// patch-runtime-toggle.mjs (that one rewrites coreBundle.js from the pristine copy):
//   node patch-extension-upload.mjs node_modules/playwright-core/lib/coreBundle.js
// Idempotent: re-running on a patched bundle is a no-op.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const bundle = process.argv[2]
if (!bundle) throw new Error('usage: node patch-extension-upload.mjs <path to coreBundle.js>')
// Refuse to run before patch-runtime-toggle.mjs has taken its pristine copy: otherwise
// that copy would be made from an already-patched bundle and could no longer revert both.
if (!existsSync(bundle.replace(/\.js$/, '.prepatch.js')))
  throw new Error('coreBundle.prepatch.js missing: run patch-runtime-toggle.mjs first')
let s = readFileSync(bundle, 'utf8')

const before = `    const browser = await playwright.chromium.connectOverCDP(relay.cdpEndpoint(), { isLocal: true, timeout: 0, noDefaults: true });`
const after = `    const browser = await playwright.chromium.connectOverCDP(relay.cdpEndpoint(), { isLocal: false, timeout: 0, noDefaults: true });`

if (s.includes(after)) {
  console.log('already patched: extension uploads go through file payloads in ' + bundle)
  process.exit(0)
}
const count = s.split(before).length - 1
if (count !== 1) throw new Error(`extension marker found ${count} times, expected 1; Playwright layout changed`)
s = s.replace(before, after)
writeFileSync(bundle, s)
console.log('patched: extension uploads go through file payloads in ' + bundle)
