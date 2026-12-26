import pathlib
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]


class MobileStreamWatchPageContractTests(unittest.TestCase):
    def test_watch_page_is_present_and_uses_fragment_ticket(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('src="../config.js"', html)
        self.assertIn('new URLSearchParams(location.hash.slice(1))', script)
        self.assertIn('params.get("t")', script)
        self.assertIn('history.replaceState', script)

    def test_watch_page_redeems_ticket_and_never_uses_privileged_owner_key(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn("/api/v1/stream/tickets/", script)
        self.assertIn("/redeem", script)
        self.assertIn('credentials: "omit"', script)
        self.assertNotIn("localStorage", script)
        self.assertNotIn("X-API-Key", script)
        self.assertNotIn("X-InRealm-Stream-Publisher", script)

    def test_signaling_origin_is_pinned_and_uplink_is_negotiated_only_on_audio_mline(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn("trustedSignalingUrl", script)
        self.assertIn("new RTCPeerConnection({ iceServers })", script)
        self.assertIn('peer.addTransceiver("video", { direction: "recvonly" })', script)
        self.assertIn('peer.addTransceiver("audio", { direction: "sendrecv" })', script)
        self.assertIn('send("hello", { role: "watcher", credential: viewCredential })', script)
        self.assertIn('send("answer"', script)
        self.assertIn('send("ice"', script)

    def test_remote_audio_and_video_tracks_share_one_media_stream(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn("let remoteMediaStream = null", script)
        self.assertIn("const stream = event.streams?.[0] || remoteMediaStream || new MediaStream()", script)
        self.assertIn("if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track)", script)
        self.assertIn("video.srcObject = stream", script)

    def test_mobile_controls_are_opt_in_and_use_allowlisted_commands(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="touchControls"', html)
        self.assertIn('id="joystick"', html)
        self.assertIn('id="run"', html)
        self.assertIn('id="fly"', html)
        self.assertIn('setControlAllowed(Boolean(data.allow_control))', script)
        self.assertIn('case "control_state"', script)
        self.assertIn('sendControl("move"', script)
        self.assertIn('sendControl("camera"', script)
        self.assertIn('sendControl("tap_pick"', script)
        self.assertIn("function videoPoint(event)", script)
        self.assertIn('stopMove(true)', script)
        self.assertIn('control-enabled', script)

    def test_watch_page_has_local_frozen_frame_and_three_media_modes(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="frozenFrame"', html)
        self.assertIn('id="modeVideo"', html)
        self.assertIn('id="modeVoice"', html)
        self.assertIn('id="modeText"', html)
        self.assertIn("function captureFrozenFrame()", script)
        self.assertIn('canvas.toDataURL("image/jpeg"', script)
        self.assertIn('send("set_mode", { mode })', script)
        self.assertIn('waitForFreshVideoFrame()', script)

    def test_watch_page_sends_even_mobile_viewport_after_orientation_changes(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn("function currentViewport()", script)
        self.assertIn("width & ~1", script)
        self.assertIn("height & ~1", script)
        self.assertIn('send("set_viewport", viewport)', script)
        self.assertIn('window.addEventListener("orientationchange"', script)
        self.assertIn("Math.max(180, Math.min(1920, Math.floor(rect.height)))", script)
        self.assertIn('window.addEventListener("resize"', script)
        self.assertIn("new ResizeObserver(scheduleViewportUpdate)", script)
        self.assertIn("stageObserver.observe(stage)", script)

    def test_text_only_mode_exposes_chat_and_routes_messages(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="chatPanel"', html)
        self.assertIn('id="chatForm"', html)
        self.assertIn('id="chatInput"', html)
        self.assertIn('chatPanel.classList.toggle("visible", mode === "text_only")', script)
        self.assertIn('sendChatControl({ channel: "local", target_id: "", text })', script)
        chat_sender = script[script.index("function sendChatControl"):script.index("function setControlAllowed")]
        self.assertNotIn("controlAllowed", chat_sender)
        self.assertIn('payload.event_type === "chat_event"', script)
        self.assertIn("function appendChatMessage(message)", script)
        self.assertIn("body.textContent = message.text", script)
        # The submit handler must be installed once at module initialization,
        # not from updateModeButtons() (which runs only on mode changes).
        update_start = script.index("function updateModeButtons()")
        update_end = script.index("\n}", update_start) + 2
        update_block = script[update_start:update_end]
        self.assertNotIn("chatForm.addEventListener", update_block)
        self.assertIn('\nif (chatForm) {\n  chatForm.addEventListener("submit"', script)

    def test_voice_only_mode_requires_publisher_audio_capability(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="modeVoice" disabled', html)
        self.assertIn('payload.event_type === "media_capabilities"', script)
        self.assertIn('payload.data.audio_downlink === true && payload.data.audio_uplink === true', script)
        self.assertIn('audioUplinkAvailable = payload.data.audio_uplink === true', script)
        self.assertIn('modeButtons.voice_only.disabled = !voiceAvailable', script)
        self.assertIn('if (modeButtons.voice_only) modeButtons.voice_only.disabled = true', script)
        self.assertIn('modeButtons[mode]?.disabled', script)
        close_peer = script[script.index("function closePeer()"):script.index("async function ensurePeer()")]
        self.assertIn("audioUplinkAvailable = false", close_peer)
        self.assertIn("modeButtons.voice_only.disabled = true", close_peer)
        self.assertIn("Two-way voice requires desktop audio and a configured microphone return path", script)

    def test_phone_microphone_is_explicitly_opt_in_and_stopped_outside_voice_mode(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="microphone" type="button" disabled', html)
        self.assertIn('microphoneButton?.addEventListener("click"', script)
        self.assertIn('navigator.mediaDevices.getUserMedia({ audio: true, video: false })', script)
        self.assertIn("await audioSender.replaceTrack(track)", script)
        self.assertIn("function stopMicrophone()", script)
        self.assertIn("let microphoneRequest = 0", script)
        self.assertIn("requestId !== microphoneRequest || streamMode !== \"voice_only\"", script)
        self.assertIn("microphonePending = true", script)
        stop_body = script[script.index("function stopMicrophone()"):script.index("function updateMicrophoneButton")]
        self.assertNotIn("microphonePending = false", stop_body)
        self.assertIn("microphonePending = false", script[script.index("} finally {", script.index("async function enableMicrophone")):])
        self.assertIn('if (mode !== "voice_only") stopMicrophone()', script)
        self.assertNotIn("getUserMedia({ audio: true", script[:script.index('microphoneButton?.addEventListener("click"')])

    def test_signaling_reconnect_discards_stale_peer_and_resets_viewport_cache(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        close_start = script.index("socket.onclose = (event) =>")
        close_end = script.index("\n  socket.onerror", close_start)
        close_handler = script[close_start:close_end]
        self.assertIn("closePeer()", close_handler)
        self.assertIn("setControlAllowed(false)", close_handler)
        self.assertIn('lastViewportKey = ""', close_handler)
        self.assertLess(close_handler.index("closePeer()"), close_handler.index("scheduleReconnect()"))

    def test_stale_signaling_socket_callbacks_cannot_mutate_current_peer(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn("const currentSocket = socket;", script)
        self.assertIn("if (socket !== currentSocket) return;", script)
        self.assertIn("async function handleOffer(payload, expectedSocket = socket)", script)
        self.assertIn("async function addRemoteCandidate(candidate, expectedSocket = socket)", script)
        self.assertIn("if (socket !== expectedSocket || peer !== pc) return;", script)
        self.assertIn("} catch (error) {\n      if (socket !== currentSocket) return;", script)
        close_start = script.index("currentSocket.onclose = (event) =>")
        close_end = script.index("\n  currentSocket.onerror", close_start)
        self.assertIn("if (socket !== currentSocket) return;", script[close_start:close_end])

    def test_terminal_signaling_shutdown_stops_media_and_timers(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        shutdown_start = script.index("function shutdownRealtime()")
        shutdown_end = script.index("\n}", shutdown_start) + 2
        shutdown = script[shutdown_start:shutdown_end]
        self.assertIn("clearInterval(heartbeatTimer)", shutdown)
        self.assertIn("clearTimeout(viewportTimer)", shutdown)
        self.assertIn("clearTimeout(reconnectTimer)", shutdown)
        self.assertIn("closePeer()", shutdown)
        self.assertIn("setControlAllowed(false)", shutdown)
        self.assertIn('case "viewers_revoked":\n          terminal = true;\n          shutdownRealtime();', script)
        self.assertIn('case "session_ended":\n          terminal = true;\n          shutdownRealtime();', script)
        close_start = script.index("socket.onclose = (event) =>")
        close_end = script.index("\n  socket.onerror", close_start)
        close_handler = script[close_start:close_end]
        self.assertIn("if (terminal) {\n      shutdownRealtime();\n      return;", close_handler)

    def test_owner_console_has_separate_platform_region_owner_grant_workflow(self):
        html = (ROOT / "web/owner/index.html").read_text(encoding="utf-8")
        self.assertIn('data-page="region-owners"', html)
        self.assertIn('id="regionOwnerProvisioningKey"', html)
        self.assertIn("X-InRealm-Provisioning-Key", html)
        self.assertIn("/api/v1/admin/owners/region-owner-grants", html)
        self.assertIn("function createRegionOwnerGrant()", html)
        self.assertIn("function revokeRegionOwnerGrant()", html)
        self.assertIn("exact SL Region name/corner", html)
        self.assertIn("does not use the regular Owner API key", html)

    def test_owner_console_manages_scene_specific_avatar_grants(self):
        html = (ROOT / "web/owner/index.html").read_text(encoding="utf-8")
        self.assertIn('data-page="scene-avatar-grants"', html)
        self.assertIn('id="sceneAvatarGrantScene"', html)
        self.assertIn('id="sceneAvatarGrantUuid"', html)
        self.assertIn('id="sceneAvatarGrantRows"', html)
        self.assertIn("/avatar-grants/", html)
        self.assertIn("function loadSceneAvatarGrants()", html)
        self.assertIn("function grantSceneAvatarAccess()", html)
        self.assertIn("function revokeSceneAvatarAccess(sceneId, avatarUuid)", html)
        self.assertIn("One Avatar may be granted access to multiple scenes", html)

    def test_waiting_overlay_is_hidden_after_media_connects(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn(".overlay {", html)
        self.assertIn("display:none", html)
        self.assertIn(".overlay.visible { display:grid; }", html)
        self.assertIn('waiting.classList.remove("visible")', script)
        self.assertIn('waiting.classList.add("visible")', script)


if __name__ == "__main__":
    unittest.main()
