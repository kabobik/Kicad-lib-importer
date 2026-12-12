# KiCad Web GUI (`web-gui/`)

An open-source, **GPLv3+**-licensed web GUI for KiCad built with **React + TypeScript + Vite + Zustand** behind a clean, engine-agnostic `EngineAdapter` contract.

It runs **completely standalone** in any modern browser (File System Access API, ZIP/folder import, built-in demo projects, interactive mock engine across schematic, PCB, symbol, and footprint editors, and local/SQLite library tables) and can optionally integrate with an external host via runtime `host.json` configuration without bundling host-specific branding or credentials into the standalone build.

---

## Architecture

The workspace is structured as an acyclic monorepo (`npm` workspaces under `packages/*` and `apps/*`):

```text
web-gui/
├── package.json                  # npm workspaces root ("typecheck", "test", "build")
├── tsconfig.base.json            # Strict TypeScript 5 config & @kicad-web-gui/* path mappings
├── LICENSE                       # GNU General Public License v3 (GPLv3+)
├── NOTICE                        # Third-party attributions
├── packages/
│   ├── protocol/                 # @kicad-web-gui/protocol — pure TS contracts (0 runtime deps)
│   ├── core/                     # @kicad-web-gui/core — ProjectVFS, .kicad_pro 3-way JSON merge, stores, i18n, host-config
│   ├── engine-wasm/              # @kicad-web-gui/engine-wasm — Interactive MockEngineAdapter (4 editors) + WasmEngineBridge interface
│   ├── providers/                # @kicad-web-gui/providers — FS Access, ZIP/Folder, NewProject, Demo, Libraries, optional host-eda-core
│   └── ui/                       # @kicad-web-gui/ui — Dark workbench design system & interactive panels
├── apps/
│   └── web/                      # @kicad-web-gui/web — Standalone Vite app, public/host.json ({}), nginx.conf, Dockerfile
└── tests/                        # Vitest unit/contract tests & Python static/contract verifier
```

### Package Dependency DAG

- `@kicad-web-gui/protocol` → *(no internal dependencies)*
- `@kicad-web-gui/core` → `protocol`
- `@kicad-web-gui/engine-wasm` → `protocol`
- `@kicad-web-gui/providers` → `protocol`, `core`
- `@kicad-web-gui/ui` → `protocol`, `core`
- `@kicad-web-gui/web` → `protocol`, `core`, `engine-wasm`, `providers`, `ui`

UI and core layers never import engine internals, `fflate`, or host-specific integration code directly; all editor operations go through `EngineAdapter`, and all storage/library/host integrations go through `WorkspaceProvider` and `LibraryProvider`.

---

## Development & Verification

### Node.js / npm commands

From the repository root (`--prefix web-gui`) or inside `web-gui/`:

```bash
npm --prefix web-gui install
npm --prefix web-gui run typecheck
npm --prefix web-gui test
npm --prefix web-gui run build
```

For local interactive development:

```bash
npm --prefix web-gui --workspace=@kicad-web-gui/web run dev
```

### Static & Contract Verification (Python)

A dependency-free static and contract verification suite can be run with Python 3:

```bash
python3 web-gui/tests/verify_web_gui.py
```

---

## Production Static Deployment (`nginx`, No Node.js in Runtime)

The production container (`apps/web/Dockerfile`) uses a two-stage build:

1. **Builder stage (`node:22-alpine`)**: Installs workspace dependencies and runs `npm run build` to produce static assets in `apps/web/dist`.
2. **Runtime stage (`nginxinc/nginx-unprivileged:stable-alpine`)**: Serves `/srv/editor` on port `8080` with **no Node.js** in the runtime image.

Build and run the container from `web-gui/`:

```bash
docker build -f apps/web/Dockerfile -t kicad-web-gui web-gui
docker run --rm -p 8080:8080 kicad-web-gui
```

The bundled `apps/web/nginx.conf` configures:

- Cross-origin isolation headers (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`).
- `gzip` compression and long-lived immutable caching for `/assets/`, with `Cache-Control: no-cache` for `/index.html` and `/host.json`.
- A `/healthz` endpoint returning `200 ok`.
- Relative Vite base (`./`) so the static bundle works both at `/` and under a subpath (e.g., `/kicad/editor/`).

---

## Runtime Host Configuration (`host.json`)

By default, `apps/web/public/host.json` is `{}` so the application boots in pure standalone mode with zero external network assumptions.

An embedding reverse proxy or static mount can override `host.json` at deploy time using `HostConfig`:

```json
{
  "appName": "KiCad",
  "edaCore": {
    "catalog": "/api/workspaces",
    "files": "/api/workspaces/0/files",
    "raw": "/api/workspaces/0/raw",
    "viewer": "/api/workspaces/0/viewer",
    "libraryQuery": "/api/libraries/query"
  }
}
```

Security rules enforced by `loadHostConfig()`:

- Endpoint strings must be same-origin relative paths starting with a single `/` (protocol-relative `//...` and cross-origin URLs are rejected).
- Path templates (`files`, `raw`, and optional `viewer`) must include the `/0/` workspace ID placeholder.
- Host workspace and library providers are only instantiated when `hostConfig.edaCore` is explicitly configured.

---

## License

`web-gui/` is licensed under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`). See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
