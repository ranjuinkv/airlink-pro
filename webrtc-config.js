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
      iceServers: iceServers || [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
      ],
      iceCandidatePoolSize: 6,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require'
    });
  }

  // High-Clarity 16:9 Horizontal Broadcast Presets
  const QUALITY_PRESETS = {
    '480p': { width: 854, height: 480, frameRate: 25, maxBitrate: 1500000, relayBitrate: 1200000 },
    '720p': { width: 1280, height: 720, frameRate: 30, maxBitrate: 3500000, relayBitrate: 2200000 },
    '1080p': { width: 1920, height: 1080, frameRate: 30, maxBitrate: 6000000, relayBitrate: 3500000 }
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
      // Prevent Chrome/Android WebRTC from blurring/downscaling HD resolution!
      params.degradationPreference = 'maintain-resolution';
      await videoSender.setParameters(params);
    } catch (_) {}
  }

  // IMPORTANT: Desktop Chrome & vMix MSE ONLY decode VP8/VP9 inside video/webm (NEVER h264 in webm!)
  // Keep video/mp4 strictly LAST so Android always picks vp8,opus while iPhone Safari can still record .mp4!
  function pickRecorderMimeType() {
    const candidates = [
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8',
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
   * Rock-Solid Low-Latency MediaSource (MSE) Player for 4G/5G & Wi-Fi HTTPS Relay
   * Guarantees Init Header is appended strictly FIRST before any live chunks.
   */
  class MseRelayPlayer {
    constructor(videoEl, onReady) {
      this.videoEl = videoEl;
      this.onReady = onReady;
      this.mediaSource = null;
      this.sourceBuffer = null;
      this.initData = null;
      this.initAppended = false;
      this.queue = [];
      this.objectUrl = null;
      this.mimeType = null;
      this.destroyed = false;
      this.hasStarted = false;
    }

    init(mimeType, initData) {
      this.destroy();
      this.destroyed = false;

      // Ensure explicit codec string for Chrome/vMix MSE compatibility
      let normalizedMime = mimeType || 'video/webm;codecs=vp8,opus';
      if (normalizedMime === 'video/webm') {
        normalizedMime = 'video/webm;codecs=vp8,opus';
      }
      this.mimeType = normalizedMime;
      this.initData = initData ? (initData instanceof Uint8Array ? initData : new Uint8Array(initData)) : null;
      this.initAppended = false;
      this.queue = [];

      if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(this.mimeType)) {
        if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/webm;codecs=vp8,opus')) {
          this.mimeType = 'video/webm;codecs=vp8,opus';
        } else {
          console.warn('[MSE] Unsupported mimeType:', this.mimeType);
          return false;
        }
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
          this._flush();
        } catch (err) {
          console.error('[MSE] addSourceBuffer failed:', err);
        }
      });
      return true;
    }

    append(data) {
      if (this.destroyed || !data) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      this.queue.push(bytes);
      if (this.queue.length > 20) {
        this.queue = this.queue.slice(-8);
      }
      this._flush();
    }

    _flush() {
      if (this.destroyed || !this.sourceBuffer || this.sourceBuffer.updating) return;

      // Step 1: Strictly append WebM EBML init header FIRST!
      if (!this.initAppended && this.initData) {
        this.initAppended = true;
        try {
          this.sourceBuffer.appendBuffer(this.initData);
          this.initData = null;
        } catch (err) {
          console.warn('[MSE] init header append failed:', err.message);
        }
        return;
      }

      if (this.queue.length === 0) return;

      try {
        const chunk = this.queue.shift();
        this.sourceBuffer.appendBuffer(chunk);

        // Ultra-low-latency live-edge chaser (~0.35s - 0.75s target)
        if (this.videoEl.buffered && this.videoEl.buffered.length > 0) {
          const end = this.videoEl.buffered.end(this.videoEl.buffered.length - 1);
          const start = this.videoEl.buffered.start(0);
          const lag = end - this.videoEl.currentTime;

          if (!this.hasStarted) {
            this.hasStarted = true;
            this.videoEl.currentTime = Math.max(start, end - 0.15);
            if (typeof this.onReady === 'function') this.onReady();
          } else if (lag > 0.95) {
            // Hard seek right back to live edge if network jitter built a queue
            this.videoEl.currentTime = Math.max(start, end - 0.14);
            this.videoEl.playbackRate = 1.0;
          } else if (lag > 0.42) {
            // Smoothly catch up without audible glitching
            this.videoEl.playbackRate = 1.12;
          } else {
            this.videoEl.playbackRate = 1.0;
          }

          if (end - start > 12 && !this.sourceBuffer.updating) {
            try {
              this.sourceBuffer.remove(start, end - 4);
            } catch (_) {}
          }
        }
      } catch (err) {
        console.debug('[MSE] chunk append skipped:', err.message);
      }
    }

    destroy() {
      this.destroyed = true;
      this.queue = [];
      this.initData = null;
      this.initAppended = false;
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
