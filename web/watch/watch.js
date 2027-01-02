const $ = (id) => document.getElementById(id);
const video = $("video");
const remoteAudio = $("remoteAudio");
const statusEl = $("status");
const waiting = $("waiting");
const waitingText = $("waitingText");
const pwOverlay = $("pwOverlay");
const pwForm = $("pwForm");
const pwInput = $("pwInput");
const pwError = $("pwError");
const errorBox = $("error");
const errorText = $("errorText");
const playButton = $("play");
const audioButton = $("audio");
const microphoneButton = $("microphone");
const videoModeButton = $("videoMode");
const voiceModeButton = $("voiceMode");
const textModeButton = $("textMode");
const chatToggleButton = $("chatToggle");
const orientToggleButton = $("orientToggle");
const fullscreenToggleButton = $("fullscreenToggle");
const viewToggleButton = $("viewToggle");
const sitStandUpButton = $("sitStandUp");
const sitViewToggleButton = $("sitViewToggle");
const pickMenu = $("pickMenu");
const pickTitle = $("pickTitle");
const pickClose = $("pickClose");
const pickActions = $("pickActions");
const chatTargetEl = $("chatTarget");
const tabNearbyButton = $("tabNearby");
const tabFriendsButton = $("tabFriends");
const friendsListEl = $("friendsList");
const stage = document.querySelector(".stage");
const chatPanel = $("chatPanel");
const chatMessages = $("chatMessages");
const chatForm = $("chatForm");
const chatInput = $("chatInput");
const chatSend = $("chatSend");
const chatMicButton = $("chatMic");
const touchControls = $("touchControls");
const joystick = $("joystick");
const runButton = $("run");
const flyButton = $("fly");
const standButton = $("stand");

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

function readRoomCode() {
  const params = new URLSearchParams(location.hash.slice(1));
  const room = params.get("r");
  return room && /^svr_[A-Za-z0-9_-]{16,128}$/.test(room) ? room : null;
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
let microphonePendingRequest = 0;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectDelay = 500;
let terminal = false;
let remoteDescriptionReady = false;
let pendingCandidates = [];
let disconnectedTimer = null;
let controlAllowed = false;
let controlSeq = 0;
let moveTimer = null;
let movePointer = null;
let moveVector = { x: 0, y: 0 };
let moveRun = false;
let moveFly = false;
let currentStreamMode = "video";
let freezeFrame = null;
let viewportTimer = null;
let activePickObjectId = "";
let activeChatTarget = null; // null = Nearby, or { id, name }

function send(type, payload = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ v: 1, type, payload }));
  return true;
}

function sendControl(command, args) {
  if (!controlAllowed || !socket || socket.readyState !== WebSocket.OPEN) return false;
  return send("control", { command, args, seq: ++controlSeq });
}

function sendChat(args) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  return send("control", { command: "send_chat", args, seq: ++controlSeq });
}

function freezeCurrentFrame() {
  if (freezeFrame || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      !video.videoWidth || !video.videoHeight) return;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d", { alpha: false }).drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = document.createElement("img");
    image.className = "freeze-frame";
    image.alt = "Last captured live scene frame";
    image.src = canvas.toDataURL("image/jpeg", 0.88);
    stage.appendChild(image);
    freezeFrame = image;
    video.style.visibility = "hidden";
  } catch (error) {
    console.warn("Unable to freeze the last decoded video frame", error);
  }
}

function unfreezeFrame() {
  if (freezeFrame) {
    freezeFrame.remove();
    freezeFrame = null;
  }
  video.style.visibility = "";
}

function updateModeButtons(mode) {
  for (const [button, value] of [
    [videoModeButton, "video"], [voiceModeButton, "voice_only"], [textModeButton, "text_only"]
  ]) {
    if (button) button.setAttribute("aria-pressed", String(value === mode));
  }
}

function setStreamMode(mode) {
  if (mode !== "video") return;
  stopMicrophone();
  if (currentStreamMode === "video") return;
  send("set_mode", { mode: "video" });
  document.body.classList.remove("wechat-mode");
  waitForFreshVideoFrame();
  currentStreamMode = "video";
  updateModeButtons("video");
  updateMicrophoneButton();
}

function waitForFreshVideoFrame() {
  if (typeof video.requestVideoFrameCallback === "function") {
    video.requestVideoFrameCallback(() => {
      if (currentStreamMode === "video") unfreezeFrame();
    });
  } else {
    const onFrame = () => {
      if (currentStreamMode === "video") unfreezeFrame();
      video.removeEventListener("timeupdate", onFrame);
    };
    video.addEventListener("timeupdate", onFrame);
  }
}

function appendChatMessage(sender, message, isSelf = false) {
  if (!chatMessages || typeof message !== "string" || !message.trim()) return;
  const row = document.createElement("div");
  row.className = isSelf ? "chat-message self" : "chat-message";
  const name = document.createElement("strong");
  name.textContent = (typeof sender === "string" && sender.trim()) ? sender : "Nearby";
  const body = document.createElement("span");
  body.textContent = message;
  row.append(name, body);
  chatMessages.appendChild(row);
  while (chatMessages.children.length > 100) chatMessages.firstElementChild.remove();
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function showPickMenu(data) {
  if (!pickMenu || !data || typeof data.object_id !== "string" || !data.object_id) return;
  activePickObjectId = data.object_id;
  if (pickTitle) pickTitle.textContent = (typeof data.name === "string" && data.name.trim()) ? data.name.trim() : "Object";
  pickMenu.hidden = false;
}

function hidePickMenu() {
  activePickObjectId = "";
  if (pickMenu) pickMenu.hidden = true;
}

function renderFriendsList(friends) {
  if (!friendsListEl) return;
  friendsListEl.textContent = "";
  if (!Array.isArray(friends) || friends.length === 0) {
    const empty = document.createElement("div");
    empty.className = "chat-message";
    empty.textContent = "暂无好友数据（请确认 Viewer 已登录）";
    friendsListEl.appendChild(empty);
    return;
  }
  const sorted = [...friends].sort((a, b) => Number(Boolean(b?.online)) - Number(Boolean(a?.online)));
  for (const friend of sorted) {
    if (!friend || typeof friend.id !== "string") continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "friend-row";
    const left = document.createElement("span");
    const dot = document.createElement("span");
    dot.className = friend.online ? "friend-dot online" : "friend-dot";
    const label = document.createElement("span");
    label.textContent = String(friend.name || friend.id);
    left.append(dot, label);
    const badge = document.createElement("span");
    badge.textContent = friend.online ? "在线 · 私聊" : "离线 · 留言";
    badge.style.fontSize = "11px";
    badge.style.color = friend.online ? "#34d399" : "#94a3b8";
    btn.append(left, badge);
    btn.addEventListener("click", () => {
      activeChatTarget = { id: friend.id, name: String(friend.name || friend.id) };
      if (chatTargetEl) chatTargetEl.textContent = "私聊：" + activeChatTarget.name;
      if (chatInput) chatInput.placeholder = "发私聊给 " + activeChatTarget.name + "…";
      if (friendsListEl) friendsListEl.hidden = true;
      if (chatMessages) chatMessages.hidden = false;
      if (tabNearbyButton) tabNearbyButton.setAttribute("aria-pressed", "false");
      if (tabFriendsButton) tabFriendsButton.setAttribute("aria-pressed", "false");
      if (chatInput) chatInput.focus();
    });
    friendsListEl.appendChild(btn);
  }
}

function sendViewport() {
  if (!socket || socket.readyState !== WebSocket.OPEN || !stage) return;
  // Pure portrait mobile stream: always keep height > width (center 1/3 crop on PC).
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  let width = Math.round(Math.min(stage.clientWidth, stage.clientHeight) * dpr);
  let height = Math.round(Math.max(stage.clientWidth, stage.clientHeight) * dpr);
  const scale = Math.min(1, 1280 / Math.max(width, height));
  width = Math.max(320, Math.floor(width * scale / 2) * 2);
  height = Math.max(180, Math.floor(height * scale / 2) * 2);
  if (height <= width) height = width + 2;
  send("set_viewport", { width, height });
}

function scheduleViewportUpdate() {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(sendViewport, 300);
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
  if (joystick) joystick.classList.remove("sprinting");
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
  joystick.classList.toggle("sprinting", Math.hypot(moveVector.x, moveVector.y) > 0.85);
  joystick.style.setProperty("--stick-x", x + "px");
  joystick.style.setProperty("--stick-y", y + "px");
}

function shutdownRealtime() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  clearTimeout(disconnectedTimer);
  disconnectedTimer = null;
  if (typeof viewportTimer !== "undefined") {
    clearTimeout(viewportTimer);
    viewportTimer = null;
  }
  closePeer();
  setControlAllowed(false);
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
  const canLiveMic = Boolean(audioUplinkAvailable && peer &&
    (currentStreamMode === "voice_only" || currentStreamMode === "text_only") && !microphonePending);
  const active = Boolean(microphoneStream);
  if (microphoneButton) {
    microphoneButton.disabled = !audioUplinkAvailable || !peer ||
      currentStreamMode !== "voice_only" || microphonePending;
    microphoneButton.textContent = active ? "Disable mic" : "Enable mic";
    microphoneButton.title = microphoneButton.disabled
      ? "Two-way voice and Voice only mode must be available first"
      : "Microphone is opt-in and only sent in Voice only mode";
  }
  if (chatMicButton) {
    const speechSupported = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
    chatMicButton.disabled = !canLiveMic && !speechSupported;
    chatMicButton.setAttribute("aria-pressed", String(active || Boolean(activeSpeechRec)));
    chatMicButton.textContent = active ? "⏹ 停麦" : (activeSpeechRec ? "⏹ 识别中" : "🎤");
    chatMicButton.title = canLiveMic
      ? (active ? "停止发送语音" : "开启麦克风发送语音")
      : (speechSupported ? "点击语音输入文字" : "当前浏览器不支持语音输入");
  }
}

let activeSpeechRec = null;
function handleChatMicClick() {
  const canLiveMic = Boolean(audioUplinkAvailable && peer && audioSender &&
    (currentStreamMode === "voice_only" || currentStreamMode === "text_only"));
  if (canLiveMic) {
    if (microphoneButton) {
      enableMicrophone.call(null);
    }
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    setStatus("当前浏览器不支持语音输入");
    return;
  }
  if (activeSpeechRec) {
    try { activeSpeechRec.stop(); } catch {}
    activeSpeechRec = null;
    updateMicrophoneButton();
    return;
  }
  try {
    const rec = new SR();
    rec.lang = "zh-CN";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    activeSpeechRec = rec;
    updateMicrophoneButton();
    setStatus("正在听取语音…");
    rec.onresult = (event) => {
      const text = String(event.results?.[0]?.[0]?.transcript || "").trim();
      if (text && chatInput) {
        chatInput.value = text;
        if (chatForm) chatForm.requestSubmit();
      }
    };
    rec.onerror = () => {
      setStatus("语音识别失败，请重试");
    };
    rec.onend = () => {
      activeSpeechRec = null;
      updateMicrophoneButton();
    };
    rec.start();
  } catch {
    activeSpeechRec = null;
    updateMicrophoneButton();
  }
}

async function enableMicrophone() {
  if (microphoneStream) {
    stopMicrophone();
    updateMicrophoneButton();
    return;
  }
  if (microphonePending || !audioUplinkAvailable || !peer ||
      (currentStreamMode !== "voice_only" && currentStreamMode !== "text_only") || !audioSender) return;
  const requestId = ++microphoneRequest;
  const requestedPeer = peer;
  const requestedSender = audioSender;
  microphonePendingRequest = requestId;
  microphonePending = true;
  updateMicrophoneButton();
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    if (requestId !== microphoneRequest || currentStreamMode !== "voice_only" ||
        peer !== requestedPeer || audioSender !== requestedSender || !audioUplinkAvailable) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("No microphone audio track was provided.");
    await requestedSender.replaceTrack(track);
    if (requestId !== microphoneRequest || currentStreamMode !== "voice_only" ||
        peer !== requestedPeer || audioSender !== requestedSender || !audioUplinkAvailable) {
      await requestedSender.replaceTrack(null).catch(() => {});
      for (const item of stream.getTracks()) item.stop();
      return;
    }
    microphoneStream = stream;
    stream = null;
  } catch (error) {
    if (stream) for (const track of stream.getTracks()) track.stop();
    if (requestId === microphoneRequest) {
      setStatus("Microphone unavailable · check browser permission");
    }
  } finally {
    if (microphonePendingRequest === requestId) {
      microphonePending = false;
      microphonePendingRequest = 0;
    }
    updateMicrophoneButton();
  }
}

function closePeer() {
  stopMicrophone();
  audioSender = null;
  audioUplinkAvailable = false;
  if (voiceModeButton) voiceModeButton.disabled = true;
  updateMicrophoneButton();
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
    if (remoteMediaStream && remoteMediaStream !== stream) {
      for (const existing of remoteMediaStream.getTracks()) {
        if (!stream.getTracks().includes(existing)) stream.addTrack(existing);
      }
    }
    remoteMediaStream = stream;
    video.srcObject = stream;
    if (event.track.kind === "audio" && remoteAudio) {
      remoteAudio.srcObject = new MediaStream([event.track]);
      remoteAudio.volume = 1.0;
      remoteAudio.muted = video.muted;
      if (!video.muted) {
        remoteAudio.play().catch(() => {});
      }
    }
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
      clearTimeout(disconnectedTimer);
      disconnectedTimer = null;
      reconnectDelay = 500;
      setStatus("Live", "live");
    } else if (peer.connectionState === "disconnected") {
      setStatus("Reconnecting…");
      setWaiting("The media connection was interrupted. Waiting for the publisher…");
      if (!disconnectedTimer) {
        disconnectedTimer = setTimeout(() => {
          disconnectedTimer = null;
          if (peer && peer.connectionState === "disconnected") {
            resetPeer();
            scheduleReconnect();
          }
        }, 4000);
      }
    } else if (peer.connectionState === "failed") {
      clearTimeout(disconnectedTimer);
      disconnectedTimer = null;
      setStatus("Reconnecting…");
      setWaiting("Connection failed. Reconnecting automatically…");
      resetPeer();
      scheduleReconnect();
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
          send("set_mode", { mode: currentStreamMode });
          setStatus(payload.status === "live" ? "Waiting for video…" : "Waiting for publisher…");
          setWaiting(payload.status === "live" ? "The publisher is online. Waiting for video…" : "The publisher has not started yet.");
          break;
        case "offer":
          await handleOffer(payload, currentSocket);
          break;
        case "ice":
          await addRemoteCandidate(payload.candidate ?? null, currentSocket);
          break;
        case "control_state":
          setControlAllowed(Boolean(payload.allow_control));
          break;
        case "set_mode_result":
          if (!payload.applied) setStatus("Unable to change stream mode");
          break;
        case "set_viewport_result":
          if (!payload.applied) {
            setStatus("Mobile viewport request was rejected");
          } else if (!payload.native_viewer_queued) {
            setStatus("Viewer resize command unavailable · using cropped stream");
          } else if (payload.width && payload.height) {
            const isLand = payload.width > payload.height;
            setStatus(isLand ? `PC 横屏截屏 (${payload.width}×${payload.height})` : `PC 竖屏截屏 (${payload.width}×${payload.height})`, "live");
          }
          break;
        case "control_event": {
          const eventType = payload.event_type;
          const data = payload.data || {};
          if (eventType === "chat_event" || eventType === "chat") {
            appendChatMessage(data.sender_name || data.sender || "Nearby", data.text || "");
          } else if (eventType === "pick_result") {
            showPickMenu(data);
          } else if (eventType === "friends_list") {
            renderFriendsList(data.friends || []);
          } else if (eventType === "im_message") {
            appendChatMessage("[私聊] " + (data.sender_name || "Friend"), data.text || "");
          } else if (eventType === "world_state") {
            if (typeof data.sitting === "boolean") {
              document.body.classList.toggle("avatar-sitting", data.sitting);
              if (data.sitting) stopMove(true);
            }
            if (typeof data.mouselook === "boolean") {
              const label = data.mouselook ? "第三人称" : "第一人称";
              if (viewToggleButton) viewToggleButton.textContent = label;
              if (sitViewToggleButton) sitViewToggleButton.textContent = label;
            }
          } else if (eventType === "media_capabilities") {
            const hasTwoWayAudio = data.audio_downlink === true && data.audio_uplink === true;
            audioUplinkAvailable = data.audio_uplink === true;
            if (!audioUplinkAvailable) stopMicrophone();
            if (voiceModeButton) {
              voiceModeButton.disabled = !hasTwoWayAudio;
              voiceModeButton.title = hasTwoWayAudio
                ? "Keep audio and pause live video"
                : "Voice only requires desktop audio and a configured microphone return path";
            }
            if (!hasTwoWayAudio && currentStreamMode === "voice_only") {
              setStreamMode("video");
            }
            updateMicrophoneButton();
          }
          break;
        }
        case "publisher_left":
          closePeer();
          setStatus("Publisher reconnecting…");
          setWaiting("The desktop publisher disconnected. Waiting for it to reconnect…");
          break;
        case "publisher_joined":
          closePeer();
          sendViewport();
          send("set_mode", { mode: currentStreamMode });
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
    closePeer();
    setControlAllowed(false);
    if (event.code === 4401 || event.code === 4404 || event.code === 4410) {
      if (readRoomCode()) {
        setStatus("Reconnecting");
        setWaiting("PC 串流已重启，正在自动重连…");
        clearTimeout(roomRetryTimer);
        roomRetryTimer = setTimeout(() => {
          if (!terminal) start().catch(() => {});
        }, 2500);
        return;
      }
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

let roomRetryTimer = null;
let roomPassword = "";

function showPasswordPrompt(message = "") {
  waiting.classList.remove("visible");
  errorBox.classList.remove("visible");
  if (pwError) {
    pwError.textContent = message;
    pwError.hidden = !message;
  }
  if (pwOverlay) pwOverlay.classList.add("visible");
  if (pwInput) setTimeout(() => pwInput.focus(), 60);
}

function hidePasswordPrompt() {
  if (pwOverlay) pwOverlay.classList.remove("visible");
}

if (pwForm) {
  pwForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const entered = String(pwInput?.value || "").trim();
    if (entered.length < 4) {
      showPasswordPrompt("密码至少需要 4 位");
      return;
    }
    roomPassword = entered;
    // User just tapped "连接直播" — unlock audio playback on mobile browsers right away.
    video.muted = false;
    video.volume = 1.0;
    if (remoteAudio) {
      remoteAudio.muted = false;
      remoteAudio.volume = 1.0;
    }
    audioButton.textContent = "Mute";
    hidePasswordPrompt();
    start().catch((error) => fail(error?.message || "Unable to start the stream."));
  });
}

async function start() {
  const oneTimeTicket = readTicket();
  const roomCode = oneTimeTicket ? null : readRoomCode();
  const credentialToken = oneTimeTicket || roomCode;
  const isPermanentRoom = Boolean(roomCode);
  if (
    !credentialToken ||
    (!isPermanentRoom && !/^svt_[A-Za-z0-9_-]{8,160}$/.test(credentialToken))
  ) {
    fail("This link is missing its viewing ticket or permanent room code.");
    return;
  }
  hidePasswordPrompt();
  setWaiting(isPermanentRoom ? "Connecting to your PC stream…" : "Redeeming your one-time viewing ticket…");
  const fetchInit = {
    method: "POST",
    headers: { "Accept": "application/json", ...(roomPassword ? { "Content-Type": "application/json" } : {}) },
    ...(roomPassword ? { body: JSON.stringify({ password: roomPassword }) } : {}),
    cache: "no-store",
    credentials: "omit",
    redirect: "error"
  };
  const response = await fetch(apiOrigin + "/api/v1/stream/tickets/" + encodeURIComponent(credentialToken) + "/redeem", fetchInit);
  if (!response.ok) {
    if (isPermanentRoom && response.status === 401) {
      const hadPw = Boolean(roomPassword);
      roomPassword = "";
      showPasswordPrompt(hadPw ? "密码不正确，请重新输入 PC 端设定的密码" : "");
      return;
    }
    if (isPermanentRoom && (response.status === 404 || response.status === 410)) {
      setStatus("Waiting for PC");
      setWaiting("PC stream is offline. Waiting for Sidecar to start…");
      clearTimeout(roomRetryTimer);
      roomRetryTimer = setTimeout(() => {
        if (!terminal) start().catch(() => {});
      }, 5000);
      return;
    }
    if (response.status === 404 || response.status === 410) throw new Error("This viewing link is invalid, expired, or already used.");
    throw new Error("Unable to redeem the viewing ticket (HTTP " + response.status + ").");
  }
  clearTimeout(roomRetryTimer);
  const data = await response.json();
  if (!data || typeof data.session_id !== "string" || typeof data.view_credential !== "string" ||
      typeof data.signaling_url !== "string" || !Array.isArray(data.ice_servers)) {
    throw new Error("The Cloud API returned an invalid stream credential response.");
  }
  sessionId = data.session_id;
  viewCredential = data.view_credential;
  signalingUrl = trustedSignalingUrl(data.signaling_url);
  iceServers = data.ice_servers.length > 0
    ? data.ice_servers
    : [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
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

if (videoModeButton) videoModeButton.addEventListener("click", () => setStreamMode("video"));
if (voiceModeButton) voiceModeButton.addEventListener("click", () => setStreamMode("voice_only"));
if (textModeButton) textModeButton.addEventListener("click", () => setStreamMode("text_only"));
if (chatToggleButton) chatToggleButton.addEventListener("click", () => {
  if (!chatPanel) return;
  const opening = chatPanel.hidden;
  chatPanel.hidden = !opening;
  chatToggleButton.setAttribute("aria-pressed", String(opening));
  if (opening && chatInput) chatInput.focus();
});
if (chatForm) chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = String(chatInput?.value || "").trim();
  if (!message || message.length > 1024) return;
  const sent = activeChatTarget
    ? sendChat({ channel: "im", target_id: activeChatTarget.id, text: message })
    : sendChat({ channel: "local", target_id: "", text: message });
  if (sent) {
    appendChatMessage(activeChatTarget ? ("我 -> " + activeChatTarget.name) : "我", message, true);
    chatInput.value = "";
  }
});
if (tabNearbyButton) tabNearbyButton.addEventListener("click", () => {
  activeChatTarget = null;
  if (chatTargetEl) chatTargetEl.textContent = "附近聊天 (Nearby)";
  if (chatInput) chatInput.placeholder = "发消息到附近聊天…";
  if (friendsListEl) friendsListEl.hidden = true;
  if (chatMessages) chatMessages.hidden = false;
  tabNearbyButton.setAttribute("aria-pressed", "true");
  if (tabFriendsButton) tabFriendsButton.setAttribute("aria-pressed", "false");
});
if (tabFriendsButton) tabFriendsButton.addEventListener("click", () => {
  if (friendsListEl) friendsListEl.hidden = false;
  if (chatMessages) chatMessages.hidden = true;
  if (chatTargetEl) chatTargetEl.textContent = "好友列表 (Friends)";
  tabFriendsButton.setAttribute("aria-pressed", "true");
  if (tabNearbyButton) tabNearbyButton.setAttribute("aria-pressed", "false");
  sendControl("request_friends", {});
});
if (pickClose) pickClose.addEventListener("click", hidePickMenu);
if (pickActions) pickActions.addEventListener("click", (event) => {
  const btn = event.target?.closest?.("button[data-action]");
  if (!btn || !activePickObjectId) return;
  const action = btn.dataset.action;
  if (action === "pay") {
    const ok = window.confirm("确认在 Second Life 中打开该物体的付款/Pay 操作？");
    if (!ok) return;
  }
  sendControl("object_action", { object_id: activePickObjectId, action });
  hidePickMenu();
});
const toggleCameraView = () => {
  sendControl("camera", { delta_yaw: 0, delta_pitch: 0, delta_zoom: 0, toggle_mouselook: true });
};
if (viewToggleButton) viewToggleButton.addEventListener("click", toggleCameraView);
if (sitViewToggleButton) sitViewToggleButton.addEventListener("click", toggleCameraView);
if (sitStandUpButton) sitStandUpButton.addEventListener("click", () => {
  moveFly = false;
  if (flyButton) flyButton.setAttribute("aria-pressed", "false");
  sendControl("move", { x: 0, y: 0, run: false, fly: false, stand_up: true });
});

function syncKeyboardViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const vvHeight = Math.max(240, Math.round(vv.height));
  const kbInset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
  const kbOpen = kbInset > 80 || (document.activeElement === chatInput && window.innerHeight - vv.height > 80);
  document.documentElement.style.setProperty("--vv-height", `${vvHeight}px`);
  document.documentElement.style.setProperty("--kb-inset", `${kbInset}px`);
  document.body.classList.toggle("keyboard-open", kbOpen);
  if (kbOpen && chatMessages) {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncKeyboardViewport, { passive: true });
  window.visualViewport.addEventListener("scroll", syncKeyboardViewport, { passive: true });
}
if (chatInput) {
  chatInput.addEventListener("focus", () => {
    syncKeyboardViewport();
    setTimeout(() => {
      syncKeyboardViewport();
      try { chatInput.scrollIntoView({ block: "nearest" }); } catch {}
    }, 250);
  });
  chatInput.addEventListener("blur", () => {
    setTimeout(syncKeyboardViewport, 120);
  });
}

async function lockPortraitOrientation() {
  try {
    if (screen.orientation && typeof screen.orientation.lock === "function") {
      try {
        await screen.orientation.lock("portrait-primary");
      } catch {
        await screen.orientation.lock("portrait");
      }
    }
  } catch {
    // Some browsers (e.g. iOS Safari / desktop) do not allow orientation locking.
  }
}

function unlockOrientation() {
  try {
    if (screen.orientation && typeof screen.orientation.unlock === "function") {
      screen.orientation.unlock();
    }
  } catch {}
}

if (fullscreenToggleButton) fullscreenToggleButton.addEventListener("click", async () => {
  try {
    if (!document.fullscreenElement) {
      try {
        await document.documentElement.requestFullscreen({ navigationUI: "hide" });
      } catch {
        await document.documentElement.requestFullscreen();
      }
      await lockPortraitOrientation();
      fullscreenToggleButton.textContent = "退出全屏";
    } else {
      unlockOrientation();
      await document.exitFullscreen();
      fullscreenToggleButton.textContent = "全屏";
    }
  } catch {
    setStatus("当前浏览器不支持全屏 API");
  }
});
document.addEventListener("fullscreenchange", () => {
  const isFs = Boolean(document.fullscreenElement);
  if (isFs) {
    lockPortraitOrientation();
  } else {
    unlockOrientation();
  }
  if (fullscreenToggleButton) {
    fullscreenToggleButton.textContent = isFs ? "退出全屏" : "全屏";
  }
  scheduleViewportUpdate();
});
window.addEventListener("resize", scheduleViewportUpdate, { passive: true });
window.addEventListener("orientationchange", scheduleViewportUpdate, { passive: true });

if (microphoneButton) microphoneButton.addEventListener("click", enableMicrophone);
if (chatMicButton) chatMicButton.addEventListener("click", handleChatMicClick);

audioButton.addEventListener("click", async () => {
  video.muted = !video.muted;
  video.volume = 1.0;
  audioButton.textContent = video.muted ? "Unmute" : "Mute";
  if (remoteAudio) {
    remoteAudio.muted = video.muted;
    remoteAudio.volume = 1.0;
  }
  if (!video.muted) {
    try { await video.play(); } catch { playButton.classList.add("visible"); }
    if (remoteAudio && remoteAudio.srcObject) {
      try { await remoteAudio.play(); } catch {}
    }
  }
});
playButton.addEventListener("click", async () => {
  try {
    await video.play();
    if (remoteAudio && remoteAudio.srcObject && !video.muted) {
      remoteAudio.play().catch(() => {});
    }
    playButton.classList.remove("visible");
  } catch {
    setStatus("Tap play to start");
  }
});
window.addEventListener("pagehide", () => {
  terminal = true;
  clearInterval(heartbeatTimer);
  clearTimeout(reconnectTimer);
  clearTimeout(roomRetryTimer);
  closePeer();
  unfreezeFrame();
  clearTimeout(viewportTimer);
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "page_hidden");
});

start().catch((error) => fail(error?.message || "Unable to start the stream."));
