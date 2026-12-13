/**
 * AirLink Pro — 16:9 Horizontal Broadcast Camera Publisher (Rock-Solid v2.1)
 * Fixes:
 *  - Non-blocking camera startup with graceful constraint fallback
 *  - Unified single MediaRecorder (simultaneous 4G/5G Relay + Local Gallery Recording with ZERO dual-encoder conflicts!)
 *  - Immediate fresh keyframe/header when Studio or vMix requests Relay
 *  - Live visual bytes-sent telemetry on phone HUD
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
  const cueBanner = document.getElementById('cueBanner');
  const cueBannerText = document.getElementById('cueBannerText');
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

  // Unique persistent Device ID per phone (so multiple phones never kick each other off!)
  let deviceId = '';
  try {
    deviceId = localStorage.getItem('airlink_device_id') || '';
    if (!deviceId) {
      deviceId = 'DEV-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
      localStorage.setItem('airlink_device_id', deviceId);
    }
  } catch (_) {
    deviceId = 'DEV-' + Math.random().toString(36).slice(2, 10);
  }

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
  let rawStream = null;
  let broadcastStream = null;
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
  let currentTransport = 'Connecting';

  // Unified MediaRecorder State (handles BOTH 4G/5G Relay AND Local Gallery Recording cleanly!)
  let unifiedRecorder = null;
  let unifiedMimeType = '';
  let relayStreaming = false;
  let relayInitSent = false;
  let relayBytesSent = 0;

  let isRecording = false;
  let recordedChunks = [];
  let recStartedAt = 0;
  let recInterval = null;

  // WebRTC Viewer Peers
  const viewerPeers = new Map();

  let toastTimer = null;
  let cueTimer = null;
  function showSaveToast(msg) {
    saveToast.textContent = msg;
    saveToast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => saveToast.classList.remove('show'), 3500);
  }

  function showStudioCue(message, style = 'info', durationSec = 9) {
    if (!cueBanner || !cueBannerText) return;
    cueBannerText.textContent = message;
    cueBanner.className = `active style-${style}`;
    if (navigator.vibrate) {
      navigator.vibrate(style === 'urgent' ? [150, 70, 150, 70, 150] : [100, 50, 100]);
    }
    clearTimeout(cueTimer);
    cueTimer = setTimeout(() => {
      cueBanner.className = '';
    }, (durationSec || 9) * 1000);
  }

  if (cueBanner) {
    cueBanner.addEventListener('click', () => {
      clearTimeout(cueTimer);
      cueBanner.className = '';
    });
  }

  function checkOrientation() {
    const isPortrait = window.innerHeight > window.innerWidth;
    const isNativeAndroid = Boolean(window.AirLinkAndroid);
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

  function tryLockLandscapeNonBlocking() {
    try {
      if (screen.orientation && screen.orientation.lock) {
        screen.orientation.lock('landscape').catch(() => {});
      }
    } catch (_) {}
  }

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

    // If hardware camera already outputs landscape (or unknown dims while phone is locked landscape), use direct track!
    if ((w > 0 && h > 0 && w >= h) || (w === 0 && window.innerWidth >= window.innerHeight)) {
      return raw;
    }

    // Center-crop portrait sensor cleanly to 16:9 Horizontal via offscreen canvas
    landscapeCanvas = document.createElement('canvas');
    landscapeCanvas.width = preset.width;
    landscapeCanvas.height = preset.height;
    landscapeCtx = landscapeCanvas.getContext('2d', { alpha: false });

    landscapeVideoEl = document.createElement('video');
    landscapeVideoEl.muted = true;
    landscapeVideoEl.playsInline = true;
    landscapeVideoEl.srcObject = raw;
    landscapeVideoEl.play().catch(() => {});

    const targetRatio = preset.width / preset.height;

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
  // Camera Capture with Graceful Fallback
  // =========================
  async function startCamera(quality = currentQuality, facing = facingMode) {
    const preset = window.AirLinkConfig.QUALITY_PRESETS[quality] || window.AirLinkConfig.QUALITY_PRESETS['720p'];

    let newRaw;
    try {
      newRaw = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facing },
          width: { ideal: preset.width },
          height: { ideal: preset.height },
          frameRate: { ideal: preset.frameRate }
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (firstErr) {
      // Fallback for strict Android/iOS camera drivers
      console.warn('[Reporter] Retrying simple camera constraints:', firstErr.message);
      newRaw = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing },
        audio: true
      });
    }

    if (rawStream) {
      rawStream.getTracks().forEach((t) => t.stop());
    }
    rawStream = newRaw;
    currentQuality = quality;
    facingMode = facing;
    torchOn = false;

    rawStream.getAudioTracks().forEach((t) => (t.enabled = !micMuted));

    broadcastStream = buildGuaranteedLandscapeStream(rawStream, preset);
    cameraPreview.srcObject = broadcastStream;
    cameraPreview.play().catch(() => {});
    qualityLabel.textContent = currentQuality;
    qualitySelect.value = currentQuality;
    torchBtn.classList.remove('active');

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

    // Restart unified recorder if recording or relaying
    if (relayStreaming || isRecording) {
      restartUnifiedRecorder(false);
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

  // =========================================================================
  // UNIFIED SINGLE MEDIARECORDER (Simultaneous 4G/5G Relay + Local Recording!)
  // Uses ONLY ONE hardware video encoder so Android NEVER drops or hangs!
  // =========================================================================
  function formatDuration(ms) {
    const totalSec = Math.floor(ms / 1000);
    const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const secs = String(totalSec % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  }

  function stopUnifiedRecorder(savePendingRecording) {
    const rec = unifiedRecorder;
    unifiedRecorder = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch (_) {}
    }
    if (savePendingRecording && recordedChunks.length > 0) {
      saveRecordedFile(unifiedMimeType);
    }
  }

  function startUnifiedRecorder() {
    if (!broadcastStream || typeof MediaRecorder === 'undefined') return;
    if (unifiedRecorder && unifiedRecorder.state === 'recording') return;

    unifiedMimeType = window.AirLinkConfig.pickRecorderMimeType() || 'video/webm';
    const preset = window.AirLinkConfig.QUALITY_PRESETS[currentQuality] || window.AirLinkConfig.QUALITY_PRESETS['720p'];
    const bitrate = preset.relayBitrate || 3000000;

    relayInitSent = false;

    try {
      const opts = MediaRecorder.isTypeSupported(unifiedMimeType)
        ? { mimeType: unifiedMimeType, videoBitsPerSecond: bitrate, audioBitsPerSecond: 96000 }
        : { videoBitsPerSecond: bitrate };

      const rec = new MediaRecorder(broadcastStream, opts);
      unifiedRecorder = rec;

      rec.ondataavailable = async (ev) => {
        if (!ev.data || ev.data.size === 0) return;

        // 1. Save chunk for simultaneous local recording if enabled
        if (isRecording) {
          recordedChunks.push(ev.data);
        }

        // 2. Relay chunk over HTTPS Socket.IO to Studio & vMix if relay is active
        if (relayStreaming && isLive && socket && socket.connected) {
          try {
            const buf = await ev.data.arrayBuffer();
            const isInit = !relayInitSent;
            relayInitSent = true;
            relayBytesSent += buf.byteLength;
            socket.emit('relay-chunk', {
              isInit,
              mimeType: unifiedMimeType,
              data: buf
            });
            const mb = (relayBytesSent / (1024 * 1024)).toFixed(1);
            transportLabel.textContent = `📡 Relay ${mb}MB`;
          } catch (_) {}
        }
      };

      rec.start(180); // 180ms balanced chunks for sharp HD clarity & low latency!
    } catch (err) {
      console.error('[Reporter] Unified MediaRecorder failed:', err);
      transportLabel.textContent = '⚠️ Rec Err';
    }
  }

  function restartUnifiedRecorder(saveRecordingFirst) {
    stopUnifiedRecorder(saveRecordingFirst);
    if (relayStreaming || isRecording) {
      startUnifiedRecorder();
    }
  }

  function startLocalRecording() {
    if (isRecording || !broadcastStream) return;
    recordedChunks = [];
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

    // Start fresh recorder so recorded file begins with a valid WebM header!
    restartUnifiedRecorder(false);
    sendTelemetry();
  }

  function stopLocalRecording() {
    if (!isRecording) return;
    isRecording = false;
    clearInterval(recInterval);
    recBadge.classList.remove('active');
    recToggleBtn.classList.remove('danger');
    recToggleBtn.textContent = '⏺️ REC';

    if (recordedChunks.length > 0) {
      saveRecordedFile(unifiedMimeType);
    }

    if (!relayStreaming) {
      stopUnifiedRecorder(false);
    }
    sendTelemetry();
  }

  function activateRelayStream(forceFreshHeader = false) {
    if (!broadcastStream || !isLive || !socket || !socket.connected) return;
    const wasRelaying = relayStreaming;
    relayStreaming = true;
    currentTransport = '4G/5G Relay';
    transportLabel.textContent = '📡 4G Relay';

    if (!wasRelaying || forceFreshHeader || !unifiedRecorder || unifiedRecorder.state !== 'recording') {
      // Restarting emits a brand-new WebM init header + immediate keyframe for instant playback!
      restartUnifiedRecorder(false);
    }
    sendTelemetry();
  }

  function deactivateRelayStream() {
    relayStreaming = false;
    relayInitSent = false;
    relayBytesSent = 0;
    if (!isRecording) {
      stopUnifiedRecorder(false);
    }
  }

  async function saveRecordedFile(mimeType) {
    if (!recordedChunks.length) return;
    const ext = mimeType && mimeType.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(recordedChunks, { type: mimeType || 'video/webm' });
    recordedChunks = [];

    const camId = (inputCameraId.value || 'CAM-1').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `AirLinkPro_${camId}_${stamp}.${ext}`;

    if (window.AirLinkAndroid && typeof window.AirLinkAndroid.startSaveFile === 'function') {
      try {
        window.AirLinkAndroid.startSaveFile(filename, blob.type);
        const reader = new FileReader();
        const chunkSize = 256 * 1024;
        let offset = 0;

        const writeNextSlice = () => {
          if (offset >= blob.size) {
            window.AirLinkAndroid.finishSaveFile(filename);
            showSaveToast(`💾 Saved: Movies/AirLinkPro/${filename}`);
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
        console.warn('[Reporter] Android save failed, fallback download:', e);
      }
    }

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

    if (chkForceRelay.checked) {
      activateRelayStream(true);
      return;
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

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        if (!relayStreaming) {
          currentTransport = 'WebRTC';
          transportLabel.textContent = '⚡ WebRTC';
          sendTelemetry();
        }
      } else if (st === 'failed' || st === 'disconnected') {
        activateRelayStream(true);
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
      console.error('[Reporter] Offer failed, using Relay:', err);
      activateRelayStream(true);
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
    transportLabel.textContent = '⏳ Linking...';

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
        { pin, cameraId, deviceId, name, location, quality: currentQuality, facingMode, platform },
        (resp) => {
          if (!resp || !resp.ok) {
            setupError.textContent = (resp && resp.error) || 'Invalid Studio PIN';
            setupModal.classList.remove('hidden');
            return;
          }
          // Use server-assigned unique Camera ID (auto-assigns CAM-2, CAM-3... if CAM-1 is already live!)
          if (resp.cameraId) {
            camIdLabel.textContent = resp.cameraId;
            inputCameraId.value = resp.cameraId;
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
            activateRelayStream(true);
          }
          sendTelemetry();
        }
      );
    };

    socket.on('connect', registerNow);

    socket.on('connect_error', (err) => {
      transportLabel.textContent = '⚠️ Offline';
      setupError.textContent = 'Server connecting... (' + err.message + ')';
    });

    socket.on('disconnect', () => {
      closeAllViewerPeers();
      deactivateRelayStream();
      ifbBanner.classList.remove('active');
      updateTallyUI('OFFLINE');
      transportLabel.textContent = '⟳ Reconnecting';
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

    // Studio or vMix requested 4G/5G HTTPS Relay fallback -> send fresh init header + live video!
    socket.on('start-relay-stream', () => {
      if (isLive) activateRelayStream(true);
    });

    socket.on('webrtc-answer', async ({ fromSocketId, sdp }) => {
      const pc = viewerPeers.get(fromSocketId);
      if (!pc) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      } catch (e) {
        console.warn('[Reporter] Answer error, switching to relay:', e.message);
        activateRelayStream(true);
      }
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

    socket.on('studio-cue', ({ message, style, durationSec }) => {
      if (message) showStudioCue(message, style, durationSec);
    });

    socket.on('remote-command', async ({ command, value }) => {
      if (command === 'flip-camera') await flipCamera();
      else if (command === 'toggle-torch') await toggleTorch();
      else if (command === 'toggle-mute') toggleMute();
      else if (command === 'set-quality' && value) await startCamera(value, facingMode);
    });

    socket.on('force-disconnect', ({ reason } = {}) => {
      isLive = false;
      closeAllViewerPeers();
      deactivateRelayStream();
      if (isRecording) stopLocalRecording();
      updateTallyUI('OFFLINE');
      setupError.textContent = reason || 'Disconnected by Studio Director.';
      setupModal.classList.remove('hidden');
      try {
        socket.disconnect();
      } catch (_) {}
    });
  }

  // UI Handlers
  openCamConnectBtn.addEventListener('click', async () => {
    setupError.textContent = '';
    openCamConnectBtn.disabled = true;
    openCamConnectBtn.textContent = 'Opening Camera...';
    try {
      tryLockLandscapeNonBlocking();
      await startCamera(currentQuality, facingMode);
      connectAndGoLive();
    } catch (err) {
      setupError.textContent = 'Camera/Mic error: ' + err.message;
    } finally {
      openCamConnectBtn.disabled = false;
      openCamConnectBtn.textContent = '📷 Open 16:9 Camera & Go Live';
    }
  });

  goLiveBtn.addEventListener('click', () => {
    if (isLive) {
      isLive = false;
      closeAllViewerPeers();
      deactivateRelayStream();
      if (isRecording) stopLocalRecording();
      goLiveBtn.classList.remove('live');
      goLiveBtn.textContent = '● GO LIVE';
      updateTallyUI('OFFLINE');
      transportLabel.textContent = '16:9';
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
        if (chkForceRelay.checked) activateRelayStream(true);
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
