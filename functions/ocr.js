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
    'זו תמונה של רשימת קניות בכתב יד בעברית (בעט, כתב קטן). קרא אותה במדויק.',
    'פורמט התשובה: שורה ראשונה #N כש-N הוא מספר המוצרים הכולל בדף (למשל #12), ואחריה שורה אחת לכל מוצר, בלי כותרות ובלי הסברים: שם|כמות|יחידה|?',
    '- תמיד ארבעה שדות מופרדים ב-| (שדה ריק נשאר ריק, למשל: אורז פרסי|||).',
    '- שם: כפי שכתוב, בלי לתקן או להרחיב קיצורים.',
    '- כמות: מספר בלבד (חצי = 0.5, קילו וחצי = 1.5). אם לא נכתבה כמות, השאר ריק.',
    '- יחידה: k ל-ק"ג/קג/קילו, g לגרם/גר/גר\'/ג, u ליח\'/יחידות/אריזות. אם לא נכתבה יחידה, השאר ריק. אל תנחש יחידה שלא כתובה.',
    '- שדה אחרון: ? אם אינך בטוח במילה או במספר (עדיין כתוב את הניחוש הטוב ביותר), אחרת ריק. עדיף לסמן ? מאשר לטעות בשקט.',
    '- כל שורה בדף היא מוצר אחד, לפעמים עם כמות לפני או אחרי השם. אם בשורה כמה מוצרים, פצל אותם.',
    '- יש לפעמים שתי עמודות: קרא קודם את העמודה הימנית מלמעלה למטה, ואחריה את השמאלית.',
    '- התעלם משורות שנמחקו בקו, מסימוני תבליט, מכותרות ומציורים. אל תמציא מוצרים שלא כתובים.',
    '- אם אין בתמונה מוצרים, כתוב רק: אין',
    known.length ? '- מוצרים מוכרים (אם מילה כתובה דומה מאוד לאחד מהם, השתמש בכתיב שלו): ' + known.join(', ') : '',
    abbr.length ? '- קיצורים של הכותבת (להבנה בלבד, אל תחליף אותם): ' + abbr.join('; ') : ''
  ].filter(Boolean).join('\n');
}

// פירות וירקות טריים: כשלא נכתבה יחידה, ברירת המחדל לאלה היא ק"ג
const PRODUCE = ['עגבני', 'מלפפונ', 'גזר', 'בצל', 'שום', 'חציל', 'פלפל', 'כרוב', 'ברוקולי', 'חסה', 'תפו"א', 'תפוא', 'תפוח', 'תפוז', 'קלמנטינ', 'לימון', 'אשכולית', 'בננ', 'אפרסק', 'נקטרינ', 'שזיף', 'ענב', 'אבטיח', 'מלון', 'אגס', 'תות', 'קישוא', 'דלעת', 'סלק', 'כרפס', 'פטרוזיליה', 'כוסברה', 'שמיר', 'נענע', 'תרד', 'צנון', 'צנונית', 'פטריות', 'אבוקדו', 'מנגו', 'רימון', 'תמר', 'קולרבי', 'לפת', 'בטטה', 'פומלה', 'קיווי', 'דובדבן', 'משמש', 'אפרסמון', 'גמבה', 'תירס', 'ארטישוק'];
function isProduce(name) {
  const n = String(name || '').replace(/["'׳״]/g, '');
  if (/מיץ|שימור|משומר|ממרח|רסק|חמוצ|קפוא|טחינ|יבש|חלב|גבינ|שוקולד|עוג|חטיף|תבלין|אבקת|קרם|סלט\b/.test(n)) return false;
  const toks = n.split(/\s+/).filter(Boolean);
  return PRODUCE.some(function (w) {
    w = w.replace(/["'׳״]/g, '');
    return toks.some(function (t) { return w.length >= 4 ? t.indexOf(w) === 0 : (t === w || t === w + 'ים' || t === w + 'ות'); });
  });
}

/** פורמט שורות: שם|כמות|יחידה|? -> מערך פריטים גולמיים (אותו מבנה שהיה ב-JSON) */
function parseLines(text) {
  let t = String(text || '').trim();
  const fence = t.match(/```[a-z]*\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  if (/^(#\d+\s*)?אין\.?$/.test(t)) return [];
  const out = [];
  let any = false;
  t.split(/\r?\n/).forEach(function (line) {
    line = line.replace(/^[\s\-*•·\d]+[.)]?\s+(?=\S)/, function (m) { return /^\s*\d+\s*$/.test(m) ? m : ''; });
    if (line.indexOf('|') < 0) return;
    any = true;
    const f = line.split('|').map(function (x) { return x.trim(); });
    let name = f[0].replace(/^[\-*•·]+\s*/, '').replace(/\[\?\]/g, '').trim();
    if (!name || /^שם$/.test(name)) return;
    const qn = parseFloat(String(f[1] || '').replace(',', '.'));
    const u = String(f[2] || '').toLowerCase().replace(/["'׳״.\s]/g, '');
    const unit = /^(k|kg|קג|קילו)$/.test(u) ? 'kg' : /^(g|גר|גרם|ג)$/.test(u) ? 'g' : /^(u|unit|יח|יחידות|יחידה)$/.test(u) ? 'unit' : 'none';
    out.push({ name: name, qty: isFinite(qn) && qn > 0 ? qn : undefined, unit: unit, produce: isProduce(name), unsure: f[3] === '?' || /\[\?\]/.test(f[0]) });
  });
  if (!any && t) throw errOf('parse', 502, 'bad format');
  return out;
}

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
  'default': [{ includeThoughts: true }, null],
  'low': [{ thinkingLevel: 'low' }, { thinkingBudget: 1024 }, null],
  'minimal': [{ thinkingLevel: 'minimal' }, { thinkingBudget: 0 }, null]
};

async function callModel(fetchFn, apiKey, model, body, timeoutMs, onEvent) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  function arm() { if (timer) clearTimeout(timer); if (ac && timeoutMs) timer = setTimeout(function () { ac.abort(); }, timeoutMs); }
  function disarm() { if (timer) clearTimeout(timer); timer = null; }
  const stream = typeof onEvent === 'function';
  let res;
  arm();
  try {
    res = await fetchFn(API + 'models/' + model + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: ac ? ac.signal : undefined
    });
  } catch (e) {
    disarm();
    if (e && (e.name === 'AbortError' || ac && ac.signal.aborted)) throw errOf('timeout', 504, 'model timeout');
    throw errOf('upstream', 502, String(e && e.message || e));
  }
  if (!res.ok) {
    disarm();
    let t = ''; try { t = await res.text(); } catch (e) {}
    if (res.status === 429) throw errOf('quota', 429, t.slice(0, 300));
    if (res.status === 400 && /thinking|thought/i.test(t)) throw errOf('badparam', 400, t.slice(0, 300));
    if (res.status === 404 || res.status === 400 && /not found|not supported/i.test(t)) throw errOf('nomodel', res.status, t.slice(0, 300));
    if (res.status === 403 || res.status === 401) throw errOf('key', res.status, t.slice(0, 300));
    throw errOf('upstream', res.status, t.slice(0, 300));
  }
  let text = '', thoughtChars = 0;
  function takeParts(j) {
    const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
    parts.forEach(function (p) {
      if (!p.text) return;
      if (p.thought) { thoughtChars += p.text.length; if (stream) onEvent({ ph: 'think', chars: thoughtChars }); }
      else {
        text += p.text;
        if (stream) {
          const lines = text.split('\n'); lines.pop();
          const m = text.match(/^\s*#\s*(\d+)/);
          onEvent({ ph: 'write', done: lines.filter(function (l) { return l.indexOf('|') >= 0; }).length, total: m ? +m[1] : null });
        }
      }
    });
  }
  try {
    if (stream && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        arm();
        buf += dec.decode(r.value, { stream: true }).replace(/\r\n/g, '\n');
        let k;
        while ((k = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, k); buf = buf.slice(k + 2);
          ev.split('\n').forEach(function (ln) {
            if (ln.indexOf('data:') !== 0) return;
            try { takeParts(JSON.parse(ln.slice(5).trim())); } catch (x) {}
          });
        }
      }
      if (buf.indexOf('data:') >= 0) buf.split('\n').forEach(function (ln) { if (ln.indexOf('data:') === 0) { try { takeParts(JSON.parse(ln.slice(5).trim())); } catch (x) {} } });
    } else {
      takeParts(await res.json());
    }
  } catch (e) {
    disarm();
    if (e && (e.name === 'AbortError' || ac && ac.signal.aborted)) throw errOf('timeout', 504, 'stream idle timeout');
    throw errOf('upstream', 502, String(e && e.message || e));
  }
  disarm();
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
/**
 * קריאה בדיוק מלא (בלי לקצר חשיבה): אם הניסיון הראשון איטי או נכשל, משגרים ניסיון זהה שני במקביל
 * והראשון שמסיים בהצלחה מנצח. כך נחתכים "זנבות" איטיים בלי לפגוע בדיוק.
 */
function hedgedCall(fetchFn, opts, model, body) {
  const hedgeMs = opts.hedgeMs == null ? 45000 : opts.hedgeMs;
  const tmo = opts.timeoutMs || 60000;          // בסטרימינג: זמן מקסימלי בלי שום סימן חיים
  return new Promise(function (resolve, reject) {
    let launched = 0, pending = 0, done = false, timer = null, lastErr = null, seen = 0;
    const onEv = opts.onProgress ? function (ev) { seen++; opts.onProgress(ev); } : null;
    function finish(fn, v) { if (done) return; done = true; if (timer) clearTimeout(timer); fn(v); }
    function launch() {
      if (done || launched >= 2) return;
      launched++; pending++;
      callModel(fetchFn, opts.apiKey, model, body, tmo, onEv).then(function (t) { finish(resolve, t); }, function (e) {
        pending--; lastErr = e;
        if (e.kind === 'key' || e.kind === 'quota' || e.kind === 'nomodel' || e.kind === 'badparam') return finish(reject, e);
        if (pending === 0) { if (launched < 2) launch(); else finish(reject, lastErr); }
      });
    }
    launch();
    timer = setTimeout(function () { if (!seen) launch(); }, hedgeMs);
  });
}

async function readList(opts) {
  const fetchFn = opts.fetch || fetch;
  const body = {
    contents: [{ role: 'user', parts: [{ text: buildPrompt(opts.hints, Object.assign({}, SEED_MAP, opts.map || {})) }, { inline_data: { mime_type: opts.mime || 'image/jpeg', data: opts.image } }] }],
    generationConfig: { temperature: 0 }
  };
  let models = (opts.models && opts.models.length ? opts.models : DEFAULT_MODELS).slice();
  let tried = {}, lastErr = null, discovered = false;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (tried[model]) continue; tried[model] = true;
    try {
      let text, vi = 0, emptyTry = 0;
      const variants = THINK_MODES[opts.think] || THINK_MODES['default'];
      for (;;) {
        const gc = Object.assign({}, body.generationConfig);
        if (variants[vi]) gc.thinkingConfig = variants[vi];
        try { text = await hedgedCall(fetchFn, opts, model, Object.assign({}, body, { generationConfig: gc })); break; }
        catch (e) {
          if (e.kind === 'badparam' && vi < variants.length - 1) { vi++; continue; }
          if (e.kind === 'empty' && emptyTry < 1) { emptyTry++; continue; }
          throw e;
        }
      }
      return { items: normalize(parseLines(text), opts.map), model: model };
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

module.exports = { normKey, cleanName, buildPrompt, normalize, readList, extractJson, parseLines, isProduce, SEED_MAP, DEFAULT_MODELS };
