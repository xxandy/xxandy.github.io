'use strict';

/**
 * Live Production Smoke Verifier for https://nanodaw.com/
 * Auto-detects expected build version from local js/app.js (or accepts CLI arg).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../../..');
const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
const verMatch = appSrc.match(/window\.__NANODAW_APP_VER\s*=\s*'([^']+)'/);
const expectedVer = process.argv[2] || (verMatch ? verMatch[1] : null);
if (!expectedVer) {
  console.error('Could not determine expected build version');
  process.exit(1);
}

(async () => {
  const base = 'https://nanodaw.com';
  const [rHtml, rCss, rJs, rAe, rSw, rHealth] = await Promise.all([
    fetch(`${base}/`),
    fetch(`${base}/styles.css?v=${expectedVer}`),
    fetch(`${base}/js/app.js?v=${expectedVer}`),
    fetch(`${base}/js/audio-engine.js?v=${expectedVer}`),
    fetch(`${base}/sw.js`),
    fetch(`${base}/api/health`)
  ]);
  const [tHtml, tCss, tJs, tAe, tSw, jHealth] = await Promise.all([
    rHtml.text(), rCss.text(), rJs.text(), rAe.text(), rSw.text(), rHealth.json()
  ]);

  const report = {
    expectedVer,
    htmlStatus: rHtml.status,
    hasVersionBadge: tHtml.includes(`>${expectedVer}</span>`),
    cssStatus: rCss.status,
    cssNonEmpty: tCss.length > 50000,
    jsStatus: rJs.status,
    hasAppVer: tJs.includes(`window.__NANODAW_APP_VER = '${expectedVer}'`),
    aeStatus: rAe.status,
    preservesAuxOnScheduleTrackSources: tAe.includes('this.stopAllSources(0, { preserveAux: true });'),
    swStatus: rSw.status,
    swHasVer: tSw.includes(`APP_SHELL_VER = '${expectedVer}'`),
    apiHealth: jHealth
  };
  console.log(JSON.stringify(report, null, 2));

  for (const [k, v] of Object.entries(report)) {
    if (typeof v === 'boolean' && !v) {
      throw new Error(`Live check failed: ${k} === false`);
    }
  }
  if (jHealth.version !== expectedVer) {
    throw new Error(`Expected apiHealth.version === '${expectedVer}', got '${jHealth.version}'`);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
