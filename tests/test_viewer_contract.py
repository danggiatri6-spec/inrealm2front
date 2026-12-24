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
            "page-parcel-access",
        ):
            self.assertIn(section_id, owner_html)

    def test_gateway_heartbeat_polling_sends_owner_authentication(self) -> None:
        owner_html = (ROOT / "web" / "owner" / "index.html").read_text(encoding="utf-8")
        self.assertIn(
            "api('/api/v1/gateways/status?threshold_seconds=15', { headers: authHeaders(false) })",
            owner_html,
        )

    def test_sl_inventory_contract_is_documented_without_web_credentials(self) -> None:
        contract = (ROOT / "docs" / "contracts" / "http-api-v1.md").read_text(encoding="utf-8")
        for endpoint in (
            "/api/v1/inrealm/guest-orders",
            "/api/v1/inrealm/guest-purchase",
            "/api/v1/inrealm/sl-claim",
            "/api/v1/inrealm/inventory",
            "/api/v1/inrealm/parcels/{parcelUuid}/instances",
        ):
            self.assertIn(endpoint, contract)
        self.assertIn("INREALM_VIEWER_SECRET", contract)
        self.assertIn("INREALM_CHECKOUT_SECRET", contract)
        self.assertIn("INREALM_ASSET_ALLOWED_HOSTS", contract)
        self.assertIn("/api/v1/inrealm/owner/parcels/{parcelUuid}/access", contract)
        self.assertIn("Missing ACLs deny rez/copy/transform/delete by default", contract)
        self.assertIn("application-level grant registry", contract)
        viewer_html = (ROOT / "web" / "viewer" / "index.html").read_text(encoding="utf-8")
        self.assertNotIn("X-InRealm-SL-Avatar-UUID", viewer_html)
        self.assertNotIn("checkout_signature", viewer_html)

    def test_example_manifest_matches_schema_basics(self) -> None:
        schema = json.loads((ROOT / "schemas" / "scene-pack-v1.schema.json").read_text(encoding="utf-8"))
        manifest = json.loads((ROOT / "examples" / "scene-pack-v1" / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["properties"]["format"]["const"], manifest["format"])
        self.assertEqual(schema["properties"]["formatVersion"]["const"], manifest["formatVersion"])


if __name__ == "__main__":
    unittest.main()
