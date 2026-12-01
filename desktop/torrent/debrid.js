'use strict';

const { getInternalConfig } = require('./config');

const VIDEO_EXT_RE = /\.(?:mp4|mkv|webm|m4v|avi|mov|ts)$/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function jsonReq(url, opts) {
  const o = opts || {};
  const ctl = new AbortController();
  const tm = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, o.timeoutMs || 8000);
  try {
    const res = await fetch(url, {
      method: o.method || 'GET',
      headers: o.headers || {},
      body: o.body,
      signal: ctl.signal
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) {}
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(tm);
  }
}

async function resolveRealDebrid(magnet, apiKey, opts) {
  const auth = { Authorization: `Bearer ${apiKey}` };
  const add = await jsonReq('https://api.real-debrid.com/rest/1.0/torrents/addMagnet', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, auth),
    body: `magnet=${encodeURIComponent(magnet)}`
  });
  const tid = add && add.json && add.json.id;
  if (!tid) return null;

  try {
    let info = null;
    for (let i = 0; i < 6; i++) {
      const r = await jsonReq(`https://api.real-debrid.com/rest/1.0/torrents/info/${encodeURIComponent(tid)}`, { headers: auth });
      info = r && r.json;
      if (!info) break;
      if (info.status === 'waiting_files_selection') {
        const files = Array.isArray(info.files) ? info.files : [];
        const videos = files.filter((f) => f && VIDEO_EXT_RE.test(String(f.path || ''))).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
        let selIds = videos.length ? String(videos[0].id) : 'all';
        if (opts && opts.fileIdx != null && files[opts.fileIdx]) {
          selIds = String(files[opts.fileIdx].id);
        }
        await jsonReq(`https://api.real-debrid.com/rest/1.0/torrents/selectFiles/${encodeURIComponent(tid)}`, {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, auth),
          body: `files=${encodeURIComponent(selIds)}`
        });
      } else if (info.status === 'downloaded' && Array.isArray(info.links) && info.links.length) {
        const un = await jsonReq('https://api.real-debrid.com/rest/1.0/unrestrict/link', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, auth),
          body: `link=${encodeURIComponent(info.links[0])}`
        });
        if (un && un.json && un.json.download) {
          return {
            ok: true,
            provider: 'Real-Debrid',
            streamUrl: un.json.download,
            mimeType: un.json.mimeType || 'video/mp4',
            fileName: un.json.filename || 'stream.mp4',
            sizeBytes: Number(un.json.filesize) || 0
          };
        }
        break;
      } else if (/error|dead|virus|compress/i.test(String(info.status || ''))) {
        break;
      }
      await sleep(750);
    }
  } catch (e) {}
  return null;
}

async function resolveAllDebrid(magnet, apiKey) {
  const up = await jsonReq(`https://api.alldebrid.com/v4/magnet/upload?agent=SuperBox&apikey=${encodeURIComponent(apiKey)}&magnets[]=${encodeURIComponent(magnet)}`);
  const mag = up && up.json && up.json.data && Array.isArray(up.json.data.magnets) && up.json.data.magnets[0];
  if (!mag || !mag.id) return null;

  for (let i = 0; i < 6; i++) {
    const st = await jsonReq(`https://api.alldebrid.com/v4/magnet/status?agent=SuperBox&apikey=${encodeURIComponent(apiKey)}&id=${encodeURIComponent(mag.id)}`);
    const data = st && st.json && st.json.data && st.json.data.magnets;
    if (data && data.statusCode === 4 && Array.isArray(data.links) && data.links.length) {
      const vidLink = data.links
        .filter((l) => l && VIDEO_EXT_RE.test(String(l.filename || '')))
        .sort((a, b) => (b.size || 0) - (a.size || 0))[0] || data.links[0];
      const un = await jsonReq(`https://api.alldebrid.com/v4/link/unlock?agent=SuperBox&apikey=${encodeURIComponent(apiKey)}&link=${encodeURIComponent(vidLink.link)}`);
      if (un && un.json && un.json.data && un.json.data.link) {
        return {
          ok: true,
          provider: 'AllDebrid',
          streamUrl: un.json.data.link,
          mimeType: 'video/mp4',
          fileName: un.json.data.filename || vidLink.filename || 'stream.mp4',
          sizeBytes: Number(un.json.data.filesize) || Number(vidLink.size) || 0
        };
      }
      break;
    }
    if (data && data.statusCode > 4) break;
    await sleep(750);
  }
  return null;
}

async function resolveTorBox(magnet, apiKey, opts) {
  const auth = { Authorization: `Bearer ${apiKey}` };
  const body = new URLSearchParams({ magnet });
  const created = await jsonReq('https://api.torbox.app/v1/api/torrents/createtorrent', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, auth),
    body: body.toString()
  });
  const tid = created && created.json && created.json.data && created.json.data.torrent_id;
  if (!tid) return null;

  for (let i = 0; i < 5; i++) {
    const list = await jsonReq(`https://api.torbox.app/v1/api/torrents/mylist?id=${encodeURIComponent(tid)}`, { headers: auth });
    const item = list && list.json && list.json.data;
    if (item && item.download_present && Array.isArray(item.files) && item.files.length) {
      const files = item.files;
      const picked = (opts && opts.fileIdx != null && files[opts.fileIdx])
        ? files[opts.fileIdx]
        : (files.filter((f) => f && VIDEO_EXT_RE.test(String(f.short_name || f.name || ''))).sort((a, b) => (b.size || 0) - (a.size || 0))[0] || files[0]);
      const dl = await jsonReq(`https://api.torbox.app/v1/api/torrents/requestdl?token=${encodeURIComponent(apiKey)}&torrent_id=${encodeURIComponent(tid)}&file_id=${encodeURIComponent(picked.id)}`);
      if (dl && dl.json && dl.json.data) {
        return {
          ok: true,
          provider: 'TorBox',
          streamUrl: dl.json.data,
          mimeType: 'video/mp4',
          fileName: picked.short_name || picked.name || 'stream.mp4',
          sizeBytes: Number(picked.size) || 0
        };
      }
      break;
    }
    await sleep(750);
  }
  return null;
}

/**
 * Resolve a magnet URI via locally configured Debrid services.
 * Returns null cleanly if no key is configured or if Debrid fails/times out,
 * allowing automatic fallback to free P2P WebTorrent.
 */
async function resolveWithDebrid(magnet, opts) {
  if (!magnet || !/^magnet:/i.test(magnet)) return null;
  const cfg = (opts && opts.config) || getInternalConfig();
  const d = (cfg && cfg.debrid) || {};

  if (d.realDebridKey) {
    try {
      const hit = await resolveRealDebrid(magnet, d.realDebridKey, opts);
      if (hit) return hit;
    } catch (e) {}
  }
  if (d.allDebridKey) {
    try {
      const hit = await resolveAllDebrid(magnet, d.allDebridKey, opts);
      if (hit) return hit;
    } catch (e) {}
  }
  if (d.torBoxKey) {
    try {
      const hit = await resolveTorBox(magnet, d.torBoxKey, opts);
      if (hit) return hit;
    } catch (e) {}
  }
  return null;
}

module.exports = {
  resolveRealDebrid,
  resolveAllDebrid,
  resolveTorBox,
  resolveWithDebrid
};
