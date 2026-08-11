// Proof of the cause, and it needs nothing installed. Drives Chrome over raw
// CDP so it can enable exactly one thing at a time, and lets the page measure
// itself and POST the result, so nothing here depends on Runtime being on.
//
//   node verify/attribution.mjs
//
// Variants:
//   plain       Chrome, no debugging port at all
//   port-open   debugging port open, nobody connected
//   attached    attached to the page target, no domain enabled
//   runtime     attached + Runtime.enable          <- what Playwright does
//   re-disable  attached + Runtime.enable + Runtime.disable
//
// Low r2 means the cost of Error().stack does not track call depth, which is
// what a browser with nothing attached looks like.
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CANDIDATES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
].filter(Boolean)
const CHROME = CANDIDATES.find(p => existsSync(p))
if (!CHROME) {
  console.error('Chrome not found. Set CHROME=/path/to/chrome and run again.')
  process.exit(1)
}

const MEASURE_DELAY = 6000  // leaves time to attach before the page measures

const PAGE = `<!doctype html><meta charset=utf-8><title>probe</title><body>measuring<script>
const atDepth = d => (function rec(n) {
  if (n === 0) {
    let sink = 0
    const t0 = performance.now()
    for (let i = 0; i < 3; i++) { try { throw new Error('probe') } catch (e) { sink += e.stack ? e.stack.length : 0 } }
    return { dt: (performance.now() - t0) / 3, sink }
  }
  return rec(n - 1)
})(d)

function runtimePerf() {
  let warm = 0
  for (let i = 0; i < 50; i++) warm += atDepth(50).sink
  const xs = [], ys = []
  for (let d = 10; d <= 200; d += 10) {
    let acc = 0
    for (let i = 0; i < 4; i++) { const r = atDepth(d); acc += r.dt; warm += r.sink }
    xs.push(d); ys.push(acc / 4)
  }
  const n = xs.length, mean = a => a.reduce((p, c) => p + c, 0) / n
  const mx = mean(xs), my = mean(ys)
  let num = 0, den = 0
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2 }
  const slope = num / den, intercept = my - slope * mx
  let ssRes = 0, ssTot = 0
  for (let i = 0; i < n; i++) { const p = slope * xs[i] + intercept; ssRes += (ys[i] - p) ** 2; ssTot += (ys[i] - my) ** 2 }
  return { r2: +(1 - ssRes / ssTot).toFixed(2), slopePositive: slope > 0,
           totalMs: +ys.reduce((p, c) => p + c, 0).toFixed(3) }
}

function consoleProbe() {
  let seen = false
  const original = Error.prepareStackTrace
  Error.prepareStackTrace = function () { seen = true; return original }
  console.log(new Error(''))
  Error.prepareStackTrace = original
  return seen
}

setTimeout(() => {
  const runs = [runtimePerf(), runtimePerf(), runtimePerf()]
  fetch('/result', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: new URLSearchParams(location.search).get('label'), runs, consoleProbe: consoleProbe() }) })
}, ${MEASURE_DELAY})
</script>`

const results = []
let resolveResult = null
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/result') {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => { res.writeHead(204).end(); const p = JSON.parse(body); results.push(p); resolveResult?.(p) })
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE)
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const pageUrl = label => `http://127.0.0.1:${PORT}/?label=${label}`
const waitForResult = (ms = 60000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout')), ms)
  resolveResult = v => { clearTimeout(t); resolve(v) }
})

const profiles = []
const newProfile = () => { const p = mkdtempSync(join(tmpdir(), 'cdp-attr-')); profiles.push(p); return p }
const sleep = ms => new Promise(r => setTimeout(r, ms))

let nextId = 1
const rpc = (ws, method, params, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++
  const onMsg = ev => {
    const msg = JSON.parse(ev.data)
    if (msg.id !== id) return
    ws.removeEventListener('message', onMsg)
    msg.error ? reject(new Error(method + ': ' + JSON.stringify(msg.error))) : resolve(msg.result)
  }
  ws.addEventListener('message', onMsg)
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
})

async function runVariant(label, { debugPort = false, attach = false, runtimeEnable = false, runtimeDisable = false }) {
  const profile = newProfile()
  const proc = spawn(CHROME, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    ...(debugPort ? ['--remote-debugging-port=0'] : []), pageUrl(label)], { detached: true, stdio: 'ignore' })
  let ws
  try {
    if (attach) {
      let endpoint
      for (let i = 0; i < 60 && !endpoint; i++) {
        await sleep(200)
        try {
          const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim()
          endpoint = (await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json())).webSocketDebuggerUrl
        } catch {}
      }
      if (!endpoint) throw new Error('no devtools endpoint')
      ws = new WebSocket(endpoint)
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')) })
      const { targetInfos } = await rpc(ws, 'Target.getTargets')
      const target = targetInfos.find(t => t.type === 'page' && t.url.includes('label=' + label))
      if (!target) throw new Error('page target not found')
      const { sessionId } = await rpc(ws, 'Target.attachToTarget', { targetId: target.targetId, flatten: true })
      if (runtimeEnable) await rpc(ws, 'Runtime.enable', {}, sessionId)
      if (runtimeDisable) await rpc(ws, 'Runtime.disable', {}, sessionId)
    }
    await waitForResult()
  } catch (e) {
    console.log(`${label}: ${e.message}`)
  } finally {
    try { ws?.close() } catch {}
    try { process.kill(-proc.pid) } catch { try { proc.kill() } catch {} }
    await sleep(800)
  }
}

console.log(`\nusing ${CHROME}`)
console.log('five short Chrome sessions on scratch profiles, about a minute\n')

await runVariant('plain', {})
await runVariant('port-open', { debugPort: true })
await runVariant('attached', { debugPort: true, attach: true })
await runVariant('runtime', { debugPort: true, attach: true, runtimeEnable: true })
await runVariant('re-disable', { debugPort: true, attach: true, runtimeEnable: true, runtimeDisable: true })

server.close()
for (const p of profiles) { try { rmSync(p, { recursive: true, force: true }) } catch {} }

console.log('\nlabel        console  r2 x3                slope+  totalMs x3')
for (const r of results) {
  console.log(r.label.padEnd(13) + String(r.consoleProbe).padEnd(9) +
    r.runs.map(x => x.r2.toFixed(2)).join(' ').padEnd(21) +
    r.runs.map(x => x.slopePositive ? 'y' : 'n').join('').padEnd(8) +
    r.runs.map(x => x.totalMs).join(' '))
}
console.log('\nExpect: everything flat and quiet until Runtime.enable, then a good linear')
console.log('fit and several times the cost, and back to baseline after Runtime.disable.')
process.exit(0)
