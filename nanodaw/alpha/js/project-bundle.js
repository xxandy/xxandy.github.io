/**
 * ProjectBundle - Zero-dependency PKZIP (.nanodaw) Packager, Unpacker & Local IndexedDB Cache for NANOdaw
 * - Writer uses PKZIP STORE (method 0) + UTF-8 filenames + table-driven CRC-32 (<15ms, 0 re-compression overhead).
 * - Reader parses Central Directory, supports both STORE (method 0) and DEFLATE (method 8 via native DecompressionStream),
 *   synthesizes a project descriptor on-the-fly when opening audio-only .nanodaw/.zip archives without project.json,
 *   ignores __MACOSX metadata entries, and detaches owned Uint8Arrays so the outer ZIP buffer can be freed immediately.
 */
(function (root) {
  'use strict';

  // Precompute 256-entry IEEE 802.3 CRC-32 lookup table
  const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(u8) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) {
      crc = CRC32_TABLE[(crc ^ u8[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function isZipBytes(buf) {
    if (!buf) return false;
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (u8.length < 4) return false;
    return (
      u8[0] === 0x50 && // 'P'
      u8[1] === 0x4B && // 'K'
      (
        (u8[2] === 0x03 && u8[3] === 0x04) ||
        (u8[2] === 0x05 && u8[3] === 0x06)
      )
    );
  }

  function slugifyName(raw, fallback = 'untitled') {
    const str = String(raw || '').trim();
    if (!str) return fallback;
    const cleaned = str
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[-._]+|[-._]+$/g, '')
      .toLowerCase();
    return (cleaned || fallback).slice(0, 48);
  }

  function generateShortId(len = 6) {
    let out = '';
    while (out.length < len) {
      out += Math.random().toString(36).slice(2);
    }
    return out.slice(0, len);
  }

  function getDosDateTime(date = new Date()) {
    const year = Math.max(1980, Math.min(2107, date.getFullYear()));
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const hours = date.getHours();
    const mins = date.getMinutes();
    const secs = Math.floor(date.getSeconds() / 2);
    const dosTime = ((hours & 0x1F) << 11) | ((mins & 0x3F) << 5) | (secs & 0x1F);
    const dosDate = (((year - 1980) & 0x7F) << 9) | ((month & 0x0F) << 5) | (day & 0x1F);
    return { dosTime, dosDate };
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    return Uint8Array.from(Buffer.from(str, 'utf8'));
  }

  function decodeUtf8(u8) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(u8);
    }
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('utf8');
  }

  /**
   * Build a standard PKZIP archive (STORE method 0) from [{ name: string, data: Uint8Array | string }].
   * Returns Uint8Array of the complete .zip archive.
   */
  function buildProjectZip(entries, nowDate = new Date()) {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error('Cannot build empty project bundle');
    }

    const { dosTime, dosDate } = getDosDateTime(nowDate);
    const prepared = [];
    let localTotalSize = 0;
    let centralTotalSize = 0;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const cleanName = String(entry.name || `file_${i}`).replace(/\\/g, '/').replace(/^\/+/, '');
      const nameBytes = encodeUtf8(cleanName);
      let dataBytes;
      if (typeof entry.data === 'string') {
        dataBytes = encodeUtf8(entry.data);
      } else if (entry.data instanceof Uint8Array) {
        dataBytes = entry.data;
      } else if (entry.data instanceof ArrayBuffer) {
        dataBytes = new Uint8Array(entry.data);
      } else {
        throw new Error(`Unsupported data payload for ZIP entry "${cleanName}"`);
      }

      const checksum = crc32(dataBytes);
      const localHeaderLen = 30 + nameBytes.byteLength;
      const centralHeaderLen = 46 + nameBytes.byteLength;

      prepared.push({
        nameBytes,
        dataBytes,
        checksum,
        localOffset: localTotalSize
      });

      localTotalSize += localHeaderLen + dataBytes.byteLength;
      centralTotalSize += centralHeaderLen;
    }

    const totalZipSize = localTotalSize + centralTotalSize + 22;
    const out = new Uint8Array(totalZipSize);
    const view = new DataView(out.buffer);
    let pos = 0;
    const UTF8_FLAG = 0x0800; // General purpose bit 11: filename is UTF-8

    // 1. Write Local File Headers + Uncompressed File Payloads
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      const size = p.dataBytes.byteLength;
      const nLen = p.nameBytes.byteLength;

      view.setUint32(pos, 0x04034b50, true); // Local file header signature
      view.setUint16(pos + 4, 20, true);     // Version needed to extract (2.0)
      view.setUint16(pos + 6, UTF8_FLAG, true);
      view.setUint16(pos + 8, 0, true);      // Compression method: 0 = STORE
      view.setUint16(pos + 10, dosTime, true);
      view.setUint16(pos + 12, dosDate, true);
      view.setUint32(pos + 14, p.checksum, true);
      view.setUint32(pos + 18, size, true);  // Compressed size
      view.setUint32(pos + 22, size, true);  // Uncompressed size
      view.setUint16(pos + 26, nLen, true);
      view.setUint16(pos + 28, 0, true);     // Extra field length
      pos += 30;

      out.set(p.nameBytes, pos);
      pos += nLen;

      out.set(p.dataBytes, pos);
      pos += size;
    }

    const centralDirOffset = pos;

    // 2. Write Central Directory Headers
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      const size = p.dataBytes.byteLength;
      const nLen = p.nameBytes.byteLength;

      view.setUint32(pos, 0x02014b50, true); // Central file header signature
      view.setUint16(pos + 4, 20, true);     // Version made by
      view.setUint16(pos + 6, 20, true);     // Version needed to extract
      view.setUint16(pos + 8, UTF8_FLAG, true);
      view.setUint16(pos + 10, 0, true);     // Compression method: 0 = STORE
      view.setUint16(pos + 12, dosTime, true);
      view.setUint16(pos + 14, dosDate, true);
      view.setUint32(pos + 16, p.checksum, true);
      view.setUint32(pos + 20, size, true);
      view.setUint32(pos + 24, size, true);
      view.setUint16(pos + 28, nLen, true);
      view.setUint16(pos + 30, 0, true);     // Extra field length
      view.setUint16(pos + 32, 0, true);     // File comment length
      view.setUint16(pos + 34, 0, true);     // Disk number start
      view.setUint16(pos + 36, 0, true);     // Internal file attributes
      view.setUint32(pos + 38, 0, true);     // External file attributes
      view.setUint32(pos + 42, p.localOffset, true);
      pos += 46;

      out.set(p.nameBytes, pos);
      pos += nLen;
    }

    // 3. Write End of Central Directory Record (EOCD)
    view.setUint32(pos, 0x06054b50, true);
    view.setUint16(pos + 4, 0, true);
    view.setUint16(pos + 6, 0, true);
    view.setUint16(pos + 8, prepared.length, true);
    view.setUint16(pos + 10, prepared.length, true);
    view.setUint32(pos + 12, centralTotalSize, true);
    view.setUint32(pos + 16, centralDirOffset, true);
    view.setUint16(pos + 20, 0, true);

    return out;
  }

  /**
   * Decompress raw DEFLATE payload (ZIP compression method 8) using built-in DecompressionStream or Node zlib.
   */
  async function inflateDeflateRaw(compressedU8, expectedSize = 0) {
    if (typeof module !== 'undefined' && module.exports && typeof require === 'function' && typeof window === 'undefined') {
      const zlib = require('zlib');
      const buf = zlib.inflateRawSync(Buffer.from(compressedU8.buffer, compressedU8.byteOffset, compressedU8.byteLength));
      const copy = new Uint8Array(buf.byteLength);
      copy.set(buf);
      return copy;
    }

    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser does not support DecompressionStream for DEFLATE-compressed ZIP entries');
    }

    const ds = new DecompressionStream('deflate-raw');
    const blob = new Blob([compressedU8]);
    const stream = blob.stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  /**
   * Unpack a PKZIP ArrayBuffer / Uint8Array into a Map<normalizedPath, Uint8Array>.
   */
  async function extractZipFiles(zipInput) {
    const u8 = zipInput instanceof Uint8Array ? zipInput : new Uint8Array(zipInput);
    if (!isZipBytes(u8) || u8.byteLength < 22) {
      throw new Error('Invalid or corrupted ZIP bundle');
    }

    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

    // Scan backwards from EOF to locate End of Central Directory (0x06054b50)
    const minEocdPos = Math.max(0, u8.byteLength - 65557);
    let eocdPos = -1;
    for (let p = u8.byteLength - 22; p >= minEocdPos; p--) {
      if (view.getUint32(p, true) === 0x06054b50) {
        const commentLen = view.getUint16(p + 20, true);
        if (p + 22 + commentLen <= u8.byteLength) {
          eocdPos = p;
          break;
        }
      }
    }
    if (eocdPos < 0) {
      throw new Error('Could not find ZIP Central Directory (incomplete download or invalid archive)');
    }

    const entryCount = view.getUint16(eocdPos + 10, true);
    const centralDirOffset = view.getUint32(eocdPos + 16, true);
    const files = new Map();

    let cdPos = centralDirOffset;
    for (let i = 0; i < entryCount; i++) {
      if (cdPos + 46 > u8.byteLength || view.getUint32(cdPos, true) !== 0x02014b50) {
        throw new Error('Corrupted ZIP Central Directory entry');
      }
      const method = view.getUint16(cdPos + 10, true);
      const compressedSize = view.getUint32(cdPos + 20, true);
      const uncompressedSize = view.getUint32(cdPos + 24, true);
      const nameLen = view.getUint16(cdPos + 28, true);
      const extraLen = view.getUint16(cdPos + 30, true);
      const commentLen = view.getUint16(cdPos + 32, true);
      const localOffset = view.getUint32(cdPos + 42, true);

      const rawNameBytes = u8.subarray(cdPos + 46, cdPos + 46 + nameLen);
      const entryName = decodeUtf8(rawNameBytes).replace(/\\/g, '/').replace(/^\/+/, '');
      cdPos += 46 + nameLen + extraLen + commentLen;

      // Skip directory entries and macOS Finder metadata forks
      if (!entryName || entryName.endsWith('/') || entryName.startsWith('__MACOSX/') || entryName.includes('/__MACOSX/')) {
        continue;
      }

      if (localOffset + 30 > u8.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error(`Corrupted ZIP Local Header for "${entryName}"`);
      }
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + compressedSize > u8.byteLength) {
        throw new Error(`Truncated ZIP payload for "${entryName}"`);
      }

      let fileBytes;
      if (method === 0) {
        // Copy into standalone Uint8Array so the monolithic outer ZIP ArrayBuffer can be garbage-collected!
        fileBytes = new Uint8Array(compressedSize);
        fileBytes.set(u8.subarray(dataStart, dataStart + compressedSize));
      } else if (method === 8) {
        const compSlice = u8.subarray(dataStart, dataStart + compressedSize);
        fileBytes = await inflateDeflateRaw(compSlice, uncompressedSize);
      } else {
        throw new Error(`Unsupported ZIP compression method (${method}) on "${entryName}"`);
      }

      files.set(entryName, fileBytes);
    }

    return files;
  }

  function normalizeBundleRelPath(baseDir, targetPath) {
    const cleanTarget = String(targetPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!baseDir) return cleanTarget;
    const combined = `${baseDir}/${cleanTarget}`;
    const parts = combined.split('/');
    const resolved = [];
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') resolved.pop();
      else resolved.push(seg);
    }
    return resolved.join('/');
  }

  function inferFormatFromFilename(name) {
    const lower = String(name || '').toLowerCase();
    if (lower.endsWith('.flac')) return 'flac';
    if (lower.endsWith('.mp3')) return 'mp3';
    if (lower.endsWith('.wav')) return 'wav';
    return null;
  }

  const AUTO_TRACK_PALETTE = [
    '#00f2fe', '#38ef7d', '#ff758c', '#f7797d',
    '#c471ed', '#fbb034', '#38bdf8', '#a78bfa'
  ];

  function stripArchiveExtension(name) {
    return String(name || '')
      .replace(/^.*[\\/]/, '')
      .replace(/\.(?:nanodaw\.zip|nanodaw|zip|json)$/i, '')
      .trim();
  }

  function stripAudioExtension(pathStr) {
    const base = String(pathStr || '').split('/').pop() || '';
    return base.replace(/\.(?:flac|mp3|wav)$/i, '').trim() || 'Track';
  }

  function detectBpmHint(strings) {
    for (let i = 0; i < strings.length; i++) {
      const m = /(?:^|[\s_.-])(\d{2,3})\s*bpm(?:$|[\s_.-])/i.exec(String(strings[i] || ''));
      if (m) {
        const bpm = parseInt(m[1], 10);
        if (bpm >= 40 && bpm <= 260) return bpm;
      }
    }
    return 120;
  }

  /**
   * Unpack a .nanodaw (or .zip) archive into { projectData, trackAssetsByIndex, manifestPath, generatedDescriptor }.
   * If the archive does not contain an embedded JSON descriptor, generates a descriptor on-the-fly from all audio tracks.
   */
  async function unpackProjectZip(zipInput, options = {}) {
    const files = await extractZipFiles(zipInput);
    const paths = Array.from(files.keys());
    const FlacInsp = root.FlacCodec || null;

    // Locate project.json (prefer root project.json or *.nanodaw.json, else shallowest *.json)
    const jsonCandidates = paths
      .filter(p => p.toLowerCase().endsWith('.json') && !p.split('/').pop().startsWith('.'))
      .sort((a, b) => {
        const aBase = a.split('/').pop().toLowerCase();
        const bBase = b.split('/').pop().toLowerCase();
        const aScore = (aBase === 'project.json' || aBase.endsWith('.nanodaw.json')) ? 0 : 1;
        const bScore = (bBase === 'project.json' || bBase.endsWith('.nanodaw.json')) ? 0 : 1;
        if (aScore !== bScore) return aScore - bScore;
        return a.split('/').length - b.split('/').length;
      });

    // Descriptor-less .nanodaw / .zip archive: synthesize project descriptor on-the-fly from all audio files!
    if (jsonCandidates.length === 0) {
      const audioPaths = paths
        .filter(p => /\.(?:flac|mp3|wav)$/i.test(p) && !p.split('/').pop().startsWith('.'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

      if (audioPaths.length === 0) {
        throw new Error('Archive contains neither a project.json descriptor nor supported audio tracks (.flac, .mp3, .wav)');
      }

      let derivedTitle = stripArchiveExtension(options.archiveName || '');
      if (!derivedTitle) {
        const firstPath = audioPaths[0];
        if (firstPath.includes('/')) {
          derivedTitle = firstPath.split('/')[0].trim();
        }
      }
      if (!derivedTitle) {
        derivedTitle = 'Imported Audio Project';
      }

      const tempo = detectBpmHint([options.archiveName || '', ...audioPaths]);
      const trackAssetsByIndex = new Map();
      const synthesizedTracks = [];

      for (let i = 0; i < audioPaths.length; i++) {
        const p = audioPaths[i];
        const bytes = files.get(p);
        let detectedFormat = inferFormatFromFilename(p);
        let detectedBitDepth = null;
        let detectedDuration = null;
        if (FlacInsp && typeof FlacInsp.detectAudioFormatInfo === 'function') {
          const info = FlacInsp.detectAudioFormatInfo(bytes);
          if (info.format) detectedFormat = info.format;
          if (info.bitDepth) detectedBitDepth = info.bitDepth;
          if (typeof info.duration === 'number' && info.duration > 0) detectedDuration = info.duration;
        }

        const trackId = generateShortId(4);
        const trackEntry = {
          trackId,
          name: stripAudioExtension(p),
          url: p,
          bundleFile: p,
          format: detectedFormat,
          bitDepth: detectedBitDepth,
          offset: 0,
          volume: 1.0,
          mute: false,
          solo: false,
          color: AUTO_TRACK_PALETTE[i % AUTO_TRACK_PALETTE.length]
        };
        if (detectedDuration) {
          trackEntry.duration = Number(detectedDuration.toFixed(4));
        }
        synthesizedTracks.push(trackEntry);

        trackAssetsByIndex.set(i, {
          bytes,
          filename: p,
          format: detectedFormat,
          bitDepth: detectedBitDepth
        });
      }

      const projectData = {
        nanodawBundleVersion: 1,
        projectId: generateShortId(6),
        title: derivedTitle,
        tempo,
        bpm: tempo,
        timeSignature: [4, 4],
        playheadTime: 0,
        zoom: 60,
        generatedFromAudioArchive: true,
        tracks: synthesizedTracks,
        markers: []
      };

      return {
        projectData,
        manifestPath: null,
        generatedDescriptor: true,
        trackAssetsByIndex
      };
    }

    const manifestPath = jsonCandidates[0];
    const manifestDir = manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/')) : '';
    const jsonText = decodeUtf8(files.get(manifestPath));
    let projectData;
    try {
      projectData = JSON.parse(jsonText);
    } catch (err) {
      throw new Error(`Invalid project JSON inside bundle ("${manifestPath}"): ${err.message}`);
    }

    if (!projectData || !Array.isArray(projectData.tracks)) {
      throw new Error('Bundle project JSON is missing a valid "tracks" array');
    }

    // Build case-insensitive & basename lookup indexes for resilient matching
    const lowerMap = new Map();
    const basenameMap = new Map();
    for (const [p, bytes] of files.entries()) {
      lowerMap.set(p.toLowerCase(), { path: p, bytes });
      const base = p.split('/').pop().toLowerCase();
      if (!basenameMap.has(base)) {
        basenameMap.set(base, { path: p, bytes });
      }
    }

    const trackAssetsByIndex = new Map();

    for (let i = 0; i < projectData.tracks.length; i++) {
      const trk = projectData.tracks[i];
      const refPath = trk.bundleFile || trk.url || '';
      let matched = null;

      if (refPath && !/^https?:\/\//i.test(refPath)) {
        const rel = normalizeBundleRelPath(manifestDir, refPath);
        if (files.has(rel)) {
          matched = { path: rel, bytes: files.get(rel) };
        } else if (lowerMap.has(rel.toLowerCase())) {
          matched = lowerMap.get(rel.toLowerCase());
        } else {
          const base = rel.split('/').pop().toLowerCase();
          if (basenameMap.has(base)) {
            matched = basenameMap.get(base);
          }
        }
      }

      // Secondary match by trackId prefix inside tracks/ folder
      if (!matched && trk.trackId) {
        const needle = `_${String(trk.trackId).toLowerCase()}_`;
        for (const [p, bytes] of files.entries()) {
          if (p.toLowerCase().includes(needle) && /\.(flac|mp3|wav)$/i.test(p)) {
            matched = { path: p, bytes };
            break;
          }
        }
      }

      if (matched) {
        let detectedFormat = trk.format || inferFormatFromFilename(matched.path);
        let detectedBitDepth = typeof trk.bitDepth === 'number' ? trk.bitDepth : null;
        if (FlacInsp && typeof FlacInsp.detectAudioFormatInfo === 'function') {
          const info = FlacInsp.detectAudioFormatInfo(matched.bytes);
          if (info.format) detectedFormat = info.format;
          if (info.bitDepth) detectedBitDepth = info.bitDepth;
        }
        trackAssetsByIndex.set(i, {
          bytes: matched.bytes,
          filename: matched.path,
          format: detectedFormat,
          bitDepth: detectedBitDepth
        });
      }
    }

    return {
      projectData,
      manifestPath,
      generatedDescriptor: false,
      trackAssetsByIndex
    };
  }

  // --- LocalProjectCache: Lightweight MRU IndexedDB store so local ?project=<path> URLs can reload without a picker ---
  const IDB_NAME = 'nanodaw_local_projects_v1';
  const IDB_STORE = 'bundles';
  const IDB_MAX_ITEMS = 6;

  function openLocalCacheDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || !indexedDB) {
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function cacheLocalProjectBytes(localPathKey, bytes, meta = {}) {
    const key = String(localPathKey || '').trim();
    if (!key || !bytes) return false;
    const db = await openLocalCacheDb();
    if (!db) return false;

    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const basename = key.replace(/^.*[\\/]/, '');
    const record = {
      key,
      basename,
      bytes: u8,
      updatedAt: Date.now(),
      meta
    };

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        store.put(record);

        const allReq = store.getAll();
        allReq.onsuccess = () => {
          const items = Array.isArray(allReq.result) ? allReq.result : [];
          if (items.length > IDB_MAX_ITEMS) {
            items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            for (let i = IDB_MAX_ITEMS; i < items.length; i++) {
              if (items[i] && items[i].key) store.delete(items[i].key);
            }
          }
        };
        tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(true); };
        tx.onerror = () => { try { db.close(); } catch (_) {} resolve(false); };
      } catch (_) {
        try { db.close(); } catch (_) {}
        resolve(false);
      }
    });
  }

  async function getCachedLocalProjectBytes(localPathKey) {
    const key = String(localPathKey || '').trim();
    if (!key) return null;
    const db = await openLocalCacheDb();
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const exactReq = store.get(key);
        exactReq.onsuccess = () => {
          if (exactReq.result && exactReq.result.bytes) {
            try { db.close(); } catch (_) {}
            resolve(exactReq.result);
            return;
          }
          // Fallback: match by basename if path representation differed
          const targetBase = key.replace(/^.*[\\/]/, '').toLowerCase();
          const allReq = store.getAll();
          allReq.onsuccess = () => {
            try { db.close(); } catch (_) {}
            const items = Array.isArray(allReq.result) ? allReq.result : [];
            items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            const found = items.find(it => it && String(it.basename || '').toLowerCase() === targetBase);
            resolve(found || null);
          };
          allReq.onerror = () => { try { db.close(); } catch (_) {} resolve(null); };
        };
        exactReq.onerror = () => { try { db.close(); } catch (_) {} resolve(null); };
      } catch (_) {
        try { db.close(); } catch (_) {}
        resolve(null);
      }
    });
  }

  const ProjectBundle = {
    crc32,
    isZipBytes,
    slugifyName,
    stripArchiveExtension,
    generateShortId,
    buildProjectZip,
    extractZipFiles,
    unpackProjectZip,
    cacheLocalProjectBytes,
    getCachedLocalProjectBytes
  };

  root.ProjectBundle = ProjectBundle;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ProjectBundle;
  }
})(typeof window !== 'undefined' ? window : globalThis);

