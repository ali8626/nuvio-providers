var DEBUG = true;
var HIDE_QUALITIES = []; // مثال: ["2160p"] لإخفاء جودات معينة
var TMDB_API_KEY = ""; // اختياري: ضع مفتاح TMDB هنا إن توفر، وإلا يُستخدم Cinemeta ثم صفحة TMDB

var VEGA_SITES = [
  { id: "v", label: "Vegamovies", base: "https://vegamovies.lease", aliases: ["vegamovies.lease", "new1.vegamovies.lease"] },
  { id: "r", label: "Rogmovies", base: "https://rogmovies.autos", aliases: ["rogmovies.autos", "rogmovies.im", "rogmovies.one", "rogmovies.asia"] }
];

var DEAD_HOSTS_RE = /megaup|viking|vik1ng|telegram|t\.me/i;
var BUTTON_JUNK_RE = /vglist|t\.me|telegram|imdb\.com|google\.com\/search|whatsapp|share|facebook|twitter|pinterest|report|hubcloud\.(foo|cx)|\/admin|login|signup|\bidm\b|\bida\b|category|\/tag\/|\/author\/|\/page\//i;
var TRUSTED_CDN_RE = /\.r2\.dev|\.r2\.cloudflarestorage\.com|pixeldrain\.dev\/api|googleusercontent\.com|video-downloads\.googleusercontent/i;
var DRIVE_PAGE_CACHE = {};

function browserHeaders(referer) {
  var h = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9"
  };
  if (referer) h["Referer"] = referer;
  return h;
}

function originOf(url) {
  try {
    var u = new URL(url);
    return u.protocol + "//" + u.host;
  } catch (e) {
    var m = String(url || "").match(/^(https?:\/\/[^\/\?#]+)/i);
    return m ? m[1] : "";
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (e) {
    var m = String(url || "").match(/^https?:\/\/([^\/\?#]+)/i);
    return m ? m[1].toLowerCase() : "";
  }
}

function decodeB64(str) {
  try {
    if (typeof atob === "function") return atob(str.trim());
    if (typeof Buffer !== "undefined") return Buffer.from(str.trim(), "base64").toString("utf8");
  } catch (e) {}
  return null;
}

function decodeDoubleB64(str) {
  var once = decodeB64(str);
  if (!once) return null;
  return decodeB64(once);
}

function stripTags(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#8211;/g, "-")
    .replace(/&#8217;/g, "'")
    .replace(/&#038;|&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanTitle(raw) {
  var t = stripTags(raw)
    .replace(/\s*~\s*VeGaMovies.*$/i, "")
    .replace(/\s*~\s*RogMovies.*$/i, "")
    .replace(/\s*~\s*.*$/, "")
    .replace(/^\s*download\s+/i, "")
    .replace(/\s+all episodes.*$/i, "")
    .replace(/\s*\|\s*(480p|720p|1080p|2160p|4K).*$/i, "")
    .replace(/\s*[-–]\s*(480p|720p|1080p|2160p|4K).*$/i, "")
    .trim();
  var m = t.match(/^(.*?)\s*\((\d{4})\)\s*(.*)$/);
  if (m) {
    t = m[3].trim() ? (m[1].trim() + " (" + m[2] + ")") : m[1].trim();
  }
  return t.replace(/\s+/g, " ").trim();
}

function looksLikeSeries(raw) {
  var s = String(raw || "");
  return /\bseason\s*\d|\bS\d{1,2}\s*[-+Ee]|\bS\d{1,2}\b.*\bS\d{1,2}\b|complete series|\(S\d/i.test(s) ||
    (/series/i.test(s) && !/web series/i.test(s)) ||
    /tv show/i.test(s);
}

function qualityNumFromText(text) {
  var s = String(text || "");
  var m = s.match(/(\d{3,4})[pP]/);
  if (m) return parseInt(m[1], 10);
  var low = s.toLowerCase();
  if (low.indexOf("8k") !== -1) return 4320;
  if (low.indexOf("4k") !== -1 || low.indexOf("uhd") !== -1) return 2160;
  if (low.indexOf("2k") !== -1) return 1440;
  return 0;
}

function isServerLink(href) {
  if (!href || !/^https?:\/\//i.test(href)) return false;
  if (DEAD_HOSTS_RE.test(href)) return false;
  var h = href.toLowerCase();
  return (
    h.indexOf("nexdrive") !== -1 ||
    h.indexOf("vcloud") !== -1 ||
    h.indexOf("vegadrive") !== -1 ||
    h.indexOf("fastdl") !== -1 ||
    h.indexOf("filebee") !== -1 ||
    h.indexOf("filepress") !== -1 ||
    h.indexOf("fpgo") !== -1 ||
    h.indexOf("gofile") !== -1 ||
    h.indexOf("hubcloud") !== -1 ||
    h.indexOf("pixeldrain") !== -1 ||
    h.indexOf("gpdl") !== -1 ||
    h.indexOf(".r2.dev") !== -1 ||
    h.indexOf(".r2.cloudflarestorage.com") !== -1 ||
    h.indexOf("buzzserver") !== -1 ||
    h.indexOf("10gbps") !== -1
  );
}

async function safeFetchText(url, opts, debugCollector) {
  try {
    var res = await fetch(url, opts || {});
    var txt = await res.text();
    if (!res.ok) {
      if (debugCollector) debugCollector.push(hostOf(url) + ": HTTP " + res.status);
      return null;
    }
    var low = txt.toLowerCase();
    if (low.indexOf("just a moment") !== -1 && low.indexOf("challenge-platform") !== -1) {
      if (debugCollector) debugCollector.push(hostOf(url) + ": CF challenge");
      return null;
    }
    return txt;
  } catch (e) {
    if (debugCollector) debugCollector.push(hostOf(url) + ": fetch error");
    return null;
  }
}

async function getTmdbMeta(tmdbId, mediaType, dbg) {
  var type = (mediaType === "tv") ? "tv" : "movie";
  var stremType = (type === "tv") ? "series" : "movie";

  if (TMDB_API_KEY) {
    var apiUrl = "https://api.themoviedb.org/3/" + type + "/" + encodeURIComponent(tmdbId) + "?api_key=" + encodeURIComponent(TMDB_API_KEY);
    var rawJson = await safeFetchText(apiUrl, { headers: { "Accept": "application/json" } }, dbg);
    if (rawJson) {
      try {
        var j = JSON.parse(rawJson);
        var title = j.title || j.name || "";
        var date = j.release_date || j.first_air_date || "";
        var year = date.match(/^(\d{4})/) ? date.match(/^(\d{4})/)[1] : "";
        if (title) return { title: title, year: year };
      } catch (e) {}
    }
  }

  var cineUrl = "https://v3-cinemeta.strem.io/meta/" + stremType + "/tmdb:" + encodeURIComponent(tmdbId) + ".json";
  var cineJson = await safeFetchText(cineUrl, { headers: { "Accept": "application/json" } }, dbg);
  if (cineJson) {
    try {
      var cData = JSON.parse(cineJson);
      var metaObj = cData && cData.meta ? cData.meta : null;
      if (metaObj && metaObj.name) {
        var yStr = "";
        var yrMatch = String(metaObj.year || metaObj.releaseInfo || "").match(/(\d{4})/);
        if (yrMatch) yStr = yrMatch[1];
        return { title: String(metaObj.name).trim(), year: yStr };
      }
    } catch (e) {}
  }

  var pageUrl = "https://www.themoviedb.org/" + type + "/" + encodeURIComponent(tmdbId);
  var html = await safeFetchText(pageUrl, { headers: browserHeaders("https://www.themoviedb.org/") }, dbg);
  if (!html) return null;
  var tMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!tMatch) return null;
  var pageTitle = stripTags(tMatch[1]).replace(/\s*[-—|]\s*The Movie Database.*$/i, "").trim();
  var yMatch = pageTitle.match(/\((\d{4})\)/);
  var yearStr = yMatch ? yMatch[1] : "";
  var clean = pageTitle.replace(/\(\d{4}\)/g, "").trim();
  return clean ? { title: clean, year: yearStr } : null;
}

async function fetchDrivePageCached(url, dbg) {
  if (!url) return null;
  if (DRIVE_PAGE_CACHE[url]) return DRIVE_PAGE_CACHE[url];

  var referers = [
    "https://nexdrive.beer/",
    originOf(url) + "/",
    "https://vegamovies.lease/"
  ];

  for (var i = 0; i < referers.length; i++) {
    var h = browserHeaders(referers[i]);
    h["Upgrade-Insecure-Requests"] = "1";
    var html = await safeFetchText(url, { headers: h }, dbg);
    if (!html) continue;
    if (/file (is )?deleted|not found/i.test(html)) {
      if (dbg) dbg.push(hostOf(url) + ": deleted/not found");
      return null;
    }
    DRIVE_PAGE_CACHE[url] = html;
    return html;
  }
  return null;
}

async function searchSite(site, query, dbg) {
  var url = site.base + "/ts-search.php?q=" + encodeURIComponent(query) + "&page=1";
  var txt = await safeFetchText(url, { headers: browserHeaders(site.base + "/") }, dbg);
  if (!txt) return [];
  try {
    var data = JSON.parse(txt);
    var hits = data.hits || [];
    var out = [];
    for (var i = 0; i < hits.length; i++) {
      var doc = (hits[i] && hits[i].document) ? hits[i].document : null;
      if (!doc || !doc.permalink) continue;
      out.push({
        site: site,
        title: cleanTitle(doc.post_title || ""),
        rawTitle: stripTags(doc.post_title || ""),
        url: doc.permalink
      });
    }
    return out;
  } catch (e) {
    if (dbg) dbg.push(site.id + ": bad json");
    return [];
  }
}

function pickBestCandidate(candidates, meta, isTv) {
  if (!candidates || !candidates.length) return null;
  var targetTitle = (meta.title || "").toLowerCase();
  var targetYear = meta.year || "";
  var best = null;
  var bestScore = -999;

  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    var score = 0;
    var low = (c.title + " " + c.rawTitle).toLowerCase();
    if (targetTitle && low.indexOf(targetTitle) !== -1) score += 10;
    if (targetYear && low.indexOf(targetYear) !== -1) score += 6;
    var cIsSeries = looksLikeSeries(c.rawTitle) || /season/i.test(c.url);
    if (isTv && cIsSeries) score += 5;
    if (!isTv && !cIsSeries) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best || candidates[0];
}

function extractAnchorLinks(html) {
  var links = [];
  var re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var href = (m[1] || "").trim().replace(/&#038;|&amp;/g, "&");
    var label = stripTags(m[2] || "");
    if (!isServerLink(href)) continue;
    if (BUTTON_JUNK_RE.test(href) || (label && BUTTON_JUNK_RE.test(label))) continue;
    if (/batch|zip\b/i.test(label)) continue;
    links.push({ label: label, href: href });
  }
  return links;
}

function parseDetailGroups(html, isTv, season) {
  var groups = [];
  var qRe = /\b(2160p|4K|1080p|720p|480p|60FPS)\b/i;
  var parts = html.split(/<h[1-5][^>]*>[\s\S]*?<\/h[1-5]>/i);
  var headings = html.match(/<h[1-5][^>]*>[\s\S]*?<\/h[1-5]>/gi) || [];

  for (var i = 0; i < headings.length; i++) {
    var hText = stripTags(headings[i]);
    if (!hText || /info|synopsis|screenshot|comment|download/i.test(hText)) continue;
    var qMatch = hText.match(qRe);
    if (!qMatch) continue;
    if (isTv && season) {
      var sMatch = hText.match(/(?:season|part|\bS)\s*0*(\d{1,2})/i);
      if (sMatch && parseInt(sMatch[1], 10) !== parseInt(season, 10)) continue;
    }
    var blockHtml = parts[i + 1] || "";
    var found = extractAnchorLinks(blockHtml);
    if (found.length) {
      groups.push({
        label: hText,
        qualityNum: qualityNumFromText(qMatch[1]),
        urls: found.map(function (x) { return x.href; })
      });
    }
  }

  if (!groups.length) {
    var allLinks = extractAnchorLinks(html);
    if (allLinks.length) {
      groups.push({
        label: "1080p",
        qualityNum: 1080,
        urls: allLinks.map(function (x) { return x.href; })
      });
    }
  }
  return groups;
}

function parseDrivePage(html, episode) {
  var result = { servers: [], episodes: {} };
  var epHeadingRe = /<h[3-5][^>]*>[\s\S]*?episodes?\s*:?\s*0*(\d{1,3})[\s\S]*?<\/h[3-5]>/gi;
  var m;
  var hasEpSections = false;

  while ((m = epHeadingRe.exec(html)) !== null) {
    hasEpSections = true;
    var epNum = parseInt(m[1], 10);
    var after = html.slice(m.index + m[0].length);
    var nextH = after.search(/<h[3-5][^>]*>/i);
    var sectionHtml = nextH !== -1 ? after.slice(0, nextH) : after.slice(0, 8000);
    var secLinks = extractAnchorLinks(sectionHtml);
    if (secLinks.length && !result.episodes[epNum]) {
      result.episodes[epNum] = secLinks;
    }
  }

  if (episode && hasEpSections) {
    result.servers = result.episodes[parseInt(episode, 10)] || [];
  } else {
    result.servers = extractAnchorLinks(html);
  }
  return result;
}

function pixelApi(href) {
  var clean = href.split("?")[0].split("#")[0];
  var id = clean.split("/").pop();
  return originOf(href) + "/api/file/" + id;
}

async function gpdlDirect(url) {
  var cur = url;
  for (var i = 0; i < 5; i++) {
    var res = await fetch(cur, { headers: browserHeaders(), redirect: "manual" });
    var loc = res.headers.get("location");
    if (!loc || res.status < 301 || res.status > 308) break;
    cur = /^https?:\/\//i.test(loc) ? loc : (originOf(cur) + (loc.charAt(0) === "/" ? "" : "/") + loc);
  }
  var q = cur.split("?")[1] || "";
  var pairs = q.split("&");
  for (var j = 0; j < pairs.length; j++) {
    var idx = pairs[j].indexOf("=");
    if (idx !== -1 && pairs[j].slice(0, idx) === "link") {
      var val = pairs[j].slice(idx + 1);
      try { val = decodeURIComponent(val); } catch (e) {}
      if (/^https?:\/\//i.test(val)) return val;
    }
  }
  return null;
}

async function fastdlDirect(url) {
  var html = await safeFetchText(url, { headers: browserHeaders() });
  if (!html) return null;
  var m = html.match(/var\s+reurl\s*=\s*"([^"]+)"/i) || html.match(/'(https:\/\/fastdl[^']*dl\.php\?link=[^']+)'/i);
  if (!m) return null;
  var reurl = m[1];
  var rMatch = reurl.match(/[?&]r=([A-Za-z0-9+/=_-]+)/);
  var carrier = reurl;
  if (rMatch) {
    var b64 = rMatch[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var dec = decodeB64(b64);
    if (dec) carrier = dec;
  }
  var lMatch = carrier.match(/link=(https?:\/\/[^&"']+)/i);
  if (!lMatch) return null;
  try {
    var direct = decodeURIComponent(lMatch[1]);
    return /^https?:\/\//i.test(direct) ? direct : null;
  } catch (e) {
    return null;
  }
}

async function filepressDirect(url) {
  var m = url.match(/\/file\/([a-f0-9]{16,40})/i);
  if (!m) return null;
  var id = m[1];
  var bases = ["https://new4.filepress.lat", "https://filebee.xyz"];
  for (var b = 0; b < bases.length; b++) {
    var base = bases[b];
    try {
      var r1 = await fetch(base + "/api/file/downlaod/", {
        method: "POST",
        headers: {
          "User-Agent": browserHeaders()["User-Agent"],
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Origin": base,
          "Referer": base + "/"
        },
        body: JSON.stringify({ captchaValue: "", id: id, method: "indexDownlaod" })
      });
      if (!r1.ok) continue;
      var j1 = await r1.json();
      if (!j1 || !j1.status || typeof j1.data !== "string") continue;
      var r2 = await fetch(base + "/api/file/downlaod2/", {
        method: "POST",
        headers: {
          "User-Agent": browserHeaders()["User-Agent"],
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Origin": base,
          "Referer": base + "/"
        },
        body: JSON.stringify({ captchaValue: null, id: j1.data, method: "indexDownlaod" })
      });
      if (!r2.ok) continue;
      var j2 = await r2.json();
      if (j2 && j2.status && j2.data) {
        if (typeof j2.data === "string" && /^https?:\/\//i.test(j2.data)) return j2.data;
        if (Array.isArray(j2.data)) {
          for (var k = 0; k < j2.data.length; k++) {
            if (typeof j2.data[k] === "string" && /^https?:\/\//i.test(j2.data[k])) return j2.data[k];
          }
        }
      }
    } catch (e) {}
  }
  return null;
}

async function gofileDirect(url) {
  var code = url.split("/").pop().split("#")[0].split("?")[0];
  if (!code) return null;
  try {
    var api = "https://api.gofile.io";
    var accRes = await fetch(api + "/accounts", { method: "POST" });
    var accJson = await accRes.json();
    var token = accJson && accJson.data && accJson.data.token;
    if (!token) return null;
    var wt = "";
    try {
      var jsTxt = await safeFetchText(api + "/dist/js/global.js");
      var wtm = jsTxt && jsTxt.match(/appdata\.wt\s*=\s*["']([^"']+)["']/);
      if (wtm) wt = wtm[1];
    } catch (e) {}
    var cUrl = api + "/contents/" + encodeURIComponent(code) + "?wt=" + encodeURIComponent(wt || token);
    var cRes = await fetch(cUrl, { headers: { "Authorization": "Bearer " + token } });
    var cJson = await cRes.json();
    var children = cJson && cJson.data && cJson.data.children;
    if (!children) return null;
    var best = null;
    var bestSize = -1;
    var keys = Object.keys(children);
    for (var i = 0; i < keys.length; i++) {
      var ch = children[keys[i]];
      if (!ch) continue;
      if (/\.(zip|rar|7z)\s*$/i.test(ch.name || "")) continue;
      if (!ch.link || !/^https?:\/\//i.test(ch.link)) continue;
      var sz = Number(ch.size || 0);
      if (sz > bestSize) {
        bestSize = sz;
        best = ch.link;
      }
    }
    return best;
  } catch (e) {
    return null;
  }
}

async function hubcloudServers(url) {
  var html = await safeFetchText(url, { headers: browserHeaders() });
  if (!html) return [];
  if (/\.(zip|rar|7z)\s*<\/div>/i.test(html)) return [];
  var genMatch = html.match(/<a[^>]*href\s*=\s*["']([^"']+)["'][^>]*>[\s\S]*?generate[\s\S]*?<\/a>/i);
  if (!genMatch) return [];
  var genHref = genMatch[1].trim().replace(/&#038;|&amp;/g, "&");
  var genUrl = /^https?:\/\//i.test(genHref) ? genHref : (originOf(url) + (genHref.charAt(0) === "/" ? "" : "/") + genHref);
  var genHtml = await safeFetchText(genUrl, { headers: browserHeaders(url) });
  if (!genHtml) return [];
  var found = extractAnchorLinks(genHtml);
  var out = [];
  for (var i = 0; i < found.length; i++) {
    var resolved = await resolveHost(found[i].href);
    for (var j = 0; j < resolved.length; j++) out.push(resolved[j]);
  }
  return out;
}

async function vcloudServers(url, dbg) {
  var h = browserHeaders();
  h["Cookie"] = "xla=s4t";
  var html = await safeFetchText(url, { headers: h }, dbg);
  if (!html) return [];
  var m2 = html.match(/var\s+url\s*=\s*atob\s*\(\s*atob\s*\(\s*['"]([^'"]+)['"]/i);
  var target = m2 ? decodeDoubleB64(m2[1]) : null;
  if (!target) {
    var m1 = html.match(/var\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
    if (m1) target = m1[1];
  }
  if (!target) return [];
  var vh = browserHeaders(originOf(target));
  vh["Cookie"] = "xla=s4t";
  var pageHtml = await safeFetchText(target, { headers: vh }, dbg);
  if (!pageHtml) return [];
  var found = extractAnchorLinks(pageHtml);
  var out = [];
  for (var i = 0; i < found.length; i++) {
    var resolved = await resolveHost(found[i].href);
    for (var j = 0; j < resolved.length; j++) out.push(resolved[j]);
  }
  var pxl = pageHtml.match(/var\s+pxl\s*=\s*["']([^"']*pixeldrain[^"']*)["']/i);
  if (pxl) out.push({ name: "PixelDrain", url: pixelApi(pxl[1]) });
  return out;
}

async function resolveHost(href, dbg) {
  if (!href || !/^https?:\/\//i.test(href) || DEAD_HOSTS_RE.test(href)) return [];
  var h = hostOf(href);
  var low = href.toLowerCase();
  try {
    if (h.indexOf("vcloud") !== -1) return await vcloudServers(href, dbg);
    if (h.indexOf("hubcloud") !== -1) return await hubcloudServers(href);
    if (h.indexOf("fastdl") !== -1) {
      var f = await fastdlDirect(href);
      return f ? [{ name: "G-Direct", url: f }] : [];
    }
    if (h.indexOf("filebee") !== -1 || h.indexOf("filepress") !== -1 || h.indexOf("fpgo") !== -1) {
      var fp = await filepressDirect(href);
      return fp ? [{ name: "Filepress", url: fp }] : [];
    }
    if (h.indexOf("gofile") !== -1) {
      var gf = await gofileDirect(href);
      return gf ? [{ name: "GoFile", url: gf }] : [];
    }
    if (h.indexOf("gpdl") !== -1) {
      var gp = await gpdlDirect(href);
      return gp ? [{ name: "10Gbps", url: gp }] : [];
    }
    if (low.indexOf(".r2.cloudflarestorage.com") !== -1) return [{ name: "FSLv2", url: href }];
    if (low.indexOf(".r2.dev") !== -1) return [{ name: "FSL", url: href }];
    if (low.indexOf("pixeldrain") !== -1) return [{ name: "PixelDrain", url: pixelApi(href) }];
    return [];
  } catch (e) {
    return [];
  }
}

async function isLinkAlive(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (TRUSTED_CDN_RE.test(url)) return true;
  try {
    var h = browserHeaders();
    h["Range"] = "bytes=0-1023";
    var res = await fetch(url, { headers: h });
    var ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.indexOf("text/html") !== -1) return false;
    return res.status >= 200 && res.status < 400;
  } catch (e) {
    return false;
  }
}

function finalizeStreams(streams, debugTitle) {
  var filtered = streams.filter(function (s) {
    return HIDE_QUALITIES.indexOf(s.quality) === -1;
  });
  filtered.sort(function (a, b) {
    return qualityNumFromText(b.quality) - qualityNumFromText(a.quality);
  });
  if (DEBUG && !filtered.length && debugTitle) {
    filtered.push({
      name: "VegaMovies DEBUG",
      title: debugTitle,
      url: "https://example.com/debug.mp4",
      quality: "1080p",
      headers: {},
      provider: "vegamovies"
    });
  }
  return filtered;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  DRIVE_PAGE_CACHE = {};
  var dbg = [];
  var isTv = mediaType === "tv";
  try {
    var meta = await getTmdbMeta(tmdbId, mediaType, dbg);
    if (!meta || !meta.title) {
      return finalizeStreams([], "tmdb lookup failed for id " + tmdbId + (dbg.length ? " | " + dbg.join("; ") : ""));
    }

    var candidates = [];
    for (var s = 0; s < VEGA_SITES.length; s++) {
      var found = await searchSite(VEGA_SITES[s], meta.title + (meta.year ? " " + meta.year : ""), dbg);
      for (var k = 0; k < found.length; k++) candidates.push(found[k]);
    }
    if (!candidates.length) {
      for (var s2 = 0; s2 < VEGA_SITES.length; s2++) {
        var found2 = await searchSite(VEGA_SITES[s2], meta.title, dbg);
        for (var k2 = 0; k2 < found2.length; k2++) candidates.push(found2[k2]);
      }
    }

    var best = pickBestCandidate(candidates, meta, isTv);
    if (!best) {
      return finalizeStreams([], 'no match "' + meta.title + '" ' + (meta.year || "") + (dbg.length ? " | " + dbg.join("; ") : ""));
    }

    var pageHtml = await safeFetchText(best.url, { headers: browserHeaders(best.site.base + "/") }, dbg);
    if (!pageHtml) {
      return finalizeStreams([], "post fetch failed @ " + best.site.id + (dbg.length ? " | " + dbg.join("; ") : ""));
    }

    var groups = parseDetailGroups(pageHtml, isTv, season);
    if (!groups.length) {
      return finalizeStreams([], "post found but no download groups @ " + best.site.id);
    }

    var rawCandidates = [];
    for (var g = 0; g < groups.length; g++) {
      var grp = groups[g];
      var qLabel = grp.qualityNum ? (grp.qualityNum + "p") : "1080p";
      for (var u = 0; u < grp.urls.length; u++) {
        var hopUrl = grp.urls[u];
        var dHtml = await fetchDrivePageCached(hopUrl, dbg);
        if (!dHtml) continue;
        var parsedDrive = parseDrivePage(dHtml, isTv ? episode : null);
        for (var sv = 0; sv < parsedDrive.servers.length; sv++) {
          var targetHref = parsedDrive.servers[sv].href;
          if (/nexdrive/i.test(targetHref)) {
            var subHtml = await fetchDrivePageCached(targetHref, dbg);
            if (!subHtml) continue;
            var subDrive = parseDrivePage(subHtml, isTv ? episode : null);
            for (var x = 0; x < subDrive.servers.length; x++) {
              rawCandidates.push({ href: subDrive.servers[x].href, quality: qLabel });
            }
          } else {
            rawCandidates.push({ href: targetHref, quality: qLabel });
          }
        }
      }
    }

    var streams = [];
    var seen = {};
    for (var r = 0; r < rawCandidates.length; r++) {
      var item = rawCandidates[r];
      var resolvedList = await resolveHost(item.href, dbg);
      for (var z = 0; z < resolvedList.length; z++) {
        var srv = resolvedList[z];
        if (!srv.url || seen[srv.url]) continue;
        var alive = await isLinkAlive(srv.url);
        if (!alive) {
          dbg.push(srv.name + " dead");
          continue;
        }
        seen[srv.url] = true;
        streams.push({
          name: "VegaMovies - " + srv.name,
          title: meta.title + (meta.year ? " (" + meta.year + ")" : "") + " - " + item.quality + " - " + srv.name,
          url: srv.url,
          quality: item.quality,
          headers: srv.headers || {},
          provider: "vegamovies"
        });
      }
    }

    if (!streams.length) {
      return finalizeStreams([], "found " + rawCandidates.length + " links, none playable | " + (dbg.join(" | ") || "no details"));
    }
    return finalizeStreams(streams, "");
  } catch (err) {
    return finalizeStreams([], "exception: " + (err && err.message ? err.message : String(err)));
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
} else {
  this.getStreams = getStreams;
}
