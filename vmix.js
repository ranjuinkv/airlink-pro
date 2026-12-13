/**
 * AirLink Pro — vMix Clean Feed Receiver (Slots 1..6) — Fixed Dual-Mode v2.1
 * Fixes:
 *  - Only marks WebRTC connected when ICE actually connects AND live video frames arrive!
 *  - Automatically switches to 4G/5G HTTPS Relay (MSE) after 3.5s if WebRTC ICE fails/stalls!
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

  cleanVideo.style.objectFit = 'cover';
  cleanVideo.style.background = '#000';

  slateChannel.textContent = (config.channelName || 'Kozhikode Vision').toUpperCase();
  slateStatus.textContent = `vMix SLOT ${slotNumber} • STANDBY`;

  let socket = io({ transports: ['websocket', 'polling'] });
  let activeReporterId = null;
  let pc = null;
  let remoteStream = null;
  let webrtcPlaying = false;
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

  function playCleanVideo(isFromWebRtc) {
    cleanVideo.muted = false;
    cleanVideo
      .play()
      .then(() => {
        unmutePrompt.style.display = 'none';
        if (isFromWebRtc && cleanVideo.videoWidth > 0) {
          webrtcPlaying = true;
          clearTimeout(relayFallbackTimer);
        }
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
    webrtcPlaying = false;
    usingRelay = false;
    cleanVideo.srcObject = null;
    cleanVideo.removeAttribute('src');
    activeReporterId = null;
  }

  function activateRelayFallback(reporterSocketId) {
    if (webrtcPlaying || activeReporterId !== reporterSocketId) return;
    usingRelay = true;
    // Close stalled WebRTC peer so it cannot interfere with MSE playback
    if (pc) {
      try {
        pc.close();
      } catch (_) {}
      pc = null;
    }
    showStandby(`vMix SLOT ${slotNumber} • 4G/5G RELAY CONNECTING...`, true);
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
      if (event.receiver && 'playoutDelayHint' in event.receiver) {
        event.receiver.playoutDelayHint = 0;
      }
      if (event.streams && event.streams[0]) {
        remoteStream = event.streams[0];
      } else {
        remoteStream.addTrack(event.track);
      }
      cleanVideo.srcObject = remoteStream;
      cleanVideo.onloadeddata = () => {
        if (!usingRelay && cleanVideo.videoWidth > 0) {
          webrtcPlaying = true;
          clearTimeout(relayFallbackTimer);
          playCleanVideo(true);
        }
      };
      cleanVideo.play().catch(() => {});
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && activeReporterId) {
        socket.emit('webrtc-ice', {
          targetSocketId: activeReporterId,
          candidate: event.candidate
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!pc) return;
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        if (!usingRelay && activeReporterId === reporterSocketId) {
          activateRelayFallback(reporterSocketId);
        }
      }
    };

    // If no real WebRTC video frame arrives within 3.5s, automatically switch to 4G/5G HTTPS Relay!
    relayFallbackTimer = setTimeout(() => {
      if (!webrtcPlaying && activeReporterId === reporterSocketId) {
        activateRelayFallback(reporterSocketId);
      }
    }, 3500);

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

  const urlParams = new URLSearchParams(window.location.search);
  const vmixKey = urlParams.get('key') || '';

  socket.on('connect', () => {
    socket.emit('register-vmix', { slot: slotNumber, key: vmixKey }, (resp) => {
      if (resp && resp.ok) handleSlotUpdate(resp);
      else if (resp && resp.error) showStandby(`ACCESS DENIED • ${resp.error.toUpperCase()}`, true);
    });
  });

  socket.on('disconnect', () => {
    teardownPeer();
    showStandby(`vMix SLOT ${slotNumber} • SERVER RECONNECTING...`, true);
  });

  socket.on('slot-update', handleSlotUpdate);

  // 4G/5G HTTPS Relay MSE playback
  socket.on('relay-init', ({ reporterSocketId, mimeType, data }) => {
    if (reporterSocketId !== activeReporterId || webrtcPlaying) return;
    usingRelay = true;
    clearTimeout(relayFallbackTimer);
    if (pc) {
      try {
        pc.close();
      } catch (_) {}
      pc = null;
    }
    if (msePlayer) msePlayer.destroy();
    msePlayer = new window.AirLinkConfig.MseRelayPlayer(cleanVideo, () => playCleanVideo(false));
    msePlayer.init(mimeType, data);
  });

  socket.on('relay-chunk', ({ reporterSocketId, data }) => {
    if (reporterSocketId !== activeReporterId || webrtcPlaying) return;
    if (msePlayer) msePlayer.append(data);
  });

  socket.on('webrtc-offer', async ({ fromSocketId, sdp }) => {
    if (!pc || fromSocketId !== activeReporterId || usingRelay) return;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('webrtc-answer', {
        targetSocketId: fromSocketId,
        sdp: pc.localDescription
      });
    } catch (err) {
      console.error('[vMix] Offer error, switching to Relay:', err);
      activateRelayFallback(fromSocketId);
    }
  });

  socket.on('webrtc-ice', async ({ fromSocketId, candidate }) => {
    if (!pc || fromSocketId !== activeReporterId || !candidate || usingRelay) return;
    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (_) {}
  });
})();
