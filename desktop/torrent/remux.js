'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const REMUX_EXT_RE = /\.(?:mkv|avi|flv|wmv|ts|m2ts|ogv|divx|mpeg|mpg)$/i;
const INCOMPAT_AUDIO_HINT_RE = /(?:^|[^a-z0-9])(?:ac3|eac3|ddp|dd\+|dts(?:-hd)?|truehd|atmos|flac|pcm)(?=[^a-z]|$)/i;

function isRunnableBin(p) {
  try { return !!(p && fs.existsSync(p) && fs.statSync(p).size > 0); } catch (e) { return false; }
}

function resolveFfmpegPath() {
  if (isRunnableBin(process.env.FFMPEG_BIN)) {
    return process.env.FFMPEG_BIN;
  }
  try {
    let bin = require('ffmpeg-static');
    if (typeof bin === 'string' && bin) {
      const unpacked = bin.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
      if (isRunnableBin(unpacked)) return unpacked;
      if (isRunnableBin(bin)) return bin;
    }
  } catch (e) {}
  /* Windows 11 ARM64 runs the staged signed x64 ffmpeg.exe cleanly under emulation
     when an arm64 native ffmpeg-static binary is absent. */
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const resDir = process.resourcesPath || '';
  const candidates = [
    resDir ? path.join(resDir, 'bin', exe) : '',
    resDir ? path.join(resDir, 'bin', `${process.platform}-${process.arch}`, exe) : '',
    process.platform === 'win32' && resDir ? path.join(resDir, 'bin', 'win32-x64', 'ffmpeg.exe') : '',
    path.join(__dirname, '..', 'bin', exe)
  ];
  for (const c of candidates) {
    if (isRunnableBin(c)) return c;
  }
  return null;
}

function needsRemux(fileName) {
  const s = String(fileName || '');
  return REMUX_EXT_RE.test(s) || INCOMPAT_AUDIO_HINT_RE.test(s);
}

function isAudioCopySafe(fileName) {
  const s = String(fileName || '');
  if (INCOMPAT_AUDIO_HINT_RE.test(s)) return false;
  if (/\.avi$/i.test(s)) return false;
  return /\b(?:aac|mp3)\b/i.test(s);
}

/**
 * Remux non-native containers (.mkv, .avi, .flv, etc.) on the fly to fragmented MP4
 * via bundled ffmpeg-static without re-encoding video (-c:v copy).
 */
function streamRemuxed({ inputUrl, file, fileName, res, signal, forceTranscodeVideo }) {
  const ffmpegBin = resolveFfmpegPath();
  if (!ffmpegBin) {
    return false;
  }

  const audioCopy = isAudioCopySafe(fileName);
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-fflags', '+genpts+discardcorrupt',
    '-i', inputUrl || 'pipe:0',
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-c:v', forceTranscodeVideo ? 'libx264' : 'copy',
    ...(forceTranscodeVideo ? ['-preset', 'veryfast', '-crf', '22'] : []),
    '-c:a', audioCopy ? 'copy' : 'aac',
    ...(audioCopy ? [] : ['-b:a', '192k', '-ac', '2']),
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    'pipe:1'
  ];

  const child = spawn(ffmpegBin, args, {
    stdio: [inputUrl ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let closed = false;
  let srcStream = null;

  const killChild = () => {
    if (closed) return;
    closed = true;
    try { if (srcStream && typeof srcStream.destroy === 'function') srcStream.destroy(); } catch (e) {}
    try {
      if (!child.killed) child.kill('SIGKILL');
    } catch (e) {}
  };

  if (signal) {
    if (signal.aborted) { killChild(); return true; }
    signal.addEventListener('abort', killChild, { once: true });
  }
  res.once('close', killChild);

  if (!inputUrl && file) {
    try {
      srcStream = file.createReadStream();
      srcStream.on('error', () => killChild());
      srcStream.pipe(child.stdin);
      child.stdin.on('error', () => {});
    } catch (e) {
      killChild();
      return false;
    }
  }

  let headersSent = false;
  const sendHeaders = () => {
    if (headersSent || res.writableEnded) return;
    headersSent = true;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'Content-Disposition': 'inline'
    });
  };

  let errTail = '';
  child.stderr.on('data', (d) => {
    errTail = (errTail + d.toString('utf8')).slice(-500);
  });

  child.stdout.once('data', () => {
    sendHeaders();
  });
  child.stdout.pipe(res);

  child.on('error', () => {
    if (!headersSent && !res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('ffmpeg spawn error');
    }
    killChild();
  });

  child.on('close', () => {
    if (!headersSent && !res.writableEnded) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('remux failed' + (errTail ? ': ' + errTail : ''));
    } else if (!res.writableEnded) {
      try { res.end(); } catch (e) {}
    }
    closed = true;
  });

  return true;
}

module.exports = {
  resolveFfmpegPath,
  needsRemux,
  isAudioCopySafe,
  streamRemuxed
};
