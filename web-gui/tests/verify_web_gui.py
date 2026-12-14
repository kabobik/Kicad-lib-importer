#!/usr/bin/env python3
"""Static and contract verification suite for web-gui/ (Milestone M7).

Runs in Python 3.14 without Node.js and reports clearly any Node/browser/Docker
checks that could not execute when those tools are absent from the environment.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

WEB_GUI = Path(__file__).resolve().parents[1]
REPO_ROOT = WEB_GUI.parent

# Construct forbidden vendor tokens dynamically so this file itself never contains them verbatim.
FORBIDDEN_VENDOR = "pcb" + "jam"
FORBIDDEN_CDN = "cdn." + FORBIDDEN_VENDOR + ".com"


class VerificationFailure(AssertionError):
    pass


def check(condition: bool, message: str) -> None:
    if not condition:
        raise VerificationFailure(message)


def strip_js_comments(source: str) -> str:
    """Remove // and /* */ comments while preserving string literals roughly."""
    out: list[str] = []
    i = 0
    n = len(source)
    quote: str | None = None
    while i < n:
        ch = source[i]
        if quote is not None:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(source[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            while i < n and source[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end = source.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def check_balanced_delimiters(path: Path, text: str) -> None:
    """Check (), {}, [] balance in CSS and TS/TSX source files."""
    check(len(text.strip()) > 0, f"Empty source file: {path.relative_to(REPO_ROOT)}")
    if path.suffix == ".css":
        cleaned = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
        cleaned = re.sub(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', '""', cleaned)
        stack: list[str] = []
        pairs = {")": "(", "}": "{", "]": "["}
        for ch in cleaned:
            if ch in "({[":
                stack.append(ch)
            elif ch in ")}]":
                check(bool(stack) and stack[-1] == pairs[ch], f"Unbalanced '{ch}' in {path.relative_to(REPO_ROOT)}")
                stack.pop()
        check(not stack, f"Unclosed delimiter {stack} in {path.relative_to(REPO_ROOT)}")
        return

    # TS/TSX delimiter balance check respecting comments, strings, templates, and regexes
    i, n = 0, len(text)
    stack = []
    tmpl_brace_depths: list[int] = []
    pairs = {")": "(", "}": "{", "]": "["}
    prev_sig = ""
    while i < n:
        ch = text[i]
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if ch in ("'", '"'):
            q = ch
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == q:
                    i += 1
                    break
                i += 1
            prev_sig = q
            continue
        if ch == "`":
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == "$" and i + 1 < n and text[i + 1] == "{":
                    stack.append("{")
                    tmpl_brace_depths.append(len(stack))
                    i += 2
                    prev_sig = "{"
                    break
                if text[i] == "`":
                    i += 1
                    prev_sig = "`"
                    break
                i += 1
            continue
        if ch == "/" and prev_sig in (
            "", "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "~", "^", "+", "-", "*", "%", "return", "throw", "case"
        ):
            j = i + 1
            in_cls = False
            closed = False
            while j < n and text[j] != "\n":
                c = text[j]
                if c == "\\":
                    j += 2
                    continue
                if c == "[":
                    in_cls = True
                elif c == "]" and in_cls:
                    in_cls = False
                elif c == "/" and not in_cls:
                    closed = True
                    j += 1
                    break
                j += 1
            if closed:
                i = j
                prev_sig = "/"
                continue
        if ch in "({[":
            stack.append(ch)
            prev_sig = ch
        elif ch in ")}]":
            check(bool(stack) and stack[-1] == pairs[ch], f"Unbalanced '{ch}' in {path.relative_to(REPO_ROOT)}")
            if ch == "}" and tmpl_brace_depths and len(stack) == tmpl_brace_depths[-1]:
                stack.pop()
                tmpl_brace_depths.pop()
                i += 1
                while i < n:
                    if text[i] == "\\":
                        i += 2
                        continue
                    if text[i] == "$" and i + 1 < n and text[i + 1] == "{":
                        stack.append("{")
                        tmpl_brace_depths.append(len(stack))
                        i += 2
                        prev_sig = "{"
                        break
                    if text[i] == "`":
                        i += 1
                        prev_sig = "`"
                        break
                    i += 1
                continue
            stack.pop()
            prev_sig = ch
        elif not ch.isspace():
            if ch.isalpha() or ch == "_":
                j = i
                while j < n and (text[j].isalnum() or text[j] == "_"):
                    j += 1
                word = text[i:j]
                prev_sig = word if word in ("return", "throw", "case") else "id"
                i = j
                continue
            prev_sig = ch
        i += 1
    check(not stack, f"Unclosed delimiter {stack} in {path.relative_to(REPO_ROOT)}")


def flatten_json_leaves(obj: dict, prefix: str = "") -> dict[str, str]:
    leaves: dict[str, str] = {}
    for k, v in obj.items():
        full = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            leaves.update(flatten_json_leaves(v, full))
        elif isinstance(v, str):
            leaves[full] = v
        else:
            raise VerificationFailure(f"Non-string leaf at i18n key '{full}': {type(v).__name__}")
    return leaves


def verify_structure_and_json() -> list[str]:
    required_files = [
        "package.json",
        "tsconfig.base.json",
        "LICENSE",
        "NOTICE",
        "README.md",
        "packages/protocol/package.json",
        "packages/protocol/tsconfig.json",
        "packages/protocol/src/index.ts",
        "packages/core/package.json",
        "packages/core/tsconfig.json",
        "packages/core/src/index.ts",
        "packages/core/src/file-utils.ts",
        "packages/core/src/project-tree.ts",
        "packages/core/src/vfs.ts",
        "packages/core/src/pro-merge.ts",
        "packages/core/src/host-config.ts",
        "packages/core/src/commands.ts",
        "packages/core/src/profile.ts",
        "packages/core/src/kicad-profile-importer.ts",
        "packages/core/src/kicad-config-mapper.ts",
        "packages/core/src/kicad-sexpr-preview.ts",
        "packages/core/src/i18n/index.ts",
        "packages/core/src/i18n/en.json",
        "packages/core/src/i18n/ru.json",
        "packages/core/src/stores/layout-store.ts",
        "packages/core/src/stores/task-store.ts",
        "packages/core/src/stores/workbench-store.ts",
        "packages/core/src/stores/profile-store.ts",
        "packages/engine-wasm/package.json",
        "packages/engine-wasm/tsconfig.json",
        "packages/engine-wasm/src/index.ts",
        "packages/engine-wasm/src/mock-engine.ts",
        "packages/engine-wasm/src/mock-renderer.ts",
        "packages/engine-wasm/src/mock-data.ts",
        "packages/engine-wasm/src/pcb3d-ops.ts",
        "packages/engine-wasm/src/wasm-bridge.ts",
        "packages/providers/package.json",
        "packages/providers/tsconfig.json",
        "packages/providers/src/index.ts",
        "packages/providers/src/fs-access.ts",
        "packages/providers/src/zip-folder.ts",
        "packages/providers/src/new-project.ts",
        "packages/providers/src/demo.ts",
        "packages/providers/src/libraries.ts",
        "packages/providers/src/base-libraries.ts",
        "packages/providers/src/sql-js.d.ts",
        "packages/providers/src/sqlite-dbl-engine.ts",
        "packages/providers/src/http-library-client.ts",
        "packages/providers/src/profile.ts",
        "packages/providers/src/host-eda-core/index.ts",
        "packages/providers/src/host-eda-core/client.ts",
        "packages/providers/src/host-eda-core/workspace-provider.ts",
        "packages/providers/src/host-eda-core/library-provider.ts",
        "packages/ui/package.json",
        "packages/ui/tsconfig.json",
        "packages/ui/src/index.ts",
        "packages/ui/src/components/LibraryManagerDialog.tsx",
        "packages/ui/src/pcb3d/index.ts",
        "packages/ui/src/pcb3d/coords.ts",
        "packages/ui/src/pcb3d/board-mesh.ts",
        "packages/ui/src/pcb3d/model-geometry.ts",
        "packages/ui/src/pcb3d/gizmo-controller.ts",
        "packages/ui/src/pcb3d/Pcb3dViewport.tsx",
        "packages/ui/src/styles/tokens.css",
        "packages/ui/src/styles/workbench.css",
        "engine/bridge/kicad_web_profile.h",
        "docs/profile-provider.md",
        "apps/web/package.json",
        "apps/web/tsconfig.json",
        "apps/web/index.html",
        "apps/web/vite.config.ts",
        "apps/web/public/host.json",
        "apps/web/nginx.conf",
        "apps/web/Dockerfile",
        "apps/web/src/main.tsx",
        "apps/web/src/App.tsx",
        "tests/vitest.config.ts",
        "tests/vfs.test.ts",
        "tests/engine-adapter.test.ts",
        "tests/providers.test.ts",
        "tests/i18n.test.ts",
        "tests/layout-drag.test.ts",
        "tests/stage2b-profile.test.ts",
        "tests/stage2c-libraries-ux.test.ts",
        "tests/stage2c-all-formats.test.ts",
        "tests/pcb3d-core.test.ts",
        "tests/pcb3d-geometry.test.ts",
        "tests/pcb3d-ui.test.ts",
        "tests/e2e/pcb3d-e2e.mjs",
        "tests/verify_web_gui.py",
    ]
    for rel in required_files:
        check((WEB_GUI / rel).is_file(), f"Missing required file: web-gui/{rel}")

    json_files = [
        p
        for p in WEB_GUI.rglob("*.json")
        if "node_modules" not in p.parts and "dist" not in p.parts
    ]
    for jf in json_files:
        try:
            json.loads(jf.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise VerificationFailure(f"Invalid JSON in {jf.relative_to(REPO_ROOT)}: {exc}") from exc

    host_json = json.loads((WEB_GUI / "apps/web/public/host.json").read_text(encoding="utf-8"))
    check(host_json == {}, f"apps/web/public/host.json must be {{}}, got {host_json!r}")

    root_pkg = json.loads((WEB_GUI / "package.json").read_text(encoding="utf-8"))
    check(root_pkg.get("workspaces") == ["packages/*", "apps/*"], "Unexpected workspaces in web-gui/package.json")

    tsconfig_base = json.loads((WEB_GUI / "tsconfig.base.json").read_text(encoding="utf-8"))
    paths = tsconfig_base.get("compilerOptions", {}).get("paths", {})
    for alias in (
        "@kicad-web-gui/protocol",
        "@kicad-web-gui/core",
        "@kicad-web-gui/engine-wasm",
        "@kicad-web-gui/providers",
        "@kicad-web-gui/providers/host-eda-core",
        "@kicad-web-gui/ui",
    ):
        check(alias in paths, f"Missing path alias {alias} in tsconfig.base.json")

    return [f"Monorepo structure & {len(json_files)} JSON manifests valid (host.json={{}})"]


def verify_zero_forbidden_vendor() -> list[str]:
    hits: list[str] = []
    for path in WEB_GUI.rglob("*"):
        if not path.is_file() or "node_modules" in path.parts or "dist" in path.parts:
            continue
        raw = path.read_bytes()
        if b"\x00" in raw:
            continue
        text = raw.decode("utf-8", errors="ignore").lower()
        if FORBIDDEN_VENDOR in text or FORBIDDEN_CDN in text:
            hits.append(str(path.relative_to(REPO_ROOT)))
    check(not hits, f"Forbidden legacy vendor reference found in: {hits}")
    return ["Zero legacy external-WASM vendor references across web-gui/"]


def verify_reference_prototype_untouched() -> list[str]:
    diff_res = subprocess.run(
        ["git", "diff", "--", "output/kicad-workbench/"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    check(diff_res.stdout.strip() == "", "output/kicad-workbench/ has uncommitted diff!")

    status_res = subprocess.run(
        ["git", "status", "--porcelain", "--", "output/kicad-workbench/"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    check(status_res.stdout.strip() == "", f"output/kicad-workbench/ is dirty/untracked: {status_res.stdout}")
    return ["output/kicad-workbench/ completely untouched (git diff & status clean)"]


def verify_eda_core_isolation_and_dag() -> list[str]:
    isolated_dirs = [
        WEB_GUI / "apps/web",
        WEB_GUI / "packages/ui",
        WEB_GUI / "packages/core",
        WEB_GUI / "packages/protocol",
        WEB_GUI / "packages/engine-wasm",
    ]
    isolated_files = [
        WEB_GUI / "packages/providers/src/index.ts",
        WEB_GUI / "apps/web/public/host.json",
    ]

    files_to_check: list[Path] = []
    for d in isolated_dirs:
        for p in d.rglob("*"):
            if p.is_file() and "node_modules" not in p.parts and "dist" not in p.parts:
                files_to_check.append(p)
    files_to_check.extend(isolated_files)

    for p in files_to_check:
        text = p.read_text(encoding="utf-8")
        code_only = strip_js_comments(text) if p.suffix in {".ts", ".tsx", ".js", ".mjs"} else text
        check(
            "/kicad/api" not in code_only,
            f"Hardcoded /kicad/api route found in {p.relative_to(REPO_ROOT)}",
        )
        check(
            "eda core" not in code_only.lower(),
            f"Hardcoded EDA Core branding found in {p.relative_to(REPO_ROOT)}",
        )
        if p.name != "App.tsx" and p.name != "vite.config.ts":
            check(
                "host-eda-core" not in code_only,
                f"Unauthorized host-eda-core reference in {p.relative_to(REPO_ROOT)}",
            )

    # DAG checks
    proto_pkg = json.loads((WEB_GUI / "packages/protocol/package.json").read_text(encoding="utf-8"))
    check(
        not proto_pkg.get("dependencies") and not proto_pkg.get("peerDependencies"),
        "packages/protocol must have zero dependencies",
    )

    ui_pkg = json.loads((WEB_GUI / "packages/ui/package.json").read_text(encoding="utf-8"))
    ui_deps = set((ui_pkg.get("dependencies") or {}).keys())
    for forbidden in ("@kicad-web-gui/engine-wasm", "@kicad-web-gui/providers", "fflate", "sql.js"):
        check(forbidden not in ui_deps, f"packages/ui must not depend on {forbidden}")

    for ui_file in (WEB_GUI / "packages/ui/src").rglob("*.ts*"):
        code = strip_js_comments(ui_file.read_text(encoding="utf-8"))
        for bad_imp in (
            "@kicad-web-gui/engine-wasm",
            "@kicad-web-gui/providers",
            "host-eda-core",
            "fflate",
            "sql.js",
            "window.Module",
        ):
            check(
                bad_imp not in code,
                f"DAG/boundary violation ({bad_imp}) in {ui_file.relative_to(REPO_ROOT)}",
            )

    core_pkg = json.loads((WEB_GUI / "packages/core/package.json").read_text(encoding="utf-8"))
    core_deps = set((core_pkg.get("dependencies") or {}).keys())
    for forbidden in ("@kicad-web-gui/engine-wasm", "@kicad-web-gui/providers", "@kicad-web-gui/ui"):
        check(forbidden not in core_deps, f"packages/core must not depend on {forbidden}")

    for core_file in (WEB_GUI / "packages/core/src").rglob("*.ts*"):
        code = strip_js_comments(core_file.read_text(encoding="utf-8"))
        for bad_imp in (
            "@kicad-web-gui/engine-wasm",
            "@kicad-web-gui/providers",
            "@kicad-web-gui/ui",
            "host-eda-core",
            "fflate",
            "sql.js",
        ):
            check(
                bad_imp not in code,
                f"DAG/boundary violation ({bad_imp}) in {core_file.relative_to(REPO_ROOT)}",
            )

    return ["Strict EDA Core isolation & acyclic package DAG verified"]


def verify_license_docker_nginx() -> list[str]:
    ref_gpl = (REPO_ROOT / "output/kicad-workbench/gpl-3.txt").read_text(encoding="utf-8")
    license_text = (WEB_GUI / "LICENSE").read_text(encoding="utf-8")
    check(license_text == ref_gpl, "web-gui/LICENSE does not match output/kicad-workbench/gpl-3.txt")
    notice_text = (WEB_GUI / "NOTICE").read_text(encoding="utf-8")
    check(len(notice_text.strip()) > 20, "web-gui/NOTICE is missing or empty")

    dockerfile = (WEB_GUI / "apps/web/Dockerfile").read_text(encoding="utf-8")
    stages = re.findall(r"(?im)^FROM\s+(\S+)", dockerfile)
    check(len(stages) >= 2, "apps/web/Dockerfile must be multi-stage")
    check("node" in stages[0].lower(), "Dockerfile builder stage should use Node")
    check("nginx" in stages[-1].lower() and "node" not in stages[-1].lower(), "Final Dockerfile stage must be nginx without Node.js")
    check("HEALTHCHECK" in dockerfile, "Dockerfile missing HEALTHCHECK")
    check("LICENSE" in dockerfile and "NOTICE" in dockerfile, "Dockerfile must copy LICENSE and NOTICE")

    nginx = (WEB_GUI / "apps/web/nginx.conf").read_text(encoding="utf-8")
    check(re.search(r"listen\s+8080\s*;", nginx) is not None, "nginx.conf must listen on 8080")
    check("server_tokens off;" in nginx, "nginx.conf must disable server_tokens")
    check("gzip on;" in nginx and "application/wasm" in nginx, "nginx.conf must enable gzip with application/wasm")
    check("/healthz" in nginx, "nginx.conf missing /healthz endpoint")

    required_headers = [
        "Cross-Origin-Opener-Policy",
        "Cross-Origin-Embedder-Policy",
        "Cross-Origin-Resource-Policy",
        "X-Content-Type-Options",
    ]
    for hdr in required_headers:
        check(hdr in nginx, f"nginx.conf missing security header {hdr}")

    # Verify every location block that uses add_header repeats all 4 security headers
    loc_matches = list(re.finditer(r"location\s+[^{]+\{([^}]*)\}", nginx, flags=re.S))
    check(len(loc_matches) >= 3, "nginx.conf expected location blocks")
    for m in loc_matches:
        block = m.group(1)
        if "add_header" in block:
            for hdr in required_headers:
                check(
                    hdr in block,
                    f"nginx.conf location block using add_header must repeat {hdr}:\n{m.group(0)}",
                )

    return ["GPLv3+ LICENSE, NOTICE, multi-stage nginx Dockerfile, and nginx.conf security headers verified"]


def verify_i18n() -> list[str]:
    en = json.loads((WEB_GUI / "packages/core/src/i18n/en.json").read_text(encoding="utf-8"))
    ru = json.loads((WEB_GUI / "packages/core/src/i18n/ru.json").read_text(encoding="utf-8"))
    en_leaves = flatten_json_leaves(en)
    ru_leaves = flatten_json_leaves(ru)

    check(set(en_leaves.keys()) == set(ru_leaves.keys()), "en.json and ru.json key sets differ")
    for key, en_val in en_leaves.items():
        ru_val = ru_leaves[key]
        check(bool(en_val.strip()) and bool(ru_val.strip()), f"Empty translation for {key}")
        en_ph = sorted(set(re.findall(r"\{(\w+)\}", en_val)))
        ru_ph = sorted(set(re.findall(r"\{(\w+)\}", ru_val)))
        check(en_ph == ru_ph, f"Placeholder mismatch for {key}: {en_ph} vs {ru_ph}")

    # Verify every t('...') call in packages/ui and packages/core resolves against en.json
    checked_calls = 0
    for pkg in ("ui", "core"):
        for src in (WEB_GUI / "packages" / pkg / "src").rglob("*.ts*"):
            text = src.read_text(encoding="utf-8")
            for m in re.finditer(r"(?<![A-Za-z0-9_$.])t\(\s*([`'\"])([^`'\"]+)\1", text):
                key = m.group(2)
                checked_calls += 1
                if "${" in key:
                    if key == "editors.${activeTab.kind}":
                        for k in ("sch", "pcb", "sym", "fp"):
                            check(f"editors.{k}" in en_leaves, f"Missing editors.{k} in en.json")
                    elif key == "explorer.libraryStatus.${entry.status}":
                        for k in ("external", "missing", "cycle", "error"):
                            check(f"explorer.libraryStatus.{k}" in en_leaves, f"Missing explorer.libraryStatus.{k}")
                    else:
                        raise VerificationFailure(f"Unrecognized dynamic i18n template '{key}' in {src.relative_to(REPO_ROOT)}")
                else:
                    check(key in en_leaves, f"Missing i18n key '{key}' referenced in {src.relative_to(REPO_ROOT)}")

    # Verify every labelKey: '...' literal in packages/providers/src/ exists in both en.json and ru.json
    provider_label_keys = 0
    for src in (WEB_GUI / "packages/providers/src").rglob("*.ts"):
        text = strip_js_comments(src.read_text(encoding="utf-8"))
        for m in re.finditer(r"\blabelKey\b(?:\s*:\s*[^=]+)?\s*=\s*(['\"])([^'\"]+)\1", text):
            key = m.group(2)
            provider_label_keys += 1
            check(key in en_leaves, f"Missing provider labelKey '{key}' in en.json ({src.relative_to(REPO_ROOT)})")
            check(key in ru_leaves, f"Missing provider labelKey '{key}' in ru.json ({src.relative_to(REPO_ROOT)})")
    check(provider_label_keys >= 5, f"Expected >= 5 provider labelKeys, found {provider_label_keys}")

    return [
        f"i18n en.json/ru.json parity ({len(en_leaves)} keys), {checked_calls} t() calls, and {provider_label_keys} provider labelKeys verified"
    ]


def verify_css_tokens_and_syntax() -> list[str]:
    styles_dir = WEB_GUI / "packages/ui/src/styles"
    tokens_css = (styles_dir / "tokens.css").read_text(encoding="utf-8")
    workbench_css = (styles_dir / "workbench.css").read_text(encoding="utf-8")
    combined_css = tokens_css + "\n" + workbench_css

    for token in (
        "#1b2027",
        "#191e25",
        "#252c34",
        "#10161b",
        "#30373e",
        "#81e1bf",
        "23px",
        "47px",
        "27px",
        "48px",
        "41px",
        "36px",
    ):
        check(token in combined_css, f"Missing required CSS token/dimension '{token}' in styles/")

    for bp in ("1190px", "900px", "760px", "600px"):
        check(bp in workbench_css, f"Missing responsive breakpoint '{bp}' in workbench.css")

    checked_files = 0
    for ext in ("*.css", "*.ts", "*.tsx"):
        for f in WEB_GUI.rglob(ext):
            if "node_modules" in f.parts or "dist" in f.parts:
                continue
            text = f.read_text(encoding="utf-8")
            check_balanced_delimiters(f, text)
            checked_files += 1

    return [f"CSS design tokens, breakpoints, and {checked_files} TS/TSX/CSS source files verified"]


def verify_panel_drag_contracts() -> list[str]:
    workbench_css = (WEB_GUI / "packages/ui/src/styles/workbench.css").read_text(encoding="utf-8")
    css_no_comments = re.sub(r"/\*.*?\*/", "", workbench_css, flags=re.S)

    mq_760_match = re.search(r"@media\s*\(\s*max-width\s*:\s*760px\s*\)", css_no_comments)
    check(mq_760_match is not None, "Missing @media (max-width: 760px) in workbench.css")
    assert mq_760_match is not None

    dragging_rule = re.search(
        r"\[data-panel\]\[data-dragging\s*=\s*['\"]true['\"]\]\s*\{([^}]*)\}",
        css_no_comments,
        flags=re.S,
    )
    check(
        dragging_rule is not None,
        "Missing [data-panel][data-dragging='true'] rule in workbench.css",
    )
    assert dragging_rule is not None
    check(
        dragging_rule.start() > mq_760_match.start(),
        "[data-panel][data-dragging='true'] must appear AFTER @media (max-width: 760px) in workbench.css",
    )
    dragging_body = dragging_rule.group(1)
    check(
        "position: fixed" in dragging_body,
        "[data-panel][data-dragging='true'] must set position: fixed",
    )
    check(
        "--panel-drag-width" in dragging_body and "--panel-drag-height" in dragging_body,
        "[data-panel][data-dragging='true'] must use --panel-drag-width and --panel-drag-height",
    )

    drop_zone_blocks = list(
        re.finditer(r"(?:^|\n)\s*\.dock-drop-zone\s*\{([^}]*)\}", css_no_comments, flags=re.S)
    )
    check(bool(drop_zone_blocks), "Missing .dock-drop-zone rule in workbench.css")
    for m in drop_zone_blocks:
        block = m.group(1)
        check(
            "min(260px, 34%)" not in block and "min(260px" not in block,
            ".dock-drop-zone in workbench.css must not hardcode min(260px, 34%)",
        )

    ctx_src = (WEB_GUI / "packages/ui/src/workbench-context.tsx").read_text(encoding="utf-8")
    ctx_code = strip_js_comments(ctx_src)
    header_match = re.search(
        r"export\s+const\s+PanelHeader\b.*?(?=export\s+function\s+useWorkspaceHelpers\b|$)",
        ctx_code,
        flags=re.S,
    )
    check(header_match is not None, "Missing PanelHeader in workbench-context.tsx")
    assert header_match is not None
    panel_header_code = header_match.group(0)
    check(
        "onPointerDown" in panel_header_code and "startPanelDrag" in panel_header_code,
        "PanelHeader must use pointer drag (onPointerDown + startPanelDrag)",
    )
    check(
        not re.search(r"\bdraggable\b", panel_header_code) and "onDragStart" not in panel_header_code,
        "PanelHeader must not use header-only HTML5 draggable/onDragStart",
    )

    layout_store_src = strip_js_comments(
        (WEB_GUI / "packages/core/src/stores/layout-store.ts").read_text(encoding="utf-8")
    )
    for fn_name in ("clampPanelWidth", "computeFloatingPanelFrame", "computeDockDropWidth"):
        check(
            re.search(rf"\bexport\s+function\s+{fn_name}\b", layout_store_src) is not None,
            f"layout-store.ts must export {fn_name}",
        )

    return [
        "CSS [data-panel][data-dragging='true'] ordering/vars, dynamic .dock-drop-zone, and pointer-driven PanelHeader contracts verified"
    ]


def verify_available_runtime_tools() -> list[str]:
    reports: list[str] = []
    for tool, label in (
        ("node", "Node.js"),
        ("npm", "npm"),
        ("tsc", "TypeScript compiler (tsc)"),
        ("vitest", "Vitest"),
        ("vite", "Vite build"),
        ("playwright", "Playwright"),
    ):
        found = shutil.which(tool)
        if found:
            reports.append(f"{label}: AVAILABLE ({found})")
        else:
            reports.append(f"{label}: NOT RUN (tool '{tool}' unavailable in sandbox)")
    return reports


def main() -> int:
    sections: list[tuple[str, list[str]]] = [
        ("Structure & JSON", verify_structure_and_json()),
        ("Zero Legacy Vendor", verify_zero_forbidden_vendor()),
        ("Reference Immutability", verify_reference_prototype_untouched()),
        ("EDA Core Isolation & DAG", verify_eda_core_isolation_and_dag()),
        ("License, Docker & Nginx", verify_license_docker_nginx()),
        ("i18n Parity & Usage", verify_i18n()),
        ("CSS Tokens & Source Syntax", verify_css_tokens_and_syntax()),
        ("Panel Drag Contracts", verify_panel_drag_contracts()),
        ("External Node/Browser Tools", verify_available_runtime_tools()),
    ]
    print("web-gui static & contract verification PASSED:")
    for title, items in sections:
        print(f"  [{title}]")
        for line in items:
            print(f"    - {line}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except VerificationFailure as err:
        print(f"VERIFICATION FAILED: {err}", file=sys.stderr)
        sys.exit(1)
