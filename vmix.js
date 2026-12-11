/**
 * AirLink Pro — vMix Clean Feed Receiver (Slots 1..6)
 * Dual-mode: Ultra-Low-Latency WebRTC + Automatic 4G/5G HTTPS Relay (MSE) Fallback
 * Developed by Ranju
 */

(async function () {
  const config = await window.AirLinkConfig.load();

  const match = window.location.pathname.match(/\/vmix\/slot\/(\d+)/);
  const slotNumber = match ? parseInt(match[1], 10) : 1;

  document.title = `AirLink Pro — vMix SLOT ${slotNumber}`;

  const cleanVideo = document.getElementById('cleanVideo');
  const standbySlate = document.getElementById('standbySlate');
  const slateChannel = document.getElementById('slateChannel');
  const slateStatus = document.getElementById('slateStatus');
  const unmutePrompt = document.getElementById('unmutePrompt');

  // Strict 16:9 Horizontal display without stretching
  cleanVideo.style.objectFit = 'contain';
  cleanVideo.style.background = '#000';

  slateChannel.textContent = (config.channelName || 'Kozhikode Vision').toUpperCase();
  slateStatus.textContent = `vMix SLOT ${slotNumber} • STANDBY`;

  let socket = io({ transports: ['websocket', 'polling'] });
  let activeReporterId = null;
  let pc = null;
  let remoteStream = null;
  let webrtcConnected = false;
  let relayFallbackTimer = null;
  let msePlayer = null;
  let usingRelay = false;

  unmutePrompt.addEventListener('click', () => {
    cleanVideo.muted = false;
    cleanVideo.play().catch(() => {});
    unmutePrompt.style.display = 'none';
  });

  function showStandby(message, isReconnecting = false) {
    cleanVideo.classList.remove('visible');
    standbySlate.classList.remove('hidden');
    slateStatus.textContent = message;
    slateStatus.classList.toggle('reconnecting', isReconnecting);
  }

  function showVideo() {
    standbySlate.classList.add('hidden');
    cleanVideo.classList.add('visible');
  }

  function playCleanVideo() {
    cleanVideo.muted = false;
    cleanVideo
      .play()
      .then(() => {
        unmutePrompt.style.display = 'none';
        showVideo();
      })
      .catch(() => {
        cleanVideo.muted = true;
        cleanVideo.play().catch(() => {});
        showVideo();
        unmutePrompt.style.display = 'block';
      });
  }

  function teardownPeer() {
    clearTimeout(relayFallbackTimer);
    if (activeReporterId && socket && socket.connected) {
      socket.emit('viewer-leave', { reporterSocketId: activeReporterId });
    }
    if (pc) {
      try {
        pc.close();
      } catch (_) {}
      pc = null;
    }
    if (msePlayer) {
      msePlayer.destroy();
      msePlayer = null;
    }
    remoteStream = null;
    webrtcConnected = false;
    usingRelay = false;
    cleanVideo.srcObject = null;
    cleanVideo.removeAttribute('src');
    activeReporterId = null;
  }

  function activateRelayFallback(reporterSocketId) {
    if (webrtcConnected || activeReporterId !== reporterSocketId) return;
    usingRelay = true;
    socket.emit('request-relay', { reporterSocketId });
  }

  function connectToReporter(reporterSocketId, cameraId) {
    if (activeReporterId === reporterSocketId && (pc || usingRelay)) return;
    teardownPeer();

    activeReporterId = reporterSocketId;
    showStandby(`vMix SLOT ${slotNumber} • CONNECTING TO ${cameraId || 'CAM'}...`, true);

    pc = window.AirLinkConfig.createPeerConnection(config.iceServers);
    remoteStream = new MediaStream();

    pc.ontrack = (event) => {
      if (usingRelay) return;
      if (event.streams && event.streams[0]) {
        remoteStream = event.streams[0];
      } else {
        remoteStream.addTrack(event.track);
      }
      webrtcConnected = true;
      clearTimeout(relayFallbackTimer);
      cleanVideo.srcObject = remoteStream;
      playCleanVideo();
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && activeReporterId) {
        socket.emit('webrtc-ice', {
          targetSocketId: activeReporterId,
          candidate: event.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'connected') {
        webrtcConnected = true;
        clearTimeout(relayFallbackTimer);
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        if (!usingRelay && activeReporterId === reporterSocketId) {
          activateRelayFallback(reporterSocketId);
        }
      }
    };

    // If 4G/5G CGNAT prevents direct WebRTC within 4.5s, seamlessly switch to 4G/5G HTTPS Relay!
    relayFallbackTimer = setTimeout(() => {
      if (!webrtcConnected && activeReporterId === reporterSocketId) {
        activateRelayFallback(reporterSocketId);
      }
    }, 4500);

    socket.emit('viewer-join', {
      reporterSocketId,
      viewerRole: 'vmix',
      slot: slotNumber
    });
  }

  function handleSlotUpdate(data) {
    if (!data) return;
    if (data.channelName) slateChannel.textContent = data.channelName.toUpperCase();

    if (data.reporterSocketId) {
      connectToReporter(data.reporterSocketId, data.cameraId);
    } else if (data.cameraId) {
      teardownPeer();
      showStandby(`vMix SLOT ${slotNumber} • WAITING FOR ${data.cameraId} (4G/5G RECONNECT)...`, true);
    } else {
      teardownPeer();
      showStandby(`vMix SLOT ${slotNumber} • STANDBY`, false);
    }
  }

  socket.on('connect', () => {
    socket.emit('register-vmix', { slot: slotNumber }, (resp) => {
      if (resp && resp.ok) handleSlotUpdate(resp);
    });
  });

  socket.on('disconnect', () => {
    teardownPeer();
    showStandby(`vMix SLOT ${slotNumber} • SERVER RECONNECTING...`, true);
  });

  socket.on('slot-update', handleSlotUpdate);

  // 4G/5G HTTPS Relay MSE playback
  socket.on('relay-init', ({ reporterSocketId, mimeType, data }) => {
    if (reporterSocketId !== activeReporterId || webrtcConnected) return;
    usingRelay = true;
    clearTimeout(relayFallbackTimer);
    if (msePlayer) msePlayer.destroy();
    msePlayer = new window.AirLinkConfig.MseRelayPlayer(cleanVideo, () => playCleanVideo());
    msePlayer.init(mimeType, data);
  });

  socket.on('relay-chunk', ({ reporterSocketId, data }) => {
    if (reporterSocketId !== activeReporterId || webrtcConnected) return;
    if (msePlayer) msePlayer.append(data);
  });

  socket.on('webrtc-offer', async ({ fromSocketId, sdp }) => {
    if (!pc || fromSocketId !== activeReporterId) return;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('webrtc-answer', {
        targetSocketId: fromSocketId,
        sdp: pc.localDescription
      });
    } catch (err) {
      console.error('[vMix] Offer error:', err);
    }
  });

  socket.on('webrtc-ice', async ({ fromSocketId, candidate }) => {
    if (!pc || fromSocketId !== activeReporterId || !candidate) return;
    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (_) {}
  });
})();
