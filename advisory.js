// advisory.js - Nuvio provider: content guide (scene info) shown as source entries.
// Best-effort scraping: sites change often, so every step is wrapped in try/catch.

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const TIMEOUT_MS = 8000;

async function get(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

// Normalizes a title for URL slugs: removes accents, keeps a-z0-9 and spaces.
function slugify(s) {
  return s
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .trim()
    .replace(/ +/g, '-');
}

// Accepts 1368337, tt1368337, or similar, and returns tt + 7 digits when possible.
function normalizeImdbId(id) {
  const s = String(id || '').trim();
  if (/^\d{1,10}$/.test(s)) return 'tt' + s.padStart(7, '0');
  return s;
}

// Accepts only IMDb ids like tt0123456.
function isImdbId(id) {
  return typeof id === 'string' && /^tt\d{5,10}$/.test(id);
}

// timestamps like 12:30, 1:05:10, or "at 40 minutes"
function findTimes(text) {
  const out = [];
  const re = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b|\b(?:at|around|about)\s+(\d{1,3})\s*(?:min|minutes)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) {
      const parts = m[1].split(':').map(Number);
      // h:mm:ss -> check minutes and seconds; mm:ss -> check seconds
      const minutes = parts.length === 3 ? parts[1] : parts[0];
      const seconds = parts.length === 3 ? parts[2] : parts[1];
      if (minutes > 59 || seconds > 59) continue;
      out.push(m[1]);
    } else {
      out.push(m[2] + ' min');
    }
  }
  return Array.from(new Set(out));
}

// IMDb Parents Guide (HTML fallback).
async function fromImdbHtml(imdbId) {
  const url = 'https://www.imdb.com/title/' + imdbId + '/parentalguide';
  const html = await get(url);
  let items = [];

  // 1) embedded JSON (plainText strings after the NUDITY category)
  const i = html.indexOf('"NUDITY"');
  if (i >= 0) {
    const chunk = html.slice(i, i + 8000);
    const re = /"plainText":"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(chunk)) !== null && items.length < 4) {
      let t;
      try { t = JSON.parse('"' + m[1] + '"'); } catch (e) { continue; }
      if (t.length > 20) items.push(t.length > 160 ? t.slice(0, 157) + '...' : t);
    }
  }

  // 2) fallback: plain text between "Sex & Nudity" and "Violence & Gore"
  let sev = '';
  if (!items.length) {
    const text = stripTags(html);
    const k = text.search(/Sex\s*&\s*Nudity/i);
    if (k >= 0) {
      let part = text.slice(k + 12, k + 2500);
      const e = part.search(/Violence\s*&\s*Gore/i);
      if (e >= 0) part = part.slice(0, e);
      part = part.trim();
      const sv = part.match(/^(None|Mild|Moderate|Severe)\b/i);
      if (sv) sev = sv[1];
      if (part.length > 20) items.push(part.length > 300 ? part.slice(0, 297) + '...' : part);
    }
  }

  if (!items.length) {
    throw new Error('page ' + html.length + ' chars, nudity marker ' + (i >= 0 ? 'yes' : 'no'));
  }
  return { source: 'IMDb', url, rating: sev || '', text: items.join(' | '), times: findTimes(items.join(' ')) };
}

// IMDb via its public GraphQL endpoint (unofficial).
async function fromImdbGraphql(imdbId) {
  const query = 'query { title(id: "' + imdbId + '") { parentsGuide { categories { ' +
    'category { id text } severity { text } ' +
    'guideItems(first: 5) { edges { node { isSpoiler text { plainText } } } } } } } }';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res, body;
  try {
    res = await fetch('https://api.graphql.imdb.com/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ query }),
      signal: ctrl.signal
    });
    body = await res.text();
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error('GraphQL HTTP ' + res.status);
  const j = JSON.parse(body);
  const cats = (((j.data || {}).title || {}).parentsGuide || {}).categories || [];
  const c = cats.find(x => x.category && x.category.id === 'NUDITY');
  if (!c) throw new Error('GraphQL: no nudity category (' + cats.length + ' categories)');
  const items = ((c.guideItems || {}).edges || [])
    .map(e => e.node)
    .filter(n => n && n.text && n.text.plainText)
    .map(n => (n.isSpoiler ? '[spoiler] ' : '') + n.text.plainText)
    .slice(0, 3)
    .map(t => (t.length > 180 ? t.slice(0, 177) + '...' : t));
  const sev = c.severity && c.severity.text ? c.severity.text : '';
  if (!items.length && !sev) throw new Error('GraphQL: nudity category empty');
  return {
    source: 'IMDb',
    url: 'https://www.imdb.com/title/' + imdbId + '/parentalguide',
    rating: sev,
    text: items.length ? items.join(' | ') : 'Severity: ' + sev,
    times: findTimes(items.join(' '))
  };
}

async function fromImdb(imdbId) {
  const errs = [];
  try { return await fromImdbGraphql(imdbId); } catch (e) { errs.push(e.message); }
  try { return await fromImdbHtml(imdbId); } catch (e) { errs.push('HTML: ' + e.message); }
  throw new Error(errs.join(' ; '));
}

// Kids-In-Mind: URL pattern /<first letter>/<slug>.htm
// Verify the folder for titles starting with a digit against the live site.
async function fromKidsInMind(title) {
  const clean = slugify(title);
  const noArticle = clean.replace(/^(the|a|an)-/, '');
  const bases = Array.from(new Set([clean, noArticle])).filter(Boolean);
  const slugs = [];
  bases.forEach(b => {
    slugs.push(b + '-parents-guide-movie-review-rating'); // current site pattern
    slugs.push(b);                                        // old pattern
  });
  const tried = [];
  for (const slug of Array.from(new Set(slugs))) {
    const folder = /^[a-z]/.test(slug) ? slug[0] : '0-9';
    const url = 'https://kids-in-mind.com/' + folder + '/' + slug + '.htm';
    try {
      const text = stripTags(await get(url));
      // stop at the next section label or at common footer text
      const m = text.match(/SEX\s*\/\s*NUDITY\s*(\d+)\s*(.*?)(?:VIOLENCE\s*\/\s*GORE|PARENTS|REVIEWED BY|$)/i);
      if (!m) { tried.push(slug + ':nomatch'); continue; }
      const desc = m[2].length > 220 ? m[2].slice(0, 217) + '...' : m[2];
      return { source: 'Kids-In-Mind', url, rating: m[1] + '/10', text: desc, times: findTimes(m[2]) };
    } catch (e) {
      tried.push(slug + ':' + e.message.replace(/ https?:\S+/, ''));
    }
  }
  throw new Error(tried.join(', '));
}

// Plugged In (Focus on the Family): /movie-reviews/<title>-<year>/
async function fromPluggedIn(title, year) {
  const clean = slugify(title);
  const slugs = year ? [clean + '-' + year, clean] : [clean];
  const tried = [];
  for (const slug of Array.from(new Set(slugs))) {
    const url = 'https://www.pluggedin.com/movie-reviews/' + slug + '/';
    try {
      const text = stripTags(await get(url));
      const m = text.match(/Sexual\s*(?:&|and)\s*Romantic\s*Content\s*(.*?)(?:Violent\s*Content|Crude\s*or\s*Profane|Drug\s*and\s*Alcohol|Other\s*Negative|$)/i);
      if (!m || m[1].length < 20) { tried.push(slug + ':nomatch'); continue; }
      const t = m[1].trim();
      return { source: 'Plugged In', url, text: t.length > 300 ? t.slice(0, 297) + '...' : t, times: findTimes(t) };
    } catch (e) {
      tried.push(slug + ':' + e.message.replace(/ https?:\S+/, ''));
    }
  }
  throw new Error(tried.join(', '));
}

// Free Google Translate endpoint (unofficial, no key). Falls back to the original text on failure.
async function toArabic(text) {
  try {
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ar&dt=t&q=' +
      encodeURIComponent(text);
    const j = JSON.parse(await get(url));
    const out = (j[0] || []).map(x => x[0]).join('');
    return out || text;
  } catch (e) {
    return text;
  }
}

// Manual scene timings kept in your own repo: timings.json
const TIMINGS_URL = 'https://raw.githubusercontent.com/ali8626/nuvio-providers/main/timings.json';

async function fromTimings(imdbId) {
  const j = JSON.parse(await get(TIMINGS_URL + '?t=' + Date.now()));
  if (!Object.prototype.hasOwnProperty.call(j, imdbId)) return null;
  const e = j[imdbId];
  if (!e || !e.scenes || !e.scenes.length) return null;
  return {
    source: 'توقيتات المشاهد',
    manual: true,
    url: 'https://github.com/ali8626/nuvio-providers/blob/main/timings.json',
    text: e.scenes.join(' | '),
    times: []
  };
}

// ---- Scenes estimated from SDH subtitles (sound cues like [moaning]) ----
const OS_URL = 'https://opensubtitles-v3.strem.io/subtitles/';
const CUE_RE = /(moan|orgasm|sensual|erotic|sexual|intimate|panting|heavy breath|breathing heavily|bed creak|bedsprings|headboard|making out|passionate)/i;

function srtTime(t) {
  const m = t.match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : 0;
}

function parseSrt(text) {
  const cues = [];
  const clean = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
  const blocks = clean.split(/\n\n+/);
  for (const b of blocks) {
    const m = b.match(/(\d+:\d+:\d+[,.]\d+)\s*-->\s*(\d+:\d+:\d+[,.]\d+)/);
    if (!m) continue;
    const body = b.slice(b.indexOf(m[0]) + m[0].length).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    cues.push({ start: srtTime(m[1]), end: srtTime(m[2]), text: body });
  }
  return cues;
}

function fmt(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
  const p = n => (n < 10 ? '0' : '') + n;
  return h ? h + ':' + p(m) + ':' + p(x) : m + ':' + p(x);
}

// sound-description cues in brackets/parentheses (a sign this is an SDH file)
function sdhCount(cues) {
  return cues.filter(c => /[\[(][^\])]{3,}[\])]/.test(c.text)).length;
}

// Groups nearby cues. Requires at least 2 strong cues in a group.
function findScenes(cues, gapSec = 90) {
  const hits = cues.filter(c => {
    const m = c.text.match(/[\[(][^\])]*[\])]/g);
    return m && m.some(x => CUE_RE.test(x));
  });
  const groups = [];
  for (const h of hits) {
    const g = groups[groups.length - 1];
    if (g && h.start - g.end <= gapSec) { g.end = Math.max(g.end, h.end); g.n++; }
    else groups.push({ start: h.start, end: h.end, n: 1 });
  }
  return groups.filter(g => g.n >= 2).slice(0, 8);
}

async function fromSubtitles(imdbId, mediaType, season, episode) {
  const id = mediaType === 'tv' ? imdbId + ':' + season + ':' + episode : imdbId;
  const listUrl = OS_URL + (mediaType === 'tv' ? 'series' : 'movie') + '/' + id + '.json';
  const list = JSON.parse(await get(listUrl));
  const subs = (list.subtitles || []).filter(x => x.url && /^(en|eng)/i.test(x.lang || ''));
  if (!subs.length) throw new Error('no English subtitles (' + (list.subtitles || []).length + ' total)');

  const files = await Promise.all(subs.slice(0, 4).map(x => get(x.url).then(parseSrt).catch(() => [])));
  let best = null, bestN = 0;
  files.forEach(f => { const n = sdhCount(f); if (n > bestN) { best = f; bestN = n; } });
  if (!best || bestN < 10) throw new Error('no SDH-style subtitle among ' + files.length + ' files');

  const scenes = findScenes(best);
  if (!scenes.length) throw new Error('SDH file found (' + bestN + ' cues) but no scene cues');
  return {
    source: 'مشاهد محتملة (من الترجمة)',
    manual: true,
    url: listUrl,
    text: scenes.map(g => fmt(g.start) + '–' + fmt(g.end)).join(' ، ') + ' | تقدير تقريبي',
    times: []
  };
}

function debugEntry(msg) {
  return [{
    name: '⚠️ دليل المحتوى - DEBUG',
    title: msg,
    url: 'https://www.imdb.com/',
    quality: 'Info',
    headers: {}
  }];
}

// imdbId, title, and year come from the caller (TMDB is no longer used).
async function getStreams(imdbId, mediaType, season, episode, title, year) {
  let step = 'start';
  try {
    step = 'validate';
    const imdb = normalizeImdbId(imdbId);
    if (!isImdbId(imdb)) return debugEntry('Invalid IMDb id: ' + imdbId);
    const type = mediaType === 'tv' ? 'tv' : 'movie';
    const displayTitle = title || imdb;

    step = 'sources';
    const jobs = [
      fromTimings(imdb).catch(() => null),
      fromSubtitles(imdb, type, season, episode).catch(e => ({ err: 'Subs: ' + e.message })),
      fromImdb(imdb).catch(e => ({ err: 'IMDb: ' + e.message }))
    ];
    if (title && type !== 'tv') {
      jobs.push(fromKidsInMind(title).catch(e => ({ err: 'KIM: ' + e.message })));
      jobs.push(fromPluggedIn(title, year).catch(e => ({ err: 'PluggedIn: ' + e.message })));
    }
    const all = await Promise.all(jobs);
    const results = all.filter(r => r && !r.err);
    const errors = all.filter(r => r && r.err).map(r => r.err);

    if (!results.length) {
      return debugEntry('Nothing found for ' + displayTitle + ' (' + imdb + ') ' + errors.join(' ; '));
    }

    results.sort((x, y) => (y.manual ? 1 : 0) - (x.manual ? 1 : 0));
    return await Promise.all(results.map(async r => {
      if (r.manual) {
        return { name: '⏱️ ' + r.source, title: r.text, url: r.url, quality: 'Info', headers: {} };
      }
      const textAr = await toArabic(r.text);
      const when = r.times.length ? ' | التوقيتات: ' + r.times.join('، ') : ' | لا توجد توقيتات دقيقة';
      const rate = r.rating ? ' [' + r.rating + ']' : '';
      return {
        name: '⚠️ دليل المحتوى - ' + r.source + rate,
        title: textAr + when,
        url: r.url, // informational only, not a playable stream
        quality: 'Info',
        headers: {}
      };
    }));
  } catch (e) {
    console.log('[advisory] ' + step + ': ' + e.message);
    return debugEntry('Failed at ' + step + ': ' + e.message);
  }
}

module.exports = { getStreams, _internal: { parseSrt, findScenes, sdhCount, fmt, findTimes, slugify, normalizeImdbId } };
