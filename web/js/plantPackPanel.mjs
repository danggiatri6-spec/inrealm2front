/**
 * plantPackPanel.mjs — InRealm「植物礼物包」前端面板（模块三）
 *
 * 纯原生 ES Module + DOM API（零 React / Vite / 构建依赖），浏览器直接加载。
 * 依赖同目录的布点引擎 parcelPlantPlacer.mjs（也可通过 config.placer / config.placerUrl 注入）。
 *
 * 主入口：
 *   createPlantPackPanel({ container, baseUrl, getPlacementContext, onInstancesChanged, onExportManifest })
 *
 * getPlacementContext() 需返回（同步或 Promise 均可）：
 *   {
 *     terrain: TerrainSampler,           // 推荐：直接给已构造好的 TerrainSampler
 *     // 或者给原始高度图字段（面板会用 placer.TerrainSampler 自动构造）：
 *     heightData, width, height, worldSize, worldOrigin, minHeight, maxHeight, waterLevel, splatmap,
 *     parcelBounds: { minX, maxX, minZ, maxZ },
 *     houseBBox: { minX, maxX, minZ, maxZ, frontDir: [dx, dz] },
 *   }
 *   （heightData 及地形参数也可放在 heightmap: { ... } 子对象里）
 *
 * 回调：
 *   onInstancesChanged(instances, meta) — 布置 / 换一批 / 撤销 / 清空后触发；meta = { action, seed, options, stats, selectedPlantIds }
 *   onExportManifest(manifest)          — 点击「导出 manifest.json」时触发（同时默认会触发浏览器下载）
 *
 * 纯函数工具（同步导出，可单测）：
 *   normalizeBaseUrl / resolveAssetUrl / filterByBiome / getPresetPlantIds /
 *   summarizeInstances / buildManifest / formatInt / formatTriangles / formatElapsed
 */

export const PANEL_VERSION = '1.0.0';

/** 三个一键生态预设 */
export const PRESETS = [
  { id: 'alpine', label: '高山松林', icon: '🏔️', sub: 'Alpine', biomes: ['alpine'] },
  { id: 'coastal', label: '海滨度假', icon: '🏝️', sub: 'Coastal', biomes: ['coastal'] },
  { id: 'woodland', label: '温带林地', icon: '🌳', sub: 'Woodland', biomes: ['woodland'] },
];

/** 生态筛选标签 */
export const BIOME_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'alpine', label: '高山' },
  { id: 'coastal', label: '海滨' },
  { id: 'woodland', label: '树林' },
];

export const LAYER_ORDER = ['tree', 'shrub', 'grass'];

export const LAYER_LABELS = {
  tree: '乔木',
  shrub: '灌木',
  grass: '草丛 / 蕨类',
};

export const DENSITY_OPTIONS = [
  { id: 'sparse', label: '稀疏' },
  { id: 'medium', label: '适中' },
  { id: 'dense', label: '茂密' },
];

const BIOME_LABELS = {
  alpine: '高山',
  coastal: '海滨',
  woodland: '树林',
};

const MAX_HISTORY = 30;

/* ============================================================================
 * 纯函数工具（无 DOM 依赖，可在 Node 中单测）
 * ========================================================================== */

/** 保证 baseUrl 以 "/" 结尾（空串原样返回） */
export function normalizeBaseUrl(baseUrl) {
  if (baseUrl === null || baseUrl === undefined) return '';
  const s = String(baseUrl).trim();
  if (!s) return '';
  return /\/$/.test(s) ? s : s + '/';
}

/** 把目录里的相对路径（如 "thumbs/pine_tree_01.webp"）解析为完整 URL */
export function resolveAssetUrl(baseUrl, path) {
  if (!path) return '';
  const p = String(path);
  if (/^(https?:)?\/\//i.test(p) || /^(data:|blob:)/i.test(p)) return p;
  return normalizeBaseUrl(baseUrl) + p.replace(/^\/+/, '');
}

/** 按生态筛选植物列表（'all' 或空 → 全部） */
export function filterByBiome(plants, biome) {
  const list = Array.isArray(plants) ? plants : [];
  if (!biome || biome === 'all') return list.slice();
  const b = String(biome).toLowerCase();
  return list.filter((p) => String(p && p.biome ? p.biome : '').toLowerCase() === b);
}

/** 取某个预设应勾选的植物 id 列表 */
export function getPresetPlantIds(plants, presetId) {
  const preset = PRESETS.find((p) => p.id === presetId);
  const list = Array.isArray(plants) ? plants : [];
  if (!preset) return [];
  return list
    .filter((p) => preset.biomes.includes(String(p && p.biome ? p.biome : '').toLowerCase()))
    .map((p) => p.id);
}

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/** 千分位整数，如 4200 → "4,200" */
export function formatInt(v) {
  const n = toInt(v);
  const neg = n < 0;
  const s = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? '-' + s : s;
}

/** 估算总三角面数的紧凑显示：1234567 → "1.23M"，5420 → "5.4k" */
export function formatTriangles(v) {
  const n = Math.max(0, Number(v) || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
  return formatInt(n);
}

/** 耗时显示：ms → "12.9 ms" */
export function formatElapsed(ms) {
  if (ms === null || ms === undefined || ms === '') return '—';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n >= 100) return n.toFixed(0) + ' ms';
  if (n >= 10) return n.toFixed(1) + ' ms';
  return n.toFixed(2) + ' ms';
}

/** 汇总实例列表：总棵数、乔/灌/草明细、估算总三角面 */
export function summarizeInstances(instances, catalog) {
  const byId = new Map();
  if (Array.isArray(catalog)) {
    for (const p of catalog) if (p && p.id) byId.set(p.id, p);
  }
  const result = { total: 0, tree: 0, shrub: 0, grass: 0, triangles: 0 };
  if (!Array.isArray(instances)) return result;
  for (const inst of instances) {
    if (!inst) continue;
    result.total++;
    const p = byId.get(inst.plantId);
    if (!p) continue;
    if (p.layer === 'tree') result.tree++;
    else if (p.layer === 'shrub') result.shrub++;
    else if (p.layer === 'grass') result.grass++;
    result.triangles += Math.max(0, Number(p.triangles) || 0);
  }
  return result;
}

/**
 * 构建兼容 inrealm-scene-pack v1 的 manifest.json：
 *   { schema: 'inrealm-scene-pack', version: 1, content: { models: [{ id, name, asset, position, rotation, scale, plantId, layer, biome }] }, ... }
 */
export function buildManifest(input) {
  const src = input || {};
  const instances = Array.isArray(src.instances) ? src.instances : [];
  const catalog = Array.isArray(src.catalog) ? src.catalog : [];
  const options = src.options || {};
  const stats = src.stats || null;
  const byId = new Map();
  for (const p of catalog) if (p && p.id) byId.set(p.id, p);

  const summary = summarizeInstances(instances, catalog);
  const models = [];
  for (const inst of instances) {
    if (!inst) continue;
    const p = byId.get(inst.plantId);
    const pos = Array.isArray(inst.position) ? inst.position : [0, 0, 0];
    const rot = Array.isArray(inst.rotation) ? inst.rotation : [0, 0, 0];
    const scl = Array.isArray(inst.scale) ? inst.scale : [1, 1, 1];
    models.push({
      id: inst.id,
      name: p && p.name ? p.name : inst.plantId,
      asset: inst.model,
      plantId: inst.plantId,
      layer: p ? p.layer : null,
      biome: p && p.biome ? p.biome : null,
      position: [pos[0], pos[1], pos[2]],
      rotation: [rot[0], rot[1], rot[2]],
      scale: [scl[0], scl[1], scl[2]],
    });
  }

  const elapsed = stats && Number.isFinite(Number(stats.elapsedMs)) ? Number(stats.elapsedMs) : null;
  return {
    schema: 'inrealm-scene-pack',
    version: 1,
    name: src.name || '植物礼物包自动布点',
    generator: 'inrealm-plant-pack-panel@' + PANEL_VERSION,
    generatedAt: src.generatedAt || new Date().toISOString(),
    baseUrl: normalizeBaseUrl(src.baseUrl || ''),
    seed: src.seed === undefined || src.seed === null ? null : src.seed,
    options: {
      density: options.density || 'medium',
      foundationPlanting: !!options.foundationPlanting,
    },
    stats: {
      total: summary.total,
      tree: summary.tree,
      shrub: summary.shrub,
      grass: summary.grass,
      triangles: summary.triangles,
      elapsedMs: elapsed === null ? null : Math.round(elapsed * 100) / 100,
    },
    content: {
      models,
    },
  };
}

/* ============================================================================
 * DOM 小工具
 * ========================================================================== */

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const key of Object.keys(props)) {
      const v = props[key];
      if (v === null || v === undefined || v === false) continue;
      if (key === 'class') el.className = v;
      else if (key === 'text') el.textContent = v;
      else if (key === 'dataset') Object.assign(el.dataset, v);
      else if (key === 'attrs') {
        for (const ak of Object.keys(v)) {
          const av = v[ak];
          if (av !== null && av !== undefined && av !== false) el.setAttribute(ak, String(av));
        }
      } else if (key.startsWith('on') && typeof v === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), v);
      } else if (key === 'checked' || key === 'disabled' || key === 'type' || key === 'value') {
        el[key] = v;
      } else {
        try {
          el[key] = v;
        } catch (e) {
          el.setAttribute(key, String(v));
        }
      }
    }
  }
  for (const c of children.flat(4)) {
    if (c === null || c === undefined || c === false || c === '') continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return el;
}

function canUseDOM() {
  return typeof document !== 'undefined' && typeof window !== 'undefined';
}

/* ============================================================================
 * 主入口：createPlantPackPanel
 * ========================================================================== */

/**
 * @param {object} config
 * @param {HTMLElement|string} [config.container]   面板挂载容器（DOM 元素或选择器）；默认 document.body
 * @param {string} [config.baseUrl]                 静态资源根地址（默认 '/plant-pack/'），如 'https://cdn.xxx/plant-pack/'
 * @param {() => any} config.getPlacementContext    返回地形 / Parcel / 房屋上下文（可 async）
 * @param {(instances:any[], meta:object) => any} [config.onInstancesChanged]
 * @param {(manifest:object) => any} [config.onExportManifest]
 * @param {object} [config.placer]                  直接注入布点引擎模块对象（默认动态 import './parcelPlantPlacer.mjs'）
 * @param {string} [config.placerUrl]               布点引擎 URL（默认同目录 ./parcelPlantPlacer.mjs）
 * @param {boolean} [config.autoLoad=true]          创建后自动加载 plant_catalog.json
 * @param {boolean} [config.downloadManifest=true]  导出时是否同时触发浏览器下载 manifest.json
 * @param {boolean} [config.collapsed=false]        初始是否收起
 * @param {number} [config.initialSeed=1]
 * @param {'sparse'|'medium'|'dense'} [config.initialDensity='medium']
 * @param {boolean} [config.initialFoundationPlanting=false]
 * @param {string[]|null} [config.initialSelection] 初始勾选的植物 id；null/缺省 = 不勾选
 * @param {string|null} [config.initialPreset]      初始套用的生态预设 id（如 'alpine'）
 * @param {typeof fetch} [config.fetchImpl]         自定义 fetch（测试/鉴权场景）
 */
export function createPlantPackPanel(config) {
  const cfg = config || {};
  if (!canUseDOM()) throw new Error('createPlantPackPanel 只能在浏览器环境调用');
  const {
    container = null,
    baseUrl = '/plant-pack/',
    getPlacementContext = null,
    onInstancesChanged = null,
    onExportManifest = null,
    placer = null,
    placerUrl = null,
    autoLoad = true,
    downloadManifest = true,
    collapsed = false,
    initialSeed = 1,
    initialDensity = 'medium',
    initialFoundationPlanting = false,
    initialSelection = null,
    initialPreset = null,
    fetchImpl = null,
    densityOptions = null,
  } = cfg;

  const resourceBase = normalizeBaseUrl(baseUrl);

  /* ------------------------------ 状态 ------------------------------ */
  const state = {
    collapsed: !!collapsed,
    catalog: [],
    loadingCatalog: false,
    loadError: null,
    selectedIds: new Set(Array.isArray(initialSelection) ? initialSelection : []),
    plantCounts: new Map(), // plantId -> target count (e.g. tree: 8, shrub: 16, grass: 30)
    biomeFilter: 'all',
    density: normalizeDensity(initialDensity),
    foundationPlanting: !!initialFoundationPlanting,
    seed: Number.isFinite(Number(initialSeed)) ? Math.floor(Number(initialSeed)) : 1,
    instances: [],
    stats: null,
    history: [],
    placing: false,
    dirty: false,
    lastAction: null,
  };

  function normalizeDensity(d) {
    return d === 'sparse' || d === 'medium' || d === 'dense' ? d : 'medium';
  }

  /* ------------------------------ 骨架 DOM ------------------------------ */
  const root = h('div', {
    class: 'pp-panel',
    attrs: { 'data-collapsed': state.collapsed ? 'true' : 'false', role: 'region', 'aria-label': '植物礼物包' },
  });

  const elCollapseText = h('span', { class: 'pp-collapse-text' }, state.collapsed ? '展开' : '收起');
  const elChevron = h('span', { class: 'pp-chevron', attrs: { 'aria-hidden': 'true' } }, '›');
  const btnCollapse = h(
    'button',
    {
      class: 'pp-collapse-btn',
      type: 'button',
      attrs: { 'aria-expanded': state.collapsed ? 'false' : 'true', title: '收起 / 展开面板' },
      onclick: () => setCollapsed(!state.collapsed),
    },
    elCollapseText,
    elChevron,
  );

  const header = h(
    'header',
    { class: 'pp-header' },
    h(
      'div',
      { class: 'pp-title' },
      h('span', { class: 'pp-logo', attrs: { 'aria-hidden': 'true' } }, '🌿'),
      h('span', { class: 'pp-title-text' }, '植物礼物包'),
      h('span', { class: 'pp-badge' }, 'Poly Haven · CC0'),
    ),
    btnCollapse,
  );

  /* --- 预设 --- */
  const presetButtons = new Map();
  const presetRow = h('div', { class: 'pp-presets', attrs: { role: 'group', 'aria-label': '一键生态预设' } });
  for (const preset of PRESETS) {
    const btn = h(
      'button',
      {
        class: 'pp-preset',
        type: 'button',
        dataset: { preset: preset.id, active: 'false' },
        attrs: { title: `一键勾选「${preset.label}」生态植物` },
        onclick: () => applyPreset(preset.id),
      },
      h('span', { class: 'pp-preset-icon', attrs: { 'aria-hidden': 'true' } }, preset.icon),
      h('span', { class: 'pp-preset-label' }, preset.label),
      h('span', { class: 'pp-preset-sub' }, preset.sub),
    );
    presetButtons.set(preset.id, btn);
    presetRow.appendChild(btn);
  }

  /* --- 生态筛选 --- */
  const filterButtons = new Map();
  const filterRow = h('div', { class: 'pp-filters', attrs: { role: 'tablist', 'aria-label': '按生态筛选' } });
  for (const f of BIOME_FILTERS) {
    const btn = h(
      'button',
      {
        class: 'pp-filter',
        type: 'button',
        dataset: { biome: f.id, active: 'false' },
        attrs: { role: 'tab', 'aria-selected': 'false' },
        onclick: () => {
          state.biomeFilter = f.id;
          refreshFilters();
          renderCards();
        },
      },
      f.label,
    );
    filterButtons.set(f.id, btn);
    filterRow.appendChild(btn);
  }

  /* --- 列表区 --- */
  const cardsEl = h('div', { class: 'pp-cards', attrs: { role: 'group', 'aria-label': '植物选择列表' } });
  const selectionHint = h('span', { class: 'pp-hint' }, '已选 0 种');
  const cardsLabel = h('div', { class: 'pp-section-label' }, h('span', null, '选择植物'), selectionHint);

  /* --- 控制区 --- */
  const densityButtons = new Map();
  const segWrap = h('div', { class: 'pp-seg', attrs: { role: 'group', 'aria-label': '繁茂程度' } });
  const densityList = Array.isArray(densityOptions) && densityOptions.length ? densityOptions : DENSITY_OPTIONS;
  for (const d of densityList) {
    const btn = h(
      'button',
      {
        class: 'pp-seg-btn',
        type: 'button',
        dataset: { density: d.id, active: 'false' },
        attrs: { 'aria-pressed': 'false' },
        onclick: () => setDensity(d.id),
      },
      d.label,
    );
    densityButtons.set(d.id, btn);
    segWrap.appendChild(btn);
  }
  const densityRow = h('div', { class: 'pp-control-row' }, h('span', { class: 'pp-control-label' }, '繁茂程度'), segWrap);

  const foundationInput = h('input', {
    type: 'checkbox',
    checked: state.foundationPlanting,
    attrs: { 'aria-label': '房屋贴墙花境' },
    onchange: () => {
      state.foundationPlanting = !!foundationInput.checked;
      markDirty();
    },
  });
  const foundationRow = h(
    'div',
    { class: 'pp-control-row' },
    h(
      'label',
      { class: 'pp-switch' },
      h('span', null, '房屋贴墙花境（Foundation Planting）'),
      foundationInput,
      h('span', { class: 'pp-switch-track', attrs: { 'aria-hidden': 'true' } }),
    ),
  );

  const btnPlace = h(
    'button',
    { class: 'pp-btn pp-btn--primary', type: 'button', dataset: { action: 'place' }, onclick: () => place() },
    '🌿 一键布置',
  );
  const btnReroll = h(
    'button',
    { class: 'pp-btn', type: 'button', dataset: { action: 'reroll' }, attrs: { title: '种子 +1，重新全院布点' }, onclick: () => reroll() },
    '🎲 换一批',
  );
  const btnUndo = h(
    'button',
    { class: 'pp-btn', type: 'button', dataset: { action: 'undo' }, attrs: { title: '撤销上一次布置' }, onclick: () => undo() },
    '↩ 撤销',
  );
  const btnClear = h(
    'button',
    { class: 'pp-btn pp-btn--danger', type: 'button', dataset: { action: 'clear' }, onclick: () => clear() },
    '🧹 一键清空',
  );
  const btnExport = h(
    'button',
    { class: 'pp-btn pp-btn--wide', type: 'button', dataset: { action: 'export' }, onclick: () => exportManifest() },
    '⬇ 导出 manifest.json',
  );
  const actionsRow = h('div', { class: 'pp-actions' }, btnPlace, btnReroll, btnUndo, btnClear, btnExport);
  const controlsEl = h('section', { class: 'pp-controls', attrs: { 'aria-label': '布点控制' } }, densityRow, foundationRow, actionsRow);

  /* --- 统计条 --- */
  const statTotal = h('b', null, '0');
  const statBreakdown = h('span', { class: 'pp-stat-breakdown' }, '乔 0 · 灌 0 · 草 0');
  const statTriangles = h('b', null, '0');
  const statElapsed = h('b', null, '—');
  const statSeed = h('b', null, String(state.seed));
  const dirtyBadge = h('span', { class: 'pp-dirty', attrs: { hidden: '' } }, '参数已改 · 待布置');
  const statsEl = h(
    'footer',
    { class: 'pp-stats', attrs: { 'aria-live': 'polite' } },
    h('span', { class: 'pp-stat-total' }, statTotal, '棵', statBreakdown),
    h('span', { class: 'pp-stat' }, h('span', null, '估算面数'), statTriangles),
    h('span', { class: 'pp-stat' }, h('span', null, '算法耗时'), statElapsed),
    h('span', { class: 'pp-stat' }, h('span', null, 'Seed'), statSeed),
    dirtyBadge,
  );

  const toastEl = h('div', { class: 'pp-toast', attrs: { role: 'status', 'aria-live': 'polite', 'data-show': 'false' } });

  const bodyEl = h('div', { class: 'pp-body' }, presetRow, filterRow, cardsLabel, cardsEl, controlsEl);

  root.appendChild(header);
  root.appendChild(bodyEl);
  root.appendChild(statsEl);
  root.appendChild(toastEl);

  /* ------------------------------ 挂载 ------------------------------ */
  let host = null;
  if (container) {
    host = typeof container === 'string' ? document.querySelector(container) : container;
    if (!host) {
      console.warn('[plant-pack] 未找到 container，面板挂载到 document.body：', container);
      host = document.body;
    }
  } else {
    host = document.body;
  }
  host.appendChild(root);

  /* ------------------------------ Toast ------------------------------ */
  let toastTimer = null;
  function toast(msg, kind) {
    if (!toastEl) return;
    toastEl.textContent = String(msg);
    toastEl.dataset.kind = kind || 'info';
    toastEl.dataset.show = 'true';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.dataset.show = 'false';
    }, 2600);
  }

  /* ------------------------------ 渲染：筛选 / 预设 / 密度 ------------------------------ */
  function refreshFilters() {
    for (const [id, btn] of filterButtons) {
      const active = state.biomeFilter === id;
      btn.dataset.active = active ? 'true' : 'false';
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function refreshPresets() {
    for (const [id, btn] of presetButtons) {
      const ids = getPresetPlantIds(state.catalog, id);
      const active =
        ids.length > 0 && ids.length === state.selectedIds.size && ids.every((pid) => state.selectedIds.has(pid));
      btn.dataset.active = active ? 'true' : 'false';
    }
  }

  function refreshDensity() {
    for (const [id, btn] of densityButtons) {
      const active = state.density === id;
      btn.dataset.active = active ? 'true' : 'false';
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function refreshSelectionHint() {
    let totalTarget = 0;
    for (const id of state.selectedIds) {
      totalTarget += getPlantCount(id);
    }
    selectionHint.textContent = `已选 ${state.selectedIds.size} 种 · 目标 ${formatInt(totalTarget)} 棵`;
  }

  function refreshButtons() {
    const hasSelection = state.selectedIds.size > 0;
    const hasInstances = state.instances.length > 0;
    const busy = state.placing;
    btnPlace.disabled = !hasSelection || busy || state.loadingCatalog;
    btnReroll.disabled = !hasSelection || busy || state.loadingCatalog;
    btnUndo.disabled = state.history.length === 0 || busy;
    btnClear.disabled = (!hasInstances && state.history.length === 0) || busy;
    btnExport.disabled = !hasInstances || busy;
    btnPlace.dataset.busy = busy ? 'true' : 'false';
    btnReroll.dataset.busy = busy ? 'true' : 'false';
    btnPlace.textContent = busy ? '⏳ 布点中…' : '🌿 一键布置';
  }

  function refreshStats() {
    const summary = summarizeInstances(state.instances, state.catalog);
    statTotal.textContent = formatInt(summary.total);
    statBreakdown.textContent = `乔 ${formatInt(summary.tree)} · 灌 ${formatInt(summary.shrub)} · 草 ${formatInt(summary.grass)}`;
    statTriangles.textContent = formatTriangles(summary.triangles);
    const elapsed = state.stats && Number.isFinite(Number(state.stats.elapsedMs)) ? state.stats.elapsedMs : null;
    statElapsed.textContent = elapsed === null ? '—' : formatElapsed(elapsed);
    statSeed.textContent = String(state.seed);
    if (state.dirty) dirtyBadge.removeAttribute('hidden');
    else dirtyBadge.setAttribute('hidden', '');
  }

  function markDirty() {
    if (state.instances.length > 0) state.dirty = true;
    refreshStats();
  }

  /* ------------------------------ 渲染：卡片列表 ------------------------------ */
  function buildThumb(plant) {
    const wrap = h('div', { class: 'pp-thumb-wrap' });
    const fallback = () =>
      h('div', { class: 'pp-thumb-fallback', attrs: { 'aria-hidden': 'true' } }, String(plant.name || plant.id).slice(0, 1));
    const src = resolveAssetUrl(resourceBase, plant.thumb);
    if (!src) {
      wrap.appendChild(fallback());
      return wrap;
    }
    const img = h('img', {
      class: 'pp-thumb',
      src,
      alt: plant.name || plant.id,
      loading: 'lazy',
      decoding: 'async',
      draggable: false,
      onerror: () => {
        if (img.parentNode === wrap) wrap.replaceChild(fallback(), img);
      },
    });
    wrap.appendChild(img);
    return wrap;
  }

  function defaultCountForPlant(plant) {
    if (!plant) return 8;
    if (plant.layer === 'tree') return 8;
    if (plant.layer === 'shrub') return 16;
    return 30;
  }

  function getPlantCount(id) {
    if (!state.selectedIds.has(id)) return 0;
    const saved = state.plantCounts.get(id);
    if (Number.isFinite(saved) && saved > 0) return Math.floor(saved);
    const plant = state.catalog.find((p) => p.id === id);
    const def = defaultCountForPlant(plant);
    state.plantCounts.set(id, def);
    return def;
  }

  function setPlantCount(id, nextCount) {
    const clamped = Math.max(0, Math.min(200, Math.floor(Number(nextCount) || 0)));
    if (clamped <= 0) {
      state.selectedIds.delete(id);
      state.plantCounts.delete(id);
    } else {
      state.selectedIds.add(id);
      state.plantCounts.set(id, clamped);
    }
    const card = cardsEl.querySelector(`[data-plant-id="${cssEscape(id)}"]`);
    if (card) {
      card.setAttribute('aria-pressed', state.selectedIds.has(id) ? 'true' : 'false');
      const valEl = card.querySelector('.pp-qty-val');
      if (valEl) valEl.textContent = String(getPlantCount(id));
    }
    syncGroupCounts();
    refreshSelectionHint();
    refreshPresets();
    refreshButtons();
    markDirty();
  }

  function togglePlant(id) {
    if (state.selectedIds.has(id)) {
      setPlantCount(id, 0);
    } else {
      const plant = state.catalog.find((p) => p.id === id);
      setPlantCount(id, defaultCountForPlant(plant));
    }
  }

  function cssEscape(s) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    return String(s).replace(/["\\]/g, '\\$&');
  }

  function renderCards() {
    cardsEl.textContent = '';

    if (state.loadingCatalog) {
      cardsEl.appendChild(h('div', { class: 'pp-placeholder' }, '正在加载 plant_catalog.json …'));
      return;
    }
    if (state.loadError) {
      cardsEl.appendChild(
        h(
          'div',
          { class: 'pp-placeholder pp-placeholder--error' },
          h('span', null, '植物目录加载失败：' + state.loadError),
          h('button', { class: 'pp-retry-btn', type: 'button', onclick: () => loadCatalog() }, '重试'),
        ),
      );
      return;
    }
    const visible = filterByBiome(state.catalog, state.biomeFilter);
    if (visible.length === 0) {
      cardsEl.appendChild(h('div', { class: 'pp-placeholder' }, '该分类下暂无植物，试试切换到「全部」'));
      return;
    }

    for (const layer of LAYER_ORDER) {
      const groupPlants = visible.filter((p) => p.layer === layer);
      if (groupPlants.length === 0) continue;
      const selectedInGroup = groupPlants.filter((p) => state.selectedIds.has(p.id)).length;
      const grid = h('div', { class: 'pp-grid' });
      for (const plant of groupPlants) {
        const selected = state.selectedIds.has(plant.id);
        const qty = getPlantCount(plant.id);
        const biomeText = BIOME_LABELS[String(plant.biome || '').toLowerCase()] || String(plant.biome || '');
        const card = h(
          'div',
          {
            class: 'pp-card',
            dataset: { plantId: plant.id },
            attrs: {
              role: 'button',
              tabindex: '0',
              'aria-pressed': selected ? 'true' : 'false',
              title: `${plant.name} · ${formatInt(plant.triangles || 0)} 面${biomeText ? ' · ' + biomeText : ''}`,
            },
            onclick: () => togglePlant(plant.id),
            onkeydown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                togglePlant(plant.id);
              }
            },
          },
          buildThumb(plant),
          h(
            'div',
            { class: 'pp-card-meta' },
            h('div', { class: 'pp-card-name' }, plant.name || plant.id),
            h(
              'div',
              { class: 'pp-card-sub' },
              h('span', null, formatInt(plant.triangles || 0) + ' 面'),
              biomeText ? h('span', null, '· ' + biomeText) : null,
            ),
            h(
              'div',
              {
                class: 'pp-qty-row',
                onclick: (e) => e.stopPropagation(),
              },
              h(
                'button',
                {
                  class: 'pp-qty-btn',
                  type: 'button',
                  attrs: { 'aria-label': `减少 ${plant.name} 数量`, title: '减少数量 (Shift -5)' },
                  onclick: (e) => {
                    e.stopPropagation();
                    const step = e.shiftKey ? 5 : 1;
                    setPlantCount(plant.id, getPlantCount(plant.id) - step);
                  },
                },
                '−',
              ),
              h('span', { class: 'pp-qty-val' }, String(qty)),
              h(
                'button',
                {
                  class: 'pp-qty-btn',
                  type: 'button',
                  attrs: { 'aria-label': `增加 ${plant.name} 数量`, title: '增加数量 (Shift +5)' },
                  onclick: (e) => {
                    e.stopPropagation();
                    const step = e.shiftKey ? 5 : 1;
                    setPlantCount(plant.id, getPlantCount(plant.id) + step);
                  },
                },
                '+',
              ),
            ),
          ),
          h('span', { class: 'pp-card-check', attrs: { 'aria-hidden': 'true' } }, '✓'),
        );
        grid.appendChild(card);
      }
      cardsEl.appendChild(
        h(
          'section',
          { class: 'pp-group' },
          h(
            'div',
            { class: 'pp-group-title' },
            h('span', null, LAYER_LABELS[layer] || layer),
            h('span', { class: 'pp-group-count' }, `${selectedInGroup} / ${groupPlants.length}`),
          ),
          grid,
        ),
      );
    }
    refreshSelectionHint();
    refreshPresets();
  }

  function syncGroupCounts() {
    const groups = cardsEl.querySelectorAll('.pp-group');
    for (const group of groups) {
      const cards = group.querySelectorAll('.pp-card');
      let n = 0;
      for (const c of cards) if (c.getAttribute('aria-pressed') === 'true') n++;
      const counter = group.querySelector('.pp-group-count');
      if (counter) counter.textContent = `${n} / ${cards.length}`;
    }
  }

  /* ------------------------------ 预设 / 密度 / 收起 ------------------------------ */
  function applyPreset(presetId) {
    if (!state.catalog.length) {
      toast('植物目录尚未加载完成');
      return;
    }
    const ids = getPresetPlantIds(state.catalog, presetId);
    if (ids.length === 0) {
      toast('目录中没有该生态的植物');
      return;
    }
    state.selectedIds = new Set(ids);
    const preset = PRESETS.find((p) => p.id === presetId);
    state.biomeFilter = preset && preset.biomes.length === 1 ? preset.biomes[0] : 'all';
    refreshFilters();
    renderCards();
    refreshButtons();
    markDirty();
    toast(`已勾选「${preset ? preset.label : presetId}」：${ids.length} 种植物`);
  }

  function setDensity(d) {
    const next = normalizeDensity(d);
    if (state.density === next) return;
    state.density = next;
    refreshDensity();
    markDirty();
  }

  function setCollapsed(next) {
    state.collapsed = !!next;
    root.dataset.collapsed = state.collapsed ? 'true' : 'false';
    btnCollapse.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true');
    elCollapseText.textContent = state.collapsed ? '展开' : '收起';
  }

  /* ------------------------------ 目录加载 ------------------------------ */
  let catalogPromise = null;
  async function loadCatalog() {
    state.loadingCatalog = true;
    state.loadError = null;
    renderCards();
    refreshButtons();
    const f = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch.bind(globalThis) : null;
    const url = resourceBase + 'plant_catalog.json';
    const task = (async () => {
      try {
        if (!f) throw new Error('当前环境不支持 fetch');
        const res = await f(url, { cache: 'no-cache' });
        if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'} · ${url}`);
        const json = await res.json();
        const rawList = Array.isArray(json) ? json : json && Array.isArray(json.plants) ? json.plants : [];
        const list = [];
        for (const raw of rawList) {
          if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
          list.push({
            ...raw,
            id: raw.id,
            name: raw.name || raw.id,
            biome: String(raw.biome || '').toLowerCase(),
            layer: LAYER_ORDER.includes(raw.layer) ? raw.layer : 'shrub',
            thumb: typeof raw.thumb === 'string' ? raw.thumb : '',
            glb: typeof raw.glb === 'string' ? raw.glb : `models/${raw.id}.glb`,
            triangles: Number.isFinite(Number(raw.triangles)) ? Number(raw.triangles) : 0,
          });
        }
        if (list.length === 0) throw new Error('plant_catalog.json 中没有有效植物条目');
        state.catalog = list;
        // 清理已不存在的勾选项
        const valid = new Set(list.map((p) => p.id));
        for (const id of [...state.selectedIds]) if (!valid.has(id)) state.selectedIds.delete(id);
        if (initialPreset) {
          state.selectedIds = new Set(getPresetPlantIds(list, initialPreset));
          const preset = PRESETS.find((p) => p.id === initialPreset);
          if (preset && preset.biomes.length === 1) state.biomeFilter = preset.biomes[0];
        }
        state.loadError = null;
      } catch (err) {
        state.loadError = err && err.message ? err.message : String(err);
      } finally {
        state.loadingCatalog = false;
        refreshFilters();
        renderCards();
        refreshDensity();
        refreshButtons();
        refreshStats();
      }
      return state.catalog;
    })();
    catalogPromise = task;
    return task;
  }

  /* ------------------------------ 布点引擎 ------------------------------ */
  let placerPromise = null;
  async function resolvePlacer() {
    if (placer) return placer;
    if (!placerPromise) {
      const url = placerUrl || new URL('./parcelPlantPlacer.mjs', import.meta.url).href;
      placerPromise = import(url)
        .then((mod) => mod)
        .catch((err) => {
          placerPromise = null;
          throw new Error('无法加载布点引擎 parcelPlantPlacer.mjs：' + (err && err.message ? err.message : err));
        });
    }
    return placerPromise;
  }

  function resolveTerrain(ctx, placerMod) {
    if (ctx.terrain && typeof ctx.terrain.sampleHeight === 'function') return ctx.terrain;
    const hm = ctx.heightmap && typeof ctx.heightmap === 'object' ? ctx.heightmap : ctx;
    const data = hm.heightData || hm.data || hm.pixels;
    if (!data) {
      throw new Error('getPlacementContext() 需返回 terrain（TerrainSampler），或 heightData（高度图灰度数组）及 width/height/worldSize/minHeight/maxHeight');
    }
    const Sampler = placerMod.TerrainSampler;
    if (typeof Sampler !== 'function') throw new Error('布点引擎模块缺少 TerrainSampler');
    const waterLevel = hm.waterLevel !== undefined ? hm.waterLevel : ctx.waterLevel !== undefined ? ctx.waterLevel : null;
    const splatmap = hm.splatmap || ctx.splatmap || null;
    return new Sampler(data, {
      width: hm.width,
      height: hm.height,
      worldSize: hm.worldSize,
      worldOrigin: hm.worldOrigin,
      minHeight: hm.minHeight,
      maxHeight: hm.maxHeight,
      waterLevel,
      splatmap,
    });
  }

  function currentOptions() {
    return {
      density: state.density,
      foundationPlanting: state.foundationPlanting,
      seed: state.seed,
    };
  }

  function emitChange(action) {
    const meta = {
      action,
      seed: state.seed,
      options: currentOptions(),
      stats: state.stats,
      selectedPlantIds: [...state.selectedIds],
    };
    if (typeof onInstancesChanged === 'function') {
      try {
        const ret = onInstancesChanged(state.instances.slice(), meta);
        if (ret && typeof ret.catch === 'function') {
          ret.catch((err) => console.error('[plant-pack] onInstancesChanged 回调异常：', err));
        }
      } catch (err) {
        console.error('[plant-pack] onInstancesChanged 回调异常：', err);
      }
    }
    refreshStats();
    refreshButtons();
  }

  async function placeInternal(action, previousSnapshot) {
    if (state.placing) return null;
    if (state.selectedIds.size === 0) {
      toast('请先勾选至少一种植物（或点击上方生态预设）');
      return null;
    }
    if (typeof getPlacementContext !== 'function') {
      toast('未提供 getPlacementContext，无法获取地形与 Parcel 信息', 'error');
      return null;
    }
    state.placing = true;
    refreshButtons();
    try {
      const placerMod = await resolvePlacer();
      const ctx = await getPlacementContext({
        selectedPlantIds: [...state.selectedIds],
        density: state.density,
        foundationPlanting: state.foundationPlanting,
        seed: state.seed,
        action,
      });
      if (!ctx) throw new Error('getPlacementContext() 返回为空');
      const terrain = resolveTerrain(ctx, placerMod);
      const selectedPlants = state.catalog.filter((p) => state.selectedIds.has(p.id));
      const input = {
        terrain,
        parcelBounds: ctx.parcelBounds,
        houseBBox: ctx.houseBBox,
        selectedPlants,
        baseUrl: resourceBase,
        options: currentOptions(),
      };
      let result;
      if (typeof placerMod.placeParcelPlantsWithStats === 'function') {
        result = placerMod.placeParcelPlantsWithStats(input);
      } else if (typeof placerMod.placeParcelPlants === 'function') {
        result = { instances: placerMod.placeParcelPlants(input), stats: null };
      } else {
        throw new Error('布点引擎模块缺少 placeParcelPlants / placeParcelPlantsWithStats');
      }
      let rawInstances = Array.isArray(result) ? result : result && Array.isArray(result.instances) ? result.instances : [];
      const stats = result && !Array.isArray(result) ? result.stats || null : null;

      // Enforce per-species target quantities chosen via card +/- steppers
      const targetByPlant = new Map();
      let needMore = false;
      for (const p of selectedPlants) {
        const want = getPlantCount(p.id);
        targetByPlant.set(p.id, want);
      }
      const countMap = (list) => {
        const m = new Map();
        for (const it of list) m.set(it.plantId, (m.get(it.plantId) || 0) + 1);
        return m;
      };
      const firstCounts = countMap(rawInstances);
      for (const [pid, want] of targetByPlant.entries()) {
        if ((firstCounts.get(pid) || 0) < want) {
          needMore = true;
          break;
        }
      }
      if (needMore && input.options.density !== 'dense') {
        const denseInput = {
          ...input,
          options: { ...input.options, density: 'dense' },
        };
        const denseRes = typeof placerMod.placeParcelPlantsWithStats === 'function'
          ? placerMod.placeParcelPlantsWithStats(denseInput)
          : { instances: placerMod.placeParcelPlants(denseInput), stats: null };
        const denseList = Array.isArray(denseRes) ? denseRes : (denseRes && denseRes.instances) || [];
        if (denseList.length > rawInstances.length) {
          rawInstances = denseList;
        }
      }

      const takenByPlant = new Map();
      const instances = [];
      for (const inst of rawInstances) {
        const want = targetByPlant.get(inst.plantId);
        if (want === undefined) continue;
        const cur = takenByPlant.get(inst.plantId) || 0;
        if (cur >= want) continue;
        takenByPlant.set(inst.plantId, cur + 1);
        instances.push(inst);
      }

      state.history.push(previousSnapshot || { instances: state.instances, seed: state.seed, stats: state.stats });
      if (state.history.length > MAX_HISTORY) state.history.shift();
      state.instances = instances;
      state.stats = stats;
      state.lastAction = action;
      state.dirty = false;
      emitChange(action);
      if (action === 'reroll') toast(`换一批完成：Seed #${state.seed} · ${formatInt(instances.length)} 棵`);
      else toast(`布置完成：${formatInt(instances.length)} 棵植物`);
      return instances;
    } catch (err) {
      toast('布置失败：' + (err && err.message ? err.message : err), 'error');
      return null;
    } finally {
      state.placing = false;
      refreshButtons();
      refreshStats();
    }
  }

  /** 一键布置：按当前勾选 / 密度 / 贴墙花境 / 当前 Seed 布点 */
  function place() {
    return placeInternal('place');
  }

  /** 换一批：Seed + 1 后重新布点（历史栈记录递增前的 Seed，撤销可完整回退） */
  function reroll() {
    if (state.placing) return Promise.resolve(null);
    if (state.selectedIds.size === 0) {
      toast('请先勾选至少一种植物（或点击上方生态预设）');
      return Promise.resolve(null);
    }
    const prevSnapshot = { instances: state.instances, seed: state.seed, stats: state.stats };
    state.seed = (state.seed + 1) >>> 0;
    refreshStats();
    return placeInternal('reroll', prevSnapshot).then((res) => {
      if (res === null) {
        state.seed = prevSnapshot.seed;
        refreshStats();
      }
      return res;
    });
  }

  /** 撤销：恢复到上一次布置/清空前的状态 */
  function undo() {
    if (state.placing) return false;
    if (state.history.length === 0) {
      toast('没有可撤销的操作');
      return false;
    }
    const snap = state.history.pop();
    state.instances = snap.instances;
    state.seed = snap.seed;
    state.stats = snap.stats;
    state.dirty = false;
    state.lastAction = 'undo';
    emitChange('undo');
    toast(`已撤销，恢复为 ${formatInt(state.instances.length)} 棵`);
    return true;
  }

  /** 一键清空：清空场景中的实例（可撤销） */
  function clear() {
    if (state.placing) return false;
    if (state.instances.length === 0) {
      toast('场景中暂无已布置的植物');
      return false;
    }
    state.history.push({ instances: state.instances, seed: state.seed, stats: state.stats });
    if (state.history.length > MAX_HISTORY) state.history.shift();
    state.instances = [];
    state.stats = null;
    state.dirty = false;
    state.lastAction = 'clear';
    emitChange('clear');
    toast('已清空场景中的植物（可撤销）');
    return true;
  }

  function exportManifest() {
    if (state.instances.length === 0) {
      toast('暂无布置结果可导出，请先点击「一键布置」');
      return null;
    }
    const manifest = buildManifest({
      instances: state.instances,
      catalog: state.catalog,
      baseUrl: resourceBase,
      options: currentOptions(),
      stats: state.stats,
      seed: state.seed,
    });
    let callbackRet = null;
    if (typeof onExportManifest === 'function') {
      try {
        callbackRet = onExportManifest(manifest);
      } catch (err) {
        console.error('[plant-pack] onExportManifest 回调异常：', err);
      }
    }
    let downloaded = false;
    if (downloadManifest) {
      downloaded = triggerDownload('manifest.json', JSON.stringify(manifest, null, 2));
    }
    toast(`已导出 manifest.json（${modelsCount(manifest)} 条模型实例）`);
    return { manifest, downloaded, callbackRet };
  }

  function modelsCount(manifest) {
    return manifest && manifest.content && Array.isArray(manifest.content.models) ? manifest.content.models.length : 0;
  }

  function triggerDownload(filename, text) {
    try {
      if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          /* ignore */
        }
      }, 1500);
      return true;
    } catch (err) {
      console.warn('[plant-pack] 触发下载失败：', err);
      return false;
    }
  }

  /* ------------------------------ 初始化渲染 ------------------------------ */
  refreshFilters();
  refreshDensity();
  refreshPresets();
  refreshSelectionHint();
  refreshStats();
  refreshButtons();
  if (state.catalog.length === 0 && !autoLoad) {
    // 等待外部调用 loadCatalog / setCatalog
    cardsEl.appendChild(h('div', { class: 'pp-placeholder' }, '等待加载植物目录…'));
  } else if (autoLoad) {
    loadCatalog();
  }

  /* ------------------------------ 控制器 ------------------------------ */
  const controller = {
    root,
    state,
    whenReady: () => (catalogPromise ? catalogPromise : Promise.resolve(state.catalog)),
    loadCatalog,
    setCollapsed,
    place,
    reroll,
    undo,
    clear,
    exportManifest,
    getInstances: () => state.instances.slice(),
    getManifest: () =>
      buildManifest({
        instances: state.instances,
        catalog: state.catalog,
        baseUrl: resourceBase,
        options: currentOptions(),
        stats: state.stats,
        seed: state.seed,
      }),
    setSeed(n) {
      const v = Math.floor(Number(n));
      if (Number.isFinite(v)) {
        state.seed = v >>> 0;
        refreshStats();
      }
    },
    setSelection(ids) {
      state.selectedIds = new Set(Array.isArray(ids) ? ids : []);
      renderCards();
      refreshButtons();
      markDirty();
    },
    destroy() {
      if (toastTimer) clearTimeout(toastTimer);
      if (root.parentNode) root.parentNode.removeChild(root);
    },
  };

  // 让卡片勾选后的分组计数保持同步（轻量：包裹 togglePlant 事件后调用）
  root.addEventListener('click', (ev) => {
    const t = ev.target;
    if (t && typeof t.closest === 'function' && t.closest('.pp-card')) syncGroupCounts();
  });

  return controller;
}

export default createPlantPackPanel;
