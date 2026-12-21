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
  try {
    _urls = JSON.parse(await getText(URLS_JSON));
  } catch (e) {
    _urls = {};
  }
  return _urls;
}

async function getBase() {
  var m = await getUrlsMap();
  if (m.moviesdrive) return String(m.moviesdrive).replace(/\/$/, '');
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

// البحث: نفس search.php المستخدم في الإضافة الأصلية
async function findPage(base, meta) {
  var res = JSON.parse(
    await getText(base + '/search.php?q=' + encodeURIComponent(meta.title) + '&page=1')
  );
  var nt = norm(meta.title);

  var cands = (res.hits || [])
    .map(function (h) { return h.document; })
    .filter(function (d) {
      return d && norm(d.post_title).indexOf(nt) !== -1;
    });

  var fallback = null;
  var first = null;

  for (var i = 0; i < Math.min(cands.length, 4); i++) {
    var url = base + cands[i].permalink;
    var html = await getText(url);

    if (meta.imdbId && html.indexOf(meta.imdbId) !== -1) {
      return { url: url, html: html };
    }

    if (!first) first = { url: url, html: html };

    if (!fallback && meta.year &&
        String(cands[i].post_title).indexOf(meta.year) !== -1) {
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
      if (a) {
        out.push({
          href: a[1],
          text: strip(a[2]),
          heading: heading
        });
      }
    } else {
      heading = strip(m[2]);
    }
  }

  return out.filter(function (b) {
    return !/zip/i.test(b.text);
  });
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

  var hasMarkers = tokens.some(function (t) {
    return t.text && /Ep\s?\d{2}/.test(t.text);
  });

  var map = {};
  var ep = 1;
  var started = false;

  tokens.forEach(function (t) {
    if (t.text) {
      var em = /Ep\s?(\d{2})/.exec(t.text);
      if (em) {
        ep = parseInt(em[1], 10);
        started = true;
      }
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

      // سيُخفى هذا السيرفر لأن اسمه يحتوي على Download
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

    if (!fileName && tx.indexOf('Name') !== -1 &&
        tx.indexOf('Name : ') !== -1) {
      fileName = tx.substring(tx.indexOf('Name : ') + 7);
    }

    if (!fileSize && tx.indexOf('Size') !== -1 &&
        tx.indexOf('Size : ') !== -1) {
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

      // سيُخفى هذا السيرفر لأن اسمه يحتوي على Download
      if (t.indexOf('DIRECT DL') !== -1) {
        return [mk(l, 'Direct Download')];
      }

      if (t.indexOf('DIRECT SERVER') !== -1) {
        return [mk(l, 'Direct')];
      }

      // سيُخفى هذا السيرفر لأن اسمه يحتوي على Download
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
    if (/hubcloud/i.test(url)) return await resolveHubCloud(url);
  } catch (e) {}

  return [];
}

// التشخيص معطّل لإخفاء MoviesDrive DEBUG
var DEBUG = false;

function debugStream(msg) {
  return [{
    name: 'MoviesDrive DEBUG',
    title: msg,
    url: 'https://example.com/debug.mp4',
    quality: 'Unknown',
    headers: {},
    provider: 'moviesdrive'
  }];
}

async function getStreamsRaw(tmdbId, mediaType, season, episode) {
  var step = 'start';

  function fail(m) {
    return DEBUG ? debugStream(m) : [];
  }

  try {
    step = 'base';
    var base = await getBase();

    step = 'meta (tmdb ' + tmdbId + ')';
    var meta = await getMeta(tmdbId, mediaType);
    if (!meta || !meta.title) return fail('no title from metadata');

    step = 'search "' + meta.title + '"';
    var page = await findPage(base, meta);

    if (!page) {
      return fail(
        'no search match for "' + meta.title + '" ' +
        (meta.year || '') + ' @ ' + base
      );
    }

    step = 'links';
    var buttons = parseButtons(page.html);
    var links = []; // { url, label }

    if (mediaType === 'tv') {
      var s = Number(season);
      var e = Number(episode);

      for (var i = 0; i < buttons.length; i++) {
        var b = buttons[i];
        var sm = /(?:Season |S)(\d+)/.exec(b.heading);

        if (!sm || Number(sm[1]) !== s) continue;

        var eps = parseEpisodes(await getText(b.href));
        (eps[e] || []).forEach(function (u) {
          links.push({ url: u, label: b.text });
        });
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

    if (!links.length) {
      return fail(
        'page found but no hubcloud/gdflix links (buttons=' +
        buttons.length + ') ' + page.url
      );
    }

    step = 'resolve ' + links.length + ' links';

    var results = await Promise.all(links.map(async function (l) {
      var res = await resolveLink(l.url);

      // استبعاد السيرفرات التي يحتوي اسمها على Download
      return res
        .filter(function (r) {
          return !/download/i.test(String(r.server || ''));
        })
        .map(function (r) {
          return {
            name: 'MoviesDrive',
            title: meta.title +
              (r.server ? ' • ' + r.server : '') +
              (r.size ? ' • ' + r.size : '') +
              ' • ' + (r.label || l.label),
            url: r.url,
            quality: r.quality || qualityOf(l.label),
            headers: r.headers || {},
            provider: 'moviesdrive'
          };
        });
    }));

    var out = results.reduce(function (acc, r) {
      return acc.concat(r);
    }, []);

    if (!out.length) {
      return fail('found ' + links.length + ' links but extractors returned nothing');
    }

    return out;
  } catch (e) {
    return fail('ERR at ' + step + ': ' + (e && e.message ? e.message : e));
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
