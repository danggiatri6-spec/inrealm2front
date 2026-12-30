#!/usr/bin/env node
/**
 * plantPackModule3.test.mjs — 模块三（前端面板 + Three 渲染器）自测
 *
 * 运行环境：Node >= 22（ESM），需先安装测试依赖：
 *   npm i -D jsdom three
 * 运行：
 *   node --experimental-strip-types tests/plantPackModule3.test.mjs
 *   （若你的 node_modules 在别处，可用环境变量指定：
 *     PLANT_PACK_WEB_ROOT=/path/to/inrealm2-frontend/web NODE_PATH=...）
 *
 * 覆盖：
 *   P1. 面板纯函数：baseUrl 归一 / 缩略图 URL / 生态筛选 / 预设 id / 统计汇总 / 数字格式 / manifest（inrealm-scene-pack v1）
 *   P2. 面板 DOM（jsdom）：目录加载与卡片渲染、缩略图地址、分层分组、折叠/展开、生态筛选、
 *       三个一键预设、单卡片勾选、繁茂度、贴墙花境开关、一键布置、换一批（Seed+1）、撤销（历史栈）、
 *       一键清空、导出 manifest.json、统计条（棵数/明细/三角面/耗时/Seed）、加载失败重试、destroy
 *   P3. Three 渲染器（真实 three 数学 + Mock GLTFLoader）：InstancedMesh 数量与矩阵、同款 glb 只加载一次、
 *       换一批复用模板缓存、空数组/clear 清空、dispose 释放 geometry/material/texture、并发 apply 只保留最新、进度回调
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import * as THREE from 'three';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = process.env.PLANT_PACK_WEB_ROOT || path.resolve(HERE, '..', 'web');
const PANEL_PATH = path.join(WEB_ROOT, 'js', 'plantPackPanel.mjs');
const RENDERER_PATH = path.join(WEB_ROOT, 'js', 'plantPackThreeRenderer.mjs');
const PLACER_PATH = path.join(WEB_ROOT, 'js', 'parcelPlantPlacer.mjs');
const CSS_PATH = path.join(WEB_ROOT, 'css', 'plant-pack-panel.css');

const panelMod = await import(pathToFileURL(PANEL_PATH).href);
const rendererMod = await import(pathToFileURL(RENDERER_PATH).href);
const placerMod = await import(pathToFileURL(PLACER_PATH).href);

const results = [];
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      results.push({ name, ok: true });
      console.log(`  ✓ ${name}`);
    })
    .catch((err) => {
      results.push({ name, ok: false, err });
      console.log(`  ✗ ${name}\n      ${String(err && err.stack ? err.stack : err).split('\n').join('\n      ')}`);
    });
}
function section(title) {
  console.log(`\n${title}`);
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (predicate()) return;
    await tick(10);
  }
  throw new Error(`waitFor 超时：${label}`);
}

/* ============================================================================
 * 夹具：植物目录 / 合成地形 / jsdom
 * ========================================================================== */

const CATALOG = {
  version: '1.0.0',
  baseUrl: 'https://cdn.inrealm.cc/plant-pack/',
  plants: [
    { id: 'pine_tree_01', name: '高山松', biome: 'alpine', layer: 'tree', glb: 'models/pine_tree_01.glb', thumb: 'thumbs/pine_tree_01.webp', triangles: 4200, minSpacing: 5.5, crownRadius: 2.8, scaleRange: [0.85, 1.2], maxTiltDeg: 4.0, sink: 0.35 },
    { id: 'oak_tree_01', name: '阔叶栎', biome: 'woodland', layer: 'tree', glb: 'models/oak_tree_01.glb', thumb: 'thumbs/oak_tree_01.webp', triangles: 6800, minSpacing: 6.0, crownRadius: 3.4, scaleRange: [0.9, 1.25], maxTiltDeg: 3.0, sink: 0.4 },
    { id: 'palm_tree_01', name: '海滨棕榈', biome: 'coastal', layer: 'tree', glb: 'models/palm_tree_01.glb', thumb: 'thumbs/palm_tree_01.webp', triangles: 3900, minSpacing: 4.5, crownRadius: 2.2, scaleRange: [0.9, 1.15], maxTiltDeg: 5.0, sink: 0.3 },
    { id: 'alpine_shrub_01', name: '高山灌', biome: 'alpine', layer: 'shrub', glb: 'models/alpine_shrub_01.glb', thumb: 'thumbs/alpine_shrub_01.webp', triangles: 1100, minSpacing: 2.2, crownRadius: 1.0, scaleRange: [0.8, 1.1], maxTiltDeg: 6.0, sink: 0.1 },
    { id: 'fern_shrub_01', name: '林下蕨灌', biome: 'woodland', layer: 'shrub', glb: 'models/fern_shrub_01.glb', thumb: 'thumbs/fern_shrub_01.webp', triangles: 1300, minSpacing: 2.0, crownRadius: 1.1, scaleRange: [0.8, 1.2], maxTiltDeg: 6.0, sink: 0.12 },
    { id: 'coastal_bush_01', name: '海滨灌丛', biome: 'coastal', layer: 'shrub', glb: 'models/coastal_bush_01.glb', thumb: 'thumbs/coastal_bush_01.webp', triangles: 1400, minSpacing: 2.4, crownRadius: 1.3, scaleRange: [0.85, 1.15], maxTiltDeg: 6.0, sink: 0.15 },
    { id: 'grass_tuft_01', name: '温带草丛', biome: 'woodland', layer: 'grass', glb: 'models/grass_tuft_01.glb', thumb: 'thumbs/grass_tuft_01.webp', triangles: 260, minSpacing: 0.9, crownRadius: 0.4, scaleRange: [0.8, 1.3], maxTiltDeg: 8.0, sink: 0.05 },
    { id: 'fern_bush_01', name: '蕨类丛', biome: 'woodland', layer: 'grass', glb: 'models/fern_bush_01.glb', thumb: 'thumbs/fern_bush_01.webp', triangles: 320, minSpacing: 1.1, crownRadius: 0.6, scaleRange: [0.85, 1.25], maxTiltDeg: 6.0, sink: 0.08 },
    { id: 'alpine_grass_01', name: '高山草甸', biome: 'alpine', layer: 'grass', glb: 'models/alpine_grass_01.glb', thumb: 'thumbs/alpine_grass_01.webp', triangles: 240, minSpacing: 0.85, crownRadius: 0.35, scaleRange: [0.8, 1.2], maxTiltDeg: 8.0, sink: 0.05 },
  ],
};

const CATALOG_LIST = CATALOG.plants;
const BASE_URL = 'https://cdn.inrealm.cc/plant-pack/';

// 合成地形：64m×64m，97×97 灰度，平缓起伏（坡度远小于 26°），无水体
const TW = 97;
const TH = 97;
const WORLD_SIZE = 64;
const heightsGray = new Float32Array(TW * TH);
for (let j = 0; j < TH; j++) {
  for (let i = 0; i < TW; i++) {
    const x = (i / (TW - 1)) * WORLD_SIZE;
    const z = (j / (TH - 1)) * WORLD_SIZE;
    const h = 3 + 0.8 * Math.sin(x * 0.2) + 0.6 * Math.cos(z * 0.17);
    heightsGray[j * TW + i] = h / 12; // 归一化到 [0,1]，minHeight=0 maxHeight=12
  }
}
const PARCEL = { minX: 4, maxX: 44, minZ: 4, maxZ: 44 };
const HOUSE = { minX: 16, maxX: 28, minZ: 16, maxZ: 26, frontDir: [0, -1] };
const HEIGHT_CTX = {
  heightData: new Uint8Array(Array.from(heightsGray, (v) => Math.round(v * 255))),
  width: TW,
  height: TH,
  worldSize: WORLD_SIZE,
  worldOrigin: [0, 0],
  minHeight: 0,
  maxHeight: 12,
  waterLevel: null,
  parcelBounds: PARCEL,
  houseBBox: HOUSE,
};

// jsdom 全局环境
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'https://inrealm.test/viewer/',
  pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Event = dom.window.Event;

function mockFetchOk(payload, calls) {
  return async (url) => {
    if (calls) calls.push(url);
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(payload)) };
  };
}

/* ============================================================================
 * P1. 面板纯函数
 * ========================================================================== */
section('P1. 面板纯函数（无 DOM 依赖）');

await test('normalizeBaseUrl / resolveAssetUrl：斜杠归一与绝对地址透传', () => {
  const { normalizeBaseUrl, resolveAssetUrl } = panelMod;
  assert.equal(normalizeBaseUrl('https://cdn.inrealm.cc/plant-pack'), 'https://cdn.inrealm.cc/plant-pack/');
  assert.equal(normalizeBaseUrl('https://cdn.inrealm.cc/plant-pack/'), 'https://cdn.inrealm.cc/plant-pack/');
  assert.equal(normalizeBaseUrl('/plant-pack/'), '/plant-pack/');
  assert.equal(normalizeBaseUrl(''), '');
  assert.equal(resolveAssetUrl(BASE_URL, 'thumbs/pine_tree_01.webp'), BASE_URL + 'thumbs/pine_tree_01.webp');
  assert.equal(resolveAssetUrl('/plant-pack', '/thumbs/x.webp'), '/plant-pack/thumbs/x.webp');
  assert.equal(resolveAssetUrl(BASE_URL, 'https://other.cdn/x.webp'), 'https://other.cdn/x.webp');
});

await test('filterByBiome / getPresetPlantIds：生态筛选与三个预设的植物集合正确', () => {
  const { filterByBiome, getPresetPlantIds } = panelMod;
  assert.equal(filterByBiome(CATALOG_LIST, 'all').length, 9);
  assert.deepEqual(filterByBiome(CATALOG_LIST, 'alpine').map((p) => p.id).sort(), ['alpine_grass_01', 'alpine_shrub_01', 'pine_tree_01']);
  assert.deepEqual(filterByBiome(CATALOG_LIST, 'coastal').map((p) => p.id).sort(), ['coastal_bush_01', 'palm_tree_01']);
  assert.deepEqual(filterByBiome(CATALOG_LIST, 'woodland').map((p) => p.id).sort(), ['fern_bush_01', 'fern_shrub_01', 'grass_tuft_01', 'oak_tree_01']);
  assert.deepEqual(getPresetPlantIds(CATALOG_LIST, 'alpine').sort(), ['alpine_grass_01', 'alpine_shrub_01', 'pine_tree_01']);
  assert.deepEqual(getPresetPlantIds(CATALOG_LIST, 'coastal').sort(), ['coastal_bush_01', 'palm_tree_01']);
  assert.deepEqual(getPresetPlantIds(CATALOG_LIST, 'woodland').sort(), ['fern_bush_01', 'fern_shrub_01', 'grass_tuft_01', 'oak_tree_01']);
  assert.deepEqual(getPresetPlantIds(CATALOG_LIST, 'unknown'), []);
});

await test('summarizeInstances / formatInt / formatTriangles / formatElapsed', () => {
  const { summarizeInstances, formatInt, formatTriangles, formatElapsed } = panelMod;
  const instances = [
    { plantId: 'pine_tree_01' },
    { plantId: 'pine_tree_01' },
    { plantId: 'alpine_shrub_01' },
    { plantId: 'alpine_grass_01' },
    { plantId: 'unknown_plant' },
  ];
  const s = summarizeInstances(instances, CATALOG_LIST);
  assert.equal(s.total, 5);
  assert.equal(s.tree, 2);
  assert.equal(s.shrub, 1);
  assert.equal(s.grass, 1);
  assert.equal(s.triangles, 4200 * 2 + 1100 + 240);
  assert.deepEqual(summarizeInstances([], CATALOG_LIST), { total: 0, tree: 0, shrub: 0, grass: 0, triangles: 0 });
  assert.equal(formatInt(4200), '4,200');
  assert.equal(formatInt(1234567), '1,234,567');
  assert.equal(formatInt(0), '0');
  assert.equal(formatTriangles(1234567), '1.23M');
  assert.equal(formatTriangles(15420), '15.4k');
  assert.equal(formatTriangles(5420), '5,420');
  assert.equal(formatTriangles(320), '320');
  assert.equal(formatElapsed(12.94), '12.9 ms');
  assert.equal(formatElapsed(5.123), '5.12 ms');
  assert.equal(formatElapsed(null), '—');
});

await test('buildManifest：兼容 inrealm-scene-pack v1（content.models 含 id/name/asset/position/rotation/scale）', () => {
  const { buildManifest } = panelMod;
  const instances = [
    {
      id: 'plant_inst_001',
      plantId: 'pine_tree_01',
      model: BASE_URL + 'models/pine_tree_01.glb',
      position: [10.5, 2.65, 20.25],
      rotation: [0.01, 1.57, -0.02],
      scale: [1.05, 0.98, 1.05],
    },
    {
      id: 'plant_inst_002',
      plantId: 'alpine_grass_01',
      model: BASE_URL + 'models/alpine_grass_01.glb',
      position: [11.5, 2.9, 21.25],
      rotation: [0, 0.5, 0],
      scale: [1, 1, 1],
    },
  ];
  const manifest = buildManifest({
    instances,
    catalog: CATALOG_LIST,
    baseUrl: 'https://cdn.inrealm.cc/plant-pack',
    options: { density: 'dense', foundationPlanting: true },
    stats: { elapsedMs: 12.345 },
    seed: 7,
    generatedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(manifest.schema, 'inrealm-scene-pack');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.baseUrl, 'https://cdn.inrealm.cc/plant-pack/');
  assert.equal(manifest.seed, 7);
  assert.deepEqual(manifest.options, { density: 'dense', foundationPlanting: true });
  assert.equal(manifest.generatedAt, '2026-12-31T00:00:00.000Z');
  assert.equal(manifest.content.models.length, 2);
  const m0 = manifest.content.models[0];
  assert.equal(m0.id, 'plant_inst_001');
  assert.equal(m0.name, '高山松');
  assert.equal(m0.asset, BASE_URL + 'models/pine_tree_01.glb');
  assert.deepEqual(m0.position, [10.5, 2.65, 20.25]);
  assert.deepEqual(m0.rotation, [0.01, 1.57, -0.02]);
  assert.deepEqual(m0.scale, [1.05, 0.98, 1.05]);
  assert.equal(m0.layer, 'tree');
  assert.equal(m0.biome, 'alpine');
  assert.deepEqual(manifest.stats, { total: 2, tree: 1, shrub: 0, grass: 1, triangles: 4440, elapsedMs: 12.35 });
  assert.equal(buildManifest({ instances: [], catalog: CATALOG_LIST }).content.models.length, 0);
});

/* ============================================================================
 * P2. 面板 DOM 集成（jsdom + 真实布点引擎）
 * ========================================================================== */
section('P2. 面板 DOM 集成（jsdom + 真实 parcelPlantPlacer）');

const fetchCalls = [];
const changeCalls = [];
const exportCalls = [];
let ctxMode = 'raw'; // 'raw' | 'terrain'

const prebuiltTerrain = new placerMod.TerrainSampler(HEIGHT_CTX.heightData, {
  width: TW,
  height: TH,
  worldSize: WORLD_SIZE,
  worldOrigin: [0, 0],
  minHeight: 0,
  maxHeight: 12,
  waterLevel: null,
});

const panel = panelMod.createPlantPackPanel({
  container: '#app',
  baseUrl: 'https://cdn.inrealm.cc/plant-pack', // 故意不带尾部斜杠，验证自动补全
  fetchImpl: mockFetchOk(CATALOG, fetchCalls),
  downloadManifest: false, // jsdom 无 URL.createObjectURL，关闭自动下载
  getPlacementContext: () => (ctxMode === 'terrain' ? { ...HEIGHT_CTX, terrain: prebuiltTerrain } : { ...HEIGHT_CTX }),
  onInstancesChanged: (instances, meta) => changeCalls.push({ instances, meta }),
  onExportManifest: (manifest) => exportCalls.push(manifest),
});
const root = panel.root;

await test('目录加载：请求 ${baseUrl}/plant_catalog.json，渲染 9 张卡片、3 个层级分组、缩略图指向 baseUrl', async () => {
  await panel.whenReady();
  await tick(20);
  const cardEls = root.querySelectorAll('.pp-card');
  assert.equal(cardEls.length, 9);
  assert.equal(cardEls[0].dataset.plantId, 'pine_tree_01'); // 乔木分组在最前
  const groupTitles = [...root.querySelectorAll('.pp-group-title')].map((el) => el.textContent);
  assert.equal(groupTitles.length, 3);
  assert.ok(groupTitles[0].startsWith('乔木'), groupTitles[0]);
  assert.ok(groupTitles[1].startsWith('灌木'), groupTitles[1]);
  assert.ok(groupTitles[2].startsWith('草丛'), groupTitles[2]);
  const firstImg = root.querySelector('.pp-card .pp-thumb');
  assert.equal(firstImg.getAttribute('src'), BASE_URL + 'thumbs/pine_tree_01.webp');
  assert.equal(firstImg.getAttribute('alt'), '高山松');
  assert.ok(root.querySelector('.pp-card .pp-card-name').textContent === '高山松');
  assert.ok(root.querySelector('.pp-card .pp-card-sub').textContent.includes('4,200 面'));
  assert.deepEqual(fetchCalls, [BASE_URL + 'plant_catalog.json']);
  assert.equal(root.querySelector('.pp-card-check').textContent, '✓');
});

await test('三个预设按钮与生态筛选标签齐全；初始未勾选、布置按钮禁用', () => {
  const presets = [...root.querySelectorAll('.pp-preset')].map((b) => b.dataset.preset);
  assert.deepEqual(presets, ['alpine', 'coastal', 'woodland']);
  const presetLabels = [...root.querySelectorAll('.pp-preset-label')].map((b) => b.textContent);
  assert.deepEqual(presetLabels, ['高山松林', '海滨度假', '温带林地']);
  const filters = [...root.querySelectorAll('.pp-filter')].map((b) => b.dataset.biome);
  assert.deepEqual(filters, ['all', 'alpine', 'coastal', 'woodland']);
  assert.equal(root.querySelectorAll('.pp-card[aria-pressed="true"]').length, 0);
  assert.equal(root.querySelector('[data-action="place"]').disabled, true);
  assert.equal(root.querySelector('[data-action="undo"]').disabled, true);
  assert.equal(root.querySelector('[data-action="export"]').disabled, true);
  assert.equal(root.querySelector('.pp-hint').textContent, '已选 0 / 9 种');
});

await test('可折叠：点击收起 → data-collapsed=true / aria-expanded=false / 文案「展开」，再点恢复', () => {
  const btn = root.querySelector('.pp-collapse-btn');
  const panelEl = root;
  assert.equal(panelEl.dataset.collapsed, 'false');
  btn.click();
  assert.equal(panelEl.dataset.collapsed, 'true');
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.equal(root.querySelector('.pp-collapse-text').textContent, '展开');
  btn.click();
  assert.equal(panelEl.dataset.collapsed, 'false');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  assert.equal(root.querySelector('.pp-collapse-text').textContent, '收起');
});

await test('生态筛选：高山 → 3 张卡片；海滨 → 2；树林 → 4；全部 → 9', () => {
  const clickFilter = (id) => root.querySelector(`.pp-filter[data-biome="${id}"]`).click();
  clickFilter('alpine');
  assert.equal(root.querySelectorAll('.pp-card').length, 3);
  assert.equal(root.querySelector('.pp-filter[data-biome="alpine"]').dataset.active, 'true');
  clickFilter('coastal');
  assert.equal(root.querySelectorAll('.pp-card').length, 2);
  clickFilter('woodland');
  assert.equal(root.querySelectorAll('.pp-card').length, 4);
  clickFilter('all');
  assert.equal(root.querySelectorAll('.pp-card').length, 9);
});

await test('一键预设「高山松林」：自动勾选 3 种 alpine 植物并高亮卡片与预设', () => {
  root.querySelector('.pp-preset[data-preset="alpine"]').click();
  assert.deepEqual([...panel.state.selectedIds].sort(), ['alpine_grass_01', 'alpine_shrub_01', 'pine_tree_01']);
  const selected = root.querySelectorAll('.pp-card[aria-pressed="true"]');
  assert.equal(selected.length, 3);
  assert.equal(root.querySelector('.pp-preset[data-preset="alpine"]').dataset.active, 'true');
  assert.equal(root.querySelector('.pp-preset[data-preset="coastal"]').dataset.active, 'false');
  assert.equal(root.querySelector('.pp-hint').textContent, '已选 3 / 9 种');
  assert.equal(root.querySelector('[data-action="place"]').disabled, false);
  // 预设把筛选同步到该生态
  assert.equal(root.querySelector('.pp-filter[data-biome="alpine"]').dataset.active, 'true');
});

await test('单卡片勾选/取消：切换 aria-pressed、分组计数与已选数量', () => {
  root.querySelector('.pp-filter[data-biome="all"]').click();
  const card = root.querySelector('.pp-card[data-plant-id="oak_tree_01"]');
  card.click();
  assert.equal(card.getAttribute('aria-pressed'), 'true');
  assert.ok(panel.state.selectedIds.has('oak_tree_01'));
  assert.equal(root.querySelector('.pp-hint').textContent, '已选 4 / 9 种');
  assert.equal(root.querySelector('.pp-preset[data-preset="alpine"]').dataset.active, 'false');
  const treeGroupCount = root.querySelector('.pp-group .pp-group-count').textContent;
  assert.equal(treeGroupCount, '2 / 3'); // 乔木：pine + oak
  card.click();
  assert.equal(card.getAttribute('aria-pressed'), 'false');
  assert.equal(root.querySelector('.pp-hint').textContent, '已选 3 / 9 种');
});

let placedPlace = null;
let placedReroll = null;
let seedAfterPlace = null;
let seedAfterReroll = null;

await test('一键布置：生成实例、回调 onInstancesChanged(action=place)、统计条显示棵数/明细/面数/耗时/Seed', async () => {
  changeCalls.length = 0;
  root.querySelector('[data-action="place"]').click();
  await waitFor(() => changeCalls.length === 1, 5000, 'place callback');
  const { instances, meta } = changeCalls[0];
  assert.ok(instances.length > 20, `实例数过少: ${instances.length}`);
  assert.equal(meta.action, 'place');
  assert.equal(meta.seed, 1);
  assert.deepEqual(meta.options, { density: 'medium', foundationPlanting: false, seed: 1 });
  assert.equal(meta.stats.counts.total, instances.length);
  assert.ok(instances.every((i) => i.model.startsWith(BASE_URL + 'models/')));
  placedPlace = instances;
  seedAfterPlace = meta.seed;
  // 统计条
  const statsText = root.querySelector('.pp-stats').textContent;
  assert.ok(statsText.includes(String(instances.length)), '统计条应显示总棵数: ' + statsText);
  assert.ok(/乔 \d+ · 灌 \d+ · 草 \d+/.test(statsText), '统计条应有明细: ' + statsText);
  assert.ok(/\d+(\.\d+)? ms/.test(statsText), '统计条应有耗时: ' + statsText);
  assert.ok(statsText.includes('Seed'), '统计条应有 Seed');
  assert.equal(root.querySelector('[data-action="undo"]').disabled, false);
  assert.equal(root.querySelector('[data-action="export"]').disabled, false);
  const summary = panelMod.summarizeInstances(instances, CATALOG_LIST);
  assert.equal(root.querySelector('.pp-stat-total b').textContent, String(instances.length));
  assert.equal(root.querySelector('.pp-stat-breakdown').textContent, `乔 ${summary.tree} · 灌 ${summary.shrub} · 草 ${summary.grass}`);
  assert.equal(root.querySelectorAll('.pp-dirty').length, 1);
});

await test('换一批：Seed 递增、结果变化、action=reroll、统计条 Seed 刷新', async () => {
  changeCalls.length = 0;
  root.querySelector('[data-action="reroll"]').click();
  await waitFor(() => changeCalls.length === 1, 5000, 'reroll callback');
  const { instances, meta } = changeCalls[0];
  assert.equal(meta.action, 'reroll');
  assert.equal(meta.seed, seedAfterPlace + 1);
  assert.notEqual(JSON.stringify(instances), JSON.stringify(placedPlace));
  const seedStat = [...root.querySelectorAll('.pp-stat')].find((el) => el.textContent.startsWith('Seed'));
  assert.equal(seedStat.querySelector('b').textContent, String(seedAfterPlace + 1));
  placedReroll = instances;
  seedAfterReroll = meta.seed;
});

await test('撤销（历史栈）：撤销回到上一次结果并还原 Seed；再撤销回到空场景，栈空后按钮禁用', () => {
  changeCalls.length = 0;
  root.querySelector('[data-action="undo"]').click();
  assert.equal(changeCalls.length, 1);
  assert.equal(changeCalls[0].meta.action, 'undo');
  assert.equal(changeCalls[0].meta.seed, seedAfterPlace, '撤销后 Seed 应还原为布置时的 Seed');
  assert.equal(JSON.stringify(changeCalls[0].instances), JSON.stringify(placedPlace), '撤销应完整恢复上一次的实例数组');
  const seedStat = [...root.querySelectorAll('.pp-stat')].find((el) => el.textContent.startsWith('Seed'));
  assert.equal(seedStat.querySelector('b').textContent, String(seedAfterPlace));
  assert.equal(root.querySelector('[data-action="undo"]').disabled, false, '仍有更早的历史（空场景快照）');
  // 再撤销一次：回到首次布置前的空场景
  changeCalls.length = 0;
  root.querySelector('[data-action="undo"]').click();
  assert.equal(changeCalls.length, 1);
  assert.equal(changeCalls[0].meta.action, 'undo');
  assert.equal(changeCalls[0].instances.length, 0);
  assert.equal(panel.state.instances.length, 0);
  assert.equal(root.querySelector('.pp-stat-total b').textContent, '0');
  assert.equal(root.querySelector('[data-action="undo"]').disabled, true, '历史栈清空后撤销按钮应禁用');
  // 栈空后再点撤销：无回调，仅提示
  changeCalls.length = 0;
  root.querySelector('[data-action="undo"]').click();
  assert.equal(changeCalls.length, 0);
});

await test('重复一键布置：相同 Seed/选项结果 100% 一致；一键清空 → 回调空数组(action=clear) → 可撤销恢复', async () => {
  changeCalls.length = 0;
  root.querySelector('[data-action="place"]').click();
  await waitFor(() => changeCalls.length === 1, 5000, 're-place callback');
  assert.equal(JSON.stringify(changeCalls[0].instances), JSON.stringify(placedPlace), '相同 Seed 重新布置应逐字节一致');
  const beforeClear = panel.state.instances.length;
  assert.ok(beforeClear > 0);
  // 一键清空
  changeCalls.length = 0;
  root.querySelector('[data-action="clear"]').click();
  assert.equal(changeCalls.length, 1);
  assert.equal(changeCalls[0].meta.action, 'clear');
  assert.equal(changeCalls[0].instances.length, 0);
  assert.equal(panel.state.instances.length, 0);
  assert.equal(root.querySelector('.pp-stat-total b').textContent, '0');
  assert.equal(root.querySelector('.pp-stat-breakdown').textContent, '乔 0 · 灌 0 · 草 0');
  assert.equal(root.querySelector('[data-action="export"]').disabled, true);
  // 撤销清空
  changeCalls.length = 0;
  root.querySelector('[data-action="undo"]').click();
  assert.equal(changeCalls.length, 1);
  assert.equal(changeCalls[0].meta.action, 'undo');
  assert.equal(changeCalls[0].instances.length, beforeClear);
  assert.equal(JSON.stringify(changeCalls[0].instances), JSON.stringify(placedPlace));
  assert.equal(root.querySelector('.pp-stat-total b').textContent, String(beforeClear));
});

await test('导出 manifest.json：回调内容与实例一致（inrealm-scene-pack v1）', () => {
  exportCalls.length = 0;
  const count = panel.state.instances.length;
  root.querySelector('[data-action="export"]').click();
  assert.equal(exportCalls.length, 1);
  const manifest = exportCalls[0];
  assert.equal(manifest.schema, 'inrealm-scene-pack');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.content.models.length, count);
  const first = panel.state.instances[0];
  const m0 = manifest.content.models[0];
  assert.equal(m0.id, first.id);
  assert.equal(m0.asset, first.model);
  assert.deepEqual(m0.position, first.position);
  assert.deepEqual(m0.rotation, first.rotation);
  assert.deepEqual(m0.scale, first.scale);
  assert.ok(m0.name && m0.name.length > 0);
  // 控制器直接调用也返回 manifest
  const ret = panel.exportManifest();
  assert.equal(ret.manifest.content.models.length, count);
});

await test('繁茂度切换 + 贴墙花境开关：写入 options、脏标记出现、重新布置后生效', async () => {
  // 切到「茂密」
  root.querySelector('.pp-seg-btn[data-density="dense"]').click();
  assert.equal(panel.state.density, 'dense');
  assert.equal(root.querySelector('.pp-seg-btn[data-density="dense"]').dataset.active, 'true');
  // 打开贴墙花境
  const cb = root.querySelector('.pp-switch input[type="checkbox"]');
  assert.equal(cb.checked, false);
  cb.checked = true;
  cb.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(panel.state.foundationPlanting, true);
  // 脏标记可见
  assert.equal(root.querySelector('.pp-dirty').hasAttribute('hidden'), false);
  // 重新布置（一键布置）
  changeCalls.length = 0;
  root.querySelector('[data-action="place"]').click();
  await waitFor(() => changeCalls.length === 1, 5000, 'dense place callback');
  const { instances, meta } = changeCalls[0];
  assert.equal(meta.action, 'place');
  assert.deepEqual(meta.options, { density: 'dense', foundationPlanting: true, seed: seedAfterPlace });
  assert.ok(instances.length > 20);
  assert.equal(root.querySelector('.pp-dirty').hasAttribute('hidden'), true);
});


await test('getPlacementContext 直接返回 TerrainSampler 也可布置（action=place）', async () => {
  ctxMode = 'terrain';
  changeCalls.length = 0;
  root.querySelector('[data-action="place"]').click();
  await waitFor(() => changeCalls.length === 1, 5000, 'terrain place callback');
  assert.equal(changeCalls[0].meta.action, 'place');
  assert.ok(changeCalls[0].instances.length > 20);
  ctxMode = 'raw';
});

await test('加载失败展示错误占位与「重试」按钮，重试成功后正常渲染卡片', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let attempts = 0;
  const failingFetch = async (url) => {
    attempts++;
    if (attempts === 1) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(CATALOG)) };
  };
  const p2 = panelMod.createPlantPackPanel({
    container: host,
    baseUrl: BASE_URL,
    fetchImpl: failingFetch,
    downloadManifest: false,
    getPlacementContext: () => HEIGHT_CTX,
  });
  await p2.whenReady();
  await tick(20);
  const errBox = host.querySelector('.pp-placeholder--error');
  assert.ok(errBox, '应显示错误占位');
  assert.ok(errBox.textContent.includes('404'));
  const retry = errBox.querySelector('.pp-retry-btn');
  assert.ok(retry, '应有重试按钮');
  retry.click();
  await waitFor(() => host.querySelectorAll('.pp-card').length === 9, 3000, 'retry cards');
  assert.equal(host.querySelectorAll('.pp-placeholder--error').length, 0);
  assert.equal(attempts, 2);
  p2.destroy();
  host.remove();
});

await test('CSS 文件存在且包含关键样式（毛玻璃 / 折叠态 / 卡片选中态 / 响应式）', () => {
  assert.ok(existsSync(CSS_PATH), '缺少 plant-pack-panel.css');
  const css = readFileSync(CSS_PATH, 'utf8');
  for (const token of ['.pp-panel', 'backdrop-filter', '.pp-panel[data-collapsed="true"]', '.pp-card[aria-pressed="true"]', '.pp-preset[data-active="true"]', '.pp-stats', '@media (max-width: 720px)', '.pp-toast']) {
    assert.ok(css.includes(token), `CSS 缺少关键片段: ${token}`);
  }
  assert.ok(css.includes('position: fixed'));
  assert.ok(css.includes('right: var(--pp-offset-right)'));
});

await test('destroy()：面板节点从容器移除', () => {
  panel.destroy();
  assert.equal(document.querySelector('#app').querySelector('.pp-panel'), null);
});

/* ============================================================================
 * P3. Three 渲染器（真实 three 数学 + Mock GLTFLoader）
 * ========================================================================== */
section('P3. Three 渲染器（真实 three + Mock GLTFLoader）');

class MockGLTFLoader {
  static calls = [];
  static delays = {};
  static records = new Map(); // url -> { geo: [], mat: [], tex: [] }
  constructor() {}
  load(url, onLoad, onProgress, onError) {
    MockGLTFLoader.calls.push(url);
    const delay = MockGLTFLoader.delays[url] || 0;
    setTimeout(() => {
      try {
        const rec = { geo: [], mat: [], tex: [] };
        MockGLTFLoader.records.set(url, rec);
        const makeGeo = () => {
          const g = new THREE.BoxGeometry(1, 1, 1);
          const orig = g.dispose.bind(g);
          rec.geo.push(g);
          g.dispose = () => orig();
          return g;
        };
        const makeMat = (withMap) => {
          const m = new THREE.MeshStandardMaterial();
          const orig = m.dispose.bind(m);
          if (withMap) {
            const t = new THREE.Texture();
            const origT = t.dispose.bind(t);
            rec.tex.push(t);
            t.dispose = () => origT();
            m.map = t;
          }
          rec.mat.push(m);
          m.dispose = () => orig();
          return m;
        };
        const root = new THREE.Group();
        root.name = 'mockRoot';
        const mesh1 = new THREE.Mesh(makeGeo(), makeMat(true));
        mesh1.name = 'trunk';
        root.add(mesh1);
        const child = new THREE.Group();
        child.name = 'crownHolder';
        child.position.set(0, 1, 0);
        const mesh2 = new THREE.Mesh(makeGeo(), makeMat(false));
        mesh2.name = 'crown';
        child.add(mesh2);
        root.add(child);
        if (typeof onLoad === 'function') onLoad({ scene: root });
      } catch (err) {
        if (typeof onError === 'function') onError(err);
      }
    }, delay);
  }
}

rendererMod.configurePlantPackRenderer({ three: THREE, GLTFLoader: MockGLTFLoader });

const M_PINE = 'https://cdn.inrealm.cc/plant-pack/models/pine_tree_01.glb';
const M_OAK = 'https://cdn.inrealm.cc/plant-pack/models/oak_tree_01.glb';
const SAMPLE_INSTANCES = [
  { id: 'plant_inst_001', plantId: 'pine_tree_01', model: M_PINE, position: [1, 2, 3], rotation: [0, Math.PI / 2, 0], scale: [2, 1, 2] },
  { id: 'plant_inst_002', plantId: 'pine_tree_01', model: M_PINE, position: [5, 6, 7], rotation: [0, 0, 0], scale: [1, 1, 1] },
  { id: 'plant_inst_003', plantId: 'oak_tree_01', model: M_OAK, position: [9, 10, 11], rotation: [0, 0, 0], scale: [1.5, 1.5, 1.5] },
];

await test('applyPlantInstances：每个模型 2 个子 Mesh → 4 个 InstancedMesh，实例数 2/2/1/1，同款 glb 只加载一次', async () => {
  MockGLTFLoader.calls.length = 0;
  const scene = new THREE.Scene();
  const progress = [];
  const res = await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES, { onProgress: (p) => progress.push(p) });
  assert.equal(res.count, 3);
  assert.equal(res.modelCount, 2);
  assert.equal(res.meshes, 4);
  assert.deepEqual([...MockGLTFLoader.calls].sort(), [M_PINE, M_OAK].sort());
  assert.equal(res.group.name, 'PlantPackInstances');
  assert.equal(res.group.children.length, 4);
  const ims = res.group.children;
  assert.ok(ims.every((m) => m.isInstancedMesh));
  const counts = ims.map((m) => m.count).sort((a, b) => a - b);
  assert.deepEqual(counts, [1, 1, 2, 2]);
  assert.ok(ims.every((m) => m.frustumCulled === false && m.castShadow === true && m.receiveShadow === true));
  const info = rendererMod.getPlantPackInfo(scene);
  assert.deepEqual({ count: info.count, modelCount: info.modelCount, meshes: info.meshes, hasGroup: info.hasGroup, cachedModels: info.cachedModels }, { count: 3, modelCount: 2, meshes: 4, hasGroup: true, cachedModels: 2 });
  assert.deepEqual(progress[0], { loaded: 0, total: 2 });
  assert.deepEqual(progress[progress.length - 1], { loaded: 2, total: 2 });
});

await test('实例矩阵正确：compose(position, Euler XYZ, scale) × 模板子节点本地矩阵（含子节点平移 (0,1,0)）', async () => {
  const scene = new THREE.Scene();
  const res = await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  const pineMeshes = res.group.children.filter((m) => m.name.includes('pine_tree_01'));
  assert.equal(pineMeshes.length, 2);
  // 找出本地矩阵为单位阵的 trunk 与带 (0,1,0) 平移的 crown：用几何体尺寸无法区分，改用矩阵结果比对
  const expectedLocal = new THREE.Matrix4().compose(
    new THREE.Vector3(1, 2, 3),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0, 'XYZ')),
    new THREE.Vector3(2, 1, 2),
  );
  const expects = [expectedLocal.clone(), expectedLocal.clone().multiply(new THREE.Matrix4().makeTranslation(0, 1, 0))];
  for (const expected of expects) {
    const found = pineMeshes.some((mesh) => {
      const m = new THREE.Matrix4();
      mesh.getMatrixAt(0, m);
      const e = m.elements;
      const ex = expected.elements;
      for (let i = 0; i < 16; i++) if (Math.abs(e[i] - ex[i]) > 1e-5) return false;
      return true;
    });
    assert.ok(found, '未找到匹配期望矩阵的 InstancedMesh 实例矩阵: ' + expected.elements.map((v) => v.toFixed(3)).join(','));
  }
  // oak 实例（唯一一个）scale 1.5：用矩阵列向量长度验证缩放
  const oakMesh = res.group.children.find((m) => m.name.includes('oak_tree_01'));
  const m = new THREE.Matrix4();
  oakMesh.getMatrixAt(0, m);
  const pos = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(Math.abs(pos.x - 9) < 1e-5 && Math.abs(pos.y - 10) < 1e-5 && Math.abs(pos.z - 11) < 1e-5, 'oak position 应为 (9,10,11)');
  const sx = new THREE.Vector3().setFromMatrixColumn(m, 0).length();
  assert.ok(Math.abs(sx - 1.5) < 1e-5, `oak scaleX 应为 1.5，实际 ${sx}`);
});

await test('换一批（再次 apply）：移除旧实例组但复用模板缓存，loader 不再重复加载', async () => {
  const scene = new THREE.Scene();
  await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  const callsBefore = MockGLTFLoader.calls.length;
  const next = SAMPLE_INSTANCES.slice(0, 2).map((inst, i) => ({ ...inst, position: [inst.position[0] + i + 1, inst.position[1], inst.position[2]] }));
  const res = await rendererMod.applyPlantInstances(scene, next);
  assert.equal(res.count, 2);
  assert.equal(MockGLTFLoader.calls.length, callsBefore, '同 URL 不应重复调用 loader.load');
  const groups = scene.children.filter((c) => c.name === 'PlantPackInstances');
  assert.equal(groups.length, 1, '场景中只应保留最新一个实例组');
  assert.equal(groups[0].children.reduce((s, m) => s + m.count, 0), 4); // 2 个 pine part × 2 实例
  assert.equal(rendererMod.getPlantPackInfo(scene).count, 2);
  assert.equal(rendererMod.getPlantPackInfo(scene).cachedModels, 2);
});

await test('清空：applyPlantInstances(scene, []) 与 clearPlantInstances(scene) 均移除实例组并保留缓存', async () => {
  const scene = new THREE.Scene();
  await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  assert.equal(scene.children.length, 1);
  const r0 = await rendererMod.applyPlantInstances(scene, []);
  assert.equal(r0.count, 0);
  assert.equal(scene.children.length, 0);
  assert.equal(rendererMod.getPlantPackInfo(scene).hasGroup, false);
  // 清空后缓存仍在 → 再次 apply 不需重新 load
  const callsBefore = MockGLTFLoader.calls.length;
  await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  assert.equal(MockGLTFLoader.calls.length, callsBefore);
  const ok = rendererMod.clearPlantInstances(scene);
  assert.equal(ok, true);
  assert.equal(scene.children.length, 0);
  assert.equal(rendererMod.getPlantPackInfo(scene).count, 0);
  assert.equal(rendererMod.getPlantPackInfo(scene).cachedModels, 2);
});

await test('disposePlantInstances：移除实例组 + 释放全部 geometry / material / texture 并清空缓存', async () => {
  const scene = new THREE.Scene();
  MockGLTFLoader.records.clear();
  await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  assert.equal(scene.children.length, 1);
  const pineRec = MockGLTFLoader.records.get(M_PINE);
  const oakRec = MockGLTFLoader.records.get(M_OAK);
  let disposedGeo = 0;
  let disposedMat = 0;
  let disposedTex = 0;
  for (const rec of [pineRec, oakRec]) {
    for (const g of rec.geo) {
      const orig = g.dispose.bind(g);
      g.dispose = () => {
        disposedGeo++;
        orig();
      };
    }
    for (const mt of rec.mat) {
      const orig = mt.dispose.bind(mt);
      mt.dispose = () => {
        disposedMat++;
        orig();
      };
    }
    for (const t of rec.tex) {
      const orig = t.dispose.bind(t);
      t.dispose = () => {
        disposedTex++;
        orig();
      };
    }
  }
  const ok = rendererMod.disposePlantInstances(scene);
  assert.equal(ok, true);
  await tick(20); // dispose 通过模板 Promise.then 异步执行
  assert.equal(scene.children.length, 0);
  assert.equal(disposedGeo, 4, '2 模型 × 2 子 Mesh 的 geometry 都应 dispose');
  assert.equal(disposedMat, 4, '4 个 material 都应 dispose');
  assert.equal(disposedTex, 2, '2 张贴图都应 dispose');
  const info = rendererMod.getPlantPackInfo(scene);
  assert.deepEqual({ count: info.count, hasGroup: info.hasGroup, cachedModels: info.cachedModels }, { count: 0, hasGroup: false, cachedModels: 0 });
  // dispose 后再次 apply：重新走 loader
  const callsBefore = MockGLTFLoader.calls.length;
  await rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  assert.equal(MockGLTFLoader.calls.length, callsBefore + 2);
});

await test('并发 apply：慢的旧请求完成后返回 stale 且不污染场景，最终只保留最新一次结果', async () => {
  const scene = new THREE.Scene();
  const slowUrl = 'https://cdn.inrealm.cc/plant-pack/models/slow_tree.glb';
  MockGLTFLoader.delays[slowUrl] = 60;
  const slowInstances = [{ id: 'slow_001', plantId: 'x', model: slowUrl, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }];
  const p1 = rendererMod.applyPlantInstances(scene, slowInstances);
  await tick(5);
  const p2 = rendererMod.applyPlantInstances(scene, SAMPLE_INSTANCES);
  const r2 = await p2;
  const r1 = await p1;
  assert.equal(r1.stale, true, '旧请求应标记 stale');
  assert.equal(r1.count, 0);
  assert.equal(r2.count, 3);
  const groups = scene.children.filter((c) => c.name === 'PlantPackInstances');
  assert.equal(groups.length, 1);
  assert.ok(groups[0].children.every((m) => m.name.includes('pine_tree_01') || m.name.includes('oak_tree_01')));
  assert.equal(rendererMod.getPlantPackInfo(scene).count, 3);
  delete MockGLTFLoader.delays[slowUrl];
});

await test('错误处理：未传 scene 抛错；load 失败的 URL 不留在缓存，后续可重试', async () => {
  await assert.rejects(() => rendererMod.applyPlantInstances(null, SAMPLE_INSTANCES), /scene/);
  class FailingLoader {
    constructor() {
      FailingLoader.attempts = 0;
    }
    load(url, onLoad, onProgress, onError) {
      FailingLoader.attempts++;
      setTimeout(() => {
        if (FailingLoader.attempts === 1) onError(new Error('模拟 404'));
        else onLoad(this._okGltf());
      }, 0);
    }
    _okGltf() {
      const g = new THREE.Group();
      g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
      return { scene: g };
    }
  }
  const scene = new THREE.Scene();
  const badUrl = 'https://cdn.inrealm.cc/plant-pack/models/retry_tree.glb';
  const insts = [{ id: 'r1', plantId: 'x', model: badUrl, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }];
  await assert.rejects(
    () => rendererMod.applyPlantInstances(scene, insts, { GLTFLoader: FailingLoader }),
    /模拟 404/,
  );
  const okRes = await rendererMod.applyPlantInstances(scene, insts, { GLTFLoader: FailingLoader });
  assert.equal(FailingLoader.attempts, 2, '失败后应允许重试重新加载');
  assert.equal(okRes.count, 1);
});

/* ============================================================================
 * 汇总
 * ========================================================================== */
const failed = results.filter((r) => !r.ok);
console.log(`\n================ 测试汇总 ================`);
console.log(`总计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) {
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  process.exit(1);
} else {
  console.log('ALL TESTS PASSED');
  process.exit(0);
}
