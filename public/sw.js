const CACHE_VERSION = "securepass-v1"
const PRECACHE_NAME = `${CACHE_VERSION}-precache`
const RUNTIME_CACHE_NAME = `${CACHE_VERSION}-runtime`
const PRECACHE_URLS = [
  "/",
  "/offline.html",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-512-maskable.png",
  "/apple-touch-icon.png",
]

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(PRECACHE_NAME)
      await cache.addAll(PRECACHE_URLS)
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys()
      await Promise.all(
        cacheNames
          .filter((cacheName) => cacheName.startsWith("securepass-") && ![PRECACHE_NAME, RUNTIME_CACHE_NAME].includes(cacheName))
          .map((cacheName) => caches.delete(cacheName)),
      )

      await self.clients.claim()
    })(),
  )
})

self.addEventListener("fetch", (event) => {
  const { request } = event

  if (request.method !== "GET") {
    return
  }

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) {
    return
  }

  if (request.mode === "navigate") {
    event.respondWith(handleNavigationRequest(request))
    return
  }

  if (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/_next/image") ||
    /\.(?:css|js|png|svg|ico|jpg|jpeg|webp|gif|woff2?)$/i.test(url.pathname)
  ) {
    const refresh = fetchAndCache(request).catch(() => undefined)
    event.waitUntil(refresh.then(() => undefined))
    event.respondWith(handleStaticAssetRequest(request, refresh))
  }
})

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting()
  }
})

// Returning a live response must not depend on Cache Storage being available.
async function fetchAndCache(request) {
  const response = await fetch(request)
  if (response.ok && response.status !== 206) {
    try {
      const runtime = await caches.open(RUNTIME_CACHE_NAME)
      await runtime.put(request, response.clone())
    } catch {
      // Cache writes are best effort, including when the device is out of space.
    }
  }
  return response
}

async function matchCached(cacheName, request) {
  try {
    return await caches.match(request, { cacheName })
  } catch {
    return undefined
  }
}

async function handleNavigationRequest(request) {
  try {
    return await fetchAndCache(request)
  } catch {
    return (
      (await matchCached(RUNTIME_CACHE_NAME, request)) ||
      (await matchCached(PRECACHE_NAME, request)) ||
      (await matchCached(PRECACHE_NAME, "/offline.html")) ||
      new Response("Offline", { status: 503 })
    )
  }
}

async function handleStaticAssetRequest(request, refresh) {
  return (
    (await matchCached(RUNTIME_CACHE_NAME, request)) ||
    (await refresh) ||
    (await matchCached(PRECACHE_NAME, request)) ||
    Response.error()
  )
}
