# KiCad 10.0.8 WebAssembly Engine & Embind Bridge v1 (Stage 1)

This directory contains the GPLv3+ C++ **Embind Bridge v1** and reproducible Emscripten/Docker build pipeline that replaces `MockEngineAdapter` with the real KiCad 10.0.8 engine (GAL WebGL2 renderer, real copper polygon fills, real footprints, PNS interactive router, `PROPERTY_MANAGER`, `APPEARANCE_CONTROLS`, `TOOL_MANAGER`, `SCH_COMMIT` / `BOARD_COMMIT`, and native ERC/DRC).

## Architecture

- [`bridge/kicad_web_bridge.h`](bridge/kicad_web_bridge.h) & [`bridge/kicad_web_bridge.cpp`](bridge/kicad_web_bridge.cpp): C++20 implementation of `KiCadBridgeV1`, matching `WasmBridgeModule` in `packages/engine-wasm/src/wasm-bridge.ts` 1:1.
- Native wxWidgets chrome (`wxMenuBar`, docked `wxAuiManager` panes) is disabled immediately via `setChromeVisible(false)` so only the central GAL WebGL2 canvas renders inside `apps/web/public/engine-host.html`.
- Push listeners (`PROPERTY_MANAGER::RegisterListener`, sheet transitions) invoke `setEventHandler(eventName, payloadJson)` directly in JavaScript — eliminating 400 ms polling.
- Zero external CDN dependencies: all runtime artifacts (`kicad_engine.js`, `kicad_engine.wasm`, `wx.js`, `wx-dom.js`) are compiled from source and placed into `apps/web/public/engine/`.

## Quick Verification of Bridge Compilation

Verify the C++20 bridge against Emscripten SDK using your local KiCad 10.0.8 tree:

```bash
docker build -t kicad-web-engine-toolchain web-gui/engine
docker run --rm \
  -e BRIDGE_ONLY=1 \
  -v "$PWD/kicad-src-arch:/sources/kicad-10.0.8:ro" \
  kicad-web-engine-toolchain
```

## Full Stage 1A Build (KiCad 10.0.8 + wxWidgets-WASM)

1. Prepare the two open-source C++ source trees (GPLv3+ / wxWindows):
   - `/sources/kicad-10.0.8`: KiCad 10.0.8 with Emscripten/WebGL2 porting commits + desired non-UI patches from `patches/kicad-10.0.8/`.
   - `/sources/wxwidgets-wasm`: Open-source Emscripten/DOM port of wxWidgets.
2. Run the full build (requires ~12 cores / 16+ GiB RAM; ~45–90 min cold build, ~5–10 min incremental):
   ```bash
   docker run --rm \
     -v /path/to/kicad-10.0.8:/sources/kicad-10.0.8:ro \
     -v /path/to/wxwidgets-wasm:/sources/wxwidgets-wasm:ro \
     -v "$PWD/web-gui/apps/web/public/engine:/workspace/dist" \
     kicad-web-engine-toolchain
   ```
3. Rebuild `web-gui/apps/web/Dockerfile` — `apps/web/src/App.tsx` automatically detects `/engine/kicad_engine.js` and activates `WasmEngineAdapter` (you can also force modes via `?engine=wasm` or `?engine=mock`).
