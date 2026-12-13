/**
 * AirLink Pro â€” Broadcast Signaling Server, 6-Slot vMix Router & 4G/5G Media Relay
 * Developed by Ranju
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = parseInt(process.env.PORT || '3000', 10);
const CHANNEL_NAME = process.env.CHANNEL_NAME || 'Kozhikode Vision';
const STUDIO_PIN = (process.env.STUDIO_PIN ?? '1234').trim();
const REPORTER_PIN = (process.env.REPORTER_PIN ?? STUDIO_PIN).trim();
const VMIX_KEY = (process.env.VMIX_KEY ?? '').trim();
const MAX_SLOTS = Math.min(Math.max(parseInt(process.env.MAX_SLOTS || '6', 10), 1), 12);

let ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }
];
if (process.env.ICE_SERVERS) {
  try {
    const parsed = JSON.parse(process.env.ICE_SERVERS);
    if (Array.isArray(parsed) && parsed.length > 0) ICE_SERVERS = parsed;
  } catch (err) {
    console.warn('[AirLink Pro] Invalid ICE_SERVERS JSON in .env, using defaults.');
  }
}

const app = express();
app.use(cors());
app.use(express.json());

// Static files & shared brand assets
app.use('/assets', express.static(__dirname));
app.use('/css', express.static(__dirname));
app.use('/js', express.static(__dirname));
app.use(express.static(__dirname));

// Direct Android APK download route
app.get('/download/AirLink-Pro.apk', (_req, res) => {
  const apkPath = path.join(__dirname, 'AirLink-Pro.apk');
  if (!fs.existsSync(apkPath)) {
    return res.status(404).send('AirLink-Pro.apk not built yet.');
  }
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="AirLink-Pro.apk"');
  res.sendFile(apkPath);
});

// API endpoints
app.get('/api/config', async (_req, res) => {
  let activeIce = ICE_SERVERS;
  // Optional dynamic TURN fetch (e.g. Metered.ca API URL in .env)
  if (process.env.METERED_TURN_URL) {
    try {
      const r = await fetch(process.env.METERED_TURN_URL);
      if (r.ok) {
        const fetched = await r.json();
        if (Array.isArray(fetched) && fetched.length > 0) activeIce = fetched;
      }
    } catch (_) {}
  }

  const apkReady = fs.existsSync(path.join(__dirname, 'AirLink-Pro.apk'));

  res.json({
    appName: 'AirLink Pro',
    developer: 'Developed by Ranju',
    channelName: CHANNEL_NAME,
    maxSlots: MAX_SLOTS,
    pinRequired: STUDIO_PIN.length > 0,
    iceServers: activeIce,
    apkAvailable: apkReady
  });
});

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    appName: 'AirLink Pro',
    developer: 'Developed by Ranju',
    uptimeSec: Math.round(process.uptime()),
    reportersOnline: reporters.size,
    studiosConnected: studios.size,
    vmixSlotsConnected: vmixClients.size,
    slots: getSerializedSlots()
  });
});

// Dedicated routes
app.get('/reporter', (_req, res) => {
  res.sendFile(path.join(__dirname, 'reporter.html'));
});

app.get('/vmix/slot/:slotNumber', (req, res) => {
  const num = parseInt(req.params.slotNumber, 10);
  if (Number.isNaN(num) || num < 1 || num > MAX_SLOTS) {
    return res.status(404).send(`Invalid vMix slot. Valid range: 1 to ${MAX_SLOTS}`);
  }
  if (VMIX_KEY && String(req.query.key || '').trim() !== VMIX_KEY) {
    return res
      .status(403)
      .send('403 Forbidden â€” AirLink Pro Private vMix Feed. Valid access key required.');
  }
  res.sendFile(path.join(__dirname, 'vmix.html'));
});

// Create HTTP or HTTPS server
let server;
const sslKeyPath = process.env.SSL_KEY_PATH;
const sslCertPath = process.env.SSL_CERT_PATH;

if (sslKeyPath && sslCertPath && fs.existsSync(sslKeyPath) && fs.existsSync(sslCertPath)) {
  server = https.createServer(
    {
      key: fs.readFileSync(sslKeyPath),
      cert: fs.readFileSync(sslCertPath)
    },
    app
  );
  console.log('[AirLink Pro] HTTPS mode enabled.');
} else {
  server = http.createServer(app);
}

const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 5 * 1024 * 1024, // 5MB buffer for 4G/5G binary media relay chunks
  pingInterval: 10000,
  pingTimeout: 25000
});

// =========================
// Live Broadcast State
// =========================
const reporters = new Map();       // socketId -> reporter metadata
const relayCache = new Map();      // socketId -> { mimeType, initChunk }
const studios = new Set();         // socketId
const vmixClients = new Map();     // socketId -> { slot: number }
let roomLocked = false;            // Studio Director can lock out new reporter joins!

const slots = Array.from({ length: MAX_SLOTS }, (_, idx) => ({
  slot: idx + 1,
  cameraId: null,
  reporterSocketId: null,
  tally: 'IDLE'
}));

function getSerializedReporters() {
  return Array.from(reporters.values()).map((r) => ({
    ...r,
    assignedSlots: slots.filter((s) => s.reporterSocketId === r.socketId).map((s) => s.slot)
  }));
}

function getSerializedSlots() {
  return slots.map((s) => {
    const rep = s.reporterSocketId ? reporters.get(s.reporterSocketId) : null;
    const connectedViewers = Array.from(vmixClients.values()).filter((v) => v.slot === s.slot).length;
    return {
      slot: s.slot,
      cameraId: s.cameraId,
      reporterSocketId: s.reporterSocketId,
      reporterName: rep ? rep.name : null,
      online: Boolean(rep && rep.live),
      tally: s.tally,
      vmixConnected: connectedViewers > 0
    };
  });
}

function broadcastStateToStudios() {
  const payload = {
    reporters: getSerializedReporters(),
    slots: getSerializedSlots(),
    channelName: CHANNEL_NAME,
    maxSlots: MAX_SLOTS,
    roomLocked
  };
  for (const studioId of studios) {
    io.to(studioId).emit('studio-state', payload);
  }
}

function notifyVmixSlot(slotNumber) {
  const slotObj = slots[slotNumber - 1];
  if (!slotObj) return;
  const rep = slotObj.reporterSocketId ? reporters.get(slotObj.reporterSocketId) : null;

  for (const [sockId, info] of vmixClients.entries()) {
    if (info.slot === slotNumber) {
      io.to(sockId).emit('slot-update', {
        slot: slotObj.slot,
        cameraId: slotObj.cameraId,
        reporterSocketId: rep && rep.live ? rep.socketId : null,
        reporterName: rep ? rep.name : null,
        tally: slotObj.tally,
        channelName: CHANNEL_NAME
      });
    }
  }
}

function recomputeReporterTally(reporterSocketId) {
  const rep = reporters.get(reporterSocketId);
  if (!rep) return;

  const assigned = slots.filter((s) => s.reporterSocketId === reporterSocketId);
  let effectiveTally = rep.manualTally || 'IDLE';
  if (assigned.some((s) => s.tally === 'ON_AIR')) {
    effectiveTally = 'ON_AIR';
  } else if (assigned.some((s) => s.tally === 'PREVIEW') && effectiveTally !== 'ON_AIR') {
    effectiveTally = 'PREVIEW';
  }

  rep.tally = effectiveTally;
  io.to(reporterSocketId).emit('tally-update', {
    tally: effectiveTally,
    slots: assigned.map((s) => s.slot)
  });
}

function verifyStudioPin(pin) {
  if (!STUDIO_PIN) return true;
  return String(pin || '').trim() === STUDIO_PIN;
}

function verifyReporterPin(pin) {
  if (!REPORTER_PIN) return true;
  const clean = String(pin || '').trim();
  return clean === REPORTER_PIN || clean === STUDIO_PIN;
}

function verifyVmixKey(key) {
  if (!VMIX_KEY) return true;
  return String(key || '').trim() === VMIX_KEY;
}

// Helper: find all viewer socket IDs watching a given reporter (studios + assigned vMix slots)
function getViewersForReporter(reporterSocketId) {
  const targets = new Set(studios);
  for (const slotObj of slots) {
    if (slotObj.reporterSocketId === reporterSocketId) {
      for (const [vmixSockId, info] of vmixClients.entries()) {
        if (info.slot === slotObj.slot) targets.add(vmixSockId);
      }
    }
  }
  return targets;
}

// =========================
// Socket.IO Event Handlers
// =========================
io.on('connection', (socket) => {
  console.log(`[Socket] Connected: ${socket.id}`);

  // 1. Studio Receiver Dashboard Registration (Admin PIN Only)
  socket.on('register-studio', ({ pin } = {}, ack) => {
    if (!verifyStudioPin(pin)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid Studio Admin PIN' });
      return;
    }
    studios.add(socket.id);
    console.log(`[Studio] Operator joined: ${socket.id}`);
    if (typeof ack === 'function') {
      ack({
        ok: true,
        socketId: socket.id,
        reporters: getSerializedReporters(),
        slots: getSerializedSlots(),
        channelName: CHANNEL_NAME,
        maxSlots: MAX_SLOTS,
        roomLocked,
        vmixKey: VMIX_KEY
      });
    }
    broadcastStateToStudios();
  });

  // 2. vMix Clean Feed Slot Registration (Secret Key Protected)
  socket.on('register-vmix', ({ slot, key } = {}, ack) => {
    if (!verifyVmixKey(key)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized vMix access key' });
      return;
    }
    const slotNum = parseInt(slot, 10);
    if (Number.isNaN(slotNum) || slotNum < 1 || slotNum > MAX_SLOTS) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid slot number' });
      return;
    }
    vmixClients.set(socket.id, { slot: slotNum });
    console.log(`[vMix] Slot ${slotNum} viewer connected: ${socket.id}`);

    const slotObj = slots[slotNum - 1];
    const rep = slotObj.reporterSocketId ? reporters.get(slotObj.reporterSocketId) : null;

    if (typeof ack === 'function') {
      ack({
        ok: true,
        slot: slotNum,
        cameraId: slotObj.cameraId,
        reporterSocketId: rep && rep.live ? rep.socketId : null,
        reporterName: rep ? rep.name : null,
        tally: slotObj.tally,
        channelName: CHANNEL_NAME
      });
    }
    broadcastStateToStudios();
  });

  // 3. Mobile Reporter Registration (Reporter PIN + Room Lock + Multi-Cam Safe)
  socket.on('register-reporter', (data = {}, ack) => {
    const { pin, cameraId, deviceId, name, location, quality, facingMode, platform } = data;
    if (!verifyReporterPin(pin)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid Reporter Access PIN' });
      return;
    }
    if (roomLocked) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Studio is currently LOCKED by Director.' });
      return;
    }

    const cleanDeviceId = deviceId ? String(deviceId).trim().slice(0, 64) : null;
    let requestedCamId = String(cameraId || 'AUTO')
      .trim()
      .toUpperCase()
      .slice(0, 24);

    // 1. If the EXACT same physical phone (deviceId) reconnected, replace only its own old socket
    if (cleanDeviceId) {
      for (const [oldId, oldRep] of reporters.entries()) {
        if (oldRep.deviceId && oldRep.deviceId === cleanDeviceId && oldId !== socket.id) {
          reporters.delete(oldId);
          relayCache.delete(oldId);
          for (const slotObj of slots) {
            if (slotObj.reporterSocketId === oldId) {
              slotObj.reporterSocketId = socket.id;
            }
          }
        }
      }
    }

    // 2. Ensure unique Camera ID so connecting a 2nd/3rd/.../12th phone NEVER kicks out CAM-1!
    const usedCamIds = new Set(
      Array.from(reporters.values())
        .filter((r) => r.socketId !== socket.id)
        .map((r) => r.cameraId)
    );

    let cleanCamId = requestedCamId;
    if (!cleanCamId || cleanCamId === 'AUTO' || usedCamIds.has(cleanCamId)) {
      // Find first free CAM-1 .. CAM-12 (or higher)
      let n = 1;
      while (usedCamIds.has(`CAM-${n}`)) n++;
      cleanCamId = `CAM-${n}`;
    }

    const cleanName = String(name || cleanCamId).trim().slice(0, 40);

    const reporterObj = {
      socketId: socket.id,
      deviceId: cleanDeviceId,
      cameraId: cleanCamId,
      name: cleanName,
      location: String(location || 'Outdoor 4G/5G').trim().slice(0, 40),
      platform: String(platform || 'Mobile').slice(0, 24),
      connectedAt: Date.now(),
      live: true,
      recording: false,
      transport: 'WebRTC',
      tally: 'IDLE',
      manualTally: 'IDLE',
      quality: quality || '720p',
      facingMode: facingMode || 'environment',
      torch: false,
      muted: false,
      battery: null,
      network: 'Good',
      ifbActive: false
    };

    reporters.set(socket.id, reporterObj);
    console.log(`[Reporter] Online: ${cleanCamId} (${cleanName}) [${socket.id}]`);

    // Auto-relink vMix slots assigned to this cameraId
    const restoredSlots = [];
    for (const slotObj of slots) {
      if (slotObj.cameraId === cleanCamId) {
        slotObj.reporterSocketId = socket.id;
        restoredSlots.push(slotObj.slot);
        notifyVmixSlot(slotObj.slot);
      }
    }

    recomputeReporterTally(socket.id);

    if (typeof ack === 'function') {
      ack({
        ok: true,
        socketId: socket.id,
        cameraId: cleanCamId,
        tally: reporterObj.tally,
        restoredSlots
      });
    }

    broadcastStateToStudios();
  });

  // 4. Reporter Telemetry Update
  socket.on('reporter-telemetry', (data = {}) => {
    const rep = reporters.get(socket.id);
    if (!rep) return;

    const wasLive = rep.live;
    if (typeof data.live === 'boolean') rep.live = data.live;
    if (typeof data.recording === 'boolean') rep.recording = data.recording;
    if (typeof data.transport === 'string') rep.transport = data.transport;
    if (typeof data.quality === 'string') rep.quality = data.quality;
    if (typeof data.facingMode === 'string') rep.facingMode = data.facingMode;
    if (typeof data.torch === 'boolean') rep.torch = data.torch;
    if (typeof data.muted === 'boolean') rep.muted = data.muted;
    if (typeof data.battery === 'number') rep.battery = data.battery;
    if (typeof data.network === 'string') rep.network = data.network;

    if (!rep.live) {
      relayCache.delete(socket.id);
    }

    if (wasLive !== rep.live) {
      for (const slotObj of slots) {
        if (slotObj.reporterSocketId === socket.id) {
          notifyVmixSlot(slotObj.slot);
        }
      }
    }

    broadcastStateToStudios();
  });

  // 5. 4G/5G HTTPS Media Relay (Guaranteed fallback when telecom CGNAT blocks WebRTC UDP!)
  socket.on('request-relay', ({ reporterSocketId } = {}) => {
    if (!reporters.has(reporterSocketId)) return;
    // Tell reporter to ensure 4G/5G HTTPS relay stream is running
    io.to(reporterSocketId).emit('start-relay-stream', { requesterSocketId: socket.id });
    // If init header is already cached, immediately send it to this viewer so playback starts cleanly
    const cached = relayCache.get(reporterSocketId);
    if (cached && cached.initChunk) {
      socket.emit('relay-init', {
        reporterSocketId,
        mimeType: cached.mimeType,
        data: cached.initChunk
      });
    }
  });

  socket.on('relay-chunk', ({ isInit, mimeType, data } = {}) => {
    const rep = reporters.get(socket.id);
    if (!rep || !rep.live || !data) return;

    if (isInit) {
      relayCache.set(socket.id, { mimeType, initChunk: data });
      rep.transport = '4G/5G Relay';
      broadcastStateToStudios();
    }

    const targets = getViewersForReporter(socket.id);
    const eventName = isInit ? 'relay-init' : 'relay-chunk';
    for (const viewerId of targets) {
      io.to(viewerId).emit(eventName, {
        reporterSocketId: socket.id,
        mimeType,
        data
      });
    }
  });

  // 6. Studio -> Assign Reporter to vMix Slot (1..6)
  socket.on('assign-slot', ({ slot, reporterSocketId } = {}) => {
    if (!studios.has(socket.id)) return;
    const slotNum = parseInt(slot, 10);
    if (Number.isNaN(slotNum) || slotNum < 1 || slotNum > MAX_SLOTS) return;

    const slotObj = slots[slotNum - 1];
    const prevReporterId = slotObj.reporterSocketId;

    if (!reporterSocketId) {
      slotObj.cameraId = null;
      slotObj.reporterSocketId = null;
      slotObj.tally = 'IDLE';
    } else {
      const rep = reporters.get(reporterSocketId);
      if (!rep) return;
      slotObj.cameraId = rep.cameraId;
      slotObj.reporterSocketId = rep.socketId;
    }

    if (prevReporterId && prevReporterId !== slotObj.reporterSocketId) {
      recomputeReporterTally(prevReporterId);
    }
    if (slotObj.reporterSocketId) {
      recomputeReporterTally(slotObj.reporterSocketId);
    }

    notifyVmixSlot(slotNum);
    broadcastStateToStudios();
  });

  // 7. Studio -> Set Tally Light
  socket.on('set-tally', ({ targetType, slot, reporterSocketId, tally } = {}) => {
    if (!studios.has(socket.id)) return;
    const valid = ['IDLE', 'PREVIEW', 'ON_AIR'];
    if (!valid.includes(tally)) return;

    if (targetType === 'slot') {
      const slotNum = parseInt(slot, 10);
      const slotObj = slots[slotNum - 1];
      if (!slotObj) return;
      slotObj.tally = tally;
      if (slotObj.reporterSocketId) {
        const rep = reporters.get(slotObj.reporterSocketId);
        if (rep && tally === 'IDLE') rep.manualTally = 'IDLE';
        recomputeReporterTally(slotObj.reporterSocketId);
      }
      notifyVmixSlot(slotNum);
    } else if (reporterSocketId) {
      const rep = reporters.get(reporterSocketId);
      if (!rep) return;
      rep.manualTally = tally;
      for (const slotObj of slots) {
        if (slotObj.reporterSocketId === reporterSocketId) {
          slotObj.tally = tally;
          notifyVmixSlot(slotObj.slot);
        }
      }
      recomputeReporterTally(reporterSocketId);
    }

    broadcastStateToStudios();
  });

  // 8. Studio -> Talkback (IFB) State + 4G/5G Audio Chunk Relay
  socket.on('ifb-state', ({ targetSocketId, speaking, operatorName } = {}) => {
    if (!studios.has(socket.id)) return;
    const isSpeaking = Boolean(speaking);

    if (targetSocketId === 'ALL') {
      for (const [repId, rep] of reporters.entries()) {
        rep.ifbActive = isSpeaking;
        io.to(repId).emit('ifb-state', {
          speaking: isSpeaking,
          operatorName: operatorName || 'Studio Control'
        });
      }
    } else if (reporters.has(targetSocketId)) {
      const rep = reporters.get(targetSocketId);
      rep.ifbActive = isSpeaking;
      io.to(targetSocketId).emit('ifb-state', {
        speaking: isSpeaking,
        operatorName: operatorName || 'Studio Control'
      });
    }

    broadcastStateToStudios();
  });

  socket.on('ifb-audio-chunk', ({ targetSocketId, mimeType, data } = {}) => {
    if (!studios.has(socket.id) || !data) return;
    if (targetSocketId === 'ALL') {
      for (const repId of reporters.keys()) {
        io.to(repId).emit('ifb-audio-chunk', { mimeType, data });
      }
    } else if (reporters.has(targetSocketId)) {
      io.to(targetSocketId).emit('ifb-audio-chunk', { mimeType, data });
    }
  });

  // 8b. Studio -> Visual Director Cue / Prompter Message on Reporter Camera Screen (Malayalam & English)
  socket.on('studio-cue', ({ targetSocketId, message, style, durationSec } = {}) => {
    if (!studios.has(socket.id) || !message) return;
    const payload = {
      message: String(message).trim().slice(0, 140),
      style: style || 'info',
      durationSec: Math.min(Math.max(parseInt(durationSec || '9', 10), 3), 30),
      sentAt: Date.now()
    };
    if (!payload.message) return;
    if (targetSocketId === 'ALL') {
      for (const repId of reporters.keys()) {
        io.to(repId).emit('studio-cue', payload);
      }
    } else if (reporters.has(targetSocketId)) {
      io.to(targetSocketId).emit('studio-cue', payload);
    }
  });

  // 9. Studio -> Remote Camera Control
  socket.on('remote-command', ({ targetSocketId, command, value } = {}) => {
    if (!studios.has(socket.id)) return;
    if (!reporters.has(targetSocketId)) return;
    io.to(targetSocketId).emit('remote-command', { command, value });
  });

  // 9b. Studio Security -> Lock/Unlock Room & Kick Unauthorized Reporter
  socket.on('set-room-lock', ({ locked } = {}) => {
    if (!studios.has(socket.id)) return;
    roomLocked = Boolean(locked);
    console.log(`[Security] Studio Room ${roomLocked ? 'LOCKED' : 'UNLOCKED'} by ${socket.id}`);
    broadcastStateToStudios();
  });

  socket.on('kick-reporter', ({ targetSocketId } = {}) => {
    if (!studios.has(socket.id)) return;
    if (!reporters.has(targetSocketId)) return;
    const rep = reporters.get(targetSocketId);
    console.log(`[Security] Kicked reporter ${rep.cameraId} (${targetSocketId})`);
    io.to(targetSocketId).emit('force-disconnect', { reason: 'Disconnected by Studio Director.' });
    reporters.delete(targetSocketId);
    relayCache.delete(targetSocketId);
    for (const slotObj of slots) {
      if (slotObj.reporterSocketId === targetSocketId) {
        slotObj.reporterSocketId = null;
        slotObj.cameraId = null;
        slotObj.tally = 'IDLE';
        notifyVmixSlot(slotObj.slot);
      }
    }
    broadcastStateToStudios();
  });

  // 10. WebRTC Signaling Relay
  socket.on('viewer-join', ({ reporterSocketId, viewerRole, slot } = {}) => {
    if (!reporters.has(reporterSocketId)) return;
    io.to(reporterSocketId).emit('viewer-joined', {
      viewerSocketId: socket.id,
      viewerRole: viewerRole || 'studio',
      slot: slot || null
    });
  });

  socket.on('viewer-leave', ({ reporterSocketId } = {}) => {
    if (!reporters.has(reporterSocketId)) return;
    io.to(reporterSocketId).emit('viewer-left', {
      viewerSocketId: socket.id
    });
  });

  socket.on('webrtc-offer', ({ targetSocketId, sdp, viewerRole } = {}) => {
    if (!targetSocketId || !sdp) return;
    io.to(targetSocketId).emit('webrtc-offer', {
      fromSocketId: socket.id,
      sdp,
      viewerRole
    });
  });

  socket.on('webrtc-answer', ({ targetSocketId, sdp } = {}) => {
    if (!targetSocketId || !sdp) return;
    io.to(targetSocketId).emit('webrtc-answer', {
      fromSocketId: socket.id,
      sdp
    });
  });

  socket.on('webrtc-ice', ({ targetSocketId, candidate } = {}) => {
    if (!targetSocketId || !candidate) return;
    io.to(targetSocketId).emit('webrtc-ice', {
      fromSocketId: socket.id,
      candidate
    });
  });

  // 11. Disconnect Cleanup
  socket.on('disconnect', () => {
    console.log(`[Socket] Disconnected: ${socket.id}`);

    if (studios.has(socket.id)) {
      studios.delete(socket.id);
      for (const repId of reporters.keys()) {
        io.to(repId).emit('viewer-left', { viewerSocketId: socket.id });
        io.to(repId).emit('ifb-state', { speaking: false, operatorName: 'Studio' });
      }
    }

    if (vmixClients.has(socket.id)) {
      const info = vmixClients.get(socket.id);
      vmixClients.delete(socket.id);
      const slotObj = slots[info.slot - 1];
      if (slotObj && slotObj.reporterSocketId) {
        io.to(slotObj.reporterSocketId).emit('viewer-left', { viewerSocketId: socket.id });
      }
      broadcastStateToStudios();
    }

    if (reporters.has(socket.id)) {
      const rep = reporters.get(socket.id);
      reporters.delete(socket.id);
      relayCache.delete(socket.id);
      console.log(`[Reporter] Offline: ${rep.cameraId} (${rep.name})`);

      for (const slotObj of slots) {
        if (slotObj.reporterSocketId === socket.id) {
          slotObj.reporterSocketId = null;
          notifyVmixSlot(slotObj.slot);
        }
      }
      broadcastStateToStudios();
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('====================================================');
  console.log(`  AirLink Pro Broadcast Server â€” Developed by Ranju`);
  console.log(`  Channel : ${CHANNEL_NAME}`);
  console.log(`  Slots   : ${MAX_SLOTS} vMix Clean Feed Slots`);
  console.log(`  4G/5G   : WebRTC + Automatic HTTPS Media Relay`);
  console.log(`  Studio  : http://localhost:${PORT}/`);
  console.log(`  Reporter: http://localhost:${PORT}/reporter`);
  console.log(`  APK DL  : http://localhost:${PORT}/download/AirLink-Pro.apk`);
  console.log('====================================================');
});

