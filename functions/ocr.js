'use strict';
/**
 * קריאת רשימת קניות בכתב יד מתמונה (Gemini) – לוגיקה טהורה שנבדקת בבדיקות אוטומטיות.
 * השרת מחזיר מה שהמודל ראה (raw), ומחיל מעליו את המילון הנלמד (קיצורים שאמא תיקנה בעבר).
 */

// קיצורים ידועים מראש (ליעד): המפתח מנורמל לפי normKey
const SEED_MAP = { 'סקי': 'גבינה לבנה סקי', 'גבנץ': 'גבינה צהובה', 'גבינצ': 'גבינה צהובה' };

// מודלים לפי סדר העדפה. אפשר לדרוס בפרמטר GEMINI_MODEL (למשל gemini-4-argon במפתח בתשלום).
const DEFAULT_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash'];

const MAX_ITEMS = 80;
const API = 'https://generativelanguage.googleapis.com/v1beta/';

/** מפתח לשימוש במילון: בלי רווחים, גרשיים ותווים שאסורים בשמות שדות ב-Firestore */
function normKey(s) {
  return String(s || '').replace(/[\s"'`׳״.\/\\~*\[\]]+/g, '').slice(0, 60);
}

function cleanName(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function buildPrompt(hints, map) {
  const known = (hints || []).filter(Boolean).slice(0, 150);
  const abbr = Object.keys(map || {}).slice(0, 60).map(function (k) { return k + ' = ' + map[k]; });
  return [
    'זו תמונה של רשימת קניות בכתב יד בעברית (בעט, כתב קטן). קרא אותה במדויק והחזר JSON בלבד.',
    'כללים:',
    '- כל שורה היא מוצר אחד, לפעמים עם כמות. הכמות יכולה להופיע לפני או אחרי השם. אם בשורה כמה מוצרים, פצל אותם.',
    '- יש לפעמים שתי עמודות. קרא קודם את העמודה הימנית מלמעלה למטה, ואחריה את השמאלית.',
    '- התעלם משורות שנמחקו בקו, מסימוני תבליט, מכותרות ומציורים.',
    '- name: כתוב את שם המוצר כפי שהוא כתוב, בלי לתקן או להרחיב קיצורים. ',
    '- qty: מספר. "חצי" או 1/2 הוא 0.5, "קילו וחצי" הוא 1.5. אם לא נכתבה כמות, השמט את qty.',
    '- unit: "kg" ל-ק"ג/קג/קילו, "g" לגרם/גר/גר\'/ג, "unit" ליח\'/יחידות/אריזות, ו-"none" אם לא נכתבה יחידה. אל תנחש יחידה שלא כתובה.',
    '- produce: true אם זה פרי או ירק טרי, אחרת false.',
    '- unsure: true אם אינך בטוח במילה או במספר (עדיין תן את הניחוש הטוב ביותר). עדיף לסמן unsure מאשר לטעות בשקט.',
    '- אל תמציא מוצרים שלא כתובים בתמונה.',
    known.length ? '- מוצרים מוכרים (אם מילה כתובה דומה מאוד לאחד מהם, השתמש בכתיב שלו): ' + known.join(', ') : '',
    abbr.length ? '- קיצורים של הכותבת (להבנה בלבד, אל תחליף אותם): ' + abbr.join('; ') : ''
  ].filter(Boolean).join('\n');
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          qty: { type: 'NUMBER' },
          unit: { type: 'STRING', enum: ['unit', 'kg', 'g', 'none'] },
          produce: { type: 'BOOLEAN' },
          unsure: { type: 'BOOLEAN' }
        },
        required: ['name']
      }
    }
  },
  required: ['items']
};

function extractJson(text) {
  let t = String(text || '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) t = m[1].trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

/** מנרמל את מה שהמודל החזיר לפורמט של האפליקציה: u='k' (ק"ג) או 'u' (יחידות) */
function normalize(rawItems, map) {
  const m = Object.assign({}, SEED_MAP, map || {});
  const out = [];
  (Array.isArray(rawItems) ? rawItems : []).forEach(function (r) {
    if (!r || typeof r !== 'object') return;
    const raw = cleanName(r.name);
    if (!raw) return;
    const key = normKey(raw);
    const learned = Object.prototype.hasOwnProperty.call(m, key);
    const name = learned ? cleanName(m[key]) : raw;
    let qty = typeof r.qty === 'number' && isFinite(r.qty) && r.qty > 0 ? r.qty : null;
    let unit = r.unit === 'kg' || r.unit === 'g' || r.unit === 'unit' ? r.unit : null;
    const produce = r.produce === true;
    const it = { raw: raw, name: name, unsure: r.unsure === true, qtyGuess: false, unitGuess: false, learned: learned };
    if (qty === null) { qty = 1; it.qtyGuess = true; }
    if (unit === 'g') { qty = qty / 1000; unit = 'kg'; }
    if (unit === null) { unit = produce ? 'kg' : 'unit'; it.unitGuess = true; }
    if (unit === 'kg') it.q = Math.min(99, Math.max(0.05, Math.round(qty * 1000) / 1000)), it.u = 'k';
    else it.q = Math.min(99, Math.max(1, Math.round(qty))), it.u = 'u';
    out.push(it);
  });
  return out.slice(0, MAX_ITEMS);
}

function errOf(kind, status, msg) { const e = new Error(msg || kind); e.kind = kind; e.status = status; return e; }

// קריאת טקסט מתמונה לא צריכה "חשיבה" ארוכה: מכבים/מצמצמים אותה כדי לקצר את זמן התגובה.
// אם המודל לא מכיר את ההגדרה (שגיאה 400), מנסים צורה אחרת, ובסוף בלי הגדרה.
// ברירת המחדל: בלי הגבלת חשיבה (הכי מדויק). 'low' / 'minimal' מזרזים, ויש לאמת מול רשימות אמיתיות שלא אובד אף מוצר.
const THINK_MODES = {
  'default': [null],
  'low': [{ thinkingLevel: 'low' }, { thinkingBudget: 1024 }, null],
  'minimal': [{ thinkingLevel: 'minimal' }, { thinkingBudget: 0 }, null]
};

async function callModel(fetchFn, apiKey, model, body) {
  const res = await fetchFn(API + 'models/' + model + ':generateContent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    let t = ''; try { t = await res.text(); } catch (e) {}
    if (res.status === 429) throw errOf('quota', 429, t.slice(0, 300));
    if (res.status === 400 && /thinking/i.test(t)) throw errOf('badparam', 400, t.slice(0, 300));
    if (res.status === 404 || res.status === 400 && /not found|not supported/i.test(t)) throw errOf('nomodel', res.status, t.slice(0, 300));
    if (res.status === 403 || res.status === 401) throw errOf('key', res.status, t.slice(0, 300));
    throw errOf('upstream', res.status, t.slice(0, 300));
  }
  const j = await res.json();
  const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  const text = parts.map(function (p) { return p.text || ''; }).join('');
  if (!text) throw errOf('empty', 502, 'empty response');
  return text;
}

/** רשימת מודלי flash זמינים למפתח, לגיבוי כששמות ברירת המחדל לא קיימים */
async function discoverModels(fetchFn, apiKey) {
  const res = await fetchFn(API + 'models?pageSize=200', { headers: { 'x-goog-api-key': apiKey } });
  if (!res.ok) return [];
  const j = await res.json();
  return (j.models || [])
    .filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0; })
    .map(function (m) { return String(m.name || '').replace(/^models\//, ''); })
    .filter(function (n) { return /^gemini-[\d.]+-flash$/.test(n); })
    .sort(function (a, b) { return parseFloat(b.split('-')[1]) - parseFloat(a.split('-')[1]); });
}

/**
 * קורא תמונה. opts: { fetch, apiKey, models, image (base64), mime, hints, map }
 * מחזיר { items, model }
 */
async function readList(opts) {
  const fetchFn = opts.fetch || fetch;
  const body = {
    contents: [{ role: 'user', parts: [{ text: buildPrompt(opts.hints, Object.assign({}, SEED_MAP, opts.map || {})) }, { inline_data: { mime_type: opts.mime || 'image/jpeg', data: opts.image } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA }
  };
  let models = (opts.models && opts.models.length ? opts.models : DEFAULT_MODELS).slice();
  let tried = {}, lastErr = null, discovered = false;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (tried[model]) continue; tried[model] = true;
    try {
      let text, vi = 0;
      const variants = THINK_MODES[opts.think] || THINK_MODES['default'];
      for (;;) {
        const gc = Object.assign({}, body.generationConfig);
        if (variants[vi]) gc.thinkingConfig = variants[vi];
        try { text = await callModel(fetchFn, opts.apiKey, model, Object.assign({}, body, { generationConfig: gc })); break; }
        catch (e) { if (e.kind === 'badparam' && vi < variants.length - 1) { vi++; continue; } throw e; }
      }
      let parsed;
      try { parsed = extractJson(text); } catch (e) { throw errOf('parse', 502, 'bad json'); }
      return { items: normalize(parsed.items, opts.map), model: model };
    } catch (e) {
      lastErr = e;
      if (e.kind === 'key') throw e;                       // מפתח לא תקין: אין טעם לנסות מודל אחר
      if (e.kind === 'nomodel' && !discovered && i === models.length - 1) {
        discovered = true;
        try { (await discoverModels(fetchFn, opts.apiKey)).slice(0, 3).forEach(function (n) { models.push(n); }); } catch (x) {}
      }
    }
  }
  throw lastErr || errOf('upstream', 502, 'no model');
}

module.exports = { normKey, cleanName, buildPrompt, normalize, readList, extractJson, SEED_MAP, DEFAULT_MODELS, SCHEMA };
