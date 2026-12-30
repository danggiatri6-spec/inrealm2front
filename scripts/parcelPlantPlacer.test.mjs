#!/usr/bin/env node
/**
 * parcelPlantPlacer.test.mjs — Node.js 自测脚本（零依赖，仅 node:assert / node:perf_hooks）
 *
 * 运行：
 *   node --experimental-strip-types scripts/parcelPlantPlacer.test.mjs
 *   （Node >= 23.6 可直接 node scripts/parcelPlantPlacer.test.mjs）
 *
 * 覆盖验收项：
 *   A. TerrainSampler 数学正确性（平面解析解 / Uint8 与 Float32 一致性 / splatmap）
 *   B. 确定性：相同 seed 两次运行 100% 一致；不同 seed 结果不同
 *   C. 无穿屋：乔木在房屋外扩 2.5m 之外，灌木/草在外扩 0.6m 之外
 *   D. 无越界：乔木在 Parcel 内缩 max(crownRadius, 2.5)m 之内，灌木/草内缩 0.5m
 *   E. 无超坡 / 无水体：坡度 <= 28°（草 <= 26°），高程 > waterLevel + 0.6
 *   F. 前门视廊：frontDir 正前方宽 7m 通道内无乔木
 *   G. 层级净距：灌木距树干 >= 1.8m，草距树干 >= 0.8m；同层泊松盘间距 >= minSpacing × densityScale
 *   H. 实例格式：position.y = 地表高程 - sink；yaw ∈ [0,2π)；倾角 <= maxTiltDeg；scale 在 scaleRange 内
 *   I. 贴墙花境：foundationPlanting=true 时贴墙带灌木/草显著多于关闭时
 *   J. 生态预设 & 密度：sparse < medium < dense 数量递增
 *   K. 性能：任意 seed 单次全院布点 < 100ms；「换一批」(seed+1) < 100ms
 *   L. 边界：空选择 / 全禁种（高水位）→ 空数组；平坦地形正常工作；splatmap 禁种生效
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  TerrainSampler,
  placeParcelPlants,
  placeParcelPlantsWithStats,
  DEFAULT_TUNING,
} from '../src/placement/parcelPlantPlacer.ts';

/* ------------------------------------------------------------------ */
/* 测试用植物目录（字段与 plant_catalog.json 规范一致）                   */
/* ------------------------------------------------------------------ */
const CATALOG = [
  { id: 'pine_tree_01', name: '高山松', biome: 'alpine', layer: 'tree', glb: 'models/pine_tree_01.glb', minSpacing: 5.5, crownRadius: 2.8, scaleRange: [0.85, 1.2], maxTiltDeg: 4.0, sink: 0.35 },
  { id: 'oak_tree_01', name: '阔叶栎', biome: 'woodland', layer: 'tree', glb: 'models/oak_tree_01.glb', minSpacing: 6.0, crownRadius: 3.4, scaleRange: [0.9, 1.25], maxTiltDeg: 3.0, sink: 0.4 },
  { id: 'palm_tree_01', name: '海滨棕榈', biome: 'coastal', layer: 'tree', glb: 'models/palm_tree_01.glb', minSpacing: 4.5, crownRadius: 2.2, scaleRange: [0.9, 1.15], maxTiltDeg: 5.0, sink: 0.3 },
  { id: 'fern_shrub_01', name: '林下蕨灌', biome: 'woodland', layer: 'shrub', glb: 'models/fern_shrub_01.glb', minSpacing: 2.0, crownRadius: 1.1, scaleRange: [0.8, 1.2], maxTiltDeg: 6.0, sink: 0.12 },
  { id: 'coastal_bush_01', name: '海滨灌丛', biome: 'coastal', layer: 'shrub', glb: 'models/coastal_bush_01.glb', minSpacing: 2.4, crownRadius: 1.3, scaleRange: [0.85, 1.15], maxTiltDeg: 6.0, sink: 0.15 },
  { id: 'alpine_shrub_01', name: '高山灌', biome: 'alpine', layer: 'shrub', glb: 'models/alpine_shrub_01.glb', minSpacing: 2.2, crownRadius: 1.0, scaleRange: [0.8, 1.1], maxTiltDeg: 6.0, sink: 0.1 },
  { id: 'grass_tuft_01', name: '温带草丛', biome: 'woodland', layer: 'grass', glb: 'models/grass_tuft_01.glb', minSpacing: 0.9, crownRadius: 0.4, scaleRange: [0.8, 1.3], maxTiltDeg: 8.0, sink: 0.05 },
  { id: 'fern_bush_01', name: '蕨类丛', biome: 'woodland', layer: 'grass', glb: 'models/fern_bush_01.glb', minSpacing: 1.1, crownRadius: 0.6, scaleRange: [0.85, 1.25], maxTiltDeg: 6.0, sink: 0.08 },
];
const PLANT_BY_ID = new Map(CATALOG.map((p) => [p.id, p]));

const BASE_URL = 'https://cdn.inrealm.cc/plant-pack/';
const DENSITY_SCALE = DEFAULT_TUNING.densitySpacingScale;
const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

/* ------------------------------------------------------------------ */
/* 合成地形 72m×72m，原点 (-8,-8)，256 灰度→归一化 Float32 高度 [0, 30m] */
/* ------------------------------------------------------------------ */
const TW = 257;
const TH = 257;
const WORLD = { ox: -8, oz: -8, size: 72, minH: 0, maxH: 30 };
const WATER_LEVEL = 7.0;
const PARCEL = { minX: 0, maxX: 48, minZ: 0, maxZ: 48 };
const HOUSE = { minX: 18, maxX: 30, minZ: 18, maxZ: 28, frontDir: [0, -1] };
const ROAD = { minZ: 40.5, maxZ: 43.0 }; // splatmap 道路带（全 x 方向）

function smoothstep(t) {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}

function rawHeight(x, z) {
  // 平缓起伏草地（最大坡度约 21°）
  let h = 8 + 1.0 * Math.sin(x * 0.14) + 0.8 * Math.cos(z * 0.12) + 0.35 * Math.sin((x + z) * 0.25);
  // 陡峭石丘 (36,12)：中心高 9m，形成 > 28° 的陡坡环带
  const mdx = x - 36;
  const mdz = z - 12;
  h += 9 * Math.exp(-(mdx * mdx + mdz * mdz) / (2 * 3.2 * 3.2));
  // 池塘 (8,8)：r<=4 为平底 6.4m（低于水位 7.0），r=4..10 平滑过渡回原地形
  const pr = Math.hypot(x - 8, z - 8);
  if (pr < 10) {
    const s = smoothstep((pr - 4) / 6);
    h = 6.4 * (1 - s) + h * s;
  }
  return h;
}

const heightsNorm = new Float32Array(TW * TH);
for (let j = 0; j < TH; j++) {
  for (let i = 0; i < TW; i++) {
    const x = WORLD.ox + (i / (TW - 1)) * WORLD.size;
    const z = WORLD.oz + (j / (TH - 1)) * WORLD.size;
    heightsNorm[j * TW + i] = rawHeight(x, z) / WORLD.maxH;
  }
}

function makeSplatmap() {
  const SW = 129;
  const SH = 129;
  const data = new Uint8Array(SW * SH * 4);
  for (let j = 0; j < SH; j++) {
    for (let i = 0; i < SW; i++) {
      const x = WORLD.ox + (i / (SW - 1)) * WORLD.size;
      const z = WORLD.oz + (j / (SH - 1)) * WORLD.size;
      const p = (j * SW + i) * 4;
      data[p + 0] = 255; // 草地基座
      const isRoad = z >= ROAD.minZ && z <= ROAD.maxZ;
      const isRock = x > 32 && x < 40 && z > 8 && z < 16; // 石丘核心区
      data[p + 1] = isRock ? 255 : 0; // 岩石通道
      data[p + 2] = isRoad ? 255 : 0; // 道路通道
      data[p + 3] = 0;
    }
  }
  return { data, width: SW, height: SH, channels: 4, forbiddenChannels: [1, 2], threshold: 0.5 };
}

function makeSampler(opts = {}) {
  return new TerrainSampler(heightsNorm, {
    width: TW,
    height: TH,
    worldSize: WORLD.size,
    worldOrigin: [WORLD.ox, WORLD.oz],
    minHeight: WORLD.minH,
    maxHeight: WORLD.maxH,
    waterLevel: WATER_LEVEL,
    splatmap: makeSplatmap(),
    ...opts,
  });
}
const SAMPLER = makeSampler();

/* ------------------------------------------------------------------ */
/* 测试框架小工具                                                       */
/* ------------------------------------------------------------------ */
const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  ✗ ${name}\n      ${String(err && err.message ? err.message : err).split('\n').join('\n      ')}`);
  }
}
function section(title) {
  console.log(`\n${title}`);
}

function dist2D(a, b) {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

/** 对一批实例做全量不变量校验 */
function validateInstances(instances, sampler, input, opts = {}) {
  const tuning = { ...DEFAULT_TUNING, ...(input.tuning || {}) };
  const options = input.options || {};
  const density = options.density || 'medium';
  const dScale = DENSITY_SCALE[density];
  const selected = input.selectedPlants;
  const selectedIds = new Set(selected.map((p) => p.id));
  const house = input.houseBBox;
  const parcel = input.parcelBounds;
  const fd = house ? house.frontDir : [0, 0];
  const fdLen = Math.hypot(fd[0], fd[1]);
  const sdx = fdLen > 0 ? fd[0] / fdLen : 0;
  const sdz = fdLen > 0 ? fd[1] / fdLen : 0;
  const hcx = house ? (house.minX + house.maxX) / 2 : 0;
  const hcz = house ? (house.minZ + house.maxZ) / 2 : 0;
  const baseUrl = (input.baseUrl || '').replace(/\/+$/, '');

  const byLayer = { tree: [], shrub: [], grass: [] };
  const seenIds = new Set();
  const allowedReasons = [];

  instances.forEach((inst, idx) => {
    // 格式与序列
    assert.equal(inst.id, `plant_inst_${String(idx + 1).padStart(3, '0')}`, `实例 id 序列错误: ${inst.id}`);
    assert.ok(!seenIds.has(inst.id), `重复 id: ${inst.id}`);
    seenIds.add(inst.id);
    assert.ok(selectedIds.has(inst.plantId), `plantId 不在已选列表中: ${inst.plantId}`);
    const p = PLANT_BY_ID.get(inst.plantId);
    assert.ok(p, `未知 plantId ${inst.plantId}`);
    const expectedModel = `${baseUrl}/${(p.glb || `models/${p.id}.glb`).replace(/^\/+/, '')}`;
    assert.equal(inst.model, expectedModel, `model URL 错误: ${inst.model}`);

    const [x, y, z] = inst.position;
    assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), 'position 存在非有限值');

    // Parcel 安全内缩
    const inset = p.layer === 'tree' ? Math.max(p.crownRadius, tuning.parcelInsetMinTree) : tuning.parcelInsetSmall;
    assert.ok(x >= parcel.minX + inset - 1e-5 && x <= parcel.maxX - inset + 1e-5, `${inst.id}(${p.layer}) 越过 Parcel X 内缩边界: x=${x}, inset=${inset}`);
    assert.ok(z >= parcel.minZ + inset - 1e-5 && z <= parcel.maxZ - inset + 1e-5, `${inst.id}(${p.layer}) 越过 Parcel Z 内缩边界: z=${z}, inset=${inset}`);

    // 房屋避让盒（含边界）
    if (house) {
      const hm = p.layer === 'tree' ? tuning.houseMarginTree : tuning.houseMarginSmall;
      const insideHouse =
        x >= house.minX - hm - 1e-5 && x <= house.maxX + hm + 1e-5 && z >= house.minZ - hm - 1e-5 && z <= house.maxZ + hm + 1e-5;
      assert.ok(!insideHouse, `${inst.id}(${p.layer}) 穿入房屋外扩 ${hm}m 避让盒: (${x}, ${z})`);
    }

    // 前门视廊（仅乔木）
    if (house && p.layer === 'tree' && fdLen > 0) {
      const dxp = x - hcx;
      const dzp = z - hcz;
      const t = dxp * sdx + dzp * sdz;
      const lat = Math.abs(-dxp * sdz + dzp * sdx);
      const inCorridor = t > 1e-5 && lat <= tuning.sightlineWidth / 2 + 1e-5;
      assert.ok(!inCorridor, `${inst.id}(tree) 落入前门视廊: (${x}, ${z}) lat=${lat.toFixed(2)}`);
    }

    // 地表贴合：y === sampleHeight - sink
    const ground = sampler.sampleHeight(x, z);
    assert.ok(
      Math.abs(y - (ground - p.sink)) <= 2e-5,
      `${inst.id} 未贴合地表: y=${y}, ground-sink=${ground - p.sink}`,
    );

    // 水体 / 坡度
    if (sampler.waterLevel !== null) {
      assert.ok(ground > sampler.waterLevel + tuning.waterMargin - 1e-6, `${inst.id} 位于水体/水岸保护区内: y=${ground}`);
    }
    const slope = sampler.sampleSlope(x, z);
    const maxSlope = p.layer === 'grass' ? tuning.maxSlopeDegGrass : tuning.maxSlopeDeg;
    assert.ok(slope <= maxSlope + 1e-4, `${inst.id}(${p.layer}) 坡度 ${slope.toFixed(2)}° 超过上限 ${maxSlope}°`);
    assert.ok(!sampler.isSplatBlocked(x, z), `${inst.id} 落在 splatmap 禁种区（岩石/道路）`);

    // 旋转 / 缩放
    const [tiltX, yaw, tiltZ] = inst.rotation;
    assert.ok(yaw >= 0 && yaw <= TAU + 1e-6, `${inst.id} yaw 越界: ${yaw}`);
    assert.ok(Math.hypot(tiltX, tiltZ) <= p.maxTiltDeg * DEG + 1e-4, `${inst.id} 倾角超过 ${p.maxTiltDeg}°`);
    const [sxz, sy, sxz2] = inst.scale;
    assert.ok(Math.abs(sxz - sxz2) < 1e-9, `${inst.id} scaleXZ 不一致`);
    assert.ok(sxz >= p.scaleRange[0] - 1e-5 && sxz <= p.scaleRange[1] + 1e-5, `${inst.id} scaleXZ=${sxz} 越出 scaleRange`);
    assert.ok(sy >= p.scaleRange[0] - 1e-5 && sy <= p.scaleRange[1] + 1e-5, `${inst.id} scaleY=${sy} 越出 scaleRange`);

    byLayer[p.layer].push({ inst, p });
  });

  // 同层间距：dist >= max(minSpacing_a, minSpacing_b) * densityScale
  for (const layer of ['tree', 'shrub', 'grass']) {
    const list = byLayer[layer];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        const need = Math.max(a.p.minSpacing, b.p.minSpacing) * dScale;
        const d = dist2D(a.inst.position, b.inst.position);
        assert.ok(d >= need - 2e-3, `同层(${layer})间距不足: ${a.inst.id}/${b.inst.id} dist=${d.toFixed(3)} < ${need.toFixed(3)}`);
      }
    }
  }

  // 跨层净距：灌木距树干 >= 1.8m，草距树干 >= 0.8m
  const trees = byLayer.tree;
  for (const s of byLayer.shrub) {
    for (const t of trees) {
      const d = dist2D(s.inst.position, t.inst.position);
      assert.ok(d >= tuning.trunkClearShrub - 2e-3, `灌木 ${s.inst.id} 距树干 ${d.toFixed(3)}m < ${tuning.trunkClearShrub}m`);
    }
  }
  for (const g of byLayer.grass) {
    for (const t of trees) {
      const d = dist2D(g.inst.position, t.inst.position);
      assert.ok(d >= tuning.trunkClearGrass - 2e-3, `草 ${g.inst.id} 距树干 ${d.toFixed(3)}m < ${tuning.trunkClearGrass}m`);
    }
  }
  return { byLayer, counts: { tree: byLayer.tree.length, shrub: byLayer.shrub.length, grass: byLayer.grass.length } };
}

function baseInput(overrides = {}) {
  const options = { density: 'medium', foundationPlanting: true, seed: 12345, ...(overrides.options || {}) };
  return {
    terrain: overrides.terrain || SAMPLER,
    parcelBounds: PARCEL,
    houseBBox: HOUSE,
    selectedPlants: overrides.selectedPlants || CATALOG,
    baseUrl: overrides.baseUrl !== undefined ? overrides.baseUrl : BASE_URL,
    options,
    ...(overrides.tuning ? { tuning: overrides.tuning } : {}),
  };
}

/* ================================================================== */
/* A. TerrainSampler 数学正确性                                         */
/* ================================================================== */
section('A. TerrainSampler 数学正确性');

test('平面解析解：双线性插值精确，坡度角 = atan(|∇h|)', () => {
  const W = 16;
  const H = 16;
  const world = 10;
  const grad = [0.12, -0.08]; // m/m
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const x = (i / (W - 1)) * world;
      const z = (j / (H - 1)) * world;
      const h = 2 + grad[0] * x + grad[1] * z; // 2 ~ 3.2m
      data[j * W + i] = h; // normalized=false → 按 0~255 灰度？不：这里直接给 [0,1] 用 normalized 默认
    }
  }
  // 用 [0,1] 归一化 + minHeight/maxHeight 映射：选 minH=0,maxH=5 → 直接存 h/5
  for (let i = 0; i < data.length; i++) data[i] = data[i] / 5;
  const s = new TerrainSampler(data, { width: W, height: H, worldSize: world, minHeight: 0, maxHeight: 5 });
  for (const [x, z] of [
    [0, 0],
    [3.37, 7.21],
    [9.99, 0.01],
    [5, 5],
  ]) {
    const expect = 2 + grad[0] * x + grad[1] * z;
    assert.ok(Math.abs(s.sampleHeight(x, z) - expect) < 1e-4, `height at (${x},${z}) = ${s.sampleHeight(x, z)} != ${expect}`);
  }
  // 越界钳制到边缘
  assert.ok(Math.abs(s.sampleHeight(-100, -100) - 2) < 1e-4, '越界负方向应钳制到 (0,0) 高度');
  const expectSlope = (Math.atan(Math.hypot(grad[0], grad[1])) * 180) / Math.PI;
  for (const [x, z] of [
    [2.5, 2.5],
    [7.7, 6.6],
  ]) {
    const slope = s.sampleSlope(x, z);
    assert.ok(Math.abs(slope - expectSlope) < 0.1, `slope at (${x},${z}) = ${slope} != ${expectSlope}`);
  }
  // 平坦地形坡度 = 0
  const flat = new TerrainSampler(new Float32Array(W * H), { width: W, height: H, worldSize: world, minHeight: 3, maxHeight: 8 });
  assert.equal(flat.sampleHeight(4, 4), 3);
  assert.equal(flat.sampleSlope(4, 4), 0);
});

test('Uint8Array 与 Float32Array 高度图采样一致（±1 灰度）', () => {
  const bytes = new Uint8Array(TW * TH);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.round(heightsNorm[i] * 255);
  const sByte = new TerrainSampler(bytes, {
    width: TW,
    height: TH,
    worldSize: WORLD.size,
    worldOrigin: [WORLD.ox, WORLD.oz],
    minHeight: WORLD.minH,
    maxHeight: WORLD.maxH,
    waterLevel: WATER_LEVEL,
  });
  const tol = (WORLD.maxH / 255) * 0.75;
  for (let k = 0; k < 200; k++) {
    const x = WORLD.ox + ((k * 37) % 100) / 100 * WORLD.size;
    const z = WORLD.oz + ((k * 53) % 100) / 100 * WORLD.size;
    const a = sByte.sampleHeight(x, z);
    const b = SAMPLER.sampleHeight(x, z);
    assert.ok(Math.abs(a - b) <= tol, `Uint8 与 Float32 偏差过大: ${a} vs ${b}`);
  }
});

test('splatmap 禁种区读取正确（道路带 / 岩石区 / 草地区）', () => {
  const p = { x: 10, z: 41.7 };
  const isRoadBlocked = SAMPLER.isSplatBlocked(p.x, p.z);
  // splatmap 像素中心可能与道路带边缘有半像素偏差，这里取带中心
  assert.equal(isRoadBlocked, true, '道路带中心 (10, 41.7) 应被禁种');
  assert.equal(SAMPLER.isSplatBlocked(36, 12), true, '石丘核心 (36,12) 应被禁种');
  assert.equal(SAMPLER.isSplatBlocked(24, 8), false, '草地区 (24,8) 不应被禁种');
  const noSplat = makeSampler({ splatmap: null });
  assert.equal(noSplat.isSplatBlocked(10, 41.7), false, '无 splatmap 时恒为 false');
});

/* ================================================================== */
/* B~H. 主流程不变量（多组 seed / density / foundation / 子集）           */
/* ================================================================== */
section('B. 确定性');

test('相同 seed 两次运行结果逐字节一致（JSON 相等）', () => {
  const inp = baseInput({ options: { seed: 20261231, density: 'medium', foundationPlanting: true } });
  const a = placeParcelPlantsWithStats(inp);
  const b = placeParcelPlantsWithStats(inp);
  assert.ok(a.instances.length > 50, `实例数过少: ${a.instances.length}`);
  assert.equal(JSON.stringify(a.instances), JSON.stringify(b.instances));
  assert.equal(JSON.stringify(a.stats.counts), JSON.stringify(b.stats.counts));
  assert.equal(JSON.stringify(a.instances), JSON.stringify(placeParcelPlants(inp)), 'placeParcelPlants 与 WithStats 结果应一致');
});

test('不同 seed（「换一批」）结果不同，但约束全部成立', () => {
  const a = placeParcelPlants(baseInput({ options: { seed: 101 } }));
  const b = placeParcelPlants(baseInput({ options: { seed: 102 } }));
  assert.notEqual(JSON.stringify(a), JSON.stringify(b), 'seed+1 后结果应变化');
  validateInstances(a, SAMPLER, baseInput({ options: { seed: 101 } }));
  validateInstances(b, SAMPLER, baseInput({ options: { seed: 102 } }));
});

test('默认 seed（未传）稳定为 seed=1', () => {
  const inp = baseInput();
  inp.options = { density: 'medium', foundationPlanting: true };
  const r = placeParcelPlantsWithStats(inp);
  assert.equal(r.stats.seed, 1);
  const r2 = placeParcelPlantsWithStats(baseInput({ options: { seed: 1 } }));
  assert.equal(JSON.stringify(r.instances), JSON.stringify(r2.instances));
});

section('C~H. 约束不变量（自动布置结果全量校验）');

for (const cfg of [
  { seed: 1, density: 'sparse', foundationPlanting: false },
  { seed: 7, density: 'medium', foundationPlanting: true },
  { seed: 42, density: 'dense', foundationPlanting: true },
  { seed: 999999, density: 'medium', foundationPlanting: false },
]) {
  test(`seed=${cfg.seed} density=${cfg.density} foundation=${cfg.foundationPlanting}：无穿屋/无越界/无超坡/无水/视廊通畅/贴地/净距/格式正确`, () => {
    const inp = baseInput({ options: cfg });
    const res = placeParcelPlantsWithStats(inp);
    const { counts } = validateInstances(res.instances, SAMPLER, inp);
    assert.equal(res.stats.counts.tree, counts.tree);
    assert.equal(res.stats.counts.shrub, counts.shrub);
    assert.equal(res.stats.counts.grass, counts.grass);
    assert.equal(res.stats.counts.total, res.instances.length);
    assert.ok(counts.tree > 0, '应有乔木');
    assert.ok(counts.shrub > 0, '应有灌木');
    assert.ok(counts.grass > 0, '应有草/蕨类');
    console.log(
      `      → tree=${counts.tree}, shrub=${counts.shrub}, grass=${counts.grass}, total=${res.instances.length}, ${res.stats.elapsedMs.toFixed(2)}ms` +
        ` | 拒绝: house=${res.stats.rejections.house}, sightline=${res.stats.rejections.sightline}, water=${res.stats.rejections.water}, slope=${res.stats.rejections.slope}, splat=${res.stats.rejections.splat}, bounds=${res.stats.rejections.bounds}`,
    );
  });
}

test('仅选乔木（单层）：只输出乔木且约束成立', () => {
  const trees = CATALOG.filter((p) => p.layer === 'tree');
  const inp = baseInput({ selectedPlants: trees, options: { seed: 5, density: 'medium', foundationPlanting: false } });
  const res = placeParcelPlantsWithStats(inp);
  assert.ok(res.instances.length > 0);
  assert.ok(res.instances.every((i) => PLANT_BY_ID.get(i.plantId).layer === 'tree'));
  assert.equal(res.stats.counts.shrub, 0);
  assert.equal(res.stats.counts.grass, 0);
  validateInstances(res.instances, SAMPLER, inp);
});

test('仅选灌木+草（无乔木）：树干净距约束自动跳过，结果成立', () => {
  const small = CATALOG.filter((p) => p.layer !== 'tree');
  const inp = baseInput({ selectedPlants: small, options: { seed: 6, density: 'medium', foundationPlanting: true } });
  const res = placeParcelPlantsWithStats(inp);
  assert.ok(res.instances.length > 0);
  assert.equal(res.stats.counts.tree, 0);
  validateInstances(res.instances, SAMPLER, inp);
});

test('baseUrl 末尾斜杠/无斜杠/空串 均正确拼接 model', () => {
  for (const [base, expectPrefix] of [
    ['https://cdn.inrealm.cc/plant-pack/', 'https://cdn.inrealm.cc/plant-pack/models/'],
    ['https://cdn.inrealm.cc/plant-pack', 'https://cdn.inrealm.cc/plant-pack/models/'],
    ['/plant-pack/', '/plant-pack/models/'],
    ['', 'models/'],
  ]) {
    const inp = baseInput({ selectedPlants: [CATALOG[0]], baseUrl: base, options: { seed: 3, density: 'sparse', foundationPlanting: false } });
    const res = placeParcelPlants(inp);
    assert.ok(res.length > 0);
    for (const inst of res) assert.ok(inst.model.startsWith(expectPrefix), `baseUrl="${base}" → ${inst.model}`);
  }
});

test('rotation 弧度制：yaw ∈ [0, 2π)，|tilt| <= maxTiltDeg；scaleY 与 scaleXZ 独立微幅（存在非均匀实例）', () => {
  const inp = baseInput({ options: { seed: 11, density: 'dense', foundationPlanting: true } });
  const res = placeParcelPlantsWithStats(inp);
  let nonUniform = 0;
  for (const inst of res.instances) {
    const p = PLANT_BY_ID.get(inst.plantId);
    const [tx, yaw, tz] = inst.rotation;
    assert.ok(yaw >= 0 && yaw < TAU, `yaw 越界 ${yaw}`);
    assert.ok(Math.hypot(tx, tz) <= p.maxTiltDeg * DEG + 1e-4);
    if (Math.abs(inst.scale[1] - inst.scale[0]) > 1e-4) nonUniform++;
  }
  assert.ok(nonUniform > res.instances.length * 0.5, '应存在明显比例的非均匀缩放');
});

/* ================================================================== */
/* I. 贴墙花境                                                         */
/* ================================================================== */
section('I. 贴墙柔化带（Foundation Planting）');

function countInFoundationBand(instances) {
  const { minX, maxX, minZ, maxZ } = HOUSE;
  const bMin = DEFAULT_TUNING.foundationBandMin;
  const bMax = DEFAULT_TUNING.foundationBandMax;
  const inside = (x, z, m) => x >= minX - m && x <= maxX + m && z >= minZ - m && z <= maxZ + m;
  let n = 0;
  for (const inst of instances) {
    const p = PLANT_BY_ID.get(inst.plantId);
    if (p.layer === 'tree') continue;
    const [x, , z] = inst.position;
    if (inside(x, z, bMax + 0.05) && !inside(x, z, bMin - 0.05)) n++;
  }
  return n;
}

test('开启贴墙花境后，房屋外墙 0.8~2.2m 环带内灌木+草被优先铺满（每个 seed 不劣于关闭，平均显著提升）', () => {
  const seeds = [7, 13, 77, 101, 2026];
  let sumOn = 0;
  let sumOff = 0;
  const detail = [];
  for (const seed of seeds) {
    const on = placeParcelPlants(baseInput({ options: { seed, density: 'medium', foundationPlanting: true } }));
    const off = placeParcelPlants(baseInput({ options: { seed, density: 'medium', foundationPlanting: false } }));
    const nOn = countInFoundationBand(on);
    const nOff = countInFoundationBand(off);
    sumOn += nOn;
    sumOff += nOff;
    detail.push(`${seed}:${nOn}/${nOff}`);
    assert.ok(nOn > 0, `seed=${seed} 开启后贴墙带应有植物`);
    assert.ok(nOn >= nOff, `seed=${seed} 开启(${nOn}) 不应少于关闭(${nOff})`);
  }
  const avgOn = sumOn / seeds.length;
  const avgOff = sumOff / seeds.length;
  console.log(`      → 贴墙带内 灌木+草 (开启/关闭): ${detail.join(', ')} | 平均 ${avgOn.toFixed(1)} vs ${avgOff.toFixed(1)}`);
  assert.ok(avgOn > avgOff * 1.15, `开启平均(${avgOn.toFixed(1)}) 应显著高于关闭(${avgOff.toFixed(1)})`);
});

/* ================================================================== */
/* J. 密度 / 一键生态预设                                               */
/* ================================================================== */
section('J. 密度与生态预设');

test('density: sparse < medium < dense 总数递增', () => {
  const s = placeParcelPlantsWithStats(baseInput({ options: { seed: 9, density: 'sparse', foundationPlanting: false } }));
  const m = placeParcelPlantsWithStats(baseInput({ options: { seed: 9, density: 'medium', foundationPlanting: false } }));
  const d = placeParcelPlantsWithStats(baseInput({ options: { seed: 9, density: 'dense', foundationPlanting: false } }));
  console.log(`      → sparse=${s.instances.length}, medium=${m.instances.length}, dense=${d.instances.length}`);
  assert.ok(s.instances.length < m.instances.length, 'sparse 应少于 medium');
  assert.ok(m.instances.length < d.instances.length, 'medium 应少于 dense');
});

test('三个一键生态预设（alpine / coastal / woodland）均可独立布点', () => {
  for (const biome of ['alpine', 'coastal', 'woodland']) {
    const preset = CATALOG.filter((p) => p.biome === biome);
    const inp = baseInput({ selectedPlants: preset, options: { seed: 21, density: 'medium', foundationPlanting: true } });
    const res = placeParcelPlantsWithStats(inp);
    assert.ok(res.instances.length > 0, `${biome} 预设应生成实例`);
    validateInstances(res.instances, SAMPLER, inp);
    console.log(`      → ${biome}: total=${res.instances.length} (tree=${res.stats.counts.tree}, shrub=${res.stats.counts.shrub}, grass=${res.stats.counts.grass})`);
  }
});

/* ================================================================== */
/* L. 边界条件                                                        */
/* ================================================================== */
section('L. 边界条件');

test('空选择 → 空数组', () => {
  const res = placeParcelPlantsWithStats(baseInput({ selectedPlants: [] }));
  assert.deepEqual(res.instances, []);
  assert.equal(res.stats.counts.total, 0);
});

test('高水位（全淹没）→ 空数组', () => {
  const flooded = makeSampler({ waterLevel: 100 });
  const res = placeParcelPlantsWithStats(baseInput({ terrain: flooded, options: { seed: 1 } }));
  assert.deepEqual(res.instances, []);
  assert.ok(res.stats.rejections.water > 0, '应记录 water 拒绝');
});

test('平坦地形（无水位/无 splatmap）：正常工作且全部坡度 0°、y = 高度 - sink', () => {
  const flat = new TerrainSampler(new Float32Array(64 * 64), {
    width: 64,
    height: 64,
    worldSize: 64,
    worldOrigin: [0, 0],
    minHeight: 5,
    maxHeight: 5,
  });
  const inp = {
    terrain: flat,
    parcelBounds: PARCEL,
    houseBBox: HOUSE,
    selectedPlants: CATALOG,
    baseUrl: BASE_URL,
    options: { density: 'medium', foundationPlanting: true, seed: 4 },
  };
  const res = placeParcelPlantsWithStats(inp);
  assert.ok(res.instances.length > 0);
  validateInstances(res.instances, flat, inp);
  for (const inst of res.instances) {
    const p = PLANT_BY_ID.get(inst.plantId);
    assert.ok(Math.abs(inst.position[1] - (5 - p.sink)) < 1e-5, 'y 应为 5 - sink');
  }
  console.log(`      → flat total=${res.instances.length} (tree=${res.stats.counts.tree}, shrub=${res.stats.counts.shrub}, grass=${res.stats.counts.grass})`);
});

test('无 splatmap 时正常（同 seed 与有 splatmap 相比只多不少）', () => {
  const noSplat = makeSampler({ splatmap: null });
  const a = placeParcelPlantsWithStats(baseInput({ terrain: noSplat, options: { seed: 31, density: 'medium', foundationPlanting: false } }));
  const b = placeParcelPlantsWithStats(baseInput({ options: { seed: 31, density: 'medium', foundationPlanting: false } }));
  assert.ok(a.instances.length >= b.instances.length);
  validateInstances(a.instances, noSplat, baseInput({ terrain: noSplat, options: { seed: 31, density: 'medium', foundationPlanting: false } }));
});

test('frontDir 为斜向/零向量不崩溃，视廊约束仍成立', () => {
  for (const dir of [
    [1, 1],
    [0, 0],
    [-0.6, 0.8],
  ]) {
    const house = { ...HOUSE, frontDir: dir };
    const inp = { ...baseInput({ options: { seed: 13, density: 'medium', foundationPlanting: true } }), houseBBox: house };
    const res = placeParcelPlantsWithStats(inp);
    validateInstances(res.instances, SAMPLER, inp);
  }
});

/* ================================================================== */
/* K. 性能                                                            */
/* ================================================================== */
section('K. 性能（单次全院布点 < 100ms）');

test('「换一批」递增 seed 连续 30 次，每次耗时 < 100ms', () => {
  const times = [];
  let seed = 5000;
  // 预热 2 次
  for (let i = 0; i < 2; i++) placeParcelPlants(baseInput({ options: { seed: seed + i, density: 'medium', foundationPlanting: true } }));
  seed = 5000;
  for (let i = 0; i < 30; i++) {
    const inp = baseInput({ options: { seed: seed++, density: 'medium', foundationPlanting: true } });
    const t0 = performance.now();
    const res = placeParcelPlantsWithStats(inp);
    const ms = performance.now() - t0;
    times.push(ms);
    assert.ok(res.instances.length > 0);
    assert.ok(ms < 100, `seed=${seed - 1} 耗时 ${ms.toFixed(2)}ms >= 100ms`);
    assert.ok(res.stats.elapsedMs < 100, `内部计时 ${res.stats.elapsedMs.toFixed(2)}ms >= 100ms`);
  }
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const max = Math.max(...times);
  const p95 = [...times].sort((a, b) => a - b)[Math.floor(times.length * 0.95)];
  console.log(`      → 30 次换一批: avg=${avg.toFixed(2)}ms, p95=${p95.toFixed(2)}ms, max=${max.toFixed(2)}ms`);
});

test('最密配置（dense + 全部植物 + 贴墙花境）连续 10 次，每次 < 100ms', () => {
  const times = [];
  for (let i = 0; i < 10; i++) {
    const inp = baseInput({ options: { seed: 900 + i, density: 'dense', foundationPlanting: true } });
    const t0 = performance.now();
    const res = placeParcelPlantsWithStats(inp);
    const ms = performance.now() - t0;
    times.push(ms);
    assert.ok(ms < 100, `dense seed=${900 + i} 耗时 ${ms.toFixed(2)}ms >= 100ms`);
    assert.ok(res.instances.length > 0);
  }
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const max = Math.max(...times);
  console.log(`      → dense 10 次: avg=${avg.toFixed(2)}ms, max=${max.toFixed(2)}ms`);
});

/* ================================================================== */
const failed = results.filter((r) => !r.ok);
console.log(`\n================ 测试汇总 ================`);
console.log(`总计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) {
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  process.exit(1);
} else {
  console.log('ALL TESTS PASSED');
}
