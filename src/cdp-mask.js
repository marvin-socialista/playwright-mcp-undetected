// cdp-mask.js
//
// Hides the one thing a real, logged-in Chrome cannot hide by itself: that a
// DevTools-protocol client is attached.
//
// The leak: Playwright keeps Runtime.enable on, so console API calls are
// forwarded to the client. When an Error is forwarded, V8 has to format its
// stack, and formatting consults Error.prepareStackTrace. A detector sets that
// hook itself, logs an Error, and sees its hook fire:
//
//     let seen = false
//     Error.prepareStackTrace = () => { seen = true }
//     console.log(new Error(''))     // fires only if something is listening
//
// Measured on deviceandbrowserinfo.com/are_you_a_bot, which runs exactly that
// in the page and again inside a web worker (isAutomatedWithCDP and
// isAutomatedWithCDPInWebWorker).
//
// This keeps Error.prepareStackTrace completely untouched and instead makes
// sure no Error object ever reaches the native console binding, so there is no
// stack to format. Every hook is a Proxy over the native function, which
// preserves name, length and prototype, and keeps Function.prototype.toString
// reporting [native code] without patching toString itself.
//
// It defeats the console-forwarding probe. It does not make the CDP session
// invisible in general. The root fix is not calling Runtime.enable at all, see
// rebrowser-patches, noted in README section 3.

(() => {
  const RealError = Error

  // Errors become plain strings before the native console sees them.
  const sanitize = v => {
    try {
      if (v instanceof RealError) return `${v.name}: ${v.message}`
    } catch {}
    return v
  }

  // Function.prototype.toString on a Proxy returns the generic
  // "function () { [native code] }", losing the name, so console.log.toString()
  // would no longer match a real Chrome. Route each proxy back to the function
  // it wraps. The router is itself a Proxy over the native toString, and is
  // registered in the same map, so Function.prototype.toString.toString() also
  // still reports "function toString() { [native code] }".
  const nativeToString = Function.prototype.toString
  const wraps = new WeakMap()
  const toStringRouter = new Proxy(nativeToString, {
    apply(target, thisArg, args) {
      return Reflect.apply(target, wraps.get(thisArg) ?? thisArg, args)
    },
  })
  wraps.set(toStringRouter, nativeToString)
  Function.prototype.toString = toStringRouter

  const disguise = (native, handler) => {
    const proxy = new Proxy(native, handler)
    wraps.set(proxy, native)
    return proxy
  }

  // With the Runtime toggle patch active, CDP no longer forwards console calls,
  // so browser_console_messages stays empty. Keep a rolling buffer here instead.
  // It lives behind a Symbol rather than a window property, so a page enumerating
  // globals does not trip over it. Read it with:
  //   browser_evaluate: () => window[Object.getOwnPropertySymbols(window)
  //     .find(s => s.description === 'pwlog')]()
  const BUFFER_KEY = Symbol('pwlog')
  const buffer = []
  Object.defineProperty(self, BUFFER_KEY, {
    value: () => buffer.slice(),
    enumerable: false, configurable: true, writable: false,
  })

  const record = (level, args) => {
    try {
      if (buffer.length > 300) buffer.splice(0, buffer.length - 300)
      buffer.push({
        level,
        text: args.map(a => {
          try {
            if (a instanceof RealError) return `${a.name}: ${a.message}`
            if (typeof a === 'object' && a !== null) return JSON.stringify(a)
            return String(a)
          } catch { return String(a) }
        }).join(' '),
      })
    } catch {}
  }

  const shieldConsole = scope => {
    const c = scope.console
    if (!c) return
    const names = ['log', 'debug', 'info', 'warn', 'error', 'trace', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed', 'assert', 'count']
    for (const name of names) {
      const native = c[name]
      if (typeof native !== 'function') continue
      c[name] = disguise(native, {
        apply(target, thisArg, args) {
          record(name, args)
          return Reflect.apply(target, thisArg, args.map(sanitize))
        },
      })
    }
  }

  shieldConsole(self)

  // A worker has its own global and its own console, and Playwright attaches to
  // workers too, so the same probe works in there. Rewrite the blob a Worker is
  // constructed from and prepend the same shield.
  if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL !== 'undefined') {
    const PRELUDE = `(${(() => {
      const RealError = Error
      const sanitize = v => {
        try { if (v instanceof RealError) return v.name + ': ' + v.message } catch {}
        return v
      }
      const c = self.console
      if (c) {
        for (const name of ['log', 'debug', 'info', 'warn', 'error', 'trace', 'dir', 'table', 'assert']) {
          const native = c[name]
          if (typeof native === 'function') {
            c[name] = new Proxy(native, {
              apply(target, thisArg, args) { return Reflect.apply(target, thisArg, args.map(sanitize)) },
            })
          }
        }
      }
    }).toString()})();\n`

    const NativeBlob = Blob
    const NativeWorker = Worker
    const nativeCreate = URL.createObjectURL

    const blobSource = new WeakMap()   // Blob -> its text, when it is all text
    const urlSource = new Map()        // blob: URL -> that text

    self.Blob = disguise(NativeBlob, {
      construct(target, args, newTarget) {
        const blob = Reflect.construct(target, args, newTarget)
        try {
          const parts = args[0]
          if (Array.isArray(parts) && parts.every(p => typeof p === 'string')) blobSource.set(blob, parts.join(''))
        } catch {}
        return blob
      },
    })

    URL.createObjectURL = disguise(nativeCreate, {
      apply(target, thisArg, args) {
        const url = Reflect.apply(target, thisArg, args)
        try {
          const src = blobSource.get(args[0])
          if (src !== undefined) urlSource.set(String(url), src)
        } catch {}
        return url
      },
    })

    self.Worker = disguise(NativeWorker, {
      construct(target, args, newTarget) {
        try {
          const src = urlSource.get(String(args[0]))
          if (src !== undefined) {
            const patched = Reflect.apply(nativeCreate, URL, [new NativeBlob([PRELUDE + src], { type: 'text/javascript' })])
            return Reflect.construct(target, [patched, args[1]], newTarget)
          }
        } catch {}
        return Reflect.construct(target, args, newTarget)
      },
    })
  }
})()
