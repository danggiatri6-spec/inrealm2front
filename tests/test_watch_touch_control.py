"""Mobile touch controls on /watch: DOM wiring and pure input math in Node."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _node_bin() -> str:
    found = shutil.which("node")
    if found:
        return found
    fallback = Path("/opt/nodejs/22/bin/node")
    return str(fallback) if fallback.is_file() else "node"


class WatchTouchControlTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.html = (ROOT / "web" / "watch" / "index.html").read_text(encoding="utf-8")

    def test_touch_controls_only_shown_with_server_allow_control(self) -> None:
        self.assertIn('id="touchControls" hidden', self.html)
        self.assertIn('setControlAllowed(payload.allow_control === true);', self.html)
        self.assertIn('allowControl: body.allow_control === true', self.html)
        self.assertIn('if (!state.controlAllowed || state.terminal) { return false; }', self.html)
        # Stored session without a server hello_ok must not enable touch controls.
        self.assertIn('setControlAllowed(false);', self.html)
        self.assertNotIn('allowControl: state.controlAllowed', self.html)

    def test_control_messages_and_release_paths_wired(self) -> None:
        self.assertIn('type: "control", payload: { command: command, args: args, seq: state.controlSeq }', self.html)
        self.assertIn('sendControl("tap_pick", { u: uv.u, v: uv.v });', self.html)
        self.assertIn('sendControl("object_action", { object_id: state.lastPicked.object_id, action: "touch" })', self.html)
        self.assertIn('sendControl("object_action", { object_id: state.lastPicked.object_id, action: "sit" })', self.html)
        self.assertNotIn('"action": "pay"', self.html)
        self.assertIn('window.addEventListener("pagehide", function () { releaseStick(); });', self.html)
        self.assertIn('resetTouchInputs();', self.html)
        self.assertIn('case "control_state":', self.html)
        self.assertIn('case "control_event":', self.html)
        self.assertIn('"control_disabled"', self.html)
        self.assertIn('"control_rate_limited"', self.html)

    def test_pure_input_functions_in_node(self) -> None:
        funcs = []
        for name in ("clampNumber", "normalizeStick", "videoContentUV", "isTapGesture", "cameraDeltaFromDrag"):
            match = re.search(r"    function " + name + r"\(.*?(?=\n    function |\n\n    function )", self.html, re.S)
            self.assertIsNotNone(match, f"Could not extract {name}")
            funcs.append(match.group(0).strip())
        script = "\n".join(funcs) + """
const results = {
  center_deadzone: normalizeStick(2, 2, 60),
  full_up: normalizeStick(0, -60, 60),
  full_right: normalizeStick(60, 0, 60),
  clamp_beyond_ring: normalizeStick(200, -200, 60),
  // Portrait screen 400x800 with 16:9 video: content is 400x225 centered (top=287.5).
  uv_center: videoContentUV(400, 800, 1280, 720, 200, 400),
  uv_top_left_of_video: videoContentUV(400, 800, 1280, 720, 0, 287.5),
  uv_letterbox_top: videoContentUV(400, 800, 1280, 720, 200, 100),
  uv_letterbox_bottom: videoContentUV(400, 800, 1280, 720, 200, 700),
  uv_landscape_pillarbox: videoContentUV(900, 400, 1280, 720, 50, 200),
  tap_short: isTapGesture(100, 100, 1000, 105, 104, 1200),
  drag_not_tap: isTapGesture(100, 100, 1000, 140, 100, 1200),
  long_press_not_tap: isTapGesture(100, 100, 1000, 101, 101, 1400),
  drag_camera: cameraDeltaFromDrag(200, -100),
};
console.log(JSON.stringify(results));
"""
        out = subprocess.check_output([_node_bin(), "-e", script], text=True)
        r = json.loads(out)
        self.assertEqual(r["center_deadzone"], {"x": 0, "y": 0})
        self.assertEqual(r["full_up"], {"x": 0, "y": 1})
        self.assertEqual(r["full_right"], {"x": 1, "y": 0})
        # Diagonal push beyond radius is normalized to unit length <= 1.
        c = r["clamp_beyond_ring"]
        self.assertAlmostEqual(c["x"], 0.707, places=2)
        self.assertAlmostEqual(c["y"], 0.707, places=2)
        self.assertEqual(r["uv_center"], {"u": 0.5, "v": 0.5})
        self.assertEqual(r["uv_top_left_of_video"], {"u": 0.0, "v": 0.0})
        self.assertIsNone(r["uv_letterbox_top"])
        self.assertIsNone(r["uv_letterbox_bottom"])
        self.assertIsNone(r["uv_landscape_pillarbox"])
        self.assertTrue(r["tap_short"])
        self.assertFalse(r["drag_not_tap"])
        self.assertFalse(r["long_press_not_tap"])
        self.assertEqual(r["drag_camera"], {"delta_yaw": 0.8, "delta_pitch": -0.4, "delta_zoom": 0, "toggle_mouselook": False})


if __name__ == "__main__":
    unittest.main()
