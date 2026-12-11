/**
 * AirLink Pro — Shared WebRTC, MSE 4G/5G Relay Player & Config Helper
 * Developed by Ranju
 */

window.AirLinkConfig = (function () {
  let cachedConfig = null;

  async function load() {
    if (cachedConfig) return cachedConfig;
    try {
      const res = await fetch('/api/config');
      cachedConfig = await res.json();
    } catch (err) {
      console.warn('[AirLinkConfig] Falling back to default config:', err);
      cachedConfig = {
        appName: 'AirLink Pro',
        developer: 'Developed by Ranju',
        channelName: 'Kozhikode Vision',
        maxSlots: 6,
        pinRequired: true,
        apkAvailable: false,
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
      };
    }
    return cachedConfig;
  }

  function createPeerConnection(iceServers) {
    return new RTCPeerConnection({
      iceServers: iceServers || [{ urls: 'stun:stun.l.google.com:19302' }],
      iceCandidatePoolSize: 6,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require'
    });
  }

  // Strict 16:9 Horizontal Landscape Broadcast Presets
  const QUALITY_PRESETS = {
    '480p': { width: 854, height: 480, frameRate: 25, maxBitrate: 1100000 },
    '720p': { width: 1280, height: 720, frameRate: 30, maxBitrate: 2200000 },
    '1080p': { width: 1920, height: 1080, frameRate: 30, maxBitrate: 4200000 }
  };

  async function applyVideoBitrate(pc, qualityKey) {
    const preset = QUALITY_PRESETS[qualityKey] || QUALITY_PRESETS['720p'];
    const senders = pc.getSenders();
    const videoSender = senders.find((s) => s.track && s.track.kind === 'video');
    if (!videoSender) return;
    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = preset.maxBitrate;
      await videoSender.setParameters(params);
    } catch (_) {}
  }

  function pickRecorderMimeType() {
    const candidates = [
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=h264,opus',
      'video/webm',
      'video/mp4'
    ];
    for (const mime of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    }
    return '';
  }

  /**
   * Low-latency MediaSource (MSE) Player for 4G/5G HTTPS Relay Fallback
   * Works cleanly inside Chrome, Edge, and vMix Web Browser Input.
   */
  class MseRelayPlayer {
    constructor(videoEl, onReady) {
      this.videoEl = videoEl;
      this.onReady = onReady;
      this.mediaSource = null;
      this.sourceBuffer = null;
      this.queue = [];
      this.objectUrl = null;
      this.mimeType = null;
      this.destroyed = false;
      this.hasStarted = false;
    }

    init(mimeType, initData) {
      this.destroy();
      this.destroyed = false;
      this.mimeType = mimeType || 'video/webm;codecs=vp8,opus';

      if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(this.mimeType)) {
        console.warn('[MSE] Unsupported mimeType:', this.mimeType);
        return false;
      }

      this.mediaSource = new MediaSource();
      this.objectUrl = URL.createObjectURL(this.mediaSource);
      this.videoEl.srcObject = null;
      this.videoEl.src = this.objectUrl;

      this.mediaSource.addEventListener('sourceopen', () => {
        if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
        try {
          this.sourceBuffer = this.mediaSource.addSourceBuffer(this.mimeType);
          this.sourceBuffer.mode = 'sequence';
          this.sourceBuffer.addEventListener('updateend', () => this._flush());
          if (initData) this.append(initData);
        } catch (err) {
          console.error('[MSE] addSourceBuffer failed:', err);
        }
      });
      return true;
    }

    append(data) {
      if (this.destroyed) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      this.queue.push(bytes);
      // Drop stale queued chunks if queue grows too large
      if (this.queue.length > 15) {
        this.queue = this.queue.slice(-6);
      }
      this._flush();
    }

    _flush() {
      if (this.destroyed || !this.sourceBuffer || this.sourceBuffer.updating || this.queue.length === 0) return;
      try {
        const chunk = this.queue.shift();
        this.sourceBuffer.appendBuffer(chunk);

        // Trim old buffer & chase live edge so 4G/5G relay stays ~0.8-1.2s low latency!
        if (this.videoEl.buffered && this.videoEl.buffered.length > 0) {
          const end = this.videoEl.buffered.end(this.videoEl.buffered.length - 1);
          const start = this.videoEl.buffered.start(0);
          if (!this.hasStarted) {
            this.hasStarted = true;
            if (typeof this.onReady === 'function') this.onReady();
          }
          if (end - this.videoEl.currentTime > 1.8) {
            this.videoEl.currentTime = Math.max(0, end - 0.35);
          }
          if (end - start > 25 && !this.sourceBuffer.updating) {
            try {
              this.sourceBuffer.remove(start, end - 10);
            } catch (_) {}
          }
        }
      } catch (err) {
        console.debug('[MSE] append error:', err.message);
      }
    }

    destroy() {
      this.destroyed = true;
      this.queue = [];
      this.hasStarted = false;
      if (this.objectUrl) {
        try {
          URL.revokeObjectURL(this.objectUrl);
        } catch (_) {}
        this.objectUrl = null;
      }
      this.sourceBuffer = null;
      this.mediaSource = null;
    }
  }

  return {
    load,
    createPeerConnection,
    QUALITY_PRESETS,
    applyVideoBitrate,
    pickRecorderMimeType,
    MseRelayPlayer
  };
})();
