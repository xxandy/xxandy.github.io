/**
 * NANOdaw Offline-First Service Worker (a16)
 * - Precaches the complete NANOdaw studio shell, CSS, JS, AudioWorklet, and WebAssembly codecs (libFLAC + minimp3)
 *   so multitrack recording, sync, wave editing, local .nanodaw / audio / video import, and Local Save work 100% offline.
 * - Background-warms the built-in "Midnight Groove" demo stems and supports HTTP 206 Range requests from cache.
 * - Strictly bypasses caching for /api/* NANOdaw Cloud endpoints and returns a clean JSON 503 offline response when disconnected.
 */
'use strict';

const APP_SHELL_VER = 'a16';
const SHELL_CACHE = `nanodaw-shell-${APP_SHELL_VER}`;
const MEDIA_CACHE = 'nanodaw-media-v1';

const SHELL_REL_PATHS = [
  '',
  'manifest.webmanifest',
  'styles.css',
  'nanodaw_logo.svg',
  'demo.json',
  'privacy.html',
  'terms.html',
  'data-deletion.html',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
  'js/lame.min.js',
  'js/flac-codec.js',
  'js/libflac.min.wasm.js',
  'js/libflac.min.wasm.wasm',
  'js/project-bundle.js',
  'js/profiler.js',
  'js/mp3-decoder.js',
  'js/decoder.opt.wasm',
  'js/recorder-worklet.js',
  'js/state-manager.js',
  'js/waveform-cache.js',
  'js/audio-engine.js',
  'js/timeline-ui.js',
  'js/cloud-client.js',
  'js/app.js'
];

const DEMO_STEM_REL_PATHS = [
  'stems/arp.wav',
  'stems/bass.wav',
  'stems/chords.wav',
  'stems/drums.wav',
  'stems/lead.wav'
];

function resolveScopedUrl(relPath) {
  return new URL(relPath, self.registration.scope).href;
}

function stripSearchFromUrl(rawUrl) {
  const u = new URL(rawUrl);
  u.search = '';
  u.hash = '';
  return u.href;
}

function getShellNormalizedKeySet() {
  const set = new Set();
  for (const rel of SHELL_REL_PATHS) {
    set.add(stripSearchFromUrl(resolveScopedUrl(rel)));
  }
  return set;
}

const SHELL_KEY_SET = getShellNormalizedKeySet();

async function cleanRedirectedResponse(res) {
  if (!res || !res.redirected) return res;
  const body = await res.arrayBuffer();
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers)
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Fetch fresh assets on install, stripping any 301/307 redirected flag so navigation requests (redirect: 'manual') never fail
    await Promise.all(
      SHELL_REL_PATHS.map(async (rel) => {
        const targetUrl = resolveScopedUrl(rel);
        const canonicalKey = stripSearchFromUrl(targetUrl);
        try {
          const res = await fetch(targetUrl, { cache: 'reload' });
          if (res && res.ok) {
            await cache.put(canonicalKey, await cleanRedirectedResponse(res));
          }
        } catch (err) {
          // Fallback to default cache mode if reload fails on transient hiccup
          const fallbackRes = await fetch(targetUrl);
          if (fallbackRes && fallbackRes.ok) {
            await cache.put(canonicalKey, await cleanRedirectedResponse(fallbackRes));
          }
        }
      })
    );
    await self.skipWaiting();
  })());
});

async function warmDemoStemsInBackground() {
  try {
    const mediaCache = await caches.open(MEDIA_CACHE);
    for (const rel of DEMO_STEM_REL_PATHS) {
      const stemUrl = stripSearchFromUrl(resolveScopedUrl(rel));
      const existing = await mediaCache.match(stemUrl);
      if (!existing) {
        try {
          const res = await fetch(stemUrl);
          if (res && res.ok) {
            await mediaCache.put(stemUrl, res);
          }
        } catch (_) {
          // Stop warming quietly if user went offline
          break;
        }
      }
    }
  } catch (_) {}
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.map((k) => {
        if (k !== SHELL_CACHE && k !== MEDIA_CACHE) {
          return caches.delete(k);
        }
        return Promise.resolve();
      })
    );
    await self.clients.claim();
    // Non-blocking background warm-up for built-in demo WAV stems
    warmDemoStemsInBackground();
  })());
});

async function buildRangeResponse(request, fullResponse) {
  const rangeHeader = request.headers.get('Range');
  if (!rangeHeader || !fullResponse || fullResponse.status !== 200) {
    return fullResponse;
  }
  const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return fullResponse;

  const buf = await fullResponse.arrayBuffer();
  const total = buf.byteLength;
  const start = parseInt(m[1], 10);
  const end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : (total - 1);
  if (Number.isNaN(start) || start >= total || end < start) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` }
    });
  }

  const sliced = buf.slice(start, end + 1);
  const headers = new Headers(fullResponse.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(sliced.byteLength));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(sliced, {
    status: 206,
    statusText: 'Partial Content',
    headers
  });
}

async function fetchWithTimeout(request, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // 1. NANOdaw Cloud API (/api/*): NEVER cache; return structured offline JSON 503 if network is unreachable
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    event.respondWith((async () => {
      try {
        return await fetch(request);
      } catch (_) {
        return new Response(
          JSON.stringify({
            ok: false,
            offline: true,
            code: 'OFFLINE',
            error: 'You are offline. NANOdaw Cloud features require an internet connection — local recording, editing, and Local Save/Open remain available offline.'
          }),
          {
            status: 503,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store'
            }
          }
        );
      }
    })());
    return;
  }

  if (request.method !== 'GET') return;

  // 2. Google Fonts (Inter & JetBrains Mono): Cache-First so offline launches never stall on font DNS/TCP
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith((async () => {
      const cache = await caches.open(MEDIA_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const netRes = await fetch(request);
        if (netRes && (netRes.ok || netRes.type === 'opaque')) {
          await cache.put(request, netRes.clone());
        }
        return netRes;
      } catch (_) {
        if (url.hostname === 'fonts.googleapis.com') {
          return new Response('/* offline font fallback */', {
            status: 200,
            headers: { 'Content-Type': 'text/css; charset=utf-8' }
          });
        }
        return Response.error();
      }
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  const canonicalUrl = stripSearchFromUrl(url.href);
  const scopeBase = stripSearchFromUrl(resolveScopedUrl(''));

  // 3. HTML Document Navigations (/, /?new, /?project=..., /privacy, /terms, /data-deletion):
  //    Try network with a short 2.5s timeout so updates land quickly online, falling back instantly to cached App Shell offline.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const shellCache = await caches.open(SHELL_CACHE);
      let fallbackShellKey = scopeBase;
      const cleanPath = url.pathname.replace(/\/+$/, '');
      if (cleanPath.endsWith('/privacy') || cleanPath.endsWith('/privacy.html')) {
        fallbackShellKey = resolveScopedUrl('privacy.html');
      } else if (cleanPath.endsWith('/terms') || cleanPath.endsWith('/terms.html')) {
        fallbackShellKey = resolveScopedUrl('terms.html');
      } else if (cleanPath.endsWith('/data-deletion') || cleanPath.endsWith('/data-deletion.html')) {
        fallbackShellKey = resolveScopedUrl('data-deletion.html');
      }

      try {
        // Fetch with redirect: 'follow' explicitly so http->https or /index.html->/ redirects resolve cleanly for manual-redirect navigations
        const navFetchReq = new Request(request.url, {
          method: 'GET',
          headers: request.headers,
          credentials: 'same-origin',
          redirect: 'follow'
        });
        const netRes = await fetchWithTimeout(navFetchReq, 2500);
        if (netRes && netRes.ok) {
          const cleanRes = await cleanRedirectedResponse(netRes);
          if (canonicalUrl === scopeBase || canonicalUrl === resolveScopedUrl('index.html')) {
            await shellCache.put(scopeBase, cleanRes.clone());
          }
          return cleanRes;
        }
      } catch (_) {}

      const cachedPage = (await shellCache.match(fallbackShellKey)) ||
        (await shellCache.match(canonicalUrl)) ||
        (await shellCache.match(scopeBase));
      if (cachedPage) return cleanRedirectedResponse(cachedPage);
      return fetch(request);
    })());
    return;
  }

  // 4. Built-in Demo WAV Stems (/stems/*): Cache-First with HTTP 206 Range support
  if (canonicalUrl.startsWith(resolveScopedUrl('stems/'))) {
    event.respondWith((async () => {
      const mediaCache = await caches.open(MEDIA_CACHE);
      let cached = await mediaCache.match(canonicalUrl);
      if (!cached) {
        try {
          const fullReq = new Request(canonicalUrl, { method: 'GET' });
          const netRes = await fetch(fullReq);
          if (netRes && netRes.ok && netRes.status === 200) {
            await mediaCache.put(canonicalUrl, netRes.clone());
            cached = netRes;
          } else if (netRes) {
            return netRes;
          }
        } catch (err) {
          throw err;
        }
      }
      return buildRangeResponse(request, cached);
    })());
    return;
  }

  // 5. Precached App Shell Assets (CSS, JS, AudioWorklet, WASM codecs, Icons, Manifest, demo.json):
  //    Bypass stale shell cache immediately if a newer network-fetched index.html requests a newer ?v= tag.
  const requestedVer = url.searchParams.get('v');
  if (requestedVer && requestedVer !== APP_SHELL_VER) {
    event.respondWith(fetch(request));
    return;
  }

  //    Cache-First keyed by search-stripped canonical URL (versioned via SHELL_CACHE name on each release).
  if (SHELL_KEY_SET.has(canonicalUrl)) {
    event.respondWith((async () => {
      const shellCache = await caches.open(SHELL_CACHE);
      const cached = await shellCache.match(canonicalUrl);
      if (cached) return cached;
      const netRes = await fetch(request);
      if (netRes && netRes.ok) {
        await shellCache.put(canonicalUrl, netRes.clone());
      }
      return netRes;
    })());
  }
});

