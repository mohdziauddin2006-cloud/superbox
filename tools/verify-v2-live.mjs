import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v2-live-'));
process.env.SB_USER_DATA = tmpUserData;

const search = require('../desktop/torrent/search.js');

async function main() {
  console.log('--- Live Search 1: Movie ("Big Buck Bunny") ---');
  const t0 = Date.now();
  const rMovie = await search.searchTorrents({ q: 'Big Buck Bunny', type: 'movie', skipImdbResolve: true, bypassCache: true });
  const dtMovie = Date.now() - t0;
  console.log(`Movie elapsed: ${dtMovie}ms | sourcesOk: ${rMovie.sourcesOk}/${rMovie.sourcesTotal} | results: ${rMovie.results.length}`);
  console.log('Source telemetry:', rMovie.sourceStats.map((s) => `${s.source}:${s.ok ? s.count : 'ERR(' + s.error + ')'}:${s.ms}ms`).join(', '));
  assert.ok(rMovie.sourcesOk >= 1, 'Expected at least 1 healthy source for live movie query');
  assert.ok(rMovie.results.length >= 3, `Expected >= 3 results, got ${rMovie.results.length}`);
  assert.ok(rMovie.results.every((r) => /^magnet:\?xt=urn:btih:/i.test(r.magnet)), 'Every result must include a valid magnet URI');

  console.log('--- Live Search 2: Public Domain Archive.org ("Night of the Living Dead") ---');
  const rArch = await search.searchTorrents({ q: 'Night of the Living Dead', type: 'movie', source: 'Archive.org', skipImdbResolve: true, bypassCache: true });
  console.log(`Archive results: ${rArch.results.length}`);
  assert.ok(rArch.results.length >= 1, 'Expected >= 1 Archive.org result');

  console.log('--- Live Search 3: Anime ("One Piece") ---');
  const rAnime = await search.searchTorrents({ q: 'One Piece', type: 'anime', skipImdbResolve: true, bypassCache: true });
  console.log(`Anime sourcesOk: ${rAnime.sourcesOk}/${rAnime.sourcesTotal} | results: ${rAnime.results.length}`);
  console.log('Anime stats:', rAnime.sourceStats.map((s) => `${s.source}:${s.ok ? s.count : 'ERR(' + s.error + ')'}`).join(', '));
  assert.ok(rAnime.results.length >= 1, 'Expected anime torrent results');

  console.log('--- Live Search 4: TV Episode ("tt0944947" S01E01) ---');
  const rTv = await search.searchTorrents({ q: 'Game of Thrones S01E01', type: 'tv', imdbId: 'tt0944947', season: 1, episode: 1, bypassCache: true });
  console.log(`TV sourcesOk: ${rTv.sourcesOk}/${rTv.sourcesTotal} | results: ${rTv.results.length}`);
  assert.ok(rTv.results.length >= 1, 'Expected TV episode torrent results');

  fs.rmSync(tmpUserData, { recursive: true, force: true });
  console.log('LIVE TORRENT SEARCH VERIFICATION PASSED.');
}

main().catch((err) => {
  console.error('LIVE VERIFICATION FAILED:', err);
  process.exit(1);
});
