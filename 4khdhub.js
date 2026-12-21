// 4KHDHub provider for Nuvio
// Status: search, page parsing and redirect decoding ported; links are resolved
// with the HubCloud / Hubdrive / GDFlix resolvers (untested in Nuvio).

var TMDB_API_KEY = ''; // اختياري: إن تركته فارغًا نستخدم aiometadata
var FALLBACK_BASE = 'https://new11.hdhub4u.cl';
var DOMAINS_URL = 'https://cdn.jsdelivr.net/gh/phisher98/TVVVV@main/domains.json';
var SEARCH_API = 'https://search.pingora.fyi/collections/post/documents/search';
var URLS_JSON = 'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';
var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function getText(url) {
  var r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) {
    throw new Error('HTTP ' + r.status + ' ' +
      String(url).replace(/^https?:\/\//, '').slice(0, 60));
  }
  return r.text();
}

function strip(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  try {
    _urls = JSON.parse(await getText(URLS_JSON));
  } catch (e) {
    _urls = {};
  }
  return _urls;
}

// النطاق الحالي: قائمة نطاقات phisher98 أولًا، ثم urls.json، ثم الافتراضي
async function getBase() {
  try {
    var d = JSON.parse(await getText(DOMAINS_URL));
    if (d && d.HDHUB4u) {
      return String(d.HDHUB4u).replace(/\/$/, '');
    }
  } catch (e) {}

  var m = await getUrlsMap();
  if (m.hdhub4u) return String(m.hdhub4u).replace(/\/$/, '');
  return FALLBACK_BASE;
}

// بدون مفتاح TMDB: نستخدم خدمة aiometadata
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
    var tmdbUrls = [
      'https://www.themoviedb.org/' + kind + '/' + tmdbId + '?language=en-US',
      'https://www.themoviedb.org/' + kind + '/' + tmdbId,
      'https://www.themoviedb.org/' + kind + '/' + tmdbId + '/'
    ];

    for (var ti = 0; ti < tmdbUrls.length; ti++) {
      try {
        var tr = await fetch(tmdbUrls[ti], {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Referer': 'https://www.google.com/'
          }
        });

        if (!tr.ok) continue;

        var html = await tr.text();
        var t = /<title>\s*([^<]*?)\s*\((?:TV Series\s*)?(\d{4})/i.exec(html);

        if (t) {
          return { title: strip(t[1]), year: t[2], imdbId: '' };
        }
      } catch (e2) {}
    }
  } catch (e) {}

  // احتياطي أخير
  var stremioType = kind === 'tv' ? 'series' : 'movie';
  var res = JSON.parse(
    await getText(AIOMETA + '/' + stremioType + '/tmdb:' + tmdbId + '.json')
  );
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

    out.push({
      href: h ? h[1].replace(/&amp;/g, '&') : '',
      cls: c ? c[1] : '',
      text: strip(m[2])
    });
  }

  return out;
}

function pixelFinal(link) {
  if (/download/i.test(link)) return link;
  return baseOf(link) + '/api/file/' +
    link.substring(link.lastIndexOf('/') + 1) + '?download';
}

// HEAD مع متابعة التحويلات، ونأخذ الرابط النهائي
async function finalUrl(url) {
  try {
    var r = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': UA }
    });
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

  if (base !== latest) {
    newUrl = url.replace(base, latest);
    base = latest;
  }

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
    return {
      url: u,
      quality: quality,
      size: size,
      server: server || '',
      label: header,
      headers: {}
    };
  }

  var results = await Promise.all(btns.map(async function (b) {
    var l = b.href;
    var t = b.text;

    try {
      if (t.indexOf('FSL Server') !== -1) return [mk(l, 'FSL Server')];
      if (t.indexOf('FSLv2') !== -1) return [mk(l, 'FSLv2 Server')];
      if (t.indexOf('Mega Server') !== -1) return [mk(l, 'Mega Server')];

      // سيُستبعد لأن اسم السيرفر يحتوي على Download
      if (t.indexOf('Download File') !== -1) {
        return [mk(l, 'Download File')];
      }

      if (t.indexOf('BuzzServer') !== -1) {
        var r = await fetch(l + '/download', {
          headers: { 'User-Agent': UA, 'Referer': l }
        });
        var dl = r.headers.get('hx-redirect') || '';
        return dl ? [mk(baseOf(l) + dl, 'BuzzServer')] : [];
      }

      if (l.indexOf('pixeldra') !== -1) {
        return pixel ? [mk(pixelFinal(pixel), 'Pixeldrain')] : [];
      }

      if (t.indexOf('Server : 10Gbps') !== -1) {
        var f = await finalUrl(l);
        if (!f) return [];

        if (f.indexOf('link=') !== -1) {
          f = f.substring(f.indexOf('link=') + 5);
        }

        return [mk(f, 'Download')];
      }

      // Gofile: غير مدعوم حاليًا
    } catch (e) {}

    return [];
  }));

  return results.reduce(function (acc, r) {
    return acc.concat(r);
  }, []);
}

async function resolveGDFlix(url) {
  var base = baseOf(url);
  var latest = await latestBase(base, 'gdflix');
  var newUrl = url;

  if (base !== latest) {
    newUrl = url.replace(base, latest);
    base = latest;
  }

  var html = await getText(newUrl);
  var fileName = '';
  var fileSize = '';
  var lre = /<li[^>]*list-group-item[^>]*>([\s\S]*?)<\/li>/gi;
  var lm;

  while ((lm = lre.exec(html))) {
    var tx = strip(lm[1]);

    if (!fileName && tx.indexOf('Name : ') !== -1) {
      fileName = tx.substring(tx.indexOf('Name : ') + 7);
    }

    if (!fileSize && tx.indexOf('Size : ') !== -1) {
      fileSize = tx.substring(tx.indexOf('Size : ') + 7);
    }
  }

  var quality = qFrom(fileName);

  function mk(u, server) {
    return {
      url: u,
      quality: quality,
      size: fileSize,
      server: server || '',
      label: fileName,
      headers: {}
    };
  }

  var results = await Promise.all(anchors(html).map(async function (a) {
    var t = a.text;
    var l = a.href;

    if (!l) return [];

    try {
      if (t.indexOf('FSL V2') !== -1) return [mk(l, 'FSL V2')];

      // سيُستبعد لأن اسم السيرفر يحتوي على Download
      if (t.indexOf('DIRECT DL') !== -1) {
        return [mk(l, 'Direct Download')];
      }

      if (t.indexOf('DIRECT SERVER') !== -1) {
        return [mk(l, 'Direct')];
      }

      // سيُستبعد لأن اسم السيرفر يحتوي على Download
      if (t.indexOf('CLOUD DOWNLOAD [R2]') !== -1) {
        return [mk(l, 'Cloud Download')];
      }

      if (t.indexOf('GD Index') !== -1) {
        var out = [];

        for (var ty = 1; ty <= 2; ty++) {
          var pg = await getText(base + l + '?type=' + ty);

          anchors(pg).forEach(function (x) {
            if (/btn-success/.test(x.cls) && x.href) {
              out.push(mk(x.href, 'CF'));
            }
          });
        }

        return out;
      }

      if (t.indexOf('FAST CLOUD') !== -1) {
        var pg2 = await getText(base + l);
        var fm = /<div[^>]*card-body[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["']/i.exec(pg2);
        return fm ? [mk(fm[1], 'FAST CLOUD')] : [];
      }

      if (l.indexOf('pixeldra') !== -1) {
        return [mk(pixelFinal(l), 'Pixeldrain')];
      }

      if (t.indexOf('Instant DL') !== -1) {
        var loc = '';

        try {
          var r = await fetch(l, {
            headers: { 'User-Agent': UA },
            redirect: 'manual'
          });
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

  return results.reduce(function (acc, r) {
    return acc.concat(r);
  }, []);
}

async function resolveLink(url) {
  try {
    if (/gdflix|gdlink/i.test(url)) return await resolveGDFlix(url);
    if (/hubcloud|vcloud/i.test(url)) return await resolveHubCloud(url);
    if (/hubdrive/i.test(url)) return await resolveHubdrive(url);
  } catch (e) {
    _dbg.push(hostOf(url) + ': ' + (e && e.message ? e.message : e));
  }

  return [];
}

var _dbg = [];

// Hubdrive: صفحة فيها زر btn-success1 يقود إلى HubCloud
async function resolveHubdrive(url) {
  var r = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Referer': hostOfBase(url) + '/'
    }
  });

  if (!r.ok) {
    throw new Error('HTTP ' + r.status + ' ' +
      String(url).replace(/^https?:\/\//, '').slice(0, 40));
  }

  var html = await r.text();
  var a = anchors(html).filter(function (x) {
    return /btn-success1|btn-primary/.test(x.cls) &&
      x.href &&
      /^https?:/.test(x.href);
  })[0];

  if (!a) {
    _dbg.push(
      hostOfBase(url).replace(/^https?:\/\//, '') +
      ': no button in hubdrive page'
    );
    return [];
  }

  if (/hubdrive/i.test(a.href)) return [];
  return resolveLink(a.href);
}

function hostOfBase(u) {
  var m = /^(https?:\/\/[^\/]+)/i.exec(u);
  return m ? m[1] : u;
}

// ===== أدوات مساعدة لفك الروابط الوسيطة =====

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
    var a = str.charCodeAt(i);
    var b = str.charCodeAt(i + 1);
    var c = str.charCodeAt(i + 2);
    var n = (a << 16) |
      ((isNaN(b) ? 0 : b) << 8) |
      (isNaN(c) ? 0 : c);

    out += chars.charAt((n >> 18) & 63) +
      chars.charAt((n >> 12) & 63) +
      (isNaN(b) ? '=' : chars.charAt((n >> 6) & 63)) +
      (isNaN(c) ? '=' : chars.charAt(n & 63));
  }

  return out;
}

// getRedirectLinks: روابط وسيطة مثل greenmountmotors وhubcdn
async function getRedirectLinks(url) {
  try {
    var doc = await getText(url);
    var re = /s\('o','([A-Za-z0-9+\/=]+)'|ck\('_wp_http_\d+','([^']+)'/g;
    var parts = [];
    var m;

    while ((m = re.exec(doc))) {
      parts.push(m[1] || m[2]);
    }

    var combined = parts.join('');
    if (!combined) return '';

    var obj = JSON.parse(
      b64decode(rot13(b64decode(b64decode(combined))))
    );
    var encodedUrl = b64decode(obj.o || '').trim();
    var data = b64encode(obj.data || '').trim();
    var wp = String(obj.blog_url || '').trim();
    var direct = '';

    if (wp && data) {
      try {
        direct = strip(await getText(wp + '?re=' + data)).trim();
      } catch (e) {}
    }

    return encodedUrl || direct;
  } catch (e) {
    return '';
  }
}

function hostOf(u) {
  var m = /^https?:\/\/([^\/]+)/i.exec(u);
  return m ? m[1] : '?';
}

function divBlocks(html, cls) {
  var out = [];
  var startRe = new RegExp(
    '<div\\b[^>]*class=["\'][^"\']*\\b' + cls + '\\b[^"\']*["\'][^>]*>',
    'gi'
  );
  var m;

  while ((m = startRe.exec(html))) {
    var from = startRe.lastIndex;
    var depth = 1;
    var tagRe = /<(\/?)div\b[^>]*>/gi;
    tagRe.lastIndex = from;
    var t;

    while ((t = tagRe.exec(html))) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) break;
    }

    out.push({
      start: m.index,
      inner: html.substring(from, t ? t.index : html.length)
    });
  }

  return out;
}

// ===== 4KHDHub =====

var FALLBACK_4K = 'https://4khdhub.one';

async function base4k() {
  var m = await getUrlsMap();
  var v = m['4khdhub'] || m['4Khdhub'] || m['fourkhdhub'];
  return v ? String(v).replace(/\/$/, '') : FALLBACK_4K;
}

// بطاقات البحث: a يحتوي div.movie-card-content
async function searchCards(base, title) {
  var html = await getText(base + '/?s=' + encodeURIComponent(title));
  var out = [];
  var re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  var m;

  while ((m = re.exec(html))) {
    if (m[2].indexOf('movie-card-content') === -1) continue;

    var h = /href\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (h) {
      out.push({
        href: h[1].replace(/&amp;/g, '&'),
        text: strip(m[2]).toLowerCase()
      });
    }
  }

  return out;
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function blockLinks(inner) {
  var out = [];
  var re = /<a\b([^>]*)>/gi;
  var m;

  while ((m = re.exec(inner))) {
    var h = /href\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (h && /^https?:|^\//i.test(h[1])) {
      out.push(h[1].replace(/&amp;/g, '&'));
    }
  }

  return out;
}

// التشخيص معطّل لإخفاء 4KHDHub DEBUG
var DEBUG = false;

function debugStream(msg) {
  return [{
    name: '4KHDHub DEBUG',
    title: msg,
    url: 'https://example.com/debug.mp4',
    quality: 'Unknown',
    headers: {},
    provider: 'fourkhdhub'
  }];
}

async function getStreamsRaw(tmdbId, mediaType, season, episode) {
  var step = 'start';
  _dbg = [];

  function fail(m) {
    return DEBUG
      ? debugStream(m + (_dbg.length ? ' | ' + _dbg.slice(0, 3).join(' | ') : ''))
      : [];
  }

  try {
    step = 'base';
    var base = await base4k();

    step = 'meta (tmdb ' + tmdbId + ')';
    var meta = await getMeta(tmdbId, mediaType);
    if (!meta || !meta.title) return fail('no title from metadata');

    var isTv = mediaType === 'tv';
    var s = Number(season);
    var e = Number(episode);

    step = 'search "' + meta.title + '"';
    var cards = await searchCards(base, meta.title);
    var tl = meta.title.toLowerCase();

    var pick = cards.filter(function (c) {
      return c.text.indexOf(tl) !== -1 &&
        (!meta.year || c.text.indexOf(String(meta.year)) !== -1);
    })[0];

    if (!pick && isTv) {
      pick = cards.filter(function (c) {
        return c.text.indexOf(tl) !== -1;
      })[0];
    }

    if (!pick) {
      return fail(
        'no match "' + meta.title + '" ' + (meta.year || '') +
        ' @ ' + hostOf(base) + ' (cards=' + cards.length + ')'
      );
    }

    step = 'post page';
    var html = await getText(absUrl(base, pick.href));
    var raw = []; // { url, label }

    if (!isTv) {
      divBlocks(html, 'download-item').forEach(function (b) {
        blockLinks(b.inner).forEach(function (u) {
          raw.push({
            url: u,
            label: strip(b.inner).slice(0, 60)
          });
        });
      });
    } else {
      var tag = ('S' + pad2(s) + 'E' + pad2(e)).toLowerCase();

      divBlocks(html, 'episode-download-item').forEach(function (b) {
        var t = divBlocks(b.inner, 'episode-file-title')[0];

        if (!t || strip(t.inner).toLowerCase().indexOf(tag) === -1) {
          return;
        }

        divBlocks(b.inner, 'episode-links').forEach(function (l) {
          blockLinks(l.inner).forEach(function (u) {
            raw.push({
              url: u,
              label: strip(t.inner).slice(0, 60)
            });
          });
        });
      });
    }

    var seen = {};
    raw = raw.filter(function (r) {
      if (seen[r.url]) return false;
      seen[r.url] = true;
      return true;
    });

    if (!raw.length) {
      return fail('post "' + pick.text.slice(0, 40) +
        '" found but no download links');
    }

    step = 'resolve ' + raw.length + ' links';
    var hosts = {};

    var results = await Promise.all(raw.map(async function (r) {
      var target = absUrl(base, r.url);

      if (!/hubcloud|hubdrive/i.test(target)) {
        var red = await getRedirectLinks(target);
        if (!red) return [];
        target = red;
      }

      var h = hostOf(target);
      hosts[h] = (hosts[h] || 0) + 1;

      var res = await resolveLink(target);

      // استبعاد السيرفرات التي يحتوي اسمها على Download
      return res
        .filter(function (x) {
          return !/download/i.test(String(x.server || ''));
        })
        .map(function (x) {
          return {
            name: '4KHDHub',
            title: meta.title +
              (x.server ? ' • ' + x.server : '') +
              (x.size ? ' • ' + x.size : '') +
              (r.label ? ' • ' + r.label : ''),
            url: x.url,
            quality: x.quality || 'Unknown',
            headers: x.headers || {},
            provider: 'fourkhdhub'
          };
        });
    }));

    var out = results.reduce(function (acc, r) {
      return acc.concat(r);
    }, []);

    if (!out.length) {
      var hs = Object.keys(hosts)
        .map(function (k) { return k + ' x' + hosts[k]; })
        .join(', ');

      return fail('found ' + raw.length +
        ' links, none playable. hosts: ' + (hs || 'none'));
    }

    return out;
  } catch (err) {
    return fail('ERR at ' + step + ': ' +
      (err && err.message ? err.message : err));
  }
}

// إخفاء جودتي 720p و480p
var HIDE_QUALITIES = ['720p', '480p'];

function qualityNum(q) {
  var m = /(\d{3,4})/.exec(String(q || ''));
  if (m) return parseInt(m[1], 10);
  if (/4k|uhd/i.test(String(q))) return 2160;
  return 0;
}

function finalizeStreams(list) {
  list = list || [];

  var real = list.filter(function (s) {
    return !(s && /DEBUG/.test(String(s.name || '')));
  });

  real = real.filter(function (s) {
    var q = qualityNum(s.quality) || qualityNum(s.title);
    return HIDE_QUALITIES.map(qualityNum).indexOf(q) === -1;
  });

  real.forEach(function (s, i) {
    s.__i = i;
  });

  real.sort(function (a, b) {
    var d = (qualityNum(b.quality) || qualityNum(b.title)) -
      (qualityNum(a.quality) || qualityNum(a.title));
    return d !== 0 ? d : a.__i - b.__i;
  });

  real.forEach(function (s) {
    delete s.__i;
  });

  // لا نعيد نتائج DEBUG
  return real;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  return finalizeStreams(
    await getStreamsRaw(tmdbId, mediaType, season, episode)
  );
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getStreams: getStreams };
} else {
  global.getStreams = getStreams;
}
