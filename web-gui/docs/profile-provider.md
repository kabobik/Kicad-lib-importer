# User Profile & Project Local State (`ProfileProvider`)

`web-gui/` separates user-level editor preferences (`UserProfileV1`) and per-project working state (`.kicad_prl`) from version-controlled KiCad design files (`.kicad_pro`). This guide documents the 3-tier settings architecture, the `UserProfileV1` JSON schema, `host.json` configuration, and the REST API contract for external host backends.

In standalone deployments, `apps/web/public/host.json` remains `{}` and preferences are stored locally in the browser via `IndexedDbProfileProvider` (with an optional user-selected folder via `LocalDirProfileProvider`). When an external host configures `profile.endpoint` in `host.json`, `web-gui/` switches to `HttpProfileProvider` without baking host-specific routes, credentials, or branding into the standalone bundle.

---

## 1. 3-Tier Settings Architecture

| Tier | Format / Type | Scope & Ownership | Storage / Lifecycle |
| --- | --- | --- | --- |
| **1. Project Design Settings** | `.kicad_pro`, `.kicad_dru`, `.kicad_wks` | Shared project design rules, netclasses, board stackup/setup, and page layout. | Stored in `ProjectVFS` and saved with the project files. Protected by 3-way JSON merge; never stored in `UserProfileV1`. |
| **2. User Global Profile** | `UserProfileV1` (JSON) | Cross-project user preferences: per-editor grids, units, cursor style, display toggles, input/zoom/pan behavior, routing options, color theme, hotkeys, and UI locale/layout. | Stored via `ProfileProvider` (`IndexedDbProfileProvider`, `LocalDirProfileProvider`, or `HttpProfileProvider`). Translated into KiCad 10 `MEMFS` `CONFIG_DIR` (`kicad_common.json`, `eeschema.json`, `pcbnew.json`, `symbol_editor.json`, `fpedit.json`) before WASM boot and updated live via `kicadWebApplyProfile`. |
| **3. Project Local State** | `.kicad_prl` (JSON) | Ephemeral per-user, per-project working state (open sheets/views, active layer visibility, local KiCad view state). | Cached per `projectKey` via `ProfileProvider.loadProjectLocalState` / `saveProjectLocalState`. If a project has no `.kicad_prl`, cached state is staged transiently (never dirtying `ProjectVFS`); if a project already includes `.kicad_prl`, it is preserved. |

### Why OS Paths and wxWidgets Window Geometry Are Excluded

When importing desktop KiCad 10 settings (`~/.config/kicad/10.0/`) via `importKiCadDesktopProfile(...)`, local OS paths and native desktop window geometry are **strictly excluded** and logged in `ProfileImportReport.skippedItems`:

- **Window & docking geometry** (`aui`, `aui_panels`, `window.pos_x`, `window.pos_y`, `window.size_x`, `window.size_y`, `window.maximized`): Native wxWidgets screen coordinates and AUI dock layouts conflict with the responsive web workbench layout and multi-device viewports.
- **OS-specific paths & desktop tools** (`system.last_*_dir`, `system.working_dir`, `system.text_editor`, `system.file_explorer`, `system.pdf_viewer_name`, `system.file_history`): Local filesystem paths do not exist inside the sandboxed WASM `MEMFS` environment and should not be synced to remote hosts.
- **Startup prompts** (`do_not_show_again`): Managed explicitly by the web host config mapper when initializing `MEMFS` `CONFIG_DIR`.

---

## 2. `UserProfileV1` JSON Schema & Field Reference

### Top-Level Object (`UserProfileV1`)

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `schemaVersion` | `1` (literal) | Yes | Profile schema version. Unknown versions trigger safe normalization back to defaults. |
| `updatedAt` | `string` (ISO-8601) | Yes | Timestamp of last profile mutation (e.g. `"2026-12-13T09:00:00.000Z"`). |
| `editors` | `{ sch, pcb, sym, fp }` | Yes | Per-editor `EditorProfileSettings` for Schematic (`sch`), PCB (`pcb`), Symbol Editor (`sym`), and Footprint Editor (`fp`). |
| `input` | `InputProfileSettings` | Yes | Global zoom and pan behavior across editors. |
| `routing` | `RoutingProfileSettings` | Yes | Interactive router (`PNS`) and magnetic snap preferences. |
| `appearance` | `AppearanceProfileSettings` | Yes | Global theme identifier, high-contrast dimming factor, and optional color overrides. |
| `hotkeys` | `Record<string, string>` | Yes | Map of KiCad/web action IDs to key-binding strings. |
| `ui` | `UiProfileSettings` | Yes | Web workbench UI preferences (`locale`, `layout`, `libraryColumns`). |

### `EditorProfileSettings` (`editors.sch | pcb | sym | fp`)

| Field | Type | Applies To | Description & Constraints |
| --- | --- | --- | --- |
| `grid.visible` | `boolean` | All | Whether the editor grid is visible. |
| `grid.stepMm` | `number` | All | Active grid step in millimeters. Clamped to `[0.001, 254]`. Defaults: `1.27` (`sch`/`sym`), `0.5` (`pcb`/`fp`). |
| `grid.presetsMm` | `number[]` | All | Positive finite grid preset steps in millimeters (deduplicated and sorted ascending). |
| `grid.style` | `'dots' \| 'lines' \| 'small_crosses'` | All | Grid rendering style. Default: `'dots'`. |
| `grid.minSpacingPx` | `number` | All | Minimum screen spacing in pixels before hiding grid ticks. Clamped to `[2, 200]`. Default: `10`. |
| `grid.overridesEnabled` | `boolean` | All | Enable context-dependent grid overrides. Default: `true`. |
| `units` | `'mm' \| 'mil' \| 'in'` | All | Display units for coordinates and dimensions. Default: `'mm'`. |
| `cursorStyle` | `'small_cross' \| 'full_cross'` | All | Crosshair cursor style. Default: `'small_cross'`. |
| `trackFill` | `boolean` (optional) | `pcb`, `fp` | Fill copper tracks instead of outline mode. |
| `viaFill` | `boolean` (optional) | `pcb`, `fp` | Fill vias instead of outline mode. |
| `padFill` | `boolean` (optional) | `pcb`, `fp` | Fill pads instead of outline mode. |
| `padNumbers` | `boolean` (optional) | `pcb`, `fp` | Show pad number labels. |
| `padClearance` | `boolean` (optional) | `pcb`, `fp` | Show pad clearance outlines. |
| `ratsnestGlobal` | `boolean` (optional) | `pcb`, `fp` | Show global ratsnest airwires. |
| `ratsnestFootprint` | `boolean` (optional) | `pcb`, `fp` | Show ratsnest when moving footprints. |
| `showPageBorders` | `boolean` (optional) | `pcb`, `fp` | Display drawing sheet borders. |
| `showHiddenPins` | `boolean` (optional) | `sch`, `sym` | Display hidden pins on symbols. |
| `showHiddenFields` | `boolean` (optional) | `sch`, `sym` | Display hidden symbol fields. |
| `showDirectiveLabels` | `boolean` (optional) | `sch`, `sym` | Display directive/rule area labels. |
| `showErcErrors` | `boolean` (optional) | `sch`, `sym` | Display ERC error markers. |
| `showErcWarnings` | `boolean` (optional) | `sch`, `sym` | Display ERC warning markers. |
| `showErcExclusions` | `boolean` (optional) | `sch`, `sym` | Display excluded ERC markers. |
| `showPinElectricalType` | `boolean` (optional) | `sch`, `sym` | Display pin electrical type indicators in symbol editor. |

### `InputProfileSettings`, `RoutingProfileSettings`, `AppearanceProfileSettings`, `UiProfileSettings`

- **`input`**:
  - `centerOnZoom` (`boolean`): Center viewport on cursor during scroll zoom.
  - `zoomAcceleration` (`boolean`): Enable scroll-wheel zoom acceleration.
  - `reverseScrollZoom` (`boolean`): Invert scroll-wheel zoom direction.
  - `autoPan` (`boolean`): Pan automatically when dragging near viewport edges.
  - `horizontalPan` (`boolean`): Enable horizontal scroll panning.
  - `reverseScrollPanH` (`boolean`): Invert horizontal scroll pan direction.
- **`routing`**:
  - `mode` (`'highlight' \| 'shove' \| 'walkaround'`): Interactive router collision mode. Default: `'walkaround'`.
  - `magneticPads` (`'off' \| 'routing' \| 'always'`): Snap cursor to pad centers. Default: `'routing'`.
  - `magneticTracks` (`'off' \| 'routing' \| 'always'`): Snap cursor to track centers. Default: `'routing'`.
  - `showClearance` (`'off' \| 'routing' \| 'always'`): Show live track clearance outlines. Default: `'routing'`.
- **`appearance`**:
  - `colorTheme` (`string`): KiCad color theme name (default: `'_builtin_default'`).
  - `hicontrastDimmingFactor` (`number`): Dimming factor for inactive layers/items, clamped to `[0.05, 0.95]` (default: `0.45`).
  - `customColors` (`Record<string, string>`, optional): Color overrides keyed by KiCad color token.
- **`hotkeys`**: `Record<string, string>` — Action-to-shortcut map (default: `{}`).
- **`ui`**:
  - `locale` (`'en' \| 'ru'`, optional): Workbench UI language.
  - `layout` (`{ leftOpen?: boolean; rightOpen?: boolean; leftWidth?: number; rightWidth?: number }`, optional): Side-dock visibility and widths.
  - `libraryColumns` (`Record<string, boolean>`, optional): Visible columns in the Library browser.

### Concrete `UserProfileV1` Example

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-13T09:00:00.000Z",
  "editors": {
    "sch": {
      "grid": {
        "visible": true,
        "stepMm": 1.27,
        "presetsMm": [0.254, 0.508, 1.27, 2.54, 5.08],
        "style": "dots",
        "minSpacingPx": 10,
        "overridesEnabled": true
      },
      "units": "mm",
      "cursorStyle": "small_cross",
      "showHiddenPins": false,
      "showHiddenFields": false,
      "showDirectiveLabels": true,
      "showErcErrors": true,
      "showErcWarnings": true,
      "showErcExclusions": false,
      "showPinElectricalType": true
    },
    "pcb": {
      "grid": {
        "visible": true,
        "stepMm": 0.5,
        "presetsMm": [0.05, 0.1, 0.25, 0.5, 1.0, 1.27, 2.54],
        "style": "dots",
        "minSpacingPx": 10,
        "overridesEnabled": true
      },
      "units": "mm",
      "cursorStyle": "small_cross",
      "trackFill": true,
      "viaFill": true,
      "padFill": true,
      "padNumbers": true,
      "padClearance": true,
      "ratsnestGlobal": true,
      "ratsnestFootprint": true,
      "showPageBorders": true
    },
    "sym": {
      "grid": {
        "visible": true,
        "stepMm": 1.27,
        "presetsMm": [0.254, 0.508, 1.27, 2.54, 5.08],
        "style": "dots",
        "minSpacingPx": 10,
        "overridesEnabled": true
      },
      "units": "mm",
      "cursorStyle": "small_cross",
      "showHiddenPins": false,
      "showHiddenFields": false,
      "showDirectiveLabels": true,
      "showErcErrors": true,
      "showErcWarnings": true,
      "showErcExclusions": false,
      "showPinElectricalType": true
    },
    "fp": {
      "grid": {
        "visible": true,
        "stepMm": 0.5,
        "presetsMm": [0.05, 0.1, 0.25, 0.5, 1.0, 1.27, 2.54],
        "style": "dots",
        "minSpacingPx": 10,
        "overridesEnabled": true
      },
      "units": "mm",
      "cursorStyle": "small_cross",
      "trackFill": true,
      "viaFill": true,
      "padFill": true,
      "padNumbers": true,
      "padClearance": true,
      "ratsnestGlobal": true,
      "ratsnestFootprint": true,
      "showPageBorders": true
    }
  },
  "input": {
    "centerOnZoom": true,
    "zoomAcceleration": false,
    "reverseScrollZoom": false,
    "autoPan": false,
    "horizontalPan": true,
    "reverseScrollPanH": false
  },
  "routing": {
    "mode": "walkaround",
    "magneticPads": "routing",
    "magneticTracks": "routing",
    "showClearance": "routing"
  },
  "appearance": {
    "colorTheme": "_builtin_default",
    "hicontrastDimmingFactor": 0.45
  },
  "hotkeys": {},
  "ui": {
    "locale": "en"
  }
}
```

---

## 3. Host Configuration (`host.json`)

In standalone builds, `apps/web/public/host.json` **must remain `{}`**. When `profile` is absent, `web-gui/` initializes `IndexedDbProfileProvider` (`kicad-web-gui-profile` IndexedDB database) and performs zero external network requests for settings.

To connect an external backend at deployment time, serve or mount a `host.json` containing the optional `profile` block:

```json
{
  "profile": {
    "endpoint": "/api/v1/kicad-profile",
    "headers": {
      "X-Workspace-Client": "kicad-web-gui"
    },
    "withCredentials": true
  }
}
```

### `HostProfileConfig` Validation Rules

`validateHostConfig()` enforces the following rules on `host.json`:

- `profile` (optional): When omitted or `null`, `IndexedDbProfileProvider` is used. When provided, must be a plain JSON object.
- `profile.endpoint` (required if `profile` is set): Must be either a same-origin relative path starting with a single `/` (rejects `//...`) or an `http://` / `https://` URL. Protocols such as `javascript:`, `data:`, `file:`, and empty strings are rejected with `HostConfigError`. Trailing slashes are trimmed automatically.
- `profile.headers` (optional): Plain object with string keys and string values. Any key or value containing `\r` or `\n` is rejected to prevent header injection.
- `profile.withCredentials` (optional): Boolean. Maps to Fetch `credentials: 'include'` when `true`, or `'same-origin'` when `false`/omitted.

---

## 4. REST API Contract for External Hosts

When `host.json` defines `profile.endpoint`, `HttpProfileProvider` communicates with the backend using `fetch` with these transport guarantees:

- **Timeouts & Cancellation**: Every request uses a `10000 ms` default timeout (`timeoutMs`) composed with any caller-provided `AbortSignal`.
- **No Silent Redirects**: All requests pass `redirect: 'manual'`. HTTP `3xx` or `opaqueredirect` responses are treated as authentication/transport errors rather than silently redirected (protecting SSO/login walls).
- **Credentials & CORS**: `credentials` is `'include'` when `withCredentials: true`, otherwise `'same-origin'`. If `endpoint` points to a different origin and `withCredentials` is `true`, the server **must** return `Access-Control-Allow-Origin: <exact-origin>` (not `*`) and `Access-Control-Allow-Credentials: true`, plus allow `GET, PUT, DELETE, OPTIONS` and `Content-Type` (plus any custom `headers`).
- **`projectKey` Sanitization**: Before calling the API, the client derives `projectKey` via `computeProjectLocalStateKey(...)`, producing a deterministic key matching `[A-Za-z0-9._-]+` (max 120 chars, fallback `'default-project'`, never containing `/` or `..`), and passes `encodeURIComponent(projectKey)` in the URL. Backends should still validate `projectKey` server-side against `^[A-Za-z0-9._-]{1,120}$` and reject `.` / `..`.

### Endpoint Summary

| Method & Path | Request Body | Success Responses | Empty / Error Handling |
| --- | --- | --- | --- |
| `GET {endpoint}/profile` | — | `200 OK` (`UserProfileV1` JSON) | `204` / `404` -> `null` (defaults used); `401` / `403` -> auth error; other `!ok` -> HTTP error |
| `PUT {endpoint}/profile` | `UserProfileV1` JSON | `200 OK` or `204 No Content` | `400` (invalid payload), `401` / `403` (auth), `409` (conflict) -> throws error |
| `DELETE {endpoint}/profile` | — | `200 OK`, `204 No Content`, or `404 Not Found` | `401` / `403` (auth), other `!ok` -> throws error |
| `GET {endpoint}/projects/{projectKey}/local-state` | — | `200 OK` (`{ "prlJson": "<string>" }` or raw `.kicad_prl` JSON object) | `204` / `404` -> `null`; `401` / `403` -> auth error; other `!ok` -> HTTP error |
| `PUT {endpoint}/projects/{projectKey}/local-state` | `{ "prlJson": "<string>" }` | `200 OK` or `204 No Content` | `400` (invalid payload), `401` / `403` (auth), other `!ok` -> throws error |

### Endpoint Details

#### `GET {endpoint}/profile`
Returns the authenticated user's `UserProfileV1` JSON document.
- `200 OK` (`Content-Type: application/json`): Parsed and normalized via `normalizeUserProfile(...)` on the client.
- `204 No Content` or `404 Not Found`: Treated as "no profile saved yet" (`loadProfile()` returns `null` and the client initializes defaults).
- `401 Unauthorized` / `403 Forbidden`: Throws an explicit authentication error.

#### `PUT {endpoint}/profile`
Persists the full `UserProfileV1` JSON payload (`Content-Type: application/json`).
- `200 OK` or `204 No Content`: Profile saved.
- `400 Bad Request`: Invalid JSON or schema validation failure.
- `401 Unauthorized` / `403 Forbidden`: Unauthenticated or unauthorized user.
- `409 Conflict`: Optional optimistic concurrency conflict (e.g. if the server enforces monotonic `updatedAt` or `ETag` checks).

#### `DELETE {endpoint}/profile`
Resets/deletes the user's stored profile on the server (`resetProfile()`).
- `200 OK`, `204 No Content`, or `404 Not Found`: Treated as successful reset.
- `401 Unauthorized` / `403 Forbidden`: Throws an explicit authentication error.

#### `GET {endpoint}/projects/{projectKey}/local-state`
Loads cached `.kicad_prl` JSON state for `projectKey`.
- `200 OK` (`Content-Type: application/json`): Accepts **either**:
  - Envelope format: `{ "prlJson": "{\"board\": ...}" }`
  - Raw `.kicad_prl` JSON object: `{ "board": { ... } }` (automatically serialized to a JSON string by `HttpProfileProvider`)
- `204 No Content` or `404 Not Found`: Treated as no cached state (`null`).
- `401 Unauthorized` / `403 Forbidden`: Throws an explicit authentication error.

#### `PUT {endpoint}/projects/{projectKey}/local-state`
Saves cached `.kicad_prl` JSON state for `projectKey` (`Content-Type: application/json`).
- Request body: `{ "prlJson": "<stringified .kicad_prl JSON>" }`
- `200 OK` or `204 No Content`: State saved.
- `401 Unauthorized` / `403 Forbidden`: Throws an explicit authentication error.

---

## 5. Minimal Reference Implementations

### FastAPI (Python)

```python
import json
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel

PROJECT_KEY_RE = re.compile(r"^[A-Za-z0-9._-]{1,120}$")

router = APIRouter(prefix="/api/v1/kicad-profile", tags=["kicad-profile"])

# Replace with your database/object storage and auth dependency.
PROFILE_STORE: dict[str, dict[str, Any]] = {}
LOCAL_STATE_STORE: dict[tuple[str, str], str] = {}


class LocalStatePayload(BaseModel):
    prlJson: str


def require_user_id() -> str:
    # Inspect session cookie / Bearer token; raise 401 if unauthenticated.
    user_id = "demo-user"
    if not user_id:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")
    return user_id


def validate_project_key(project_key: str) -> str:
    if project_key in (".", "..") or not PROJECT_KEY_RE.match(project_key):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid projectKey")
    return project_key


@router.get("/profile")
def get_profile(user_id: str = Depends(require_user_id)) -> Response:
    profile = PROFILE_STORE.get(user_id)
    if profile is None:
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    return Response(content=json.dumps(profile), media_type="application/json")


@router.put("/profile", status_code=status.HTTP_204_NO_CONTENT)
def put_profile(payload: dict[str, Any], user_id: str = Depends(require_user_id)) -> None:
    if payload.get("schemaVersion") != 1 or not isinstance(payload.get("editors"), dict):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid UserProfileV1 payload")
    existing = PROFILE_STORE.get(user_id)
    if existing and str(payload.get("updatedAt", "")) < str(existing.get("updatedAt", "")):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Stale profile timestamp")
    PROFILE_STORE[user_id] = payload


@router.delete("/profile", status_code=status.HTTP_204_NO_CONTENT)
def delete_profile(user_id: str = Depends(require_user_id)) -> None:
    PROFILE_STORE.pop(user_id, None)


@router.get("/projects/{project_key}/local-state")
def get_local_state(project_key: str, user_id: str = Depends(require_user_id)) -> dict[str, str]:
    safe_key = validate_project_key(project_key)
    prl_json = LOCAL_STATE_STORE.get((user_id, safe_key))
    if prl_json is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No cached local state")
    return {"prlJson": prl_json}


@router.put("/projects/{project_key}/local-state", status_code=status.HTTP_204_NO_CONTENT)
def put_local_state(
    project_key: str,
    payload: LocalStatePayload,
    user_id: str = Depends(require_user_id),
) -> None:
    safe_key = validate_project_key(project_key)
    try:
        json.loads(payload.prlJson)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="prlJson must be valid JSON") from exc
    LOCAL_STATE_STORE[(user_id, safe_key)] = payload.prlJson
```

### Express (TypeScript)

```ts
import express, { type NextFunction, type Request, type Response } from 'express';

const PROJECT_KEY_RE = /^[A-Za-z0-9._-]{1,120}$/;

const profileStore = new Map<string, Record<string, unknown>>();
const localStateStore = new Map<string, string>();

interface AuthedRequest extends Request {
  userId?: string;
}

function requireUser(req: AuthedRequest, res: Response, next: NextFunction): void {
  // Replace with your session/JWT verification.
  const userId = req.header('x-user-id') ?? 'demo-user';
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  req.userId = userId;
  next();
}

function validateProjectKey(raw: string): string | null {
  if (raw === '.' || raw === '..' || !PROJECT_KEY_RE.test(raw)) {
    return null;
  }
  return raw;
}

export function createProfileRouter(): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use(requireUser);

  router.get('/profile', (req: AuthedRequest, res: Response) => {
    const profile = profileStore.get(req.userId!);
    if (!profile) {
      res.status(404).end();
      return;
    }
    res.status(200).json(profile);
  });

  router.put('/profile', (req: AuthedRequest, res: Response) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || body.schemaVersion !== 1 || typeof body.editors !== 'object' || body.editors === null) {
      res.status(400).json({ error: 'Invalid UserProfileV1 payload' });
      return;
    }
    const existing = profileStore.get(req.userId!);
    if (
      existing &&
      typeof existing.updatedAt === 'string' &&
      typeof body.updatedAt === 'string' &&
      body.updatedAt < existing.updatedAt
    ) {
      res.status(409).json({ error: 'Stale profile timestamp' });
      return;
    }
    profileStore.set(req.userId!, body);
    res.status(204).end();
  });

  router.delete('/profile', (req: AuthedRequest, res: Response) => {
    profileStore.delete(req.userId!);
    res.status(204).end();
  });

  router.get('/projects/:projectKey/local-state', (req: AuthedRequest, res: Response) => {
    const safeKey = validateProjectKey(req.params.projectKey);
    if (!safeKey) {
      res.status(400).json({ error: 'Invalid projectKey' });
      return;
    }
    const prlJson = localStateStore.get(`${req.userId!}:${safeKey}`);
    if (!prlJson) {
      res.status(404).end();
      return;
    }
    res.status(200).json({ prlJson });
  });

  router.put('/projects/:projectKey/local-state', (req: AuthedRequest, res: Response) => {
    const safeKey = validateProjectKey(req.params.projectKey);
    if (!safeKey) {
      res.status(400).json({ error: 'Invalid projectKey' });
      return;
    }
    const prlJson = (req.body as { prlJson?: unknown } | undefined)?.prlJson;
    if (typeof prlJson !== 'string') {
      res.status(400).json({ error: 'prlJson string is required' });
      return;
    }
    try {
      JSON.parse(prlJson);
    } catch {
      res.status(400).json({ error: 'prlJson must be valid JSON' });
      return;
    }
    localStateStore.set(`${req.userId!}:${safeKey}`, prlJson);
    res.status(204).end();
  });

  return router;
}
```
