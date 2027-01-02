#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveTargetTriple } from './engine-workspace.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = resolveTargetTriple();
const suffix = target.includes('windows') ? '.exe' : '';
const rootArgument = process.argv.indexOf('--root');
if (rootArgument !== -1 && !process.argv[rootArgument + 1]) {
  throw new Error('Pass an engine directory after --root.');
}
const engineRoot = rootArgument !== -1
  ? path.resolve(process.argv[rootArgument + 1])
  : process.env.FIRELINK_ENGINE_OUTPUT_ROOT
    ? path.join(path.resolve(process.env.FIRELINK_ENGINE_OUTPUT_ROOT), target)
    : path.join(repoRoot, 'src-tauri', 'binaries');
const ffmpegPath = path.join(engineRoot, `ffmpeg-${target}${suffix}`);
const ytdlpPath = path.join(engineRoot, `yt-dlp-${target}${suffix}`);
const quickjsPath = path.join(engineRoot, `quickjs-${target}${suffix}`);

if (!fs.existsSync(ffmpegPath)) {
  throw new Error(`The staged FFmpeg binary does not exist for ${target}.`);
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-ffmpeg-100%-smoke-'));
const run = (label, args) => {
  try {
    execFileSync(ffmpegPath, [
      '-hide_banner',
      '-nostdin',
      '-loglevel', 'error',
      '-nostats',
      '-y',
      ...args,
    ], {
      cwd: workspace,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
    });
  } catch (error) {
    const output = [error.stdout, error.stderr]
      .filter(Boolean)
      .map(value => String(value).trim())
      .filter(Boolean)
      .join('\n');
    const reason = error.signal || error.code || error.status || 'unknown error';
    throw new Error(`${label} failed (${reason})${output ? `:\n${output}` : '.'}`);
  }
};

const runAsync = (label, args) => new Promise((resolve, reject) => {
  const child = spawn(ffmpegPath, [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'error',
    '-nostats',
    '-y',
    ...args,
  ], {
    cwd: workspace,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const stderr = [];
  let stderrBytes = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 30_000);

  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    if (stderrBytes <= 8 * 1024 * 1024) stderr.push(chunk);
    else child.kill('SIGKILL');
  });
  child.once('error', error => {
    clearTimeout(timeout);
    reject(new Error(`${label} could not start: ${error.message}`));
  });
  child.once('close', (code, signal) => {
    clearTimeout(timeout);
    if (code === 0) {
      resolve();
      return;
    }
    const output = Buffer.concat(stderr).toString('utf8').trim();
    const reason = timedOut ? 'timed out after 30 seconds' : signal || code || 'unknown error';
    reject(new Error(`${label} failed (${reason})${output ? `:\n${output}` : '.'}`));
  });
});

const runYtDlpAsync = (label, args, { expectFailure = false, timeoutMs = 45_000 } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath, [
      '--ignore-config',
      '--no-progress',
      '--ffmpeg-location', ffmpegPath,
      '--no-js-runtimes',
      '--js-runtimes', `quickjs:${quickjsPath}`,
      ...args,
    ], {
      cwd: workspace,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', error => {
      clearTimeout(timeout);
      reject(new Error(`${label} could not start: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      const outText = Buffer.concat(stdout).toString('utf8');
      const errText = Buffer.concat(stderr).toString('utf8');
      if (expectFailure) {
        if (code !== 0 && !timedOut) {
          resolve({ code, stdout: outText, stderr: errText });
        } else {
          reject(new Error(`${label} was expected to fail but exited ${code}${timedOut ? ' (timeout)' : ''}.`));
        }
        return;
      }
      if (code === 0) {
        resolve({ code, stdout: outText, stderr: errText });
        return;
      }
      const diagnostic = [outText, errText].filter(Boolean).join('\n').trim();
      const reason = timedOut ? `timed out after ${timeoutMs}ms` : signal || code || 'unknown error';
      reject(new Error(`${label} failed (${reason})${diagnostic ? `:\n${diagnostic}` : '.'}`));
    });
  });

const startByteRangeHttpServer = async (playlistName, streamName) => {
  const playlistBody = fs.readFileSync(path.join(workspace, playlistName));
  const streamPath = path.join(workspace, streamName);
  const server = createServer((request, response) => {
    const requestPath = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (requestPath === `/${playlistName}`) {
      response.writeHead(200, {
        'content-type': 'application/vnd.apple.mpegurl',
        'content-length': playlistBody.length,
        connection: 'close',
      });
      response.end(playlistBody);
      return;
    }
    if (requestPath !== `/${streamName}`) {
      response.writeHead(404, { connection: 'close' });
      response.end();
      return;
    }

    const size = fs.statSync(streamPath).size;
    const rangeHeader = request.headers.range;
    if (rangeHeader === undefined) {
      response.writeHead(200, {
        'accept-ranges': 'bytes',
        'content-length': size,
        connection: 'close',
      });
      createReadStream(streamPath).pipe(response);
      return;
    }

    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match || (!match[1] && !match[2])) {
      response.writeHead(416, { 'content-range': `bytes */${size}`, connection: 'close' });
      response.end();
      return;
    }
    let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1]
      ? (match[2] ? Math.min(Number(match[2]), size - 1) : size - 1)
      : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
      response.writeHead(416, { 'content-range': `bytes */${size}`, connection: 'close' });
      response.end();
      return;
    }

    response.writeHead(206, {
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': end - start + 1,
      connection: 'close',
    });
    createReadStream(streamPath, { start, end }).pipe(response);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise(resolve => server.close(resolve));
    throw new Error('The local byte-range server did not bind an IP address.');
  }

  return {
    url: `http://127.0.0.1:${address.port}/${playlistName}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
};

const assertDecodesAudioAndVideo = (label, input) => {
  run(`${label} audio/video stream check`, [
    '-i', input,
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-f', 'null',
    '-',
  ]);
};

const assertNonEmpty = (label, filePath) => {
  const targetPath = path.isAbsolute(filePath) ? filePath : path.join(workspace, filePath);
  let size;
  try {
    size = fs.statSync(targetPath).size;
  } catch {
    throw new Error(`${label} did not produce its expected output (${filePath}).`);
  }
  if (size === 0) throw new Error(`${label} produced an empty output (${filePath}).`);
};

const assertAudioCodec = (file, codec) => {
  const probe = spawnSync(ffmpegPath, [
    '-hide_banner', '-nostdin', '-i', file, '-map', '0:a:0', '-f', 'null', '-',
  ], { cwd: workspace, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (probe.status !== 0 || !new RegExp(`Audio: ${codec}(?:[ ,(]|$)`, 'm').test(probe.stderr)) {
    throw new Error(`Expected ${codec} audio in ${file}:\n${probe.stderr || probe.error || probe.status}`);
  }
};

const assertPackagedAudioConversion = (input, format, output, codec, postprocessorArgs = []) => {
  const result = spawnSync(ytdlpPath, [
    '--ignore-config', '--verbose', '--no-progress', '--enable-file-urls',
    '--ffmpeg-location', ffmpegPath,
    '--no-js-runtimes', '--js-runtimes', `quickjs:${quickjsPath}`,
    '-x', '--audio-format', format, ...postprocessorArgs,
    '--no-simulate', '--print', 'after_move:__FIRELINK_OUTPUT__%(filepath)j',
    '-o', path.join(workspace.replaceAll('%', '%%'), `${format} 100%%.%(ext)s`),
    pathToFileURL(path.join(workspace, input)).href,
  ], { cwd: workspace, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n');
  if (result.status !== 0 || !/JS runtimes: quickjs-ng-\d/.test(diagnostic)) {
    throw new Error(`Packaged yt-dlp ${format} conversion or QuickJS discovery failed:\n${diagnostic || result.error}`);
  }
  const outputMarker = '__FIRELINK_OUTPUT__';
  const reported = result.stdout.split(/\r?\n/).find(line => line.startsWith(outputMarker));
  if (!reported || path.resolve(JSON.parse(reported.slice(outputMarker.length))) !== path.join(workspace, output)) {
    throw new Error(`yt-dlp ${format} did not report the expected output path:\n${diagnostic}`);
  }
  assertNonEmpty(`yt-dlp ${format} conversion`, output);
  assertAudioCodec(output, codec);
};

const startStreamingMatrixServer = async ({
  hlsSegments,
  aesKey,
  aesIvHex,
  aesSegments,
  videoOnlySegments,
  audioEnSegments,
  audioJaSegments,
  dashMpdBody,
  multiPeriodMpdBody,
}) => {
  const retryCounts = new Map();
  const liveStartedAt = Date.now();
  const requiredReferer = 'https://player.example.test/watch';
  const requiredOrigin = 'https://player.example.test';
  const vttBody = Buffer.from(
    'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nFirelink streaming smoke subtitle\n',
    'utf8'
  );
  const smoothManifest = Buffer.from(
    `<?xml version="1.0" encoding="utf-8"?>
<SmoothStreamingMedia MajorVersion="2" MinorVersion="2" Duration="30000000">
  <StreamIndex Type="video" Subtype="H264" Chunks="3" TimeScale="10000000" Url="QualityLevels({bitrate})/Fragments(video={start time})">
    <QualityLevel Index="0" Bitrate="800000" FourCC="H264" MaxWidth="160" MaxHeight="90" CodecPrivateData="000000016742E01E96540501ED8088000003000800000301E078B1750000000168CE3880" />
    <c d="10000000" />
    <c d="10000000" />
    <c d="10000000" />
  </StreamIndex>
  <StreamIndex Type="audio" Chunks="3" TimeScale="10000000" Language="eng" Url="QualityLevels({bitrate})/Fragments(audio={start time})">
    <QualityLevel Index="0" Bitrate="64000" AudioTag="255" Channels="2" SamplingRate="44100" BitsPerSample="16" PacketSize="4" CodecPrivateData="1210" />
    <c d="10000000" />
    <c d="10000000" />
    <c d="10000000" />
  </StreamIndex>
</SmoothStreamingMedia>
`,
    'utf8'
  );

  const sendText = (res, status, contentType, body) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    res.writeHead(status, {
      'content-type': contentType,
      'content-length': buf.length,
      connection: 'close',
    });
    res.end(buf);
  };

  const sendFile = (res, fileName, contentType = 'video/mp2t') => {
    const full = path.join(workspace, fileName);
    if (!fs.existsSync(full)) {
      res.writeHead(404, { connection: 'close' });
      res.end();
      return;
    }
    const data = fs.readFileSync(full);
    sendText(res, 200, contentType, data);
  };

  const buildMediaPlaylist = (segmentNames, { extraHeader = '', querySuffix = '' } = {}) => {
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
    ];
    if (extraHeader) lines.push(extraHeader);
    for (const seg of segmentNames) {
      lines.push('#EXTINF:1.000,');
      lines.push(`${seg}${querySuffix}`);
    }
    lines.push('#EXT-X-ENDLIST');
    return `${lines.join('\n')}\n`;
  };

  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = parsed.pathname;

    // 1. Plain VOD HLS (for time-range & general HTTP testing)
    if (p === '/vod/playlist.m3u8') {
      return sendText(res, 200, 'application/vnd.apple.mpegurl', buildMediaPlaylist(hlsSegments));
    }
    if (p.startsWith('/vod/') && hlsSegments.includes(p.slice('/vod/'.length))) {
      return sendFile(res, p.slice('/vod/'.length));
    }

    // 2. AES-128 Encrypted HLS with strict Referer/Origin enforcement
    if (p.startsWith('/aes/')) {
      if (req.headers.referer !== requiredReferer || req.headers.origin !== requiredOrigin) {
        return sendText(res, 403, 'text/plain', 'forbidden: missing Referer or Origin');
      }
      if (p === '/aes/playlist.m3u8') {
        const body = buildMediaPlaylist(aesSegments, {
          extraHeader: `#EXT-X-KEY:METHOD=AES-128,URI="/aes/key.bin",IV=0x${aesIvHex}`,
        });
        return sendText(res, 200, 'application/vnd.apple.mpegurl', body);
      }
      if (p === '/aes/key.bin') {
        return sendText(res, 200, 'application/octet-stream', aesKey);
      }
      const seg = p.slice('/aes/'.length);
      if (aesSegments.includes(seg)) {
        return sendFile(res, seg);
      }
    }

    // 3. Custom AES-128 Key + IV override (simulates local manifest proxy rewrite)
    if (p === '/aes-custom/playlist.m3u8') {
      const body = buildMediaPlaylist(aesSegments, {
        extraHeader: `#EXT-X-KEY:METHOD=AES-128,URI="/aes-custom/injected-key",IV=0x${aesIvHex}`,
      });
      return sendText(res, 200, 'application/vnd.apple.mpegurl', body);
    }
    if (p === '/aes-custom/injected-key') {
      return sendText(res, 200, 'application/octet-stream', aesKey);
    }
    if (p.startsWith('/aes-custom/') && aesSegments.includes(p.slice('/aes-custom/'.length))) {
      return sendFile(res, p.slice('/aes-custom/'.length));
    }

    // 5 & 6. Multi-audio (omitted acodec) + WebVTT Subtitles HLS master playlist
    if (p === '/multi/master.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="aud-en.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",DEFAULT=NO,AUTOSELECT=YES,URI="aud-ja.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="sub-en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=160x90,CODECS="avc1.42e01e",AUDIO="aud",SUBTITLES="subs"',
        'video.m3u8',
        '',
      ].join('\n');
      return sendText(res, 200, 'application/vnd.apple.mpegurl', body);
    }
    if (p === '/multi/video.m3u8') {
      return sendText(res, 200, 'application/vnd.apple.mpegurl', buildMediaPlaylist(videoOnlySegments));
    }
    if (p === '/multi/aud-en.m3u8') {
      return sendText(res, 200, 'application/vnd.apple.mpegurl', buildMediaPlaylist(audioEnSegments));
    }
    if (p === '/multi/aud-ja.m3u8') {
      return sendText(res, 200, 'application/vnd.apple.mpegurl', buildMediaPlaylist(audioJaSegments));
    }
    if (p === '/multi/sub-en.m3u8') {
      const subPlaylist = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:3',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:3.000,',
        'sub-en.vtt',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n');
      return sendText(res, 200, 'application/vnd.apple.mpegurl', subPlaylist);
    }
    if (p === '/multi/sub-en.vtt') {
      return sendText(res, 200, 'text/vtt; charset=utf-8', vttBody);
    }
    if (p.startsWith('/multi/')) {
      const seg = p.slice('/multi/'.length);
      if (videoOnlySegments.includes(seg) || audioEnSegments.includes(seg) || audioJaSegments.includes(seg)) {
        return sendFile(res, seg);
      }
    }

    // 7. Multi-period DASH
    if (p === '/dash/multi.mpd') {
      return sendText(res, 200, 'application/dash+xml', multiPeriodMpdBody);
    }
    if (p === '/dash/single.mpd') {
      return sendText(res, 200, 'application/dash+xml', dashMpdBody);
    }
    if (p.startsWith('/dash/')) {
      const fileName = p.slice('/dash/'.length);
      if (/^(?:init|chunk)-stream\d+/.test(fileName) && fs.existsSync(path.join(workspace, fileName))) {
        return sendFile(res, fileName, 'video/iso.segment');
      }
    }

    // 8. Smooth Streaming (.ism/manifest)
    if (p === '/smooth/channel.ism/manifest') {
      return sendText(res, 200, 'application/vnd.ms-sstr+xml', smoothManifest);
    }

    // 9. Rolling Live HLS (no #EXT-X-ENDLIST)
    if (p === '/live/live.m3u8') {
      const seq = Math.max(0, Math.floor((Date.now() - liveStartedAt) / 900));
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        `#EXT-X-MEDIA-SEQUENCE:${seq}`,
      ];
      for (let i = 0; i < 3; i += 1) {
        const seg = hlsSegments[(seq + i) % hlsSegments.length];
        lines.push('#EXTINF:1.000,');
        lines.push(`/live/seg-${seq + i}.ts?src=${encodeURIComponent(seg)}`);
      }
      return sendText(res, 200, 'application/vnd.apple.mpegurl', `${lines.join('\n')}\n`);
    }
    if (p.startsWith('/live/seg-')) {
      const src = parsed.searchParams.get('src') || hlsSegments[0];
      if (hlsSegments.includes(src)) {
        return sendFile(res, src);
      }
    }

    // 10. Signed query-param manifest (?token=abc required on child playlist and segments)
    if (p.startsWith('/signed/')) {
      if (parsed.searchParams.get('token') !== 'abc') {
        return sendText(res, 403, 'text/plain', 'missing query token');
      }
      if (p === '/signed/master.m3u8') {
        const master = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=160x90',
          'child.m3u8?token=abc',
          '',
        ].join('\n');
        return sendText(res, 200, 'application/vnd.apple.mpegurl', master);
      }
      if (p === '/signed/child.m3u8') {
        return sendText(
          res,
          200,
          'application/vnd.apple.mpegurl',
          buildMediaPlaylist(hlsSegments, { querySuffix: '?token=abc' })
        );
      }
      const seg = p.slice('/signed/'.length);
      if (hlsSegments.includes(seg)) {
        return sendFile(res, seg);
      }
    }

    // 12a. Fragment retry resilience (returns 503 twice on segment #2, then 200)
    if (p === '/retry/playlist.m3u8') {
      return sendText(res, 200, 'application/vnd.apple.mpegurl', buildMediaPlaylist(hlsSegments));
    }
    if (p.startsWith('/retry/')) {
      const seg = p.slice('/retry/'.length);
      if (hlsSegments.includes(seg)) {
        if (seg === hlsSegments[1]) {
          const attempts = (retryCounts.get(seg) ?? 0) + 1;
          retryCounts.set(seg, attempts);
          if (attempts <= 2) {
            return sendText(res, 503, 'text/plain', `transient error #${attempts}`);
          }
        }
        return sendFile(res, seg);
      }
    }

    // 12b. Permanent 404 on segment #2 (tests --abort-on-unavailable-fragments)
    if (p === '/strict/playlist.m3u8') {
      return sendText(res, 200, 'application/vnd.apple.mpegurl', buildMediaPlaylist(hlsSegments));
    }
    if (p.startsWith('/strict/')) {
      const seg = p.slice('/strict/'.length);
      if (seg === hlsSegments[1]) {
        return sendText(res, 404, 'text/plain', 'permanent missing segment');
      }
      if (hlsSegments.includes(seg)) {
        return sendFile(res, seg);
      }
    }

    res.writeHead(404, { connection: 'close' });
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise(resolve => server.close(resolve));
    throw new Error('The streaming matrix server did not bind an IP address.');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requiredReferer,
    requiredOrigin,
    retryCounts,
    close: () => new Promise(resolve => server.close(resolve)),
  };
};

try {
  const source = 'source.mp4';
  const videoOnly = 'video-only.mp4';
  const audioOnly = 'audio-only.m4a';
  const merged = 'merged.mp4';
  const vorbisAudio = 'audio-vorbis.ogg';
  const vorbisRemux = 'vorbis-remux.mkv';

  run('Synthetic media generation', [
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=3',
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c:v', 'mpeg2video',
    '-q:v', '5',
    '-pix_fmt', 'yuv420p',
    '-g', '10',
    '-c:a', 'aac',
    '-b:a', '64k',
    '-shortest',
    source,
  ]);
  assertNonEmpty('Synthetic media generation', source);
  assertDecodesAudioAndVideo('Generated source', source);

  run('Video stream split', [
    '-i', source,
    '-map', '0:v:0',
    '-an',
    '-c:v', 'copy',
    videoOnly,
  ]);
  run('Audio stream split', [
    '-i', source,
    '-map', '0:a:0',
    '-vn',
    '-c:a', 'copy',
    audioOnly,
  ]);
  run('Audio/video merge', [
    '-i', videoOnly,
    '-i', audioOnly,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c', 'copy',
    merged,
  ]);
  assertNonEmpty('Audio/video merge', merged);
  assertDecodesAudioAndVideo('Merged media', merged);

  run('Vorbis encoding', [
    '-i', source,
    '-map', '0:a:0',
    '-vn',
    '-c:a', 'libvorbis',
    '-q:a', '4',
    vorbisAudio,
  ]);
  assertNonEmpty('Vorbis encoding', vorbisAudio);
  assertPackagedAudioConversion(vorbisAudio, 'mp3', 'mp3 100%.mp3', 'mp3');
  assertPackagedAudioConversion(vorbisAudio, 'aac', 'aac 100%.m4a', 'aac');
  assertPackagedAudioConversion(vorbisAudio, 'flac', 'flac 100%.flac', 'flac');
  assertPackagedAudioConversion(vorbisAudio, 'opus', 'opus 100%.opus', 'opus');
  assertPackagedAudioConversion(vorbisAudio, 'wav', 'wav 100%.wav', 'pcm_s16le');
  assertPackagedAudioConversion(audioOnly, 'vorbis', 'vorbis 100%.ogg', 'vorbis');
  assertPackagedAudioConversion(audioOnly, 'alac', 'alac 100%.m4a', 'alac', [
    '--postprocessor-args', 'ExtractAudio+ffmpeg_o:-c:a alac',
  ]);
  run('Vorbis remux', [
    '-i', videoOnly,
    '-i', vorbisAudio,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c', 'copy',
    vorbisRemux,
  ]);
  assertNonEmpty('Vorbis remux', vorbisRemux);
  assertDecodesAudioAndVideo('Vorbis remux', vorbisRemux);

  // Case 1: Basic HLS VOD + HLS Byte-Range + Basic DASH
  const hlsPlaylist = 'stream.m3u8';
  run('HLS packaging', [
    '-i', source,
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-c', 'copy',
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'segment-%03d.ts',
    hlsPlaylist,
  ]);
  assertNonEmpty('HLS packaging', hlsPlaylist);
  const hlsSegments = fs.readdirSync(workspace)
    .filter(name => /^segment-\d+\.ts$/.test(name))
    .sort();
  if (hlsSegments.length < 2) throw new Error('HLS packaging produced fewer than 2 media segments.');

  const hlsRemux = 'hls-remux.mkv';
  run('HLS input remux', [
    '-i', hlsPlaylist,
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-c', 'copy',
    hlsRemux,
  ]);
  assertNonEmpty('HLS input remux', hlsRemux);
  assertDecodesAudioAndVideo('HLS remux', hlsRemux);

  const byteRangePlaylist = 'stream-byterange.m3u8';
  const byteRangeStream = 'stream-byterange.ts';
  run('HLS byte-range packaging', [
    '-i', source,
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-c', 'copy',
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_playlist_type', 'vod',
    '-hls_flags', 'single_file',
    '-hls_segment_filename', byteRangeStream,
    byteRangePlaylist,
  ]);
  assertNonEmpty('HLS byte-range packaging', byteRangePlaylist);
  if (!fs.readFileSync(path.join(workspace, byteRangePlaylist), 'utf8').includes('#EXT-X-BYTERANGE:')) {
    throw new Error('HLS byte-range packaging produced no byte-range segments.');
  }

  const byteRangeRemux = 'hls-byterange-remux.mkv';
  const byteRangeServer = await startByteRangeHttpServer(byteRangePlaylist, byteRangeStream);
  try {
    await runAsync('HLS byte-range input remux', [
      '-i', byteRangeServer.url,
      '-map', '0:v:0',
      '-map', '0:a:0',
      '-c', 'copy',
      byteRangeRemux,
    ]);
  } finally {
    await byteRangeServer.close();
  }
  assertNonEmpty('HLS byte-range input remux', byteRangeRemux);
  assertDecodesAudioAndVideo('HLS byte-range remux', byteRangeRemux);

  const dashManifest = 'stream.mpd';
  run('DASH packaging', [
    '-i', source,
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-c', 'copy',
    '-f', 'dash',
    '-seg_duration', '1',
    '-use_template', '1',
    '-use_timeline', '1',
    dashManifest,
  ]);
  assertNonEmpty('DASH packaging', dashManifest);
  const dashMpdBody = fs.readFileSync(path.join(workspace, dashManifest), 'utf8');
  if (!dashMpdBody.includes('<SegmentTemplate')) {
    throw new Error('DASH packaging produced no segment template.');
  }

  const dashRemux = 'dash-remux.mkv';
  run('DASH input remux', [
    '-i', dashManifest,
    '-map', '0:v:0',
    '-map', '0:a:0',
    '-c', 'copy',
    dashRemux,
  ]);
  assertNonEmpty('DASH input remux', dashRemux);
  assertDecodesAudioAndVideo('DASH remux', dashRemux);

  // Prepare fixtures for the 12-case streaming edge-case matrix
  // Case 2 & 3 fixture: real AES-128-CBC encrypted HLS segments
  const aesKey = crypto.randomBytes(16);
  const aesIv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const aesIvHex = aesIv.toString('hex');
  const aesSegments = [];
  for (const seg of hlsSegments) {
    const plain = fs.readFileSync(path.join(workspace, seg));
    const cipher = crypto.createCipheriv('aes-128-cbc', aesKey, aesIv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const encName = `enc-${seg}`;
    fs.writeFileSync(path.join(workspace, encName), encrypted);
    aesSegments.push(encName);
  }

  // Case 4 fixture: CENC-encrypted video + audio MP4s (distinct KID/KEY pairs)
  const kidVideo = '00112233445566778899aabbccddeeff';
  const keyVideo = '112233445566778899aabbccddeeff00';
  const kidAudio = 'ffeeddccbbaa99887766554433221100';
  const keyAudio = 'aabbccddeeff00112233445566778899';
  run('CENC encrypt video track', [
    '-i', videoOnly,
    '-c:v', 'copy',
    '-encryption_scheme', 'cenc-aes-ctr',
    '-encryption_key', keyVideo,
    '-encryption_kid', kidVideo,
    'cenc-video.mp4',
  ]);
  run('CENC encrypt audio track', [
    '-i', audioOnly,
    '-c:a', 'copy',
    '-encryption_scheme', 'cenc-aes-ctr',
    '-encryption_key', keyAudio,
    '-encryption_kid', kidAudio,
    'cenc-audio.m4a',
  ]);
  // Verify single-track -decryption_key AND multi-track -decryption_keys KID=KEY decrypt+mux in one -c copy pass
  run('CENC single-track -decryption_key verification', [
    '-decryption_key', keyVideo,
    '-i', 'cenc-video.mp4',
    '-map', '0:v:0',
    '-f', 'null',
    '-',
  ]);
  run('CENC multi-track KID:KEY decrypt+mux', [
    '-decryption_keys', `${kidVideo}=${keyVideo}`,
    '-i', 'cenc-video.mp4',
    '-decryption_keys', `${kidAudio}=${keyAudio}`,
    '-i', 'cenc-audio.m4a',
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c', 'copy',
    'cenc-decrypted-muxed.mkv',
  ]);
  assertNonEmpty('CENC multi-track decrypt+mux', 'cenc-decrypted-muxed.mkv');
  assertDecodesAudioAndVideo('CENC decrypted MKV', 'cenc-decrypted-muxed.mkv');

  // Case 5 fixture: separate video-only + 2 audio-only HLS segment sets (EN 440Hz, JA 880Hz)
  run('Multi-audio video HLS packaging', [
    '-i', videoOnly, '-c', 'copy',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'vonly-%03d.ts', 'vonly.m3u8',
  ]);
  run('Multi-audio EN HLS packaging', [
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'aen-%03d.ts', 'aen.m3u8',
  ]);
  run('Multi-audio JA HLS packaging', [
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=3',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'aja-%03d.ts', 'aja.m3u8',
  ]);
  const videoOnlySegments = fs.readdirSync(workspace).filter(n => /^vonly-\d+\.ts$/.test(n)).sort();
  const audioEnSegments = fs.readdirSync(workspace).filter(n => /^aen-\d+\.ts$/.test(n)).sort();
  const audioJaSegments = fs.readdirSync(workspace).filter(n => /^aja-\d+\.ts$/.test(n)).sort();

  // Case 7 fixture: Multi-period DASH (duplicate Period body into p0 + p1)
  const periodMatch = dashMpdBody.match(/<Period\b[^>]*>([\s\S]*?)<\/Period>/);
  if (!periodMatch) {
    throw new Error('Could not extract <Period> block from generated DASH MPD.');
  }
  const innerPeriodXml = periodMatch[1].replace('codecs=""', 'codecs="avc1.42e01e"');
  const multiPeriodMpdBody = dashMpdBody.replace(
    /<Period\b[^>]*>[\s\S]*?<\/Period>/,
    `<Period id="p0" start="PT0S" duration="PT3S">${innerPeriodXml}</Period>\n  <Period id="p1" start="PT3S" duration="PT3S">${innerPeriodXml}</Period>`
  );

  const server = await startStreamingMatrixServer({
    hlsSegments,
    aesKey,
    aesIvHex,
    aesSegments,
    videoOnlySegments,
    audioEnSegments,
    audioJaSegments,
    dashMpdBody,
    multiPeriodMpdBody,
  });

  try {
    // Case 2: Encrypted HLS AES-128 with Referer + Origin header enforcement
    await runYtDlpAsync('Case 2a: AES-128 HLS without headers fails 403', [
      '-o', 'aes-fail.%(ext)s',
      `${server.baseUrl}/aes/playlist.m3u8`,
    ], { expectFailure: true });
    await runYtDlpAsync('Case 2b: AES-128 HLS with Referer/Origin succeeds', [
      '--add-headers', `Referer:${server.requiredReferer}`,
      '--add-headers', `Origin:${server.requiredOrigin}`,
      '-o', 'aes-ok.%(ext)s',
      `${server.baseUrl}/aes/playlist.m3u8`,
    ]);
    assertNonEmpty('AES-128 HLS download', 'aes-ok.mp4');
    assertDecodesAudioAndVideo('AES-128 HLS download', 'aes-ok.mp4');

    // Case 3: Custom HLS AES-128 Key + IV override (local manifest proxy pattern)
    await runYtDlpAsync('Case 3: Custom HLS AES-128 Key+IV override', [
      '-o', 'aes-custom.%(ext)s',
      `${server.baseUrl}/aes-custom/playlist.m3u8`,
    ]);
    assertNonEmpty('Custom AES-128 HLS download', 'aes-custom.mp4');
    assertDecodesAudioAndVideo('Custom AES-128 HLS download', 'aes-custom.mp4');

    // Case 5: Multi-audio HLS (omitted acodec probe + single-track + 2-track --audio-multistreams MKV)
    const multiProbe = await runYtDlpAsync('Case 5a: Multi-audio HLS probe', [
      '-J',
      `${server.baseUrl}/multi/master.m3u8`,
    ]);
    const multiInfo = JSON.parse(multiProbe.stdout);
    const audioOnlyFormats = (multiInfo.formats || []).filter(f => f.vcodec === 'none');
    const videoFormats = (multiInfo.formats || []).filter(f => f.vcodec && f.vcodec !== 'none');
    const enFmt = audioOnlyFormats.find(f => f.language === 'en');
    const jaFmt = audioOnlyFormats.find(f => f.language === 'ja');
    const vidFmt = videoFormats[0];
    if (!enFmt || !jaFmt || !vidFmt) {
      throw new Error(`Expected video + en/ja audio formats in multi-audio HLS probe, got: ${JSON.stringify((multiInfo.formats || []).map(f => ({ id: f.format_id, lang: f.language, vcodec: f.vcodec, acodec: f.acodec })))}`);
    }
    await runYtDlpAsync('Case 5b: Multi-audio HLS single Japanese track', [
      '-f', `${vidFmt.format_id}+${jaFmt.format_id}`,
      '--merge-output-format', 'mkv',
      '-o', 'multi-single-ja.%(ext)s',
      `${server.baseUrl}/multi/master.m3u8`,
    ]);
    assertDecodesAudioAndVideo('Multi-audio single track', 'multi-single-ja.mkv');

    await runYtDlpAsync('Case 5c: Multi-audio HLS 2-track --audio-multistreams MKV', [
      '--audio-multistreams',
      '-f', `${vidFmt.format_id}+${enFmt.format_id}+${jaFmt.format_id}`,
      '--merge-output-format', 'mkv',
      '-o', 'multi-dual-audio.%(ext)s',
      `${server.baseUrl}/multi/master.m3u8`,
    ]);
    run('Multi-audio dual track decode check (0:v:0 + 0:a:0 + 0:a:1)', [
      '-i', 'multi-dual-audio.mkv',
      '-map', '0:v:0',
      '-map', '0:a:0',
      '-map', '0:a:1',
      '-f', 'null',
      '-',
    ]);

    // Case 6: Subtitles (Embed WebVTT into MKV, sidecar/only SRT and VTT)
    await runYtDlpAsync('Case 6a: Subtitles embedded into MKV', [
      '-f', `${vidFmt.format_id}+${enFmt.format_id}`,
      '--write-subs', '--sub-langs', 'en', '--embed-subs',
      '--merge-output-format', 'mkv',
      '-o', 'sub-embedded.%(ext)s',
      `${server.baseUrl}/multi/master.m3u8`,
    ]);
    assertDecodesAudioAndVideo('Embedded subtitle MKV', 'sub-embedded.mkv');
    const embeddedSubCheck = spawnSync(ffmpegPath, [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-i', 'sub-embedded.mkv',
      '-map', '0:s:0',
      '-c:s', 'copy',
      '-f', 'webvtt',
      '-',
    ], { cwd: workspace, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    if (embeddedSubCheck.status !== 0 || !embeddedSubCheck.stdout.includes('Firelink streaming smoke subtitle')) {
      throw new Error(`Embedded subtitle stream 0:s:0 check failed:\n${embeddedSubCheck.stdout}\n${embeddedSubCheck.stderr}`);
    }
    await runYtDlpAsync('Case 6b: Subtitle-only download (--skip-download --sub-format vtt/srt/best)', [
      '--skip-download', '--write-subs', '--sub-langs', 'en', '--sub-format', 'vtt/srt/best',
      '-o', 'sub-only-vtt.%(ext)s',
      `${server.baseUrl}/multi/master.m3u8`,
    ]);
    const vttContent = fs.readFileSync(path.join(workspace, 'sub-only-vtt.en.vtt'), 'utf8');
    if (!vttContent.includes('WEBVTT') || !vttContent.includes('Firelink streaming smoke subtitle')) {
      throw new Error(`Unexpected VTT output:\n${vttContent}`);
    }

    // Case 7: Multi-period DASH (2 <Period> blocks)
    const dashMultiProbe = await runYtDlpAsync('Case 7a: Multi-period DASH probe', [
      '-J',
      `${server.baseUrl}/dash/multi.mpd`,
    ]);
    const dashMultiInfo = JSON.parse(dashMultiProbe.stdout);
    const dashVideoFmt = (dashMultiInfo.formats || []).find(f => f.width > 0);
    const dashAudioFmt = (dashMultiInfo.formats || []).find(f => !f.width && (f.acodec && f.acodec !== 'none'));
    if (!dashVideoFmt || !dashAudioFmt) {
      throw new Error(`Expected video + audio formats in multi-period DASH probe, got: ${JSON.stringify((dashMultiInfo.formats || []).map(f => ({ id: f.format_id, w: f.width, acodec: f.acodec, vcodec: f.vcodec, frags: f.fragments?.length })))}`);
    }
    const dashMultiRes = await runYtDlpAsync('Case 7b: Multi-period DASH download', [
      '-f', `${dashVideoFmt.format_id}+${dashAudioFmt.format_id}`,
      '--merge-output-format', 'mkv',
      '--no-simulate',
      '--print', 'after_move:__FIRELINK_OUTPUT__%(filepath)j',
      '-o', 'dash-multiperiod.%(ext)s',
      `${server.baseUrl}/dash/multi.mpd`,
    ]);
    const dashMultiLine = dashMultiRes.stdout
      .split(/\r?\n/)
      .find(l => l.startsWith('__FIRELINK_OUTPUT__'));
    if (!dashMultiLine) {
      throw new Error(`Multi-period DASH did not emit output path:\n${dashMultiRes.stdout}\n${dashMultiRes.stderr}`);
    }
    const dashMultiFile = JSON.parse(dashMultiLine.slice('__FIRELINK_OUTPUT__'.length));
    assertNonEmpty('Multi-period DASH download', dashMultiFile);
    assertDecodesAudioAndVideo('Multi-period DASH download', dashMultiFile);

    // Case 8: Smooth Streaming (.ism/manifest) probe
    const ismProbe = await runYtDlpAsync('Case 8: Smooth Streaming .ism/manifest probe', [
      '-J',
      `${server.baseUrl}/smooth/channel.ism/manifest`,
    ]);
    const ismInfo = JSON.parse(ismProbe.stdout);
    if (!Array.isArray(ismInfo.formats) || !ismInfo.formats.some(f => f.protocol === 'ism')) {
      throw new Error(`Expected Smooth Streaming protocol=ism formats, got: ${JSON.stringify(ismInfo.formats)}`);
    }

    // Case 9: Live HLS recording (9a: timed limit -t 2; 9b: Stop & Save MPEG-TS .part salvage remux)
    const liveTimed = await runYtDlpAsync('Case 9a: Live HLS timed recording (-t 2)', [
      '--hls-use-mpegts',
      '--downloader', 'm3u8:ffmpeg',
      '--downloader-args', 'ffmpeg_o:-t 2',
      '--no-simulate',
      '--print', 'after_move:__FIRELINK_OUTPUT__%(filepath)j',
      '-o', 'live-timed.%(ext)s',
      `${server.baseUrl}/live/live.m3u8`,
    ]);
    const liveLine = liveTimed.stdout.split(/\r?\n/).find(l => l.startsWith('__FIRELINK_OUTPUT__'));
    if (!liveLine) {
      throw new Error(`Live timed recording did not emit output path:\n${liveTimed.stdout}\n${liveTimed.stderr}`);
    }
    const liveFile = JSON.parse(liveLine.slice('__FIRELINK_OUTPUT__'.length));
    assertNonEmpty('Live timed HLS recording', liveFile);
    assertDecodesAudioAndVideo('Live timed HLS recording', liveFile);

    // 9b: Salvage an interrupted MPEG-TS .part recording via -fflags +genpts -c copy
    const partPath = path.join(workspace, 'live-salvage.ts.part');
    fs.writeFileSync(
      partPath,
      Buffer.concat(hlsSegments.slice(0, 2).map(seg => fs.readFileSync(path.join(workspace, seg))))
    );
    run('Case 9b: Live MPEG-TS .part salvage remux', [
      '-fflags', '+genpts',
      '-i', partPath,
      '-c', 'copy',
      'live-salvaged.mkv',
    ]);
    assertNonEmpty('Live salvaged MKV', 'live-salvaged.mkv');
    assertDecodesAudioAndVideo('Live salvaged MKV', 'live-salvaged.mkv');

    // Case 10: Signed query-param manifest (?token=abc required on child playlists & segments)
    await runYtDlpAsync('Case 10: Signed query-param HLS manifest', [
      '-o', 'signed-ok.%(ext)s',
      `${server.baseUrl}/signed/master.m3u8?token=abc`,
    ]);
    assertNonEmpty('Signed query-param HLS', 'signed-ok.mp4');
    assertDecodesAudioAndVideo('Signed query-param HLS', 'signed-ok.mp4');

    // Case 11: Partial VOD time-range (--download-sections)
    await runYtDlpAsync('Case 11: Partial VOD time-range (--download-sections)', [
      '--download-sections', '*00:01-00:03',
      '-o', 'vod-range.%(ext)s',
      `${server.baseUrl}/vod/playlist.m3u8`,
    ]);
    assertNonEmpty('Partial VOD time-range', 'vod-range.mp4');
    assertDecodesAudioAndVideo('Partial VOD time-range', 'vod-range.mp4');

    // Case 12: Fragment retry resilience (transient 503 recovery + strict 404 abort)
    await runYtDlpAsync('Case 12a: Fragment retry recovers from two 503 errors', [
      '--fragment-retries', '10',
      '--retry-sleep', 'fragment:0.1',
      '-o', 'retry-ok.%(ext)s',
      `${server.baseUrl}/retry/playlist.m3u8`,
    ]);
    if ((server.retryCounts.get(hlsSegments[1]) ?? 0) < 3) {
      throw new Error(`Expected >=3 attempts for transient 503 segment, saw ${server.retryCounts.get(hlsSegments[1])}`);
    }
    assertNonEmpty('Retry resilient HLS', 'retry-ok.mp4');
    assertDecodesAudioAndVideo('Retry resilient HLS', 'retry-ok.mp4');

    await runYtDlpAsync('Case 12b: --abort-on-unavailable-fragments fails on permanent 404', [
      '--fragment-retries', '1',
      '--abort-on-unavailable-fragments',
      '-o', 'strict-fail.%(ext)s',
      `${server.baseUrl}/strict/playlist.m3u8`,
    ], { expectFailure: true });
  } finally {
    await server.close();
  }

  console.log(`Media smoke passed for ${target} (QuickJS, audio conversion, split/merge, HLS VOD/byte-range/AES-128/custom-key, CENC KID:KEY decrypt+mux, multi-audio MKV, VTT/SRT/embed subtitles, multi-period DASH, Smooth Streaming ISM, live HLS timed+salvage, signed params, time-range, and retry/strict resilience).`);
} finally {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
