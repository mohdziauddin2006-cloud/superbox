import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v2-unit-'));
process.env.SB_USER_DATA = tmpUserData;

const norm = require('../desktop/torrent/normalize.js');
const rank = require('../desktop/torrent/rank.js');
const adaptersMod = require('../desktop/torrent/adapters/index.js');
const debrid = require('../desktop/torrent/debrid.js');
const remux = require('../desktop/torrent/remux.js');
const config = require('../desktop/torrent/config.js');
const engine = require('../desktop/torrent/engine.js');

async function main() {
  console.log('[1/7] Checking normalizer...');
  const h = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
  assert.equal(norm.normalizeInfohash(h), h.toLowerCase());
  assert.equal(norm.extractHashFromMagnet(`magnet:?xt=urn:btih:${h}&dn=Test`), h.toLowerCase());
  const built = norm.buildMagnet(h, 'Test Movie');
  assert.ok(built.startsWith(`magnet:?xt=urn:btih:${h.toLowerCase()}`));
  assert.equal(norm.parseQuality('Dune.2024.2160p.WEB-DL.x265'), '2160p');
  assert.equal(norm.parseQuality('Movie.1080p.BluRay.x264'), '1080p');
  assert.equal(norm.parseCodec('Movie.1080p.HEVC.x265'), 'HEVC');
  assert.equal(norm.parseSizeBytes('1.5 GB'), 1500000000);
  const ep = norm.parseEpisodeInfo('Show.Name.S02E05.1080p.mkv');
  assert.equal(ep.season, 2);
  assert.equal(ep.episode, 5);

  console.log('[2/7] Checking 10 adapters & isEnabled gates...');
  const allAdapters = adaptersMod.getAllAdapters();
  assert.equal(allAdapters.length, 10, `Expected 10 adapters, got ${allAdapters.length}`);
  const ids = allAdapters.map((a) => a.id).sort();
  assert.deepEqual(ids, [
    'apibay', 'archive', 'bitsearch', 'eztv', 'knaben',
    'nyaa', 'torrentio', 'torrents-csv', 'torznab', 'yts'
  ]);
  const yts = allAdapters.find((a) => a.id === 'yts');
  const eztv = allAdapters.find((a) => a.id === 'eztv');
  const tz = allAdapters.find((a) => a.id === 'torznab');
  assert.equal(yts.isEnabled({ type: 'movie' }), true);
  assert.equal(yts.isEnabled({ type: 'tv' }), false);
  assert.equal(eztv.isEnabled({ type: 'tv', imdbId: 'tt0944947' }), true);
  assert.equal(eztv.isEnabled({ type: 'movie', imdbId: 'tt0944947' }), false);
  assert.equal(eztv.isEnabled({ type: 'tv' }), false);
  assert.equal(tz.isEnabled({}), false);

  console.log('[3/7] Checking dedupe & ranker (top 30, lowercase infohash)...');
  const dupHashLower = '1111111111111111111111111111111111111111';
  const dupHashUpper = '1111111111111111111111111111111111111111'.toUpperCase();
  const list = [
    norm.normalizeResult({ title: 'Movie CAM', infohash: '2222222222222222222222222222222222222222', seeders: 2, source: 'Test' }),
    norm.normalizeResult({ title: 'Movie Low Seed Copy', infohash: dupHashUpper, seeders: 12, source: 'SrcA' }),
    norm.normalizeResult({ title: 'Movie High Seed 1080p', infohash: dupHashLower, seeders: 520, quality: '1080p', codec: 'x265', source: 'SrcB' }),
    norm.normalizeResult({ title: 'Movie Dead', infohash: '3333333333333333333333333333333333333333', seeders: 0, source: 'Test' })
  ];
  for (let i = 0; i < 40; i++) {
    const hex = i.toString(16).padStart(40, 'a');
    list.push(norm.normalizeResult({ title: `Filler ${i} 720p`, infohash: hex, seeders: 30 + i, source: 'Bulk' }));
  }
  const ranked = rank.rankResults(list, { type: 'movie', query: 'Movie', limit: 30 });
  assert.equal(ranked.length, 30, 'Must cap results at 30');
  const dupMatches = ranked.filter((r) => r.infohash === dupHashLower);
  assert.equal(dupMatches.length, 1, 'Same infohash case-insensitive must dedupe');
  assert.equal(dupMatches[0].seeders, 520, 'Dedupe keeps highest-seeder record');
  assert.equal(ranked[0].infohash, dupHashLower, '1080p 520 seeds ranks #1');

  console.log('[3b/7] Checking movie sequel & release-year pollution filter...');
  const ironManList = [
    norm.normalizeResult({ title: 'Iron Man 2 2010 1080p BluRay x264', infohash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', seeders: 5000, quality: '1080p', source: 'YTS' }),
    norm.normalizeResult({ title: 'Iron Man 3 2013 2160p UHD BluRay', infohash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', seeders: 4200, quality: '2160p', source: 'Torrentio' }),
    norm.normalizeResult({ title: 'Iron Man Part 2 2010 1080p WEB-DL', infohash: 'cccccccccccccccccccccccccccccccccccccccc', seeders: 3100, quality: '1080p', source: 'ApiBay' }),
    norm.normalizeResult({ title: 'Iron Man II 2010 1080p x265', infohash: 'dddddddddddddddddddddddddddddddddddddddd', seeders: 2200, quality: '1080p', source: 'Knaben' }),
    norm.normalizeResult({ title: 'Iron Man 2008 1080p BluRay x264', infohash: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', seeders: 45, quality: '1080p', source: 'YTS' })
  ];
  const rankedIronWithYear = rank.rankResults(ironManList, { type: 'movie', query: 'Iron Man', year: 2008, limit: 10 });
  assert.equal(rankedIronWithYear[0].infohash, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'Exact Iron Man (2008) must rank #1 ahead of Iron Man 2/3');
  const rankedIronNoYear = rank.rankResults(ironManList, { type: 'movie', query: 'Iron Man', limit: 10 });
  assert.equal(rankedIronNoYear[0].infohash, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'Exact Iron Man without year must still outrank Iron Man 2/3 sequels');
  const rankedIron2 = rank.rankResults(ironManList, { type: 'movie', query: 'Iron Man 2', year: 2010, limit: 10 });
  assert.equal(rankedIron2[0].infohash, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Querying Iron Man 2 explicitly must rank Iron Man 2 #1');

  console.log('[4/7] Checking adapterFetch timeout & 429 backoff + fault isolation...');
  let calls = 0;
  const res429 = await adaptersMod.adapterFetch('https://example.invalid/test', {
    timeoutMs: 3000,
    retries: 2,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, headers: new Map([['retry-after', '0']]), text: async () => '' };
      return { ok: true, status: 200, headers: new Map(), text: async () => '{"ok":true}' };
    }
  });
  assert.equal(calls, 2, '429 triggers bounded retry');
  assert.equal(res429, '{"ok":true}');

  const stuckErr = await adaptersMod.runAdapterWithTelemetry({
    id: 'stuck',
    name: 'StuckSource',
    isEnabled: () => true,
    search: () => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 150))
  }, 'q', {});
  assert.equal(stuckErr.ok, false);
  assert.equal(stuckErr.items.length, 0);

  console.log('[5/7] Checking debrid fallback to P2P when unconfigured...');
  config.resetCacheForTest();
  const debNull = await debrid.resolveWithDebrid(built, {});
  assert.equal(debNull, null);

  console.log('[6/7] Checking ffmpeg-static & remux detector...');
  const ffmpegBin = remux.resolveFfmpegPath();
  assert.ok(ffmpegBin && fs.existsSync(ffmpegBin), `ffmpeg-static binary missing: ${ffmpegBin}`);
  assert.equal(remux.needsRemux('Episode.01.1080p.mkv'), true);
  assert.equal(remux.needsRemux('Movie.avi'), true);
  assert.equal(remux.needsRemux('Movie.1080p.DDP5.1.mp4'), true);
  assert.equal(remux.needsRemux('Big.Buck.Bunny.mp4'), false);
  assert.equal(remux.isAudioCopySafe('Movie.1080p.AAC.mkv'), true);
  assert.equal(remux.isAudioCopySafe('Movie.1080p.AC3.mkv'), false);

  console.log('[7/7] Checking config masking & file selection...');
  config.updateConfig({ realDebridKey: 'SECRET_RD_TOKEN_12345', torznabUrl: 'http://127.0.0.1:9696/api', torznabApiKey: 'TZ_SECRET' });
  const sum = config.getPublicSummary();
  assert.equal(sum.realDebridConfigured, true);
  assert.equal(sum.torznabConfigured, true);
  assert.equal(JSON.stringify(sum).includes('SECRET_RD_TOKEN_12345'), false, 'Public summary must never leak keys');
  const picked = engine.selectTargetFile([
    { name: 'sample.mkv', length: 5_000_000 },
    { name: 'Show.S01E01.mkv', length: 300_000_000 },
    { name: 'Show.S01E02.mkv', length: 320_000_000 }
  ], { season: 1, episode: 1 });
  assert.equal(picked.name, 'Show.S01E01.mkv');

  fs.rmSync(tmpUserData, { recursive: true, force: true });
  console.log('ALL UNIT CHECKS PASSED.');
}

main().catch((err) => {
  console.error('UNIT CHECK FAILED:', err);
  process.exit(1);
});
