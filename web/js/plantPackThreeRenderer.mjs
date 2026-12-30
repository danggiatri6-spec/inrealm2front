/**
 * plantPackThreeRenderer.mjs — InRealm「植物礼物包」轻量实例化渲染器（模块三）
 *
 * 基于 Three.js（ES Module）：
 *   - 同款 .glb 只加载一次（按 URL 缓存模板），布置多少个实例都用 InstancedMesh 批量绘制；
 *   - 内部维护 per-scene 状态：换一批时移除旧实例组并复用模板缓存，实现秒级重绘；
 *   - 提供 applyPlantInstances(scene, instances) / clearPlantInstances(scene) / disposePlantInstances(scene)。
 *
 * 模块解析策略（按优先级）：
 *   1. configurePlantPackRenderer({ three, GLTFLoader }) 预注入
 *   2. applyPlantInstances 第三参 options.{ three, GLTFLoader, threeUrl, gltfLoaderUrl }
 *   3. 动态 import('three') + import('three/addons/loaders/GLTFLoader.js') —— 需宿主页面提供 importmap
 *
 * 用法：
 *   import { applyPlantInstances, clearPlantInstances, disposePlantInstances } from './plantPackThreeRenderer.mjs';
 *   // onInstancesChanged -> applyPlantInstances(scene, instances)
 *   // onInstancesChanged (clear / 空数组) -> applyPlantInstances(scene, []) 即可移除全部实例
 */

const SCENE_STATE = new WeakMap();

const globalConfig = {
  three: null,
  GLTFLoader: null,
  threeUrl: null,
  gltfLoaderUrl: null,
};

/** 预注入 three / GLTFLoader 或自定义模块 URL（适合已有打包或非 importmap 的项目） */
export function configurePlantPackRenderer(config) {
  if (!config) return;
  if (config.three !== undefined) globalConfig.three = config.three;
  if (config.THREE !== undefined) globalConfig.three = config.THREE;
  if (config.GLTFLoader !== undefined) globalConfig.GLTFLoader = config.GLTFLoader;
  if (config.threeUrl !== undefined) globalConfig.threeUrl = config.threeUrl;
  if (config.gltfLoaderUrl !== undefined) globalConfig.gltfLoaderUrl = config.gltfLoaderUrl;
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function basename(url) {
  const s = String(url).split(/[?#]/)[0];
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function getState(scene) {
  let st = SCENE_STATE.get(scene);
  if (!st) {
    st = {
      token: 0,
      group: null,
      loader: null,
      templateCache: new Map(), // url -> Promise<{ parts, root }>
      count: 0,
      modelCount: 0,
      meshes: 0,
    };
    SCENE_STATE.set(scene, st);
  }
  return st;
}

async function resolveModules(options) {
  let three = options.three || options.THREE || globalConfig.three;
  let GLTFLoader = options.GLTFLoader || globalConfig.GLTFLoader;

  if (!three) {
    const spec = options.threeUrl || globalConfig.threeUrl || 'three';
    const mod = await import(/* @vite-ignore */ spec);
    three = mod && mod.Scene ? mod : mod && mod.default ? mod.default : mod;
  }
  if (!GLTFLoader) {
    const spec = options.gltfLoaderUrl || globalConfig.gltfLoaderUrl || 'three/addons/loaders/GLTFLoader.js';
    const mod = await import(/* @vite-ignore */ spec);
    GLTFLoader = mod && (mod.GLTFLoader || (mod.default && (mod.default.GLTFLoader || mod.default)));
  }
  if (!three || !three.InstancedMesh) {
    throw new Error(
      'plantPackThreeRenderer：无法解析 THREE。请在宿主页面用 importmap 映射 "three"，或调用 configurePlantPackRenderer({ three }) 注入。',
    );
  }
  if (typeof GLTFLoader !== 'function') {
    throw new Error(
      'plantPackThreeRenderer：无法解析 GLTFLoader。请在 importmap 中映射 "three/addons/loaders/GLTFLoader.js"，或调用 configurePlantPackRenderer({ GLTFLoader }) 注入。',
    );
  }
  return { three, GLTFLoader };
}

function disposeMaterial(material, disposedTextures) {
  if (!material) return;
  if (Array.isArray(material)) {
    for (const m of material) disposeMaterial(m, disposedTextures);
    return;
  }
  for (const key of Object.keys(material)) {
    const val = material[key];
    if (val && val.isTexture && typeof val.dispose === 'function') {
      if (!disposedTextures.has(val)) {
        disposedTextures.add(val);
        try {
          val.dispose();
        } catch (e) {
          /* ignore */
        }
      }
    }
  }
  if (typeof material.dispose === 'function') {
    try {
      material.dispose();
    } catch (e) {
      /* ignore */
    }
  }
}

function disposeTemplate(tpl, disposedGeos, disposedTextures) {
  if (!tpl || !Array.isArray(tpl.parts)) return;
  for (const part of tpl.parts) {
    if (part.geometry && !disposedGeos.has(part.geometry)) {
      disposedGeos.add(part.geometry);
      try {
        part.geometry.dispose();
      } catch (e) {
        /* ignore */
      }
    }
    if (part.material) disposeMaterial(part.material, disposedTextures);
  }
}

function detachGroup(scene, group) {
  if (!group) return;
  if (scene && typeof scene.remove === 'function') scene.remove(group);
  else if (group.parent && typeof group.parent.remove === 'function') group.parent.remove(group);
}

/**
 * 将布点引擎输出的实例列表应用到 Three.js 场景。
 *
 * @param {object} scene                THREE.Scene（或任意可 add/remove 的 Object3D 容器）
 * @param {Array} instances             [{ id, plantId, model, position:[x,y,z], rotation:[rx,ry,rz], scale:[sx,sy,sz] }]
 * @param {object} [options]
 * @param {object} [options.three]      可选：注入 THREE 模块
 * @param {Function} [options.GLTFLoader] 可选：注入 GLTFLoader 构造函数
 * @param {string} [options.threeUrl]   可选：THREE 模块 URL（默认 'three'）
 * @param {string} [options.gltfLoaderUrl] 可选：GLTFLoader 模块 URL
 * @param {boolean} [options.castShadow=true]
 * @param {boolean} [options.receiveShadow=true]
 * @param {(p:{loaded:number,total:number})=>void} [options.onProgress]
 * @returns {Promise<{count:number, modelCount:number, meshes:number, group:object|null, stale?:boolean}>}
 */
export async function applyPlantInstances(scene, instances, options) {
  if (!scene || typeof scene.add !== 'function') {
    throw new Error('applyPlantInstances(scene, instances)：scene 必须是 THREE.Scene / Object3D');
  }
  const opts = options || {};
  const list = Array.isArray(instances) ? instances.filter((i) => i && typeof i.model === 'string' && i.model.length > 0) : [];
  const st = getState(scene);
  const token = ++st.token;

  // 移除上一次的实例组（模板缓存保留，供「换一批」复用）
  if (st.group) {
    detachGroup(scene, st.group);
    st.group = null;
  }
  st.count = 0;
  st.modelCount = 0;
  st.meshes = 0;

  if (list.length === 0) {
    return { count: 0, modelCount: 0, meshes: 0, group: null };
  }

  // 1) 按模型 URL 分组（同款 .glb 只加载一次）
  const byModel = new Map();
  for (const inst of list) {
    const arr = byModel.get(inst.model);
    if (arr) arr.push(inst);
    else byModel.set(inst.model, [inst]);
  }
  const urls = [...byModel.keys()];

  const { three, GLTFLoader } = await resolveModules(opts);
  if (!st.loader) st.loader = new GLTFLoader(opts.manager || undefined);
  const loader = st.loader;

  const loadTemplate = (url) => {
    const cache = st.templateCache;
    if (cache.has(url)) return cache.get(url);
    const p = new Promise((resolve, reject) => {
      loader.load(
        url,
        (gltf) => {
          try {
            const rootObj = gltf && (gltf.scene || (gltf.scenes && gltf.scenes[0]));
            if (!rootObj) throw new Error('GLB 中没有 scene 节点：' + url);
            rootObj.updateMatrixWorld(true);
            const parts = [];
            rootObj.traverse((obj) => {
              if (obj && obj.isMesh && obj.geometry && obj.material) {
                parts.push({
                  geometry: obj.geometry,
                  material: obj.material,
                  matrixWorld: obj.matrixWorld.clone(),
                });
              }
            });
            resolve({ parts, root: rootObj, url });
          } catch (err) {
            reject(err);
          }
        },
        undefined,
        (err) => {
          reject(err instanceof Error ? err : new Error('GLB 加载失败：' + url));
        },
      );
    });
    cache.set(url, p);
    p.catch(() => {
      if (cache.get(url) === p) cache.delete(url);
    });
    return p;
  };

  let loaded = 0;
  const report = () => {
    if (typeof opts.onProgress === 'function') {
      try {
        opts.onProgress({ loaded, total: urls.length });
      } catch (e) {
        /* ignore */
      }
    }
  };
  report();
  const templates = await Promise.all(
    urls.map((url) =>
      loadTemplate(url).then((tpl) => {
        loaded++;
        report();
        return tpl;
      }),
    ),
  );

  // 期间被新的 apply / clear / dispose 取代 → 放弃本次结果（不向场景添加半成品）
  if (token !== st.token) {
    return { count: 0, modelCount: 0, meshes: 0, group: null, stale: true };
  }

  // 2) 批量实例化：每个 (url, 子 Mesh) 一个 InstancedMesh
  const group = new three.Group();
  group.name = 'PlantPackInstances';
  const castShadow = opts.castShadow !== false;
  const receiveShadow = opts.receiveShadow !== false;

  const tmpPos = new three.Vector3();
  const tmpQuat = new three.Quaternion();
  const tmpEuler = new three.Euler();
  const tmpScl = new three.Vector3();
  const tmpMat = new three.Matrix4();

  let meshCount = 0;
  for (let u = 0; u < urls.length; u++) {
    const url = urls[u];
    const insts = byModel.get(url);
    const tpl = templates[u];
    if (!tpl || !tpl.parts || tpl.parts.length === 0) continue;
    for (const part of tpl.parts) {
      const inst = new three.InstancedMesh(part.geometry, part.material, insts.length);
      inst.name = 'PlantInst: ' + basename(url);
      // 实例散布整个 Parcel，禁用局部视锥剔除，避免相机在中心时整批被剔除
      inst.frustumCulled = false;
      inst.castShadow = castShadow;
      inst.receiveShadow = receiveShadow;
      for (let i = 0; i < insts.length; i++) {
        const item = insts[i];
        const pos = Array.isArray(item.position) ? item.position : [0, 0, 0];
        const rot = Array.isArray(item.rotation) ? item.rotation : [0, 0, 0];
        const scl = Array.isArray(item.scale) ? item.scale : [1, 1, 1];
        tmpPos.set(num(pos[0], 0), num(pos[1], 0), num(pos[2], 0));
        tmpEuler.set(num(rot[0], 0), num(rot[1], 0), num(rot[2], 0), 'XYZ');
        tmpQuat.setFromEuler(tmpEuler);
        tmpScl.set(num(scl[0], 1), num(scl[1], 1), num(scl[2], 1));
        tmpMat.compose(tmpPos, tmpQuat, tmpScl);
        // 实例世界矩阵 × 模板子节点本地矩阵（保证模型自带轴/缩放变换正确）
        tmpMat.multiply(part.matrixWorld);
        inst.setMatrixAt(i, tmpMat);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (typeof inst.computeBoundingSphere === 'function') inst.computeBoundingSphere();
      group.add(inst);
      meshCount++;
    }
  }

  scene.add(group);
  st.group = group;
  st.count = list.length;
  st.modelCount = urls.length;
  st.meshes = meshCount;

  return { count: list.length, modelCount: urls.length, meshes: meshCount, group };
}

/**
 * 一键清空：把场景中的植物实例组移除（保留 glb 模板缓存，后续「换一批」无需重新下载）。
 * @returns {boolean} 是否处理了该场景
 */
export function clearPlantInstances(scene) {
  const st = SCENE_STATE.get(scene);
  if (!st) return false;
  st.token++; // 作废进行中的异步 apply
  if (st.group) {
    detachGroup(scene, st.group);
    st.group = null;
  }
  st.count = 0;
  st.modelCount = 0;
  st.meshes = 0;
  return true;
}

/**
 * 彻底释放：清空实例组 + 释放模板 Geometry / Material / Texture 并清空缓存。
 * 适用于离开页面、销毁场景等场景；之后再次 applyPlantInstances 会重新加载 glb。
 * @returns {boolean} 是否处理了该场景
 */
export function disposePlantInstances(scene) {
  const st = SCENE_STATE.get(scene);
  if (!st) return false;
  st.token++;
  if (st.group) {
    detachGroup(scene, st.group);
    st.group = null;
  }
  const disposedGeos = new Set();
  const disposedTextures = new Set();
  for (const p of st.templateCache.values()) {
    p.then((tpl) => disposeTemplate(tpl, disposedGeos, disposedTextures)).catch(() => {});
  }
  st.templateCache.clear();
  st.loader = null;
  st.count = 0;
  st.modelCount = 0;
  st.meshes = 0;
  SCENE_STATE.delete(scene);
  return true;
}

/** 查询某个 scene 上当前植物实例的概况 */
export function getPlantPackInfo(scene) {
  const st = SCENE_STATE.get(scene);
  if (!st) return { count: 0, modelCount: 0, meshes: 0, hasGroup: false, cachedModels: 0 };
  return {
    count: st.count,
    modelCount: st.modelCount,
    meshes: st.meshes,
    hasGroup: !!st.group,
    cachedModels: st.templateCache.size,
  };
}

export default {
  configurePlantPackRenderer,
  applyPlantInstances,
  clearPlantInstances,
  disposePlantInstances,
  getPlantPackInfo,
};
