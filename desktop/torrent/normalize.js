'use strict';

const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://tracker.moeking.me:6969/announce',
  'https://tracker.tamersunion.org:443/announce'
];

const B32_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToHex(b32) {
  const clean = String(b32 || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (clean.length !== 32) return '';
  let bits = '';
  for (let i = 0; i < clean.length; i++) {
    const idx = B32_ALPHA.indexOf(clean[i]);
    if (idx < 0) return '';
    bits += idx.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.length === 40 ? hex.toLowerCase() : '';
}

function normalizeInfohash(raw) {
  const s = String(raw || '').trim();
  if (/^[0-9a-f]{40}$/i.test(s)) return s.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(s)) return base32ToHex(s);
  return '';
}

function extractHashFromMagnet(magnet) {
  const m = String(magnet || '').match(/urn:btih:([a-zA-Z0-9]{32,40})/i);
  return m ? normalizeInfohash(m[1]) : '';
}

function buildMagnet(infohash, title, extraTrackers) {
  const hash = normalizeInfohash(infohash);
  if (!hash) return '';
  const dn = encodeURIComponent(String(title || 'SuperBox Stream').slice(0, 140));
  const trSet = new Set(DEFAULT_TRACKERS);
  if (Array.isArray(extraTrackers)) {
    extraTrackers.forEach((tr) => {
      const s = String(tr || '').trim();
      if (/^(?:udp|https?):\/\//i.test(s)) trSet.add(s);
    });
  }
  const trackers = Array.from(trSet).map((t) => '&tr=' + encodeURIComponent(t)).join('');
  return `magnet:?xt=urn:btih:${hash}&dn=${dn}${trackers}`;
}

function parseSizeBytes(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return Math.round(val);
  const s = String(val || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s) || 0;
  const m = s.match(/([\d.,]+)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)/i);
  if (!m) return 0;
  const num = parseFloat(m[1].replace(/,/g, '')) || 0;
  const unit = m[2].toLowerCase();
  const mul =
    unit === 'b' ? 1 :
    unit === 'kb' ? 1000 :
    unit === 'kib' ? 1024 :
    unit === 'mb' ? 1e6 :
    unit === 'mib' ? 1048576 :
    unit === 'gb' ? 1e9 :
    unit === 'gib' ? 1073741824 :
    unit === 'tb' ? 1e12 :
    unit === 'tib' ? 1099511627776 : 1;
  return Math.round(num * mul);
}

function parseQuality(title, explicit) {
  const src = String(explicit || '') + ' ' + String(title || '');
  if (/(?:2160p|4k|uhd)/i.test(src)) return '2160p';
  if (/(?:1080p|fhd|full\s*hd)/i.test(src)) return '1080p';
  if (/720p/i.test(src)) return '720p';
  if (/480p/i.test(src)) return '480p';
  if (/(?:360p|dvdrip|xvid|sd\b)/i.test(src)) return 'SD';
  return 'Unknown';
}

function parseCodec(title) {
  const s = String(title || '');
  if (/\b(?:x265|h\.?265|hevc)\b/i.test(s)) return 'HEVC';
  if (/\bav1\b/i.test(s)) return 'AV1';
  if (/\b(?:x264|h\.?264|avc)\b/i.test(s)) return 'H.264';
  if (/\bxvid\b/i.test(s)) return 'XviD';
  return '';
}

function extractImdbId(text) {
  const m = String(text || '').match(/\b(tt\d{7,9})\b/i);
  return m ? m[1].toLowerCase() : '';
}

function parseEpisodeInfo(title) {
  const s = String(title || '');
  let m = s.match(/\bS(\d{1,2})[._\-\s]*E(\d{1,4})\b/i);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = s.match(/\b(\d{1,2})x(\d{1,4})\b/i);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = s.match(/\bSeason[._\-\s]+(\d{1,2})[._\-\s]+Episode[._\-\s]+(\d{1,4})\b/i);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = s.match(/(?:^|[\s\-])E(?:p(?:isode)?)?\.?\s*(\d{1,4})(?:\b|v\d)/i);
  if (m) return { season: null, episode: Number(m[1]) };
  m = s.match(/\s-\s(\d{2,4})(?:\s|\[|\(|v\d|$)/);
  if (m) return { season: null, episode: Number(m[1]) };
  return { season: null, episode: null };
}

function normalizeResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || raw.name || '').replace(/\s+/g, ' ').trim();
  if (!title) return null;

  let infohash = normalizeInfohash(raw.infohash || raw.infoHash || raw.hash || '');
  if (!infohash && raw.magnet) infohash = extractHashFromMagnet(raw.magnet);
  if (!infohash || infohash === '0000000000000000000000000000000000000000') return null;

  const magnet = buildMagnet(infohash, title, raw.trackers) || String(raw.magnet || '');
  const ep = parseEpisodeInfo(title);
  const season = raw.season != null && Number.isFinite(Number(raw.season)) ? Number(raw.season) : ep.season;
  const episode = raw.episode != null && Number.isFinite(Number(raw.episode)) ? Number(raw.episode) : ep.episode;

  return {
    infohash,
    title,
    magnet,
    sizeBytes: parseSizeBytes(raw.sizeBytes != null ? raw.sizeBytes : raw.size),
    seeders: Math.max(0, Math.round(Number(raw.seeders) || 0)),
    leechers: Math.max(0, Math.round(Number(raw.leechers) || 0)),
    quality: parseQuality(title, raw.quality),
    codec: raw.codec || parseCodec(title),
    source: String(raw.source || 'Unknown'),
    imdbId: extractImdbId(raw.imdbId) || extractImdbId(title) || '',
    season: season != null && Number.isFinite(season) ? season : null,
    episode: episode != null && Number.isFinite(episode) ? episode : null,
    fileIdx: raw.fileIdx != null && Number.isFinite(Number(raw.fileIdx)) ? Number(raw.fileIdx) : null,
    torrentUrl: raw.torrentUrl ? String(raw.torrentUrl) : ''
  };
}

module.exports = {
  DEFAULT_TRACKERS,
  normalizeInfohash,
  extractHashFromMagnet,
  buildMagnet,
  parseSizeBytes,
  parseQuality,
  parseCodec,
  extractImdbId,
  parseEpisodeInfo,
  normalizeResult
};
