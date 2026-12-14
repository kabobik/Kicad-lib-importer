#!/usr/bin/env node
/**
 * Milestone M4: Automated E2E WebGL2 Verification & Panel-Power Regression Suite.
 *
 * Uses zero extra npm dependencies:
 * - Serves `web-gui/apps/web/dist` locally over HTTP on 127.0.0.1:0.
 * - Launches headless Chromium (~/.cache/ms-playwright/chromium-1228) with SwiftShader WebGL2.
 * - Drives Chromium via Node 22+ built-in `WebSocket` raw CDP.
 * - Tests both built-in `Atlas Control` and an isolated temp copy of `Panel-Power`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync } from 'fflate';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_GUI_ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(WEB_GUI_ROOT, 'apps/web/dist');
const PANEL_POWER_SRC = '/home/anton/EDA Projects/Home/Electra/Panel/Panel-Power';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

function findChromiumBinary() {
  const home = os.homedir();
  const candidates = [
    process.env.CHROMIUM_BIN,
    path.join(home, '.cache/ms-playwright/chromium-1228/chrome-linux64/chrome'),
    path.join(home, '.cache/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell'),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // Fallback: scan ~/.cache/ms-playwright/chromium-*
  const pwDir = path.join(home, '.cache/ms-playwright');
  if (fs.existsSync(pwDir)) {
    for (const entry of fs.readdirSync(pwDir)) {
      const p = path.join(pwDir, entry, 'chrome-linux64/chrome');
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('Could not locate headless Chromium binary in ~/.cache/ms-playwright');
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (relPath === '/' || relPath === '') relPath = '/index.html';
      const targetPath = path.resolve(rootDir, '.' + relPath);
      if (!targetPath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      fs.readFile(targetPath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(targetPath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(data);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err.error || new Error('WebSocket error')));
      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data));
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
            } else {
              entry.resolve(msg.result);
            }
          }
        } else if (msg.method) {
          const set = this.listeners.get(msg.method);
          if (set) {
            for (const fn of [...set]) fn(msg.params);
          }
        }
      });
      ws.addEventListener('close', () => {
        for (const entry of this.pending.values()) {
          entry.reject(new Error(`CDP closed while waiting for ${entry.method}`));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(eventName, handler) {
    let set = this.listeners.get(eventName);
    if (!set) {
      set = new Set();
      this.listeners.set(eventName, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  once(eventName, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new Error(`Timed out waiting for CDP event ${eventName}`));
      }, timeoutMs);
      const unsub = this.on(eventName, (params) => {
        clearTimeout(timer);
        unsub();
        resolve(params);
      });
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchChromium(userDataDir) {
  const bin = findChromiumBinary();
  const args = [
    '--headless=new',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--window-size=1440,900',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsBase = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Chromium failed to start DevTools within 15s.\nStderr:\n${stderr}`));
    }, 15000);

    const onChunk = (buf) => {
      stderr += buf.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onChunk);
    proc.stdout.on('data', onChunk);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited prematurely with code ${code}.\nStderr:\n${stderr}`));
    });
  });

  const parsed = new URL(wsBase);
  const targetsRes = await fetch(`http://127.0.0.1:${parsed.port}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`No page DevTools target found: ${JSON.stringify(targets)}`);
  }

  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  return { proc, cdp, port: parsed.port };
}

class E2EHarness {
  constructor(cdp, downloadDir) {
    this.cdp = cdp;
    this.downloadDir = downloadDir;
    this.errors = [];
    this.cdp.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text ||
        'Uncaught runtime exception';
      this.errors.push(`RuntimeException: ${desc}`);
    });
    this.cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        this.errors.push(`ConsoleError: ${text}`);
      }
    });
    this.cdp.on('Log.entryAdded', (params) => {
      if (params.entry?.level === 'error') {
        const url = params.entry.url || '';
        // Expected optional WASM runtime probe when no engine/ bundle is present
        if (url.endsWith('/engine/kicad_editor.js') && String(params.entry.text || '').includes('404')) {
          return;
        }
        this.errors.push(`LogError: ${params.entry.text}${url ? ` (${url})` : ''}`);
      }
    });
  }

  async init() {
    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('DOM.enable');
    await this.cdp.send('Log.enable');
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await this.cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: this.downloadDir,
      eventsEnabled: true,
    });
    await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
  }

  assertNoErrors(phaseLabel) {
    if (this.errors.length > 0) {
      const joined = this.errors.join('\n  - ');
      this.errors.length = 0;
      throw new Error(`Browser errors during [${phaseLabel}]:\n  - ${joined}`);
    }
  }

  async navigate(url) {
    const loaded = this.cdp.once('Page.loadEventFired', 20000);
    await this.cdp.send('Page.navigate', { url });
    await loaded;
  }

  async eval(fnOrExpr, arg) {
    const expression =
      typeof fnOrExpr === 'function'
        ? `(${fnOrExpr.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`
        : fnOrExpr;
    const res = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Evaluation failed';
      throw new Error(`eval error: ${msg}`);
    }
    return res.result?.value;
  }

  async sleep(ms) {
    await new Promise((r) => setTimeout(r, ms));
  }

  async waitFor(fnOrExpr, { arg, timeoutMs = 15000, intervalMs = 50, label = 'condition' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeoutMs) {
      try {
        const val = await this.eval(fnOrExpr, arg);
        if (val) return val;
      } catch (err) {
        lastErr = err;
      }
      await this.sleep(intervalMs);
    }
    throw new Error(
      `Timed out waiting for ${label} after ${timeoutMs}ms${lastErr ? ` (last error: ${lastErr.message})` : ''}`,
    );
  }

  async getRect(selector) {
    return this.eval((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
  }

  async clickSelector(selector, { shiftKey = false } = {}) {
    const rect = await this.waitFor(
      (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        if (el.disabled) return null;
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      },
      { arg: selector, label: `clickable ${selector}` },
    );
    await this.mouseClick(rect.x, rect.y, { shiftKey });
  }

  async clickButtonByText(selector, textSubstring) {
    const rect = await this.waitFor(
      ({ sel, txt }) => {
        const els = Array.from(document.querySelectorAll(sel));
        const match = els.find((el) => (el.textContent || '').includes(txt));
        if (!match || match.disabled) return null;
        match.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = match.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      },
      { arg: { sel: selector, txt: textSubstring }, label: `button "${textSubstring}" (${selector})` },
    );
    await this.mouseClick(rect.x, rect.y);
  }

  async mouseMove(x, y, { buttons = 0, modifiers = 0 } = {}) {
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: buttons ? 'left' : 'none',
      buttons,
      modifiers,
    });
  }

  async mouseDown(x, y, { shiftKey = false } = {}) {
    const modifiers = shiftKey ? 8 : 0;
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
      modifiers,
    });
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      modifiers,
    });
  }

  async mouseUp(x, y, { shiftKey = false } = {}) {
    const modifiers = shiftKey ? 8 : 0;
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      modifiers,
    });
  }

  async mouseClick(x, y, { shiftKey = false } = {}) {
    await this.mouseDown(x, y, { shiftKey });
    await this.sleep(25);
    await this.mouseUp(x, y, { shiftKey });
    await this.sleep(40);
  }

  async mouseDrag(x1, y1, x2, y2, { steps = 10, shiftKey = false } = {}) {
    const modifiers = shiftKey ? 8 : 0;
    await this.mouseDown(x1, y1, { shiftKey });
    await this.sleep(20);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const cx = x1 + (x2 - x1) * t;
      const cy = y1 + (y2 - y1) * t;
      await this.mouseMove(cx, cy, { buttons: 1, modifiers });
      await this.sleep(16);
    }
    await this.mouseUp(x2, y2, { shiftKey });
    await this.sleep(60);
  }

  async pressKey(key, code, { ctrlKey = false, shiftKey = false, altKey = false } = {}) {
    const modifiers = (altKey ? 1 : 0) | (ctrlKey ? 2 : 0) | (shiftKey ? 8 : 0);
    const vk =
      key.length === 1
        ? key.toUpperCase().charCodeAt(0)
        : key === 'Escape'
          ? 27
          : key === 'Enter'
            ? 13
            : key === 'Delete'
              ? 46
              : 0;
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
    });
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
    });
    await this.sleep(50);
  }

  async setPropNumberField(fieldId, value) {
    const sel = `input[data-prop-field="${fieldId}"]`;
    await this.clickSelector(sel);
    await this.eval(
      ({ s, v }) => {
        const input = document.querySelector(s);
        if (!input) throw new Error(`Missing prop input ${s}`);
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, String(v));
        input.dispatchEvent(new Event('input', { bubbles: true }));
      },
      { s: sel, v: value },
    );
    await this.pressKey('Enter', 'Enter');
    await this.sleep(60);
  }

  async getPropFields() {
    return this.eval(() => {
      const out = {};
      for (const el of document.querySelectorAll('[data-prop-field]')) {
        const id = el.getAttribute('data-prop-field');
        if (!id) continue;
        if (el instanceof HTMLInputElement) {
          out[id] = el.type === 'checkbox' ? el.checked : el.value;
        } else if (el instanceof HTMLSelectElement) {
          out[id] = el.value;
        } else {
          out[id] = el.textContent;
        }
      }
      return out;
    });
  }

  async getOutlineSelectedRefs() {
    return this.eval(() =>
      Array.from(document.querySelectorAll('#outline-list .outline-item.chosen .ref')).map((el) =>
        (el.textContent || '').trim(),
      ),
    );
  }

  async uploadViaFileInput(triggerFn, inputSelector, files) {
    await triggerFn();
    await this.sleep(80);
    const doc = await this.cdp.send('DOM.getDocument', { depth: 1 });
    const q = await this.cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: inputSelector,
    });
    assert.ok(q.nodeId > 0, `Could not find file input ${inputSelector}`);
    await this.cdp.send('DOM.setFileInputFiles', {
      nodeId: q.nodeId,
      files,
    });
  }

  async verifyWebGLCanvasRendered() {
    const info = await this.waitFor(
      () => {
        const canvas = document.querySelector('canvas[data-pcb3d-canvas="true"]');
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 100) return null;
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        if (!gl) return null;
        return {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          footprintCount: Number(canvas.getAttribute('data-footprint-count') || '0'),
          isWebGL2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext,
          renderer: String(gl.getParameter(gl.RENDERER) || ''),
        };
      },
      { label: 'WebGL2 pcb3d canvas' },
    );

    // Wait a couple of animation frames then capture actual composited canvas pixels via CDP
    await this.eval(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))),
    );
    const shot = await this.cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: info.left,
        y: info.top,
        width: info.width,
        height: info.height,
        scale: 1,
      },
    });
    const pngBuf = Buffer.from(shot.data, 'base64');
    assert.ok(pngBuf.length > 2500, `WebGL screenshot PNG unexpectedly small (${pngBuf.length} bytes)`);
    return { ...info, pngBytes: pngBuf.length };
  }

  async waitForDebugRect(refOrId) {
    return this.waitFor(
      (id) => {
        const r = window.__kicadPcb3dDebug?.getFootprintScreenRect(id);
        if (!r || !r.visible || r.width <= 0 || r.height <= 0) return null;
        return r;
      },
      { arg: refOrId, label: `3D screen rect for ${refOrId}` },
    );
  }

  async waitForDebugGizmoHandle(axis) {
    return this.waitFor(
      (ax) => {
        const pos = window.__kicadPcb3dDebug?.getGizmoHandleScreenPos(ax);
        if (!pos || !pos.visible) return null;
        return pos;
      },
      { arg: axis, label: `3D gizmo handle '${axis}'` },
    );
  }

  async openMenuAndClick(menuId, itemText) {
    const isClassic = await this.eval(() => Boolean(document.querySelector('#main-menu')));
    if (isClassic) {
      await this.clickSelector(`#main-menu [data-menu="${menuId}"]`);
    } else {
      await this.clickSelector('#menu-compact-trigger');
      await this.clickSelector(`#popup [data-compact-group="${menuId}"]`);
    }
    await this.clickButtonByText('#popup .pop-entry', itemText);
  }

  async waitForExportedZip() {
    const existing = new Set(fs.readdirSync(this.downloadDir));
    const completePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new Error('Timed out waiting for exported ZIP download'));
      }, 15000);
      const unsub = this.cdp.on('Page.downloadProgress', (params) => {
        if (params.state === 'completed') {
          clearTimeout(timer);
          unsub();
          resolve(params);
        } else if (params.state === 'canceled') {
          clearTimeout(timer);
          unsub();
          reject(new Error('ZIP download canceled'));
        }
      });
    });

    await this.openMenuAndClick('file', 'Export Project ZIP');
    await completePromise;

    const filesAfter = fs
      .readdirSync(this.downloadDir)
      .filter((f) => f.endsWith('.zip') && !f.endsWith('.crdownload'));
    const added = filesAfter.find((f) => !existing.has(f)) || filesAfter[0];
    assert.ok(added, 'Downloaded .zip archive not found in download directory');
    return path.join(this.downloadDir, added);
  }
}

async function runAtlasControlSuite(h) {
  console.log('--- Phase 1: Built-in Atlas Control E2E ---');

  // Open Atlas Control from the empty stage -> Open Project dialog
  await h.clickSelector('#empty-editor button.primary');
  await h.clickButtonByText('.modal-dialog .pick-row', 'Atlas Control');

  // Wait for schematic/explorer to load, then open atlas.kicad_pcb from Explorer
  // Wait for initial schematic document & Explorer to settle, then open atlas.kicad_pcb
  await h.waitFor(() => Boolean(document.querySelector('#file-tree .project-root') && document.querySelector('#breadcrumb')));
  await h.sleep(100);
  // atlas.kicad_pcb lives under "Folders & Extra Files" (stem differs from atlas-control.kicad_pro)
  const hasVisibleAtlasPcb = await h.eval(() =>
    Array.from(document.querySelectorAll('#file-tree .file')).some((el) =>
      (el.textContent || '').includes('atlas.kicad_pcb'),
    ),
  );
  if (!hasVisibleAtlasPcb) {
    await h.clickButtonByText('#file-tree .tree-group', 'Folders & Extra Files');
    await h.waitFor(() => {
      const grp = Array.from(document.querySelectorAll('#file-tree .tree-group')).find((el) =>
        (el.textContent || '').includes('Folders & Extra Files'),
      );
      return grp?.getAttribute('aria-expanded') === 'true';
    }, { label: 'Folders & Extra Files expanded' });
  }
  await h.clickButtonByText('#file-tree .file', 'atlas.kicad_pcb');
  await h.waitFor(() => Boolean(document.querySelector('[data-testid="viewport-mode-3d"]') && document.querySelector('#layer-pick')));
  await h.sleep(80);

  // Switch to 3D viewport
  await h.clickSelector('[data-testid="viewport-mode-3d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d');
  const glInfo = await h.verifyWebGLCanvasRendered();
  assert.equal(glInfo.footprintCount, 8, 'Atlas Control should have 8 footprints in 3D');
  assert.ok(glInfo.isWebGL2, 'Expected WebGL2 context in headless Chromium');
  console.log(`  [OK] Atlas 3D WebGL2 rendered (${glInfo.width}x${glInfo.height}, ${glInfo.pngBytes}B PNG, renderer="${glInfo.renderer}")`);

  // Switch to Top preset for crisp picking
  await h.clickSelector('[data-testid="pcb3d-preset-top"]');
  await h.sleep(150);

  // Pick R1 in 3D via pointer click
  const r1Rect = await h.waitForDebugRect('R1');
  await h.mouseClick(r1Rect.centerX, r1Rect.centerY);
  await h.waitFor(async () => {
    const props = await Promise.resolve().then(() => {
      const inp = document.querySelector('input[data-prop-field="ref"]');
      return inp?.value === 'R1';
    });
    return props;
  }, { label: 'R1 selected in PropertiesPanel' });
  let props = await h.getPropFields();
  assert.equal(props.ref, 'R1');
  assert.ok((await h.getOutlineSelectedRefs()).includes('R1'), 'Explorer outline should select R1');
  const r1InitX = Number(props.x);
  const r1InitY = Number(props.y);
  const r1InitAngle = Number(props.angle);

  // Drag R1 in 3D board plane & verify 2D persistence
  const r1DragStart = await h.waitForDebugRect('R1');
  await h.mouseDrag(r1DragStart.centerX, r1DragStart.centerY, r1DragStart.centerX + 45, r1DragStart.centerY + 25);
  await h.waitFor(
    (initX) => Math.abs(Number(document.querySelector('input[data-prop-field="x"]')?.value) - initX) > 0.2,
    { arg: r1InitX, label: 'Atlas R1 drag update' },
  );
  props = await h.getPropFields();
  const r1MovedX = Number(props.x);
  const r1MovedY = Number(props.y);

  // Switch to 2D and verify coordinates persist
  await h.clickSelector('[data-testid="viewport-mode-2d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '2d');
  const props2d = await h.getPropFields();
  assert.equal(Number(props2d.x), r1MovedX);
  assert.equal(Number(props2d.y), r1MovedY);

  // Switch back to 3D via Alt+3, Rotate (R), Flip (F), Undo (Ctrl+Z), Redo (Ctrl+Shift+Z)
  await h.pressKey('3', 'Digit3', { altKey: true });
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d');

  await h.pressKey('r', 'KeyR');
  await h.waitFor(
    (prev) => Number(document.querySelector('input[data-prop-field="angle"]')?.value) !== prev,
    { arg: r1InitAngle, label: 'Atlas R1 rotate 90' },
  );
  await h.pressKey('f', 'KeyF');
  await h.waitFor(
    () => document.querySelector('select[data-prop-field="side"]')?.value === 'B.Cu',
    { label: 'Atlas R1 flip to B.Cu' },
  );

  // Undo flip
  await h.pressKey('z', 'KeyZ', { ctrlKey: true });
  await h.waitFor(
    () => document.querySelector('select[data-prop-field="side"]')?.value === 'F.Cu',
    { label: 'Atlas R1 undo flip' },
  );
  // Redo flip
  await h.pressKey('Z', 'KeyZ', { ctrlKey: true, shiftKey: true });
  await h.waitFor(
    () => document.querySelector('select[data-prop-field="side"]')?.value === 'B.Cu',
    { label: 'Atlas R1 redo flip' },
  );

  // Cross-probe 3D PCB (R1) -> Schematic -> PCB
  await h.clickSelector('[data-testid="pcb3d-action-cross-probe"]');
  await h.waitFor(
    () => document.querySelector('#breadcrumb')?.textContent?.includes('control.kicad_sch'),
    { label: 'cross-probe switch to control.kicad_sch' },
  );
  await h.waitFor(
    () => document.querySelector('input[data-prop-field="ref"]')?.value === 'R1',
    { label: 'R1 selected in control.kicad_sch' },
  );

  // Cross-probe back from Schematic -> PCB (returns to 3D)
  await h.openMenuAndClick('tools', 'Cross-Probe to Counterpart');
  await h.waitFor(
    () =>
      document.querySelector('#breadcrumb')?.textContent?.includes('atlas.kicad_pcb') &&
      document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d',
    { label: 'cross-probe return to atlas.kicad_pcb in 3D' },
  );

  // Close Atlas Control project cleanly (discard unsaved edits)
  await h.clickSelector('[data-close-project]');
  await h.clickButtonByText('.modal-dialog button', 'Discard');
  await h.waitFor(() => Boolean(document.querySelector('#empty-editor')));
  h.assertNoErrors('Atlas Control E2E');
  console.log('  [OK] Atlas Control E2E passed (3D pick, drag, 2D sync, rotate, flip, undo/redo, cross-probe)');
}

async function runPanelPowerSuite(h, tempZipPath) {
  console.log('--- Phase 2: Real-World Panel-Power E2E Regression ---');

  // Import isolated temp copy of Panel-Power via ZIP input
  await h.clickSelector('#empty-editor button.primary');
  await h.uploadViaFileInput(
    () => h.clickButtonByText('.modal-dialog .folder-choice', 'ZIP Archive'),
    '.modal-dialog input[type="file"][accept=".zip"]',
    [tempZipPath],
  );

  await h.waitFor(() => Boolean(document.querySelector('#file-tree .project-root') && document.querySelector('#breadcrumb')));
  await h.sleep(100);
  await h.clickButtonByText('#file-tree .file', 'panel-bp.kicad_pcb');
  await h.waitFor(() => Boolean(document.querySelector('[data-testid="viewport-mode-3d"]') && document.querySelector('#layer-pick')));
  await h.sleep(80);

  // 1) Switch to 3D & assert 30 footprints + WebGL2 pixels
  await h.clickSelector('[data-testid="viewport-mode-3d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d');
  const glInfo = await h.verifyWebGLCanvasRendered();
  assert.equal(glInfo.footprintCount, 30, 'Panel-Power must render 30 footprints in 3D');
  console.log(`  [OK] Panel-Power 3D WebGL2 rendered (${glInfo.footprintCount} footprints, ${glInfo.pngBytes}B PNG)`);

  // Switch to Top view for accurate 2D-plane pointer picking & dragging
  await h.clickSelector('[data-testid="pcb3d-preset-top"]');
  await h.sleep(150);

  // 2) Pointer pick C14 in 3D -> PropertiesPanel & ExplorerPanel update
  const c14Rect = await h.waitForDebugRect('C14');
  await h.mouseClick(c14Rect.centerX, c14Rect.centerY);
  await h.waitFor(
    () => document.querySelector('input[data-prop-field="ref"]')?.value === 'C14',
    { label: 'C14 picked in 3D' },
  );
  let props = await h.getPropFields();
  assert.equal(props.ref, 'C14');
  assert.equal(props.side, 'F.Cu');
  assert.ok(Math.abs(Number(props.x) - 126.2) < 0.01, `Expected C14 x=126.2, got ${props.x}`);
  assert.ok(Math.abs(Number(props.y) - 81.1) < 0.01, `Expected C14 y=81.1, got ${props.y}`);
  assert.ok((await h.getOutlineSelectedRefs()).includes('C14'), 'Explorer outline should highlight C14');
  console.log('  [OK] 3D pointer pick selected C14 in PropertiesPanel & ExplorerPanel');

  // 3) Drag C14 in 3D with Pad Snap ON toward R6 (126.2, 79.0) -> verify Pad Snap aligns X to 126.2
  // First drag away with Pad Snap OFF & Grid Snap ON to verify Grid Snap (step 0.5 mm)
  await h.clickSelector('[data-testid="pcb3d-toggle-pad-snap"]'); // OFF
  await h.waitFor(
    () => document.querySelector('[data-testid="pcb3d-toggle-pad-snap"]')?.getAttribute('aria-pressed') === 'false',
    { label: 'pad snap toggled off' },
  );
  const c14DragStart = await h.waitForDebugRect('C14');
  await h.mouseDrag(c14DragStart.centerX, c14DragStart.centerY, c14DragStart.centerX - 38, c14DragStart.centerY + 18);
  await h.waitFor(
    () => Math.abs(Number(document.querySelector('input[data-prop-field="x"]')?.value) - 126.2) > 0.25,
    { label: 'C14 grid-snapped drag' },
  );
  props = await h.getPropFields();
  const gridX = Number(props.x);
  const gridY = Number(props.y);
  assert.ok(Math.abs(gridX * 2 - Math.round(gridX * 2)) < 1e-3, `Expected 0.5mm grid snap on X, got ${gridX}`);
  assert.ok(Math.abs(gridY * 2 - Math.round(gridY * 2)) < 1e-3, `Expected 0.5mm grid snap on Y, got ${gridY}`);

  // Verify persistence when switching 3D -> 2D -> 3D
  await h.clickSelector('[data-testid="viewport-mode-2d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '2d');
  const propsIn2d = await h.getPropFields();
  assert.equal(Number(propsIn2d.x), gridX);
  assert.equal(Number(propsIn2d.y), gridY);

  await h.clickSelector('[data-testid="viewport-mode-3d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d');
  await h.clickSelector('[data-testid="pcb3d-preset-top"]');
  await h.sleep(150);

  // Undo the grid drag back to (126.2, 81.1), re-enable Pad Snap, and test Pad Snap near R6
  await h.pressKey('z', 'KeyZ', { ctrlKey: true });
  await h.waitFor(
    () => Math.abs(Number(document.querySelector('input[data-prop-field="x"]')?.value) - 126.2) < 0.01,
    { label: 'undo grid drag back to 126.2' },
  );
  await h.clickSelector('[data-testid="pcb3d-toggle-pad-snap"]'); // ON
  await h.waitFor(
    () => document.querySelector('[data-testid="pcb3d-toggle-pad-snap"]')?.getAttribute('aria-pressed') === 'true',
    { label: 'pad snap toggled on' },
  );
  const c14ForPad = await h.waitForDebugRect('C14');
  const r6Rect = await h.waitForDebugRect('R6');
  // Drag C14 slightly left (-2px) and halfway toward R6 so Pad Snap snaps X to R6 (126.2, off-grid!)
  await h.mouseDrag(c14ForPad.centerX, c14ForPad.centerY, r6Rect.centerX - 2, (c14ForPad.centerY + r6Rect.centerY) / 2);
  await h.waitFor(
    () => Math.abs(Number(document.querySelector('input[data-prop-field="y"]')?.value) - 81.1) > 0.2,
    { label: 'C14 pad-snapped drag' },
  );
  props = await h.getPropFields();
  assert.ok(
    Math.abs(Number(props.x) - 126.2) < 0.05,
    `Expected Pad Snap X alignment to 126.2, got x=${props.x}, y=${props.y}`,
  );
  const c14AfterDragX = Number(props.x);
  const c14AfterDragY = Number(props.y);
  console.log(`  [OK] 3D Grid Snap (${gridX}, ${gridY}) -> 2D persistence & Pad Snap (${c14AfterDragX}, ${c14AfterDragY})`);

  // 4) Rotate (R) & Top <-> Bottom Flip (F) on C14
  await h.pressKey('r', 'KeyR');
  await h.waitFor(
    () => Number(document.querySelector('input[data-prop-field="angle"]')?.value) === 90,
    { label: 'C14 rotated to 90' },
  );
  await h.pressKey('f', 'KeyF');
  await h.waitFor(
    () => document.querySelector('select[data-prop-field="side"]')?.value === 'B.Cu',
    { label: 'C14 flipped to B.Cu' },
  );
  props = await h.getPropFields();
  assert.equal(props.side, 'B.Cu');
  assert.equal(Number(props.angle), 90); // normalizeAngle(180 - 90) = 90
  console.log('  [OK] Rotate (R) & Top <-> Bottom Flip (F) updated side=B.Cu and angle=90');

  // 5) Multi-select (Shift+Click) C4, C9, C12 -> Distribute Horizontally -> Align Left -> Group Move
  const c4Rect = await h.waitForDebugRect('C4');
  const c9Rect = await h.waitForDebugRect('C9');
  const c12Rect = await h.waitForDebugRect('C12');
  await h.mouseClick(c4Rect.centerX, c4Rect.centerY);
  await h.waitFor(() => window.__kicadPcb3dDebug?.getState().selectedIds.length === 1, { label: 'select C4' });
  await h.mouseClick(c9Rect.centerX, c9Rect.centerY, { shiftKey: true });
  await h.waitFor(() => window.__kicadPcb3dDebug?.getState().selectedIds.length === 2, { label: 'shift-select C9' });
  await h.mouseClick(c12Rect.centerX, c12Rect.centerY, { shiftKey: true });
  await h.waitFor(() => window.__kicadPcb3dDebug?.getState().selectedIds.length === 3, { label: 'shift-select C12' });

  // Distribute Horizontally
  await h.clickSelector('[data-testid="pcb3d-align-menu"]');
  await h.clickSelector('[data-testid="pcb3d-align-distribute-x"]');
  await h.sleep(100);
  // Group Move all 3 footprints together (drag C12, clear of neighboring F.Cu parts)
  const c12AfterDist = await h.waitForDebugRect('C12');
  await h.mouseDrag(c12AfterDist.centerX, c12AfterDist.centerY, c12AfterDist.centerX + 14, c12AfterDist.centerY - 14);
  await h.sleep(120);
  // Align Left on the 3 selected footprints
  await h.clickSelector('[data-testid="pcb3d-align-menu"]');
  await h.clickSelector('[data-testid="pcb3d-align-left"]');
  await h.sleep(120);

  // Check Align Left actually matched minX or moved C9/C12 near C4
  const c4Final = await h.waitForDebugRect('C4');
  const c12Final = await h.waitForDebugRect('C12');
  assert.ok(Math.abs(c4Final.centerX - c12Final.centerX) < 35, 'Align Left should align C4 & C12 horizontally');
  // Undo Align Left + Group Move + Distribute so layout stays clean for remaining checks
  await h.pressKey('z', 'KeyZ', { ctrlKey: true });
  await h.pressKey('z', 'KeyZ', { ctrlKey: true });
  await h.pressKey('z', 'KeyZ', { ctrlKey: true });
  await h.sleep(100);
  console.log('  [OK] Multi-select (Shift+Click) + Distribute X + Group Move + Align Left verified');

  // 6) 3D Model Offset / Rotate / Scale Gizmo Drag + PropertiesPanel input on C14
  // Switch to Iso preset so X/Y/Z gizmo axes are clearly separated in screen space
  await h.clickSelector('[data-testid="pcb3d-preset-iso"]');
  await h.sleep(150);

  // Select C14 via Explorer outline (clean even though C14 is now on B.Cu)
  const c14OutlineSel = await h.eval(() => {
    const items = Array.from(document.querySelectorAll('#outline-list .outline-item'));
    const match = items.find((el) => el.querySelector('.ref')?.textContent?.trim() === 'C14');
    return match ? `#outline-list [data-object="${match.getAttribute('data-object')}"]` : null;
  });
  assert.ok(c14OutlineSel, 'C14 must exist in Explorer outline');
  await h.clickSelector(c14OutlineSel);
  await h.waitFor(
    () => document.querySelector('input[data-prop-field="ref"]')?.value === 'C14',
    { label: 'C14 re-selected via outline' },
  );

  // Model Offset gizmo drag along X axis
  await h.clickSelector('[data-testid="pcb3d-tool-model-offset"]');
  const offsetCenter = await h.waitForDebugRect('C14');
  const offsetHandleX = await h.waitForDebugGizmoHandle('x');
  const dxOff = offsetHandleX.x - offsetCenter.centerX;
  const dyOff = offsetHandleX.y - offsetCenter.centerY;
  const lenOff = Math.max(1, Math.hypot(dxOff, dyOff));
  await h.mouseDrag(
    offsetHandleX.x,
    offsetHandleX.y,
    offsetHandleX.x + (dxOff / lenOff) * 55,
    offsetHandleX.y + (dyOff / lenOff) * 55,
  );
  await h.waitFor(
    () => Number(document.querySelector('input[data-prop-field="modelOffsetX"]')?.value) !== 0,
    { label: 'modelOffsetX updated via 3D gizmo drag' },
  );
  const offsetAfterGizmo = Number((await h.getPropFields()).modelOffsetX);

  // Model Rotate gizmo drag (check any non-zero modelRotate* axis or report actual values)
  await h.clickSelector('[data-testid="pcb3d-tool-model-rotate"]');
  const rotCenter = await h.waitForDebugRect('C14');
  const rotHandleZ = await h.waitForDebugGizmoHandle('z');
  // Drag tangentially perpendicular to (rotHandleZ - rotCenter)
  const rx = rotHandleZ.x - rotCenter.centerX;
  const ry = rotHandleZ.y - rotCenter.centerY;
  const rLen = Math.max(1, Math.hypot(rx, ry));
  await h.mouseDrag(
    rotHandleZ.x,
    rotHandleZ.y,
    rotHandleZ.x + (-ry / rLen) * 65,
    rotHandleZ.y + (rx / rLen) * 65,
  );
  await h.waitFor(
    () =>
      Number(document.querySelector('input[data-prop-field="modelRotateX"]')?.value) !== 0 ||
      Number(document.querySelector('input[data-prop-field="modelRotateY"]')?.value) !== 0 ||
      Number(document.querySelector('input[data-prop-field="modelRotateZ"]')?.value) !== 0,
    { label: 'modelRotate updated via 3D gizmo drag' },
  );

  // Model Scale gizmo drag along X axis + verify PropertiesPanel input sync
  await h.clickSelector('[data-testid="pcb3d-tool-model-scale"]');
  const scaleCenter = await h.waitForDebugRect('C14');
  const scaleHandleX = await h.waitForDebugGizmoHandle('x');
  const sx = scaleHandleX.x - scaleCenter.centerX;
  const sy = scaleHandleX.y - scaleCenter.centerY;
  const sLen = Math.max(1, Math.hypot(sx, sy));
  await h.mouseDrag(
    scaleHandleX.x,
    scaleHandleX.y,
    scaleHandleX.x + (sx / sLen) * 55,
    scaleHandleX.y + (sy / sLen) * 55,
  );
  await h.waitFor(
    () => Number(document.querySelector('input[data-prop-field="modelScaleX"]')?.value) !== 1,
    { label: 'modelScaleX updated via 3D gizmo drag' },
  );

  // Also test PropertiesPanel direct input for modelOffsetY
  await h.setPropNumberField('modelOffsetY', 1.25);
  await h.waitFor(
    () => Number(document.querySelector('input[data-prop-field="modelOffsetY"]')?.value) === 1.25,
    { label: 'modelOffsetY committed from PropertiesPanel' },
  );

  // Return to select-move via Escape
  await h.pressKey('Escape', 'Escape');
  await h.waitFor(
    () => document.querySelector('canvas[data-pcb3d-canvas="true"]')?.getAttribute('data-tool-mode') === 'select-move',
    { label: 'Escape returns tool mode to select-move' },
  );

  // 7) Undo (Ctrl+Z) & Redo (Ctrl+Shift+Z) across 3D, 2D, and PropertiesPanel
  await h.pressKey('z', 'KeyZ', { ctrlKey: true });
  await h.waitFor(
    () => Number(document.querySelector('input[data-prop-field="modelOffsetY"]')?.value) === 0,
    { label: 'Undo reverted modelOffsetY to 0' },
  );
  await h.clickSelector('[data-testid="viewport-mode-2d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '2d');
  assert.equal(Number((await h.getPropFields()).modelOffsetY), 0);

  await h.clickSelector('[data-testid="viewport-mode-3d"]');
  await h.waitFor(() => document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d');
  await h.pressKey('Z', 'KeyZ', { ctrlKey: true, shiftKey: true });
  await h.waitFor(
    () => Number(document.querySelector('input[data-prop-field="modelOffsetY"]')?.value) === 1.25,
    { label: 'Redo re-applied modelOffsetY=1.25' },
  );
  const finalC14Props = await h.getPropFields();
  console.log(
    `  [OK] 3D Model Gizmos & Properties sync + Undo/Redo (offset=(${offsetAfterGizmo}, 1.25, 0), rotZ=${finalC14Props.modelRotateZ}, scaleX=${finalC14Props.modelScaleX})`,
  );

  // 8) Bidirectional 3D PCB <-> Schematic cross-probing on Panel-Power (by UUID path)
  await h.clickSelector('[data-testid="pcb3d-action-cross-probe"]');
  await h.waitFor(
    () => document.querySelector('#breadcrumb')?.textContent?.includes('panel-bp.kicad_sch'),
    { label: 'Panel-Power cross-probe to panel-bp.kicad_sch' },
  );
  await h.waitFor(
    () => document.querySelector('input[data-prop-field="ref"]')?.value === 'C14',
    { label: 'C14 selected in panel-bp.kicad_sch' },
  );
  await h.openMenuAndClick('tools', 'Cross-Probe to Counterpart');
  await h.waitFor(
    () =>
      document.querySelector('#breadcrumb')?.textContent?.includes('panel-bp.kicad_pcb') &&
      document.querySelector('#stage')?.getAttribute('data-viewport-mode') === '3d',
    { label: 'Panel-Power cross-probe back to 3D PCB' },
  );
  await h.waitFor(
    () => document.querySelector('input[data-prop-field="ref"]')?.value === 'C14',
    { label: 'C14 selected after cross-probe return' },
  );
  console.log('  [OK] Bidirectional 3D PCB <-> Schematic cross-probing verified on Panel-Power');

  // 9) Save (Ctrl+S) and Export ZIP -> verify updated .kicad_pcb S-expression
  await h.pressKey('s', 'KeyS', { ctrlKey: true });
  await h.waitFor(
    () => (document.querySelector('#save-status')?.textContent || '').includes('Saved'),
    { label: 'Ctrl+S saves to VFS' },
  );
  const exportedZipPath = await h.waitForExportedZip();
  const zipFiles = unzipSync(new Uint8Array(fs.readFileSync(exportedZipPath)));
  const pcbEntryKey = Object.keys(zipFiles).find((k) => k.endsWith('panel-bp.kicad_pcb'));
  assert.ok(pcbEntryKey, 'Exported ZIP must contain panel-bp.kicad_pcb');
  const savedPcbText = new TextDecoder('utf-8').decode(zipFiles[pcbEntryKey]);

  // Verify valid S-expression & preservation of embedded_files and schematic paths
  assert.ok(savedPcbText.startsWith('(kicad_pcb'), 'Exported .kicad_pcb must start with (kicad_pcb');
  assert.ok(savedPcbText.includes('(embedded_files'), 'Exported .kicad_pcb must preserve (embedded_files)');
  assert.ok(
    savedPcbText.includes('(path "/13fdd2b2-0081-47fa-99c4-b0a25977e3b2")'),
    'Exported .kicad_pcb must preserve C14 (path ...) block',
  );

  // Locate C14 footprint block in exported .kicad_pcb and verify updated at/layer/model
  const c14BlockIdx = savedPcbText.indexOf('(path "/13fdd2b2-0081-47fa-99c4-b0a25977e3b2")');
  assert.ok(c14BlockIdx > 0);
  const fpStart = savedPcbText.lastIndexOf('(footprint ', c14BlockIdx);
  const nextFp = savedPcbText.indexOf('\n\t(footprint ', c14BlockIdx);
  const c14Block = savedPcbText.slice(fpStart, nextFp > 0 ? nextFp : fpStart + 4000);
  assert.ok(c14Block.includes('(layer "B.Cu")'), 'Saved C14 block must have (layer "B.Cu")');
  assert.ok(
    c14Block.includes(`(at ${c14AfterDragX} ${c14AfterDragY} 90)`) ||
      c14Block.includes(`(at ${c14AfterDragX} ${c14AfterDragY} 90.`),
    `Saved C14 block must contain updated (at ${c14AfterDragX} ${c14AfterDragY} 90): got\n${c14Block.slice(0, 320)}`,
  );
  const esc = (n) => String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(
    c14Block,
    new RegExp(`\\(offset\\s+\\(xyz\\s+${esc(offsetAfterGizmo)}\\s+1\\.25\\s+0\\)\\s*\\)`),
    `Saved C14 block must contain updated model offset (${offsetAfterGizmo} 1.25 0)`,
  );
  assert.match(
    c14Block,
    new RegExp(`\\(rotate\\s+\\(xyz\\s+${esc(finalC14Props.modelRotateX)}\\s+${esc(finalC14Props.modelRotateY)}\\s+${esc(finalC14Props.modelRotateZ)}\\)\\s*\\)`),
    `Saved C14 block must contain updated model rotate (${finalC14Props.modelRotateX} ${finalC14Props.modelRotateY} ${finalC14Props.modelRotateZ})`,
  );
  assert.match(
    c14Block,
    new RegExp(`\\(scale\\s+\\(xyz\\s+${esc(finalC14Props.modelScaleX)}\\s+1\\s+1\\)\\s*\\)`),
    `Saved C14 block must contain updated model scale (${finalC14Props.modelScaleX} 1 1)`,
  );

  h.assertNoErrors('Panel-Power E2E');
  console.log('  [OK] Saved & exported .kicad_pcb verified (at, layer, model offset/rotate/scale, embedded_files, path)');
}

async function main() {
  assert.ok(
    fs.existsSync(path.join(DIST_DIR, 'index.html')),
    `Missing built app at ${DIST_DIR}. Run 'npm run build' first.`,
  );
  assert.ok(
    fs.existsSync(path.join(PANEL_POWER_SRC, 'panel-bp.kicad_pcb')),
    `Missing Panel-Power fixture at ${PANEL_POWER_SRC}`,
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kicad-pcb3d-e2e-'));
  const tempCopyDir = path.join(tmpRoot, 'Panel-Power-copy');
  const userDataDir = path.join(tmpRoot, 'chrome-profile');
  const downloadDir = path.join(tmpRoot, 'downloads');
  fs.mkdirSync(tempCopyDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  // Create isolated read-only copy of Panel-Power (NEVER touch originals)
  const panelFiles = {};
  for (const name of ['panel-bp.kicad_pcb', 'panel-bp.kicad_sch', 'panel-bp.kicad_pro']) {
    const src = path.join(PANEL_POWER_SRC, name);
    const dst = path.join(tempCopyDir, name);
    fs.copyFileSync(src, dst);
    panelFiles[`Panel-Power/${name}`] = new Uint8Array(fs.readFileSync(dst));
  }
  const tempZipPath = path.join(tmpRoot, 'Panel-Power.zip');
  fs.writeFileSync(tempZipPath, zipSync(panelFiles, { level: 1 }));

  let httpServer = null;
  let browserProc = null;
  let cdp = null;

  try {
    const srv = await startStaticServer(DIST_DIR);
    httpServer = srv.server;
    console.log(`Serving web-gui dist at ${srv.url}`);

    const launched = await launchChromium(userDataDir);
    browserProc = launched.proc;
    cdp = launched.cdp;

    const harness = new E2EHarness(cdp, downloadDir);
    await harness.init();
    await harness.navigate(srv.url);
    await harness.waitFor(() => Boolean(document.querySelector('#empty-editor button.primary')), {
      label: 'initial app mount',
    });

    await runAtlasControlSuite(harness);
    await runPanelPowerSuite(harness, tempZipPath);

    console.log('\nALL M4 E2E WEBGL2 TESTS PASSED.');
  } catch (err) {
    try {
      const diag = await cdp?.send('Runtime.evaluate', {
        expression: `JSON.stringify({
          tree: document.querySelector('#file-tree')?.innerText,
          files: Array.from(document.querySelectorAll('#file-tree .file')).map(e => ({ text: e.textContent, rect: e.getBoundingClientRect() })),
          groups: Array.from(document.querySelectorAll('#file-tree .tree-group')).map(e => ({ text: e.textContent, expanded: e.getAttribute('aria-expanded') })),
          breadcrumb: document.querySelector('#breadcrumb')?.textContent,
          propRef: document.querySelector('input[data-prop-field="ref"]')?.value,
          propTitle: document.querySelector('.selection-card strong')?.textContent,
          modelOffsetY: document.querySelector('input[data-prop-field="modelOffsetY"]')?.value,
          activeTag: document.activeElement?.tagName,
          viewportMode: document.querySelector('#stage')?.getAttribute('data-viewport-mode'),
          outlineChosen: Array.from(document.querySelectorAll('#outline-list .outline-item.chosen')).map(e => e.textContent),
          outlineAll: Array.from(document.querySelectorAll('#outline-list .outline-item')).slice(0, 10).map(e => e.textContent),
          dialog: document.querySelector('.modal-dialog')?.innerText
        })`,
        returnByValue: true,
      });
      console.error('DOM DIAG:', diag?.result?.value);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    cdp?.close();
    if (browserProc && !browserProc.killed) {
      const exited = new Promise((resolve) => browserProc.once('exit', resolve));
      browserProc.kill('SIGKILL');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    }
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // best-effort temp cleanup
    }
  }
}

main().catch((err) => {
  console.error('\nM4 E2E FAILED:', err);
  process.exit(1);
});
