import * as THREE from 'three';
import type {
  Pcb3dEmbeddedFile,
  Pcb3dFootprint,
  Pcb3dModelSpec,
  Pcb3dPadSpec,
} from '@kicad-web-gui/protocol';
import { kicadModelSpecToThreeTransform } from './coords';

export type ModelBytesResolver = (modelPath: string) => Uint8Array | string | null | undefined;

export interface ParsedVrmlShape {
  geometry: THREE.BufferGeometry;
  color: number;
  emissive: number;
  opacity: number;
  roughness: number;
  metalness: number;
}

const textDecoder = new TextDecoder('utf-8', { fatal: false });

function decodeModelBytes(raw: Uint8Array | string | null | undefined): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') return raw;
  if (raw.byteLength === 0) return null;
  return textDecoder.decode(raw);
}

/**
 * Resolve plain-text VRML 2.0 source if available from either `resolveModelBytes`
 * or `embeddedFiles`. Zstd-compressed `|KLUv/...|` blocks and missing external
 * `.step`/`.wrl` files return `null` cleanly so procedural fallback takes over.
 */
export function resolvePlainVrmlSource(
  modelPath: string,
  embeddedFiles: ReadonlyArray<Pcb3dEmbeddedFile>,
  resolveModelBytes?: ModelBytesResolver,
): string | null {
  if (resolveModelBytes) {
    const text = decodeModelBytes(resolveModelBytes(modelPath));
    if (text && /^#VRML\s+V2\.0/i.test(text.trimStart())) {
      return text;
    }
  }
  if (modelPath.startsWith('kicad-embed://')) {
    const name = modelPath.slice('kicad-embed://'.length);
    const entry = embeddedFiles.find((ef) => ef.name === name);
    if (entry && entry.dataRaw && !entry.dataRaw.startsWith('|KLUv/')) {
      const trimmed = entry.dataRaw.trimStart();
      if (/^#VRML\s+V2\.0/i.test(trimmed)) {
        return entry.dataRaw;
      }
    }
  }
  return null;
}

// ============================================================================
// Lightweight Plain-Text VRML 2.0 (.wrl) Parser
// ============================================================================

function tokenizeVrml(source: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',') {
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let s = '"';
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          s += source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        s += source[i];
        i++;
      }
      tokens.push(s + '"');
      continue;
    }
    const start = i;
    while (i < len) {
      const c = source[i];
      if (
        c === ' ' ||
        c === '\t' ||
        c === '\n' ||
        c === '\r' ||
        c === ',' ||
        c === '{' ||
        c === '}' ||
        c === '[' ||
        c === ']' ||
        c === '#'
      ) {
        break;
      }
      i++;
    }
    tokens.push(source.slice(start, i));
  }
  return tokens;
}

interface VrmlNode {
  type: string;
  fields: Record<string, VrmlValue>;
}

type VrmlValue = number | string | boolean | VrmlNode | VrmlValue[];

class VrmlParser {
  private pos = 0;
  private defs = new Map<string, VrmlNode>();

  constructor(private readonly tokens: string[]) {}

  parseScene(): VrmlNode[] {
    const nodes: VrmlNode[] = [];
    while (this.pos < this.tokens.length) {
      const node = this.parseNodeOrUse();
      if (node) {
        nodes.push(node);
      } else {
        this.pos++;
      }
    }
    return nodes;
  }

  private peek(): string | undefined {
    return this.tokens[this.pos];
  }

  private next(): string | undefined {
    return this.tokens[this.pos++];
  }

  private parseNodeOrUse(): VrmlNode | null {
    const tok = this.peek();
    if (!tok || tok === '}' || tok === ']') return null;

    if (tok === 'DEF') {
      this.next();
      const defName = this.next() ?? '';
      const node = this.parseNodeOrUse();
      if (node && defName) {
        this.defs.set(defName, node);
      }
      return node;
    }

    if (tok === 'USE') {
      this.next();
      const useName = this.next() ?? '';
      return this.defs.get(useName) ?? null;
    }

    const typeName = this.next()!;
    if (this.peek() !== '{') {
      return null;
    }
    this.next(); // '{'
    const fields: Record<string, VrmlValue> = {};

    while (this.pos < this.tokens.length && this.peek() !== '}') {
      const fieldName = this.next();
      if (!fieldName) break;
      if (fieldName === 'DEF' || fieldName === 'USE') {
        this.pos--;
        const child = this.parseNodeOrUse();
        if (child) {
          const list = Array.isArray(fields.children) ? fields.children : [];
          list.push(child);
          fields.children = list;
        }
        continue;
      }
      if (fieldName === 'ROUTE' || fieldName === 'PROTO' || fieldName === 'EXTERNPROTO') {
        this.skipStatement();
        continue;
      }
      fields[fieldName] = this.parseFieldValue(fieldName);
    }
    if (this.peek() === '}') this.next();
    return { type: typeName, fields };
  }

  private skipStatement(): void {
    while (this.pos < this.tokens.length) {
      const t = this.peek();
      if (t === '}' || t === 'DEF' || t === 'Transform' || t === 'Shape' || t === 'Group') {
        break;
      }
      this.next();
    }
  }

  private parseFieldValue(fieldName: string): VrmlValue {
    const tok = this.peek();
    if (tok === '[') {
      this.next();
      const arr: VrmlValue[] = [];
      while (this.pos < this.tokens.length && this.peek() !== ']') {
        const cur = this.peek()!;
        if (
          cur === 'DEF' ||
          cur === 'USE' ||
          this.tokens[this.pos + 1] === '{'
        ) {
          const n = this.parseNodeOrUse();
          if (n) arr.push(n);
        } else {
          arr.push(this.parseScalar(this.next()!));
        }
      }
      if (this.peek() === ']') this.next();
      return arr;
    }

    if (tok === 'DEF' || tok === 'USE' || this.tokens[this.pos + 1] === '{') {
      return this.parseNodeOrUse() ?? '';
    }

    // Multi-component fixed vectors
    const vecCounts: Record<string, number> = {
      translation: 3,
      scale: 3,
      center: 3,
      diffuseColor: 3,
      emissiveColor: 3,
      specularColor: 3,
      size: 3,
      rotation: 4,
      scaleOrientation: 4,
    };
    const count = vecCounts[fieldName];
    if (count) {
      const vec: number[] = [];
      for (let i = 0; i < count; i++) {
        const val = Number(this.next());
        vec.push(Number.isFinite(val) ? val : 0);
      }
      return vec;
    }

    return this.parseScalar(this.next() ?? '');
  }

  private parseScalar(tok: string): number | string | boolean {
    if (tok === 'TRUE') return true;
    if (tok === 'FALSE') return false;
    if (tok.startsWith('"') && tok.endsWith('"')) {
      return tok.slice(1, -1);
    }
    const num = Number(tok);
    if (Number.isFinite(num)) return num;
    return tok;
  }
}

function toNumArray(val: VrmlValue | undefined): number[] {
  if (!Array.isArray(val)) return [];
  const out: number[] = [];
  for (const item of val) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      out.push(item);
    }
  }
  return out;
}

function vrmlColorToHex(val: VrmlValue | undefined, fallback: number): number {
  const nums = toNumArray(val);
  if (nums.length < 3) return fallback;
  const c = new THREE.Color(
    Math.min(1, Math.max(0, nums[0])),
    Math.min(1, Math.max(0, nums[1])),
    Math.min(1, Math.max(0, nums[2])),
  );
  return c.getHex();
}

function buildIndexedFaceSetGeometry(
  ifsNode: VrmlNode,
  unitScaleMm: number,
): THREE.BufferGeometry | null {
  const coordNode = ifsNode.fields.coord as VrmlNode | undefined;
  if (!coordNode || !coordNode.fields) return null;
  const pts = toNumArray(coordNode.fields.point);
  const indices = toNumArray(ifsNode.fields.coordIndex);
  if (pts.length < 9 || indices.length < 3) return null;

  const positions: number[] = [];
  let face: number[] = [];

  const flushFace = () => {
    if (face.length >= 3) {
      const i0 = face[0];
      for (let k = 1; k + 1 < face.length; k++) {
        const i1 = face[k];
        const i2 = face[k + 1];
        if (
          i0 * 3 + 2 < pts.length &&
          i1 * 3 + 2 < pts.length &&
          i2 * 3 + 2 < pts.length
        ) {
          // KiCad VRML: (X, Y_up, Z_normal) -> Three.js (X, Z_normal, -Y_up)
          positions.push(
            pts[i0 * 3] * unitScaleMm,
            pts[i0 * 3 + 2] * unitScaleMm,
            -pts[i0 * 3 + 1] * unitScaleMm,
            pts[i1 * 3] * unitScaleMm,
            pts[i1 * 3 + 2] * unitScaleMm,
            -pts[i1 * 3 + 1] * unitScaleMm,
            pts[i2 * 3] * unitScaleMm,
            pts[i2 * 3 + 2] * unitScaleMm,
            -pts[i2 * 3 + 1] * unitScaleMm,
          );
        }
      }
    }
    face = [];
  };

  for (const idx of indices) {
    if (idx < 0) {
      flushFace();
    } else {
      face.push(idx);
    }
  }
  flushFace();

  if (positions.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

function buildVrmlGeometryNode(
  geomNode: VrmlNode,
  unitScaleMm: number,
): THREE.BufferGeometry | null {
  if (geomNode.type === 'IndexedFaceSet') {
    return buildIndexedFaceSetGeometry(geomNode, unitScaleMm);
  }
  if (geomNode.type === 'Box') {
    const size = toNumArray(geomNode.fields.size);
    const sx = (size[0] ?? 2) * unitScaleMm;
    const sy = (size[1] ?? 2) * unitScaleMm;
    const sz = (size[2] ?? 2) * unitScaleMm;
    return new THREE.BoxGeometry(sx, sz, sy);
  }
  if (geomNode.type === 'Cylinder') {
    const r = (typeof geomNode.fields.radius === 'number' ? geomNode.fields.radius : 1) * unitScaleMm;
    const h = (typeof geomNode.fields.height === 'number' ? geomNode.fields.height : 2) * unitScaleMm;
    // VRML cylinder is along +Y_vrml; map so height aligns cleanly
    const geo = new THREE.CylinderGeometry(r, r, h, 20);
    geo.rotateX(Math.PI / 2);
    return geo;
  }
  if (geomNode.type === 'Sphere') {
    const r = (typeof geomNode.fields.radius === 'number' ? geomNode.fields.radius : 1) * unitScaleMm;
    return new THREE.SphereGeometry(r, 16, 12);
  }
  return null;
}

function buildVrmlNodeObject(
  node: VrmlNode,
  unitScaleMm: number,
): THREE.Object3D | null {
  if (node.type === 'Transform' || node.type === 'Group') {
    const group = new THREE.Group();
    if (node.type === 'Transform') {
      const tr = toNumArray(node.fields.translation);
      if (tr.length >= 3) {
        group.position.set(tr[0] * unitScaleMm, tr[2] * unitScaleMm, -tr[1] * unitScaleMm);
      }
      const rot = toNumArray(node.fields.rotation);
      if (rot.length >= 4 && Math.abs(rot[3]) > 1e-6) {
        const axis = new THREE.Vector3(rot[0], rot[2], -rot[1]).normalize();
        if (axis.lengthSq() > 0) {
          group.quaternion.setFromAxisAngle(axis, rot[3]);
        }
      }
      const sc = toNumArray(node.fields.scale);
      if (sc.length >= 3) {
        group.scale.set(sc[0], sc[2], sc[1]);
      }
    }
    const children = Array.isArray(node.fields.children) ? node.fields.children : [];
    for (const ch of children) {
      if (ch && typeof ch === 'object' && 'type' in ch) {
        const obj = buildVrmlNodeObject(ch as VrmlNode, unitScaleMm);
        if (obj) group.add(obj);
      }
    }
    return group;
  }

  if (node.type === 'Shape') {
    const geomNode = node.fields.geometry as VrmlNode | undefined;
    if (!geomNode || !geomNode.type) return null;
    const geometry = buildVrmlGeometryNode(geomNode, unitScaleMm);
    if (!geometry) return null;

    const app = node.fields.appearance as VrmlNode | undefined;
    const matNode = app?.fields?.material as VrmlNode | undefined;
    const diffuse = vrmlColorToHex(matNode?.fields?.diffuseColor, 0x3b4048);
    const emissive = vrmlColorToHex(matNode?.fields?.emissiveColor, 0x000000);
    const transparency =
      typeof matNode?.fields?.transparency === 'number'
        ? Math.min(1, Math.max(0, matNode.fields.transparency))
        : 0;
    const shininess =
      typeof matNode?.fields?.shininess === 'number' ? matNode.fields.shininess : 0.25;

    const material = new THREE.MeshStandardMaterial({
      color: diffuse,
      emissive,
      roughness: Math.max(0.15, 1 - shininess * 0.7),
      metalness: shininess > 0.5 ? 0.5 : 0.15,
      transparent: transparency > 0.01,
      opacity: 1 - transparency,
      side: THREE.DoubleSide,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  return null;
}

/**
 * Parse a plain-text VRML 2.0 (`.wrl`) file into a Three.js `Group`.
 * KiCad `.wrl` models use 1 unit = 2.54 mm (0.1 inch) by convention.
 */
export function parseVrml2ToGroup(
  source: string,
  unitScaleMm = 2.54,
): THREE.Group | null {
  if (!/^#VRML\s+V2\.0/i.test(source.trimStart())) {
    return null;
  }
  const tokens = tokenizeVrml(source);
  const parser = new VrmlParser(tokens);
  const rootNodes = parser.parseScene();
  if (rootNodes.length === 0) return null;

  const root = new THREE.Group();
  let meshCount = 0;
  for (const node of rootNodes) {
    const obj = buildVrmlNodeObject(node, unitScaleMm);
    if (obj) {
      obj.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) meshCount++;
      });
      root.add(obj);
    }
  }
  if (meshCount === 0) return null;
  return root;
}

// ============================================================================
// Procedural KiCad-Accurate 3D Component Geometry
// ============================================================================

export type ProceduralPackageKind =
  | 'resistor'
  | 'capacitor'
  | 'electrolytic'
  | 'led'
  | 'inductor'
  | 'diode'
  | 'ic'
  | 'connector'
  | 'crystal'
  | 'module'
  | 'generic';

export function classifyProceduralPackage(
  fp: Pcb3dFootprint,
  modelPath = '',
): ProceduralPackageKind {
  const lib = `${fp.footprintLibId} ${modelPath}`.toUpperCase();
  const val = fp.value.toUpperCase();
  const ref = fp.ref.toUpperCase();

  if (lib.includes('CP_ELEC') || lib.includes('ELEC') || lib.includes('RADIAL_D')) {
    return 'electrolytic';
  }
  if (lib.includes('LED') || val.includes('LED') || val.includes('STATUS') || lib.includes('KP-2012')) {
    return 'led';
  }
  if (lib.includes('SCWN') || lib.includes('DCWN') || lib.includes('MODULE') || lib.includes('TRACO')) {
    return 'module';
  }
  if (
    lib.includes('PINHEADER') ||
    lib.includes('USB') ||
    lib.includes('CONN') ||
    lib.includes('TERMINAL') ||
    lib.includes('DS1004') ||
    ref.startsWith('J') ||
    ref.startsWith('P')
  ) {
    return 'connector';
  }
  if (lib.includes('CRYSTAL') || ref.startsWith('Y') || ref.startsWith('X')) {
    return 'crystal';
  }
  if (lib.includes('SRP') || lib.includes('INDUCTOR') || (ref.startsWith('L') && fp.pads.length <= 2)) {
    return 'inductor';
  }
  if (
    lib.includes('BRIDGE') ||
    lib.includes('DIODE') ||
    lib.includes('D_SMB') ||
    lib.includes('D_SMA') ||
    lib.includes('D_SMC') ||
    ref.startsWith('D')
  ) {
    return 'diode';
  }
  if (
    lib.includes('QFP') ||
    lib.includes('QFN') ||
    lib.includes('HVSSOP') ||
    lib.includes('SOIC') ||
    lib.includes('TSSOP') ||
    lib.includes('SOP') ||
    lib.includes('SOT') ||
    fp.pads.length >= 4
  ) {
    return 'ic';
  }
  if (lib.includes('R_') || ref.startsWith('R')) {
    return 'resistor';
  }
  if (lib.includes('C_') || ref.startsWith('C')) {
    return 'capacitor';
  }
  return 'generic';
}

interface UnflippedMetrics {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  width: number;
  depth: number;
  centerX: number;
  centerZ: number;
  pads: Array<{ x: number; z: number; w: number; d: number; isTht: boolean; drill: number }>;
}

function extractUnflippedMetrics(fp: Pcb3dFootprint): UnflippedMetrics {
  const ySign = fp.layer === 'B.Cu' ? -1 : 1;

  // Prefer F.Fab / B.Fab bounds if present, else pad span, else boundsLocalMm
  const fabGraphics = fp.graphics.filter((g) => g.layer === 'F.Fab' || g.layer === 'B.Fab');
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  const expand = (x: number, z: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  };

  for (const g of fabGraphics) {
    if (g.kind === 'circle' && g.pointsMm.length >= 2) {
      const [cx, cy] = g.pointsMm[0];
      const [ex, ey] = g.pointsMm[1];
      const r = Math.hypot(ex - cx, ey - cy);
      expand(cx - r, ySign * cy - r);
      expand(cx + r, ySign * cy + r);
    } else {
      for (const [px, py] of g.pointsMm) {
        expand(px, ySign * py);
      }
    }
  }

  const pads = fp.pads.map((p: Pcb3dPadSpec) => ({
    x: p.xMm,
    z: ySign * p.yMm,
    w: Math.max(0.2, p.widthMm),
    d: Math.max(0.2, p.heightMm),
    isTht: p.padType === 'thru_hole' || p.padType === 'np_thru_hole',
    drill: p.drillMm || 0.8,
  }));

  if (!Number.isFinite(minX)) {
    if (pads.length > 0) {
      for (const p of pads) {
        expand(p.x - p.w / 2, p.z - p.d / 2);
        expand(p.x + p.w / 2, p.z + p.d / 2);
      }
    } else {
      const b = fp.boundsLocalMm;
      const zA = ySign * b.minY;
      const zB = ySign * b.maxY;
      minX = b.minX;
      maxX = b.maxX;
      minZ = Math.min(zA, zB);
      maxZ = Math.max(zA, zB);
    }
  }

  const width = Math.max(0.6, maxX - minX);
  const depth = Math.max(0.6, maxZ - minZ);
  return {
    minX,
    maxX,
    minZ,
    maxZ,
    width,
    depth,
    centerX: (minX + maxX) / 2,
    centerZ: (minZ + maxZ) / 2,
    pads,
  };
}

function makeMat(
  color: number,
  options: { roughness?: number; metalness?: number; opacity?: number; emissive?: number } = {},
): THREE.MeshStandardMaterial {
  const opacity = options.opacity ?? 1;
  return new THREE.MeshStandardMaterial({
    color,
    roughness: options.roughness ?? 0.55,
    metalness: options.metalness ?? 0.1,
    emissive: options.emissive ?? 0x000000,
    transparent: opacity < 1,
    opacity,
  });
}

function addBox(
  parent: THREE.Group,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(Math.max(0.05, w), Math.max(0.05, h), Math.max(0.05, d)),
    mat,
  );
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function addCylinder(
  parent: THREE.Group,
  rTop: number,
  rBottom: number,
  h: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  segments = 24,
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(
      Math.max(0.03, rTop),
      Math.max(0.03, rBottom),
      Math.max(0.05, h),
      segments,
    ),
    mat,
  );
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

/**
 * Build a rich procedural KiCad-accurate 3D component body group in `sideFlipGroup`
 * space (`+Y_3d` outward from PCB surface, centered around `(0, 0, 0)` when
 * `anchorCentered === true` or positioned at footprint local coordinates when
 * `anchorCentered === false`).
 */
export function buildProceduralComponentGroup(
  fp: Pcb3dFootprint,
  modelPath = '',
  anchorCentered = true,
): THREE.Group {
  const kind = classifyProceduralPackage(fp, modelPath);
  const metrics = extractUnflippedMetrics(fp);
  const offsetX = anchorCentered ? -metrics.centerX : 0;
  const offsetZ = anchorCentered ? -metrics.centerZ : 0;
  const cx = metrics.centerX + offsetX;
  const cz = metrics.centerZ + offsetZ;
  const w = metrics.width;
  const d = metrics.depth;

  const group = new THREE.Group();
  const metalMat = makeMat(0xcfd5dd, { roughness: 0.25, metalness: 0.88 });
  const goldMat = makeMat(0xd9b24c, { roughness: 0.24, metalness: 0.9 });
  const darkPlasticMat = makeMat(0x1f2329, { roughness: 0.65, metalness: 0.08 });
  const markMat = makeMat(0xb6bec8, { roughness: 0.45, metalness: 0.1 });

  if (kind === 'resistor' || kind === 'capacitor' || kind === 'led') {
    const horizontal = w >= d;
    const length = Math.max(w, d, 1.0);
    const breadth = Math.min(w, d);
    const bodyThick = Math.max(0.45, Math.min(1.1, breadth * 0.68));
    const capLen = Math.max(0.22, length * 0.18);
    const coreLen = Math.max(0.3, length - capLen * 2);

    if (kind === 'resistor') {
      const ceramicMat = makeMat(0xd7d1c3, { roughness: 0.6, metalness: 0.05 });
      const coatMat = makeMat(0x23272e, { roughness: 0.48, metalness: 0.08 });
      if (horizontal) {
        addBox(group, coreLen, bodyThick * 0.85, breadth, cx, bodyThick * 0.43, cz, ceramicMat);
        addBox(group, coreLen, bodyThick * 0.22, breadth * 0.96, cx, bodyThick * 0.9, cz, coatMat);
        addBox(group, capLen, bodyThick * 1.02, breadth * 1.02, cx - (coreLen + capLen) / 2, bodyThick * 0.51, cz, metalMat);
        addBox(group, capLen, bodyThick * 1.02, breadth * 1.02, cx + (coreLen + capLen) / 2, bodyThick * 0.51, cz, metalMat);
      } else {
        addBox(group, breadth, bodyThick * 0.85, coreLen, cx, bodyThick * 0.43, cz, ceramicMat);
        addBox(group, breadth * 0.96, bodyThick * 0.22, coreLen, cx, bodyThick * 0.9, cz, coatMat);
        addBox(group, breadth * 1.02, bodyThick * 1.02, capLen, cx, bodyThick * 0.51, cz - (coreLen + capLen) / 2, metalMat);
        addBox(group, breadth * 1.02, bodyThick * 1.02, capLen, cx, bodyThick * 0.51, cz + (coreLen + capLen) / 2, metalMat);
      }
      return group;
    }

    if (kind === 'capacitor') {
      const mlccMat = makeMat(0xa87c51, { roughness: 0.42, metalness: 0.08 });
      if (horizontal) {
        addBox(group, coreLen, bodyThick, breadth, cx, bodyThick / 2, cz, mlccMat);
        addBox(group, capLen, bodyThick * 1.03, breadth * 1.03, cx - (coreLen + capLen) / 2, bodyThick / 2, cz, metalMat);
        addBox(group, capLen, bodyThick * 1.03, breadth * 1.03, cx + (coreLen + capLen) / 2, bodyThick / 2, cz, metalMat);
      } else {
        addBox(group, breadth, bodyThick, coreLen, cx, bodyThick / 2, cz, mlccMat);
        addBox(group, breadth * 1.03, bodyThick * 1.03, capLen, cx, bodyThick / 2, cz - (coreLen + capLen) / 2, metalMat);
        addBox(group, breadth * 1.03, bodyThick * 1.03, capLen, cx, bodyThick / 2, cz + (coreLen + capLen) / 2, metalMat);
      }
      return group;
    }

    // LED
    const upperInfo = `${fp.footprintLibId} ${fp.value}`.toUpperCase();
    const ledColor = upperInfo.includes('_R') || upperInfo.includes('RED')
      ? 0xe85042
      : upperInfo.includes('_B') || upperInfo.includes('BLUE')
        ? 0x3b8eea
        : upperInfo.includes('_G') || upperInfo.includes('GREEN')
          ? 0x4ad66d
          : 0x6cd875;
    const substrateMat = makeMat(0xebe7dd, { roughness: 0.65, metalness: 0.05 });
    const lensMat = makeMat(ledColor, {
      roughness: 0.2,
      metalness: 0.05,
      opacity: 0.82,
      emissive: Math.floor(ledColor / 8),
    });
    if (horizontal) {
      addBox(group, length * 0.9, 0.24, breadth, cx, 0.12, cz, substrateMat);
      addBox(group, capLen * 0.85, 0.28, breadth * 1.02, cx - (length * 0.9 - capLen * 0.85) / 2, 0.14, cz, metalMat);
      addBox(group, capLen * 0.85, 0.28, breadth * 1.02, cx + (length * 0.9 - capLen * 0.85) / 2, 0.14, cz, metalMat);
      addBox(group, coreLen * 0.88, bodyThick * 0.72, breadth * 0.78, cx, 0.24 + bodyThick * 0.36, cz, lensMat);
    } else {
      addBox(group, breadth, 0.24, length * 0.9, cx, 0.12, cz, substrateMat);
      addBox(group, breadth * 1.02, 0.28, capLen * 0.85, cx, 0.14, cz - (length * 0.9 - capLen * 0.85) / 2, metalMat);
      addBox(group, breadth * 1.02, 0.28, capLen * 0.85, cx, 0.14, cz + (length * 0.9 - capLen * 0.85) / 2, metalMat);
      addBox(group, breadth * 0.78, bodyThick * 0.72, coreLen * 0.88, cx, 0.24 + bodyThick * 0.36, cz, lensMat);
    }
    return group;
  }

  if (kind === 'electrolytic') {
    const dimMatch = `${fp.footprintLibId} ${fp.value}`.match(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)/i);
    const dia = dimMatch ? Number(dimMatch[1]) : Math.min(w, d) * 0.92;
    const height = dimMatch ? Number(dimMatch[2]) : Math.max(5.5, dia * 1.05);
    const radius = Math.max(1.5, dia / 2);
    const baseSize = Math.max(dia * 1.04, Math.min(w, d));
    const baseH = 0.8;

    addBox(group, baseSize, baseH, baseSize, cx, baseH / 2, cz, darkPlasticMat);
    const alumMat = makeMat(0xcbd2da, { roughness: 0.26, metalness: 0.82 });
    addCylinder(group, radius, radius, height - baseH, cx, baseH + (height - baseH) / 2, cz, alumMat, 28);
    // Negative polarity crescent/stripe on top
    const negMat = makeMat(0x1b2230, { roughness: 0.5, metalness: 0.1 });
    addBox(group, radius * 0.65, 0.08, radius * 1.55, cx - radius * 0.42, height + 0.01, cz, negMat);
    for (const p of metrics.pads) {
      addBox(group, Math.min(1.4, p.w * 0.7), 0.2, Math.min(1.4, p.d * 0.7), p.x + offsetX, 0.1, p.z + offsetZ, metalMat);
    }
    return group;
  }

  if (kind === 'inductor') {
    const height = Math.max(1.8, Math.min(5.0, Math.min(w, d) * 0.42));
    const ferriteMat = makeMat(0x3a3f48, { roughness: 0.72, metalness: 0.15 });
    addBox(group, w * 0.94, height, d * 0.94, cx, height / 2 + 0.05, cz, ferriteMat);
    for (const p of metrics.pads) {
      addBox(group, p.w * 0.65, height * 0.45, p.d * 0.8, p.x + offsetX, height * 0.225, p.z + offsetZ, metalMat);
    }
    return group;
  }

  if (kind === 'crystal') {
    const height = Math.max(0.7, Math.min(2.2, Math.min(w, d) * 0.45));
    const canMat = makeMat(0xc4cbd3, { roughness: 0.28, metalness: 0.85 });
    addBox(group, w * 0.95, 0.22, d * 0.95, cx, 0.11, cz, darkPlasticMat);
    addBox(group, w * 0.88, height, d * 0.88, cx, 0.22 + height / 2, cz, canMat);
    return group;
  }

  if (kind === 'diode') {
    const height = Math.max(1.1, Math.min(2.6, Math.min(w, d) * 0.42));
    // Compute inner body size avoiding pads
    const bodyW = metrics.pads.length === 2 ? Math.max(1.4, w * 0.65) : Math.max(1.6, w * 0.78);
    const bodyD = metrics.pads.length >= 4 ? Math.max(1.6, d * 0.66) : Math.max(1.4, d * 0.88);
    addBox(group, bodyW, height, bodyD, cx, height * 0.5 + 0.12, cz, darkPlasticMat);
    // Cathode / polarity stripe
    addBox(group, bodyW * 0.16, 0.05, bodyD * 0.92, cx - bodyW * 0.34, height + 0.13, cz, markMat);
    for (const p of metrics.pads) {
      const px = p.x + offsetX;
      const pz = p.z + offsetZ;
      addBox(group, Math.min(1.1, p.w * 0.7), 0.18, Math.min(1.1, p.d * 0.7), px, 0.09, pz, metalMat);
      // Connect lead horizontally to body edge
      const lx = (px + cx) / 2;
      const lz = (pz + cz) / 2;
      addBox(group, Math.max(0.25, Math.abs(px - cx) * 0.65), 0.16, Math.max(0.25, Math.min(p.d, 0.7)), lx, height * 0.25, lz, metalMat);
    }
    return group;
  }

  if (kind === 'connector') {
    const isUsb = `${fp.footprintLibId} ${fp.value}`.toUpperCase().includes('USB');
    if (isUsb) {
      const shellMat = makeMat(0xbec5ce, { roughness: 0.28, metalness: 0.88 });
      const height = 3.16;
      addBox(group, Math.max(w, 8.9), height, Math.max(d, 6.8), cx, height / 2, cz, shellMat);
      addBox(group, Math.max(w * 0.75, 6.6), height * 0.55, 0.4, cx, height * 0.5, cz + Math.max(d, 6.8) / 2 - 0.15, darkPlasticMat);
      return group;
    }

    const pitch = 2.54;
    const isHorizontal = `${fp.footprintLibId}`.toUpperCase().includes('HORIZONTAL');
    const housingH = isHorizontal ? 2.54 : 8.5;
    const housingW = Math.max(2.5, w);
    const housingD = Math.max(2.5, d);

    if (isHorizontal) {
      addBox(group, housingW, housingH, Math.min(housingD, 3.0), cx, housingH / 2, cz, darkPlasticMat);
      for (const p of metrics.pads) {
        const px = p.x + offsetX;
        const pz = p.z + offsetZ;
        addBox(group, 0.64, 0.64, Math.max(2.5, housingD * 0.9), px, housingH * 0.5, (pz + cz) / 2, goldMat);
        addBox(group, 0.64, housingH * 0.5, 0.64, px, housingH * 0.25, pz, goldMat);
      }
    } else {
      addBox(group, Math.max(housingW, pitch), 2.5, Math.max(housingD, pitch), cx, 1.25, cz, darkPlasticMat);
      for (const p of metrics.pads) {
        const px = p.x + offsetX;
        const pz = p.z + offsetZ;
        addBox(group, 0.64, housingH, 0.64, px, housingH / 2 - 1.2, pz, goldMat);
      }
    }
    return group;
  }

  if (kind === 'module') {
    const height = 10.2;
    addBox(group, w, height, d, cx, height / 2 + 0.3, cz, darkPlasticMat);
    // Pin-1 chamfer/dot marker
    addCylinder(group, 0.6, 0.6, 0.08, cx - w * 0.36, height + 0.32, cz - d * 0.36, markMat, 16);
    for (const p of metrics.pads) {
      addCylinder(group, 0.28, 0.28, 3.4, p.x + offsetX, -1.2, p.z + offsetZ, goldMat, 10);
    }
    return group;
  }

  if (kind === 'ic') {
    // Compute body box inside pad ring
    let bodyW = w * 0.72;
    let bodyD = d * 0.72;
    const xOffsets = metrics.pads.map((p) => Math.abs(p.x - metrics.centerX));
    const zOffsets = metrics.pads.map((p) => Math.abs(p.z - metrics.centerZ));
    if (xOffsets.length >= 2 && zOffsets.length >= 2) {
      const maxPx = Math.max(...xOffsets);
      const maxPz = Math.max(...zOffsets);
      if (maxPx > 0.4) bodyW = Math.max(1.2, Math.min(w, maxPx * 1.45));
      if (maxPz > 0.4) bodyD = Math.max(1.2, Math.min(d, maxPz * 1.45));
    }
    const height = Math.max(0.85, Math.min(1.6, Math.min(bodyW, bodyD) * 0.28));
    addBox(group, bodyW, height, bodyD, cx, height / 2 + 0.1, cz, darkPlasticMat);
    // Pin 1 dimple
    addCylinder(
      group,
      Math.max(0.18, Math.min(bodyW, bodyD) * 0.07),
      Math.max(0.18, Math.min(bodyW, bodyD) * 0.07),
      0.06,
      cx - bodyW * 0.34,
      height + 0.11,
      cz - bodyD * 0.34,
      markMat,
      14,
    );
    // Leads aligned to pads
    for (const p of metrics.pads) {
      const px = p.x + offsetX;
      const pz = p.z + offsetZ;
      const dx = px - cx;
      const dz = pz - cz;
      if (Math.hypot(dx, dz) < Math.min(bodyW, bodyD) * 0.35) continue; // thermal pad under body
      const leadW = Math.min(0.45, Math.max(0.18, p.w * 0.7));
      const leadD = Math.min(0.45, Math.max(0.18, p.d * 0.7));
      addBox(group, leadW, 0.15, leadD, px, 0.08, pz, metalMat);
      // Shoulder connecting pad to package body
      if (Math.abs(dx) > bodyW * 0.45) {
        const edgeX = cx + Math.sign(dx) * (bodyW * 0.5);
        addBox(group, Math.max(0.15, Math.abs(px - edgeX)), 0.14, leadD, (px + edgeX) / 2, height * 0.32, pz, metalMat);
      } else if (Math.abs(dz) > bodyD * 0.45) {
        const edgeZ = cz + Math.sign(dz) * (bodyD * 0.5);
        addBox(group, leadW, 0.14, Math.max(0.15, Math.abs(pz - edgeZ)), px, height * 0.32, (pz + edgeZ) / 2, metalMat);
      }
    }
    return group;
  }

  // Generic body from boundsLocalMm / pads
  const genericH = Math.max(0.8, Math.min(3.5, Math.min(w, d) * 0.45));
  addBox(group, w * 0.9, genericH, d * 0.9, cx, genericH / 2 + 0.05, cz, darkPlasticMat);
  if (metrics.pads.length > 2) {
    addCylinder(group, 0.25, 0.25, 0.06, cx - w * 0.32, genericH + 0.06, cz - d * 0.32, markMat, 12);
  }
  return group;
}

/**
 * Determine whether procedural fallback for `(fp, model)` should be centered
 * at `(0,0,0)` in `modelPivot` (true when model offset shifts origin, e.g. UG1)
 * or placed in footprint-local coords (false when asymmetric PinHeader at (0,0)).
 */
export function resolveProceduralAnchorMode(
  fp: Pcb3dFootprint,
  model: Pcb3dModelSpec,
  anchorCache?: Map<string, boolean>,
): boolean {
  const key = `${fp.id}:${model.index}`;
  const cached = anchorCache?.get(key);
  if (cached !== undefined) return cached;

  const metrics = extractUnflippedMetrics(fp);
  const centerDist = Math.hypot(metrics.centerX, metrics.centerZ);
  const offsetDist = Math.hypot(model.offsetMm.x, model.offsetMm.y);
  // If bounds are asymmetric AND initial model offset is near zero, keep footprint-local alignment
  const centered = !(centerDist > 0.5 && offsetDist < 0.2);
  anchorCache?.set(key, centered);
  return centered;
}

export interface BuiltModelHierarchy {
  sideFlipGroup: THREE.Group;
  modelPivots: Map<number, THREE.Group>;
}

/**
 * Build `sideFlipGroup` + `modelPivot`s for a footprint and attach either parsed
 * VRML 2.0 geometry or rich procedural KiCad-accurate 3D geometry.
 */
export function buildFootprintModelsGroup(
  fp: Pcb3dFootprint,
  boardThicknessMm: number,
  embeddedFiles: ReadonlyArray<Pcb3dEmbeddedFile>,
  options: {
    resolveModelBytes?: ModelBytesResolver;
    anchorCache?: Map<string, boolean>;
    highlightSelected?: boolean;
    highlightCrossProbed?: boolean;
  } = {},
): BuiltModelHierarchy {
  const sideFlipGroup = new THREE.Group();
  sideFlipGroup.name = `sideFlip:${fp.id}`;
  sideFlipGroup.position.y = fp.layer === 'B.Cu' ? -boardThicknessMm / 2 : boardThicknessMm / 2;
  sideFlipGroup.rotation.x = fp.layer === 'B.Cu' ? Math.PI : 0;

  const modelPivots = new Map<number, THREE.Group>();
  const visibleModels = fp.models.filter((m) => !m.hidden);

  if (fp.models.length === 0) {
    // 0 explicit (model ...) blocks: mount procedural body inside modelPivot[0]
    // so live model-offset / model-rotate / model-scale gizmo drags preview smoothly.
    const defaultSpec: Pcb3dModelSpec = {
      index: 0,
      path: '',
      offsetMm: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      rotateDeg: { x: 0, y: 0, z: 0 },
    };
    const modelPivot = new THREE.Group();
    modelPivot.name = `modelPivot:${fp.id}:0`;
    const tx = kicadModelSpecToThreeTransform(defaultSpec);
    modelPivot.position.copy(tx.position);
    modelPivot.rotation.copy(tx.rotation);
    modelPivot.scale.copy(tx.scale);

    const anchorCentered = resolveProceduralAnchorMode(fp, defaultSpec, options.anchorCache);
    const procedural = buildProceduralComponentGroup(fp, '', anchorCentered);
    procedural.traverse((child) => {
      child.userData = {
        ...(child.userData || {}),
        kind: 'footprint',
        footprintId: fp.id,
        modelIndex: 0,
      };
    });
    modelPivot.add(procedural);
    sideFlipGroup.add(modelPivot);
    modelPivots.set(0, modelPivot);
  } else if (visibleModels.length === 0) {
    // All explicit models are hidden: render subtle procedural body on PCB surface
    const procedural = buildProceduralComponentGroup(fp, '', false);
    procedural.traverse((child) => {
      child.userData = {
        ...(child.userData || {}),
        kind: 'footprint',
        footprintId: fp.id,
        modelIndex: -1,
      };
    });
    sideFlipGroup.add(procedural);
  } else {
    for (const model of visibleModels) {
      const modelPivot = new THREE.Group();
      modelPivot.name = `modelPivot:${fp.id}:${model.index}`;
      const tx = kicadModelSpecToThreeTransform(model);
      modelPivot.position.copy(tx.position);
      modelPivot.rotation.copy(tx.rotation);
      modelPivot.scale.copy(tx.scale);

      const vrmlSource = resolvePlainVrmlSource(
        model.path,
        embeddedFiles,
        options.resolveModelBytes,
      );
      const parsedVrml = vrmlSource ? parseVrml2ToGroup(vrmlSource) : null;
      const content =
        parsedVrml ??
        buildProceduralComponentGroup(
          fp,
          model.path,
          resolveProceduralAnchorMode(fp, model, options.anchorCache),
        );

      content.traverse((child) => {
        child.userData = {
          ...(child.userData || {}),
          kind: 'footprint',
          footprintId: fp.id,
          modelIndex: model.index,
        };
      });

      modelPivot.add(content);
      sideFlipGroup.add(modelPivot);
      modelPivots.set(model.index, modelPivot);
    }
  }

  if (options.highlightSelected || options.highlightCrossProbed) {
    const emissiveHex = options.highlightSelected ? 0x164a38 : 0x4d3a12;
    sideFlipGroup.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh && mesh.material) {
        const mat = mesh.material as THREE.MeshStandardMaterial;
        if (mat.emissive) {
          mat.emissive.setHex(emissiveHex);
        }
      }
    });
  }

  return { sideFlipGroup, modelPivots };
}
