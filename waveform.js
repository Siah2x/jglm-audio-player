// Developed by siahsneaka
'use strict';

class AudioWaveform {
  constructor(audio, container, heights) {
    this.audio = audio;
    this.container = container;
    this.reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
    this.decodeFragments = navigator.vendor === 'Apple Computer, Inc.' || /iPad|iPhone|iPod/.test(navigator.userAgent);
    this.bars = heights.map(height => {
      const bar = document.createElement('i');
      bar.style.setProperty('--height', `${height}%`);
      container.append(bar);
      return bar;
    });
    this.levels = new Float32Array(heights.length);
    this.frames = new Map();
    this.reduceMotion.addEventListener('change', () => {
      if (this.reduceMotion.matches) this.stop();
      else if (!audio.paused) this.start();
    });
  }

  usePlaylist(url, text, live) {
    if (!this.decodeFragments) return;
    this.playlist = { url, live, segments: [], duration: 0, time: performance.now() };
    this.frames.clear();
    this.init = undefined;
    this.readPlaylist(text);
  }

  readPlaylist(text) {
    const { url } = this.playlist;
    let init;
    let duration = 0;
    let length = 0;
    const segments = [];
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-MAP:')) {
        const uri = line.match(/URI="([^"]+)"/)?.[1];
        init = uri ? new URL(uri, url).href : undefined;
      } else if (line.startsWith('#EXTINF:')) {
        length = Number.parseFloat(line.slice(8));
      } else if (line && !line.startsWith('#') && length > 0) {
        if (init) segments.push({ url: new URL(line, url).href, init, start: duration, end: duration + length });
        duration += length;
        length = 0;
      }
    }
    Object.assign(this.playlist, { segments, duration, time: performance.now() });
  }

  activate() {
    if (this.decodeFragments || this.reduceMotion.matches) return;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    if (!this.context) this.context = new AudioContextClass();
    void this.context.resume().then(() => {
      if (this.analyser) return;
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 2048;
      this.context.createMediaElementSource(this.audio).connect(analyser);
      analyser.connect(this.context.destination);
      this.analyser = analyser;
      this.samples = new Float32Array(analyser.fftSize);
    }).catch(() => {});
  }

  start() {
    if (this.frame || this.reduceMotion.matches) return;
    this.frame = requestAnimationFrame(time => this.draw(time));
  }

  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.levels.fill(0);
    this.container.dataset.active = 'false';
  }

  draw(time) {
    if (this.audio.paused || this.audio.seeking || this.reduceMotion.matches) {
      this.stop();
      return;
    }
    if (!this.lastDraw || time - this.lastDraw >= 37) {
      this.lastDraw = time;
      const source = this.decodeFragments ? this.fragmentSamples() : this.mediaSamples();
      if (source) this.render(source.samples, source.offset);
      else this.container.dataset.active = 'false';
    }
    this.frame = requestAnimationFrame(next => this.draw(next));
  }

  mediaSamples() {
    if (!this.analyser || this.context.state !== 'running') return null;
    this.analyser.getFloatTimeDomainData(this.samples);
    return { samples: this.samples, offset: 0 };
  }

  fragmentSamples() {
    const playlist = this.playlist;
    if (!playlist?.segments.length) return null;
    if (playlist.live && performance.now() - playlist.time > 5000 && !playlist.refreshing) {
      playlist.refreshing = true;
      void fetch(playlist.url, { cache: 'no-cache' })
        .then(response => response.ok ? response.text() : '')
        .then(text => {
          if (text.startsWith('#EXTM3U') && this.playlist === playlist) {
            playlist.live = !/^#EXT-X-ENDLIST\s*$/m.test(text);
            this.readPlaylist(text);
          }
        })
        .catch(() => {})
        .finally(() => {
          playlist.time = performance.now();
          playlist.refreshing = false;
        });
    }

    const seekable = this.audio.seekable;
    if (playlist.live && !seekable.length) return null;
    const start = playlist.live ? seekable.end(seekable.length - 1) - playlist.duration : 0;
    const position = this.audio.currentTime - start;
    const index = playlist.segments.findIndex(segment => position >= segment.start && position < segment.end);
    if (index < 0) return null;
    const segment = playlist.segments[index];
    this.loadSegment(segment);
    const data = this.frames.get(segment.url)?.data;
    const next = playlist.segments[index + 1];
    if (next && segment.end - position < 0.6) this.loadSegment(next);
    if (!data) return null;
    const offset = Math.max(0, Math.min(data.samples.length - 2048, Math.floor((position - segment.start) * data.rate)));
    return { samples: data.samples, offset };
  }

  loadSegment(segment) {
    if (this.frames.has(segment.url)) return;
    const AudioDecoderContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!AudioDecoderContext) return;

    if (this.frames.size >= 4) this.frames.delete(this.frames.keys().next().value);
    const entry = {};
    this.frames.set(segment.url, entry);
    if (this.init?.url !== segment.init) {
      this.init = { url: segment.init, bytes: this.readAudio(segment.init) };
    }
    const { bytes } = this.init;
    void Promise.all([bytes, this.readAudio(segment.url)]).then(async ([init, fragment]) => {
      const file = new Uint8Array(init.byteLength + fragment.byteLength);
      file.set(new Uint8Array(init));
      file.set(new Uint8Array(fragment), init.byteLength);
      this.decoder ??= new AudioDecoderContext(1, 1, 24000);
      const decoded = await this.decoder.decodeAudioData(file.buffer);
      entry.data = { samples: decoded.getChannelData(0), rate: decoded.sampleRate };
    }).catch(() => {});
  }

  async readAudio(url) {
    const response = await fetch(url, { cache: 'force-cache' });
    if (!response.ok) throw new Error('Waveform samples unavailable');
    return response.arrayBuffer();
  }

  render(samples, offset) {
    const size = Math.min(2048, samples.length - offset);
    const span = Math.floor(size / this.bars.length);
    if (span < 1) return;
    this.container.dataset.active = 'true';
    for (const [index, bar] of this.bars.entries()) {
      const first = offset + index * span;
      let energy = 0;
      for (let sample = first; sample < first + span; sample++) energy += samples[sample] ** 2;
      const target = Math.min(1.24, 0.1 + Math.sqrt(energy / span) * 3.4);
      const level = this.levels[index] * 0.29 + target * 0.71;
      this.levels[index] = level;
      bar.style.setProperty('--level', level.toFixed(3));
    }
  }
}
