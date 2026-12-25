'use strict';

/**
 * Cloudflare Workers Static Assets Direct-Upload Helper for NANOdaw
 * Stores temporary manifest/JWT state in OS temp dir (zero hardcoded account IDs).
 *
 * Usage:
 *   node .agents/skills/nanodaw/scripts/cf_assets_deploy.js manifest
 *   node .agents/skills/nanodaw/scripts/cf_assets_deploy.js upload [accountId]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '../../../..');
const TMP = os.tmpdir();
const MANIFEST_STATE_PATH = path.join(TMP, 'nanodaw_cf_manifest_state.json');
const UPLOAD_SESSION_PATH = path.join(TMP, 'nanodaw_cf_upload_session.json');
const COMPLETION_JWT_PATH = path.join(TMP, 'nanodaw_cf_completion_jwt.json');

const MIME_BY_EXT = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  wasm: 'application/wasm',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  png: 'image/png',
  ico: 'image/x-icon',
  webmanifest: 'application/manifest+json; charset=utf-8'
};

function collectPublicFiles() {
  const topFiles = [
    'index.html',
    'manifest.webmanifest',
    'sw.js',
    'privacy.html',
    'terms.html',
    'data-deletion.html',
    'styles.css',
    'demo.json',
    'nanodaw_logo.svg'
  ];
  const relPaths = [];
  for (const f of topFiles) {
    if (fs.existsSync(path.join(ROOT, f))) relPaths.push(f);
  }
  for (const dir of ['icons', 'js', 'stems']) {
    const absDir = path.join(ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isFile()) relPaths.push(`${dir}/${entry.name}`);
    }
  }
  return relPaths;
}

async function buildManifest() {
  const relPaths = collectPublicFiles();
  const manifest = {};
  const hashToInfo = {};

  for (const rel of relPaths) {
    const fullPath = path.join(ROOT, rel);
    const bytes = fs.readFileSync(fullPath);
    const ext = path.extname(rel).replace(/^\./, '').toLowerCase();
    const b64 = bytes.toString('base64');
    const hash = crypto.createHash('sha256').update(b64 + ext).digest('hex').slice(0, 32);
    const webPath = '/' + rel.replace(/\\/g, '/');
    manifest[webPath] = { hash, size: bytes.length };
    hashToInfo[hash] = {
      webPath,
      fullPath,
      size: bytes.length,
      ext,
      mime: MIME_BY_EXT[ext] || 'application/octet-stream'
    };
  }

  fs.writeFileSync(MANIFEST_STATE_PATH, JSON.stringify({ manifest, hashToInfo }, null, 2));
  console.log(JSON.stringify({ fileCount: relPaths.length, stateFile: MANIFEST_STATE_PATH, manifest }));
}

async function uploadBuckets() {
  const stateObj = JSON.parse(fs.readFileSync(MANIFEST_STATE_PATH, 'utf8'));
  const sessionObj = JSON.parse(fs.readFileSync(UPLOAD_SESSION_PATH, 'utf8'));
  const accountId = process.argv[3] || process.env.CF_ACCOUNT_ID || sessionObj.accountId;
  if (!accountId) {
    throw new Error('Provide accountId via CLI arg, CF_ACCOUNT_ID env, or sessionObj.accountId in nanodaw_cf_upload_session.json');
  }

  const { hashToInfo } = stateObj;
  const { jwt: uploadJwt, buckets } = sessionObj;

  if (!buckets || buckets.length === 0) {
    fs.writeFileSync(COMPLETION_JWT_PATH, JSON.stringify({ completionJwt: uploadJwt }, null, 2));
    console.log(JSON.stringify({ alreadyUploaded: true, completionJwtFile: COMPLETION_JWT_PATH, completionJwt: uploadJwt }));
    return;
  }

  let completionJwt = null;
  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    const form = new FormData();
    let bucketBytes = 0;
    for (const hash of bucket) {
      const info = hashToInfo[hash];
      if (!info) throw new Error(`Missing hash info for ${hash}`);
      const raw = fs.readFileSync(info.fullPath);
      bucketBytes += raw.length;
      form.append(hash, new Blob([raw.toString('base64')], { type: info.mime }), hash);
    }

    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/assets/upload?base64=true`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uploadJwt}` },
      body: form
    });
    const parsed = await res.json();
    if (!res.ok || !parsed.success) {
      throw new Error(`Bucket ${i + 1}/${buckets.length} upload failed (HTTP ${res.status}): ${JSON.stringify(parsed.errors)}`);
    }
    if (parsed.result && parsed.result.jwt) {
      completionJwt = parsed.result.jwt;
    }
    console.error(`Uploaded bucket ${i + 1}/${buckets.length} (${bucket.length} files, ${(bucketBytes / 1024 / 1024).toFixed(2)} MB)`);
  }

  if (!completionJwt) throw new Error('All buckets uploaded, but no completion JWT returned');
  fs.writeFileSync(COMPLETION_JWT_PATH, JSON.stringify({ completionJwt }, null, 2));
  console.log(JSON.stringify({ uploadedBuckets: buckets.length, completionJwtFile: COMPLETION_JWT_PATH }));
}

const mode = process.argv[2] || 'manifest';
if (mode === 'manifest') {
  buildManifest().catch((e) => { console.error(e); process.exit(1); });
} else if (mode === 'upload') {
  uploadBuckets().catch((e) => { console.error(e); process.exit(1); });
}
