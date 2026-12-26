const $ = (id) => document.getElementById(id);
const video = $("video");
const statusEl = $("status");
const waiting = $("waiting");
const waitingText = $("waitingText");
const errorBox = $("error");
const errorText = $("errorText");
const playButton = $("play");
const audioButton = $("audio");
const microphoneButton = $("microphone");
const frozenFrame = $("frozenFrame");
const modeButtons = { video: $("modeVideo"), voice_only: $("modeVoice"), text_only: $("modeText") };
// Voice mode is unavailable until the publisher confirms both media directions.
if (modeButtons.voice_only) modeButtons.voice_only.disabled = true;
const touchControls = $("touchControls");
const joystick = $("joystick");
const runButton = $("run");
const flyButton = $("fly");
const standButton = $("stand");
const chatPanel = $("chatPanel");
const chatMessages = $("chatMessages");
const chatForm = $("chatForm");
const chatInput = $("chatInput");

const config = window.INREALM_CONFIG || {};
const rawApiBase = String(config.apiBaseUrl || "").trim();
let apiOrigin;
try {
  const parsed = new URL(rawApiBase);
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
  apiOrigin = parsed.origin;
} catch {
  fail("This watch page has no valid trusted Cloud API origin.");
  throw new Error("Invalid Cloud API origin");
}

function fail(message) {
  errorText.textContent = message;
  errorBox.classList.add("visible");
  waiting.classList.remove("visible");
  statusEl.textContent = "Unavailable";
  statusEl.className = "error";
}

function setStatus(message, state = "") {
  statusEl.textContent = message;
  statusEl.className = state;
}

function setWaiting(message) {
  waitingText.textContent = message;
  waiting.classList.add("visible");
}

function hideWaiting() {
  waiting.classList.remove("visible");
}

function readTicket() {
  const params = new URLSearchParams(location.hash.slice(1));
  const ticket = params.get("t");
  if (ticket) history.replaceState(null, "", location.pathname + location.search);
  return ticket;
}

function trustedSignalingUrl(value) {
  const url = new URL(value);
  const expectedProtocol = apiOrigin.startsWith("https:") ? "wss:" : "ws:";
  const extraOrigins = Array.isArray(config.signalingOrigins) ? config.signalingOrigins : [];
  const allowed = new Set([new URL(apiOrigin).host, ...extraOrigins.map((item) => {
    try { return new URL(item).host; } catch { return ""; }
  }).filter(Boolean)]);
  if (url.protocol !== expectedProtocol || !allowed.has(url.host) || url.username || url.password ||
      url.search || url.hash || !/^\/api\/v1\/stream\/sessions\/[A-Za-z0-9_-]+\/signal$/.test(url.pathname)) {
    throw new Error("The signaling endpoint is not on a trusted Cloud API origin.");
  }
  return url.href;
}

let signalingUrl = "";
let viewCredential = "";
let iceServers = [];
let sessionId = "";
let socket = null;
let peer = null;
let remoteMediaStream = null;
let audioSender = null;
let audioUplinkAvailable = false;
let microphoneStream = null;
let microphoneRequest = 0;
let microphonePending = false;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectDelay = 500;
let terminal = false;
let remoteDescriptionReady = false;
let pendingCandidates = [];
let controlAllowed = false;
let controlSeq = 0;
let moveTimer = null;
let movePointer = null;
let moveVector = { x: 0, y: 0 };
let moveRun = false;
let moveFly = false;
let streamMode = "video";
let viewportTimer = null;
let lastViewportKey = "";

function send(type, payload = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ v: 1, type, payload }));
  return true;
}

function sendControl(command, args) {
  if (!controlAllowed || !socket || socket.readyState !== WebSocket.OPEN) return false;
  return send("control", { command, args, seq: ++controlSeq });
}

function sendChatControl(args) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  return send("control", { command: "send_chat", args, seq: ++controlSeq });
}

function setControlAllowed(allowed) {
  controlAllowed = Boolean(allowed);
  if (touchControls) touchControls.classList.toggle("visible", controlAllowed);
  document.body.classList.toggle("control-enabled", controlAllowed);
  if (!controlAllowed) stopMove(true);
}

function emitMove() {
  sendControl("move", {
    x: moveVector.x, y: moveVector.y,
    run: moveRun, fly: moveFly, stand_up: false
  });
}

function videoPoint(event) {
  const rect = video.getBoundingClientRect();
  const width = video.videoWidth || rect.width;
  const height = video.videoHeight || rect.height;
  const scale = Math.min(rect.width / width, rect.height / height);
  const contentWidth = width * scale;
  const contentHeight = height * scale;
  const left = rect.left + (rect.width - contentWidth) / 2;
  const top = rect.top + (rect.height - contentHeight) / 2;
  const u = (event.clientX - left) / contentWidth;
  const v = (event.clientY - top) / contentHeight;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  return { u, v };
}

function stopMove(sendNeutral = false) {
  if (moveTimer !== null) {
    clearInterval(moveTimer);
    moveTimer = null;
  }
  movePointer = null;
  moveVector = { x: 0, y: 0 };
  if (joystick) joystick.style.setProperty("--stick-x", "0px");
  if (joystick) joystick.style.setProperty("--stick-y", "0px");
  if (sendNeutral && controlAllowed) emitMove();
}

function updateJoystick(event) {
  if (!movePointer || event.pointerId !== movePointer.id) return;
  const rect = joystick.getBoundingClientRect();
  const radius = Math.max(1, Math.min(rect.width, rect.height) * 0.34);
  const dx = event.clientX - movePointer.cx;
  const dy = event.clientY - movePointer.cy;
  const length = Math.hypot(dx, dy);
  const scale = length > radius ? radius / length : 1;
  const x = dx * scale;
  const y = dy * scale;
  moveVector = { x: Math.max(-1, Math.min(1, x / radius)), y: Math.max(-1, Math.min(1, -y / radius)) };
  joystick.style.setProperty("--stick-x", x + "px");
  joystick.style.setProperty("--stick-y", y + "px");
}

function appendChatMessage(message) {
  if (!chatMessages || typeof message.text !== "string") return;
  const line = document.createElement("div");
  line.className = "chat-line";
  const name = document.createElement("span");
  name.className = "chat-name";
  name.textContent = String(message.sender_name || "Resident");
  const body = document.createElement("span");
  body.textContent = message.text;
  line.append(name, body);
  chatMessages.appendChild(line);
  while (chatMessages.children.length > 100) chatMessages.firstElementChild.remove();
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function captureFrozenFrame() {
  if (!video.videoWidth || !video.videoHeight) return false;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d", { alpha: false }).drawImage(video, 0, 0, canvas.width, canvas.height);
    frozenFrame.src = canvas.toDataURL("image/jpeg", 0.86);
    frozenFrame.classList.add("visible");
    return true;
  } catch {
    return false;
  }
}

function updateModeButtons() {
  for (const [mode, button] of Object.entries(modeButtons)) {
    if (button) button.setAttribute("aria-pressed", String(mode === streamMode));
  }
}

if (chatForm) {
  chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = String(chatInput?.value || "").trim();
    if (!text) return;
    if (sendChatControl({ channel: "local", target_id: "", text })) {
      chatInput.value = "";
    } else {
      setStatus("Chat is temporarily unavailable");
    }
  });
}

function setStreamMode(mode) {
  if (!Object.hasOwn(modeButtons, mode) || mode === streamMode || modeButtons[mode]?.disabled) return;
  if (mode !== "voice_only") stopMicrophone();
  if (mode !== "video") captureFrozenFrame();
  streamMode = mode;
  updateModeButtons();
  if (chatPanel) chatPanel.classList.toggle("visible", mode === "text_only");
  send("set_mode", { mode });
  updateMicrophoneButton();
  if (mode === "video") {
    setStatus("Resuming video…");
    waitForFreshVideoFrame();
  } else {
    setStatus(mode === "voice_only" ? "Voice only" : "Text only");
  }
}

function waitForFreshVideoFrame() {
  if (typeof video.requestVideoFrameCallback === "function") {
    video.requestVideoFrameCallback(() => {
      if (streamMode === "video") frozenFrame.classList.remove("visible");
    });
  } else {
    const onFrame = () => {
      if (streamMode === "video") frozenFrame.classList.remove("visible");
      video.removeEventListener("timeupdate", onFrame);
    };
    video.addEventListener("timeupdate", onFrame);
  }
}

function currentViewport() {
  const rect = video.getBoundingClientRect();
  const width = Math.max(320, Math.min(1920, Math.floor(rect.width)));
  const height = Math.max(180, Math.min(1920, Math.floor(rect.height)));
  return { width: width & ~1, height: height & ~1 };
}

function sendViewport() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const viewport = currentViewport();
  const key = viewport.width + "x" + viewport.height;
  if (key === lastViewportKey) return;
  lastViewportKey = key;
  send("set_viewport", viewport);
}

function scheduleViewportUpdate() {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(sendViewport, 300);
}

function stopMicrophone() {
  microphoneRequest += 1;
  if (audioSender) audioSender.replaceTrack(null).catch(() => {});
  if (microphoneStream) {
    for (const track of microphoneStream.getTracks()) track.stop();
    microphoneStream = null;
  }
  if (microphoneButton) microphoneButton.textContent = "Enable mic";
}

function updateMicrophoneButton() {
  if (!microphoneButton) return;
  microphoneButton.disabled = !audioUplinkAvailable || !peer || streamMode !== "voice_only" || microphonePending;
  microphoneButton.textContent = microphoneStream ? "Disable mic" : "Enable mic";
  microphoneButton.title = microphoneButton.disabled
    ? "Two-way voice and Voice mode must be available first"
    : "Microphone is opt-in and only sent in Voice mode";
}

function shutdownRealtime() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  clearTimeout(viewportTimer);
  viewportTimer = null;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  closePeer();
  setControlAllowed(false);
  lastViewportKey = "";
}

function closePeer() {
  stopMicrophone();
  audioSender = null;
  remoteDescriptionReady = false;
  pendingCandidates = [];
  if (peer) {
    peer.ontrack = null;
    peer.onicecandidate = null;
    peer.onconnectionstatechange = null;
    peer.close();
    peer = null;
  }
  video.srcObject = null;
  remoteMediaStream = null;
  audioUplinkAvailable = false;
  if (modeButtons.voice_only) modeButtons.voice_only.disabled = true;
  updateMicrophoneButton();
  audioButton.disabled = true;
  audioButton.textContent = "Unmute";
}

async function ensurePeer() {
  if (peer) return peer;
  peer = new RTCPeerConnection({ iceServers });
  peer.addTransceiver("video", { direction: "recvonly" });
  const audioTransceiver = peer.addTransceiver("audio", { direction: "sendrecv" });
  audioSender = audioTransceiver.sender;
  peer.onicecandidate = (event) => {
    if (event.candidate) send("ice", { candidate: event.candidate.toJSON() });
    else send("ice", { candidate: null });
  };
  peer.ontrack = (event) => {
    const stream = event.streams?.[0] || remoteMediaStream || new MediaStream();
    if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track);
    remoteMediaStream = stream;
    video.srcObject = stream;
    if (streamMode === "video") waitForFreshVideoFrame();
    audioButton.disabled = false;
    updateMicrophoneButton();
    hideWaiting();
    setStatus("Live", "live");
    const attempt = video.play();
    if (attempt && typeof attempt.catch === "function") {
      attempt.catch(() => playButton.classList.add("visible"));
    }
  };
  peer.onconnectionstatechange = () => {
    if (!peer) return;
    if (peer.connectionState === "connected") {
      reconnectDelay = 500;
      setStatus("Live", "live");
    } else if (["failed", "disconnected"].includes(peer.connectionState)) {
      setStatus("Reconnecting…");
      setWaiting("The media connection was interrupted. Waiting for the publisher…");
    }
  };
  return peer;
}

async function addRemoteCandidate(candidate, expectedSocket = socket) {
  if (socket !== expectedSocket) return;
  if (!peer) await ensurePeer();
  if (socket !== expectedSocket) return;
  if (!remoteDescriptionReady) {
    pendingCandidates.push(candidate);
    return;
  }
  await peer.addIceCandidate(candidate ? new RTCIceCandidate(candidate) : null);
}

async function handleOffer(payload, expectedSocket = socket) {
  if (socket !== expectedSocket) return;
  if (typeof payload.sdp !== "string" || !payload.sdp.startsWith("v=0")) {
    throw new Error("The publisher sent an invalid WebRTC offer.");
  }
  if (peer && peer.signalingState !== "stable") closePeer();
  const pc = await ensurePeer();
  if (socket !== expectedSocket || peer !== pc) return;
  await pc.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: payload.sdp }));
  if (socket !== expectedSocket || peer !== pc) return;
  remoteDescriptionReady = true;
  for (const candidate of pendingCandidates.splice(0)) {
    await pc.addIceCandidate(candidate ? new RTCIceCandidate(candidate) : null);
    if (socket !== expectedSocket || peer !== pc) return;
  }
  const answer = await pc.createAnswer();
  if (socket !== expectedSocket || peer !== pc) return;
  await pc.setLocalDescription(answer);
  if (socket === expectedSocket && peer === pc) send("answer", { sdp: pc.localDescription.sdp });
}

function scheduleReconnect() {
  if (terminal || reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  setStatus("Reconnecting…");
  setWaiting("Connection lost. Reconnecting securely…");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSignal();
  }, delay);
}

function connectSignal() {
  if (terminal) return;
  try {
    socket = new WebSocket(signalingUrl);
  } catch {
    scheduleReconnect();
    return;
  }
  const currentSocket = socket;
  currentSocket.onopen = () => {
    if (socket !== currentSocket) return;
    send("hello", { role: "watcher", credential: viewCredential });
  };
  currentSocket.onmessage = async (event) => {
    if (socket !== currentSocket) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message?.v !== 1 || typeof message.type !== "string" || !message.payload || typeof message.payload !== "object") return;
    const payload = message.payload;
    try {
      switch (message.type) {
        case "hello_ok":
          if (payload.role !== "watcher" || payload.session_id !== sessionId) throw new Error("Unexpected signaling session.");
          clearInterval(heartbeatTimer);
          heartbeatTimer = setInterval(() => send("ping", {}), Math.max(5000, Number(payload.heartbeat_seconds || 20) * 750));
          reconnectDelay = 500;
          sendViewport();
          if (streamMode !== "video") send("set_mode", { mode: streamMode });
          setStatus(payload.status === "live" ? "Waiting for video…" : "Waiting for publisher…");
          setWaiting(payload.status === "live" ? "The publisher is online. Waiting for video…" : "The publisher has not started yet.");
          break;
        case "offer":
          await handleOffer(payload, currentSocket);
          break;
        case "ice":
          await addRemoteCandidate(payload.candidate ?? null, currentSocket);
          break;
        case "control_event":
          if (payload.event_type === "chat_event" && payload.data && typeof payload.data === "object") {
            appendChatMessage(payload.data);
          } else if (payload.event_type === "media_capabilities" && payload.data && typeof payload.data === "object") {
            const voiceAvailable = payload.data.audio_downlink === true && payload.data.audio_uplink === true;
            audioUplinkAvailable = payload.data.audio_uplink === true;
            updateMicrophoneButton();
            if (modeButtons.voice_only) {
              modeButtons.voice_only.disabled = !voiceAvailable;
              modeButtons.voice_only.title = voiceAvailable
                ? "Two-way voice is available"
                : "Two-way voice requires desktop audio and a configured microphone return path";
            }
          }
          break;
        case "chat_event":
          appendChatMessage(payload);
          break;
        case "set_mode_result":
          if (payload.applied === false) {
            setStatus("Media mode unavailable");
          }
          break;
        case "set_viewport_result":
          if (payload.applied === false) {
            setStatus("Using current viewer size");
          }
          break;
        case "control_state":
          setControlAllowed(Boolean(payload.allow_control));
          break;
        case "publisher_left":
          closePeer();
          setStatus("Publisher reconnecting…");
          setWaiting("The desktop publisher disconnected. Waiting for it to reconnect…");
          break;
        case "publisher_joined":
          closePeer();
          setStatus("Publisher online…");
          setWaiting("The publisher is back. Negotiating video…");
          break;
        case "viewers_revoked":
          terminal = true;
          shutdownRealtime();
          fail("The owner revoked this viewing link.");
          socket.close();
          break;
        case "session_ended":
          terminal = true;
          shutdownRealtime();
          fail("This stream session has ended.");
          socket.close();
          break;
        case "error":
          if (payload.code === "publisher_unavailable") {
            setWaiting("Waiting for the desktop publisher…");
          } else if (payload.code === "control_disabled") {
            break;
          } else if (payload.code === "heartbeat_timeout") {
            scheduleReconnect();
          }
          break;
      }
    } catch (error) {
      if (socket !== currentSocket) return;
      terminal = true;
      shutdownRealtime();
      fail(error?.message || "Unable to establish the media connection.");
      socket.close();
    }
  };
  currentSocket.onclose = (event) => {
    if (socket !== currentSocket) return;
    clearInterval(heartbeatTimer);
    if (terminal) {
      shutdownRealtime();
      return;
    }
    // A signaling reconnect creates a new publisher peer. Do not retain the
    // old RTCPeerConnection: it may still report "stable" while its remote
    // publisher is gone, causing the next offer to be applied to a dead peer.
    closePeer();
    setControlAllowed(false);
    lastViewportKey = "";
    if (event.code === 4401 || event.code === 4404 || event.code === 4410) {
      terminal = true;
      shutdownRealtime();
      fail(event.code === 4410 ? "This stream session has ended." : "This viewing link is invalid or expired.");
      return;
    }
    scheduleReconnect();
  };
  currentSocket.onerror = () => {
    if (socket !== currentSocket) return;
    setStatus("Network issue");
  };
}

async function start() {
  const ticket = readTicket();
  if (!ticket || !/^svt_[A-Za-z0-9_-]{8,160}$/.test(ticket)) {
    fail("This link is missing its one-time viewing ticket or the ticket is malformed.");
    return;
  }
  setWaiting("Redeeming your one-time viewing ticket…");
  const response = await fetch(apiOrigin + "/api/v1/stream/tickets/" + encodeURIComponent(ticket) + "/redeem", {
    method: "POST",
    headers: { "Accept": "application/json" },
    cache: "no-store",
    credentials: "omit",
    redirect: "error"
  });
  if (!response.ok) {
    if (response.status === 404 || response.status === 410) throw new Error("This viewing link is invalid, expired, or already used.");
    throw new Error("Unable to redeem the viewing ticket (HTTP " + response.status + ").");
  }
  const data = await response.json();
  if (!data || typeof data.session_id !== "string" || typeof data.view_credential !== "string" ||
      typeof data.signaling_url !== "string" || !Array.isArray(data.ice_servers)) {
    throw new Error("The Cloud API returned an invalid stream credential response.");
  }
  sessionId = data.session_id;
  viewCredential = data.view_credential;
  signalingUrl = trustedSignalingUrl(data.signaling_url);
  iceServers = data.ice_servers;
  setControlAllowed(Boolean(data.allow_control));
  connectSignal();
}


if (joystick) {
  joystick.addEventListener("pointerdown", (event) => {
    if (!controlAllowed) return;
    event.preventDefault();
    const rect = joystick.getBoundingClientRect();
    movePointer = { id: event.pointerId, cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
    joystick.setPointerCapture(event.pointerId);
    updateJoystick(event);
    if (moveTimer === null) moveTimer = setInterval(emitMove, 100);
    emitMove();
  });
  joystick.addEventListener("pointermove", updateJoystick);
  const releaseMove = (event) => {
    if (!movePointer || event.pointerId !== movePointer.id) return;
    stopMove(true);
  };
  joystick.addEventListener("pointerup", releaseMove);
  joystick.addEventListener("pointercancel", releaseMove);
  joystick.addEventListener("lostpointercapture", () => stopMove(true));
}
if (runButton) runButton.addEventListener("click", () => {
  if (!controlAllowed) return;
  moveRun = !moveRun;
  runButton.classList.toggle("active", moveRun);
  emitMove();
});
if (flyButton) flyButton.addEventListener("click", () => {
  if (!controlAllowed) return;
  moveFly = !moveFly;
  flyButton.classList.toggle("active", moveFly);
  emitMove();
});
if (standButton) standButton.addEventListener("click", () => {
  if (controlAllowed) sendControl("move", { x: 0, y: 0, run: false, fly: false, stand_up: true });
});
let cameraGesture = null;
video.addEventListener("pointerdown", (event) => {
  if (!controlAllowed || event.target !== video) return;
  cameraGesture = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, lastSentAt: 0, moved: false };
  video.setPointerCapture(event.pointerId);
});
video.addEventListener("pointermove", (event) => {
  if (!cameraGesture || event.pointerId !== cameraGesture.id) return;
  const rect = video.getBoundingClientRect();
  if (Math.hypot(event.clientX - cameraGesture.x, event.clientY - cameraGesture.y) > 8) cameraGesture.moved = true;
  const now = performance.now();
  if (cameraGesture.moved && now - cameraGesture.lastSentAt >= 50) {
    const dx = event.clientX - cameraGesture.lastX;
    const dy = event.clientY - cameraGesture.lastY;
    sendControl("camera", {
      delta_yaw: Math.max(-1, Math.min(1, -dx / Math.max(1, rect.width) * 4)),
      delta_pitch: Math.max(-1, Math.min(1, dy / Math.max(1, rect.height) * 4)),
      delta_zoom: 0, toggle_mouselook: false
    });
    cameraGesture.lastX = event.clientX;
    cameraGesture.lastY = event.clientY;
    cameraGesture.lastSentAt = now;
  }
});
const finishCameraGesture = (event) => {
  if (!cameraGesture || event.pointerId !== cameraGesture.id) return;
  if (!cameraGesture.moved && controlAllowed) {
    const point = videoPoint(event);
    if (point) sendControl("tap_pick", point);
  }
  cameraGesture = null;
};
video.addEventListener("pointerup", finishCameraGesture);
video.addEventListener("pointercancel", () => { cameraGesture = null; });

for (const [mode, button] of Object.entries(modeButtons)) {
  if (button) button.addEventListener("click", () => setStreamMode(mode));
}
window.addEventListener("resize", scheduleViewportUpdate, { passive: true });
window.addEventListener("orientationchange", scheduleViewportUpdate, { passive: true });
// The watch stage can resize without a window resize (chat panel, mobile browser
// chrome/keyboard, safe-area changes). Observe its actual layout box so the
// native Viewer viewport and capture dimensions stay in sync with the phone.
const stage = video.parentElement;
if (stage && typeof ResizeObserver === "function") {
  const stageObserver = new ResizeObserver(scheduleViewportUpdate);
  stageObserver.observe(stage);
}

microphoneButton?.addEventListener("click", async () => {
  if (!audioUplinkAvailable || !audioSender || streamMode !== "voice_only") return;
  if (microphoneStream) {
    stopMicrophone();
    updateMicrophoneButton();
    return;
  }
  const requestId = ++microphoneRequest;
  microphonePending = true;
  updateMicrophoneButton();
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    if (requestId !== microphoneRequest || streamMode !== "voice_only" || !audioUplinkAvailable || !audioSender) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("No microphone track was provided by the browser.");
    microphoneStream = stream;
    await audioSender.replaceTrack(track);
    if (requestId !== microphoneRequest || streamMode !== "voice_only") {
      await audioSender.replaceTrack(null);
      for (const item of stream.getTracks()) item.stop();
      if (microphoneStream === stream) microphoneStream = null;
      return;
    }
    setStatus("Microphone enabled", "live");
  } catch (error) {
    if (stream) for (const track of stream.getTracks()) track.stop();
    if (requestId === microphoneRequest) {
      microphoneStream = null;
      setStatus(error?.name === "NotAllowedError" ? "Microphone permission denied" : "Microphone unavailable");
    }
  } finally {
    // A permission prompt cannot be canceled by mode changes. Keep the mic
    // button locked until that original getUserMedia promise settles.
    microphonePending = false;
    updateMicrophoneButton();
  }
});

audioButton.addEventListener("click", async () => {
  video.muted = !video.muted;
  audioButton.textContent = video.muted ? "Unmute" : "Mute";
  if (!video.muted) {
    try { await video.play(); } catch { playButton.classList.add("visible"); }
  }
});
playButton.addEventListener("click", async () => {
  try {
    await video.play();
    playButton.classList.remove("visible");
  } catch {
    setStatus("Tap play to start");
  }
});
window.addEventListener("pagehide", () => {
  terminal = true;
  clearInterval(heartbeatTimer);
  clearTimeout(viewportTimer);
  clearTimeout(reconnectTimer);
  closePeer();
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "page_hidden");
});

start().catch((error) => fail(error?.message || "Unable to start the stream."));
