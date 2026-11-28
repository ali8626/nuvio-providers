// Stremio add-on (Cloudflare Worker) built from the Nuvio providers.
// Routes:
//   /manifest.json                -> all providers together
//   /<provider>/manifest.json     -> one provider (moviesdrive | hdhub4u | vegamovies | multimovies)
//   /[<provider>/]stream/<movie|series>/<imdbId>[:season:episode].json

const PROVIDERS = [
  { id: 'moviesdrive', name: 'MoviesDrive', make: make_moviesdrive },
  { id: 'hdhub4u', name: 'HDHub4u', make: make_hdhub4u },
  { id: 'vegamovies', name: 'VegaMovies', make: make_vegamovies },
  { id: 'multimovies', name: 'Multimovies', make: make_multimovies },
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Content-Type': 'application/json; charset=utf-8'
};

function jsonResponse(obj, extra) {
  return new Response(JSON.stringify(obj), { headers: Object.assign({}, CORS, extra || {}) });
}

function manifestFor(p) {
  return {
    id: 'ali8626.' + (p ? p.id : 'providers'),
    version: '1.0.0',
    name: p ? '\u2705 ' + p.name : '\u2705 My Providers',
    description: p ? p.name + ' streams' : 'MoviesDrive, HDHub4u, VegaMovies and Multimovies streams',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
    behaviorHints: { configurable: false }
  };
}

// Cinemeta: عنوان وسنة ومعرّف TMDB انطلاقًا من معرّف IMDb
async function cinemeta(type, imdbId) {
  const r = await fetch('https://v3-cinemeta.strem.io/meta/' + type + '/' + imdbId + '.json');
  if (!r.ok) throw new Error('cinemeta HTTP ' + r.status);
  const m = (await r.json()).meta || {};
  const year = String(m.year || m.releaseInfo || '').slice(0, 4);
  return { title: m.name || '', year: year, imdbId: imdbId, tmdbId: m.moviedb_id || null };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(function (res) { setTimeout(function () { res([]); }, ms); })]);
}

async function runProvider(p, type, parsed, meta) {
  try {
    const mediaType = type === 'series' ? 'tv' : 'movie';
    const inst = p.make({ title: meta.title, year: meta.year, imdbId: meta.imdbId });
    const list = await inst.getStreams(meta.tmdbId || 0, mediaType, parsed.season, parsed.episode);
    return (list || []).filter(function (s) { return s && s.url && s.name !== 'DEBUG'; }).map(function (s) {
      const out = {
        name: p.name + (s.quality && s.quality !== 'Unknown' ? '\n' + s.quality : ''),
        title: s.title || p.name,
        url: s.url,
        behaviorHints: { notWebReady: true }
      };
      if (s.headers && Object.keys(s.headers).length) out.behaviorHints.proxyHeaders = { request: s.headers };
      return out;
    });
  } catch (e) {
    return [];
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    let path = decodeURIComponent(url.pathname);

    // بادئة اسم المزوّد (اختيارية)
    let only = null;
    const pm = path.match(/^\/(moviesdrive|hdhub4u|vegamovies|multimovies)(\/.*)$/);
    if (pm) { only = PROVIDERS.find(function (p) { return p.id === pm[1]; }); path = pm[2]; }

    if (path === '/' || path === '') {
      return new Response('Stremio add-on: add ' + url.origin + (only ? '/' + only.id : '') + '/manifest.json to Nuvio (Addons).', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (path === '/manifest.json') return jsonResponse(manifestFor(only));

    const m = path.match(/^\/stream\/(movie|series)\/(.+)\.json$/);
    if (!m) return jsonResponse({ error: 'not found' }, {});
    const type = m[1];
    const idParts = m[2].split(':');
    const imdbId = idParts[0];
    const parsed = { season: idParts[1] ? Number(idParts[1]) : null, episode: idParts[2] ? Number(idParts[2]) : null };
    if (!/^tt\d+$/.test(imdbId)) return jsonResponse({ streams: [] });

    // ذاكرة مؤقتة 10 دقائق لتخفيف الطلبات
    const cache = caches.default;
    const cacheKey = new Request(url.origin + '/__cache' + url.pathname);
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return new Response(hit.body, { headers: CORS });
    } catch (e) {}

    let meta;
    try { meta = await cinemeta(type, imdbId); } catch (e) { return jsonResponse({ streams: [] }); }
    if (!meta.title) return jsonResponse({ streams: [] });

    const selected = only ? [only] : PROVIDERS;
    const results = await Promise.all(selected.map(function (p) { return withTimeout(runProvider(p, type, parsed, meta), 25000); }));
    const streams = results.reduce(function (a, r) { return a.concat(r); }, []);
    const HIDE = [720];
    function qn(s) { const m = /(\d{3,4})/.exec(String(s.name || '') + ' ' + String(s.title || '')); return m ? parseInt(m[1], 10) : 0; }
    for (let i = streams.length - 1; i >= 0; i--) { if (HIDE.indexOf(qn(streams[i])) !== -1) streams.splice(i, 1); }
    streams.forEach(function (s, i) { s.__i = i; });
    streams.sort(function (x, y) { const d = qn(y) - qn(x); return d !== 0 ? d : x.__i - y.__i; });
    streams.forEach(function (s) { delete s.__i; });

    const body = JSON.stringify({ streams: streams });
    if (streams.length) {
      try {
        ctx.waitUntil(cache.put(cacheKey, new Response(body, { headers: Object.assign({}, CORS, { 'Cache-Control': 'max-age=600' }) })));
      } catch (e) {}
    }
    return new Response(body, { headers: CORS });
  }
};

// ---------------------------------------------------------------- MoviesDrive
function make_moviesdrive(META) {
// MoviesDrive provider for Nuvio (port of the CloudStream MoviesDriveProvider.kt)
// Status: search, page parsing, link collection and HubCloud/GDFlix extractors are ported (untested in Nuvio).
// Not ported yet: Gofile links.

var TMDB_API_KEY = ''; // اختياري: إن تركته فارغًا نستخدم aiometadata
var FALLBACK_BASE = 'https://moviesdrive.forum';
var URLS_JSON = 'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';
var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
var HOST_RE = /hubcloud|gdflix|gdlink/i;

async function getText(url) {
  var r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

function strip(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function norm(s) {
  return strip(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function qualityOf(text) {
  var m = /(\d{3,4})p/i.exec(text || '');
  return m ? m[1] + 'p' : 'Unknown';
}

var _urls = null;
async function getUrlsMap() {
  if (_urls) return _urls;
  try { _urls = JSON.parse(await getText(URLS_JSON)); } catch (e) { _urls = {}; }
  return _urls;
}

async function getBase() {
  var m = await getUrlsMap();
  if (m.moviesdrive) return String(m.moviesdrive).replace(/\/$/, '');
  return FALLBACK_BASE;
}

// بدون مفتاح TMDB: نستخدم نفس خدمة aiometadata التي تستخدمها الإضافة الأصلية
// (غير مجرَّبة: تفترض أنها تقبل المعرّف بصيغة tmdb:ID)
var AIOMETA = 'https://aiometadata.elfhosted.com/stremio/9197a4a9-2f5b-4911-845e-8704c520bdf7/meta';

async function getMeta(tmdbId, mediaType) {
  var kind = mediaType === 'tv' ? 'tv' : 'movie';
  if (TMDB_API_KEY) {
    var url = 'https://api.themoviedb.org/3/' + kind + '/' + tmdbId +
      '?api_key=' + TMDB_API_KEY + '&append_to_response=external_ids';
    var j = JSON.parse(await getText(url));
    var date = j.release_date || j.first_air_date || '';
    return {
      title: j.title || j.name || '',
      year: date.slice(0, 4),
      imdbId: (j.external_ids && j.external_ids.imdb_id) || j.imdb_id || ''
    };
  }
  // بدون مفتاح: نقرأ العنوان والسنة من صفحة TMDB العامة
  try {
    var html = await getText('https://www.themoviedb.org/' + kind + '/' + tmdbId + '?language=en-US');
    var t = /<title>\s*([^<]*?)\s*\((?:TV Series\s*)?(\d{4})/i.exec(html);
    if (t) return { title: strip(t[1]), year: t[2], imdbId: '' };
  } catch (e) {}
  // احتياطي أخير (غير مؤكد العمل)
  var stremioType = kind === 'tv' ? 'series' : 'movie';
  var res = JSON.parse(await getText(AIOMETA + '/' + stremioType + '/tmdb:' + tmdbId + '.json'));
  var m = res.meta || {};
  return {
    title: m.name || '',
    year: String(m.year || m.releaseInfo || '').slice(0, 4),
    imdbId: m.imdb_id || (/^tt\d+/.test(m.id || '') ? m.id : '')
  };
}

// البحث: نفس search.php المستخدم في الإضافة الأصلية
async function findPage(base, meta) {
  var res = JSON.parse(await getText(base + '/search.php?q=' + encodeURIComponent(meta.title) + '&page=1'));
  var nt = norm(meta.title);
  var cands = (res.hits || [])
    .map(function (h) { return h.document; })
    .filter(function (d) { return d && norm(d.post_title).indexOf(nt) !== -1; });

  var fallback = null;
  var first = null;
  for (var i = 0; i < Math.min(cands.length, 4); i++) {
    var url = base + cands[i].permalink;
    var html = await getText(url);
    if (meta.imdbId && html.indexOf(meta.imdbId) !== -1) return { url: url, html: html };
    if (!first) first = { url: url, html: html };
    if (!fallback && meta.year && String(cands[i].post_title).indexOf(meta.year) !== -1) {
      fallback = { url: url, html: html };
    }
  }
  return fallback || first;
}

// مكافئ document.select("h5 > a") مع عنوان الموسم (العنصر السابق)
function parseButtons(html) {
  var out = [];
  var heading = '';
  var re = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi;
  var m;
  while ((m = re.exec(html))) {
    if (m[1] === '5') {
      var a = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(m[2]);
      if (a) out.push({ href: a[1], text: strip(a[2]), heading: heading });
    } else {
      heading = strip(m[2]);
    }
  }
  return out.filter(function (b) { return !/zip/i.test(b.text); });
}

// صفحة الحلقات: { رقم_الحلقة: [روابط] }
function parseEpisodes(html) {
  var tokens = [];
  var re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>|>([^<]+)(?=<)/g;
  var m;
  while ((m = re.exec(html))) {
    if (m[1]) tokens.push({ link: m[1] });
    else tokens.push({ text: m[2] });
  }
  var hasMarkers = tokens.some(function (t) { return t.text && /Ep\s?\d{2}/.test(t.text); });
  var map = {};
  var ep = 1;
  var started = false;
  tokens.forEach(function (t) {
    if (t.text) {
      var em = /Ep\s?(\d{2})/.exec(t.text);
      if (em) { ep = parseInt(em[1], 10); started = true; }
    } else if (HOST_RE.test(t.link)) {
      if (hasMarkers && !started) return;
      (map[ep] = map[ep] || []).push(t.link);
      if (!hasMarkers) ep++;
    }
  });
  return map;
}

function parseHostLinks(html) {
  var out = [];
  var re = /<a\b[^>]*href=["']([^"']+)["']/gi;
  var m;
  while ((m = re.exec(html))) {
    if (HOST_RE.test(m[1])) out.push(m[1]);
  }
  return out;
}

// ===== المستخرجات: HubCloud / GDFlix =====

function baseOf(url) {
  var m = /^(https?:\/\/[^\/]+)/i.exec(url);
  return m ? m[1] : url;
}

async function latestBase(base, source) {
  try {
    if (!_urls) _urls = JSON.parse(await getText(URLS_JSON));
    if (_urls[source]) return String(_urls[source]).replace(/\/$/, '');
  } catch (e) {}
  return base;
}

function qFrom(str) {
  var m = /(\d{3,4})p/i.exec(str || '');
  if (m) return m[1] + 'p';
  var l = String(str || '').toLowerCase();
  if (l.indexOf('8k') !== -1) return '4320p';
  if (l.indexOf('4k') !== -1) return '2160p';
  if (l.indexOf('2k') !== -1) return '1440p';
  return 'Unknown';
}

function b64decode(s) {
  if (typeof atob === 'function') return atob(s);
  var c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var out = '', bits = 0, val = 0;
  s = String(s).replace(/=+$/, '');
  for (var i = 0; i < s.length; i++) {
    val = (val << 6) | c.indexOf(s.charAt(i));
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((val >> bits) & 255);
      val = val & ((1 << bits) - 1);
    }
  }
  return out;
}

function anchors(html) {
  var out = [];
  var re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html))) {
    var h = /href=["']([^"']*)["']/i.exec(m[1]);
    var c = /class=["']([^"']*)["']/i.exec(m[1]);
    out.push({ href: h ? h[1].replace(/&amp;/g, '&') : '', cls: c ? c[1] : '', text: strip(m[2]) });
  }
  return out;
}

function pixelFinal(link) {
  if (/download/i.test(link)) return link;
  return baseOf(link) + '/api/file/' + link.substring(link.lastIndexOf('/') + 1) + '?download';
}

// HEAD مع متابعة التحويلات، ونأخذ الرابط النهائي
async function finalUrl(url) {
  try {
    var r = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA } });
    return r.url || url;
  } catch (e) {
    return null;
  }
}

async function resolveHubCloud(url) {
  var base = baseOf(url);
  var source = /hubcloud/i.test(url) ? 'hubcloud' : 'vcloud';
  var latest = await latestBase(base, source);
  var newUrl = url;
  if (base !== latest) { newUrl = url.replace(base, latest); base = latest; }

  var html = await getText(newUrl);
  var link = '';
  if (newUrl.indexOf('/video/') !== -1) {
    var vm = /<div[^>]*class=["'][^"']*\bvd\b[^"']*["'][^>]*>[\s\S]*?<center>[\s\S]*?<a[^>]*href=["']([^"']+)["']/i.exec(html);
    link = vm ? vm[1] : '';
  } else if (/vcloud/i.test(newUrl)) {
    var dm = /var\s+url\s*=\s*atob\s*\(\s*atob\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\)/.exec(html);
    link = dm ? b64decode(b64decode(dm[1])) : '';
  } else {
    var um = /var url = '([^']*)'/.exec(html);
    link = um ? um[1] : '';
  }
  if (!link) return [];
  if (link.indexOf('https://') !== 0) link = base + link;

  var doc = await getText(link);
  var hm = /<div[^>]*card-header[^>]*>([\s\S]*?)<\/div>/i.exec(doc);
  var header = hm ? strip(hm[1]) : '';
  var sm = /<i[^>]*id=["']size["'][^>]*>([\s\S]*?)<\/i>/i.exec(doc);
  var size = sm ? strip(sm[1]) : '';
  var quality = qFrom(header);

  var pm = /var\s+pxl\s*=\s*["']([^"']+)["']/.exec(doc);
  var pixel = pm ? pm[1] : '';

  var btns = [];
  var h2re = /<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  var hh;
  while ((hh = h2re.exec(doc))) {
    anchors(hh[1]).forEach(function (a) {
      if (/\bbtn\b/.test(a.cls)) btns.push(a);
    });
  }

  function mk(u, server) {
    return { url: u, quality: quality, size: size, server: server || '', label: header, headers: {} };
  }

  var results = await Promise.all(btns.map(async function (b) {
    var l = b.href, t = b.text;
    try {
      if (t.indexOf('FSL Server') !== -1) return [mk(l, 'FSL Server')];
      if (t.indexOf('FSLv2') !== -1) return [mk(l, 'FSLv2 Server')];
      if (t.indexOf('Mega Server') !== -1) return [mk(l, 'Mega Server')];
      if (t.indexOf('Download File') !== -1) return [mk(l, '')];
      if (t.indexOf('BuzzServer') !== -1) {
        var r = await fetch(l + '/download', { headers: { 'User-Agent': UA, 'Referer': l } });
        var dl = r.headers.get('hx-redirect') || '';
        return dl ? [mk(baseOf(l) + dl, 'BuzzServer')] : [];
      }
      if (l.indexOf('pixeldra') !== -1) {
        return pixel ? [mk(pixelFinal(pixel), 'Pixeldrain')] : [];
      }
      if (t.indexOf('Server : 10Gbps') !== -1) {
        var f = await finalUrl(l);
        if (!f) return [];
        if (f.indexOf('link=') !== -1) f = f.substring(f.indexOf('link=') + 5);
        return [mk(f, 'Download')];
      }
      // Gofile: غير مدعوم حاليًا
    } catch (e) {}
    return [];
  }));
  return results.reduce(function (acc, r) { return acc.concat(r); }, []);
}

async function resolveGDFlix(url) {
  var base = baseOf(url);
  var latest = await latestBase(base, 'gdflix');
  var newUrl = url;
  if (base !== latest) { newUrl = url.replace(base, latest); base = latest; }

  var html = await getText(newUrl);
  var fileName = '', fileSize = '';
  var lre = /<li[^>]*list-group-item[^>]*>([\s\S]*?)<\/li>/gi;
  var lm;
  while ((lm = lre.exec(html))) {
    var tx = strip(lm[1]);
    if (!fileName && tx.indexOf('Name') !== -1 && tx.indexOf('Name : ') !== -1) fileName = tx.substring(tx.indexOf('Name : ') + 7);
    if (!fileSize && tx.indexOf('Size') !== -1 && tx.indexOf('Size : ') !== -1) fileSize = tx.substring(tx.indexOf('Size : ') + 7);
  }
  var quality = qFrom(fileName);

  function mk(u, server) {
    return { url: u, quality: quality, size: fileSize, server: server || '', label: fileName, headers: {} };
  }

  var results = await Promise.all(anchors(html).map(async function (a) {
    var t = a.text, l = a.href;
    if (!l) return [];
    try {
      if (t.indexOf('FSL V2') !== -1) return [mk(l, 'FSL V2')];
      if (t.indexOf('DIRECT DL') !== -1) return [mk(l, 'Direct')];
      if (t.indexOf('DIRECT SERVER') !== -1) return [mk(l, 'Direct')];
      if (t.indexOf('CLOUD DOWNLOAD [R2]') !== -1) return [mk(l, 'Cloud')];
      if (t.indexOf('GD Index') !== -1) {
        var out = [];
        for (var ty = 1; ty <= 2; ty++) {
          var pg = await getText(base + l + '?type=' + ty);
          anchors(pg).forEach(function (x) {
            if (/btn-success/.test(x.cls) && x.href) out.push(mk(x.href, 'CF'));
          });
        }
        return out;
      }
      if (t.indexOf('FAST CLOUD') !== -1) {
        var pg2 = await getText(base + l);
        var fm = /<div[^>]*card-body[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["']/i.exec(pg2);
        return fm ? [mk(fm[1], 'FAST CLOUD')] : [];
      }
      if (l.indexOf('pixeldra') !== -1) return [mk(pixelFinal(l), 'Pixeldrain')];
      if (t.indexOf('Instant DL') !== -1) {
        var loc = '';
        try {
          var r = await fetch(l, { headers: { 'User-Agent': UA }, redirect: 'manual' });
          loc = r.headers.get('location') || '';
        } catch (e) {}
        if (!loc) {
          var r2 = await fetch(l, { headers: { 'User-Agent': UA } });
          loc = r2.url || '';
        }
        var i = loc.indexOf('url=');
        var inst = i !== -1 ? loc.substring(i + 4) : '';
        return inst ? [mk(inst, 'Instant Download')] : [];
      }
      // GoFile: غير مدعوم حاليًا
    } catch (e) {}
    return [];
  }));
  return results.reduce(function (acc, r) { return acc.concat(r); }, []);
}

async function resolveLink(url) {
  try {
    if (/gdflix|gdlink/i.test(url)) return await resolveGDFlix(url);
    if (/hubcloud/i.test(url)) return await resolveHubCloud(url);
  } catch (e) {}
  return [];
}

// وضع التشخيص: عند الفشل يظهر سطر في قائمة السيرفرات يشرح السبب. اجعله false بعد أن يعمل المزوّد.
var DEBUG = false;

function debugStream(msg) {
  return [{ name: 'MoviesDrive DEBUG', title: msg, url: 'https://example.com/debug.mp4', quality: 'Unknown', headers: {}, provider: 'moviesdrive' }];
}

async function getStreamsRaw(tmdbId, mediaType, season, episode) {
  var step = 'start';
  function fail(m) { return DEBUG ? debugStream(m) : []; }
  try {
    step = 'base';
    var base = await getBase();
    step = 'meta (tmdb ' + tmdbId + ')';
    var meta = await getMeta(tmdbId, mediaType);
    if (!meta || !meta.title) return fail('no title from metadata');
    step = 'search "' + meta.title + '"';
    var page = await findPage(base, meta);
    if (!page) return fail('no search match for "' + meta.title + '" ' + (meta.year || '') + ' @ ' + base);
    step = 'links';

    var buttons = parseButtons(page.html);
    var links = []; // { url, label }

    if (mediaType === 'tv') {
      var s = Number(season), e = Number(episode);
      for (var i = 0; i < buttons.length; i++) {
        var b = buttons[i];
        var sm = /(?:Season |S)(\d+)/.exec(b.heading);
        if (!sm || Number(sm[1]) !== s) continue;
        var eps = parseEpisodes(await getText(b.href));
        (eps[e] || []).forEach(function (u) { links.push({ url: u, label: b.text }); });
      }
    } else {
      for (var j = 0; j < buttons.length; j++) {
        var bt = buttons[j];
        parseHostLinks(await getText(bt.href)).forEach(function (u) {
          links.push({ url: u, label: bt.text });
        });
      }
    }

    var seen = {};
    links = links.filter(function (l) {
      if (seen[l.url]) return false;
      seen[l.url] = true;
      return true;
    });

    if (!links.length) return fail('page found but no hubcloud/gdflix links (buttons=' + buttons.length + ') ' + page.url);
    step = 'resolve ' + links.length + ' links';
    var results = await Promise.all(links.map(async function (l) {
      var res = await resolveLink(l.url);
      return res.map(function (r) {
        return {
          name: 'MoviesDrive',
          title: meta.title + (r.server ? ' • ' + r.server : '') + (r.size ? ' • ' + r.size : '') + ' • ' + (r.label || l.label),
          url: r.url,
          quality: r.quality || qualityOf(l.label),
          headers: r.headers || {},
          provider: 'moviesdrive'
        };
      });
    }));

    var out = results.reduce(function (acc, r) { return acc.concat(r); }, []);
    if (!out.length) return fail('found ' + links.length + ' links but extractors returned nothing');
    return out;
  } catch (e) {
    return fail('ERR at ' + step + ': ' + (e && e.message ? e.message : e));
  }
}

// ===== ترتيب النتائج من الأعلى جودة إلى الأدنى وحذف الجودات غير المرغوبة =====
// غيّر القائمة لإخفاء جودات أخرى، مثل ['720p', '480p']. اتركها [] لعرض كل الجودات.
var HIDE_QUALITIES = ['720p'];

function qualityNum(q) {
  var m = /(\d{3,4})/.exec(String(q || ''));
  if (m) return parseInt(m[1], 10);
  if (/4k|uhd/i.test(String(q))) return 2160;
  return 0;
}

function finalizeStreams(list) {
  list = list || [];
  var real = list.filter(function (s) { return !(s && /DEBUG/.test(String(s.name || ''))); });
  var debug = list.filter(function (s) { return s && /DEBUG/.test(String(s.name || '')); });
  real = real.filter(function (s) {
    var q = qualityNum(s.quality) || qualityNum(s.title);
    return HIDE_QUALITIES.map(qualityNum).indexOf(q) === -1;
  });
  var idx = {};
  real.forEach(function (s, i) { idx[i] = s; s.__i = i; });
  real.sort(function (a, b) {
    var d = (qualityNum(b.quality) || qualityNum(b.title)) - (qualityNum(a.quality) || qualityNum(a.title));
    return d !== 0 ? d : a.__i - b.__i;
  });
  real.forEach(function (s) { delete s.__i; });
  return real.concat(debug);
}

async function getStreams(tmdbId, mediaType, season, episode) {
  return finalizeStreams(await getStreamsRaw(tmdbId, mediaType, season, episode));
}



  // ننتقل من TMDB إلى بيانات Cinemeta التي وصلتنا
  getMeta = async function () { return META; };
  return { getStreams: getStreams };
}

// ---------------------------------------------------------------- HDHub4u
function make_hdhub4u(META) {
// HDhub4u provider for Nuvio (port of invokeHdhub4u from CineStreamExtractors.kt)
// Status: search (pingora), page parsing, redirect decoding, HubCloud/V-Cloud and GDFlix extractors ported (untested in Nuvio).
// Not ported yet: Hubdrive, fastdlserver, Gofile and other hosts (shown in the DEBUG line when they are the only ones found).

var TMDB_API_KEY = ''; // اختياري: إن تركته فارغًا نستخدم aiometadata
var FALLBACK_BASE = 'https://new11.hdhub4u.cl';
var DOMAINS_URL = 'https://cdn.jsdelivr.net/gh/phisher98/TVVVV@main/domains.json';
var SEARCH_API = 'https://search.pingora.fyi/collections/post/documents/search';
var URLS_JSON = 'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';
var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function getText(url) {
  var r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(url).replace(/^https?:\/\//, '').slice(0, 60));
  return r.text();
}

function strip(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function norm(s) {
  return strip(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function qualityOf(text) {
  var m = /(\d{3,4})p/i.exec(text || '');
  return m ? m[1] + 'p' : 'Unknown';
}

var _urls = null;
async function getUrlsMap() {
  if (_urls) return _urls;
  try { _urls = JSON.parse(await getText(URLS_JSON)); } catch (e) { _urls = {}; }
  return _urls;
}

// النطاق الحالي: قائمة نطاقات phisher98 أولًا، ثم urls.json، ثم الافتراضي
async function getBase() {
  try {
    var d = JSON.parse(await getText(DOMAINS_URL));
    if (d && d.HDHUB4u) return String(d.HDHUB4u).replace(/\/$/, '');
  } catch (e) {}
  var m = await getUrlsMap();
  if (m.hdhub4u) return String(m.hdhub4u).replace(/\/$/, '');
  return FALLBACK_BASE;
}

// بدون مفتاح TMDB: نستخدم نفس خدمة aiometadata التي تستخدمها الإضافة الأصلية
// (غير مجرَّبة: تفترض أنها تقبل المعرّف بصيغة tmdb:ID)
var AIOMETA = 'https://aiometadata.elfhosted.com/stremio/9197a4a9-2f5b-4911-845e-8704c520bdf7/meta';

async function getMeta(tmdbId, mediaType) {
  var kind = mediaType === 'tv' ? 'tv' : 'movie';
  if (TMDB_API_KEY) {
    var url = 'https://api.themoviedb.org/3/' + kind + '/' + tmdbId +
      '?api_key=' + TMDB_API_KEY + '&append_to_response=external_ids';
    var j = JSON.parse(await getText(url));
    var date = j.release_date || j.first_air_date || '';
    return {
      title: j.title || j.name || '',
      year: date.slice(0, 4),
      imdbId: (j.external_ids && j.external_ids.imdb_id) || j.imdb_id || ''
    };
  }
  // بدون مفتاح: نقرأ العنوان والسنة من صفحة TMDB العامة
  try {
    var html = await getText('https://www.themoviedb.org/' + kind + '/' + tmdbId + '?language=en-US');
    var t = /<title>\s*([^<]*?)\s*\((?:TV Series\s*)?(\d{4})/i.exec(html);
    if (t) return { title: strip(t[1]), year: t[2], imdbId: '' };
  } catch (e) {}
  // احتياطي أخير (غير مؤكد العمل)
  var stremioType = kind === 'tv' ? 'series' : 'movie';
  var res = JSON.parse(await getText(AIOMETA + '/' + stremioType + '/tmdb:' + tmdbId + '.json'));
  var m = res.meta || {};
  return {
    title: m.name || '',
    year: String(m.year || m.releaseInfo || '').slice(0, 4),
    imdbId: m.imdb_id || (/^tt\d+/.test(m.id || '') ? m.id : '')
  };
}

// ===== المستخرجات: HubCloud / GDFlix =====

function baseOf(url) {
  var m = /^(https?:\/\/[^\/]+)/i.exec(url);
  return m ? m[1] : url;
}

async function latestBase(base, source) {
  try {
    if (!_urls) _urls = JSON.parse(await getText(URLS_JSON));
    if (_urls[source]) return String(_urls[source]).replace(/\/$/, '');
  } catch (e) {}
  return base;
}

function qFrom(str) {
  var m = /(\d{3,4})p/i.exec(str || '');
  if (m) return m[1] + 'p';
  var l = String(str || '').toLowerCase();
  if (l.indexOf('8k') !== -1) return '4320p';
  if (l.indexOf('4k') !== -1) return '2160p';
  if (l.indexOf('2k') !== -1) return '1440p';
  return 'Unknown';
}

function b64decode(s) {
  if (typeof atob === 'function') return atob(s);
  var c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var out = '', bits = 0, val = 0;
  s = String(s).replace(/=+$/, '');
  for (var i = 0; i < s.length; i++) {
    val = (val << 6) | c.indexOf(s.charAt(i));
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((val >> bits) & 255);
      val = val & ((1 << bits) - 1);
    }
  }
  return out;
}

function anchors(html) {
  var out = [];
  var re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html))) {
    var h = /href=["']([^"']*)["']/i.exec(m[1]);
    var c = /class=["']([^"']*)["']/i.exec(m[1]);
    out.push({ href: h ? h[1].replace(/&amp;/g, '&') : '', cls: c ? c[1] : '', text: strip(m[2]) });
  }
  return out;
}

function pixelFinal(link) {
  if (/download/i.test(link)) return link;
  return baseOf(link) + '/api/file/' + link.substring(link.lastIndexOf('/') + 1) + '?download';
}

// HEAD مع متابعة التحويلات، ونأخذ الرابط النهائي
async function finalUrl(url) {
  try {
    var r = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA } });
    return r.url || url;
  } catch (e) {
    return null;
  }
}

async function resolveHubCloud(url) {
  var base = baseOf(url);
  var source = /hubcloud/i.test(url) ? 'hubcloud' : 'vcloud';
  var latest = await latestBase(base, source);
  var newUrl = url;
  if (base !== latest) { newUrl = url.replace(base, latest); base = latest; }

  var html = await getText(newUrl);
  var link = '';
  if (newUrl.indexOf('/video/') !== -1) {
    var vm = /<div[^>]*class=["'][^"']*\bvd\b[^"']*["'][^>]*>[\s\S]*?<center>[\s\S]*?<a[^>]*href=["']([^"']+)["']/i.exec(html);
    link = vm ? vm[1] : '';
  } else if (/vcloud/i.test(newUrl)) {
    var dm = /var\s+url\s*=\s*atob\s*\(\s*atob\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\)/.exec(html);
    link = dm ? b64decode(b64decode(dm[1])) : '';
  } else {
    var um = /var url = '([^']*)'/.exec(html);
    link = um ? um[1] : '';
  }
  if (!link) return [];
  if (link.indexOf('https://') !== 0) link = base + link;

  var doc = await getText(link);
  var hm = /<div[^>]*card-header[^>]*>([\s\S]*?)<\/div>/i.exec(doc);
  var header = hm ? strip(hm[1]) : '';
  var sm = /<i[^>]*id=["']size["'][^>]*>([\s\S]*?)<\/i>/i.exec(doc);
  var size = sm ? strip(sm[1]) : '';
  var quality = qFrom(header);

  var pm = /var\s+pxl\s*=\s*["']([^"']+)["']/.exec(doc);
  var pixel = pm ? pm[1] : '';

  var btns = [];
  var h2re = /<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  var hh;
  while ((hh = h2re.exec(doc))) {
    anchors(hh[1]).forEach(function (a) {
      if (/\bbtn\b/.test(a.cls)) btns.push(a);
    });
  }

  function mk(u, server) {
    return { url: u, quality: quality, size: size, server: server || '', label: header, headers: {} };
  }

  var results = await Promise.all(btns.map(async function (b) {
    var l = b.href, t = b.text;
    try {
      if (t.indexOf('FSL Server') !== -1) return [mk(l, 'FSL Server')];
      if (t.indexOf('FSLv2') !== -1) return [mk(l, 'FSLv2 Server')];
      if (t.indexOf('Mega Server') !== -1) return [mk(l, 'Mega Server')];
      if (t.indexOf('Download File') !== -1) return [mk(l, '')];
      if (t.indexOf('BuzzServer') !== -1) {
        var r = await fetch(l + '/download', { headers: { 'User-Agent': UA, 'Referer': l } });
        var dl = r.headers.get('hx-redirect') || '';
        return dl ? [mk(baseOf(l) + dl, 'BuzzServer')] : [];
      }
      if (l.indexOf('pixeldra') !== -1) {
        return pixel ? [mk(pixelFinal(pixel), 'Pixeldrain')] : [];
      }
      if (t.indexOf('Server : 10Gbps') !== -1) {
        var f = await finalUrl(l);
        if (!f) return [];
        if (f.indexOf('link=') !== -1) f = f.substring(f.indexOf('link=') + 5);
        return [mk(f, 'Download')];
      }
      // Gofile: غير مدعوم حاليًا
    } catch (e) {}
    return [];
  }));
  return results.reduce(function (acc, r) { return acc.concat(r); }, []);
}

async function resolveGDFlix(url) {
  var base = baseOf(url);
  var latest = await latestBase(base, 'gdflix');
  var newUrl = url;
  if (base !== latest) { newUrl = url.replace(base, latest); base = latest; }

  var html = await getText(newUrl);
  var fileName = '', fileSize = '';
  var lre = /<li[^>]*list-group-item[^>]*>([\s\S]*?)<\/li>/gi;
  var lm;
  while ((lm = lre.exec(html))) {
    var tx = strip(lm[1]);
    if (!fileName && tx.indexOf('Name') !== -1 && tx.indexOf('Name : ') !== -1) fileName = tx.substring(tx.indexOf('Name : ') + 7);
    if (!fileSize && tx.indexOf('Size') !== -1 && tx.indexOf('Size : ') !== -1) fileSize = tx.substring(tx.indexOf('Size : ') + 7);
  }
  var quality = qFrom(fileName);

  function mk(u, server) {
    return { url: u, quality: quality, size: fileSize, server: server || '', label: fileName, headers: {} };
  }

  var results = await Promise.all(anchors(html).map(async function (a) {
    var t = a.text, l = a.href;
    if (!l) return [];
    try {
      if (t.indexOf('FSL V2') !== -1) return [mk(l, 'FSL V2')];
      if (t.indexOf('DIRECT DL') !== -1) return [mk(l, 'Direct')];
      if (t.indexOf('DIRECT SERVER') !== -1) return [mk(l, 'Direct')];
      if (t.indexOf('CLOUD DOWNLOAD [R2]') !== -1) return [mk(l, 'Cloud')];
      if (t.indexOf('GD Index') !== -1) {
        var out = [];
        for (var ty = 1; ty <= 2; ty++) {
          var pg = await getText(base + l + '?type=' + ty);
          anchors(pg).forEach(function (x) {
            if (/btn-success/.test(x.cls) && x.href) out.push(mk(x.href, 'CF'));
          });
        }
        return out;
      }
      if (t.indexOf('FAST CLOUD') !== -1) {
        var pg2 = await getText(base + l);
        var fm = /<div[^>]*card-body[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["']/i.exec(pg2);
        return fm ? [mk(fm[1], 'FAST CLOUD')] : [];
      }
      if (l.indexOf('pixeldra') !== -1) return [mk(pixelFinal(l), 'Pixeldrain')];
      if (t.indexOf('Instant DL') !== -1) {
        var loc = '';
        try {
          var r = await fetch(l, { headers: { 'User-Agent': UA }, redirect: 'manual' });
          loc = r.headers.get('location') || '';
        } catch (e) {}
        if (!loc) {
          var r2 = await fetch(l, { headers: { 'User-Agent': UA } });
          loc = r2.url || '';
        }
        var i = loc.indexOf('url=');
        var inst = i !== -1 ? loc.substring(i + 4) : '';
        return inst ? [mk(inst, 'Instant Download')] : [];
      }
      // GoFile: غير مدعوم حاليًا
    } catch (e) {}
    return [];
  }));
  return results.reduce(function (acc, r) { return acc.concat(r); }, []);
}

async function resolveLink(url) {
  try {
    if (/gdflix|gdlink/i.test(url)) return await resolveGDFlix(url);
    if (/hubcloud|vcloud/i.test(url)) return await resolveHubCloud(url);
    if (/hubdrive/i.test(url)) return await resolveHubdrive(url);
  } catch (e) { _dbg.push(hostOf(url) + ': ' + (e && e.message ? e.message : e)); }
  return [];
}

var _dbg = [];

// Hubdrive: صفحة فيها زر btn-success1 يقود إلى HubCloud (كما في مزوّد SA7ANI)
async function resolveHubdrive(url) {
  var r = await fetch(url, { headers: { 'User-Agent': UA, 'Referer': hostOfBase(url) + '/' } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(url).replace(/^https?:\/\//, '').slice(0, 40));
  var html = await r.text();
  var a = anchors(html).filter(function (x) { return /btn-success1|btn-primary/.test(x.cls) && x.href && /^https?:/.test(x.href); })[0];
  if (!a) { _dbg.push(hostOfBase(url).replace(/^https?:\/\//, '') + ': no button in hubdrive page'); return []; }
  if (/hubdrive/i.test(a.href)) return [];
  return resolveLink(a.href);
}

function hostOfBase(u) {
  var m = /^(https?:\/\/[^\/]+)/i.exec(u);
  return m ? m[1] : u;
}

// ===== HDhub4u =====
function absUrl(base, u) {
  if (/^https?:\/\//i.test(u)) return u;
  return base + (u.charAt(0) === '/' ? '' : '/') + u;
}

function rot13(str) {
  return String(str).replace(/[a-zA-Z]/g, function (c) {
    var b = c <= 'Z' ? 65 : 97;
    return String.fromCharCode((c.charCodeAt(0) - b + 13) % 26 + b);
  });
}

function b64encode(str) {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  str = String(str);
  var out = '';
  for (var i = 0; i < str.length; i += 3) {
    var a = str.charCodeAt(i), b = str.charCodeAt(i + 1), c = str.charCodeAt(i + 2);
    var n = (a << 16) | ((isNaN(b) ? 0 : b) << 8) | (isNaN(c) ? 0 : c);
    out += chars.charAt((n >> 18) & 63) + chars.charAt((n >> 12) & 63) +
      (isNaN(b) ? '=' : chars.charAt((n >> 6) & 63)) +
      (isNaN(c) ? '=' : chars.charAt(n & 63));
  }
  return out;
}

// getRedirectLinks من Utils.kt: روابط وسيطة (greenmountmotors / hubcdn)
async function getRedirectLinks(url) {
  try {
    var doc = await getText(url);
    var re = /s\('o','([A-Za-z0-9+\/=]+)'|ck\('_wp_http_\d+','([^']+)'/g;
    var parts = [];
    var m;
    while ((m = re.exec(doc))) parts.push(m[1] || m[2]);
    var combined = parts.join('');
    if (!combined) return '';
    var obj = JSON.parse(b64decode(rot13(b64decode(b64decode(combined)))));
    var encodedUrl = b64decode(obj.o || '').trim();
    var data = b64encode(obj.data || '').trim();
    var wp = String(obj.blog_url || '').trim();
    var direct = '';
    if (wp && data) {
      try { direct = strip(await getText(wp + '?re=' + data)).trim(); } catch (e) {}
    }
    return encodedUrl || direct;
  } catch (e) { return ''; }
}

async function searchPosts(base, query) {
  var url = SEARCH_API + '?q=' + encodeURIComponent(query) +
    '&query_by=' + encodeURIComponent('post_title,category,stars,director,imdb_id') +
    '&query_by_weights=' + encodeURIComponent('4,2,2,2,4') +
    '&sort_by=' + encodeURIComponent('sort_by_date:desc') +
    '&limit=15&highlight_fields=none&use_cache=true&page=1';
  var r = await fetch(url, { headers: { 'User-Agent': UA, 'Referer': base + '/' } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' search.pingora.fyi');
  var j = JSON.parse(await r.text());
  return (j.hits || []).map(function (h) { return h.document; }).filter(function (d) { return d && d.permalink; });
}

function pageUrl(base, permalink) {
  var path = String(permalink).replace(/^https?:\/\/[^\/]+/i, '').replace(/^\//, '');
  return base + '/' + path;
}

var BAD_LINK = /whatsapp\.com|telegram|t\.me\/|catimages|imdb\.com|themoviedb|youtube|youtu\.be|facebook|twitter|instagram|google\./i;
var KNOWN_HOST = /hubdrive|hubcloud|hubcdn|gdflix|gdlink|vcloud|greenmountmotors|fastdlserver|pixeldrain|gofile/i;

// a[data-wpel-link=external]
function extLinks(html) {
  var out = [];
  var re = /<a\b([^>]*)>/gi;
  var m;
  while ((m = re.exec(html))) {
    var h = /href\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (!h) continue;
    var isExt = /data-wpel-link\s*=\s*["']external["']/i.test(m[1]);
    if ((isExt || KNOWN_HOST.test(h[1])) && !BAD_LINK.test(h[1])) out.push(h[1].replace(/&amp;/g, '&'));
  }
  return out;
}

function movieLinks(html) {
  var blocks = [];
  var re = /<div[^>]*class=["'][^"']*\bmod\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi;
  var m;
  while ((m = re.exec(html))) blocks.push(m[1]);
  var inMod = extLinks(blocks.join('\n'));
  return inMod.length ? inMod : extLinks(html);
}

function pageTitle(html) {
  var h = /<h[12][^>]*class=["'][^"']*(?:page-title|kno-ecr-pt)[^"']*["'][^>]*>([\s\S]*?)<\/h[12]>/i.exec(html);
  var t = /<title>([\s\S]*?)<\/title>/i.exec(html);
  return strip((h ? h[1] : '') + ' ' + (t ? t[1] : ''));
}

function episodeLinks(html, ep) {
  var epRe = new RegExp('\\bEPiSODE\\s*0*' + ep + '\\b', 'i');
  var anyEp = /\bEPiSODE\s*\d+\b/i;
  var blockRe = /<(h3|h4|h5|p)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  var m, found = null, headerEnd = 0;
  while ((m = blockRe.exec(html))) {
    if (epRe.test(strip(m[2]))) { found = m[0]; headerEnd = blockRe.lastIndex; break; }
  }
  if (!found) return [];
  var rest = html.substring(headerEnd);
  var cut = rest.length;
  var hr = rest.search(/<hr\b/i);
  if (hr >= 0) cut = hr;
  var br = /<(h3|h4|h5|p)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  var b;
  while ((b = br.exec(rest))) {
    if (b.index >= cut) break;
    if (anyEp.test(strip(b[2]))) { cut = b.index; break; }
  }
  return extLinks(found + rest.substring(0, cut));
}

function hostOf(u) {
  var m = /^https?:\/\/([^\/]+)/i.exec(u);
  return m ? m[1] : '?';
}

// وضع التشخيص: عند الفشل يظهر سطر في قائمة السيرفرات يشرح السبب. اجعله false بعد أن يعمل المزوّد.
var DEBUG = false;

function debugStream(msg) {
  return [{ name: 'HDhub4u DEBUG', title: msg, url: 'https://example.com/debug.mp4', quality: 'Unknown', headers: {}, provider: 'hdhub4u' }];
}

async function getStreamsRaw(tmdbId, mediaType, season, episode) {
  var step = 'start';
  _dbg = [];
  function fail(m) { return DEBUG ? debugStream(m) : []; }
  try {
    step = 'base';
    var base = await getBase();
    step = 'meta (tmdb ' + tmdbId + ')';
    var meta = await getMeta(tmdbId, mediaType);
    if (!meta || !meta.title) return fail('no title from metadata');
    step = 'search "' + meta.title + '"';
    var hits = await searchPosts(base, meta.imdbId || meta.title);
    if (!hits.length && meta.imdbId) hits = await searchPosts(base, meta.title);
    var nt = norm(meta.title);
    var cands = hits.filter(function (d) {
      return (meta.imdbId && d.imdb_id === meta.imdbId) || norm(d.post_title).indexOf(nt) !== -1;
    });
    if (!cands.length) return fail('no match "' + meta.title + '" ' + (meta.year || '') + ' @ ' + base + ' (hits=' + hits.length + ')');

    var isTv = mediaType === 'tv';
    if (!isTv && meta.year) {
      var withYear = cands.filter(function (d) { return String(d.post_title).indexOf(meta.year) !== -1; });
      if (withYear.length) cands = withYear;
    }
    cands = cands.slice(0, isTv ? 6 : 2);

    step = 'pages';
    var s = Number(season), e = Number(episode);
    var seasonRe = new RegExp('(?:Season\\s*0*|S0*)' + s + '\\b', 'i');
    var links = [];
    await Promise.all(cands.map(async function (d) {
      try {
        var html = await getText(pageUrl(base, d.permalink));
        if (!isTv) {
          movieLinks(html).forEach(function (u) { links.push(u); });
        } else if (seasonRe.test(pageTitle(html))) {
          episodeLinks(html, e).forEach(function (u) { links.push(u); });
        }
      } catch (err) {}
    }));

    var seen = {};
    links = links.filter(function (u) {
      if (seen[u]) return false;
      seen[u] = true;
      return true;
    });
    if (!links.length) return fail('page found but no download links (candidates=' + cands.length + ')');

    step = 'resolve ' + links.length + ' links';
    var hosts = {};
    var results = await Promise.all(links.map(async function (u) {
      var target = u;
      if (/greenmountmotors|hubcdn/i.test(u)) target = await getRedirectLinks(u);
      if (!target) return [];
      var h = hostOf(target);
      hosts[h] = (hosts[h] || 0) + 1;
      var res = await resolveLink(target);
      return res.map(function (r) {
        return {
          name: 'HDhub4u',
          title: meta.title + (r.server ? ' • ' + r.server : '') + (r.size ? ' • ' + r.size : '') + (r.label ? ' • ' + r.label : ''),
          url: r.url,
          quality: r.quality || 'Unknown',
          headers: r.headers || {},
          provider: 'hdhub4u'
        };
      });
    }));

    var out = results.reduce(function (acc, r) { return acc.concat(r); }, []);
    if (!out.length) {
      var hs = Object.keys(hosts).map(function (k) { return k + ' x' + hosts[k]; }).join(', ');
      return fail('found ' + links.length + ' links, none playable. hosts: ' + (hs || 'none') + (_dbg.length ? ' | ' + _dbg.slice(0, 3).join(' | ') : ''));
    }
    return out;
  } catch (err2) {
    return fail('ERR at ' + step + ': ' + (err2 && err2.message ? err2.message : err2));
  }
}

// ===== ترتيب النتائج من الأعلى جودة إلى الأدنى وحذف الجودات غير المرغوبة =====
// غيّر القائمة لإخفاء جودات أخرى، مثل ['720p', '480p']. اتركها [] لعرض كل الجودات.
var HIDE_QUALITIES = ['720p'];

function qualityNum(q) {
  var m = /(\d{3,4})/.exec(String(q || ''));
  if (m) return parseInt(m[1], 10);
  if (/4k|uhd/i.test(String(q))) return 2160;
  return 0;
}

function finalizeStreams(list) {
  list = list || [];
  var real = list.filter(function (s) { return !(s && /DEBUG/.test(String(s.name || ''))); });
  var debug = list.filter(function (s) { return s && /DEBUG/.test(String(s.name || '')); });
  real = real.filter(function (s) {
    var q = qualityNum(s.quality) || qualityNum(s.title);
    return HIDE_QUALITIES.map(qualityNum).indexOf(q) === -1;
  });
  var idx = {};
  real.forEach(function (s, i) { idx[i] = s; s.__i = i; });
  real.sort(function (a, b) {
    var d = (qualityNum(b.quality) || qualityNum(b.title)) - (qualityNum(a.quality) || qualityNum(a.title));
    return d !== 0 ? d : a.__i - b.__i;
  });
  real.forEach(function (s) { delete s.__i; });
  return real.concat(debug);
}

async function getStreams(tmdbId, mediaType, season, episode) {
  return finalizeStreams(await getStreamsRaw(tmdbId, mediaType, season, episode));
}



  // ننتقل من TMDB إلى بيانات Cinemeta التي وصلتنا
  getMeta = async function () { return META; };
  return { getStreams: getStreams };
}

// ---------------------------------------------------------------- VegaMovies
function make_vegamovies(META) {
// VegaMovies provider for Nuvio (port of VegaMoviesSite from the justplay CloudStream plugin)
// Status: search, post parsing, nexdrive pages and the V-Cloud / HubCloud / FastDL / Filepress / GoFile / GPDL / VegaDrive resolvers ported (untested in Nuvio).
// Not ported: PlayNet.alive() link probing and the internal label builder.

var TMDB_API_KEY = ''; // اختياري: إن تركته فارغًا نستخدم aiometadata
var FALLBACK_BASE = '';
var SEARCH_API = 'https://search.pingora.fyi/collections/post/documents/search';
var URLS_JSON = 'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';
var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function getText(url) {
  var r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(url).replace(/^https?:\/\//, '').slice(0, 60));
  return r.text();
}

function strip(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function norm(s) {
  return strip(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function qualityOf(text) {
  var m = /(\d{3,4})p/i.exec(text || '');
  return m ? m[1] + 'p' : 'Unknown';
}

var _urls = null;
async function getUrlsMap() {
  if (_urls) return _urls;
  try { _urls = JSON.parse(await getText(URLS_JSON)); } catch (e) { _urls = {}; }
  return _urls;
}

// النطاق الحالي: قائمة نطاقات phisher98 أولًا، ثم urls.json، ثم الافتراضي
async function getBase() {
  try {
    var d = JSON.parse(await getText(DOMAINS_URL));
    if (d && d.HDHUB4u) return String(d.HDHUB4u).replace(/\/$/, '');
  } catch (e) {}
  var m = await getUrlsMap();
  if (m.hdhub4u) return String(m.hdhub4u).replace(/\/$/, '');
  return FALLBACK_BASE;
}

// بدون مفتاح TMDB: نستخدم نفس خدمة aiometadata التي تستخدمها الإضافة الأصلية
// (غير مجرَّبة: تفترض أنها تقبل المعرّف بصيغة tmdb:ID)
var AIOMETA = 'https://aiometadata.elfhosted.com/stremio/9197a4a9-2f5b-4911-845e-8704c520bdf7/meta';

async function getMeta(tmdbId, mediaType) {
  var kind = mediaType === 'tv' ? 'tv' : 'movie';
  if (TMDB_API_KEY) {
    var url = 'https://api.themoviedb.org/3/' + kind + '/' + tmdbId +
      '?api_key=' + TMDB_API_KEY + '&append_to_response=external_ids';
    var j = JSON.parse(await getText(url));
    var date = j.release_date || j.first_air_date || '';
    return {
      title: j.title || j.name || '',
      year: date.slice(0, 4),
      imdbId: (j.external_ids && j.external_ids.imdb_id) || j.imdb_id || ''
    };
  }
  // بدون مفتاح: نقرأ العنوان والسنة من صفحة TMDB العامة
  try {
    var html = await getText('https://www.themoviedb.org/' + kind + '/' + tmdbId + '?language=en-US');
    var t = /<title>\s*([^<]*?)\s*\((?:TV Series\s*)?(\d{4})/i.exec(html);
    if (t) return { title: strip(t[1]), year: t[2], imdbId: '' };
  } catch (e) {}
  // احتياطي أخير (غير مؤكد العمل)
  var stremioType = kind === 'tv' ? 'series' : 'movie';
  var res = JSON.parse(await getText(AIOMETA + '/' + stremioType + '/tmdb:' + tmdbId + '.json'));
  var m = res.meta || {};
  return {
    title: m.name || '',
    year: String(m.year || m.releaseInfo || '').slice(0, 4),
    imdbId: m.imdb_id || (/^tt\d+/.test(m.id || '') ? m.id : '')
  };
}

// ===== VegaMovies =====
var DOMAINS = ['https://vegamovies.lease', 'https://rogmovies.autos', 'https://rogmovies.im'];
var UA_V = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var NEXDRIVE = 'https://nexdrive.beer/';
var DEAD_HOSTS = /megaup|viking|vik1ng|telegram|t\.me/i;
var JUNK = /vglist|t\.me|telegram|imdb\.com|google\.com\/search|whatsapp|share|facebook|twitter|pinterest|report|hubcloud\.(foo|cx)|\/admin|login|signup|\bidm\b|\bida\b|category|\/tag\/|\/author\/|\/page\//i;
var BUTTON_HOSTS = /nexdrive|vcloud|vegadrive|fastdl|filebee|filepress|fpgo|gofile|hubcloud|pixeldrain|gpdl|\.r2\.dev|\.r2\.cloudflarestorage\.com|buzzserver|10gbps/i;
var QUALITY_RE = /\b(480p|720p|1080p|2160p|4K|60FPS)\b/i;
var _dbg = [];
var _pageCache = {};

function pause(ms) {
  return new Promise(function (res) {
    if (typeof setTimeout === 'function') setTimeout(res, ms); else res();
  });
}

function bh(referer, extra) {
  var h = { 'User-Agent': UA_V, 'Accept': 'text/html,application/json,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' };
  if (referer) h['Referer'] = referer;
  if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
  return h;
}

// يرجع { ok, status, text, url } ولا يرمي خطأ HTTP
async function hget(url, referer, extra) {
  var r = await fetch(url, { headers: bh(referer, extra) });
  var text = '';
  try { text = await r.text(); } catch (e) {}
  return { ok: r.ok, status: r.status, text: text, url: r.url || url, headers: r.headers };
}

async function hpostJson(url, body, referer, extra) {
  var h = bh(referer, extra);
  h['Content-Type'] = 'application/json';
  h['Accept'] = 'application/json';
  var r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
  var text = '';
  try { text = await r.text(); } catch (e) {}
  return { ok: r.ok, status: r.status, text: text };
}

function hostOf(u) {
  var m = /^https?:\/\/([^\/]+)/i.exec(u);
  return m ? m[1].toLowerCase() : '';
}

function baseOfUrl(u) {
  var m = /^(https?:\/\/[^\/]+)/i.exec(u);
  return m ? m[1] : '';
}

function absUrl(base, u) {
  if (/^https?:\/\//i.test(u)) return u;
  base = String(base).replace(/\/+$/, '');
  return base + (u.charAt(0) === '/' ? '' : '/') + u;
}

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function b64d(str) {
  str = String(str).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+\/]/g, '');
  var out = '';
  for (var i = 0; i < str.length; i += 4) {
    var a = B64.indexOf(str.charAt(i)), b = B64.indexOf(str.charAt(i + 1));
    var c = str.charAt(i + 2) ? B64.indexOf(str.charAt(i + 2)) : -1;
    var d = str.charAt(i + 3) ? B64.indexOf(str.charAt(i + 3)) : -1;
    var n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    out += String.fromCharCode((n >> 16) & 255);
    if (c >= 0) out += String.fromCharCode((n >> 8) & 255);
    if (d >= 0) out += String.fromCharCode(n & 255);
  }
  return out;
}

function b64e(str) {
  str = String(str);
  var out = '';
  for (var i = 0; i < str.length; i += 3) {
    var a = str.charCodeAt(i), b = str.charCodeAt(i + 1), c = str.charCodeAt(i + 2);
    var n = (a << 16) | ((isNaN(b) ? 0 : b) << 8) | (isNaN(c) ? 0 : c);
    out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63) +
      (isNaN(b) ? '=' : B64.charAt((n >> 6) & 63)) + (isNaN(c) ? '=' : B64.charAt(n & 63));
  }
  return out;
}

function safeDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }

// ---------- الروابط والعناوين ----------
function isServerLink(href) {
  if (DEAD_HOSTS.test(href)) return false;
  return /^https?:/i.test(href) && BUTTON_HOSTS.test(href);
}

// عناصر h1..h5 والروابط بالترتيب
function tokenize(html) {
  var toks = [];
  var re = /<(h[1-5])\b[^>]*>([\s\S]*?)<\/\1>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html))) {
    if (m[1]) toks.push({ t: 'h', tag: m[1].toLowerCase(), text: strip(m[2]) });
    else {
      var h = /href\s*=\s*["']([^"']+)["']/i.exec(m[3]);
      if (h) toks.push({ t: 'a', href: h[1].replace(/&amp;/g, '&'), text: strip(m[4]) });
    }
  }
  return toks;
}

function pushButton(group, a) {
  if (!isServerLink(a.href) || JUNK.test(a.href) || !a.text) return;
  if (/batch|zip\b/i.test(a.text)) return;
  group.links.push({ label: a.text, href: a.href });
}

function parsePost(html) {
  var toks = tokenize(html);
  var seasons = [];
  var movieGroups = [];
  var isSeasonHead = function (t) { return t.t === 'h' && (t.tag === 'h1' || t.tag === 'h2') && /season\s*\d+|part\s*\d+/i.test(t.text); };

  function groupsFrom(start, stopAtH12) {
    var out = [];
    for (var i = start; i < toks.length; i++) {
      var t = toks[i];
      if (stopAtH12 && t.t === 'h' && (t.tag === 'h1' || t.tag === 'h2')) break;
      if (t.t === 'h' && /^h[345]$/.test(t.tag) && QUALITY_RE.test(t.text)) {
        var g = { label: t.text, links: [] };
        for (var j = i + 1; j < toks.length && !(toks[j].t === 'h'); j++) pushButton(g, toks[j]);
        if (g.links.length) out.push(g);
      }
    }
    return out;
  }

  toks.forEach(function (t, i) {
    if (!isSeasonHead(t)) return;
    var mm = /season\s*(\d+)/i.exec(t.text) || /part\s*(\d+)/i.exec(t.text);
    var block = { title: t.text, number: mm ? parseInt(mm[1], 10) : 1, groups: groupsFrom(i + 1, true) };
    if (block.groups.length) seasons.push(block);
  });
  if (!seasons.length) movieGroups = groupsFrom(0, false);
  if (!seasons.length && !movieGroups.length) return null;
  return { seasons: seasons, movieGroups: movieGroups };
}

// "Season 1-3" أو "S01" ... => مصفوفة مواسم أو null
function seasonsOf(title) {
  var m = /season\s*0*(\d+)(?:\s*(?:-|–|to|&|,)\s*(?:season\s*)?0*(\d+))?/i.exec(title);
  if (!m) m = /\bS0*(\d+)(?:\s*(?:-|–)\s*S?0*(\d+))?\b/.exec(title);
  if (!m) return null;
  var a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
  var out = [];
  for (var i = a; i <= Math.max(a, b); i++) out.push(i);
  return out;
}

function sameShow(postTitle, title) {
  var stripped = norm(postTitle);
  ['download', 'watch'].forEach(function (p) { if (stripped.indexOf(p) === 0) stripped = stripped.substring(p.length).trim(); });
  var base = norm(title);
  if (!base || stripped.indexOf(base) !== 0) return false;
  var rest = stripped.substring(base.length).trim();
  return !rest || /^(season|part|chapter|s\d|vol|volume|19\d\d|20\d\d)/.test(rest);
}

function pickPost(posts, meta, isTv, s) {
  var matched = posts.filter(function (p) { return sameShow(p.post_title, meta.title); });
  if (!matched.length) return null;
  if (isTv) {
    var withSeason = matched.filter(function (p) { var so = seasonsOf(p.post_title); return so && so.indexOf(s) !== -1; });
    if (withSeason.length) return withSeason[0];
    return matched.filter(function (p) { return !seasonsOf(p.post_title); })[0] || null;
  }
  var wy = matched.filter(function (p) { return meta.year && p.post_title.indexOf(meta.year) !== -1; });
  return wy[0] || matched[0];
}

async function searchPosts(domain, q) {
  var url = domain + '/ts-search.php?q=' + encodeURIComponent(q) + '&page=1';
  for (var i = 0; i < 3; i++) {
    try {
      var r = await hget(url, domain + '/search.html?q=' + q);
      if (r.status === 200) {
        var j = JSON.parse(r.text);
        return (j.hits || []).map(function (h) { return h.document; })
          .filter(function (d) { return d && d.post_title && d.permalink; })
          .map(function (d) { return { post_title: d.post_title, permalink: d.permalink, domain: domain }; });
      }
      _dbg.push(hostOf(domain) + ': HTTP ' + r.status);
    } catch (e) {
      _dbg.push(hostOf(domain) + ': ' + (e && e.message ? e.message : e));
    }
    await pause(800);
  }
  return [];
}

// ---------- صفحة nexdrive ----------
async function fetchDrivePage(url) {
  if (_pageCache[url]) return _pageCache[url];
  var r = await hget(url, NEXDRIVE, { 'Cookie': 'xla=s4t' });
  if (!r.ok) { _dbg.push(hostOf(url) + ': HTTP ' + r.status); return null; }
  if (/file (is )?deleted|not found/i.test(r.text)) return null;
  var toks = tokenize(r.text);
  var servers = [];
  var seenS = {};
  toks.forEach(function (t) {
    if (t.t !== 'a' || !t.text || !isServerLink(t.href) || JUNK.test(t.href) || JUNK.test(t.text) || /batch|zip\b/i.test(t.text)) return;
    if (seenS[t.href]) return;
    seenS[t.href] = true;
    servers.push({ label: t.text, href: t.href });
  });
  var episodes = {};
  toks.forEach(function (t, i) {
    if (t.t !== 'h' || !/^h[345]$/.test(t.tag)) return;
    var m = /episodes?\s*:?\s*0*(\d{1,3})/i.exec(t.text);
    if (!m) return;
    var num = parseInt(m[1], 10);
    var links = [];
    for (var j = i + 1; j < toks.length && !(toks[j].t === 'h' && /^h[345]$/.test(toks[j].tag)); j++) {
      var a = toks[j];
      if (a.t === 'a' && a.text && isServerLink(a.href) && !JUNK.test(a.href) && !JUNK.test(a.text)) links.push({ label: a.text, href: a.href });
    }
    if (links.length && !episodes[num]) episodes[num] = links;
  });
  var page = { servers: servers, episodes: episodes };
  _pageCache[url] = page;
  return page;
}

// ---------- أسماء السيرفرات ----------
function serverNameOf(label, href) {
  var low = String(label).toLowerCase(), h = String(href).toLowerCase();
  if (/fslv2|fsl v2|fsl2/.test(low)) return 'FSLv2';
  if (low.indexOf('fsl') !== -1) return 'FSL';
  if (/pixelserver|pixel server|pixeldrain/.test(low)) return 'PixelDrain';
  if (low.indexOf('gofile') !== -1) return 'GoFile';
  if (low.indexOf('10gbps') !== -1) return '10Gbps';
  if (low.indexOf('buzzserver') !== -1) return 'BuzzServer';
  if (/instant download|instant dl/.test(low)) return 'Instant Download';
  if (/vegadrive|v-drive|skydrop/.test(low)) return 'V-Drive';
  if (/vcloud|v-cloud/.test(low)) return 'V-Cloud';
  if (/g-direct|gdirect|fastdl/.test(low)) return 'G-Direct';
  if (/filepress|filebee/.test(low)) return 'Filepress';
  if (h.indexOf('.r2.cloudflarestorage.com') !== -1) return 'FSLv2';
  if (h.indexOf('.r2.dev') !== -1) return 'FSL';
  if (h.indexOf('pixeldrain') !== -1) return 'PixelDrain';
  if (h.indexOf('gpdl') !== -1) return '10Gbps';
  return null;
}

function pixelApi(href) {
  var id = href.split('?')[0].split('#')[0].split('/').pop();
  return baseOfUrl(href) + '/api/file/' + id;
}

// ---------- المستخرجات ----------
var VC_TOKEN = /var\s+url\s*=\s*atob\s*\(\s*atob\s*\(\s*['"]([^'"]+)['"]/;
var PLAIN_URL = /var\s+url\s*=\s*['"]([^'"]+)['"]/;

function extractVcloudTarget(html) {
  var m = VC_TOKEN.exec(html);
  if (m) { try { return b64d(b64d(m[1].trim())); } catch (e) {} }
  var p = PLAIN_URL.exec(html);
  return p && /^http/i.test(p[1]) ? p[1] : '';
}

function cfNote(r) {
  var mit = '';
  try { mit = (r.headers && r.headers.get && r.headers.get('cf-mitigated')) || ''; } catch (e) {}
  var t = String(r.text || '').toLowerCase();
  return (mit === 'challenge' || (t.indexOf('just a moment') !== -1 && t.indexOf('challenge-platform') !== -1) || t.indexOf('checking your browser') !== -1)
    ? ' (Cloudflare challenge: cannot be solved in Nuvio)' : '';
}

async function vcloudTarget(url) {
  var first = await hget(url, NEXDRIVE, { 'Cookie': 'xla=s4t' });
  if (!first.ok) throw new Error('HTTP ' + first.status + ' ' + hostOf(url) + cfNote(first));
  var target = extractVcloudTarget(first.text);
  if (/^http/i.test(target)) return { from: url, target: target };
  if (cfNote(first)) throw new Error('blocked ' + hostOf(url) + cfNote(first));
  var hopM = /<div[^>]*class=["'][^"']*\bmain\b[^"']*["'][^>]*>[\s\S]*?<h4[^>]*>\s*<a[^>]*href=["']([^"']+)["']/i.exec(first.text);
  if (!hopM) return null;
  var hopUrl = /^http/i.test(hopM[1]) ? hopM[1] : baseOfUrl(url) + hopM[1];
  var hop = await hget(hopUrl, url, { 'Cookie': 'xla=s4t' });
  if (!hop.ok) throw new Error('HTTP ' + hop.status + ' ' + hostOf(hopUrl) + cfNote(hop));
  target = extractVcloudTarget(hop.text);
  return /^http/i.test(target) ? { from: hopUrl, target: target } : null;
}

async function addServer(out, name, href) {
  if (name === '10Gbps') { var g = await gpdlDirect(href); if (g) out.push({ name: name, url: g }); }
  else if (name === 'GoFile') { var f = await gofileDirect(href); if (f) out.push({ name: name, url: f.url, headers: f.headers }); }
  else if (name === 'PixelDrain') out.push({ name: name, url: pixelApi(href) });
  else out.push({ name: name, url: href });
}

async function vcloudServers(url) {
  var t = await vcloudTarget(url);
  if (!t) { _dbg.push(hostOf(url) + ': no vcloud target'); return []; }
  var r = await hget(t.target, t.from, { 'Cookie': 'xla=s4t' });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + hostOf(t.target) + cfNote(r));
  var out = [];
  var toks = tokenize2(r.text);
  for (var i = 0; i < toks.length; i++) {
    var a = toks[i];
    if (!/^https?:/i.test(a.href) || JUNK.test(a.href) || !a.text) continue;
    var name = serverNameOf(a.text, a.href);
    if (name) await addServer(out, name, a.href);
  }
  var px = /var\s+pxl\s*=\s*["']([^"']+)["']/.exec(r.text);
  if (px && /^http/i.test(px[1]) && px[1].indexOf('pixeldrain') !== -1) await addServer(out, 'PixelDrain', px[1]);
  return dedupe(out);
}

// كل الروابط (بدون عناوين h)
function tokenize2(html) {
  return tokenize(html).filter(function (t) { return t.t === 'a'; });
}

function dedupe(list) {
  var seen = {};
  return list.filter(function (s) { if (seen[s.url]) return false; seen[s.url] = true; return true; });
}

async function hubcloudServers(url) {
  var r = await hget(url, '');
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + hostOf(url));
  var hd = /<div[^>]*card-header[^>]*>([\s\S]*?)<\/div>/i.exec(r.text);
  if (hd && /\.(zip|rar|7z)\s*$/i.test(strip(hd[1]))) return [];
  var gen = '';
  var re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi, m;
  while ((m = re.exec(r.text))) {
    if (/generate/i.test(strip(m[2])) && (/\bbtn\b/.test(m[1]) || /download/i.test(m[1]))) {
      var h = /href\s*=\s*["']([^"']+)["']/i.exec(m[1]);
      if (h) { gen = h[1]; break; }
    }
  }
  if (!gen) return [];
  var genUrl = /^http/i.test(gen) ? gen : baseOfUrl(r.url) + gen;
  var g = await hget(genUrl, r.url);
  if (!g.ok) throw new Error('HTTP ' + g.status + ' ' + hostOf(genUrl));
  var out = [];
  var toks = tokenize2(g.text);
  for (var i = 0; i < toks.length; i++) {
    var a = toks[i];
    if (!/^https?:/i.test(a.href) || JUNK.test(a.href) || !a.text) continue;
    var name = serverNameOf(a.text, a.href);
    if (name) await addServer(out, name, a.href);
  }
  return dedupe(out);
}

async function vegadriveSkydrop(url) {
  var page = await hget(url, NEXDRIVE);
  if (!page.ok) return null;
  var base = baseOfUrl(page.url);
  var token = url.split('/s/').pop().split('?')[0].split('#')[0];
  if (url.indexOf('/d/') !== -1) token = url.split('/d/').pop().split('/')[0].split('?')[0];
  if (!token || token === url) return null;
  for (var i = 0; i < 3; i++) {
    var r = await hget(base + '/download-link/' + token + '/skydrop', base + '/s/' + token);
    var parsed = null;
    try { parsed = JSON.parse(r.text); } catch (e) {}
    var link = parsed && parsed.download_url ? parsed.download_url : '';
    if (r.status === 200 && /^http/i.test(link)) return { name: 'V-Drive', url: link };
    if (r.status !== 202) return null;
    await pause(Math.min((parsed && parsed.retry_after_ms) || 2500, 3000));
  }
  return null;
}

async function fastdlDirect(url) {
  var r = await hget(url, '');
  var m = /var\s+reurl\s*=\s*"([^"]+)"/.exec(r.text) || /'(https:\/\/fastdl[^']*dl\.php\?link=[^']+)'/.exec(r.text);
  if (!m) return null;
  var reurl = m[1];
  var carrier = reurl;
  var w = /[?&]r=([A-Za-z0-9+\/=_-]+)/.exec(reurl);
  if (w) { try { carrier = b64d(w[1]); } catch (e) {} }
  var l = /link=(https?:\/\/[^&"']+)/.exec(carrier);
  if (!l) return null;
  var direct = safeDecode(l[1]);
  return /^http/i.test(direct) ? direct : null;
}

async function filepressTask(id, method, base) {
  var r = await hpostJson(base + '/api/file/downlaod/', { captchaValue: '', id: id, method: method }, base + '/', { 'Origin': base });
  if (!r.ok) return null;
  try { var p = JSON.parse(r.text); if (p.status && typeof p.data === 'string' && p.data) return p.data; } catch (e) {}
  return null;
}

async function filepressFinal(taskId, base) {
  var r = await hpostJson(base + '/api/file/downlaod2/', { captchaValue: null, id: taskId, method: 'indexDownlaod' }, base + '/', { 'Origin': base });
  if (!r.ok) return null;
  try {
    var p = JSON.parse(r.text);
    if (!p.status) return null;
    if (typeof p.data === 'string') return /^http/i.test(p.data) ? p.data : null;
    if (Array.isArray(p.data)) { for (var i = 0; i < p.data.length; i++) if (/^http/i.test(String(p.data[i]))) return p.data[i]; }
  } catch (e) {}
  return null;
}

async function resolveDotFlix(shareUrl) {
  var r = await hget(shareUrl, 'https://new3.dotflix.shop/');
  var code = /btoa\('([^']+)'\)/.exec(r.text);
  if (!code) return null;
  var obf = b64e(code[1]).split('').reverse().join('');
  var chars = 'abcdefghijklmnopqrstuvwxyz0123456789', rid = '';
  for (var i = 0; i < 13; i++) rid += chars.charAt(Math.floor(Math.random() * chars.length));
  var ts = String(Date.now());
  var p = await hpostJson('https://dotflix.fit/api/extract-download', { requestId: rid, timestamp: ts, data: obf },
    'https://new3.dotflix.shop/', { 'X-Request-ID': rid, 'X-Timestamp': ts, 'Origin': 'https://new3.dotflix.shop' });
  if (!p.ok) return null;
  try { var j = JSON.parse(p.text); if (j.success && /^http/i.test(j.downloadUrl || '')) return j.downloadUrl; } catch (e) {}
  return null;
}

async function filepressDirect(url) {
  var m = /\/file\/([a-f0-9]{16,40})/.exec(url);
  if (!m) return null;
  var base = 'https://filebee.xyz';
  var share = await filepressTask(m[1], 'dotFlixDownlaod', base);
  if (share && /^http/i.test(share)) { var d = await resolveDotFlix(share); if (d) return d; }
  var task = await filepressTask(m[1], 'indexDownlaod', base);
  if (task && /^[a-f0-9]{16,40}$/.test(task)) return filepressFinal(task, base);
  return null;
}

async function gofileDirect(url) {
  var code = url.split('#')[0].split('?')[0].split('/').pop();
  if (!code) return null;
  var api = 'https://api.gofile.io';
  var acc = await fetch(api + '/accounts', { method: 'POST', headers: bh('') });
  var token = JSON.parse(await acc.text()).data.token;
  var wt = null;
  try {
    var js = await hget(api + '/dist/js/global.js', '');
    var wm = /appdata\.wt\s*=\s*["']([^"']+)["']/.exec(js.text);
    wt = wm ? wm[1] : null;
  } catch (e) {}
  var c = await hget(api + '/contents/' + code + '?wt=' + (wt || token), '', { 'Authorization': 'Bearer ' + token });
  var data = JSON.parse(c.text).data;
  var children = data && data.children;
  if (!children) return null;
  var best = null, bestSize = -1;
  Object.keys(children).forEach(function (k) {
    var ch = children[k];
    if (!ch || /\.(zip|rar|7z)\s*$/i.test(ch.name || '')) return;
    if (!/^http/i.test(ch.link || '')) return;
    if ((ch.size || 0) > bestSize) { bestSize = ch.size || 0; best = ch.link; }
  });
  return best ? { url: best, headers: { 'Cookie': 'accountToken=' + token } } : null;
}

async function gpdlDirect(url) {
  var cur = url;
  try {
    for (var i = 0; i < 5; i++) {
      var r = await fetch(cur, { headers: bh(''), redirect: 'manual' });
      var loc = r.headers && r.headers.get ? r.headers.get('location') : '';
      if (!loc && r.url && r.url !== cur) { cur = r.url; break; }
      if (!loc || r.status < 301 || r.status > 308) break;
      cur = /^http/i.test(loc) ? loc : baseOfUrl(cur) + loc;
    }
  } catch (e) { return null; }
  var q = cur.indexOf('?') !== -1 ? cur.substring(cur.indexOf('?') + 1).split('&') : [];
  for (var k = 0; k < q.length; k++) {
    if (q[k].split('=')[0] !== 'link') continue;
    var v = q[k].substring(q[k].indexOf('=') + 1);
    var direct = v.indexOf('%') !== -1 ? safeDecode(v) : v;
    return /^http/i.test(direct) ? direct : null;
  }
  return null;
}

function directServer(href) {
  var h = href.toLowerCase();
  if (h.indexOf('.r2.cloudflarestorage.com') !== -1) return [{ name: 'FSLv2', url: href }];
  if (h.indexOf('.r2.dev') !== -1) return [{ name: 'FSL', url: href }];
  if (h.indexOf('pixeldrain') !== -1) return [{ name: 'PixelDrain', url: pixelApi(href) }];
  return [];
}

async function resolveHref(href) {
  if (!/^http/i.test(href) || DEAD_HOSTS.test(href)) return [];
  var host = hostOf(href);
  try {
    if (host.indexOf('vcloud') !== -1) return await vcloudServers(href);
    if (host.indexOf('vegadrive') !== -1) { var v = await vegadriveSkydrop(href); return v ? [v] : []; }
    if (host.indexOf('fastdl') !== -1) { var f = await fastdlDirect(href); return f ? [{ name: 'G-Direct', url: f }] : []; }
    if (/filebee|filepress|fpgo/.test(host)) { var fp = await filepressDirect(href); return fp ? [{ name: 'Filepress', url: fp }] : []; }
    if (host.indexOf('gofile') !== -1) { var gf = await gofileDirect(href); return gf ? [{ name: 'GoFile', url: gf.url, headers: gf.headers }] : []; }
    if (host.indexOf('gpdl') !== -1) { var gp = await gpdlDirect(href); return gp ? [{ name: '10Gbps', url: gp }] : []; }
    if (host.indexOf('hubcloud') !== -1) return await hubcloudServers(href);
    return directServer(href);
  } catch (e) {
    _dbg.push(host + ': ' + (e && e.message ? e.message : e));
    return [];
  }
}

function infoFrom(label) {
  return String(label).replace(/\bdownload\s+now\b|\bdownload\b/gi, '').replace(/\s+/g, ' ').trim();
}

// تنفيذ دفعات بتوازٍ محدود
async function pool(items, n, fn) {
  var idx = 0;
  async function worker() {
    while (idx < items.length) { var i = idx++; try { await fn(items[i]); } catch (e) {} }
  }
  var ws = [];
  for (var w = 0; w < Math.min(n, items.length); w++) ws.push(worker());
  await Promise.all(ws);
}

// فحص بسيط لحياة الرابط: نطلب أول 1024 بايت فقط (مثل alive في الكود الأصلي)
async function probeLink(sv) {
  var headers = bh('');
  headers['Range'] = 'bytes=0-1023';
  if (sv.headers) Object.keys(sv.headers).forEach(function (k) { headers[k] = sv.headers[k]; });
  try {
    var r = await Promise.race([
      fetch(sv.url, { headers: headers }),
      pause(8000).then(function () { return null; })
    ]);
    if (!r) return { ok: false, why: 'timeout' };
    var ct = '';
    try { ct = (r.headers && r.headers.get && r.headers.get('content-type')) || ''; } catch (e) {}
    if ((r.status === 200 || r.status === 206) && !/text\/html/i.test(ct)) return { ok: true, why: String(r.status) };
    return { ok: false, why: 'HTTP ' + r.status + (/text\/html/i.test(ct) ? ' html' : '') };
  } catch (e) {
    return { ok: false, why: 'error' };
  }
}

// السيرفرات التي تُعرض فقط. اتركها [] لعرض الكل، أو اكتب أسماء مثل ['PixelDrain'] أو ['PixelDrain', 'FSL'].
var ONLY_SERVERS = [];
// نسخ Dolby Vision / Hybrid يصعب على كثير من المشغلات تشغيلها (الكود الأصلي يفصلها لهذا السبب).
// true = إخفاؤها، false = عرضها بعلامة [DV].
var HIDE_DV = true;

// وضع التشخيص: عند الفشل يظهر سطر في قائمة السيرفرات يشرح السبب. اجعله false بعد أن يعمل المزوّد.
var DEBUG = false;

function debugStream(msg) {
  return [{ name: 'VegaMovies DEBUG', title: msg, url: 'https://example.com/debug.mp4', quality: 'Unknown', headers: {}, provider: 'vegamovies' }];
}

async function getStreamsRaw(tmdbId, mediaType, season, episode) {
  var step = 'start';
  _dbg = [];
  _pageCache = {};
  function fail(m) {
    // رسائل Cloudflare أولًا ثم الباقي، بدون تكرار
    var important = _dbg.filter(function (x) { return /cloudflare|blocked/i.test(x); });
    var rest = _dbg.filter(function (x) { return !/cloudflare|blocked/i.test(x); });
    var seenM = {};
    var msgs = important.concat(rest).filter(function (x) { if (seenM[x]) return false; seenM[x] = true; return true; }).slice(0, 3);
    return DEBUG ? debugStream(m + (msgs.length ? ' | ' + msgs.join(' | ') : '')) : [];
  }
  try {
    step = 'meta (tmdb ' + tmdbId + ')';
    var meta = await getMeta(tmdbId, mediaType);
    if (!meta || !meta.title) return fail('no title from metadata');
    var isTv = mediaType === 'tv';
    var s = Number(season), e = Number(episode);

    step = 'search "' + meta.title + '"';
    var queries = isTv ? [meta.title, meta.title + ' season ' + s] : [meta.title + ' ' + (meta.year || ''), meta.title];
    var post = null;
    for (var qi = 0; qi < queries.length && !post; qi++) {
      var rounds = await Promise.all(DOMAINS.map(function (d) { return searchPosts(d, queries[qi]); }));
      var posts = rounds.reduce(function (a, r) { return a.concat(r); }, []);
      if (posts.length) post = pickPost(posts, meta, isTv, s);
    }
    if (!post) return fail('no match "' + meta.title + '" ' + (meta.year || ''));

    step = 'post page';
    var postUrl = absUrl(post.domain, post.permalink);
    var pr = await hget(postUrl, post.domain + '/');
    if (!pr.ok) return fail('post HTTP ' + pr.status + ' ' + hostOf(postUrl));
    var detail = parsePost(pr.text);
    if (!detail) return fail('post "' + post.post_title + '": no download groups');

    var groups = [];
    if (isTv) {
      detail.seasons.filter(function (b) { return b.number === s; }).forEach(function (b) { groups = groups.concat(b.groups); });
      if (!groups.length) {
        if (detail.seasons.length) detail.seasons.filter(function (b) { return !seasonsOf(b.title); }).forEach(function (b) { groups = groups.concat(b.groups); });
        else if ((seasonsOf(post.post_title) || []).indexOf(s) !== -1) groups = detail.movieGroups;
      }
    } else groups = detail.movieGroups;
    if (!groups.length) return fail('no groups for ' + (isTv ? 'season ' + s : 'movie') + ' in "' + post.post_title + '"');

    step = 'servers (' + groups.length + ' groups)';
    var claimed = {}, seenUrls = {}, out = [];
    var candidates = [];
    var tasks = [];
    groups.forEach(function (g) { g.links.forEach(function (l) { tasks.push({ group: g, link: l }); }); });

    await pool(tasks, 6, async function (task) {
      var g = task.group;
      var tier = qualityOf(g.label);
      var info = infoFrom(g.label);
      var dv = /\bDV\b|dolby|hybrid/i.test(g.label);
      var lang = /english with subtitles/i.test(g.label) ? 'English' : '';
      if (dv && HIDE_DV) return;
      var page = await fetchDrivePage(task.link.href);
      if (!page) return;
      var targets = isTv ? (page.episodes[e] || (Object.keys(page.episodes).length ? [] : page.servers)) : page.servers;
      for (var i = 0; i < targets.length; i++) {
        var servers = await resolveHref(targets[i].href);
        servers.forEach(function (sv) {
          if (ONLY_SERVERS.length && ONLY_SERVERS.indexOf(sv.name) === -1) return;
          if (seenUrls[sv.url]) return;
          seenUrls[sv.url] = true;
          candidates.push({ sv: sv, tier: tier, info: info, dv: dv, lang: lang });
        });
      }
    });

    // نستبعد الروابط الميتة، ثم رابط واحد لكل سيرفر في كل جودة
    await pool(candidates, 6, async function (c) { c.probe = await probeLink(c.sv); });
    var dropped = [];
    candidates.forEach(function (c) {
      if (!c.probe || !c.probe.ok) { dropped.push(c.sv.name + ' ' + (c.probe ? c.probe.why : '?')); return; }
      var key = c.sv.name + '|' + c.tier + '|' + c.lang + '|' + (c.dv ? 'dv' : '');
      if (claimed[key]) return;
      claimed[key] = true;
      var extras = (c.lang ? ' [' + c.lang + ']' : '') + (c.dv ? ' [DV]' : '');
      out.push({ name: 'VegaMovies', title: meta.title + ' • ' + c.sv.name + ' ' + c.tier + extras + (c.info ? ' • ' + c.info : ''), url: c.sv.url, quality: c.tier, headers: c.sv.headers || {}, provider: 'vegamovies' });
    });
    out.sort(function (x, y) { return (parseInt(y.quality, 10) || 0) - (parseInt(x.quality, 10) || 0); });
    if (out.length && DEBUG && dropped.length) {
      out.push(debugStream('dropped ' + dropped.length + ' dead links: ' + dropped.slice(0, 6).join(', '))[0]);
    }

    if (!out.length) return fail('post "' + post.post_title + '" ok, ' + tasks.length + ' drive links, ' + candidates.length + ' links found, none alive' + (dropped.length ? ' (' + dropped.slice(0, 5).join(', ') + ')' : ''));
    return out;
  } catch (err) {
    return fail('ERR at ' + step + ': ' + (err && err.message ? err.message : err));
  }
}

// ===== ترتيب النتائج من الأعلى جودة إلى الأدنى وحذف الجودات غير المرغوبة =====
// غيّر القائمة لإخفاء جودات أخرى، مثل ['720p', '480p']. اتركها [] لعرض كل الجودات.
var HIDE_QUALITIES = ['720p'];

function qualityNum(q) {
  var m = /(\d{3,4})/.exec(String(q || ''));
  if (m) return parseInt(m[1], 10);
  if (/4k|uhd/i.test(String(q))) return 2160;
  return 0;
}

function finalizeStreams(list) {
  list = list || [];
  var real = list.filter(function (s) { return !(s && /DEBUG/.test(String(s.name || ''))); });
  var debug = list.filter(function (s) { return s && /DEBUG/.test(String(s.name || '')); });
  real = real.filter(function (s) {
    var q = qualityNum(s.quality) || qualityNum(s.title);
    return HIDE_QUALITIES.map(qualityNum).indexOf(q) === -1;
  });
  var idx = {};
  real.forEach(function (s, i) { idx[i] = s; s.__i = i; });
  real.sort(function (a, b) {
    var d = (qualityNum(b.quality) || qualityNum(b.title)) - (qualityNum(a.quality) || qualityNum(a.title));
    return d !== 0 ? d : a.__i - b.__i;
  });
  real.forEach(function (s) { delete s.__i; });
  return real.concat(debug);
}

async function getStreams(tmdbId, mediaType, season, episode) {
  return finalizeStreams(await getStreamsRaw(tmdbId, mediaType, season, episode));
}



  // ننتقل من TMDB إلى بيانات Cinemeta التي وصلتنا
  getMeta = async function () { return META; };
  return { getStreams: getStreams };
}

// ---------------------------------------------------------------- Multimovies
function make_multimovies(META) {
// Multimovies provider for Nuvio (port of MultimoviesProvider.kt: site pages + watchConfig servers)
// Status: search, episode lookup and watchConfig parsing ported; servers are resolved generically (direct .m3u8 or an .m3u8 inside the server page).
// Server hosts that need their own resolver (modiplay, iqsmartgames, vidrift, vidout, vidsync, bingr, filmu, vidbolt...) are listed in the DEBUG line.

var TMDB_API_KEY = ''; // اختياري: إن تركته فارغًا نستخدم aiometadata
var FALLBACK_BASE = 'https://new11.hdhub4u.cl';
var DOMAINS_URL = 'https://cdn.jsdelivr.net/gh/phisher98/TVVVV@main/domains.json';
var SEARCH_API = 'https://search.pingora.fyi/collections/post/documents/search';
var URLS_JSON = 'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';
var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function getText(url) {
  var r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(url).replace(/^https?:\/\//, '').slice(0, 60));
  return r.text();
}

function strip(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function norm(s) {
  return strip(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function qualityOf(text) {
  var m = /(\d{3,4})p/i.exec(text || '');
  return m ? m[1] + 'p' : 'Unknown';
}

var _urls = null;
async function getUrlsMap() {
  if (_urls) return _urls;
  try { _urls = JSON.parse(await getText(URLS_JSON)); } catch (e) { _urls = {}; }
  return _urls;
}

// النطاق الحالي: قائمة نطاقات phisher98 أولًا، ثم urls.json، ثم الافتراضي
async function getBase() {
  try {
    var d = JSON.parse(await getText(DOMAINS_URL));
    if (d && d.HDHUB4u) return String(d.HDHUB4u).replace(/\/$/, '');
  } catch (e) {}
  var m = await getUrlsMap();
  if (m.hdhub4u) return String(m.hdhub4u).replace(/\/$/, '');
  return FALLBACK_BASE;
}

// بدون مفتاح TMDB: نستخدم نفس خدمة aiometadata التي تستخدمها الإضافة الأصلية
// (غير مجرَّبة: تفترض أنها تقبل المعرّف بصيغة tmdb:ID)
var AIOMETA = 'https://aiometadata.elfhosted.com/stremio/9197a4a9-2f5b-4911-845e-8704c520bdf7/meta';

async function getMeta(tmdbId, mediaType) {
  var kind = mediaType === 'tv' ? 'tv' : 'movie';
  if (TMDB_API_KEY) {
    var url = 'https://api.themoviedb.org/3/' + kind + '/' + tmdbId +
      '?api_key=' + TMDB_API_KEY + '&append_to_response=external_ids';
    var j = JSON.parse(await getText(url));
    var date = j.release_date || j.first_air_date || '';
    return {
      title: j.title || j.name || '',
      year: date.slice(0, 4),
      imdbId: (j.external_ids && j.external_ids.imdb_id) || j.imdb_id || ''
    };
  }
  // بدون مفتاح: نقرأ العنوان والسنة من صفحة TMDB العامة
  try {
    var html = await getText('https://www.themoviedb.org/' + kind + '/' + tmdbId + '?language=en-US');
    var t = /<title>\s*([^<]*?)\s*\((?:TV Series\s*)?(\d{4})/i.exec(html);
    if (t) return { title: strip(t[1]), year: t[2], imdbId: '' };
  } catch (e) {}
  // احتياطي أخير (غير مؤكد العمل)
  var stremioType = kind === 'tv' ? 'series' : 'movie';
  var res = JSON.parse(await getText(AIOMETA + '/' + stremioType + '/tmdb:' + tmdbId + '.json'));
  var m = res.meta || {};
  return {
    title: m.name || '',
    year: String(m.year || m.releaseInfo || '').slice(0, 4),
    imdbId: m.imdb_id || (/^tt\d+/.test(m.id || '') ? m.id : '')
  };
}

// ===== Multimovies =====
var SITES = ['https://m1.multimovies.courses', 'https://multimovies.garden'];
// نفس User-Agent الذي يستخدمه الكود الأصلي (MMNet.UA)
var UA_M = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
var _dbg = [];

function pause(ms) {
  return new Promise(function (res) {
    if (typeof setTimeout === 'function') setTimeout(res, ms); else res();
  });
}

async function mmGet(url, referer) {
  var opts = { headers: { 'User-Agent': UA_M, 'Accept-Language': 'en-US,en;q=0.9', 'Referer': referer || '' } };
  var r = await fetch(url, opts);
  if (r.status === 429) {
    // تقييد معدل الطلبات: نعيد المحاولة مرة واحدة بعد مهلة قصيرة
    await pause(1500);
    r = await fetch(url, opts);
  }
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(url).replace(/^https?:\/\//, '').slice(0, 45));
  return r.text();
}

function absUrl(base, u) {
  if (/^https?:\/\//i.test(u)) return u;
  base = String(base).replace(/\/+$/, '');
  return base + (u.charAt(0) === '/' ? '' : '/') + u;
}

function hostOf(u) {
  var m = /^https?:\/\/([^\/]+)/i.exec(u);
  return m ? m[1] : '?';
}

// أول موقع حيّ (الصفحة الرئيسية فيها poster-card)
async function pickSite() {
  for (var i = 0; i < SITES.length; i++) {
    try {
      var html = await mmGet(SITES[i] + '/', '');
      if (html.indexOf('poster-card') !== -1) return SITES[i];
      _dbg.push(hostOf(SITES[i]) + ': no poster-card');
    } catch (e) {
      _dbg.push(hostOf(SITES[i]) + ': ' + (e && e.message ? e.message : e));
    }
  }
  return '';
}

function decodeAttr(v) {
  return String(v).replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// بطاقات النتائج: data-save-title='{"url":..., "title":..., "type":..., "year":...}'
function parseCards(html) {
  var out = [];
  var seen = {};
  var re = /data-save-title=(?:"([^"]*)"|'([^']*)')/g;
  var m;
  while ((m = re.exec(html))) {
    try {
      var d = JSON.parse(decodeAttr(m[1] !== undefined ? m[1] : m[2]));
      if (d && d.url && d.title && !seen[d.url]) {
        seen[d.url] = true;
        out.push(d);
      }
    } catch (e) {}
  }
  return out;
}

// const watchConfig = { ... } مع مراعاة النصوص والأقواس
function extractBraced(html, marker) {
  var start = html.indexOf(marker);
  if (start < 0) return '';
  var b = html.indexOf('{', start);
  if (b < 0) return '';
  var depth = 0, inStr = false, esc = false;
  for (var i = b; i < html.length; i++) {
    var ch = html.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\' && inStr) { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return html.substring(b, i + 1);
    }
  }
  return '';
}

function parseServers(html) {
  try {
    var root = JSON.parse(extractBraced(html, 'const watchConfig = '));
    return (root.initialServers || []).filter(function (s) { return s && s.url; });
  } catch (e) {
    _dbg.push('watchConfig: ' + (e && e.message ? e.message : e));
    return [];
  }
}

// رابط حلقة معينة من صفحة المسلسل
function findEpisode(html, s, e, site) {
  var idx = html.search(new RegExp('id=["\']ep-item-' + s + '-' + e + '["\']'));
  if (idx < 0) return '';
  var seg = html.substr(idx, 4000);
  var re = /<a\b([^>]*)>/gi;
  var m;
  while ((m = re.exec(seg))) {
    if (m[1].indexOf('cinejoy-ep-thumb-link') === -1) continue;
    var h = /href\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (h) return absUrl(site, h[1].replace(/&amp;/g, '&'));
  }
  return '';
}

async function episodeUrl(site, seriesUrl, s, e) {
  var base = seriesUrl.split('?')[0];
  var first = await mmGet(base + '?season=' + s, site + '/');
  var link = findEpisode(first, s, e, site);
  if (link) return link;
  var sel = /<select[^>]*episode-range-select[^>]*>([\s\S]*?)<\/select>/i.exec(first);
  var ranges = [];
  if (sel) {
    var re = /<option([^>]*)>/gi;
    var m;
    while ((m = re.exec(sel[1]))) {
      if (/selected/i.test(m[1])) continue;
      var v = /value\s*=\s*["'](\d+)["']/i.exec(m[1]);
      if (v) ranges.push(v[1]);
    }
  }
  for (var i = 0; i < ranges.length; i++) {
    try {
      var html = await mmGet(base + '?season=' + s + '&ep_range=' + ranges[i], site + '/');
      link = findEpisode(html, s, e, site);
      if (link) return link;
    } catch (err) {}
  }
  return '';
}

function deEsc(u) {
  return String(u).replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/\\/g, '');
}

// حلّ عام للسيرفر: رابط m3u8 مباشر، أو m3u8 داخل صفحة السيرفر
async function resolveServer(server, tmdbId, site) {
  var url = String(server.url).replace('{tmdbId}', tmdbId);
  var name = server.name || hostOf(url);
  var host0 = hostOf(url);
  if (/iqsmartgames\.com/i.test(host0)) return resolveIqsmart(url, name, site);
  if (/filesforever\.link/i.test(host0)) return resolveFilesforever(url, name, site);
  if (/\.m3u8(\?|$)/i.test(url)) {
    return [{ name: 'Multimovies', title: name, url: url, quality: 'Auto', headers: { 'Referer': site + '/' }, provider: 'multimovies' }];
  }
  var html = await mmGet(url, site + '/');
  var out = [];
  var seen = {};
  var re = /https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g;
  var m;
  while ((m = re.exec(html))) {
    var u = deEsc(m[0]);
    if (seen[u]) continue;
    seen[u] = true;
    out.push({
      name: 'Multimovies',
      title: name,
      url: u,
      quality: 'Auto',
      headers: { 'Referer': url, 'Origin': (/^(https?:\/\/[^\/]+)/i.exec(url) || [])[1] || '' },
      provider: 'multimovies'
    });
  }
  return out;
}

// ===== GD mirror (iqsmartgames.com / filesforever.link): ملفات ثم مرايا ثم صفحات بها JS مضغوط =====
var IQ_API = 'https://streams.iqsmartgames.com';
var IQ_PLAYER = 'https://pro.iqsmartgames.com';
var XVID_HOSTS = ['hanerix.com', 'morencius.com', 'vibuxer.com', 'n1mwq.org', 'minochinos.com'];
// مرايا تحتاج مستخرجات لم نحصل على كودها بعد
var CINEVERSE_HOSTS = ['multimovies.rpmhub.site', 'multimovies.embedseek.xyz', 'multimovies.p2pplay.pro', 'server1.uns.bio'];

function b64urlDecode(str) {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  str = String(str).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+\/]/g, '');
  var out = '';
  for (var i = 0; i < str.length; i += 4) {
    var a = chars.indexOf(str.charAt(i));
    var b = chars.indexOf(str.charAt(i + 1));
    var c = str.charAt(i + 2) ? chars.indexOf(str.charAt(i + 2)) : -1;
    var d = str.charAt(i + 3) ? chars.indexOf(str.charAt(i + 3)) : -1;
    var n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    out += String.fromCharCode((n >> 16) & 255);
    if (c >= 0) out += String.fromCharCode((n >> 8) & 255);
    if (d >= 0) out += String.fromCharCode(n & 255);
  }
  return out;
}

// فك JS المضغوط بطريقة p,a,c,k,e,d
function unpackPacked(html) {
  var m = /\}\s*\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/.exec(html);
  if (!m) return null;
  var p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  var a = parseInt(m[2], 10), c = parseInt(m[3], 10), k = m[4].split('|');
  function base(n) {
    return (n < a ? '' : base(Math.floor(n / a))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  }
  var d = {};
  while (c--) d[base(c)] = k[c] || base(c);
  return p.replace(/\b\w+\b/g, function (w) { return d[w] !== undefined ? d[w] : w; });
}

function shortLabel(filename) {
  var cleaned = String(filename || '')
    .replace(/[._]+/g, ' ')
    .replace(/\b(multi|ddp[\d.]*|atmos|h[ .]?265|hevc|x265|x264|avc|esub|hindi|web[ .-]?dl|webrip|hdrip|hdtc|hc)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  return cleaned.length > 26 ? cleaned.substring(0, 26).trim() + '...' : cleaned;
}

function iqVar(html, name) {
  var m = new RegExp('let\\s+' + name + '\\s*=\\s*"([^"]*)"').exec(html);
  return m ? m[1] : '';
}

async function iqFiles(embedUrl, site) {
  var html = await mmGet(embedUrl, site + '/');
  var finalId = iqVar(html, 'FinalID'), idType = iqVar(html, 'idType'), key = iqVar(html, 'myKey');
  if (!finalId || !key) return [];
  var season = iqVar(html, 'season'), ep = iqVar(html, 'epname');
  var path = (season && ep)
    ? IQ_API + '/myseriesapi?' + idType + '=' + encodeURIComponent(finalId) + '&season=' + season + '&epname=' + encodeURIComponent(ep) + '&key=' + key
    : IQ_API + '/mymovieapi?' + idType + '=' + encodeURIComponent(finalId) + '&key=' + key;
  var body = JSON.parse(await mmGet(path, IQ_API + '/'));
  return (body.data || []).filter(function (x) { return x && x.fileslug; }).map(function (x) {
    return { slug: x.fileslug, name: x.filename || '', size: x.fsize || '' };
  });
}

async function iqMirrors(slug) {
  var form = 'sid=' + encodeURIComponent(slug) + '&UserFavSite=' +
    '&currentDomain=' + encodeURIComponent('["streams.iqsmartgames.com","pro.iqsmartgames.com"]');
  var r = await fetch(IQ_PLAYER + '/embedhelper2.php', {
    method: 'POST',
    headers: { 'User-Agent': UA_M, 'Referer': IQ_PLAYER + '/', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' embedhelper2');
  var root = JSON.parse(await r.text());
  var sources = root.sources || {};
  var codes = JSON.parse(b64urlDecode(root.mresult || ''));
  var out = [];
  Object.keys(codes).forEach(function (key) {
    var src = sources[key];
    var code = codes[key];
    if (src && src.siteUrl && code) out.push({ siteUrl: src.siteUrl, name: src.friendlyName || key, code: code });
  });
  return out;
}

// مرايا بصفحات JS مضغوط: نفك الضغط ونستخرج روابط m3u8
async function resolveXvid(pageUrl, label) {
  var origin = (/^(https?:\/\/[^\/]+)/i.exec(pageUrl) || [])[1] || '';
  var html = await mmGet(pageUrl, IQ_PLAYER + '/');
  var unpacked = unpackPacked(html);
  if (!unpacked) return [];
  var abs = [], rel = [];
  var re = /"(?:hls\d|file|mp4)"\s*:\s*"([^"]+)"/g;
  var m;
  while ((m = re.exec(unpacked))) {
    var u = deEsc(m[1]);
    if (!u) continue;
    if (/^http/i.test(u)) abs.push(u); else rel.push(absUrl(origin, u));
  }
  var re2 = /https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g;
  while ((m = re2.exec(unpacked))) abs.push(deEsc(m[0]));
  var seen = {};
  return abs.concat(rel).filter(function (u) {
    if (!/^http/i.test(u) || seen[u]) return false;
    seen[u] = true;
    return true;
  }).map(function (u) {
    return { name: 'Multimovies', title: label, url: u, quality: 'Auto', headers: { 'Referer': origin + '/' }, provider: 'multimovies' };
  });
}

async function resolveMirrorPage(pageUrl, label) {
  var host = hostOf(pageUrl);
  var out = [];
  var seen = {};
  var re = /https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/g;
  var html = await mmGet(pageUrl, '');
  var m;
  while ((m = re.exec(html))) {
    var u = deEsc(m[0]);
    if (seen[u]) continue;
    seen[u] = true;
    out.push({ name: 'Multimovies', title: label, url: u, quality: 'Auto', headers: {}, provider: 'multimovies' });
  }
  return out;
}

async function dispatchMirror(mirror, label) {
  var pageUrl = absUrl(mirror.siteUrl, mirror.code);
  var host = hostOf(pageUrl);
  if (CINEVERSE_HOSTS.indexOf(host) !== -1 || host === 'bysetayico.com') {
    _dbg.push('mirror ' + host + ' needs its own resolver');
    return [];
  }
  if (XVID_HOSTS.indexOf(host) !== -1) return resolveXvid(pageUrl, label);
  return resolveMirrorPage(pageUrl, label);
}

async function resolveIqsmart(embedUrl, name, site) {
  var files = await iqFiles(embedUrl, site);
  var out = [];
  for (var i = 0; i < Math.min(files.length, 6); i++) {
    var mirrors = [];
    try { mirrors = await iqMirrors(files[i].slug); } catch (e) { _dbg.push('iqsmart mirrors: ' + (e && e.message ? e.message : e)); }
    var label = name + ' ' + (shortLabel(files[i].name) || ('File ' + (i + 1))) + (files[i].size ? ' [' + files[i].size + ']' : '');
    var res = await Promise.all(mirrors.map(function (mr) {
      return dispatchMirror(mr, label).catch(function () { return []; });
    }));
    res.forEach(function (r) { out = out.concat(r); });
  }
  return out;
}

async function resolveFilesforever(embedUrl, name, site) {
  var code = embedUrl.replace(/\/+$/, '').split('/').pop();
  if (!code) return [];
  var sid = code;
  try {
    var page = await mmGet(embedUrl, site + '/');
    var m = /id="gdmrfid"\s+value="([^"]+)"/.exec(page) || /let\s+FinalID\s*=\s*"([^"]+)"/.exec(page);
    if (m) sid = m[1];
  } catch (e) {}
  var mirrors = await iqMirrors(sid);
  var res = await Promise.all(mirrors.map(function (mr) {
    return dispatchMirror(mr, name + ' ' + sid).catch(function () { return []; });
  }));
  return res.reduce(function (acc, r) { return acc.concat(r); }, []);
}

// وضع التشخيص: عند الفشل يظهر سطر في قائمة السيرفرات يشرح السبب. اجعله false بعد أن يعمل المزوّد.
var DEBUG = false;

function debugStream(msg) {
  return [{ name: 'Multimovies DEBUG', title: msg, url: 'https://example.com/debug.mp4', quality: 'Unknown', headers: {}, provider: 'multimovies' }];
}

async function getStreams(tmdbId, mediaType, season, episode) {
  var step = 'start';
  _dbg = [];
  function fail(m) { return DEBUG ? debugStream(m) : []; }
  try {
    step = 'site';
    var site = await pickSite();
    if (!site) return fail('no live Multimovies site [' + _dbg.join('; ') + ']');

    step = 'meta (tmdb ' + tmdbId + ')';
    var meta = await getMeta(tmdbId, mediaType);
    if (!meta || !meta.title) return fail('no title from metadata');
    var isTv = mediaType === 'tv';
    var s = Number(season), e = Number(episode);

    step = 'search "' + meta.title + '"';
    var cards = parseCards(await mmGet(site + '/search?q=' + encodeURIComponent(meta.title), site + '/'));
    var nt = norm(meta.title);
    var cands = cards.filter(function (d) {
      var tvCard = d.type === 'tv' || /\/series\//.test(d.url);
      return tvCard === isTv && norm(d.title).indexOf(nt) !== -1;
    });
    if (meta.year) {
      var wy = cands.filter(function (d) { return String(d.year) === String(meta.year); });
      if (wy.length) cands = wy;
    }
    if (!cands.length) return fail('no match "' + meta.title + '" ' + (meta.year || '') + ' @ ' + hostOf(site) + ' (cards=' + cards.length + ')');
    var pageUrl = absUrl(site, cands[0].url);

    step = 'watch page';
    if (isTv) {
      pageUrl = await episodeUrl(site, pageUrl, s, e);
      if (!pageUrl) return fail('episode S' + s + 'E' + e + ' not found for "' + cands[0].title + '"');
    }
    var servers = parseServers(await mmGet(pageUrl, site + '/'));
    if (!servers.length) return fail('no servers in watch page ' + (_dbg.length ? '[' + _dbg.join('; ') + ']' : ''));

    step = 'resolve ' + servers.length + ' servers';
    var results = await Promise.all(servers.map(async function (sv) {
      try {
        return await resolveServer(sv, tmdbId, site);
      } catch (err) {
        _dbg.push(hostOf(sv.url) + ': ' + (err && err.message ? err.message : err));
        return [];
      }
    }));
    var out = results.reduce(function (acc, r) { return acc.concat(r); }, []);
    // سطر تشخيص إضافي: السيرفرات التي لم تُنتج رابطًا (حتى لو نجح بعضها)
    var missing = [];
    servers.forEach(function (sv, i) {
      if (!results[i].length) missing.push((sv.name || '?') + ' (' + hostOf(sv.url) + ')');
    });
    if (out.length && DEBUG && missing.length) {
      out.push(debugStream('unresolved ' + missing.length + '/' + servers.length + ': ' + missing.join(', ') + (_dbg.length ? ' | ' + _dbg.slice(0, 2).join(' | ') : ''))[0]);
    }
    if (!out.length) {
      var hosts = {};
      servers.forEach(function (sv) { var h = hostOf(sv.url); hosts[h] = (hosts[h] || 0) + 1; });
      var hs = Object.keys(hosts).map(function (k) { return k + ' x' + hosts[k]; }).join(', ');
      return fail('found ' + servers.length + ' servers, none playable. hosts: ' + hs);
    }
    return out;
  } catch (err2) {
    return fail('ERR at ' + step + ': ' + (err2 && err2.message ? err2.message : err2));
  }
}


  // ننتقل من TMDB إلى بيانات Cinemeta التي وصلتنا
  getMeta = async function () { return META; };
  return { getStreams: getStreams };
}
