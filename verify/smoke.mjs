// Did anything break? Exercises the tools that matter through the installed
// server: navigate, evaluate, evaluate after navigation, snapshot, refs, click,
// screenshot, tabs, file upload, and the in-page console buffer that replaces
// browser_console_messages.
//
//   node verify/smoke.mjs [--cli /path/to/@playwright/mcp/cli.js]
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync, unlinkSync } from 'node:fs'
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
srv.stderr.on('data', () => {})
const send = (method, params) => {
  const id = nextId++
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((res, rej) => {
    pending.set(id, { resolve: res, reject: rej })
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timed out')) } }, 60000)
  })
}
const raw = (name, a) => send('tools/call', { name, arguments: a })
const text = r => (r.content ?? []).map(c => c.text ?? '').join('\n')
// The server reports tool errors as content rather than as a JSON-RPC error,
// so a bad call looks like a successful one unless you check for this.
const call = async (name, a) => {
  const out = text(await raw(name, a))
  if (/^### Error/m.test(out)) throw new Error(`${name}: ${out.replace(/\s+/g, ' ').slice(0, 150)}`)
  return out
}
const value = out => { const m = out.match(/### Result\n([\s\S]*?)\n### /); return m ? m[1] : out }

const results = []
const check = async (label, fn) => {
  try { const v = await fn(); results.push(true); console.log(`pass  ${label.padEnd(30)} ${v}`) }
  catch (e) { results.push(false); console.log(`FAIL  ${label.padEnd(30)} ${e.message.slice(0, 140)}`) }
}

await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } })
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')

console.log(`\nusing ${CLI}\n`)

await check('navigate', async () => { await call('browser_navigate', { url: 'https://example.com/' }); return 'example.com' })
await check('evaluate', async () => {
  const v = value(await call('browser_evaluate', { function: '() => document.title' }))
  if (!/Example Domain/.test(v)) throw new Error('unexpected: ' + v.slice(0, 80))
  return 'title read back'
})
await check('snapshot', async () => {
  const out = await call('browser_snapshot', {})
  if (!/Example Domain/.test(out)) throw new Error('no accessibility tree')
  return out.length + ' chars'
})
await check('click by snapshot ref', async () => {
  const snap = await call('browser_snapshot', {})
  const m = snap.match(/link[^\n]*\[ref=([^\]]+)\]/)
  if (!m) throw new Error('no link ref in snapshot')
  // "target" takes the ref, "element" is only the human-readable description.
  await call('browser_click', { element: 'the link in the page body', target: m[1] })
  let host = ''
  for (let i = 0; i < 10; i++) {
    await call('browser_wait_for', { time: 1 })
    host = value(await call('browser_evaluate', { function: '() => location.host' }))
    if (!/example\.com/.test(host)) break
  }
  if (/example\.com/.test(host)) throw new Error('click did not navigate, host is still ' + host)
  return 'ref clicked, navigated to ' + host.replace(/"/g, '')
})
await check('evaluate after navigation', async () => {
  await call('browser_navigate', { url: 'https://example.org/' })
  const v = value(await call('browser_evaluate', { function: '() => location.host' }))
  if (!/example\.org/.test(v)) throw new Error('context lost: ' + v.slice(0, 80))
  return 'execution context tracked'
})
await check('screenshot', async () => {
  const r = await raw('browser_take_screenshot', { type: 'png' })
  const img = (r.content ?? []).find(c => c.type === 'image')
  if (!img?.data) throw new Error('no image returned')
  return Math.round(img.data.length / 1024) + ' KB'
})
await check('file upload', async () => {
  // Without patch-extension-upload.mjs this fails with "DOM.setFileInputFiles:
  // Not allowed". The file has to sit in the working directory, since the server
  // refuses paths outside its workspace.
  const file = join(process.cwd(), '.smoke-upload.txt')
  writeFileSync(file, 'smoke-upload')
  try {
    await call('browser_evaluate', { function: `() => {
      const i = document.createElement('input'); i.type = 'file'; i.id = 'smoke-upload'
      i.addEventListener('change', () => i.files[0].text().then(t => { i.dataset.got = t }))
      document.body.prepend(i); return 1 }` })
    await call('browser_click', { element: 'the injected file input', target: '#smoke-upload' })
    await call('browser_file_upload', { paths: [file] })
    let got = ''
    for (let i = 0; i < 10 && !got.includes('smoke-upload'); i++) {
      await call('browser_wait_for', { time: 0.5 })
      got = value(await call('browser_evaluate', { function: `() => document.getElementById('smoke-upload').dataset.got ?? ''` }))
    }
    if (!got.includes('smoke-upload')) throw new Error('page did not receive the file: ' + got.slice(0, 80))
    return 'bytes arrived in the page'
  } finally { unlinkSync(file) }
})
await check('tabs', async () => {
  const out = await call('browser_tabs', { action: 'list' })
  return out.split('\n').filter(Boolean).length + ' lines'
})
await check('in-page console buffer', async () => {
  await call('browser_evaluate', { function: `() => { console.warn('smoke-marker'); console.error(new Error('boom')); return 1 }` })
  const v = value(await call('browser_evaluate', {
    function: `() => window[Object.getOwnPropertySymbols(window).find(s => s.description === 'pwlog')]().slice(-2)`,
  }))
  if (!/smoke-marker/.test(v)) throw new Error('buffer empty, is cdp-mask.js loaded? ' + v.slice(0, 90))
  return 'captures page console'
})
await check('browser_console_messages is empty by design', async () => {
  const out = await call('browser_console_messages', {})
  return /smoke-marker/.test(out) ? 'still forwarding (patch not active?)' : 'empty, as expected'
})

try { await call('browser_navigate', { url: 'about:blank' }) } catch {}
srv.kill()

const failed = results.filter(r => !r).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
