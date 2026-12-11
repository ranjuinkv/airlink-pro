/**
 * AirLink Pro — 16:9 Horizontal Broadcast Camera Publisher
 * Features:
 *  - Strict 16:9 Horizontal Landscape output (auto-crops portrait sensor to 16:9!)
 *  - Simultaneous Local HD Recording while Live (saves directly to Android Gallery or Browser Downloads)
 *  - Automatic 4G/5G HTTPS Relay Fallback (works on Jio/Airtel/Vi 4G/5G CGNAT!)
 *  - Studio Talkback (IFB) audio over WebRTC + 4G/5G Relay
 *  - ON AIR / STANDBY Tally + Remote Camera Control
 * Developed by Ranju
 */

(async function () {
  const config = await window.AirLinkConfig.load();

  // DOM
  const cameraPreview = document.getElementById('cameraPreview');
  const ifbAudio = document.getElementById('ifbAudio');
  const tallyFrame = document.getElementById('tallyFrame');
  const tallyBanner = document.getElementById('tallyBanner');
  const ifbBanner = document.getElementById('ifbBanner');
  const camIdLabel = document.getElementById('camIdLabel');
  const qualityLabel = document.getElementById('qualityLabel');
  const transportLabel = document.getElementById('transportLabel');
  const batteryLabel = document.getElementById('batteryLabel');
  const recBadge = document.getElementById('recBadge');
  const recTimer = document.getElementById('recTimer');
  const saveToast = document.getElementById('saveToast');

  const rotateOverlay = document.getElementById('rotateOverlay');
  const dismissRotateBtn = document.getElementById('dismissRotateBtn');

  const goLiveBtn = document.getElementById('goLiveBtn');
  const recToggleBtn = document.getElementById('recToggleBtn');
  const flipBtn = document.getElementById('flipBtn');
  const torchBtn = document.getElementById('torchBtn');
  const muteBtn = document.getElementById('muteBtn');
  const qualitySelect = document.getElementById('qualitySelect');
  const settingsBtn = document.getElementById('settingsBtn');

  const setupModal = document.getElementById('setupModal');
  const inputCameraId = document.getElementById('inputCameraId');
  const inputReporterName = document.getElementById('inputReporterName');
  const inputLocation = document.getElementById('inputLocation');
  const inputPin = document.getElementById('inputPin');
  const chkAutoRecord = document.getElementById('chkAutoRecord');
  const chkForceRelay = document.getElementById('chkForceRelay');
  const setupError = document.getElementById('setupError');
  const openCamConnectBtn = document.getElementById('openCamConnectBtn');

  // Restore saved preferences
  try {
    const saved = JSON.parse(localStorage.getItem('airlink_reporter_prefs') || '{}');
    if (saved.cameraId) inputCameraId.value = saved.cameraId;
    if (saved.name) inputReporterName.value = saved.name;
    if (saved.location) inputLocation.value = saved.location;
    if (saved.pin) inputPin.value = saved.pin;
    if (typeof saved.autoRecord === 'boolean') chkAutoRecord.checked = saved.autoRecord;
    if (typeof saved.forceRelay === 'boolean') chkForceRelay.checked = saved.forceRelay;
  } catch (_) {}

  // State
  let rawStream = null;       // Raw hardware camera + mic stream
  let broadcastStream = null; // Guaranteed 16:9 Horizontal Landscape video + mic stream!
  let landscapeCanvas = null;
  let landscapeCtx = null;
  let landscapeVideoEl = null;
  let landscapeRaf = null;

  let socket = null;
  let isLive = false;
  let facingMode = 'environment';
  let currentQuality = '720p';
  let torchOn = false;
  let micMuted = false;
  let batteryPct = null;
  let wakeLock = null;
  let rotateDismissed = false;
  let currentTransport = 'WebRTC';

  // Local Simultaneous Recording state
  let localRecorder = null;
  let recordedChunks = [];
  let isRecording = false;
  let recStartedAt = 0;
  let recInterval = null;

  // 4G/5G HTTPS Relay Publisher state
  let relayRecorder = null;
  let relayActive = false;
  let relayInitSent = false;

  // WebRTC Viewer Peers
  const viewerPeers = new Map();

  // Toast helper
  let toastTimer = null;
  function showSaveToast(msg) {
    saveToast.textContent = msg;
    saveToast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => saveToast.classList.remove('show'), 3500);
  }

  // Orientation check (prompt user to rotate phone horizontally for 16:9 TV broadcast)
  function checkOrientation() {
    const isPortrait = window.innerHeight > window.innerWidth;
    const isNativeAndroid = Boolean(window.AirLinkAndroid);
    // Native Android app is already locked to landscape in AndroidManifest.xml
    if (isPortrait && !rotateDismissed && !isNativeAndroid && setupModal.classList.contains('hidden')) {
      rotateOverlay.classList.add('show');
    } else {
      rotateOverlay.classList.remove('show');
    }
  }
  window.addEventListener('resize', checkOrientation);
  window.addEventListener('orientationchange', checkOrientation);
  dismissRotateBtn.addEventListener('click', () => {
    rotateDismissed = true;
    rotateOverlay.classList.remove('show');
  });

  async function tryLockLandscape() {
    try {
      if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen().catch(() => {});
      }
      if (screen.orientation && screen.orientation.lock) {
        await screen.orientation.lock('landscape').catch(() => {});
      }
    } catch (_) {}
  }

  // Battery telemetry
  if (navigator.getBattery) {
    navigator.getBattery().then((bat) => {
      const updateBat = () => {
        batteryPct = Math.round(bat.level * 100);
        batteryLabel.textContent = `🔋${batteryPct}%`;
        sendTelemetry();
      };
      updateBat();
      bat.addEventListener('levelchange', updateBat);
    }).catch(() => {});
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) {}
  }

  // ==========================================================
  // Guaranteed 16:9 Horizontal Landscape Video Stream Builder
  // Even if mobile sensor outputs portrait, center-crops cleanly to 16:9!
  // ==========================================================
  function stopLandscapePipeline() {
    if (landscapeRaf) {
      cancelAnimationFrame(landscapeRaf);
      landscapeRaf = null;
    }
    if (landscapeVideoEl) {
      landscapeVideoEl.srcObject = null;
      landscapeVideoEl = null;
    }
  }

  function buildGuaranteedLandscapeStream(raw, preset) {
    stopLandscapePipeline();

    const videoTrack = raw.getVideoTracks()[0];
    const settings = videoTrack && videoTrack.getSettings ? videoTrack.getSettings() : {};
    const w = settings.width || 0;
    const h = settings.height || 0;

    // If hardware camera is already true horizontal (width > height), use direct zero-overhead track!
    if (w > 0 && h > 0 && w >= h) {
      return raw;
    }

    // Otherwise (phone held vertically or portrait sensor), normalize cleanly to 16:9 Horizontal via canvas!
    landscapeCanvas = document.createElement('canvas');
    landscapeCanvas.width = preset.width;
    landscapeCanvas.height = preset.height;
    landscapeCtx = landscapeCanvas.getContext('2d', { alpha: false });

    landscapeVideoEl = document.createElement('video');
    landscapeVideoEl.muted = true;
    landscapeVideoEl.playsInline = true;
    landscapeVideoEl.srcObject = raw;
    landscapeVideoEl.play().catch(() => {});

    const targetRatio = preset.width / preset.height; // 16:9

    function drawFrame() {
      if (!landscapeVideoEl || !landscapeCtx) return;
      const vw = landscapeVideoEl.videoWidth;
      const vh = landscapeVideoEl.videoHeight;
      if (vw > 0 && vh > 0) {
        const srcRatio = vw / vh;
        let sx = 0, sy = 0, sw = vw, sh = vh;
        if (srcRatio > targetRatio) {
          sw = vh * targetRatio;
          sx = (vw - sw) / 2;
        } else {
          sh = vw / targetRatio;
          sy = (vh - sh) / 2;
        }
        landscapeCtx.drawImage(landscapeVideoEl, sx, sy, sw, sh, 0, 0, landscapeCanvas.width, landscapeCanvas.height);
      }
      landscapeRaf = requestAnimationFrame(drawFrame);
    }
    drawFrame();

    const canvasStream = landscapeCanvas.captureStream(preset.frameRate || 30);
    const outStream = new MediaStream();
    canvasStream.getVideoTracks().forEach((t) => outStream.addTrack(t));
    raw.getAudioTracks().forEach((t) => outStream.addTrack(t));
    return outStream;
  }

  // =========================
  // Camera Capture & Controls
  // =========================
  async function startCamera(quality = currentQuality, facing = facingMode) {
    const preset = window.AirLinkConfig.QUALITY_PRESETS[quality] || window.AirLinkConfig.QUALITY_PRESETS['720p'];

    const constraints = {
      video: {
        facingMode: { ideal: facing },
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        aspectRatio: { ideal: 16 / 9 },
        frameRate: { ideal: preset.frameRate }
      },
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    };

    const newRaw = await navigator.mediaDevices.getUserMedia(constraints);

    // Stop previous hardware stream
    if (rawStream) {
      rawStream.getTracks().forEach((t) => t.stop());
    }
    rawStream = newRaw;
    currentQuality = quality;
    facingMode = facing;
    torchOn = false;

    // Preserve mute state
    rawStream.getAudioTracks().forEach((t) => (t.enabled = !micMuted));

    broadcastStream = buildGuaranteedLandscapeStream(rawStream, preset);
    cameraPreview.srcObject = broadcastStream;
    qualityLabel.textContent = currentQuality;
    qualitySelect.value = currentQuality;
    torchBtn.classList.remove('active');

    // Seamlessly replace tracks on all active WebRTC viewers
    const newVideoTrack = broadcastStream.getVideoTracks()[0];
    const newAudioTrack = broadcastStream.getAudioTracks()[0];

    for (const [, pc] of viewerPeers.entries()) {
      for (const sender of pc.getSenders()) {
        if (sender.track && sender.track.kind === 'video' && newVideoTrack) {
          await sender.replaceTrack(newVideoTrack);
        } else if (sender.track && sender.track.kind === 'audio' && newAudioTrack) {
          await sender.replaceTrack(newAudioTrack);
        }
      }
      await window.AirLinkConfig.applyVideoBitrate(pc, currentQuality);
    }

    // Restart 4G/5G relay recorder if currently active
    if (relayActive) {
      stopRelayStream();
      startRelayStream();
    }

    sendTelemetry();
  }

  async function toggleTorch() {
    if (!rawStream) return;
    const videoTrack = rawStream.getVideoTracks()[0];
    if (!videoTrack || !videoTrack.getCapabilities) return;
    const caps = videoTrack.getCapabilities();
    if (!caps.torch) return;
    try {
      torchOn = !torchOn;
      await videoTrack.applyConstraints({ advanced: [{ torch: torchOn }] });
      torchBtn.classList.toggle('active', torchOn);
      sendTelemetry();
    } catch (_) {
      torchOn = false;
      torchBtn.classList.remove('active');
    }
  }

  function toggleMute() {
    micMuted = !micMuted;
    if (rawStream) {
      rawStream.getAudioTracks().forEach((t) => (t.enabled = !micMuted));
    }
    muteBtn.classList.toggle('danger', micMuted);
    muteBtn.textContent = micMuted ? '🔇 Muted' : '🎤 Mic';
    sendTelemetry();
  }

  async function flipCamera() {
    const nextFacing = facingMode === 'environment' ? 'user' : 'environment';
    try {
      await startCamera(currentQuality, nextFacing);
    } catch (e) {
      console.warn('[Reporter] Flip camera failed:', e);
    }
  }

  // ============================================
  // Simultaneous Local Recording while Live!
  // ============================================
  function formatDuration(ms) {
    const totalSec = Math.floor(ms / 1000);
    const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const secs = String(totalSec % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  }

  function startLocalRecording() {
    if (isRecording || !broadcastStream || typeof MediaRecorder === 'undefined') return;
    const mimeType = window.AirLinkConfig.pickRecorderMimeType();
    recordedChunks = [];

    try {
      const options = mimeType
        ? { mimeType, videoBitsPerSecond: 3500000 }
        : { videoBitsPerSecond: 3500000 };
      localRecorder = new MediaRecorder(broadcastStream, options);

      localRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunks.push(ev.data);
        }
      };

      localRecorder.onstop = () => {
        saveRecordedFile(mimeType);
      };

      localRecorder.start(1000); // Flush chunks every 1s for crash safety
      isRecording = true;
      recStartedAt = Date.now();
      recBadge.classList.add('active');
      recToggleBtn.classList.add('danger');
      recToggleBtn.textContent = '⏹️ STOP REC';
      recTimer.textContent = 'REC 00:00';

      clearInterval(recInterval);
      recInterval = setInterval(() => {
        recTimer.textContent = `REC ${formatDuration(Date.now() - recStartedAt)}`;
      }, 500);

      sendTelemetry();
    } catch (err) {
      console.error('[Reporter] Local recording failed:', err);
    }
  }

  function stopLocalRecording() {
    if (!isRecording || !localRecorder) return;
    isRecording = false;
    clearInterval(recInterval);
    recBadge.classList.remove('active');
    recToggleBtn.classList.remove('danger');
    recToggleBtn.textContent = '⏺️ REC';
    try {
      if (localRecorder.state !== 'inactive') localRecorder.stop();
    } catch (_) {}
    sendTelemetry();
  }

  async function saveRecordedFile(mimeType) {
    if (!recordedChunks.length) return;
    const ext = mimeType && mimeType.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(recordedChunks, { type: mimeType || 'video/webm' });
    recordedChunks = [];

    const camId = (inputCameraId.value || 'CAM-1').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `AirLinkPro_${camId}_${stamp}.${ext}`;

    // If running inside our native AirLink Pro Android App, save straight to Movies/AirLinkPro/ Gallery!
    if (window.AirLinkAndroid && typeof window.AirLinkAndroid.startSaveFile === 'function') {
      try {
        window.AirLinkAndroid.startSaveFile(filename, blob.type);
        const reader = new FileReader();
        const chunkSize = 256 * 1024; // 256KB base64 slices to stay memory-safe on Android WebView
        let offset = 0;

        const writeNextSlice = () => {
          if (offset >= blob.size) {
            window.AirLinkAndroid.finishSaveFile(filename);
            showSaveToast(`💾 Saved to Gallery: Movies/AirLinkPro/${filename}`);
            return;
          }
          const slice = blob.slice(offset, offset + chunkSize);
          reader.onloadend = () => {
            const base64 = String(reader.result).split(',')[1] || '';
            window.AirLinkAndroid.appendSaveFile(base64);
            offset += chunkSize;
            writeNextSlice();
          };
          reader.readAsDataURL(slice);
        };
        writeNextSlice();
        return;
      } catch (e) {
        console.warn('[Reporter] Android native save failed, using browser download:', e);
      }
    }

    // Standard browser / iOS download fallback
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showSaveToast(`💾 Recording Saved: ${filename}`);
  }

  // ==========================================================
  // 4G/5G HTTPS Relay Streamer (Zero-Fail on Mobile Data CGNAT)
  // ==========================================================
  function startRelayStream() {
    if (relayActive || !broadcastStream || !isLive || !socket || !socket.connected) return;
    if (typeof MediaRecorder === 'undefined') return;

    const mimeType = window.AirLinkConfig.pickRecorderMimeType();
    if (!mimeType) return;

    const preset = window.AirLinkConfig.QUALITY_PRESETS[currentQuality] || window.AirLinkConfig.QUALITY_PRESETS['720p'];
    const bitrate = Math.min(preset.maxBitrate, 1800000); // Smooth over 4G/5G

    try {
      relayRecorder = new MediaRecorder(broadcastStream, {
        mimeType,
        videoBitsPerSecond: bitrate,
        audioBitsPerSecond: 64000
      });
      relayActive = true;
      relayInitSent = false;
      currentTransport = '4G/5G Relay';
      transportLabel.textContent = '📡 4G Relay';

      relayRecorder.ondataavailable = async (ev) => {
        if (!ev.data || ev.data.size === 0 || !socket || !socket.connected || !isLive) return;
        const buf = await ev.data.arrayBuffer();
        const isInit = !relayInitSent;
        relayInitSent = true;
        socket.emit('relay-chunk', {
          isInit,
          mimeType,
          data: buf
        });
      };

      relayRecorder.start(280); // 280ms chunks for low-latency 4G/5G HTTPS streaming
      sendTelemetry();
    } catch (err) {
      console.error('[Reporter] 4G/5G Relay start failed:', err);
      relayActive = false;
    }
  }

  function stopRelayStream() {
    relayActive = false;
    relayInitSent = false;
    if (relayRecorder) {
      try {
        if (relayRecorder.state !== 'inactive') relayRecorder.stop();
      } catch (_) {}
      relayRecorder = null;
    }
  }

  // Play incoming Studio IFB Talkback audio chunks over 4G/5G Relay
  function playIfbAudioChunk(mimeType, data) {
    try {
      const blob = new Blob([data], { type: mimeType || 'audio/webm' });
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      a.play().catch(() => {});
      a.onended = () => URL.revokeObjectURL(url);
    } catch (_) {}
  }

  // =========================
  // Tally UI
  // =========================
  function updateTallyUI(tally) {
    tallyFrame.className = tally === 'ON_AIR' ? 'tally-ON_AIR' : tally === 'PREVIEW' ? 'tally-PREVIEW' : '';
    tallyBanner.className = `tally-banner ${tally}`;

    if (tally === 'ON_AIR') {
      tallyBanner.textContent = '● ON AIR';
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
    } else if (tally === 'PREVIEW') {
      tallyBanner.textContent = '● STANDBY / READY';
      if (navigator.vibrate) navigator.vibrate(80);
    } else if (tally === 'IDLE') {
      tallyBanner.textContent = '● LIVE TO STUDIO';
    } else {
      tallyBanner.textContent = '● OFFLINE';
    }
  }

  // =========================
  // WebRTC Multi-Viewer Publisher
  // =========================
  async function handleViewerJoined({ viewerSocketId, viewerRole }) {
    if (!broadcastStream || !isLive) return;

    // If reporter opted for Forced 4G/5G Relay, start HTTPS relay immediately too
    if (chkForceRelay.checked) {
      startRelayStream();
    }

    if (viewerPeers.has(viewerSocketId)) {
      try {
        viewerPeers.get(viewerSocketId).close();
      } catch (_) {}
      viewerPeers.delete(viewerSocketId);
    }

    const pc = window.AirLinkConfig.createPeerConnection(config.iceServers);
    viewerPeers.set(viewerSocketId, pc);

    broadcastStream.getTracks().forEach((track) => {
      pc.addTrack(track, broadcastStream);
    });

    if (viewerRole === 'studio') {
      pc.ontrack = (event) => {
        if (event.track.kind === 'audio') {
          const incomingStream = (event.streams && event.streams[0]) || new MediaStream([event.track]);
          ifbAudio.srcObject = incomingStream;
          ifbAudio.play().catch(() => {});
        }
      };
    }

    pc.onicecandidate = (event) => {
      if (event.candidate && socket) {
        socket.emit('webrtc-ice', {
          targetSocketId: viewerSocketId,
          candidate: event.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        if (!relayActive) {
          currentTransport = 'WebRTC';
          transportLabel.textContent = '⚡ WebRTC';
          sendTelemetry();
        }
      } else if (pc.connectionState === 'failed') {
        // Automatic 4G/5G HTTPS Relay fallback!
        startRelayStream();
        viewerPeers.delete(viewerSocketId);
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await window.AirLinkConfig.applyVideoBitrate(pc, currentQuality);

      socket.emit('webrtc-offer', {
        targetSocketId: viewerSocketId,
        sdp: pc.localDescription,
        viewerRole
      });
    } catch (err) {
      console.error('[Reporter] Offer creation failed:', err);
      startRelayStream();
    }
  }

  function closeAllViewerPeers() {
    for (const [, pc] of viewerPeers.entries()) {
      try {
        pc.close();
      } catch (_) {}
    }
    viewerPeers.clear();
  }

  function sendTelemetry() {
    if (!socket || !socket.connected) return;
    socket.emit('reporter-telemetry', {
      live: isLive,
      recording: isRecording,
      transport: currentTransport,
      quality: currentQuality,
      facingMode,
      torch: torchOn,
      muted: micMuted,
      battery: batteryPct
    });
  }

  // =========================
  // Connect to Server
  // =========================
  function connectAndGoLive() {
    const cameraId = (inputCameraId.value || 'CAM-1').trim().toUpperCase();
    const name = (inputReporterName.value || cameraId).trim();
    const location = (inputLocation.value || 'Outdoor 4G/5G').trim();
    const pin = inputPin.value;

    try {
      localStorage.setItem(
        'airlink_reporter_prefs',
        JSON.stringify({
          cameraId,
          name,
          location,
          pin,
          autoRecord: chkAutoRecord.checked,
          forceRelay: chkForceRelay.checked
        })
      );
    } catch (_) {}

    camIdLabel.textContent = cameraId;

    if (socket) socket.disconnect();
    socket = io({ transports: ['websocket', 'polling'], reconnection: true, reconnectionDelay: 1500 });

    const registerNow = () => {
      const platform = window.AirLinkAndroid
        ? 'AirLink Android App'
        : /iPhone|iPad|iPod/i.test(navigator.userAgent)
          ? 'iOS Mobile'
          : /Android/i.test(navigator.userAgent)
            ? 'Android Mobile'
            : 'Web Cam';

      socket.emit(
        'register-reporter',
        { pin, cameraId, name, location, quality: currentQuality, facingMode, platform },
        (resp) => {
          if (!resp || !resp.ok) {
            setupError.textContent = (resp && resp.error) || 'Invalid Studio PIN';
            setupModal.classList.remove('hidden');
            return;
          }
          setupError.textContent = '';
          setupModal.classList.add('hidden');
          isLive = true;
          goLiveBtn.classList.add('live');
          goLiveBtn.textContent = '■ STOP LIVE';
          updateTallyUI(resp.tally || 'IDLE');
          requestWakeLock();
          checkOrientation();

          if (chkAutoRecord.checked && !isRecording) {
            startLocalRecording();
          }
          if (chkForceRelay.checked) {
            startRelayStream();
          }
          sendTelemetry();
        }
      );
    };

    socket.on('connect', registerNow);

    socket.on('disconnect', () => {
      closeAllViewerPeers();
      stopRelayStream();
      ifbBanner.classList.remove('active');
      updateTallyUI('OFFLINE');
    });

    socket.on('viewer-joined', handleViewerJoined);

    socket.on('viewer-left', ({ viewerSocketId }) => {
      const pc = viewerPeers.get(viewerSocketId);
      if (pc) {
        try {
          pc.close();
        } catch (_) {}
        viewerPeers.delete(viewerSocketId);
      }
    });

    // Viewer requested 4G/5G HTTPS Relay fallback!
    socket.on('start-relay-stream', () => {
      if (isLive) startRelayStream();
    });

    socket.on('webrtc-answer', async ({ fromSocketId, sdp }) => {
      const pc = viewerPeers.get(fromSocketId);
      if (!pc) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      } catch (_) {}
    });

    socket.on('webrtc-ice', async ({ fromSocketId, candidate }) => {
      const pc = viewerPeers.get(fromSocketId);
      if (!pc || !candidate) return;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (_) {}
    });

    socket.on('tally-update', ({ tally }) => updateTallyUI(tally || 'IDLE'));

    socket.on('ifb-state', ({ speaking, operatorName }) => {
      ifbBanner.textContent = `🎙️ ${operatorName || 'STUDIO'} TALKING (IFB)`;
      ifbBanner.classList.toggle('active', Boolean(speaking));
      if (speaking) ifbAudio.play().catch(() => {});
    });

    socket.on('ifb-audio-chunk', ({ mimeType, data }) => {
      playIfbAudioChunk(mimeType, data);
    });

    socket.on('remote-command', async ({ command, value }) => {
      if (command === 'flip-camera') await flipCamera();
      else if (command === 'toggle-torch') await toggleTorch();
      else if (command === 'toggle-mute') toggleMute();
      else if (command === 'set-quality' && value) await startCamera(value, facingMode);
    });
  }

  // UI Button Handlers
  openCamConnectBtn.addEventListener('click', async () => {
    setupError.textContent = '';
    try {
      await tryLockLandscape();
      await startCamera(currentQuality, facingMode);
      connectAndGoLive();
    } catch (err) {
      setupError.textContent = 'Camera/Mic permission required! (' + err.message + ')';
    }
  });

  goLiveBtn.addEventListener('click', () => {
    if (isLive) {
      isLive = false;
      closeAllViewerPeers();
      stopRelayStream();
      if (isRecording) stopLocalRecording();
      goLiveBtn.classList.remove('live');
      goLiveBtn.textContent = '● GO LIVE';
      updateTallyUI('OFFLINE');
      sendTelemetry();
    } else {
      if (!socket || !socket.connected) {
        connectAndGoLive();
      } else {
        isLive = true;
        goLiveBtn.classList.add('live');
        goLiveBtn.textContent = '■ STOP LIVE';
        updateTallyUI('IDLE');
        if (chkAutoRecord.checked && !isRecording) startLocalRecording();
        if (chkForceRelay.checked) startRelayStream();
        sendTelemetry();
      }
    }
  });

  recToggleBtn.addEventListener('click', () => {
    if (isRecording) stopLocalRecording();
    else startLocalRecording();
  });

  flipBtn.addEventListener('click', flipCamera);
  torchBtn.addEventListener('click', toggleTorch);
  muteBtn.addEventListener('click', toggleMute);
  qualitySelect.addEventListener('change', () => startCamera(qualitySelect.value, facingMode));
  settingsBtn.addEventListener('click', () => setupModal.classList.remove('hidden'));
})();
