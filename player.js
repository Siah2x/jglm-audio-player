// Developed by siahsneaka
'use strict';

const player = document.querySelector('.player');
const controls = Object.fromEntries(
  ['audio', 'mode', 'play', 'rewind', 'forward', 'seek', 'elapsed', 'duration', 'status', 'go-live', 'title', 'subtitle']
    .map(id => [id, document.getElementById(id)])
);
const { audio, mode, play, rewind, forward, seek, elapsed, duration, status } = controls;
const goLive = controls['go-live'];
const skipSeconds = 15;
const barHeights = [
  14, 20, 30, 19, 37, 56, 33, 64, 45, 73, 40, 86, 57, 94, 51, 74, 97, 64, 100,
  71, 88, 48, 82, 62, 92, 49, 70, 42, 65, 34, 50, 23, 42, 21, 29, 17, 12,
];
const waveform = new AudioWaveform(audio, document.querySelector('.waveform'), barHeights);

let hls;
let scriptLoad;
let sourceLoad;
let ready = false;
let failed = false;
let wantsPlayback = false;
let playbackRequest = 0;
let rangePreview = false;
let replayDuration = 0;
let pendingPosition;

const hlsType = 'application/vnd.apple.mpegurl';
const nativeHls = Boolean(audio.canPlayType(hlsType));
const idleMessage = 'Tap play to listen';

function loadHls() {
  if (nativeHls || window.Hls) return Promise.resolve();
  if (!scriptLoad) {
    scriptLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/hls.light.min.js';
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        scriptLoad = undefined;
        reject(new Error('Could not load the HLS player'));
      };
      document.head.append(script);
    });
  }
  return scriptLoad;
}

async function playlistText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { cache: 'no-cache', signal: controller.signal });
    if (!response.ok) throw new Error(`Playlist HTTP ${response.status}`);
    const body = await response.text();
    if (!body.trimStart().startsWith('#EXTM3U')) throw new Error('Invalid HLS playlist');
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function findAudioPlaylist(body, masterUrl) {
  const groups = [...body.matchAll(/^#EXT-X-MEDIA:(.+)$/gm)]
    .map(([, attributes]) => attributes)
    .filter(attributes => /(?:^|,)TYPE=AUDIO(?:,|$)/.test(attributes));
  const usable = groups.filter(attributes => /(?:^|,)URI="[^"]+"/.test(attributes));
  const track = usable.find(attributes => /(?:^|,)DEFAULT=YES(?:,|$)/.test(attributes)) ?? usable[0];
  if (!track) throw new Error('The stream has no separate audio track');
  const [, uri] = track.match(/(?:^|,)URI="([^"]+)"/);
  const url = new URL(uri, masterUrl);
  if (url.protocol !== 'https:') throw new Error('Expected an HTTPS audio playlist');
  return url.href;
}

function setMode(value) {
  player.dataset.mode = value;
  mode.textContent = { live: 'Live now', replay: 'Replay', unknown: 'Sunday audio' }[value];
  updateTimeline();
}

function setStatus(message) {
  if (status.textContent !== message) status.textContent = message;
}

function setLoading(value) {
  player.dataset.loading = String(value);
}

function updatePlayButton() {
  player.dataset.playing = String(wantsPlayback);
  play.setAttribute('aria-label', wantsPlayback ? 'Pause' : failed ? 'Try again' : 'Play');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = wantsPlayback ? 'playing' : 'paused';
}

function clock(seconds) {
  if (!Number.isFinite(seconds)) return '--:--';
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const remainder = String(whole % 60).padStart(2, '0');
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${remainder}`;
}

function seekWindow() {
  if (!ready || failed) return null;
  if (player.dataset.mode === 'replay') {
    const end = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : replayDuration;
    if (end > 0) return [0, end];
  }
  const ranges = audio.seekable;
  if (!ranges.length) return null;
  const start = ranges.start(ranges.length - 1);
  const end = ranges.end(ranges.length - 1);
  return end > start ? [start, end] : null;
}

function updatePositionState(start, end, time) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  try {
    if (player.dataset.mode === 'replay' && end > start) {
      navigator.mediaSession.setPositionState({
        duration: end - start,
        position: Math.min(end - start, Math.max(0, time - start)),
        playbackRate: audio.playbackRate || 1,
      });
    } else {
      navigator.mediaSession.setPositionState();
    }
  } catch {}
}

function updateTimeline() {
  const live = player.dataset.mode === 'live';
  const window = seekWindow();
  const canSeek = Boolean(window && window[1] - window[0] > 1);
  seek.disabled = !canSeek;
  rewind.disabled = !canSeek;
  forward.disabled = !canSeek;
  goLive.hidden = !live || !canSeek || window[1] - audio.currentTime < 20;

  const [start, end] = window ?? [0, 0];
  const time = rangePreview && canSeek
    ? start + (end - start) * Number(seek.value) / Number(seek.max)
    : pendingPosition ?? audio.currentTime;
  const offset = Math.min(end - start, Math.max(0, time - start));
  const remaining = Math.max(0, end - time);
  const fraction = canSeek ? offset / (end - start) : live ? 1 : 0;
  if (!rangePreview || !canSeek) seek.value = Math.round(fraction * Number(seek.max));
  seek.style.setProperty('--progress', `${fraction * 100}%`);
  elapsed.textContent = live ? (canSeek && remaining > 3 ? `−${clock(remaining)}` : 'Live') : clock(time);
  duration.textContent = live ? 'Live' : canSeek ? clock(end) : '--:--';
  if (canSeek) {
    seek.setAttribute('aria-valuetext', live
      ? `${clock(remaining)} behind live`
      : `${clock(offset)} of ${clock(end - start)}`);
  } else {
    seek.removeAttribute('aria-valuetext');
  }
  if (!rangePreview) updatePositionState(start, end, time);
}

function setPosition(target) {
  const window = seekWindow();
  if (!window) return;
  const position = Math.min(window[1], Math.max(window[0], target));
  if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
    audio.currentTime = position;
    pendingPosition = undefined;
  } else {
    pendingPosition = position;
  }
  updateTimeline();
}

function skip(seconds) {
  setPosition((pendingPosition ?? audio.currentTime) + seconds);
}

function failAudio() {
  failed = true;
  ready = false;
  wantsPlayback = false;
  playbackRequest++;
  pendingPosition = undefined;
  waveform.stop();
  audio.pause();
  hls?.stopLoad();
  setLoading(false);
  setMode('unknown');
  updatePlayButton();
  setStatus('Audio isn’t available right now. Tap play to try again.');
}

async function prepareSource() {
  const master = player.dataset.stream;
  const [body] = await Promise.all([playlistText(master), loadHls()]);
  const source = findAudioPlaylist(body, master);
  const playlist = await playlistText(source);
  const replay = /^#EXT-X-ENDLIST\s*$/m.test(playlist);
  replayDuration = [...playlist.matchAll(/^#EXTINF:([\d.]+)/gm)]
    .reduce((total, [, length]) => total + Number(length), 0);
  waveform.usePlaylist(source, playlist, !replay);

  if (nativeHls) {
    audio.src = source;
  } else {
    if (!window.Hls?.isSupported()) throw new Error('HLS is unsupported');
    hls = new window.Hls({
      autoStartLoad: false,
      liveDurationInfinity: true,
      maxBufferLength: 24,
      backBufferLength: 60,
    });
    hls.on(window.Hls.Events.ERROR, (_, error) => {
      if (error.fatal) failAudio();
    });
    hls.on(window.Hls.Events.LEVEL_LOADED, (_, { details }) => {
      setMode(details.live ? 'live' : 'replay');
    });
    hls.loadSource(source);
    hls.attachMedia(audio);
  }

  ready = true;
  setMode(replay ? 'replay' : 'live');
  updatePlayButton();
  if (!wantsPlayback) setStatus(idleMessage);
}

function prepare() {
  if (sourceLoad) return sourceLoad;
  failed = false;
  setStatus('Connecting…');
  const previousHls = hls;
  hls = undefined;
  previousHls?.destroy();
  sourceLoad = prepareSource().catch(failAudio).finally(() => {
    sourceLoad = undefined;
  });
  return sourceLoad;
}

async function startPlayback(request) {
  setLoading(true);
  if (!ready) await prepare();
  if (!ready || request !== playbackRequest || !wantsPlayback) return;
  if (audio.ended) setPosition(0);
  setStatus('Loading…');
  if (hls && !hls.loadingEnabled) hls.startLoad(pendingPosition ?? -1);
  try {
    await audio.play();
  } catch (error) {
    if (request !== playbackRequest) return;
    if (error.name === 'NotAllowedError') {
      wantsPlayback = false;
      setLoading(false);
      updatePlayButton();
      setStatus(idleMessage);
    } else {
      failAudio();
    }
  }
}

function setPlayback(value) {
  if (value === wantsPlayback) return;
  const request = ++playbackRequest;
  wantsPlayback = value;
  updatePlayButton();
  if (wantsPlayback) {
    waveform.activate();
    void startPlayback(request);
  } else {
    waveform.stop();
    audio.pause();
    setLoading(false);
    setStatus(ready ? 'Paused' : 'Connecting…');
  }
}

play.addEventListener('click', () => setPlayback(!wantsPlayback));
rewind.addEventListener('click', () => skip(-skipSeconds));
forward.addEventListener('click', () => skip(skipSeconds));
seek.addEventListener('input', () => {
  rangePreview = true;
  updateTimeline();
});
seek.addEventListener('change', () => {
  rangePreview = false;
  const window = seekWindow();
  if (window) setPosition(window[0] + (window[1] - window[0]) * Number(seek.value) / Number(seek.max));
});
seek.addEventListener('pointercancel', () => {
  rangePreview = false;
  updateTimeline();
});
goLive.addEventListener('click', () => {
  const window = seekWindow();
  if (window) setPosition(hls?.liveSyncPosition ?? Math.max(window[0], window[1] - 2));
});

document.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.target.closest('input, textarea, select')) return;
  if (event.key === ' ' || event.key === 'k') {
    if (event.target.closest('button') && event.key === ' ') return;
    event.preventDefault();
    setPlayback(!wantsPlayback);
  } else if (event.key === 'ArrowLeft' || event.key === 'j') {
    event.preventDefault();
    skip(-skipSeconds);
  } else if (event.key === 'ArrowRight' || event.key === 'l') {
    event.preventDefault();
    skip(skipSeconds);
  }
});

if ('mediaSession' in navigator) {
  const artwork = new URL('artwork.png', location.href).href;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: controls.title.textContent,
    artist: controls.subtitle.textContent,
    album: 'John G. Lake Ministries',
    artwork: [{ src: artwork, sizes: '512x512', type: 'image/png' }],
  });
  const actions = {
    play: () => setPlayback(true),
    pause: () => setPlayback(false),
    seekbackward: details => skip(-(details.seekOffset || skipSeconds)),
    seekforward: details => skip(details.seekOffset || skipSeconds),
    seekto: details => {
      if (player.dataset.mode === 'replay') setPosition(details.seekTime);
    },
  };
  for (const [action, handler] of Object.entries(actions)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {}
  }
}

for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'progress', 'seeked']) {
  audio.addEventListener(event, updateTimeline);
}
audio.addEventListener('loadedmetadata', () => {
  if (pendingPosition !== undefined) setPosition(pendingPosition);
});
audio.addEventListener('play', () => {
  wantsPlayback = true;
  updatePlayButton();
});
audio.addEventListener('playing', () => {
  waveform.start();
  setLoading(false);
  setStatus(player.dataset.mode === 'live' ? 'Listening live' : 'Playing');
});
audio.addEventListener('seeking', () => {
  if (wantsPlayback) setLoading(true);
});
audio.addEventListener('seeked', () => {
  if (!audio.paused) {
    waveform.start();
    setLoading(false);
  }
});
audio.addEventListener('pause', () => {
  waveform.stop();
  wantsPlayback = false;
  setLoading(false);
  updatePlayButton();
  if (ready && !audio.ended) setStatus('Paused');
});
audio.addEventListener('waiting', () => {
  waveform.stop();
  if (wantsPlayback) {
    setLoading(true);
    setStatus('Buffering…');
  }
});
audio.addEventListener('ended', () => {
  waveform.stop();
  wantsPlayback = false;
  setLoading(false);
  updatePlayButton();
  setStatus('That’s the end. Tap play to start over.');
});
audio.addEventListener('error', () => {
  if (ready && audio.error?.code !== MediaError.MEDIA_ERR_ABORTED) failAudio();
});

void prepare();
