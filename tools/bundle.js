'use strict';
/* בונה את חבילת הממשק (www/app/bundle.json) מתוך src/ */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const rd = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/^﻿/, '');

function build(opts) {
  const bump = !!(opts && opts.bump);
  const vp = path.join(root, 'src', 'version.json');
  const v = JSON.parse(rd('src/version.json'));
  if (bump) { v.version += 1; fs.writeFileSync(vp, JSON.stringify(v, null, 2) + '\n'); }
  // הקטנה והסתרת שמות: הקוד בחבילה (ב-APK ובעדכונים) אינו קריא ואינו נוח להעתקה.
  // אם esbuild חסר (לא הותקן npm install) – נעצור ולא נפרסם קוד קריא בטעות.
  let esbuild;
  try { esbuild = require('esbuild'); } catch (e) { throw new Error('חסר esbuild. הרץ: npm install'); }
  const min = (code, loader) => esbuild.transformSync(code, { loader: loader, minify: true, target: 'chrome90', legalComments: 'none' }).code;
  const bundle = { version: v.version, minApi: v.minApi, css: min(rd('src/app.css'), 'css'), html: rd('src/app.html'), js: min(rd('src/app.js'), 'js') };
  const text = JSON.stringify(bundle);
  fs.mkdirSync(path.join(root, 'www', 'app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'www', 'app', 'bundle.json'), text, 'utf8');
  return { text, bundle };
}
module.exports = { build };

if (require.main === module) {
  const r = build();
  console.log('נבנתה חבילת ממשק גרסה ' + r.bundle.version + ' (' + r.text.length + ' בתים)');
}
