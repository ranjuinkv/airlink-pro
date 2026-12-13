/**
 * AirLink Pro — Studio Receiver Dashboard Controller
 * 12-Reporter Multiviewer Wall (with Looping Animated Logo Standby)
 * + 6-Slot vMix Routing + Dual-Mode WebRTC & 4G/5G HTTPS Relay + Talkback (IFB) + Tally + Remote Control
 * Developed by Ranju
 */

(async function () {
  const config = await window.AirLinkConfig.load();
  const MAX_SLOTS = config.maxSlots || 6;
  const TOTAL_MONITORS = 12;

  // DOM References
  const channelNameLabel = document.getElementById('channelNameLabel');
  const serverDot = document.getElementById('serverDot');
  const serverStatusText = document.getElementById('serverStatusText');
  const reporterCount = document.getElementById('reporterCount');
  const vmixCount = document.getElementById('vmixCount');
  const studioClock = document.getElementById('studioClock');
  const slotsGrid = document.getElementById('slotsGrid');
  const reportersGrid = document.getElementById('reportersGrid');
  const studioMicSelect = document.getElementById('studioMicSelect');
  const studioMicMeter = document.getElementById('studioMicMeter');
  const talkAllBtn = document.getElementById('talkAllBtn');
  const roomLockBtn = document.getElementById('roomLockBtn');

  const pinModal = document.getElementById('pinModal');
  const studioPinInput = document.getElementById('studioPinInput');
  const pinLoginBtn = document.getElementById('pinLoginBtn');
  const pinError = document.getElementById('pinError');

  const vmixModal = document.getElementById('vmixModal');
  const openVmixGuideBtn = document.getElementById('openVmixGuideBtn');
  const closeVmixModalBtn = document.getElementById('closeVmixModalBtn');
  const vmixUrlList = document.getElementById('vmixUrlList');
  const toastEl = document.getElementById('toast');

  // Studio Director Cue Bar DOM
  const cueTargetSelect = document.getElementById('cueTargetSelect');
  const cueMessageInput = document.getElementById('cueMessageInput');
  const sendCueBtn = document.getElementById('sendCueBtn');

  channelNameLabel.textContent = config.channelName || 'Kozhikode Vision';

  // Live Clock
  setInterval(() => {
    const now = new Date();
    studioClock.textContent = now.toTimeString().slice(0, 8);
  }, 500);

  let toastTimer;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }

  // State
  let socket = null;
  let studioAuthenticated = false;
  let currentReporters = [];
  let currentSlots = [];
  let roomLocked = false;
  let vmixSecretKey = '';
  let studioMicStream = null;

  function buildVmixSlotUrl(slotNum) {
    const base = `${window.location.origin}/vmix/slot/${slotNum}`;
    return vmixSecretKey ? `${base}?key=${encodeURIComponent(vmixSecretKey)}` : base;
  }

  function updateRoomLockUI() {
    if (!roomLockBtn) return;
    roomLockBtn.classList.toggle('btn-red', roomLocked);
    roomLockBtn.classList.toggle('active', roomLocked);
    roomLockBtn.textContent = roomLocked ? '🔒 Room LOCKED' : '🔓 Room Open';
  }

  if (roomLockBtn) {
    roomLockBtn.addEventListener('click', () => {
      if (!socket || !studioAuthenticated) return;
      socket.emit('set-room-lock', { locked: !roomLocked });
    });
  }
  let talkAllActive = false;
  let ifbRelayRecorder = null;
  let audioCtx = null;

  // Fixed 12-monitor mapping: monitorIndex (1..12) -> reporterSocketId | null
  const monitorAssignments = Array(TOTAL_MONITORS + 1).fill(null);

  // Per-reporter active WebRTC/Relay state: repSocketId -> { monitorIndex, pc, ... }
  const peerMap = new Map();

  // ==========================================================
  // Build Fixed 12-Reporter Multiviewer Wall Once on Startup
  // ==========================================================
  function initTwelveMonitors() {
    reportersGrid.innerHTML = '';
    for (let m = 1; m <= TOTAL_MONITORS; m++) {
      const monLabel = `CAM ${String(m).padStart(2, '0')}`;
      const card = document.createElement('div');
      card.id = `mon-card-${m}`;
      card.className = 'reporter-card';
      card.innerHTML = `
        <div class="video-stage">
          <video id="mon-video-${m}" autoplay playsinline muted></video>

          <!-- Looping AirLink Pro Logo Animation (shown whenever no visual is playing) -->
          <div class="monitor-standby" id="mon-standby-${m}">
            <div class="standby-logo-wrap">
              <div class="standby-ring"></div>
              <div class="standby-ring ring2"></div>
              <img class="standby-logo-img" src="/assets/airlink-pro-logo.svg" alt="AirLink Pro" />
            </div>
            <div class="standby-brand-text">AIRLINK <span>PRO</span></div>
            <div class="standby-status-text" id="mon-standby-status-${m}">${monLabel} • STANDBY</div>
          </div>

          <div class="video-overlay-top">
            <span class="cam-tag" id="mon-camtag-${m}">${monLabel}</span>
            <span class="tally-pill" id="mon-tallypill-${m}" style="display:none;"></span>
          </div>

          <div class="video-overlay-bottom" id="mon-meta-bar-${m}" style="display:none;">
            <div>
              <div class="rep-meta-name" id="mon-name-${m}"></div>
              <div class="rep-meta-sub" id="mon-loc-${m}"></div>
            </div>
            <div class="rep-telemetry" id="mon-tel-${m}"></div>
          </div>
        </div>

        <div class="audio-vu-wrap"><div class="audio-vu-bar" id="mon-vu-${m}"></div></div>

        <!-- Full Broadcast Controls (always visible so no options disappear; active when reporter connects) -->
        <div class="reporter-controls standby-dim" id="mon-controls-${m}">
          <div class="control-row" id="mon-slotbtns-${m}">
            <span class="control-label">vMix Slot:</span>
            <button class="btn btn-sm slot-quick-btn">S1</button>
            <button class="btn btn-sm slot-quick-btn">S2</button>
            <button class="btn btn-sm slot-quick-btn">S3</button>
            <button class="btn btn-sm slot-quick-btn">S4</button>
            <button class="btn btn-sm slot-quick-btn">S5</button>
            <button class="btn btn-sm slot-quick-btn">S6</button>
          </div>
          <div class="control-row">
            <button class="btn btn-sm btn-cyan ifb-btn" id="mon-ifb-${m}">🎙️ TALKBACK (IFB)</button>
            <button class="btn btn-sm" id="mon-audio-${m}" title="Listen to reporter audio in Studio">🔇 Monitor</button>
            <button class="btn btn-sm btn-red" id="mon-onair-${m}">ON AIR</button>
            <button class="btn btn-sm btn-amber" id="mon-prev-${m}">STANDBY</button>
          </div>
          <div class="control-row">
            <span class="control-label">Remote:</span>
            <button class="btn btn-sm" id="mon-flip-${m}" title="Switch Front/Back Camera">🔄 Flip</button>
            <button class="btn btn-sm" id="mon-torch-${m}" title="Toggle Camera Flash">🔦 Flash</button>
            <button class="btn btn-sm" id="mon-mute-${m}" title="Remote Mute Reporter Mic">🎤 Mute</button>
            <select class="remote-select" id="mon-qual-${m}" title="Change Video Quality" style="flex:1;">
              <option value="480p">480p (Low 4G)</option>
              <option value="720p" selected>720p HD</option>
              <option value="1080p">1080p FHD</option>
            </select>
            <button class="btn btn-sm btn-red" id="mon-kick-${m}" title="Kick / Disconnect this Camera">🚫 Kick</button>
          </div>
        </div>
      `;
      reportersGrid.appendChild(card);
      bindMonitorActions(m);
    }
  }

  function showMonitorStandby(m, statusText) {
    const standby = document.getElementById(`mon-standby-${m}`);
    const statusEl = document.getElementById(`mon-standby-status-${m}`);
    if (standby) standby.classList.remove('hidden');
    if (statusEl && statusText) statusEl.textContent = statusText;
  }

  function hideMonitorStandby(m) {
    const standby = document.getElementById(`mon-standby-${m}`);
    if (standby) standby.classList.add('hidden');
  }

  function resetMonitorToStandby(m) {
    const monLabel = `CAM ${String(m).padStart(2, '0')}`;
    const card = document.getElementById(`mon-card-${m}`);
    const videoEl = document.getElementById(`mon-video-${m}`);
    if (card) card.className = 'reporter-card';
    if (videoEl) {
      videoEl.srcObject = null;
      videoEl.removeAttribute('src');
      videoEl.muted = true;
    }
    showMonitorStandby(m, `${monLabel} • STANDBY`);
    document.getElementById(`mon-camtag-${m}`).textContent = monLabel;
    document.getElementById(`mon-tallypill-${m}`).style.display = 'none';
    document.getElementById(`mon-meta-bar-${m}`).style.display = 'none';
    const ctrl = document.getElementById(`mon-controls-${m}`);
    if (ctrl) ctrl.classList.add('standby-dim');
    document.getElementById(`mon-audio-${m}`).textContent = '🔇 Monitor';
    document.getElementById(`mon-audio-${m}`).classList.remove('btn-cyan');
    document.getElementById(`mon-ifb-${m}`).textContent = '🎙️ TALKBACK (IFB)';
    document.getElementById(`mon-ifb-${m}`).classList.remove('active');
    document.getElementById(`mon-onair-${m}`).classList.remove('active');
    document.getElementById(`mon-prev-${m}`).classList.remove('active');
    document.getElementById(`mon-mute-${m}`).textContent = '🎤 Mute';
    document.getElementById(`mon-mute-${m}`).classList.remove('btn-red');
    document.getElementById(`mon-torch-${m}`).classList.remove('btn-amber');
    document.getElementById(`mon-vu-${m}`).style.width = '0%';
  }

  function pickMonitorIndexForReporter(rep) {
    // Check if already assigned
    for (let m = 1; m <= TOTAL_MONITORS; m++) {
      if (monitorAssignments[m] === rep.socketId) return m;
    }
    // Prefer matching number in Camera ID (e.g., CAM-3 -> Monitor 3)
    const numMatch = String(rep.cameraId || '').match(/(\d+)/);
    if (numMatch) {
      const preferred = parseInt(numMatch[1], 10);
      if (preferred >= 1 && preferred <= TOTAL_MONITORS && !monitorAssignments[preferred]) {
        monitorAssignments[preferred] = rep.socketId;
        return preferred;
      }
    }
    // Otherwise pick first available slot 1..12
    for (let m = 1; m <= TOTAL_MONITORS; m++) {
      if (!monitorAssignments[m]) {
        monitorAssignments[m] = rep.socketId;
        return m;
      }
    }
    return null;
  }

  function bindMonitorActions(m) {
    document.getElementById(`mon-ifb-${m}`).addEventListener('click', async () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      if (!studioMicStream) {
        const ok = await initStudioMic();
        if (!ok) return;
      }
      const entry = peerMap.get(repId);
      if (!entry) return;
      entry.ifbActive = !entry.ifbActive;
      const effective = entry.ifbActive || talkAllActive;
      if (entry.ifbTrack) entry.ifbTrack.enabled = effective;
      updateMonitorIfbUI(m, effective);
      syncRelayIfbAudio();
      socket.emit('ifb-state', {
        targetSocketId: repId,
        speaking: effective,
        operatorName: 'Studio Director'
      });
    });

    document.getElementById(`mon-audio-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      const entry = peerMap.get(repId);
      const videoEl = document.getElementById(`mon-video-${m}`);
      const btn = document.getElementById(`mon-audio-${m}`);
      if (!entry || !videoEl) return;
      entry.monitorAudio = !entry.monitorAudio;
      videoEl.muted = !entry.monitorAudio;
      btn.classList.toggle('btn-cyan', entry.monitorAudio);
      btn.textContent = entry.monitorAudio ? '🔊 Listening' : '🔇 Monitor';
    });

    document.getElementById(`mon-onair-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      const rep = currentReporters.find((r) => r.socketId === repId);
      const next = rep && rep.tally === 'ON_AIR' ? 'IDLE' : 'ON_AIR';
      socket.emit('set-tally', { targetType: 'reporter', reporterSocketId: repId, tally: next });
    });

    document.getElementById(`mon-prev-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      const rep = currentReporters.find((r) => r.socketId === repId);
      const next = rep && rep.tally === 'PREVIEW' ? 'IDLE' : 'PREVIEW';
      socket.emit('set-tally', { targetType: 'reporter', reporterSocketId: repId, tally: next });
    });

    document.getElementById(`mon-flip-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      socket.emit('remote-command', { targetSocketId: repId, command: 'flip-camera' });
      showToast('🔄 Flip Camera sent');
    });

    document.getElementById(`mon-torch-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      socket.emit('remote-command', { targetSocketId: repId, command: 'toggle-torch' });
      showToast('🔦 Flash Toggle sent');
    });

    document.getElementById(`mon-mute-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      socket.emit('remote-command', { targetSocketId: repId, command: 'toggle-mute' });
    });

    document.getElementById(`mon-qual-${m}`).addEventListener('change', (e) => {
      const repId = monitorAssignments[m];
      if (!repId) return;
      socket.emit('remote-command', {
        targetSocketId: repId,
        command: 'set-quality',
        value: e.target.value
      });
      showToast(`🎥 Quality switched to ${e.target.value}`);
    });

    document.getElementById(`mon-kick-${m}`).addEventListener('click', () => {
      const repId = monitorAssignments[m];
      if (!repId || !socket) return;
      socket.emit('kick-reporter', { targetSocketId: repId });
      showToast('🚫 Disconnected reporter camera');
    });
  }

  function updateMonitorIfbUI(m, active) {
    const btn = document.getElementById(`mon-ifb-${m}`);
    if (!btn) return;
    btn.classList.toggle('active', active);
    btn.textContent = active ? '🎙️ IFB LIVE (STOP)' : '🎙️ TALKBACK (IFB)';
  }

  // =========================
  // Studio Talkback Mic Setup
  // =========================
  async function initStudioMic(deviceId) {
    try {
      if (studioMicStream) {
        studioMicStream.getTracks().forEach((t) => t.stop());
      }
      const constraints = {
        audio: deviceId
          ? { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
          : { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      };
      studioMicStream = await navigator.mediaDevices.getUserMedia(constraints);
      const baseTrack = studioMicStream.getAudioTracks()[0];

      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === 'audioinput');
      studioMicSelect.innerHTML = '';
      mics.forEach((mic, idx) => {
        const opt = document.createElement('option');
        opt.value = mic.deviceId;
        opt.textContent = mic.label || `Studio Mic ${idx + 1}`;
        if (deviceId && mic.deviceId === deviceId) opt.selected = true;
        studioMicSelect.appendChild(opt);
      });

      startStudioMicMeter(studioMicStream);

      for (const [, entry] of peerMap.entries()) {
        const cloned = baseTrack.clone();
        cloned.enabled = entry.ifbActive || talkAllActive;
        if (entry.ifbSender) await entry.ifbSender.replaceTrack(cloned);
        if (entry.ifbTrack) entry.ifbTrack.stop();
        entry.ifbTrack = cloned;
      }

      showToast('🎙️ Studio IFB Microphone Ready');
      return true;
    } catch (err) {
      showToast('⚠️ Allow Microphone access to use Talkback (IFB)');
      return false;
    }
  }

  function startStudioMicMeter(stream) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      function tick() {
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        studioMicMeter.style.width = `${Math.min(100, Math.round((sum / data.length / 110) * 100))}%`;
        requestAnimationFrame(tick);
      }
      tick();
    } catch (_) {}
  }

  function syncRelayIfbAudio() {
    const relayTargets = [];
    for (const [repId, entry] of peerMap.entries()) {
      if (entry.usingRelay && (talkAllActive || entry.ifbActive)) relayTargets.push(repId);
    }

    if (relayTargets.length === 0 || !studioMicStream) {
      if (ifbRelayRecorder) {
        try {
          if (ifbRelayRecorder.state !== 'inactive') ifbRelayRecorder.stop();
        } catch (_) {}
        ifbRelayRecorder = null;
      }
      return;
    }

    if (ifbRelayRecorder && ifbRelayRecorder.state === 'recording') return;

    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    try {
      const startCycle = () => {
        const activeRelay = [];
        for (const [repId, entry] of peerMap.entries()) {
          if (entry.usingRelay && (talkAllActive || entry.ifbActive)) activeRelay.push(repId);
        }
        if (activeRelay.length === 0 || !studioMicStream) {
          ifbRelayRecorder = null;
          return;
        }
        const rec = new MediaRecorder(studioMicStream, { mimeType: mime });
        ifbRelayRecorder = rec;
        const chunks = [];
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        rec.onstop = async () => {
          if (chunks.length > 0 && socket && socket.connected) {
            const blob = new Blob(chunks, { type: mime });
            const buf = await blob.arrayBuffer();
            for (const [repId, entry] of peerMap.entries()) {
              if (entry.usingRelay && (talkAllActive || entry.ifbActive)) {
                socket.emit('ifb-audio-chunk', { targetSocketId: repId, mimeType: mime, data: buf });
              }
            }
          }
          if (ifbRelayRecorder === rec) startCycle();
        };
        rec.start();
        setTimeout(() => {
          if (rec.state === 'recording') rec.stop();
        }, 650);
      };
      startCycle();
    } catch (_) {}
  }

  studioMicSelect.addEventListener('change', () => {
    if (studioMicSelect.value) initStudioMic(studioMicSelect.value);
  });

  talkAllBtn.addEventListener('click', async () => {
    if (!studioMicStream) {
      const ok = await initStudioMic();
      if (!ok) return;
    }
    talkAllActive = !talkAllActive;
    talkAllBtn.classList.toggle('active', talkAllActive);
    talkAllBtn.textContent = talkAllActive ? '🎙️ TALKING TO ALL...' : '🎙️ TALK ALL';

    for (const [, entry] of peerMap.entries()) {
      const active = talkAllActive || entry.ifbActive;
      if (entry.ifbTrack) entry.ifbTrack.enabled = active;
      updateMonitorIfbUI(entry.monitorIndex, active);
    }

    syncRelayIfbAudio();

    if (socket) {
      socket.emit('ifb-state', {
        targetSocketId: 'ALL',
        speaking: talkAllActive,
        operatorName: 'Studio Director'
      });
    }
  });

  // ==========================================================
  // Dual-Mode Viewer (WebRTC Primary + 4G/5G HTTPS Relay MSE)
  // ==========================================================
  function connectToReporter(reporter, monitorIndex) {
    const repId = reporter.socketId;
    if (peerMap.has(repId)) return;

    showMonitorStandby(monitorIndex, `CONNECTING ${reporter.cameraId}...`);

    const pc = window.AirLinkConfig.createPeerConnection(config.iceServers);
    const entry = {
      monitorIndex,
      pc,
      ifbSender: null,
      ifbTrack: null,
      ifbActive: false,
      monitorAudio: false,
      stream: new MediaStream(),
      webrtcPlaying: false,
      usingRelay: false,
      msePlayer: null,
      fallbackTimer: null,
      vuRaf: null
    };
    peerMap.set(repId, entry);

    // IMPORTANT: Do NOT addTransceiver before setRemoteDescription(offer) in Unified Plan!
    pc.ontrack = (event) => {
      if (entry.usingRelay) return;
      if (event.receiver && 'playoutDelayHint' in event.receiver) {
        event.receiver.playoutDelayHint = 0;
      }
      if (event.streams && event.streams[0]) {
        entry.stream = event.streams[0];
      } else {
        entry.stream.addTrack(event.track);
      }
      attachStreamToMonitor(repId, entry);
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && socket) {
        socket.emit('webrtc-ice', {
          targetSocketId: repId,
          candidate: event.candidate
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        if (!entry.usingRelay && !entry.webrtcPlaying) {
          requestRelayForReporter(repId, entry);
        }
      }
    };

    // If no real WebRTC video frame arrives within 3.5s, seamlessly switch to 4G/5G HTTPS Relay!
    entry.fallbackTimer = setTimeout(() => {
      if (!entry.webrtcPlaying && peerMap.has(repId)) {
        requestRelayForReporter(repId, entry);
      }
    }, 3500);

    socket.emit('viewer-join', {
      reporterSocketId: repId,
      viewerRole: 'studio'
    });
  }

  function requestRelayForReporter(repId, entry) {
    if (entry.usingRelay || entry.webrtcPlaying) return;
    entry.usingRelay = true;
    // Close stalled WebRTC peer so it cannot interfere with MSE playback
    try {
      entry.pc.close();
    } catch (_) {}
    showMonitorStandby(entry.monitorIndex, '4G/5G RELAY CONNECTING...');
    socket.emit('request-relay', { reporterSocketId: repId });
  }

  function cleanupReporterPeer(repId) {
    const entry = peerMap.get(repId);
    if (!entry) return;
    const m = entry.monitorIndex;
    clearTimeout(entry.fallbackTimer);
    if (entry.vuRaf) cancelAnimationFrame(entry.vuRaf);
    if (entry.ifbTrack) entry.ifbTrack.stop();
    if (entry.msePlayer) entry.msePlayer.destroy();
    try {
      entry.pc.close();
    } catch (_) {}
    peerMap.delete(repId);
    if (monitorAssignments[m] === repId) {
      monitorAssignments[m] = null;
      resetMonitorToStandby(m);
    }
    syncRelayIfbAudio();
  }

  function attachStreamToMonitor(repId, entry) {
    const m = entry.monitorIndex;
    const videoEl = document.getElementById(`mon-video-${m}`);
    if (videoEl && videoEl.srcObject !== entry.stream) {
      videoEl.srcObject = entry.stream;
      videoEl.muted = !entry.monitorAudio;
      const onRealFrame = () => {
        if (!entry.usingRelay && videoEl.videoWidth > 0) {
          entry.webrtcPlaying = true;
          clearTimeout(entry.fallbackTimer);
          hideMonitorStandby(m);
        }
      };
      videoEl.onloadeddata = onRealFrame;
      videoEl.onplaying = onRealFrame;
      videoEl.play().catch(() => {});
    }
    const vuBar = document.getElementById(`mon-vu-${m}`);
    if (vuBar && entry.stream.getAudioTracks().length > 0 && !entry.vuRaf) {
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const src = audioCtx.createMediaStreamSource(entry.stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 128;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        function loop() {
          if (!peerMap.has(repId)) return;
          analyser.getByteFrequencyData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i];
          const pct = Math.min(100, Math.round((sum / data.length / 100) * 100));
          const bar = document.getElementById(`mon-vu-${m}`);
          if (bar) bar.style.width = `${pct}%`;
          entry.vuRaf = requestAnimationFrame(loop);
        }
        loop();
      } catch (_) {}
    }
  }

  // ==========================================================
  // Render 6-Slot vMix Rack (with Persistent Live Mini Preview!)
  // ==========================================================
  function initSixSlots() {
    slotsGrid.innerHTML = '';
    for (let slot = 1; slot <= MAX_SLOTS; slot++) {
      const slotUrl = `${window.location.origin}/vmix/slot/${slot}`;
      const card = document.createElement('div');
      card.id = `slot-card-${slot}`;
      card.className = 'slot-card tally-IDLE';
      card.innerHTML = `
        <div class="slot-top">
          <div class="slot-badge">SLOT ${slot}</div>
          <span class="vmix-link-status" id="slot-vmix-status-${slot}">No vMix Input</span>
        </div>

        <!-- Live Mini Preview Monitor for this vMix Slot -->
        <div class="slot-mini-screen">
          <canvas class="slot-mini-canvas" id="slot-canvas-${slot}" width="256" height="144"></canvas>
          <div class="slot-mini-standby" id="slot-standby-${slot}">
            <img src="/assets/airlink-pro-logo.svg" alt="AirLink Pro" />
            <span>SLOT ${slot} STANDBY</span>
          </div>
          <span class="slot-mini-badge" id="slot-minibadge-${slot}">SLOT ${slot}</span>
        </div>

        <select class="slot-assign-select" id="slot-select-${slot}" data-slot="${slot}">
          <option value="">— Empty (Standby) —</option>
        </select>

        <div class="slot-status-line">
          <span id="slot-status-text-${slot}" style="color:var(--text-muted); font-weight:600;">Standby Screen</span>
          <span id="slot-tally-icon-${slot}"></span>
        </div>

        <div class="slot-tally-row">
          <button class="btn btn-sm btn-red" id="slot-btn-onair-${slot}">ON AIR</button>
          <button class="btn btn-sm btn-amber" id="slot-btn-prev-${slot}">STANDBY</button>
          <button class="btn btn-sm" id="slot-btn-off-${slot}" title="Clear Tally">OFF</button>
        </div>

        <div class="slot-footer-row">
          <button class="btn btn-sm" id="slot-copy-${slot}">📋 Copy URL</button>
          <a class="btn btn-sm" id="slot-preview-link-${slot}" href="${slotUrl}" target="_blank">↗ Preview</a>
        </div>
      `;
      slotsGrid.appendChild(card);

      document.getElementById(`slot-select-${slot}`).addEventListener('change', (e) => {
        if (!socket) return;
        socket.emit('assign-slot', {
          slot,
          reporterSocketId: e.target.value || null
        });
      });

      document.getElementById(`slot-btn-onair-${slot}`).addEventListener('click', () => {
        if (socket) socket.emit('set-tally', { targetType: 'slot', slot, tally: 'ON_AIR' });
      });
      document.getElementById(`slot-btn-prev-${slot}`).addEventListener('click', () => {
        if (socket) socket.emit('set-tally', { targetType: 'slot', slot, tally: 'PREVIEW' });
      });
      document.getElementById(`slot-btn-off-${slot}`).addEventListener('click', () => {
        if (socket) socket.emit('set-tally', { targetType: 'slot', slot, tally: 'IDLE' });
      });
      document.getElementById(`slot-copy-${slot}`).addEventListener('click', async () => {
        const securedUrl = buildVmixSlotUrl(slot);
        await copyToClipboard(securedUrl);
        showToast(`Copied Protected vMix Slot ${slot} URL`);
      });
    }

    // 15 FPS lightweight live preview mirror from the 12-reporter monitors into the 6 vMix slot mini screens!
    setInterval(() => {
      currentSlots.forEach((s) => {
        const canvas = document.getElementById(`slot-canvas-${s.slot}`);
        const standby = document.getElementById(`slot-standby-${s.slot}`);
        if (!canvas || !standby) return;

        let drewFrame = false;
        if (s.reporterSocketId && s.online) {
          const entry = peerMap.get(s.reporterSocketId);
          if (entry) {
            const srcVideo = document.getElementById(`mon-video-${entry.monitorIndex}`);
            if (srcVideo && srcVideo.readyState >= 2 && srcVideo.videoWidth > 0) {
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(srcVideo, 0, 0, canvas.width, canvas.height);
                drewFrame = true;
              }
            }
          }
        }
        canvas.classList.toggle('live', drewFrame);
        standby.classList.toggle('hidden', drewFrame);
      });
    }, 66);
  }

  function renderSlots() {
    let connectedSlots = 0;

    currentSlots.forEach((s) => {
      if (s.vmixConnected) connectedSlots++;
      const card = document.getElementById(`slot-card-${s.slot}`);
      if (!card) return;
      card.className = `slot-card tally-${s.tally}`;

      const vmixBadge = document.getElementById(`slot-vmix-status-${s.slot}`);
      vmixBadge.className = `vmix-link-status ${s.vmixConnected ? 'connected' : ''}`;
      vmixBadge.textContent = s.vmixConnected ? '● vMix Linked' : 'No vMix Input';

      const miniBadge = document.getElementById(`slot-minibadge-${s.slot}`);
      miniBadge.textContent = s.cameraId ? `SLOT ${s.slot} • ${s.cameraId}` : `SLOT ${s.slot}`;

      const sel = document.getElementById(`slot-select-${s.slot}`);
      sel.innerHTML = [
        `<option value="">— Empty (Standby) —</option>`,
        ...currentReporters.map(
          (r) =>
            `<option value="${r.socketId}" ${s.reporterSocketId === r.socketId ? 'selected' : ''}>${r.cameraId} • ${escapeHtml(r.name)}</option>`
        )
      ].join('');

      let statusText = 'Standby Screen';
      let statusColor = 'var(--text-muted)';
      if (s.reporterSocketId && s.online) {
        statusText = `● LIVE: ${s.cameraId}`;
        statusColor = 'var(--green)';
      } else if (s.cameraId && !s.reporterSocketId) {
        statusText = `⟳ Waiting for ${s.cameraId}...`;
        statusColor = 'var(--amber)';
      }

      const statusEl = document.getElementById(`slot-status-text-${s.slot}`);
      statusEl.textContent = statusText;
      statusEl.style.color = statusColor;

      document.getElementById(`slot-tally-icon-${s.slot}`).textContent =
        s.tally === 'ON_AIR' ? '🔴 ON AIR' : s.tally === 'PREVIEW' ? '🟡 STANDBY' : '';

      document.getElementById(`slot-btn-onair-${s.slot}`).classList.toggle('active', s.tally === 'ON_AIR');
      document.getElementById(`slot-btn-prev-${s.slot}`).classList.toggle('active', s.tally === 'PREVIEW');
      const prevLink = document.getElementById(`slot-preview-link-${s.slot}`);
      if (prevLink) prevLink.href = buildVmixSlotUrl(s.slot);
    });

    vmixCount.textContent = `${connectedSlots} / ${MAX_SLOTS}`;

    // Also keep Studio Director Cue target dropdown synced with online cameras
    if (cueTargetSelect) {
      const prevVal = cueTargetSelect.value || 'ALL';
      cueTargetSelect.innerHTML = [
        `<option value="ALL">📢 All Online Cameras (${currentReporters.length})</option>`,
        ...currentReporters.map(
          (r) => `<option value="${r.socketId}">${r.cameraId} • ${escapeHtml(r.name)}</option>`
        )
      ].join('');
      if (prevVal === 'ALL' || currentReporters.some((r) => r.socketId === prevVal)) {
        cueTargetSelect.value = prevVal;
      }
    }
  }

  // Studio Director Cue Sender
  function sendDirectorCue(msg, style = 'info') {
    const clean = String(msg || '').trim();
    if (!clean || !socket || !socket.connected) return;
    const targetSocketId = cueTargetSelect ? cueTargetSelect.value : 'ALL';
    socket.emit('studio-cue', {
      targetSocketId,
      message: clean,
      style,
      durationSec: 9
    });
    showToast(`📢 Sent Cue to ${targetSocketId === 'ALL' ? 'All Cameras' : 'Camera'}: "${clean}"`);
  }

  if (sendCueBtn) {
    sendCueBtn.addEventListener('click', () => {
      if (!cueMessageInput.value.trim()) return;
      sendDirectorCue(cueMessageInput.value, 'info');
      cueMessageInput.value = '';
    });
  }

  if (cueMessageInput) {
    cueMessageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && cueMessageInput.value.trim()) {
        sendDirectorCue(cueMessageInput.value, 'info');
        cueMessageInput.value = '';
      }
    });
  }

  document.querySelectorAll('[data-quick-cue]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendDirectorCue(btn.dataset.quickCue, btn.dataset.cueStyle || 'info');
    });
  });

  // ============================================
  // Sync Online Reporters onto the 12 Monitors
  // ============================================
  function renderReporters() {
    reporterCount.textContent = `${currentReporters.length} / ${TOTAL_MONITORS}`;

    const activeIds = new Set(currentReporters.map((r) => r.socketId));

    // Clean up any disconnected reporters -> smoothly return their monitor to animated logo standby!
    for (const repId of Array.from(peerMap.keys())) {
      if (!activeIds.has(repId)) {
        cleanupReporterPeer(repId);
      }
    }

    currentReporters.forEach((rep) => {
      const m = pickMonitorIndexForReporter(rep);
      if (!m) return; // All 12 monitors full

      if (!peerMap.has(rep.socketId)) {
        connectToReporter(rep, m);
      }

      // If reporter paused live (live === false), show looping logo standby!
      if (!rep.live) {
        showMonitorStandby(m, `${rep.cameraId} • PAUSED`);
      }

      const card = document.getElementById(`mon-card-${m}`);
      card.className = `reporter-card tally-${rep.tally}`;

      document.getElementById(`mon-camtag-${m}`).textContent = rep.recording
        ? `${rep.cameraId} • 🔴 REC`
        : rep.cameraId;

      const tallyPill = document.getElementById(`mon-tallypill-${m}`);
      tallyPill.style.display = 'inline-block';
      tallyPill.className = `tally-pill ${rep.tally}`;
      tallyPill.textContent =
        rep.tally === 'ON_AIR' ? '● ON AIR' : rep.tally === 'PREVIEW' ? '● STANDBY' : '● LIVE';

      document.getElementById(`mon-meta-bar-${m}`).style.display = 'flex';
      document.getElementById(`mon-name-${m}`).textContent = rep.name;
      document.getElementById(`mon-loc-${m}`).textContent = `${rep.location} • ${rep.platform}`;

      const bat = typeof rep.battery === 'number' ? `🔋${rep.battery}%` : '';
      const transportChip = rep.transport === '4G/5G Relay' ? '📡 4G' : '⚡ P2P';
      document.getElementById(`mon-tel-${m}`).innerHTML = `
        <span class="tel-chip">${transportChip}</span>
        <span class="tel-chip">${rep.quality}</span>
        ${bat ? `<span class="tel-chip">${bat}</span>` : ''}
      `;

      const ctrl = document.getElementById(`mon-controls-${m}`);
      if (ctrl) ctrl.classList.remove('standby-dim');

      // Quick vMix Slot Route Buttons (S1..S6)
      const slotRow = document.getElementById(`mon-slotbtns-${m}`);
      slotRow.innerHTML = `<span class="control-label">vMix Slot:</span>`;
      for (let i = 1; i <= MAX_SLOTS; i++) {
        const assigned = rep.assignedSlots && rep.assignedSlots.includes(i);
        const btn = document.createElement('button');
        btn.className = `btn btn-sm slot-quick-btn ${assigned ? 'assigned' : ''}`;
        btn.textContent = `S${i}`;
        btn.title = assigned ? `Remove from vMix Slot ${i}` : `Route to vMix Slot ${i}`;
        btn.addEventListener('click', () => {
          socket.emit('assign-slot', {
            slot: i,
            reporterSocketId: assigned ? null : rep.socketId
          });
        });
        slotRow.appendChild(btn);
      }

      document.getElementById(`mon-onair-${m}`).classList.toggle('active', rep.tally === 'ON_AIR');
      document.getElementById(`mon-prev-${m}`).classList.toggle('active', rep.tally === 'PREVIEW');

      const qualSel = document.getElementById(`mon-qual-${m}`);
      if (qualSel && qualSel.value !== rep.quality) qualSel.value = rep.quality;
      const torchBtn = document.getElementById(`mon-torch-${m}`);
      if (torchBtn) torchBtn.classList.toggle('btn-amber', rep.torch);
      const muteBtn = document.getElementById(`mon-mute-${m}`);
      if (muteBtn) {
        muteBtn.classList.toggle('btn-red', rep.muted);
        muteBtn.textContent = rep.muted ? '🔇 Unmute' : '🎤 Mute';
      }
    });
  }

  // =========================
  // Socket.IO Connection & Auth
  // =========================
  function connectStudio(pin) {
    if (socket) socket.disconnect();
    socket = io({ transports: ['websocket', 'polling'] });

    socket.on('connect', () => {
      socket.emit('register-studio', { pin }, (resp) => {
        if (!resp || !resp.ok) {
          pinError.textContent = (resp && resp.error) || 'Authentication failed';
          return;
        }
        studioAuthenticated = true;
        pinError.textContent = '';
        pinModal.classList.add('hidden');
        stopLoginBgAnimation();
        serverDot.className = 'dot green';
        serverStatusText.textContent = 'Studio Online';

        currentReporters = resp.reporters || [];
        currentSlots = resp.slots || [];
        roomLocked = Boolean(resp.roomLocked);
        vmixSecretKey = resp.vmixKey || '';
        updateRoomLockUI();
        renderSlots();
        renderReporters();
        populateVmixModal();
      });
    });

    socket.on('disconnect', () => {
      serverDot.className = 'dot red';
      serverStatusText.textContent = 'Reconnecting...';
    });

    socket.on('studio-state', (state) => {
      if (!studioAuthenticated) return;
      currentReporters = state.reporters || [];
      currentSlots = state.slots || [];
      if (typeof state.roomLocked === 'boolean') {
        roomLocked = state.roomLocked;
        updateRoomLockUI();
      }
      renderSlots();
      renderReporters();
    });

    // 4G/5G HTTPS Relay MSE playback for Studio Multiviewer
    socket.on('relay-init', ({ reporterSocketId, mimeType, data }) => {
      const entry = peerMap.get(reporterSocketId);
      if (!entry || entry.webrtcPlaying) return;
      const m = entry.monitorIndex;
      const videoEl = document.getElementById(`mon-video-${m}`);
      if (!videoEl) return;
      entry.usingRelay = true;
      clearTimeout(entry.fallbackTimer);
      try {
        entry.pc.close();
      } catch (_) {}
      if (entry.msePlayer) entry.msePlayer.destroy();
      entry.msePlayer = new window.AirLinkConfig.MseRelayPlayer(videoEl, () => {
        videoEl.muted = !entry.monitorAudio;
        videoEl
          .play()
          .then(() => hideMonitorStandby(m))
          .catch(() => {});
        videoEl.onplaying = () => hideMonitorStandby(m);
      });
      entry.msePlayer.init(mimeType, data);
    });

    socket.on('relay-chunk', ({ reporterSocketId, data }) => {
      const entry = peerMap.get(reporterSocketId);
      if (!entry || entry.webrtcPlaying || !entry.msePlayer) return;
      entry.msePlayer.append(data);
    });

    socket.on('webrtc-offer', async ({ fromSocketId, sdp }) => {
      const entry = peerMap.get(fromSocketId);
      if (!entry || entry.usingRelay) return;
      try {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        // Attach Studio IFB Audio AFTER setRemoteDescription so Unified Plan m-lines match cleanly!
        const audioTx = entry.pc
          .getTransceivers()
          .find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio');
        if (audioTx) {
          audioTx.direction = 'sendrecv';
          entry.ifbSender = audioTx.sender;
          if (studioMicStream && studioMicStream.getAudioTracks()[0]) {
            const cloned = studioMicStream.getAudioTracks()[0].clone();
            cloned.enabled = talkAllActive || entry.ifbActive;
            entry.ifbTrack = cloned;
            await audioTx.sender.replaceTrack(cloned);
          }
        }
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        socket.emit('webrtc-answer', {
          targetSocketId: fromSocketId,
          sdp: entry.pc.localDescription
        });
      } catch (err) {
        console.error('[Studio] Offer error, switching to relay:', err);
        requestRelayForReporter(fromSocketId, entry);
      }
    });

    socket.on('webrtc-ice', async ({ fromSocketId, candidate }) => {
      const entry = peerMap.get(fromSocketId);
      if (!entry || !candidate || entry.usingRelay) return;
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (_) {}
    });
  }

  // ========================================================
  // Cinematic Broadcast Signal Network Canvas on Login Screen
  // (Automatically stops after login -> 0% CPU during live TV!)
  // ========================================================
  let loginAnimRaf = null;

  function startLoginBgAnimation() {
    const canvas = document.getElementById('loginBgCanvas');
    if (!canvas || pinModal.classList.contains('hidden')) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let W = 0;
    let H = 0;
    const resize = () => {
      W = canvas.width = window.innerWidth;
      H = canvas.height = window.innerHeight;
    };
    resize();
    window.addEventListener('resize', resize);

    const nodeCount = 46;
    const nodes = Array.from({ length: nodeCount }, (_, i) => ({
      x: Math.random() * W,
      y: Math.random() * H,
      vx: (Math.random() - 0.5) * 0.65,
      vy: (Math.random() - 0.5) * 0.65,
      r: Math.random() * 2.2 + 1.4,
      isRed: i % 6 === 0
    }));

    const waves = [
      { r: 80, maxR: 620, speed: 1.4, red: false },
      { r: 300, maxR: 620, speed: 1.4, red: true },
      { r: 510, maxR: 620, speed: 1.4, red: false }
    ];

    let tick = 0;

    function draw() {
      if (pinModal.classList.contains('hidden')) {
        loginAnimRaf = null;
        return;
      }
      tick++;
      ctx.clearRect(0, 0, W, H);

      const cx = W / 2;
      const cy = H / 2;

      // 1. Expanding Broadcast Radar Signal Rings from Center
      waves.forEach((w) => {
        w.r += w.speed;
        if (w.r > w.maxR) w.r = 70;
        const alpha = Math.max(0, (1 - w.r / w.maxR) * 0.28);
        ctx.beginPath();
        ctx.arc(cx, cy, w.r, 0, Math.PI * 2);
        ctx.strokeStyle = w.red
          ? `rgba(255, 42, 75, ${alpha.toFixed(3)})`
          : `rgba(0, 229, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      });

      // 2. Subtle Broadcast Waveform Across Lower Horizon
      ctx.beginPath();
      const waveY = H * 0.84;
      for (let x = 0; x <= W; x += 14) {
        const y =
          waveY +
          Math.sin(x * 0.012 + tick * 0.045) * 18 +
          Math.cos(x * 0.028 - tick * 0.03) * 8;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.16)';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // 3. Moving Camera Uplink Nodes & Interconnected Signal Beams
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        n.x += n.vx;
        n.y += n.vy;
        if (n.x < 0 || n.x > W) n.vx *= -1;
        if (n.y < 0 || n.y > H) n.vy *= -1;

        for (let j = i + 1; j < nodes.length; j++) {
          const m = nodes[j];
          const dx = n.x - m.x;
          const dy = n.y - m.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < 155) {
            const a = (1 - dist / 155) * 0.24;
            ctx.beginPath();
            ctx.moveTo(n.x, n.y);
            ctx.lineTo(m.x, m.y);
            ctx.strokeStyle =
              n.isRed || m.isRed
                ? `rgba(255, 42, 75, ${a.toFixed(3)})`
                : `rgba(0, 229, 255, ${a.toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fillStyle = n.isRed ? 'rgba(255, 42, 75, 0.85)' : 'rgba(0, 229, 255, 0.85)';
        ctx.fill();
      }

      loginAnimRaf = requestAnimationFrame(draw);
    }

    draw();
  }

  function stopLoginBgAnimation() {
    if (loginAnimRaf) {
      cancelAnimationFrame(loginAnimRaf);
      loginAnimRaf = null;
    }
  }

  // Initialize the 6-slot mini-preview rack, 12-camera wall, and cinematic login animation!
  initSixSlots();
  initTwelveMonitors();
  startLoginBgAnimation();

  pinLoginBtn.addEventListener('click', () => connectStudio(studioPinInput.value));
  studioPinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connectStudio(studioPinInput.value);
  });

  if (!config.pinRequired) {
    connectStudio('');
  }

  function populateVmixModal() {
    vmixUrlList.innerHTML = '';
    for (let i = 1; i <= MAX_SLOTS; i++) {
      const url = buildVmixSlotUrl(i);
      const row = document.createElement('div');
      row.className = 'vmix-url-row';
      row.innerHTML = `
        <div><strong>SLOT ${i}:</strong> <code>${url}</code></div>
        <button class="btn btn-sm btn-cyan">Copy</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        await copyToClipboard(url);
        showToast(`Copied SLOT ${i} URL`);
      });
      vmixUrlList.appendChild(row);
    }
  }

  openVmixGuideBtn.addEventListener('click', () => {
    populateVmixModal();
    vmixModal.classList.remove('hidden');
  });
  closeVmixModalBtn.addEventListener('click', () => vmixModal.classList.add('hidden'));
  vmixModal.addEventListener('click', (e) => {
    if (e.target === vmixModal) vmixModal.classList.add('hidden');
  });

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
})();
