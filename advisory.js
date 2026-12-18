// advisory.js (no TMDB key needed) - Nuvio provider: content guide (scene info) shown as source entries.
// Best-effort scraping: sites change often, so every step is wrapped in try/catch.

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  return res.text();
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

// timestamps like 12:30, 1:05:10, or "at 40 minutes"
function findTimes(text) {
  const out = [];
  const re = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b|\b(?:at|around|about)\s+(\d{1,3})\s*(?:min|minutes)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) out.push(m[1] || m[2] + ' min');
  return Array.from(new Set(out));
}

function normalizeSeverity(sev) {
  const s = String(sev || '').toLowerCase();
  if (/severe|high|extreme/.test(s)) return 'Severe';
  if (/moderate|medium/.test(s)) return 'Moderate';
  if (/mild|low|light/.test(s)) return 'Mild';
  if (/none|no\b/.test(s)) return 'None';
  return sev ? String(sev).trim() : '';
}

function severityAr(sev) {
  const n = normalizeSeverity(sev);
  if (n === 'Severe') return 'شديد';
  if (n === 'Moderate') return 'متوسط';
  if (n === 'Mild') return 'خفيف';
  if (n === 'None') return 'لا يوجد';
  return n || 'غير محدد';
}

function buildOverlaySummary(categoriesMap, times) {
  const order = [
    { key: 'VIOLENCE', ar: 'العنف' },
    { key: 'NUDITY', ar: 'العري' },
    { key: 'PROFANITY', ar: 'الألفاظ النابية' }
  ];
  const parts = [];
  order.forEach(item => {
    const c = categoriesMap[item.key];
    if (c) {
      parts.push(item.ar + ': ' + severityAr(c.severity));
    }
  });
  if (times && times.length) {
    parts.push('التوقيتات: ' + times.slice(0, 4).join('، '));
  }
  return parts.join(' | ');
}

function extractSeverityFromSnippet(snippet) {
  const m = /\b(None|Mild|Moderate|Severe)\b/i.exec(String(snippet || ''));
  return m ? normalizeSeverity(m[1]) : '';
}

// Fallback when TMDB blocks the page (HTTP 403): map TMDB id -> IMDb id via Wikidata (no key).
async function tmdbInfoWikidata(tmdbId, mediaType) {
  const prop = mediaType === 'tv' ? 'P4983' : 'P4947';
  const q = 'SELECT ?imdb ?label ?date WHERE { ?i wdt:' + prop + ' "' + String(tmdbId).replace(/[^0-9]/g, '') +
    '" . ?i wdt:P345 ?imdb . OPTIONAL { ?i rdfs:label ?label FILTER(lang(?label)="en") } ' +
    'OPTIONAL { ?i wdt:P577 ?date } } LIMIT 1';
  const url = 'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q);
  const res = await fetch(url, { headers: { 'User-Agent': 'NuvioAdvisory/1.0 (personal use)', 'Accept': 'application/sparql-results+json' } });
  if (!res.ok) throw new Error('Wikidata HTTP ' + res.status);
  const j = await res.json();
  const b = (j.results && j.results.bindings && j.results.bindings[0]) || null;
  if (!b || !b.imdb) throw new Error('Wikidata: no IMDb id for TMDB ' + tmdbId);
  const year = b.date && b.date.value ? b.date.value.slice(0, 4) : '';
  return { imdbId: b.imdb.value, title: b.label ? b.label.value : '', year };
}

async function tmdbInfo(tmdbId, mediaType) {
  try {
    return await tmdbInfoPage(tmdbId, mediaType);
  } catch (e1) {
    try {
      return await tmdbInfoWikidata(tmdbId, mediaType);
    } catch (e2) {
      throw new Error(e1.message + ' ; ' + e2.message);
    }
  }
}

async function tmdbInfoPage(tmdbId, mediaType) {
  const type = mediaType === 'tv' ? 'tv' : 'movie';
  const html = await get('https://www.themoviedb.org/' + type + '/' + tmdbId + '?language=en-US');
  const t = html.match(/<title>([^<]*)<\/title>/i);
  if (!t) throw new Error('TMDB page title not found');
  const raw = t[1]
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"');
  const mm = raw.match(/^(.*?)\s*\((?:TV Series\s*)?(\d{4})\)/);
  const title = (mm ? mm[1] : raw.split(/\s[\u2014\u2013-]\s/)[0]).trim();
  const year = mm ? mm[2] : '';

  const q = title.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().replace(/ +/g, '_');
  let imdbId = null;
  if (q) {
    const j = JSON.parse(await get('https://v2.sg.media-imdb.com/suggestion/' + q[0] + '/' + q + '.json'));
    const list = (j.d || []).filter(x => x.id && x.id.indexOf('tt') === 0);
    const hit = list.find(x => year && String(x.y) === year) || list[0];
    if (hit) imdbId = hit.id;
  }
  return { imdbId, title, year };
}

// IMDb Parents Guide HTML (embedded JSON + text fallback across NUDITY, VIOLENCE, and PROFANITY)
async function fromImdbHtml(imdbId) {
  const url = 'https://www.imdb.com/title/' + imdbId + '/parentalguide';
  const html = await get(url);
  const categoriesMap = {};
  const allNotes = [];

  ['NUDITY', 'VIOLENCE', 'PROFANITY'].forEach(key => {
    const idx = html.indexOf('"' + key + '"');
    let sev = '';
    const notes = [];
    if (idx >= 0) {
      const chunk = html.slice(idx, idx + 8000);
      const sm = /"severity"\s*:\s*\{[^}]*"text"\s*:\s*"([^"]+)"/i.exec(chunk);
      if (sm) sev = normalizeSeverity(sm[1]);
      const re = /"plainText":"((?:[^"\\]|\\.)*)"/g;
      let m;
      while ((m = re.exec(chunk)) !== null && notes.length < 3) {
        const t = m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').trim();
        if (t.length > 15) {
          const shortT = t.length > 150 ? t.slice(0, 147) + '...' : t;
          notes.push(shortT);
          allNotes.push(shortT);
        }
      }
    }
    if (sev || notes.length) {
      categoriesMap[key] = { severity: sev, notes };
    }
  });

  if (!Object.keys(categoriesMap).length) {
    const plain = stripTags(html);
    const sections = [
      { key: 'NUDITY', re: /Sex\s*&\s*Nudity([\s\S]{0,1200}?)(?=Violence\s*&\s*Gore|$)/i },
      { key: 'VIOLENCE', re: /Violence\s*&\s*Gore([\s\S]{0,1200}?)(?=Profanity|Alcohol,\s*Drugs|Frightening|$)/i },
      { key: 'PROFANITY', re: /Profanity([\s\S]{0,1200}?)(?=Alcohol,\s*Drugs|Frightening|MPAA|$)/i }
    ];

    sections.forEach(sec => {
      const m = sec.re.exec(plain);
      if (!m || !m[1]) return;
      const body = m[1].trim();
      const sev = extractSeverityFromSnippet(body);
      const cleanBody = body.replace(/^(None|Mild|Moderate|Severe)\s*/i, '').trim();
      const shortNote = cleanBody.length > 150 ? cleanBody.slice(0, 147) + '...' : cleanBody;
      if (sev || shortNote) {
        categoriesMap[sec.key] = { severity: sev, notes: shortNote ? [shortNote] : [] };
        if (shortNote) allNotes.push(shortNote);
      }
    });
  }

  if (!Object.keys(categoriesMap).length) {
    throw new Error('page ' + html.length + ' chars, no parental categories found');
  }

  const times = findTimes(allNotes.join(' '));
  const overlay = buildOverlaySummary(categoriesMap, times);
  const text = allNotes.length ? allNotes.join(' | ') : overlay;
  return { source: 'IMDb', url, rating: '', overlay, text, times };
}

// IMDb via its public GraphQL endpoint across NUDITY, VIOLENCE, and PROFANITY
async function fromImdbGraphql(imdbId) {
  const query = 'query { title(id: "' + imdbId + '") { parentsGuide { categories { ' +
    'category { id text } severity { text } ' +
    'guideItems(first: 4) { edges { node { isSpoiler text { plainText } } } } } } } }';
  const res = await fetch('https://api.graphql.imdb.com/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ query })
  });
  const body = await res.text();
  if (!res.ok) throw new Error('GraphQL HTTP ' + res.status);
  const j = JSON.parse(body);
  if (j && Array.isArray(j.errors) && j.errors.length && !j.data) {
    throw new Error('GraphQL error: ' + (j.errors[0].message || 'unknown'));
  }
  const cats = (((j.data || {}).title || {}).parentsGuide || {}).categories || [];
  if (!cats.length) throw new Error('GraphQL: no categories');

  const categoriesMap = {};
  const allNotes = [];
  ['NUDITY', 'VIOLENCE', 'PROFANITY'].forEach(id => {
    const found = cats.find(x => x.category && x.category.id === id);
    if (!found) return;
    const sev = found.severity && found.severity.text ? normalizeSeverity(found.severity.text) : '';
    const notes = ((found.guideItems || {}).edges || [])
      .map(e => e.node)
      .filter(n => n && n.text && n.text.plainText)
      .map(n => (n.isSpoiler ? '[spoiler] ' : '') + n.text.plainText)
      .slice(0, 2)
      .map(t => (t.length > 150 ? t.slice(0, 147) + '...' : t));
    categoriesMap[id] = { severity: sev, notes };
    notes.forEach(item => allNotes.push(item));
  });

  if (!Object.keys(categoriesMap).length) {
    throw new Error('GraphQL: no target categories (' + cats.length + ' categories)');
  }

  const times = findTimes(allNotes.join(' '));
  const overlay = buildOverlaySummary(categoriesMap, times);
  const text = allNotes.length ? allNotes.join(' | ') : overlay;
  return {
    source: 'IMDb',
    url: 'https://www.imdb.com/title/' + imdbId + '/parentalguide',
    rating: '',
    overlay,
    text,
    times
  };
}

async function fromImdb(imdbId) {
  const errs = [];
  try { return await fromImdbGraphql(imdbId); } catch (e) { errs.push(e.message); }
  try { return await fromImdbHtml(imdbId); } catch (e) { errs.push('HTML: ' + e.message); }
  throw new Error(errs.join(' ; '));
}

// Kids-In-Mind: URL pattern /<first letter>/<slug>.htm
async function fromKidsInMind(title) {
  const clean = title.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  const noArticle = clean.replace(/^(the|a|an) /, '');
  const base = [clean.replace(/ +/g, '-'), noArticle.replace(/ +/g, '-')];
  const slugs = [];
  base.forEach(b => {
    slugs.push(b + '-parents-guide-movie-review-rating');
    slugs.push(b);
  });
  const tried = [];
  for (const slug of Array.from(new Set(slugs))) {
    const url = 'https://kids-in-mind.com/' + slug[0] + '/' + slug + '.htm';
    try {
      const text = stripTags(await get(url));
      const m = text.match(/SEX\s*\/\s*NUDITY\s*(\d{1,2})\b\s*(.*?)(?=VIOLENCE\s*\/\s*GORE|$)/i);
      if (!m) { tried.push(slug + ':nomatch'); continue; }
      const sexScore = m[1];
      const vMatch = text.match(/VIOLENCE\s*\/\s*GORE\s*(\d{1,2})\b/i);
      const pMatch = text.match(/PROFANITY\s*\/\s*LANGUAGE\s*(\d{1,2})\b|LANGUAGE\s*(\d{1,2})\b/i);
      const scores = [
        'العري: ' + sexScore + '/10',
        vMatch ? 'العنف: ' + vMatch[1] + '/10' : '',
        pMatch ? 'الألفاظ: ' + (pMatch[1] || pMatch[2]) + '/10' : ''
      ].filter(Boolean).join(' | ');
      const desc = m[2].length > 220 ? m[2].slice(0, 217) + '...' : m[2];
      return {
        source: 'Kids-In-Mind',
        url,
        rating: sexScore + '/10',
        overlay: scores,
        text: desc,
        times: findTimes(m[2])
      };
    } catch (e) { tried.push(slug + ':' + e.message.replace(/ https?:\S+/, '')); }
  }
  throw new Error(tried.join(', '));
}

// Free Google Translate endpoint (no key). Falls back to the original text on any failure.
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

function debugEntry(msg) {
  return [{
    name: '⚠️ دليل المحتوى - DEBUG',
    title: msg,
    url: 'https://www.imdb.com/',
    quality: 'Info',
    headers: {}
  }];
}

async function getStreams(tmdbId, mediaType, season, episode) {
  let step = 'start';
  try {
    step = 'tmdb-page';
    const info = await tmdbInfo(tmdbId, mediaType);
    if (!info.imdbId) return debugEntry('No IMDb id found for: ' + info.title + ' ' + info.year);

    step = 'sources';
    const jobs = [
      fromTimings(info.imdbId).catch(() => null),
      fromImdb(info.imdbId).catch(e => ({ err: 'IMDb: ' + e.message }))
    ];
    if (info.title && mediaType !== 'tv') {
      jobs.push(fromKidsInMind(info.title).catch(e => ({ err: 'KIM: ' + e.message })));
    }
    const all = await Promise.all(jobs);
    const results = all.filter(r => r && !r.err);
    const errors = all.filter(r => r && r.err).map(r => r.err);

    if (!results.length) {
      return debugEntry('Nothing found for ' + info.title + ' (' + info.imdbId + ') ' + errors.join(' ; '));
    }

    results.sort((x, y) => (y.manual ? 1 : 0) - (x.manual ? 1 : 0));
    return await Promise.all(results.map(async r => {
      if (r.manual) {
        return { name: '⏱️ ' + r.source, title: r.text, url: r.url, quality: 'Info', headers: {} };
      }
      const textAr = await toArabic(r.text);
      const when = r.times.length ? ' | التوقيتات: ' + r.times.join('، ') : '';
      const rateBadge = r.rating ? ' [' + r.rating + ']' : '';
      const summary = r.overlay ? r.overlay + ' — ' : '';
      const shortDesc = textAr ? (textAr.length > 180 ? textAr.slice(0, 177) + '...' : textAr) : '';
      return {
        name: '⚠️ إرشاد أبوي - ' + r.source + rateBadge,
        title: summary + shortDesc + when,
        overlay: r.overlay || '',
        url: r.url,
        quality: 'Info',
        headers: {}
      };
    }));
  } catch (e) {
    console.log('[advisory] ' + step + ': ' + e.message);
    return debugEntry('Failed at ' + step + ': ' + e.message);
  }
}

module.exports = { getStreams };
