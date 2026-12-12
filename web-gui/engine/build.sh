#!/usr/bin/env bash
# Reproducible Stage 1A build driver for KiCad 10.0.8 WebAssembly + Embind Bridge v1 (GPLv3+).
set -euo pipefail

KICAD_VERSION="${KICAD_VERSION:-10.0.8}"
KICAD_SOURCE_DIR="${KICAD_SOURCE_DIR:-/sources/kicad-${KICAD_VERSION}}"
WX_WASM_SOURCE_DIR="${WX_WASM_SOURCE_DIR:-/sources/wxwidgets-wasm}"
BUILD_DIR="${BUILD_DIR:-/workspace/build-wasm}"
SYSROOT="${SYSROOT:-${BUILD_DIR}/sysroot}"
DIST_DIR="${DIST_DIR:-/workspace/dist}"
JOBS="${JOBS:-$(nproc)}"

mkdir -p "${BUILD_DIR}" "${SYSROOT}" "${DIST_DIR}"

echo "[kicad-web-engine] Target: KiCad ${KICAD_VERSION} + Embind Bridge v1"
echo "[kicad-web-engine] Jobs: ${JOBS}, Build: ${BUILD_DIR}, Dist: ${DIST_DIR}"

if [[ ! -d "${KICAD_SOURCE_DIR}" ]]; then
  echo "ERROR: KiCad ${KICAD_VERSION} source tree not mounted at ${KICAD_SOURCE_DIR}." >&2
  echo "Mount your unpacked KiCad ${KICAD_VERSION} tree (with Emscripten port patches) to /sources/kicad-${KICAD_VERSION}." >&2
  exit 2
fi

if [[ "${BRIDGE_ONLY:-0}" == "1" ]]; then
  echo "[kicad-web-engine] Compiling standalone Embind Bridge v1 sanity object with em++"
  emcmake cmake -S /workspace/bridge -B "${BUILD_DIR}/bridge-check" -G Ninja \
    -DKICAD_SOURCE_DIR="${KICAD_SOURCE_DIR}" \
    -DKICAD_WEB_BUILD_WITH_KICAD=OFF
  cmake --build "${BUILD_DIR}/bridge-check" -j "${JOBS}"
  echo "[kicad-web-engine] Bridge Emscripten compilation succeeded."
  exit 0
fi

if [[ ! -d "${WX_WASM_SOURCE_DIR}" ]]; then
  echo "ERROR: Open-source wxWidgets-WASM port source tree not mounted at ${WX_WASM_SOURCE_DIR}." >&2
  echo "See web-gui/engine/README.md for Stage 1A source checkout & build steps." >&2
  exit 2
fi

echo "[kicad-web-engine] Step 1/3: Building wxWidgets-WASM into ${SYSROOT}"
emcmake cmake -S "${WX_WASM_SOURCE_DIR}" -B "${BUILD_DIR}/wx" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="${SYSROOT}" \
  -DwxBUILD_SHARED=OFF \
  -DwxUSE_OPENGL=ON
cmake --build "${BUILD_DIR}/wx" -j "${JOBS}"
cmake --install "${BUILD_DIR}/wx"

echo "[kicad-web-engine] Step 2/3: Configuring KiCad ${KICAD_VERSION} + Embind Bridge v1"
emcmake cmake -S "${KICAD_SOURCE_DIR}" -B "${BUILD_DIR}/kicad" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_PREFIX_PATH="${SYSROOT}" \
  -DKICAD_SCRIPTING_WXPYTHON=OFF \
  -DKICAD_USE_EGL=ON \
  -DKICAD_SPICE=OFF \
  -DKICAD_IPC_API=OFF \
  -DKICAD_BUILD_QA_TESTS=OFF \
  -DKICAD_WEB_BRIDGE_DIR=/workspace/bridge

echo "[kicad-web-engine] Step 3/3: Compiling kicad_engine.js + kicad_engine.wasm"
cmake --build "${BUILD_DIR}/kicad" -j "${JOBS}"

for artifact in kicad_engine.js kicad_engine.wasm wx.js wx-dom.js; do
  if [[ -f "${BUILD_DIR}/kicad/${artifact}" ]]; then
    cp -f "${BUILD_DIR}/kicad/${artifact}" "${DIST_DIR}/${artifact}"
  fi
done

echo "[kicad-web-engine] Build complete. Artifacts in ${DIST_DIR}:"
ls -lh "${DIST_DIR}"
