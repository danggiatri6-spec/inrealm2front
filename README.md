# InRealm2 Scene Viewer (Client)

Read-only WebGL Scene Viewer for InRealm2 Scene Pack v1 compositions (360-degree equirectangular environment + static glTF 2.0 models).

## Security & Platform Compliance

- **Read-only presentation**: Renders equirectangular environments and static `.glb`/`.gltf` assets using Three.js with orbit, pan, and zoom controls (`R` key or HUD button resets view).
- **No script execution**: Does not execute embedded scripts, custom shaders, or external runtime code.
- **Strict origin & URL validation**: Only fetches assets from the configured Cloud API origin (`inrealm-cloud-api-base`) under `/api/v1/delivery/assets/{grant}`, rejecting embedded credentials, query strings, fragments, and HTTP redirects.
- **Cryptographic integrity verification**: Downloads asset bytes with `cache: "no-store"` and verifies the SHA-256 digest via Web Crypto API (`crypto.subtle.digest`) before decoding textures or models.
- **Zero privileged credentials**: Never stores or transmits Owner, Provisioning, Gateway, or SL Viewer identity-signing secrets.
- **Separate native Viewer identity flow**: SL-linked Inventory and parcel-instance APIs are consumed by the native InRealm Viewer. This read-only web preview never receives SL identity headers or viewer secrets.

## Repository Layout

- `web/viewer/index.html`: Hardened Three.js WebGL Scene Viewer
- `web/config.js`: Trusted Cloud API origin configuration (`INREALM_CONFIG.apiBaseUrl`)
- `web/vercel.json` & `web/_redirects`: Static hosting URL rewrite rules (`/preview/:ticket` -> `/viewer/index.html`)
- `schemas/scene-pack-v1.schema.json`: Public Scene Pack v1 JSON Schema
- `docs/contracts/`: Public HTTP API v1 and Scene Pack v1 contracts
- `docs/viewer/developer-guide.md`: Viewer architecture, security controls, and controls reference
- `examples/scene-pack-v1/manifest.json`: Sample Scene Pack v1 manifest
- `scripts/serve_local.py`: Zero-dependency local static server (default port `3000`)
- `tests/test_viewer_contract.py`: Automated security & contract verification suite

## Local Preview & Tests

```bash
python3 -m unittest discover -s tests -v
python3 scripts/serve_local.py 3000
```

Open `http://127.0.0.1:3000/viewer/?ticket=<ticket>` or `http://127.0.0.1:3000/preview/<ticket>`.
