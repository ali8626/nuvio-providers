
// FourKHDHub extractor
// Hubdrive / HubCloud

var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

async function request(url, options) {
  var opts = options || {};
  opts.headers = Object.assign({ 'User-Agent': UA }, opts.headers || {});
  var response = await fetch(url, opts);
  if (!response.ok && ![301, 302, 303, 307, 308].includes(response.status)) {
    throw new Error('HTTP ' + response.status);
  }
  return response;
}

async function getText(url, options) {
  return (await request(url, options)).text();
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, function (_, n) {
      return String.fromCharCode(Number(n));
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function absoluteUrl(base, link) {
  if (!link) return '';
  try {
    return new URL(link, base).toString();
  } catch (e) {
    return link;
  }
}

function baseOf(url) {
  try {
    var u = new URL(url);
    return u.protocol + '//' + u.host;
  } catch (e) {
    return '';
  }
}

function qualityOf(text) {
  var match = /(\d{3,4})\s*[pP]/.exec(String(text || ''));
  return match ? parseInt(match[1], 10) : 2160;
}

function cleanTitle(title) {
  var parts = String(title || '').split(/[.\-_]/);
  var tags = [
    'WEBRip', 'WEB-DL', 'WEB', 'BluRay', 'HDRip',
    'DVDRip', 'HDTV', 'CAM', 'TS', 'R5', 'DVDScr',
    'BRRip', 'BDRip', 'DVD', 'PDTV', 'HD'
  ];

  var start = -1;

  for (var i = 0; i < parts.length; i++) {
    if (tags.some(function (tag) {
      return parts[i].toLowerCase().includes(tag.toLowerCase());
    })) {
      start = i;
      break;
    }
  }

  return start !== -1
    ? parts.slice(start).join('.')
    : parts.slice(-3).join('.');
}

function getAnchors(html) {
  var result = [];
  var regex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  var match;

  while ((match = regex.exec(html || ''))) {
    var href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(match[1]);
    if (!href) continue;

    result.push({
      href: href[1].replace(/&amp;/g, '&'),
      text: stripHtml(match[2]),
      attrs: match[1]
    });
  }

  return result;
}

function makeStream(url, server, quality, size, label) {
  return {
    name: 'FourKHDHub',
    title: 'FourKHDHub' +
      (server ? ' • ' + server : '') +
      (quality ? ' • ' + quality + 'p' : '') +
      (size ? ' • ' + size : '') +
      (label ? ' • ' + label : ''),
    url: url,
    quality: quality || 2160,
    headers: { 'User-Agent': UA },
    provider: 'fourkhdhub'
  };
}

async function resolveHubdrive(url) {
  var html = await getText(url, {
    headers: { 'Referer': baseOf(url) + '/' }
  });

  var anchors = getAnchors(html);
  var button = null;

  for (var i = 0; i < anchors.length; i++) {
    if (/btn-success1|btn-primary/.test(anchors[i].attrs)) {
      button = anchors[i];
      break;
    }
  }

  if (!button) {
    throw new Error('Hubdrive download button not found');
  }

  var target = absoluteUrl(url, button.href);

  if (/hubcloud/i.test(target)) {
    return resolveHubCloud(target);
  }

  return [
    makeStream(target, 'Hubdrive link', qualityOf(url), '', '')
  ];
}

async function resolveHubCloud(url) {
  var base = baseOf(url);
  if (!base) throw new Error('Invalid HubCloud URL');

  var href = url;

  if (!/hubcloud\.php/i.test(url)) {
    var page = await getText(url);

    var download =
      /<a\b[^>]*id=["']download["'][^>]*href=["']([^"']+)["']/i.exec(page);

    if (!download) {
      download =
        /<a\b[^>]*href=["']([^"']+)["'][^>]*id=["']download["']/i.exec(page);
    }

    if (!download) {
      throw new Error('HubCloud download button not found');
    }

    href = absoluteUrl(url, download[1].replace(/&amp;/g, '&'));
  }

  var html = await getText(href, {
    headers: { 'Referer': url }
  });

  var sizeMatch =
    /<i\b[^>]*id=["']size["'][^>]*>([\s\S]*?)<\/i>/i.exec(html);

  var headerMatch =
    /<div\b[^>]*class=["'][^"']*\bcard-header\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);

  var size = sizeMatch ? stripHtml(sizeMatch[1]) : '';
  var header = headerMatch ? stripHtml(headerMatch[1]) : '';
  var label = cleanTitle(header);
  var quality = qualityOf(header);

  var buttons = [];
  var h2Regex = /<h2\b[^>]*>([\s\S]*?)<\/h2>/gi;
  var h2;

  while ((h2 = h2Regex.exec(html))) {
    getAnchors(h2[1]).forEach(function (a) {
      if (/\bbtn\b/i.test(a.attrs) && a.href) {
        buttons.push(a);
      }
    });
  }

  var streams = [];

  for (var i = 0; i < buttons.length; i++) {
    var link = absoluteUrl(href, buttons[i].href);
    var text = buttons[i].text;

    try {
      if (/FSL Server/i.test(text)) {
        streams.push(makeStream(link, 'FSL Server', quality, size, label));

      } else if (/Download File/i.test(text)) {
        streams.push(makeStream(link, 'Download File', quality, size, label));

      } else if (/BuzzServer/i.test(text)) {
        var buzz = await request(link + '/download', {
          method: 'GET',
          redirect: 'manual',
          headers: { 'Referer': link }
        });

        var redirect = buzz.headers.get('hx-redirect') || '';

        if (redirect) {
          streams.push(makeStream(
            absoluteUrl(baseOf(link), redirect),
            'BuzzServer',
            quality,
            size,
            label
          ));
        }

      } else if (/pixeldra|pixel/i.test(text) || /pixeldrain/i.test(link)) {
        streams.push(makeStream(link, 'Pixeldrain', quality, size, label));

      } else if (/S3 Server/i.test(text)) {
        streams.push(makeStream(link, 'S3 Server', quality, size, label));

      } else if (/10Gbps/i.test(text)) {
        var current = link;
        var finalRedirect = '';
        var hops = 0;

        while (hops++ < 10) {
          var response = await request(current, {
            method: 'GET',
            redirect: 'manual',
            headers: { 'Referer': current }
          });

          finalRedirect = response.headers.get('location') || '';

          if (!finalRedirect) break;

          finalRedirect = absoluteUrl(current, finalRedirect);

          if (/link=/i.test(finalRedirect)) break;

          current = finalRedirect;
        }

        if (/link=/i.test(finalRedirect)) {
          var finalLink =
            finalRedirect.substring(finalRedirect.indexOf('link=') + 5);

          streams.push(makeStream(
            decodeURIComponent(finalLink),
            '10Gbps Download',
            quality,
            size,
            label
          ));
        }
      }
    } catch (e) {
      // Continue with the next server.
    }
  }

  return streams;
}

async function resolveLink(url) {
  if (!url) return [];

  if (/hubdrive/i.test(url)) {
    return resolveHubdrive(url);
  }

  if (/hubcloud/i.test(url)) {
    return resolveHubCloud(url);
  }

  return [];
}

async function getStreams(url) {
  try {
    return await resolveLink(url);
  } catch (e) {
    return [];
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getStreams: getStreams,
    resolveLink: resolveLink
  };
} else if (typeof globalThis !== 'undefined') {
  globalThis.FourKHDHub = {
    getStreams: getStreams,
    resolveLink: resolveLink
  };
}
