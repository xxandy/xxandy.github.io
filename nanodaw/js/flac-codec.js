/**
 * FlacCodec - Lazy-loaded 16-bit & 24-bit FLAC Encoder / Decoder & Header Inspector for NANOdaw
 * Uses self-hosted libflac.min.wasm.js + libflac.min.wasm.wasm (loaded on demand with 0 KB startup cost).
 * Encodes in bounded 16,384-frame reusable scratch blocks (~128 KB peak scratch RAM) for mobile stability.
 */
(function (root) {
  'use strict';

  let libFlacPromise = null;

  function logFlacDiag(stage, detail = {}, level = 'info') {
    if (root && root.zoomProfiler && typeof root.zoomProfiler.logDiag === 'function') {
      const stepMap = root.PROFILER_STEP || {};
      const opMap = root.PROFILER_OP || {};
      const stepId = stage.includes('ENCODE') ? stepMap.AUDIO_ENCODE : stepMap.AUDIO_DECODE;
      root.zoomProfiler.logDiag(stage, detail, {
        level,
        opType: opMap.PROJECT || 7,
        stepId
      });
    }
  }

  function isFlacBytes(u8) {
    return Boolean(
      u8 &&
      u8.length >= 42 &&
      u8[0] === 0x66 && // 'f'
      u8[1] === 0x4C && // 'L'
      u8[2] === 0x61 && // 'a'
      u8[3] === 0x43    // 'C'
    );
  }

  function isWavBytes(u8) {
    return Boolean(
      u8 &&
      u8.length >= 44 &&
      u8[0] === 0x52 && // 'R'
      u8[1] === 0x49 && // 'I'
      u8[2] === 0x46 && // 'F'
      u8[3] === 0x46 && // 'F'
      u8[8] === 0x57 && // 'W'
      u8[9] === 0x41 && // 'A'
      u8[10] === 0x56 && // 'V'
      u8[11] === 0x45    // 'E'
    );
  }

  function isMp3Bytes(u8) {
    if (!u8 || u8.length < 4) return false;
    if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true; // 'ID3'
    if (u8[0] === 0xFF && (u8[1] & 0xE0) === 0xE0) return true; // MPEG frame sync
    return false;
  }

  /**
   * Parse native FLAC STREAMINFO metadata block (RFC 9639) in <0.02ms without decoding audio.
   */
  function parseFlacStreamInfo(buf) {
    const u8 = buf instanceof Uint8Array ? buf : (buf ? new Uint8Array(buf) : null);
    if (!isFlacBytes(u8)) return null;

    let pos = 4;
    while (pos + 4 <= u8.length) {
      const header = u8[pos];
      const isLast = (header & 0x80) !== 0;
      const blockType = header & 0x7F;
      const blockLen = (u8[pos + 1] << 16) | (u8[pos + 2] << 8) | u8[pos + 3];
      const base = pos + 4;
      if (base + blockLen > u8.length) break;

      if (blockType === 0 && blockLen >= 34) {
        const minBlockSize = (u8[base] << 8) | u8[base + 1];
        const maxBlockSize = (u8[base + 2] << 8) | u8[base + 3];
        const sampleRate = (u8[base + 10] << 12) | (u8[base + 11] << 4) | (u8[base + 12] >> 4);
        const channels = ((u8[base + 12] >> 1) & 0x07) + 1;
        const bitsPerSample = (((u8[base + 12] & 0x01) << 4) | (u8[base + 13] >> 4)) + 1;
        const hiSamples = (u8[base + 13] & 0x0F) * 0x100000000;
        const loSamples = ((u8[base + 14] << 24) >>> 0) + (u8[base + 15] << 16) + (u8[base + 16] << 8) + u8[base + 17];
        const totalSamples = hiSamples + loSamples;
        const duration = (sampleRate > 0 && totalSamples > 0) ? (totalSamples / sampleRate) : null;
        return {
          format: 'flac',
          minBlockSize,
          maxBlockSize,
          sampleRate,
          channels,
          bitsPerSample,
          totalSamples,
          duration
        };
      }

      if (isLast) break;
      pos = base + blockLen;
    }
    return null;
  }

  /**
   * Parse WAV RIFF fmt/data chunks to extract sampleRate, channels, bitsPerSample (16/24/32), and duration.
   */
  function parseWavHeader(buf) {
    const u8 = buf instanceof Uint8Array ? buf : (buf ? new Uint8Array(buf) : null);
    if (!isWavBytes(u8)) return null;

    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let offset = 12;
    let audioFormat = 1;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 16;
    let dataOffset = 0;
    let dataSize = 0;

    while (offset + 8 <= u8.length) {
      const id = String.fromCharCode(u8[offset], u8[offset + 1], u8[offset + 2], u8[offset + 3]);
      const chunkSize = view.getUint32(offset + 4, true);
      const bodyOffset = offset + 8;
      if (id === 'fmt ' && chunkSize >= 16 && bodyOffset + 16 <= u8.length) {
        audioFormat = view.getUint16(bodyOffset, true);
        channels = view.getUint16(bodyOffset + 2, true);
        sampleRate = view.getUint32(bodyOffset + 4, true);
        bitsPerSample = view.getUint16(bodyOffset + 14, true);
      } else if (id === 'data') {
        dataOffset = bodyOffset;
        dataSize = Math.min(chunkSize, u8.length - bodyOffset);
        break;
      }
      offset = bodyOffset + chunkSize + (chunkSize & 1);
    }

    if (channels <= 0 || sampleRate <= 0 || dataSize <= 0 || bitsPerSample <= 0) return null;
    const bytesPerFrame = channels * (bitsPerSample / 8);
    const totalSamples = Math.floor(dataSize / bytesPerFrame);
    return {
      format: 'wav',
      audioFormat,
      sampleRate,
      channels,
      bitsPerSample,
      dataOffset,
      dataSize,
      totalSamples,
      duration: totalSamples / sampleRate
    };
  }

  function detectAudioFormatInfo(buf) {
    const u8 = buf instanceof Uint8Array ? buf : (buf ? new Uint8Array(buf) : null);
    if (!u8 || u8.length < 4) return { format: null, bitDepth: null, sampleRate: null, duration: null };
    if (isFlacBytes(u8)) {
      const info = parseFlacStreamInfo(u8);
      return {
        format: 'flac',
        bitDepth: info ? info.bitsPerSample : 16,
        sampleRate: info ? info.sampleRate : null,
        channels: info ? info.channels : null,
        duration: info ? info.duration : null
      };
    }
    if (isWavBytes(u8)) {
      const info = parseWavHeader(u8);
      return {
        format: 'wav',
        bitDepth: info ? info.bitsPerSample : 16,
        sampleRate: info ? info.sampleRate : null,
        channels: info ? info.channels : null,
        duration: info ? info.duration : null
      };
    }
    if (isMp3Bytes(u8)) {
      return { format: 'mp3', bitDepth: null, sampleRate: null, channels: null, duration: null };
    }
    return { format: null, bitDepth: null, sampleRate: null, channels: null, duration: null };
  }

  /**
   * Lazily initialize self-hosted libflac WASM in browser or Node environment.
   */
  function ensureLibFlac() {
    if (libFlacPromise) return libFlacPromise;

    libFlacPromise = new Promise((resolve, reject) => {
      try {
        if (root.Flac && typeof root.Flac.isReady === 'function') {
          if (root.Flac.isReady()) {
            resolve(root.Flac);
            return;
          }
          root.Flac.on('ready', () => resolve(root.Flac));
          return;
        }

        // Node.js / CommonJS test harness support (Node 18-24 global fetch rejects Windows drive paths in Emscripten)
        if (typeof module !== 'undefined' && module.exports && typeof require === 'function' && typeof document === 'undefined') {
          const pathMod = require('path');
          const libDir = __dirname.endsWith(pathMod.sep) ? __dirname : (__dirname + pathMod.sep);
          global.FLAC_SCRIPT_LOCATION = libDir;
          const savedFetch = globalThis.fetch;
          globalThis.fetch = undefined;
          let FlacInst;
          try {
            FlacInst = require(pathMod.join(__dirname, 'libflac.min.wasm.js'));
          } finally {
            const restore = () => { globalThis.fetch = savedFetch; };
            setTimeout(restore, 50);
          }
          if (FlacInst.isReady()) {
            globalThis.fetch = savedFetch;
            resolve(FlacInst);
          } else {
            FlacInst.on('ready', () => {
              globalThis.fetch = savedFetch;
              resolve(FlacInst);
            });
          }
          return;
        }

        // Browser lazy script loader with 15s initialization watchdog so a stalled WASM fetch never hangs forever
        const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        logFlacDiag('LIBFLAC_INIT_START', {});
        let settled = false;
        const watchdog = setTimeout(() => {
          if (!settled) {
            settled = true;
            libFlacPromise = null;
            logFlacDiag('LIBFLAC_INIT_TIMEOUT', { timeoutMs: 15000 }, 'error');
            reject(new Error('Timed out initializing FLAC WebAssembly codec (15s). Check network connection and retry.'));
          }
        }, 15000);

        const finishReady = (inst) => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          const elapsedMs = Number((((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0).toFixed(1));
          logFlacDiag('LIBFLAC_INIT_READY', { elapsedMs });
          resolve(inst);
        };

        const finishErr = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          libFlacPromise = null;
          logFlacDiag('LIBFLAC_INIT_ERROR', { error: err && err.message ? err.message : String(err) }, 'error');
          reject(err);
        };

        let baseDir = 'js/';
        if (typeof document !== 'undefined') {
          const existingScript = document.querySelector('script[src*="flac-codec.js"]');
          if (existingScript && existingScript.src) {
            baseDir = new URL('.', existingScript.src).href;
          }
        }
        root.FLAC_SCRIPT_LOCATION = baseDir;

        const script = document.createElement('script');
        script.src = `${baseDir}libflac.min.wasm.js?v=b7`;
        script.async = true;
        script.onload = () => {
          const FlacInst = root.Flac;
          if (!FlacInst) {
            finishErr(new Error('libflac failed to attach global Flac object'));
            return;
          }
          if (FlacInst.isReady()) {
            finishReady(FlacInst);
          } else {
            FlacInst.on('ready', () => finishReady(FlacInst));
          }
        };
        script.onerror = () => {
          finishErr(new Error('Failed to load js/libflac.min.wasm.js'));
        };
        document.head.appendChild(script);
      } catch (err) {
        libFlacPromise = null;
        reject(err);
      }
    });

    return libFlacPromise;
  }

  /**
   * Patch finalized STREAMINFO block (min/max frame size, 36-bit total_samples, and 16-byte MD5) at head of FLAC stream.
   */
  function patchFlacStreamInfo(merged, meta) {
    if (!meta || !isFlacBytes(merged) || merged.length < 42) return;
    const base = 8; // 4 bytes 'fLaC' + 4 bytes metadata block header -> 34-byte STREAMINFO payload
    const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);

    if (typeof meta.min_framesize === 'number') {
      view.setUint8(base + 4, (meta.min_framesize >> 16) & 0xFF);
      view.setUint8(base + 5, (meta.min_framesize >> 8) & 0xFF);
      view.setUint8(base + 6, meta.min_framesize & 0xFF);
    }
    if (typeof meta.max_framesize === 'number') {
      view.setUint8(base + 7, (meta.max_framesize >> 16) & 0xFF);
      view.setUint8(base + 8, (meta.max_framesize >> 8) & 0xFF);
      view.setUint8(base + 9, meta.max_framesize & 0xFF);
    }
    if (typeof meta.total_samples === 'number' && meta.total_samples > 0) {
      const hi4 = Math.floor(meta.total_samples / 0x100000000) & 0x0F;
      const lo32 = meta.total_samples >>> 0;
      view.setUint8(base + 13, (view.getUint8(base + 13) & 0xF0) | hi4);
      view.setUint32(base + 14, lo32, false);
    }
    if (typeof meta.md5sum === 'string' && meta.md5sum.length === 32) {
      for (let i = 0; i < 16; i++) {
        view.setUint8(base + 18 + i, parseInt(meta.md5sum.slice(i * 2, i * 2 + 2), 16) || 0);
      }
    }
  }

  /**
   * Encode an AudioBuffer (or AudioBuffer-like { numberOfChannels, sampleRate, length, getChannelData(ch) })
   * into a native 16-bit or 24-bit FLAC Uint8Array.
   */
  async function encodeAudioBufferToFlac(audioBuffer, options = {}) {
    if (!audioBuffer || !audioBuffer.length || !audioBuffer.numberOfChannels) {
      throw new Error('Invalid AudioBuffer passed to FLAC encoder');
    }

    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const Flac = await ensureLibFlac();
    const numChannels = Math.min(8, Math.max(1, audioBuffer.numberOfChannels | 0));
    const sampleRate = Math.round(audioBuffer.sampleRate || 48000);
    const bitDepth = options.bitDepth === 24 ? 24 : 16;
    const compressionLevel = (typeof options.compressionLevel === 'number')
      ? Math.max(0, Math.min(8, options.compressionLevel | 0))
      : 5;
    const totalFrames = audioBuffer.length | 0;
    logFlacDiag('FLAC_ENCODE_START', { channels: numChannels, sampleRate, bitDepth, frames: totalFrames });

    const outChunks = [];
    let outTotalBytes = 0;
    let finalMeta = null;

    const writeCallback = (buffer, bytes) => {
      const copy = new Uint8Array(bytes);
      copy.set(buffer.subarray(0, bytes));
      outChunks.push(copy);
      outTotalBytes += bytes;
    };

    const metadataCallback = (meta) => {
      if (meta) finalMeta = meta;
    };

    const encoder = Flac.create_libflac_encoder(
      sampleRate,
      numChannels,
      bitDepth,
      compressionLevel,
      totalFrames,
      false
    );
    if (!encoder) {
      throw new Error('Failed to create libFLAC stream encoder');
    }

    try {
      const initStatus = Flac.init_encoder_stream(encoder, writeCallback, metadataCallback, false, 0);
      if (initStatus !== 0) {
        throw new Error(`libFLAC encoder initialization failed with status ${initStatus}`);
      }

      const channelViews = [];
      for (let ch = 0; ch < numChannels; ch++) {
        channelViews.push(audioBuffer.getChannelData(ch));
      }

      const BLOCK_FRAMES = 16384;
      const scratch = new Int32Array(BLOCK_FRAMES * numChannels);
      const posScale = bitDepth === 24 ? 8388607 : 32767;
      const negScale = bitDepth === 24 ? 8388608 : 32768;

      for (let frameStart = 0; frameStart < totalFrames; frameStart += BLOCK_FRAMES) {
        const framesInBlock = Math.min(BLOCK_FRAMES, totalFrames - frameStart);
        let w = 0;
        for (let i = 0; i < framesInBlock; i++) {
          const idx = frameStart + i;
          for (let ch = 0; ch < numChannels; ch++) {
            let s = channelViews[ch][idx];
            if (s >= 1.0) {
              scratch[w++] = posScale;
            } else if (s <= -1.0) {
              scratch[w++] = -negScale;
            } else {
              scratch[w++] = s < 0 ? Math.round(s * negScale) : Math.round(s * posScale);
            }
          }
        }

        const slice = framesInBlock === BLOCK_FRAMES ? scratch : scratch.subarray(0, framesInBlock * numChannels);
        const ok = Flac.FLAC__stream_encoder_process_interleaved(encoder, slice, framesInBlock);
        if (!ok) {
          const st = Flac.FLAC__stream_encoder_get_state(encoder);
          throw new Error(`libFLAC process_interleaved failed (state ${st})`);
        }
      }

      const finOk = Flac.FLAC__stream_encoder_finish(encoder);
      if (!finOk) {
        throw new Error('libFLAC finish failed');
      }
    } finally {
      Flac.FLAC__stream_encoder_delete(encoder);
    }

    const merged = new Uint8Array(outTotalBytes);
    let offset = 0;
    for (let i = 0; i < outChunks.length; i++) {
      merged.set(outChunks[i], offset);
      offset += outChunks[i].byteLength;
    }
    patchFlacStreamInfo(merged, finalMeta || { total_samples: totalFrames });
    const elapsedMs = Number((((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0).toFixed(1));
    logFlacDiag('FLAC_ENCODE_DONE', { bitDepth, frames: totalFrames, outBytes: merged.byteLength, elapsedMs });
    return merged;
  }

  /**
   * Decode a native FLAC Uint8Array / ArrayBuffer to Float32Array[] channels via libflac WASM.
   * Preserves exact 16-bit and 24-bit precision and exact native sampleRate without resampling.
   */
  async function decodeFlacToPcm(flacInput) {
    const binData = flacInput instanceof Uint8Array ? flacInput : new Uint8Array(flacInput);
    if (!isFlacBytes(binData)) {
      throw new Error('Input is not a valid native FLAC stream');
    }

    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const headerInfo = parseFlacStreamInfo(binData);
    logFlacDiag('FLAC_DECODE_START', {
      inBytes: binData.byteLength,
      sampleRate: headerInfo ? headerInfo.sampleRate : null,
      bitsPerSample: headerInfo ? headerInfo.bitsPerSample : null,
      channels: headerInfo ? headerInfo.channels : null
    });
    const Flac = await ensureLibFlac();

    let readOffset = 0;
    const totalByteLen = binData.byteLength;
    let streamMeta = null;
    const channelChunks = [];
    let decodedFrames = 0;

    const readCallback = (maxBytes) => {
      if (readOffset >= totalByteLen) {
        return { buffer: new Uint8Array(0), readDataLength: 0, error: false };
      }
      const end = Math.min(readOffset + maxBytes, totalByteLen);
      const sub = binData.subarray(readOffset, end);
      const readLen = end - readOffset;
      readOffset = end;
      return { buffer: sub, readDataLength: readLen, error: false };
    };

    const writeCallback = (chBuffers, frameHdr) => {
      const bps = (frameHdr && frameHdr.bitsPerSample) || (streamMeta && streamMeta.bitsPerSample) || (headerInfo && headerInfo.bitsPerSample) || 16;
      const numCh = chBuffers.length;
      while (channelChunks.length < numCh) {
        channelChunks.push([]);
      }

      const blockSamples = (frameHdr && frameHdr.blocksize)
        ? frameHdr.blocksize
        : Math.floor(chBuffers[0].byteLength / (bps > 16 ? 4 : 2));

      for (let ch = 0; ch < numCh; ch++) {
        const rawU8 = chBuffers[ch];
        const f32 = new Float32Array(blockSamples);
        const dv = new DataView(rawU8.buffer, rawU8.byteOffset, rawU8.byteLength);
        if (bps <= 8) {
          for (let i = 0; i < blockSamples; i++) {
            f32[i] = dv.getInt8(i * 2) / 128.0;
          }
        } else if (bps <= 16) {
          const scale = 1 / 32768.0;
          for (let i = 0; i < blockSamples; i++) {
            f32[i] = dv.getInt16(i * 2, true) * scale;
          }
        } else {
          // 24-bit (or 20-bit/32-bit) samples are delivered by libflacjs as signed 32-bit little-endian ints
          const scale = 1 / Math.pow(2, bps - 1);
          for (let i = 0; i < blockSamples; i++) {
            f32[i] = dv.getInt32(i * 4, true) * scale;
          }
        }
        channelChunks[ch].push(f32);
      }
      decodedFrames += blockSamples;
    };

    const metadataCallback = (meta) => {
      if (meta) streamMeta = meta;
    };

    const errorCallback = (errCode, errMsg) => {
      console.warn('[FlacCodec] Decoder warning:', errCode, errMsg);
    };

    const decoder = Flac.create_libflac_decoder(false);
    if (!decoder) {
      throw new Error('Failed to create libFLAC stream decoder');
    }

    try {
      const initStatus = Flac.init_decoder_stream(
        decoder,
        readCallback,
        writeCallback,
        errorCallback,
        metadataCallback,
        false
      );
      if (initStatus !== 0) {
        throw new Error(`libFLAC decoder initialization failed with status ${initStatus}`);
      }

      const ok = Flac.FLAC__stream_decoder_process_until_end_of_stream(decoder);
      Flac.FLAC__stream_decoder_finish(decoder);
      if (!ok && decodedFrames === 0) {
        throw new Error('libFLAC failed to decode stream');
      }
    } finally {
      Flac.FLAC__stream_decoder_delete(decoder);
    }

    const numChannels = channelChunks.length || (streamMeta && streamMeta.channels) || (headerInfo && headerInfo.channels) || 1;
    const sampleRate = (streamMeta && streamMeta.sampleRate) || (headerInfo && headerInfo.sampleRate) || 48000;
    const bitsPerSample = (streamMeta && streamMeta.bitsPerSample) || (headerInfo && headerInfo.bitsPerSample) || 16;

    const channels = [];
    for (let ch = 0; ch < numChannels; ch++) {
      const parts = channelChunks[ch] || [];
      const mergedCh = new Float32Array(decodedFrames);
      let off = 0;
      for (let p = 0; p < parts.length; p++) {
        mergedCh.set(parts[p], off);
        off += parts[p].length;
      }
      channels.push(mergedCh);
    }

    const elapsedMs = Number((((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0).toFixed(1));
    logFlacDiag('FLAC_DECODE_DONE', {
      inBytes: totalByteLen,
      channels: numChannels,
      sampleRate,
      bitsPerSample,
      decodedFrames,
      elapsedMs
    });

    return {
      channels,
      numberOfChannels: numChannels,
      sampleRate,
      bitsPerSample,
      length: decodedFrames,
      duration: decodedFrames / sampleRate
    };
  }

  /**
   * Decode FLAC bytes directly into a WebAudio AudioBuffer at the stream's exact native sampleRate.
   */
  async function decodeFlacToAudioBuffer(flacInput, audioCtx = null) {
    const pcm = await decodeFlacToPcm(flacInput);
    const frameCount = Math.max(1, pcm.length);
    let buf = null;
    if (audioCtx && typeof audioCtx.createBuffer === 'function') {
      buf = audioCtx.createBuffer(pcm.numberOfChannels, frameCount, pcm.sampleRate);
    } else if (typeof OfflineAudioContext !== 'undefined' || typeof webkitOfflineAudioContext !== 'undefined') {
      const OffCtx = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext : webkitOfflineAudioContext;
      const off = new OffCtx(pcm.numberOfChannels, 1, pcm.sampleRate);
      buf = off.createBuffer(pcm.numberOfChannels, frameCount, pcm.sampleRate);
    } else {
      // Headless / Node fallback AudioBuffer-compatible object
      buf = {
        numberOfChannels: pcm.numberOfChannels,
        length: frameCount,
        sampleRate: pcm.sampleRate,
        duration: frameCount / pcm.sampleRate,
        _channels: pcm.channels.map(c => (c.length === frameCount ? c : new Float32Array(frameCount))),
        getChannelData(ch) { return this._channels[ch]; }
      };
      return buf;
    }

    for (let ch = 0; ch < pcm.numberOfChannels; ch++) {
      if (pcm.channels[ch] && pcm.channels[ch].length > 0) {
        buf.getChannelData(ch).set(pcm.channels[ch]);
      }
    }
    return buf;
  }

  const FlacCodec = {
    isFlacBytes,
    isWavBytes,
    isMp3Bytes,
    parseFlacStreamInfo,
    parseWavHeader,
    detectAudioFormatInfo,
    ensureLibFlac,
    encodeAudioBufferToFlac,
    decodeFlacToPcm,
    decodeFlacToAudioBuffer
  };

  root.FlacCodec = FlacCodec;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FlacCodec;
  }
})(typeof window !== 'undefined' ? window : globalThis);
