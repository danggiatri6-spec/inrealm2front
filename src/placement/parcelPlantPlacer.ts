/**
 * parcelPlantPlacer.ts — InRealm「写实植物礼物包」Parcel 自动布点引擎（模块二）
 *
 * 纯 TypeScript、零第三方依赖、无 DOM / 渲染引擎耦合，可同时在：
 *   - 浏览器端（ESM，经 Vite / 原生 type-stripping / 预编译 JS 引入）
 *   - Node.js 端（Node >= 22.6 可直接 `node --experimental-strip-types` 运行 .ts；
 *     Node >= 23.6 默认支持；也可先 tsc 编译为 .js）
 * 下运行。
 *
 * 主要导出：
 *   - TerrainSampler          高度图采样器：sampleHeight(x,z) 双线性插值、sampleSlope(x,z) 坡度角（度）、splatmap 禁种区
 *   - placeParcelPlants       主入口：输入地形 / Parcel / 房屋 / 已选植物 / baseUrl / options，输出标准实例数组
 *   - placeParcelPlantsWithStats  同上，额外返回统计信息（各层数量、拒绝原因计数、耗时）
 *   - DEFAULT_TUNING          全部算法阈值（可经 input.tuning 局部覆盖）
 *   - mulberry32 / joinPlantUrl / SpatialGrid  基础工具
 *
 * 坐标约定（与 inrealm heightmap / water.json / manifest 一致）：
 *   - 世界平面为 XZ，Y 向上，单位：米；高度图第 0 行对应 z = worldOrigin[1]，第 0 列对应 x = worldOrigin[0]。
 *   - 高度图像素在 [worldOrigin, worldOrigin + worldSize] 的方形（或矩形，worldSize 传 [w, d]）上均匀分布，
 *     像素 (i, j) 的中心位于世界坐标 (origin + i/(width-1)*worldW, origin + j/(height-1)*worldD)。
 *   - 旋转输出为弧度制：rotation = [tiltX(rad), yaw(rad, ∈[0,2π)), tiltZ(rad)]，倾角由 maxTiltDeg 换算并限幅。
 *
 * 约束速查（默认值见 DEFAULT_TUNING）：
 *   1) 水体：y <= waterLevel + 0.6 禁种（全部层）
 *   2) 陡坡：坡度 > 28° 禁种；草/蕨类层 > 26° 禁种
 *   3) 房屋避让：房屋包围盒外扩 2.5m 内禁乔木；外扩 0.6m 内禁灌木/草（含边界）
 *   4) 前门视廊：沿 houseBBox.frontDir 正前方、以房屋中心为射线原点、宽 7m（±3.5m） 直到 Parcel 边界禁乔木
 *   5) Parcel 安全内缩：乔木内缩 max(crownRadius, 2.5)m；灌木/草内缩 0.5m
 *   6) 贴墙柔化带（foundationPlanting=true）：房屋外墙外 0.8m ~ 2.2m 环形带作为灌木/草高权重优先区
 *   7) 三层分级 Seeded 泊松盘（Mulberry32 PRNG + 空间哈希网格）：
 *        Layer 1 乔木（间距 × densityScale）→
 *        Layer 2 灌木（距任意树干 >= 1.8m，优先贴墙带与林缘 2.2~5.5m）→
 *        Layer 3 草/蕨类（距任意树干 >= 0.8m，优先树荫下 / 灌木旁 / 贴墙带成簇）
 *      densityScale：sparse 1.35 / medium 1.0 / dense 0.75
 *   8) 相同 seed 多次运行结果 100% 一致；「换一批」= seed + 1 后重算。
 */

/* ============================================================================
 * 类型定义
 * ========================================================================== */

export type PlantLayer = 'tree' | 'shrub' | 'grass';
export type DensityLevel = 'sparse' | 'medium' | 'dense';
export type RejectReason = 'bounds' | 'house' | 'sightline' | 'splat' | 'water' | 'slope';

export interface PlantCatalogItem {
  id: string;
  name?: string;
  biome?: string;
  layer: PlantLayer;
  /** 相对 plant-pack 根目录的 glb 路径，如 "models/pine_tree_01.glb"；缺省时按 `models/${id}.glb` 拼接 */
  glb?: string;
  /** 同层泊松盘最小间距（米，按 scale=1 计） */
  minSpacing: number;
  /** 树冠半径（米），用于 Parcel 内缩防越界 */
  crownRadius: number;
  /** 随机缩放范围 [min, max] */
  scaleRange: [number, number];
  /** 允许的随机微倾角上限（度） */
  maxTiltDeg: number;
  /** 入土下沉偏移（米），防斜坡悬空 */
  sink: number;
}

export interface SplatmapConfig {
  data: Uint8Array | Float32Array;
  width: number;
  height: number;
  /** 交错通道数，默认 4（RGBA） */
  channels?: number;
  /** 视为“禁种（岩石/道路等）”的通道下标，默认 [1, 2]；任一通道权重 > threshold 即判为禁种 */
  forbiddenChannels?: number[];
  /** 默认 0.5 */
  threshold?: number;
}

export interface TerrainSamplerOptions {
  width: number;
  height: number;
  /** 世界尺寸（米）：方形传 number，矩形传 [worldWidth, worldDepth] */
  worldSize: number | [number, number];
  /** 世界原点偏移 [ox, oz]，默认 [0, 0] */
  worldOrigin?: [number, number];
  minHeight: number;
  maxHeight: number;
  /** 来自 water.json 的水位；null / undefined 表示无水体约束 */
  waterLevel?: number | null;
  splatmap?: SplatmapConfig | null;
  /**
   * 高度值是否已归一化：
   *  - Uint8Array 恒按 0~255 处理（除以 255）
   *  - Float32Array 默认按 [0,1] 归一化处理；normalized=false 时按 0~255 原始灰度处理
   */
  normalized?: boolean;
}

export interface ParcelBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface HouseBBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** 前门朝向（XZ 平面向量，无需归一化） */
  frontDir: [number, number];
}

export interface PlacementOptions {
  density?: DensityLevel;
  foundationPlanting?: boolean;
  seed?: number;
}

export interface PlacementTuning {
  densitySpacingScale: Record<DensityLevel, number>;
  waterMargin: number;
  maxSlopeDeg: number;
  maxSlopeDegGrass: number;
  houseMarginTree: number;
  houseMarginSmall: number;
  parcelInsetMinTree: number;
  parcelInsetSmall: number;
  sightlineWidth: number;
  trunkClearShrub: number;
  trunkClearGrass: number;
  forestEdgeMin: number;
  forestEdgeMax: number;
  foundationBandMin: number;
  foundationBandMax: number;
  maxTrees: number;
  maxShrubs: number;
  maxGrass: number;
  treeInitialDarts: number;
  shrubGlobalDarts: number;
  grassGlobalDarts: number;
  foundationSeedDarts: number;
  treeEdgeSeedsPerTree: number;
  shadeSeedsPerTree: number;
  nearShrubSeedsPerShrub: number;
  attemptsPerExpansion: number;
  maxExpansions: number;
  maxTotalAttemptsPerLayer: number;
  verticalScaleJitter: number;
}

export const DEFAULT_TUNING: PlacementTuning = {
  densitySpacingScale: { sparse: 1.35, medium: 1.0, dense: 0.75 },
  waterMargin: 0.6,
  maxSlopeDeg: 28,
  maxSlopeDegGrass: 26,
  houseMarginTree: 2.5,
  houseMarginSmall: 0.6,
  parcelInsetMinTree: 2.5,
  parcelInsetSmall: 0.5,
  sightlineWidth: 7,
  trunkClearShrub: 1.8,
  trunkClearGrass: 0.8,
  forestEdgeMin: 2.2,
  forestEdgeMax: 5.5,
  foundationBandMin: 0.8,
  foundationBandMax: 2.2,
  maxTrees: 80,
  maxShrubs: 240,
  maxGrass: 800,
  treeInitialDarts: 420,
  shrubGlobalDarts: 260,
  grassGlobalDarts: 260,
  foundationSeedDarts: 320,
  treeEdgeSeedsPerTree: 5,
  shadeSeedsPerTree: 6,
  nearShrubSeedsPerShrub: 3,
  attemptsPerExpansion: 18,
  maxExpansions: 60000,
  maxTotalAttemptsPerLayer: 120000,
  verticalScaleJitter: 0.1,
};

export interface PlaceParcelPlantsInput {
  terrain: TerrainSampler;
  parcelBounds: ParcelBounds;
  houseBBox: HouseBBox;
  selectedPlants: PlantCatalogItem[];
  /** 资源根地址，如 "https://cdn.example.com/plant-pack/" 或 "/plant-pack/"；缺省为空串（相对路径） */
  baseUrl: string;
  options: PlacementOptions;
  /** 可选：局部覆盖 DEFAULT_TUNING */
  tuning?: Partial<PlacementTuning>;
}

export interface PlantInstance {
  id: string;
  plantId: string;
  model: string;
  position: [number, number, number];
  /** [tiltX(rad), yaw(rad ∈ [0, 2π)), tiltZ(rad)] */
  rotation: [number, number, number];
  /** [scaleXZ, scaleY, scaleXZ] */
  scale: [number, number, number];
}

export interface PlacementStats {
  seed: number;
  density: DensityLevel;
  foundationPlanting: boolean;
  counts: { tree: number; shrub: number; grass: number; total: number };
  rejections: Record<RejectReason, number>;
  spacingRejections: number;
  totalAttempts: number;
  elapsedMs: number;
}

export interface PlacementResult {
  instances: PlantInstance[];
  stats: PlacementStats;
}

/* ============================================================================
 * 基础工具
 * ========================================================================== */

const DEG2RAD = Math.PI / 180;
const TAU = Math.PI * 2;

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/** Mulberry32：可复现的 32 位种子 PRNG，返回 [0, 1) */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 拼接 baseUrl 与相对路径，保证中间恰好一个 "/" */
export function joinPlantUrl(baseUrl: string, path: string): string {
  const base = (baseUrl || '').replace(/\/+$/, '');
  const p = (path || '').replace(/^\/+/, '');
  if (!base) return p;
  if (!p) return base + '/';
  return base + '/' + p;
}

/* ============================================================================
 * 1. 地形高度图探测器
 * ========================================================================== */

export class TerrainSampler {
  readonly width: number;
  readonly height: number;
  readonly worldWidth: number;
  readonly worldDepth: number;
  readonly originX: number;
  readonly originZ: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly waterLevel: number | null;
  readonly pixelSizeX: number;
  readonly pixelSizeZ: number;

  /** 预转换后的世界高度（米），长度 width * height，行主序（j * width + i） */
  private readonly heights: Float32Array;
  private readonly splatMask: Uint8Array | null;
  private readonly splatWidth: number;
  private readonly splatHeight: number;

  constructor(heightData: Uint8Array | Float32Array, options: TerrainSamplerOptions) {
    if (!heightData || typeof heightData.length !== 'number') {
      throw new Error('TerrainSampler: heightData 必须为 Uint8Array | Float32Array');
    }
    const width = Math.floor(options.width);
    const height = Math.floor(options.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error('TerrainSampler: width/height 必须为正整数');
    }
    if (heightData.length < width * height) {
      throw new Error(`TerrainSampler: heightData 长度 ${heightData.length} 小于 width*height=${width * height}`);
    }

    const ws = options.worldSize;
    let worldWidth: number;
    let worldDepth: number;
    if (Array.isArray(ws)) {
      worldWidth = ws[0];
      worldDepth = ws[1];
    } else {
      worldWidth = ws;
      worldDepth = ws;
    }
    if (!(worldWidth > 0) || !(worldDepth > 0)) {
      throw new Error('TerrainSampler: worldSize 必须为正数');
    }

    const origin = options.worldOrigin ?? [0, 0];
    const minHeight = options.minHeight ?? 0;
    const maxHeight = options.maxHeight ?? minHeight + 1;
    const water = options.waterLevel;
    const waterLevel = typeof water === 'number' && Number.isFinite(water) ? water : null;

    this.width = width;
    this.height = height;
    this.worldWidth = worldWidth;
    this.worldDepth = worldDepth;
    this.originX = origin[0] ?? 0;
    this.originZ = origin[1] ?? 0;
    this.minHeight = minHeight;
    this.maxHeight = maxHeight;
    this.waterLevel = waterLevel;
    this.pixelSizeX = worldWidth / Math.max(1, width - 1);
    this.pixelSizeZ = worldDepth / Math.max(1, height - 1);

    const count = width * height;
    const heights = new Float32Array(count);
    const isByte = heightData instanceof Uint8Array;
    const treatAsRaw255 = isByte || options.normalized === false;
    const span = maxHeight - minHeight;
    for (let i = 0; i < count; i++) {
      const raw = heightData[i];
      const n = treatAsRaw255 ? raw / 255 : clamp(raw, 0, 1);
      heights[i] = minHeight + n * span;
    }
    this.heights = heights;

    // splatmap：预计算禁种掩码（任一禁种通道权重 > threshold 即 1）
    if (options.splatmap && options.splatmap.data) {
      const sm = options.splatmap;
      const sw = Math.floor(sm.width);
      const sh = Math.floor(sm.height);
      if (sw > 0 && sh > 0 && sm.data.length >= sw * sh) {
        const channels = Math.max(1, Math.floor(sm.channels ?? 4));
        const forbidden = sm.forbiddenChannels ?? [1, 2];
        const threshold = sm.threshold ?? 0.5;
        const byteData = sm.data instanceof Uint8Array;
        const mask = new Uint8Array(sw * sh);
        for (let p = 0; p < sw * sh; p++) {
          let blocked = false;
          for (let k = 0; k < forbidden.length; k++) {
            const ch = forbidden[k];
            if (ch < 0 || ch >= channels) continue;
            const idx = p * channels + ch;
            if (idx >= sm.data.length) continue;
            const v = byteData ? (sm.data[idx] as number) / 255 : (sm.data[idx] as number);
            if (v > threshold) {
              blocked = true;
              break;
            }
          }
          mask[p] = blocked ? 1 : 0;
        }
        this.splatMask = mask;
        this.splatWidth = sw;
        this.splatHeight = sh;
      } else {
        this.splatMask = null;
        this.splatWidth = 0;
        this.splatHeight = 0;
      }
    } else {
      this.splatMask = null;
      this.splatWidth = 0;
      this.splatHeight = 0;
    }
  }

  /** 双线性插值：返回世界坐标 (x, z) 处的地表高度 y（米）。越界自动钳制到高度图边缘。 */
  sampleHeight(x: number, z: number): number {
    const w = this.width;
    const h = this.height;
    const ww = this.worldWidth;
    const wd = this.worldDepth;
    const u = clamp((x - this.originX) / ww, 0, 1) * (w - 1);
    const v = clamp((z - this.originZ) / wd, 0, 1) * (h - 1);
    const x0 = Math.floor(u);
    const z0 = Math.floor(v);
    const x1 = x0 + 1 < w ? x0 + 1 : w - 1;
    const z1 = z0 + 1 < h ? z0 + 1 : h - 1;
    const tx = u - x0;
    const tz = v - z0;
    const hs = this.heights;
    const h00 = hs[z0 * w + x0];
    const h10 = hs[z0 * w + x1];
    const h01 = hs[z1 * w + x0];
    const h11 = hs[z1 * w + x1];
    const top = h00 + (h10 - h00) * tx;
    const bottom = h01 + (h11 - h01) * tx;
    return top + (bottom - top) * tz;
  }

  /** 中心差分梯度：返回 (x, z) 处地表坡度角（度，0=水平，90=垂直）。 */
  sampleSlope(x: number, z: number): number {
    const ex = this.pixelSizeX;
    const ez = this.pixelSizeZ;
    const hL = this.sampleHeight(x - ex, z);
    const hR = this.sampleHeight(x + ex, z);
    const hD = this.sampleHeight(x, z - ez);
    const hU = this.sampleHeight(x, z + ez);
    const dhdx = (hR - hL) / (2 * ex);
    const dhdz = (hU - hD) / (2 * ez);
    return Math.atan(Math.hypot(dhdx, dhdz)) / DEG2RAD;
  }

  /** 返回 (x, z) 是否落在 splatmap 的禁种通道权重区（岩石/道路等）；无 splatmap 时恒为 false。 */
  isSplatBlocked(x: number, z: number): boolean {
    if (!this.splatMask) return false;
    const sw = this.splatWidth;
    const sh = this.splatHeight;
    const u = clamp((x - this.originX) / this.worldWidth, 0, 1) * (sw - 1);
    const v = clamp((z - this.originZ) / this.worldDepth, 0, 1) * (sh - 1);
    const ix = Math.round(u);
    const iy = Math.round(v);
    return this.splatMask[iy * sw + ix] === 1;
  }
}

/* ============================================================================
 * 空间哈希网格（同层泊松盘邻域加速 + 跨层树干净距查询）
 * ========================================================================== */

export interface GridPoint {
  x: number;
  z: number;
  /** 该点要求的同层最小间距（米） */
  r: number;
}

export class SpatialGrid {
  readonly cell: number;
  private readonly cells: Map<number, GridPoint[]>;

  constructor(cellSize: number) {
    this.cell = Math.max(1e-3, cellSize);
    this.cells = new Map();
  }

  private static key(ix: number, iz: number): number {
    // ix, iz 范围 ±1,048,576 个单元格（±100 万米以上），足够覆盖任意 Parcel
    return (ix + 1048576) * 2097152 + (iz + 1048576);
  }

  insert(p: GridPoint): void {
    const ix = Math.floor(p.x / this.cell);
    const iz = Math.floor(p.z / this.cell);
    const k = SpatialGrid.key(ix, iz);
    const bucket = this.cells.get(k);
    if (bucket) bucket.push(p);
    else this.cells.set(k, [p]);
  }

  /** 是否存在与 (x,z) 冲突的点：dist < max(r, q.r) */
  hasConflict(x: number, z: number, r: number): boolean {
    const c = this.cell;
    const ix = Math.floor(x / c);
    const iz = Math.floor(z / c);
    const span = Math.max(1, Math.ceil(r / c));
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const bucket = this.cells.get(SpatialGrid.key(ix + dx, iz + dz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const q = bucket[i];
          const ex = q.x - x;
          const ez = q.z - z;
          const rr = r > q.r ? r : q.r;
          if (ex * ex + ez * ez < rr * rr) return true;
        }
      }
    }
    return false;
  }

  /** 是否存在距 (x,z) 小于 radius 的点 */
  hasAnyWithin(x: number, z: number, radius: number): boolean {
    const c = this.cell;
    const ix = Math.floor(x / c);
    const iz = Math.floor(z / c);
    const span = Math.max(1, Math.ceil(radius / c));
    const r2 = radius * radius;
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const bucket = this.cells.get(SpatialGrid.key(ix + dx, iz + dz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const q = bucket[i];
          const ex = q.x - x;
          const ez = q.z - z;
          if (ex * ex + ez * ez < r2) return true;
        }
      }
    }
    return false;
  }
}

/* ============================================================================
 * 2+3. 布点引擎主流程
 * ========================================================================== */

interface LayerPoint extends GridPoint {
  plant: PlantCatalogItem;
  layer: PlantLayer;
}

interface NormalizedHouse {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  cx: number;
  cz: number;
}

function sanitizePlants(list: PlantCatalogItem[]): PlantCatalogItem[] {
  const out: PlantCatalogItem[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) continue;
    if (raw.layer !== 'tree' && raw.layer !== 'shrub' && raw.layer !== 'grass') continue;
    if (!Number.isFinite(raw.minSpacing) || raw.minSpacing <= 0) continue;
    if (!Number.isFinite(raw.crownRadius) || raw.crownRadius < 0) continue;
    if (seen.has(raw.id)) continue;
    seen.add(raw.id);
    const sr = Array.isArray(raw.scaleRange) && raw.scaleRange.length >= 2 ? raw.scaleRange : ([1, 1] as [number, number]);
    const a = Number.isFinite(sr[0]) ? sr[0] : 1;
    const b = Number.isFinite(sr[1]) ? sr[1] : a;
    out.push({
      ...raw,
      scaleRange: [Math.min(a, b), Math.max(a, b)],
      maxTiltDeg: Number.isFinite(raw.maxTiltDeg) && raw.maxTiltDeg > 0 ? raw.maxTiltDeg : 0,
      sink: Number.isFinite(raw.sink) ? raw.sink : 0,
    });
  }
  return out;
}

/**
 * 主函数：按「乔木 → 灌木 → 草/蕨类」三层分级 Seeded 泊松盘布点。
 * 相同输入（含 seed）→ 100% 相同的输出顺序与数值。
 */
export function placeParcelPlantsWithStats(input: PlaceParcelPlantsInput): PlacementResult {
  const t0 = nowMs();
  const tuning: PlacementTuning = { ...DEFAULT_TUNING, ...(input.tuning ?? {}) };
  const options: PlacementOptions = input.options ?? {};
  const density: DensityLevel =
    options.density === 'sparse' || options.density === 'dense' || options.density === 'medium'
      ? options.density
      : 'medium';
  const foundation = options.foundationPlanting === true;
  const seedNum = Number.isFinite(options.seed) ? Math.floor(options.seed as number) : 1;
  const seed = seedNum >>> 0;
  const rng = mulberry32(seed);
  const densityScale = tuning.densitySpacingScale[density] ?? 1;

  const rejections: Record<RejectReason, number> = {
    bounds: 0,
    house: 0,
    sightline: 0,
    splat: 0,
    water: 0,
    slope: 0,
  };
  const stats: PlacementStats = {
    seed,
    density,
    foundationPlanting: foundation,
    counts: { tree: 0, shrub: 0, grass: 0, total: 0 },
    rejections,
    spacingRejections: 0,
    totalAttempts: 0,
    elapsedMs: 0,
  };

  const terrain = input.terrain;
  const plants = sanitizePlants(input.selectedPlants);
  const emptyResult = (): PlacementResult => {
    stats.elapsedMs = nowMs() - t0;
    return { instances: [], stats };
  };
  if (!terrain || plants.length === 0 || !input.parcelBounds) return emptyResult();

  // --- Parcel（归一化）---
  const pb = input.parcelBounds;
  const parcel = {
    minX: Math.min(pb.minX, pb.maxX),
    maxX: Math.max(pb.minX, pb.maxX),
    minZ: Math.min(pb.minZ, pb.maxZ),
    maxZ: Math.max(pb.minZ, pb.maxZ),
  };
  if (!(parcel.maxX > parcel.minX) || !(parcel.maxZ > parcel.minZ)) return emptyResult();

  // --- 房屋与前门视廊 ---
  let house: NormalizedHouse | null = null;
  let sightDx = 0;
  let sightDz = 0;
  let sightActive = false;
  const hb = input.houseBBox;
  if (hb) {
    const hMinX = Math.min(hb.minX, hb.maxX);
    const hMaxX = Math.max(hb.minX, hb.maxX);
    const hMinZ = Math.min(hb.minZ, hb.maxZ);
    const hMaxZ = Math.max(hb.minZ, hb.maxZ);
    house = {
      minX: hMinX,
      maxX: hMaxX,
      minZ: hMinZ,
      maxZ: hMaxZ,
      cx: (hMinX + hMaxX) / 2,
      cz: (hMinZ + hMaxZ) / 2,
    };
    const fd = hb.frontDir;
    if (Array.isArray(fd) && fd.length >= 2) {
      const len = Math.hypot(fd[0], fd[1]);
      if (Number.isFinite(len) && len > 1e-6) {
        sightDx = fd[0] / len;
        sightDz = fd[1] / len;
        sightActive = true;
      }
    }
  }

  // --- 站点约束检查：返回拒绝原因或 null ---
  const checkSite = (x: number, z: number, plant: PlantCatalogItem, layer: PlantLayer): RejectReason | null => {
    const inset = layer === 'tree' ? Math.max(plant.crownRadius, tuning.parcelInsetMinTree) : tuning.parcelInsetSmall;
    if (
      x < parcel.minX + inset ||
      x > parcel.maxX - inset ||
      z < parcel.minZ + inset ||
      z > parcel.maxZ - inset
    ) {
      return 'bounds';
    }
    if (house) {
      const hm = layer === 'tree' ? tuning.houseMarginTree : tuning.houseMarginSmall;
      if (
        x >= house.minX - hm &&
        x <= house.maxX + hm &&
        z >= house.minZ - hm &&
        z <= house.maxZ + hm
      ) {
        return 'house';
      }
    }
    if (layer === 'tree' && sightActive && house) {
      const px = x - house.cx;
      const pz = z - house.cz;
      const t = px * sightDx + pz * sightDz;
      if (t > 0) {
        const lat = Math.abs(-px * sightDz + pz * sightDx);
        if (lat <= tuning.sightlineWidth / 2) return 'sightline';
      }
    }
    if (terrain.isSplatBlocked(x, z)) return 'splat';
    const y = terrain.sampleHeight(x, z);
    const wl = terrain.waterLevel;
    if (wl !== null && y <= wl + tuning.waterMargin) return 'water';
    const slope = terrain.sampleSlope(x, z);
    const maxSlope = layer === 'grass' ? tuning.maxSlopeDegGrass : tuning.maxSlopeDeg;
    if (slope > maxSlope) return 'slope';
    return null;
  };

  // --- 通用：单层 Bridson 泊松盘（带固定种子 PRNG、空间哈希网格、跨层净距钩子）---
  const runLayer = (
    layer: PlantLayer,
    layerPlants: PlantCatalogItem[],
    maxPoints: number,
    seedFn: (emit: (x: number, z: number, plant: PlantCatalogItem) => void) => void,
    crossReject: ((x: number, z: number) => boolean) | null,
  ): { points: LayerPoint[]; grid: SpatialGrid } => {
    const radiusOf = (p: PlantCatalogItem): number => Math.max(0.05, p.minSpacing * densityScale);
    let maxR = 0.05;
    for (const p of layerPlants) {
      const r = radiusOf(p);
      if (r > maxR) maxR = r;
    }
    const grid = new SpatialGrid(maxR);
    if (layerPlants.length === 0) return { points: [], grid };

    const points: LayerPoint[] = [];
    const active: LayerPoint[] = [];
    let attempts = 0;
    const capAttempts = tuning.maxTotalAttemptsPerLayer;

    const tryAccept = (x: number, z: number, plant: PlantCatalogItem): boolean => {
      if (points.length >= maxPoints || attempts >= capAttempts) return false;
      attempts++;
      stats.totalAttempts++;
      if (crossReject && crossReject(x, z)) return false;
      const reason = checkSite(x, z, plant, layer);
      if (reason !== null) {
        rejections[reason]++;
        return false;
      }
      const r = radiusOf(plant);
      if (grid.hasConflict(x, z, r)) {
        stats.spacingRejections++;
        return false;
      }
      const pt: LayerPoint = { x, z, r, plant, layer };
      grid.insert(pt);
      points.push(pt);
      active.push(pt);
      return true;
    };

    // 阶段 A：优先区 / 覆盖种子（确定性顺序）
    seedFn((x, z, plant) => {
      if (points.length >= maxPoints || attempts >= capAttempts) return;
      tryAccept(x, z, plant);
    });

    // 阶段 B：Bridson 扩展（随机激活点，环形 [r, 2r] 候选）
    const k = Math.max(1, tuning.attemptsPerExpansion);
    let expansions = 0;
    while (
      active.length > 0 &&
      points.length < maxPoints &&
      attempts < capAttempts &&
      expansions < tuning.maxExpansions
    ) {
      expansions++;
      const idx = Math.floor(rng() * active.length);
      const p = active[idx];
      let placed = false;
      for (let i = 0; i < k; i++) {
        const angle = rng() * TAU;
        const dist = p.r * (1 + rng());
        const x = p.x + Math.cos(angle) * dist;
        const z = p.z + Math.sin(angle) * dist;
        const plant = layerPlants[Math.floor(rng() * layerPlants.length)];
        if (tryAccept(x, z, plant)) {
          placed = true;
          break;
        }
      }
      if (!placed) {
        // swap-pop 移除（保持随机激活顺序的确定性）
        active[idx] = active[active.length - 1];
        active.pop();
      }
    }
    return { points, grid };
  };

  // 局部采样辅助
  const randIn = (lo: number, hi: number): number => lo + (hi - lo) * rng();
  const pickPlant = (list: PlantCatalogItem[]): PlantCatalogItem => list[Math.floor(rng() * list.length)];

  /** 在房屋外墙外 [bandMin, bandMax] 的环形带内随机取一点（覆盖四个角） */
  const sampleFoundationBandPoint = (): [number, number] | null => {
    if (!house) return null;
    const off = randIn(tuning.foundationBandMin, tuning.foundationBandMax);
    const side = Math.floor(rng() * 4);
    const w = house.maxX - house.minX;
    const d = house.maxZ - house.minZ;
    if (side === 0) {
      // 北侧 (-z)：x 扩展 off 以覆盖两个角
      return [house.minX - off + rng() * (w + 2 * off), house.minZ - off];
    }
    if (side === 1) {
      // 南侧 (+z)
      return [house.minX - off + rng() * (w + 2 * off), house.maxZ + off];
    }
    if (side === 2) {
      // 西侧 (-x)
      return [house.minX - off, house.minZ - off + rng() * (d + 2 * off)];
    }
    // 东侧 (+x)
    return [house.maxX + off, house.minZ - off + rng() * (d + 2 * off)];
  };

  const treePlants = plants.filter((p) => p.layer === 'tree');
  const shrubPlants = plants.filter((p) => p.layer === 'shrub');
  const grassPlants = plants.filter((p) => p.layer === 'grass');

  /* ---------- Layer 1 · 乔木层 ---------- */
  let treePts: LayerPoint[] = [];
  let treeGrid: SpatialGrid | null = null;
  if (treePlants.length > 0) {
    const res = runLayer(
      'tree',
      treePlants,
      tuning.maxTrees,
      (emit) => {
        const darts = Math.max(1, tuning.treeInitialDarts);
        for (let i = 0; i < darts; i++) {
          const x = randIn(parcel.minX, parcel.maxX);
          const z = randIn(parcel.minZ, parcel.maxZ);
          emit(x, z, pickPlant(treePlants));
        }
      },
      null,
    );
    treePts = res.points;
    treeGrid = res.grid;
  }
  const trunkGrid = treeGrid ?? new SpatialGrid(1);

  /* ---------- Layer 2 · 灌木层 ---------- */
  let shrubPts: LayerPoint[] = [];
  if (shrubPlants.length > 0) {
    const res = runLayer(
      'shrub',
      shrubPlants,
      tuning.maxShrubs,
      (emit) => {
        // ① 贴墙柔化带（高权重优先区）
        if (foundation) {
          for (let i = 0; i < tuning.foundationSeedDarts; i++) {
            const p = sampleFoundationBandPoint();
            if (p) emit(p[0], p[1], pickPlant(shrubPlants));
          }
        }
        // ② 乔木林缘（距树干 2.2m ~ 5.5m）
        for (let t = 0; t < treePts.length; t++) {
          const tp = treePts[t];
          for (let i = 0; i < tuning.treeEdgeSeedsPerTree; i++) {
            const ang = rng() * TAU;
            const dist = randIn(tuning.forestEdgeMin, tuning.forestEdgeMax);
            emit(tp.x + Math.cos(ang) * dist, tp.z + Math.sin(ang) * dist, pickPlant(shrubPlants));
          }
        }
        // ③ 全院散布（保证远离房屋/乔木处也有灌木）
        for (let i = 0; i < tuning.shrubGlobalDarts; i++) {
          emit(randIn(parcel.minX, parcel.maxX), randIn(parcel.minZ, parcel.maxZ), pickPlant(shrubPlants));
        }
      },
      (x, z) => trunkGrid.hasAnyWithin(x, z, tuning.trunkClearShrub),
    );
    shrubPts = res.points;
  }

  /* ---------- Layer 3 · 草 / 蕨类层 ---------- */
  let grassPts: LayerPoint[] = [];
  if (grassPlants.length > 0) {
    const res = runLayer(
      'grass',
      grassPlants,
      tuning.maxGrass,
      (emit) => {
        // ① 贴墙花境（最高权重优先区：先铺满房屋外墙 0.8~2.2m 环带）
        if (foundation) {
          for (let i = 0; i < tuning.foundationSeedDarts; i++) {
            const p = sampleFoundationBandPoint();
            if (p) emit(p[0], p[1], pickPlant(grassPlants));
          }
        }
        // ② 树荫下成簇（避开树干 >= 0.8m，落在树冠投影内）
        for (let t = 0; t < treePts.length; t++) {
          const tp = treePts[t];
          const outer = Math.max(tuning.trunkClearGrass + 0.4, tp.plant.crownRadius > 0 ? tp.plant.crownRadius : 2.2);
          for (let i = 0; i < tuning.shadeSeedsPerTree; i++) {
            const ang = rng() * TAU;
            const dist = randIn(tuning.trunkClearGrass + 0.05, outer);
            emit(tp.x + Math.cos(ang) * dist, tp.z + Math.sin(ang) * dist, pickPlant(grassPlants));
          }
        }
        // ③ 灌木旁
        const shrubCap = Math.min(shrubPts.length, 120);
        for (let s = 0; s < shrubCap; s++) {
          const sp = shrubPts[s];
          for (let i = 0; i < tuning.nearShrubSeedsPerShrub; i++) {
            const ang = rng() * TAU;
            const dist = randIn(0.8, 2.4);
            emit(sp.x + Math.cos(ang) * dist, sp.z + Math.sin(ang) * dist, pickPlant(grassPlants));
          }
        }
        // ④ 缓坡空地散布
        for (let i = 0; i < tuning.grassGlobalDarts; i++) {
          emit(randIn(parcel.minX, parcel.maxX), randIn(parcel.minZ, parcel.maxZ), pickPlant(grassPlants));
        }
      },
      (x, z) => trunkGrid.hasAnyWithin(x, z, tuning.trunkClearGrass),
    );
    grassPts = res.points;
  }

  /* ---------- 实例输出增强 ---------- */
  const instances: PlantInstance[] = [];
  let counter = 0;
  const layerSequence: Array<{ layer: PlantLayer; pts: LayerPoint[] }> = [
    { layer: 'tree', pts: treePts },
    { layer: 'shrub', pts: shrubPts },
    { layer: 'grass', pts: grassPts },
  ];
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl : '';

  for (const seq of layerSequence) {
    for (const pt of seq.pts) {
      counter++;
      const p = pt.plant;
      const groundY = terrain.sampleHeight(pt.x, pt.z);
      const sMin = p.scaleRange[0];
      const sMax = p.scaleRange[1];
      const scaleXZ = sMin + (sMax - sMin) * rng();
      const jitter = 1 + (rng() * 2 - 1) * tuning.verticalScaleJitter;
      const scaleY = clamp(scaleXZ * jitter, sMin, sMax);
      const yaw = rng() * TAU;
      const maxTilt = Math.max(0, p.maxTiltDeg) * DEG2RAD;
      let tiltX = (rng() * 2 - 1) * maxTilt;
      let tiltZ = (rng() * 2 - 1) * maxTilt;
      const mag = Math.hypot(tiltX, tiltZ);
      if (mag > maxTilt && mag > 0) {
        const f = maxTilt / mag;
        tiltX *= f;
        tiltZ *= f;
      }
      const glbPath = p.glb && p.glb.length > 0 ? p.glb : `models/${p.id}.glb`;
      instances.push({
        id: `plant_inst_${String(counter).padStart(3, '0')}`,
        plantId: p.id,
        model: joinPlantUrl(baseUrl, glbPath),
        position: [round6(pt.x), round6(groundY - p.sink), round6(pt.z)],
        rotation: [round6(tiltX), round6(yaw), round6(tiltZ)],
        scale: [round6(scaleXZ), round6(scaleY), round6(scaleXZ)],
      });
      stats.counts[seq.layer]++;
    }
  }
  stats.counts.total = instances.length;
  stats.elapsedMs = nowMs() - t0;
  return { instances, stats };
}

/**
 * 主入口：返回标准实例数组。
 * 实例格式：{ id, plantId, model, position: [x, y - sink, z], rotation: [tiltX, yaw, tiltZ], scale: [scaleXZ, scaleY, scaleXZ] }
 */
export function placeParcelPlants(input: PlaceParcelPlantsInput): PlantInstance[] {
  return placeParcelPlantsWithStats(input).instances;
}
