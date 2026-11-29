'use strict';
/**
 * עגלה – פונקציות ענן
 *  1. onMomListWrite  – אמא שלחה/עדכנה רשימה => התראה לליעד; ליעד סימן "הוזמן" => התראה לאמא
 *  2. weeklyReminders – כל 15 דקות בודקת אם הגיע הזמן להזכיר לאמא להזין רשימה
 */
const { setGlobalOptions } = require('firebase-functions/v2');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const ocr = require('./ocr');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

const TZ = 'Asia/Jerusalem';
const REGION = 'europe-west1'; // חייב להתאים למיקום ה-Firestore שנבחר
const DEFAULT_MSG = 'בוקר טוב! זה הזמן לרשום מה חסר בבית לקניות 🛒';
const SKIP_IF_SENT_WITHIN_MS = 20 * 3600 * 1000;
const WINDOW_MIN = 90;

setGlobalOptions({ region: REGION, maxInstances: 3 });

/* ---------- עזרים (נבדקים בבדיקות אוטומטיות) ---------- */
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function tzParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz || TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const g = (t) => parts.find((p) => p.type === t).value;
  return {
    date: g('year') + '-' + g('month') + '-' + g('day'),
    dow: WEEKDAYS[g('weekday')],
    minutes: (parseInt(g('hour'), 10) % 24) * 60 + parseInt(g('minute'), 10)
  };
}

function shouldRemind(r, lastDate, now, tz) {
  if (!r || !r.enabled || !Array.isArray(r.days) || !r.days.length) return false;
  const m = /^(\d{1,2}):(\d{2})$/.exec(r.time || '');
  if (!m) return false;
  const want = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  const p = tzParts(now, tz);
  if (r.days.indexOf(p.dow) < 0) return false;
  if (lastDate === p.date) return false;
  return p.minutes >= want && p.minutes < want + WINDOW_MIN;
}

function summarize(items) {
  const names = Object.keys(items || {}).map((k) => items[k]).filter((i) => i && i.t).map((i) => i.t);
  const n = names.length;
  const shown = names.slice(0, 4).join(', ');
  const more = n > 4 ? ' ועוד ' + (n - 4) : '';
  return { n, text: n ? shown + more : '' };
}

/* ---------- שליחה ---------- */
async function push(fid, role, notification, data) {
  const snap = await db.collection('families/' + fid + '/members').where('role', '==', role).get();
  const targets = snap.docs.map((d) => ({ ref: d.ref, token: d.get('token') })).filter((t) => t.token);
  if (!targets.length) { logger.info('no tokens', { fid, role }); return 0; }
  const res = await admin.messaging().sendEachForMulticast({
    tokens: targets.map((t) => t.token),
    notification,
    data: data || {},
    android: {
      priority: 'high',
      ttl: 6 * 3600 * 1000,
      notification: { channelId: 'agala_main', icon: 'notification_icon', color: '#12805C', sound: 'default' }
    }
  });
  await Promise.all(res.responses.map((r, i) => {
    if (r.success) return null;
    const code = (r.error && r.error.code) || '';
    logger.warn('push failed', { code });
    if (/registration-token-not-registered|invalid-registration-token/.test(code)) {
      return targets[i].ref.update({ token: admin.firestore.FieldValue.delete() }).catch(() => null);
    }
    return null;
  }));
  return res.successCount;
}

/* ---------- טריגרים ---------- */
exports.onMomListWrite = onDocumentWritten('families/{fid}/lists/mom', async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : {};
  const after = event.data.after.exists ? event.data.after.data() : null;
  if (!after) return;
  const fid = event.params.fid;

  if ((after.sendSeq || 0) > (before.sendSeq || 0)) {
    const isUpdate = !!before.sentAt;
    const s = summarize(after.items);
    await push(fid, 'liad', {
      title: isUpdate ? 'אמא עדכנה את רשימת הקניות' : 'אמא שלחה רשימת קניות',
      body: s.n ? s.n + (s.n === 1 ? ' מוצר: ' : ' מוצרים: ') + s.text : 'הרשימה ריקה'
    }, { type: 'sent', count: String(s.n) });
  }

  if ((after.orderedSeq || 0) > (before.orderedSeq || 0)) {
    await push(fid, 'mom', {
      title: 'ההזמנה בוצעה! 🎉',
      body: 'הקניות בדרך אלייך. אפשר להתחיל רשימה חדשה מתי שנוח.'
    }, { type: 'ordered' });
  }
});

async function runReminders(now) {
  const snap = await db.collection('families').where('reminder.enabled', '==', true).get();
  let sent = 0;
  for (const doc of snap.docs) {
    const r = doc.get('reminder') || {};
    if (!shouldRemind(r, doc.get('lastReminderDate'), now, TZ)) continue;
    const today = tzParts(now, TZ).date;
    const mom = await doc.ref.collection('lists').doc('mom').get();
    const sentAt = mom.exists && mom.get('sentAt');
    if (sentAt && now.getTime() - sentAt.toMillis() < SKIP_IF_SENT_WITHIN_MS) {
      await doc.ref.update({ lastReminderDate: today }); // כבר שלחה לאחרונה – לא מטרידים
      continue;
    }
    const ok = await push(doc.id, 'mom', { title: 'עגלה 🛒', body: r.msg || DEFAULT_MSG }, { type: 'reminder' });
    if (ok > 0) { await doc.ref.update({ lastReminderDate: today }); sent++; }
  }
  return sent;
}

/* איפוס שבועי: מנקה את הרשימה שאמא מכינה (לא את "הרשימה שנשלחה" של ליעד – היא נשארת עד "הוזמן").
   ברירת מחדל: יום חמישי 05:00. נשלט מההגדרות (families/{id}.reset). */
const DEFAULT_RESET = { enabled: true, day: 4, time: '05:00' };
async function runWeeklyReset(now) {
  const snap = await db.collection('families').get();
  let n = 0;
  for (const doc of snap.docs) {
    const r = Object.assign({}, DEFAULT_RESET, doc.get('reset') || {});
    if (!shouldRemind({ enabled: r.enabled, days: [r.day], time: r.time }, doc.get('lastResetDate'), now, TZ)) continue;
    const today = tzParts(now, TZ).date;
    const ref = doc.ref.collection('lists').doc('mom');
    const mom = await ref.get();
    if (mom.exists) {
      await ref.update({ items: {}, sentCount: 0, sentAt: admin.firestore.FieldValue.delete(), mAt: admin.firestore.FieldValue.delete() });
      n++;
    }
    await doc.ref.update({ lastResetDate: today });
  }
  return n;
}

/* בדיקת התראות מתוך האפליקציה: המכשיר כותב testSeq למסמך החבר שלו, והענן שולח התראה לטוקן ומחזיר את התוצאה ב-testResult */
async function handleMemberTest(before, after, ref) {
  if (!after || !after.testSeq || after.testSeq === (before || {}).testSeq) return null;
  let result;
  if (!after.token) result = { ok: false, code: 'no-token' };
  else {
    try {
      await admin.messaging().send({
        token: after.token,
        notification: { title: 'בדיקת התראות ✓', body: 'ההתראות עובדות במכשיר הזה' },
        data: { type: 'test' },
        android: { priority: 'high', ttl: 600 * 1000, notification: { channelId: 'agala_main', icon: 'notification_icon', color: '#12805C', sound: 'default' } }
      });
      result = { ok: true };
    } catch (e) {
      logger.warn('test push failed', { code: e && e.code, msg: e && e.message });
      result = { ok: false, code: String((e && e.code) || 'error'), msg: String((e && e.message) || '').slice(0, 160) };
    }
  }
  result.seq = after.testSeq;
  result.at = Date.now();
  await ref.update({ testResult: result });
  return result;
}

exports.onMemberWrite = onDocumentWritten('families/{fid}/members/{uid}', async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : {};
  const after = event.data.after.exists ? event.data.after.data() : null;
  await handleMemberTest(before, after, event.data.after.ref);
});

exports.weeklyReminders = onSchedule({ schedule: 'every 15 minutes', timeZone: TZ }, async () => {
  const n = await runReminders(new Date());
  const r = await runWeeklyReset(new Date());
  logger.info('scheduled run', { reminders: n, resets: r });
});


/* ---------- קריאת רשימה בכתב יד מתמונה (Gemini) ---------- */
const GEMINI_KEY = defineSecret('GEMINI_API_KEY');
const OCR_DAILY_LIMIT = 40;          // קריאות ביום למשפחה
const OCR_MAX_B64 = 6 * 1024 * 1024; // ~4.5MB תמונה

async function handleReadList(req, deps, onProgress) {
  const d = deps || {};
  const fdb = d.db || db;
  if (!req.auth) throw new HttpsError('unauthenticated', 'auth');
  const data = req.data || {};
  const fid = String(data.code || '');
  if (!/^[0-9]{8}$/.test(fid)) throw new HttpsError('invalid-argument', 'code');
  const mem = await fdb.doc('families/' + fid + '/members/' + req.auth.uid).get();
  if (!mem.exists) throw new HttpsError('permission-denied', 'member');
  const image = String(data.image || '');
  if (!image || image.length > OCR_MAX_B64) throw new HttpsError('invalid-argument', 'image');
  const mime = /^image\/(jpeg|png|webp)$/.test(data.mime) ? data.mime : 'image/jpeg';

  // מגבלת שימוש יומית
  const day = tzParts(new Date(), TZ).date;
  const uref = fdb.doc('families/' + fid + '/ocr/usage');
  const us = await uref.get();
  const u = us.exists ? us.data() : {};
  const used = u.day === day ? (u.n || 0) : 0;
  if (used >= OCR_DAILY_LIMIT) throw new HttpsError('resource-exhausted', 'daily');
  await uref.set({ day: day, n: used + 1 });

  const ds = await fdb.doc('families/' + fid + '/ocr/dict').get();
  const map = ds.exists ? (ds.data().map || {}) : {};
  const hints = Array.isArray(data.hints) ? data.hints.map(String).slice(0, 150) : [];
  const apiKey = d.apiKey || GEMINI_KEY.value();
  const t0 = Date.now();
  const tm = {};
  // תיבת תוצאות: התוצאה נשמרת ב-Firestore, כך שהאפליקציה יכולה לאסוף אותה גם אם החיבור נותק באמצע
  const rid = /^[a-z0-9]{8,40}$/.test(String(data.rid || '')) ? String(data.rid) : null;
  const jref = rid ? fdb.doc('families/' + fid + '/ocrjobs/' + rid) : null;
  const jobSet = async function (obj) { if (!jref) return; try { await jref.set(Object.assign({ at: Date.now() }, obj)); } catch (e) { logger.warn('job write failed', e && e.message); } };
  if (jref) {
    try {
      if (fdb.collection) {
        const old = await fdb.collection('families/' + fid + '/ocrjobs').where('at', '<', Date.now() - 6 * 3600 * 1000).limit(20).get();
        await Promise.all(old.docs.map(function (x) { return x.ref.delete(); }));
      }
    } catch (e) {}
    await jobSet({ st: 'run' });
  }
  logger.info('readList start', 'bytes', image.length, 'think', data.think || 'default', 'stream', !!onProgress);
  const beat = onProgress ? setInterval(function () { try { onProgress({ ph: 'ping' }); } catch (e) {} }, 8000) : null;
  const prog = function (ev) { if (ev.ph === 'think' && !tm.th) tm.th = Date.now(); if (ev.ph === 'write' && !tm.wr) tm.wr = Date.now(); if (onProgress) onProgress(ev); };
  if (onProgress) onProgress({ ph: 'start' });
  try {
    const r = await ocr.readList({
      fetch: d.fetch, apiKey: apiKey, think: (data.think === 'low' || data.think === 'minimal') ? data.think : (process.env.OCR_THINK || 'default'), image: image, mime: mime, hints: hints, map: map, onProgress: prog,
      models: process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL].concat(ocr.DEFAULT_MODELS) : ocr.DEFAULT_MODELS
    });
    const sec = function (t) { return t ? Math.round((t - t0) / 100) / 10 : null; };
    const timing = { first: sec(tm.th || tm.wr), write: sec(tm.wr), total: Math.round((Date.now() - t0) / 100) / 10 };
    logger.info('readList ok', r.model, JSON.stringify(timing), 'items', r.items.length);
    const out = { items: r.items, model: r.model, ms: Date.now() - t0, timing: timing };
    await jobSet({ st: 'done', result: out });
    return out;
  } catch (e) {
    logger.warn('readList failed', e.kind, e.status, e.message);
    let he;
    if (e.kind === 'quota') he = new HttpsError('resource-exhausted', 'quota');
    else if (e.kind === 'key') he = new HttpsError('failed-precondition', 'key');
    else he = new HttpsError('unavailable', (e.kind || 'upstream') + (e.status ? ':' + e.status : '') + (e.kind === 'upstream' && e.message ? ':' + String(e.message).replace(/\s+/g, ' ').slice(0, 80) : ''));
    await jobSet({ st: 'error', status: String(he.code || '').toUpperCase().replace(/-/g, '_'), msg: he.message });
    throw he;
  } finally {
    if (beat) clearInterval(beat);
  }
}

exports.readList = onCall({ secrets: [GEMINI_KEY], timeoutSeconds: 240, memory: '512MiB', maxInstances: 3 }, (req, res) => handleReadList(req, null, req.acceptsStreaming && res ? function (ev) { try { res.sendChunk(ev); } catch (e) {} } : null));

exports._test = { handleReadList,  tzParts, shouldRemind, summarize, runReminders, runWeeklyReset, push, handleMemberTest };
