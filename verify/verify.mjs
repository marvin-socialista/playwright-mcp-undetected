// Does anything still leak? Runs the detection probes and four public
// detectors through the installed MCP server, in your real Chrome.
//
//   node verify/verify.mjs [--cli /path/to/@playwright/mcp/cli.js]
//
// A tab will open and navigate. It ends on about:blank.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argCli = process.argv.indexOf('--cli')
const PREFIX = process.env.PREFIX ?? join(homedir(), '.playwright-mcp-undetected')
const CLI = argCli > -1 ? process.argv[argCli + 1] : join(PREFIX, 'node_modules/@playwright/mcp/cli.js')
const CONFIG = process.env.MCP_CONFIG ?? join(PREFIX, 'mcp-config.json')

if (!existsSync(CLI)) {
  console.error(`MCP cli not found at ${CLI}\nRun ./install.sh first, or pass --cli <path>.`)
  process.exit(1)
}

const args = [CLI, '--extension', '--browser', 'chrome']
if (existsSync(CONFIG)) args.push('--config', CONFIG)
else console.error(`note: ${CONFIG} not found, running without the console mask\n`)

const srv = spawn('node', args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
let buf = ''; const pending = new Map(); let nextId = 1
srv.stdout.on('data', chunk => {
  buf += chunk.toString(); let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
    if (!line) continue
    let msg; try { msg = JSON.parse(line) } catch { continue }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id)
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
    }
  }
})
let stderrBuf = ''
srv.stderr.on('data', d => { stderrBuf += d.toString() })
const send = (method, params) => {
  const id = nextId++
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((res, rej) => {
    pending.set(id, { resolve: res, reject: rej })
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timed out')) } }, 90000)
  })
}
const text = r => (r.content ?? []).map(c => c.text ?? '').join('\n')
// Tool errors come back as content, not as a JSON-RPC error, so they have to be
// caught here or a failed call reads as a successful one.
const call = async (name, a) => {
  const out = text(await send('tools/call', { name, arguments: a }))
  if (/^### Error/m.test(out)) throw new Error(`${name}: ${out.replace(/\s+/g, ' ').slice(0, 150)}`)
  return out
}
const evaluate = async fn => {
  const out = await call('browser_evaluate', { function: fn })
  const m = out.match(/### Result\n([\s\S]*?)\n### /)
  if (!m) throw new Error(out.slice(0, 200))
  return JSON.parse(m[1])
}
const waitFor = (cond, read, ms = 25000) => `async () => {
  const t0 = Date.now()
  while (Date.now() - t0 < ${ms}) { try { if (${cond}) break } catch {} await new Promise(r => setTimeout(r, 500)) }
  return ${read}
}`

try {
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '1' } })
} catch (e) {
  console.error('the server did not start: ' + e.message)
  console.error(stderrBuf.slice(0, 1200))
  process.exit(1)
}
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')

const checks = []
const record = (label, pass, detail) => {
  checks.push(pass)
  console.log(`${pass ? 'pass' : 'FAIL'}  ${label.padEnd(34)} ${detail}`)
}

console.log(`\nusing ${CLI}\n`)
console.log('connect the extension if it asks, then this runs on its own\n')

await call('browser_navigate', { url: 'https://example.com/' })

// 1. The probes themselves, page and worker, exactly as the detectors run them.
const probes = await evaluate(`async () => {
  const pageProbe = () => {
    let seen = false
    const original = Error.prepareStackTrace
    Error.prepareStackTrace = function () { seen = true; return original }
    console.log(new Error(''))
    Error.prepareStackTrace = original
    return seen
  }
  const workerProbe = () => new Promise(resolve => {
    const code = \`
      let seen = false
      const original = Error.prepareStackTrace
      Error.prepareStackTrace = function () { seen = true; return original }
      console.log(new Error(''))
      self.postMessage({ cdp: seen })
    \`
    const w = new Worker(URL.createObjectURL(new Blob([code])))
    const t = setTimeout(() => resolve('timeout'), 5000)
    w.onmessage = e => { clearTimeout(t); resolve(e.data.cdp) }
    w.onerror = () => { clearTimeout(t); resolve('error') }
  })
  // Cost of Error().stack against call depth. A flat fit means nothing is listening.
  const atDepth = d => (function rec(n) {
    if (n === 0) {
      let sink = 0
      const t0 = performance.now()
      for (let i = 0; i < 3; i++) { try { throw new Error('probe') } catch (e) { sink += e.stack ? e.stack.length : 0 } }
      return { dt: (performance.now() - t0) / 3, sink }
    }
    return rec(n - 1)
  })(d)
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
  return { cdpInPage: pageProbe(), cdpInWorker: await workerProbe(),
           stackCostR2: +(1 - ssRes / ssTot).toFixed(2),
           webdriver: navigator.webdriver,
           consoleLogSource: Function.prototype.toString.call(console.log) }
}`)

record('console probe, page', probes.cdpInPage === false, `Error.prepareStackTrace fired: ${probes.cdpInPage}`)
record('console probe, worker', probes.cdpInWorker === false, `fired: ${probes.cdpInWorker}`)
record('stack cost vs call depth', probes.stackCostR2 < 0.3, `r2 ${probes.stackCostR2} (want well under 0.3)`)
record('navigator.webdriver', probes.webdriver === false, String(probes.webdriver))
record('console.log looks native', /function log\(\) \{ \[native code\] \}/.test(probes.consoleLogSource), probes.consoleLogSource)

// 2. Live verdicts. These are third-party pages: they redirect, hydrate and go
// down, so a check that cannot complete is reported as one failed check rather
// than being allowed to take the whole run with it.
const evaluateRetry = async (fn, tries = 3) => {
  let last
  for (let i = 0; i < tries; i++) {
    try { return await evaluate(fn) } catch (e) {
      last = e
      if (!/context was destroyed|context or browser has been closed/i.test(e.message)) break
      await new Promise(r => setTimeout(r, 1500))
    }
  }
  throw last
}
const site = async (label, url, fn, judge) => {
  try {
    await call('browser_navigate', { url })
    const v = await evaluateRetry(fn)
    const [pass, detail] = judge(v)
    record(label, pass, detail)
  } catch (e) {
    record(label, false, 'could not read the page: ' + e.message.slice(0, 90))
  }
}

await site('deviceandbrowserinfo', 'https://deviceandbrowserinfo.com/are_you_a_bot',
  waitFor(`/isBot/.test(document.body.innerText)`, `(() => {
  const t = document.body.innerText
  const pick = k => (t.match(new RegExp('"' + k + '":\\\\s*(true|false)')) || [])[1]
  return { headline: (t.match(/You are[^\\n]*/) || [''])[0], isBot: pick('isBot'),
           cdp: pick('isAutomatedWithCDP'), cdpWorker: pick('isAutomatedWithCDPInWebWorker'),
           timing: pick('hasInconsistentTimingResolution') }
})()`),
  d => [d.isBot === 'false', `${d.headline || '?'} (cdp ${d.cdp}, worker ${d.cdpWorker}, timing ${d.timing})`])

await site('bot.sannysoft.com', 'https://bot.sannysoft.com/',
  waitFor(`document.querySelectorAll('tr').length > 5`, `(() => {
  const rows = [...document.querySelectorAll('tr')].map(r => r.innerText.replace(/\\s+/g, ' ').trim())
  return { failed: rows.filter(r => /failed/i.test(r)).slice(0, 5), total: rows.length }
})()`),
  s => [s.failed.length === 0, s.failed.length ? s.failed.join(' | ') : `${s.total} rows, none failed`])

// This page explains what "Normal bots" are further down, so the verdict has to
// be read next to the "Test Results:" header or the wait finishes too early.
const bscanVerdict = `(() => {
  const t = document.body.innerText
  const i = t.indexOf('Test Results:')
  if (i < 0) return ''
  const m = t.slice(i, i + 40).match(/\\b(Normal|Robot|Abnormal)\\b/)
  return m ? m[1] : ''
})()`
await site('browserscan.net', 'https://www.browserscan.net/bot-detection',
  waitFor(`${bscanVerdict} !== ''`, `(${bscanVerdict} || 'unknown')`),
  v => [/normal/i.test(v), String(v)])

await site('nowsecure.nl (Cloudflare)', 'https://nowsecure.nl/',
  waitFor(`document.readyState === 'complete'`,
    `({ title: document.title, ok: /nowsecure/i.test(document.body.innerText) })`),
  n => [n.ok === true, n.title || 'no title'])

try { await call('browser_navigate', { url: 'about:blank' }) } catch {}
srv.kill()

const failed = checks.filter(c => !c).length
console.log(`\n${checks.length - failed}/${checks.length} passed`)
if (failed) {
  console.log(`
Something still leaks. Worth checking:
  - is the server the patched build, not npx @playwright/mcp@latest?
  - did --config reach it, so cdp-mask.js is loaded? init scripts only apply to
    documents loaded after connecting, so reload a tab that was already open
  - did the patch apply?
    grep -c _rbRuntimeEnable ${PREFIX}/node_modules/playwright-core/lib/coreBundle.js   # expect 3`)
}
process.exit(failed ? 1 : 0)
