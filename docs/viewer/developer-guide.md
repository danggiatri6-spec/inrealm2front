# InRealm2 Web Scene Viewer Developer Guide

## 1. Architecture & Trust Boundary

The InRealm2 Web Scene Viewer (`web/viewer/index.html`) is a standalone, read-only WebGL client built on Three.js. It is intentionally separated from the Cloud API (`inrealm2-cloud`) and contains zero backend logic or privileged credentials.

### Security Controls Enforced in Client

1. **Origin Pinning**: Reads the Cloud API origin from `<meta name="inrealm-cloud-api-base">`, `window.INREALM_CONFIG.apiBaseUrl`, or `?api=` (development override) and normalizes to a bare `scheme://host[:port]` origin.
2. **Single-Use Ticket Redemption**: Extracts the opaque preview ticket from `/preview/{ticket}` or `?ticket={ticket}` and redeems `GET /api/v1/preview/{ticket}` once with `cache: "no-store"`, `redirect: "error"`, and `credentials: "omit"`.
3. **Asset Delivery Grant Validation**: Every returned asset entry is validated before download:
   - `url` origin must exactly match the configured Cloud API origin;
   - `url` pathname must begin with `/api/v1/delivery/assets/`;
   - Embedded credentials, query strings, fragments, and HTTP redirects are rejected.
4. **Cryptographic Integrity Check**: Raw asset bytes are hashed in-browser via Web Crypto (`crypto.subtle.digest("SHA-256", buffer)`) and verified against `assets[].sha256` before constructing `Blob` URLs or passing buffers to `GLTFLoader`.
5. **No Code Execution**: Only static glTF 2.0 (`.glb`/`.gltf` with embedded data URIs) and equirectangular environment images are rendered; embedded scripts or external URLs are never executed.

## 2. Camera Controls & Keyboard Shortcuts

- **Orbit**: Left-click + drag (or one-finger drag on touch devices)
- **Pan**: Right-click + drag (or two-finger drag)
- **Zoom**: Scroll wheel (or pinch)
- **Reset Camera**: Press `R` or click the **Reset View** button in the HUD

## 3. Running Locally & CI Verification

```bash
# Start local static server on port 3000
python3 scripts/serve_local.py 3000

# Run contract and security self-tests
python3 -m unittest discover -s tests -v
```
