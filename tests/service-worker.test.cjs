const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const test = require("node:test")
const vm = require("node:vm")

const worker = readFileSync(join(__dirname, "../public/sw.js"), "utf8")
const origin = "https://example.test"
const runtime = "securepass-v1-runtime"
const precache = "securepass-v1-precache"
const offline = () => Promise.reject(new Error("offline"))

function harness({ fetch, stored = {}, fail } = {}) {
  const listeners = new Map()
  const writes = []
  const pathname = (key) => new URL(typeof key === "string" ? key : key.url, origin).pathname
  const caches = {
    async open(name) {
      if (fail === "open") throw new Error("cache unavailable")
      return {
        async match(key) { return caches.match(key, { cacheName: name }) },
        async put(key, response) {
          if (fail === "put" || response.status === 206) throw new Error("cache write rejected")
          writes.push([name, pathname(key), await response.text()])
        },
      }
    },
    async match(key, { cacheName } = {}) {
      if (fail === "match" || fail === "match:" + cacheName) throw new Error("read denied")
      const path = pathname(key)
      const names = cacheName ? [cacheName] : Object.keys(stored)
      for (const name of names) {
        const value = stored[name]?.[path]
        if (value !== undefined) return new Response(value)
      }
      return undefined
    },
  }
  const self = { location: { origin }, addEventListener: (name, fn) => listeners.set(name, fn) }
  vm.runInNewContext(worker, { self, caches, fetch, URL, Response })
  return {
    writes,
    request(path, { mode = "cors", method = "GET" } = {}) {
      const lifetimes = []
      let result
      let dispatched = false
      listeners.get("fetch")({
        request: { url: new URL(path, origin).href, mode, method },
        respondWith(promise) { result = promise },
        waitUntil(promise) {
          assert.equal(dispatched, false, "waitUntil must be registered during dispatch")
          lifetimes.push(promise)
        },
      })
      dispatched = true
      return { result, lifetimes }
    },
  }
}

test("live responses survive cache storage failures", async () => {
  for (const fail of ["open", "match", "put", "clone"]) {
    for (const [path, mode] of [["/about", "navigate"], ["/app.js", "cors"]]) {
      const live = new Response("network")
      if (fail === "clone") live.clone = () => { throw new Error("cannot clone") }
      const h = harness({ fetch: async () => live, fail })
      const { result, lifetimes } = h.request(path, { mode })
      assert.equal(await result, live, fail + " " + path)
      await Promise.all(lifetimes)
    }
  }
})

test("HTTP errors and partial responses on a cache miss are not replaced or cached", async () => {
  for (const status of [206, 404, 500]) {
    for (const [path, mode] of [["/about", "navigate"], ["/app.js", "cors"]]) {
      const live = new Response("network", { status })
      const h = harness({ fetch: async () => live, stored: { [precache]: { "/offline.html": "fallback" } } })
      const { result, lifetimes } = h.request(path, { mode })
      assert.equal(await result, live)
      await Promise.all(lifetimes)
      assert.deepEqual(h.writes, [])
    }
  }
})

test("a stale asset returns before refresh and only a successful refresh is stored", async () => {
  for (const status of [200, 500]) {
    let resolve
    const pending = new Promise((done) => { resolve = done })
    const h = harness({ fetch: () => pending, stored: { [runtime]: { "/app.js": "cached" } } })
    const { result, lifetimes } = h.request("/app.js")
    assert.equal(lifetimes.length, 1)
    let finished = false
    const lifetime = lifetimes[0].then(() => { finished = true })
    const stale = await Promise.race([result, new Promise((done) => setImmediate(() => done(null)))])
    assert.ok(stale, "cached response waited for the network")
    assert.equal(await stale.text(), "cached")
    assert.equal(finished, false)
    resolve(new Response("fresh", { status }))
    await lifetime
    assert.deepEqual(h.writes, status === 200 ? [[runtime, "/app.js", "fresh"]] : [])
  }
})

test("offline navigation uses the named caches in order, then a real 503", async () => {
  const fixtures = [
    [{ [runtime]: { "/about": "runtime" }, [precache]: { "/about": "pre" } }, undefined, 200, "runtime"],
    [{ [precache]: { "/about": "pre", "/offline.html": "offline page" } }, "match:" + runtime, 200, "pre"],
    [{ [precache]: { "/offline.html": "offline page" } }, undefined, 200, "offline page"],
    [{ other: { "/about": "unrelated" } }, undefined, 503, "Offline"],
    [{}, "match", 503, "Offline"],
  ]
  for (const [stored, fail, status, body] of fixtures) {
    const h = harness({ fetch: offline, stored, fail })
    const response = await h.request("/about", { mode: "navigate" }).result
    assert.equal(response.status, status)
    assert.equal(await response.text(), body)
  }
})

test("static requests fall back to precache, never to an HTML error page", async () => {
  for (const body of ["bundled", undefined]) {
    const h = harness({ fetch: offline, stored: { [precache]: { "/app.js": body, "/offline.html": "offline" } } })
    const { result, lifetimes } = h.request("/app.js")
    const response = await result
    if (body) assert.equal(await response.text(), body)
    else assert.equal(response.type, "error")
    await Promise.all(lifetimes)
  }
})

test("requests outside the existing worker routes remain unhandled", () => {
  let calls = 0
  const h = harness({ fetch: () => { calls++ } })
  for (const [path, options] of [["/settings", {}], ["/app.js", { method: "POST" }], ["https://other.example/app.js", {}]]) {
    const { result, lifetimes } = h.request(path, options)
    assert.equal(result, undefined)
    assert.deepEqual(lifetimes, [])
  }
  assert.equal(calls, 0)
})
