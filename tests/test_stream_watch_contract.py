import pathlib
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]


class MobileStreamWatchPageContractTests(unittest.TestCase):
    def test_watch_page_is_present_and_uses_fragment_ticket(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('src="../config.js"', html)
        self.assertIn('content="https://inrealm2-api.onrender.com"', html)
        self.assertNotIn('content="http://127.0.0.1:8000"', html)
        self.assertIn('new URLSearchParams(location.hash.slice(1))', script)
        self.assertIn('params.get("t")', script)
        self.assertIn('history.replaceState', script)

    def test_watch_page_supports_frozen_frame_voice_and_text_modes(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        for button_id in ("videoMode", "voiceMode", "textMode"):
            self.assertIn(f'id="{button_id}"', html)
        self.assertIn('id="voiceMode" type="button" aria-pressed="false" disabled', html)
        self.assertIn('send("set_mode", { mode })', script)
        self.assertIn('eventType === "media_capabilities"', script)
        self.assertIn('voiceModeButton.disabled = !hasTwoWayAudio', script)
        self.assertIn('case "set_mode_result"', script)
        self.assertIn('case "set_viewport_result"', script)
        self.assertIn('Viewer resize command unavailable', script)
        self.assertIn("canvas.toDataURL", script)
        self.assertIn('image.className = "freeze-frame"', script)
        self.assertIn("function waitForFreshVideoFrame()", script)
        self.assertIn("video.requestVideoFrameCallback", script)
        self.assertIn('if (currentStreamMode === "video") unfreezeFrame()', script)
        self.assertIn('mode === "voice_only"', script)
        self.assertIn('mode === "text_only"', script)

    def test_text_mode_exposes_nearby_chat_and_uses_safe_text_rendering(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="chatPanel"', html)
        self.assertIn('id="chatForm"', html)
        self.assertIn('id="chatInput"', html)
        self.assertIn('sendChat({ channel: "local"', script)
        self.assertIn('case "control_event"', script)
        self.assertIn("body.textContent = message", script)
        self.assertNotIn("innerHTML", script)

    def test_watch_page_reports_real_mobile_viewport_and_orientation_changes(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('send("set_viewport", { width, height })', script)
        self.assertIn('1280 / Math.max(width, height)', script)
        self.assertIn('height = Math.max(180, Math.floor(height * scale / 2) * 2)', script)
        self.assertIn('window.addEventListener("orientationchange"', script)
        self.assertIn('window.addEventListener("resize"', script)
        self.assertIn("window.devicePixelRatio", script)

    def test_watch_page_redeems_ticket_and_never_uses_privileged_owner_key(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn("/api/v1/stream/tickets/", script)
        self.assertIn("/redeem", script)
        self.assertIn('credentials: "omit"', script)
        self.assertNotIn("localStorage", script)
        self.assertNotIn("X-API-Key", script)
        self.assertNotIn("X-InRealm-Stream-Publisher", script)

    def test_signaling_origin_is_pinned_and_media_tracks_are_negotiated(self):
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

    def test_phone_microphone_is_explicit_opt_in_and_voice_requires_two_way_audio(self):
        html = (ROOT / "web/watch/index.html").read_text(encoding="utf-8")
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        self.assertIn('id="microphone" type="button" disabled', html)
        self.assertIn('microphoneButton.addEventListener("click", enableMicrophone)', script)
        mic_start = script.index("async function enableMicrophone()")
        mic_end = script.index("\nfunction closePeer()", mic_start)
        mic_handler = script[mic_start:mic_end]
        self.assertIn('navigator.mediaDevices.getUserMedia({ audio: true, video: false })', mic_handler)
        self.assertIn("await requestedSender.replaceTrack(track)", mic_handler)
        self.assertIn("function stopMicrophone()", script)
        self.assertIn("function updateMicrophoneButton()", script)
        self.assertIn('data.audio_downlink === true && data.audio_uplink === true', script)
        self.assertIn('if (mode === "voice_only" && voiceModeButton?.disabled) return;', script)
        self.assertIn('if (mode !== "voice_only") stopMicrophone();', script)
        self.assertEqual(script.count("enableMicrophone()"), 1)
        self.assertIn('microphoneButton.addEventListener("click", enableMicrophone)', script)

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

    def test_terminal_signaling_shutdown_and_stale_socket_guards(self):
        script = (ROOT / "web/watch/watch.js").read_text(encoding="utf-8")
        shutdown_start = script.index("function shutdownRealtime()")
        shutdown_end = script.index("\n}", shutdown_start) + 2
        shutdown = script[shutdown_start:shutdown_end]
        self.assertIn("clearInterval(heartbeatTimer)", shutdown)
        self.assertIn("clearTimeout(reconnectTimer)", shutdown)
        self.assertIn("closePeer()", shutdown)
        self.assertIn("setControlAllowed(false)", shutdown)
        self.assertIn('case "viewers_revoked":\n          terminal = true;\n          shutdownRealtime();', script)
        self.assertIn('case "session_ended":\n          terminal = true;\n          shutdownRealtime();', script)
        self.assertIn("const currentSocket = socket;", script)
        self.assertIn("if (socket !== currentSocket) return;", script)
        self.assertIn("async function handleOffer(payload, expectedSocket = socket)", script)
        self.assertIn("if (socket !== expectedSocket || peer !== pc) return;", script)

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
