import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")

_NODE_HARNESS = r"""
const fs = require('fs');
const [, configPath, href, metaContent, injected] = process.argv;
const url = new URL(href);
global.window = {
  location: { protocol: url.protocol, hostname: url.hostname, origin: url.origin, search: url.search, pathname: url.pathname },
};
if (injected) window.INREALM_CONFIG = { apiBaseUrl: injected };
global.document = {
  querySelector: () => ({ getAttribute: () => metaContent }),
};
eval(fs.readFileSync(configPath, 'utf8'));
process.stdout.write(window.INREALM_CONFIG.apiBaseUrl);
"""


def resolve_api_base(href: str, meta: str = "", injected: str = "") -> str:
    result = subprocess.run(
        [NODE, "-e", _NODE_HARNESS, str(ROOT / "web" / "config.js"), href, meta, injected],
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    return result.stdout.strip()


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


    def test_pages_load_config_by_absolute_path_and_default_meta_is_empty(self) -> None:
        for page in ("viewer", "owner"):
            html = (ROOT / "web" / page / "index.html").read_text(encoding="utf-8")
            self.assertIn('<script src="/config.js"></script>', html)
            self.assertNotIn('src="../config.js"', html)
            self.assertIn('<meta name="inrealm-cloud-api-base" content="" />', html)


@unittest.skipUnless(NODE, "node is required to execute web/config.js")
class ConfigJsResolutionTests(unittest.TestCase):
    PROD = "https://viewer.inrealm.cc"

    def test_production_origin_defaults_to_same_origin_on_preview_path(self) -> None:
        self.assertEqual(resolve_api_base(f"{self.PROD}/preview/tkt_test"), self.PROD)

    def test_production_origin_defaults_to_same_origin_on_viewer_path(self) -> None:
        self.assertEqual(resolve_api_base(f"{self.PROD}/viewer/?ticket=tkt_test"), self.PROD)

    def test_local_hosts_keep_local_cloud_api(self) -> None:
        for href in ("http://127.0.0.1:3000/viewer/", "http://localhost:3000/preview/t", "http://[::1]:3000/"):
            self.assertEqual(resolve_api_base(href), "http://127.0.0.1:8000", href)

    def test_file_protocol_keeps_local_cloud_api(self) -> None:
        self.assertEqual(resolve_api_base("file:///C:/web/viewer/index.html"), "http://127.0.0.1:8000")

    def test_query_api_override_is_ignored(self) -> None:
        self.assertEqual(resolve_api_base(f"{self.PROD}/preview/t?api=https://evil.example"), self.PROD)

    def test_injected_and_meta_priority(self) -> None:
        base = f"{self.PROD}/preview/t"
        self.assertEqual(
            resolve_api_base(base, meta="https://m.example.com", injected="https://i.example.com"),
            "https://i.example.com",
        )
        self.assertEqual(resolve_api_base(base, meta="https://m.example.com"), "https://m.example.com")

    def test_invalid_overrides_fall_back_to_automatic_default(self) -> None:
        base = f"{self.PROD}/preview/t"
        for bad in (
            "https://user:pass@evil.example",
            "https://evil.example/path",
            "https://evil.example?x=1",
            "https://evil.example/#frag",
            "javascript:alert(1)",
            "not a url",
        ):
            self.assertEqual(resolve_api_base(base, meta=bad), self.PROD, bad)
            self.assertEqual(resolve_api_base(base, injected=bad), self.PROD, bad)


if __name__ == "__main__":
    unittest.main()
