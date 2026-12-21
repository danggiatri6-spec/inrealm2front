import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class FrontendContractAndSecurityTests(unittest.TestCase):
    def test_no_backend_files_present(self) -> None:
        self.assertFalse((ROOT / "backend").exists())
        self.assertFalse((ROOT / "alembic").exists())

    def test_no_hardcoded_credentials_in_web_files(self) -> None:
        forbidden = (
            "dev-owner-key-change-me",
            "X-InRealm-Provisioning-Key",
            "INREALM_PROVISIONING_KEY",
            "INREALM_DATABASE_URL",
        )
        for path in (ROOT / "web").rglob("*"):
            if path.is_file():
                text = path.read_text(encoding="utf-8")
                for token in forbidden:
                    self.assertNotIn(token, text, f"Forbidden secret {token} found in {path}")

    def test_public_viewer_isolates_owner_and_gateway_headers(self) -> None:
        viewer_html = (ROOT / "web" / "viewer" / "index.html").read_text(encoding="utf-8")
        for forbidden_in_viewer in ("X-API-Key", "X-InRealm-Gateway", "X-InRealm-Provisioning-Key", "X-InRealm-SL-Avatar-UUID", "X-InRealm-SL-Signature", "INREALM_VIEWER_SECRET"):
            self.assertNotIn(forbidden_in_viewer, viewer_html)
        self.assertIn('name="inrealm-cloud-api-base"', viewer_html)
        self.assertIn('name="referrer" content="no-referrer"', viewer_html)
        self.assertIn("crypto.subtle.digest('SHA-256'", viewer_html)
        self.assertIn("cache: 'no-store'", viewer_html)
        self.assertIn("redirect: 'error'", viewer_html)
        self.assertIn("credentials: 'omit'", viewer_html)
        self.assertIn("parsed.origin !== CLOUD_ORIGIN", viewer_html)

    def test_owner_console_has_all_required_sections(self) -> None:
        owner_html = (ROOT / "web" / "owner" / "index.html").read_text(encoding="utf-8")
        for section_id in (
            "page-dashboard",
            "page-scenes",
            "page-assets",
            "page-publishing",
            "page-gateways",
            "page-deployments",
        ):
            self.assertIn(section_id, owner_html)

    def test_example_manifest_matches_schema_basics(self) -> None:
        schema = json.loads((ROOT / "schemas" / "scene-pack-v1.schema.json").read_text(encoding="utf-8"))
        manifest = json.loads((ROOT / "examples" / "scene-pack-v1" / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["properties"]["format"]["const"], manifest["format"])
        self.assertEqual(schema["properties"]["formatVersion"]["const"], manifest["formatVersion"])


if __name__ == "__main__":
    unittest.main()
