"""Security and contract checks for the Mobile Web Stream watch page."""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class MobileWatchContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.watch_path = ROOT / "web" / "watch" / "index.html"
        cls.watch_html = cls.watch_path.read_text(encoding="utf-8")

    def test_watch_page_exists_and_loads_shared_origin_config(self) -> None:
        self.assertTrue(self.watch_path.is_file())
        self.assertIn('name="inrealm-cloud-api-base"', self.watch_html)
        self.assertIn('name="referrer" content="no-referrer"', self.watch_html)
        self.assertIn('src="../config.js"', self.watch_html)

    def test_watch_page_contains_no_long_lived_or_viewer_credentials(self) -> None:
        forbidden = (
            "X-API-Key",
            "X-InRealm-Gateway",
            "X-InRealm-Provisioning-Key",
            "X-InRealm-Stream-Publisher",
            "X-InRealm-SL-Avatar-UUID",
            "X-InRealm-SL-Signature",
            "X-InRealm-SL-Nonce",
            "INREALM_VIEWER_SECRET",
            "INREALM_PROVISIONING_KEY",
            "INREALM_STREAM_ICE_SERVERS",
            "dev-owner-key-change-me",
            "spt_",
            "sst_",
            "localStorage",
            "document.cookie",
        )
        for token in forbidden:
            self.assertNotIn(token, self.watch_html, f"Forbidden token {token!r} in watch page")

    def test_ticket_is_read_only_from_fragment_and_removed_from_address_bar(self) -> None:
        self.assertIn("window.location.hash", self.watch_html)
        self.assertIn("readTicketFromFragment", self.watch_html)
        self.assertIn("window.history.replaceState", self.watch_html)
        # Ticket never comes from the query string; location.search is only kept
        # verbatim by replaceState while stripping the fragment after redeem.
        self.assertNotIn("URLSearchParams", self.watch_html)
        self.assertEqual(self.watch_html.count("location.search"), 1)
        self.assertIn('window.location.pathname + window.location.search', self.watch_html)

    def test_redeem_request_is_credential_free_cors_safe(self) -> None:
        self.assertIn('"/api/v1/stream/tickets/" + encodeURIComponent(ticket) + "/redeem"', self.watch_html)
        self.assertIn("credentials: \"omit\"", self.watch_html)
        self.assertIn('cache: "no-store"', self.watch_html)
        self.assertIn('redirect: "error"', self.watch_html)

    def test_uses_standard_browser_webrtc_receive_only_flow(self) -> None:
        for expected in (
            "new RTCPeerConnection",
            "pc.ontrack",
            "pc.onicecandidate",
            "pc.createAnswer",
            "pc.setRemoteDescription",
            "pc.addIceCandidate",
            "pc.setLocalDescription",
            "pc.localDescription.sdp",
            'role: "watcher"',
            "sendFrame({ type: \"answer\"",
            "sendFrame({ type: \"ice\"",
        ):
            self.assertIn(expected, self.watch_html, f"Missing WebRTC receive step: {expected}")
        # Watchers are receive-only: the page never captures local media.
        for forbidden in ("getUserMedia", "getDisplayMedia", "createOffer", "addTrack", "addTransceiver"):
            self.assertNotIn(forbidden, self.watch_html, f"Watch page must stay receive-only: {forbidden}")
        # The envelope version is pinned and no secrets are put into the URL.
        self.assertIn("ENVELOPE_VERSION = 1", self.watch_html)

    def test_mobile_playback_controls_and_reconnect(self) -> None:
        for expected in (
            "playsinline",
            "muted",
            "el.video.muted = !el.video.muted",
            "el.video.srcObject === stream",
            "requestFullscreen",
            'screen.orientation.lock("landscape")',
            "RECONNECT_DELAYS_MS",
            "scheduleReconnect",
            "sessionStorage",
            "TERMINAL_CLOSE_CODES",
            "4401:",
            "4410:",
            '"publisher_left"',
            '"publisher_joined"',
            '"viewers_revoked"',
            '"session_ended"',
            "ping",
            "pong",
        ):
            self.assertIn(expected, self.watch_html, f"Missing watch-page behaviour: {expected}")
        # Terminal states clear the stored credential and never auto-retry.
        self.assertIn("terminalStop", self.watch_html)
        self.assertIn("clearStoredSession", self.watch_html)
        # Plain ws:// is rejected on HTTPS pages.
        self.assertIn('window.location.protocol === "https:" && parsed.protocol !== "wss:"', self.watch_html)

    def test_gateway_contract_documented_in_frontend_repo(self) -> None:
        contract = (ROOT / "docs" / "contracts" / "mobile-web-stream-gateway-v1.md").read_text(encoding="utf-8")
        self.assertIn("/api/v1/stream/tickets/{ticket}/redeem", contract)
        self.assertIn("WS /api/v1/stream/sessions/{session_id}/signal", contract)
        self.assertIn("4409", contract)
        self.assertIn("INREALM_STREAM_ICE_SERVERS", contract)


if __name__ == "__main__":
    unittest.main()