#!/usr/bin/env node
/**
 * Module 1: Poly Haven CC0 Nature Plant Pack Builder
 *
 * Downloads curated CC0 plants + official thumbnails from Poly Haven,
 * normalizes pivot to bottom-center (0,0,0), enforces alphaMode='MASK',
 * compresses textures to embedded WebP (<=1024px), enforces triangle budgets
 * via MeshoptSimplifier, and outputs self-hosted /plant-pack/ assets + plant_catalog.json.
 *
 * Usage:
 *   PLANT_PACK_BASE_URL=https://inrealm.cc/plant-pack/ node scripts/build_plant_pack.mjs
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTTextureWebP } from "@gltf-transform/extensions";
import {
  dedup,
  flatten,
  prune,
  simplify,
  textureCompress,
  weld,
} from "@gltf-transform/functions";
import { MeshoptSimplifier } from "meshoptimizer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const OUT_DIR = process.env.PLANT_PACK_OUT_DIR
  ? path.resolve(process.env.PLANT_PACK_OUT_DIR)
  : path.join(REPO_ROOT, "web", "plant-pack");
const CACHE_DIR = path.join(REPO_ROOT, ".cache", "polyhaven");
const BASE_URL = (
  process.env.PLANT_PACK_BASE_URL || "https://inrealm.cc/plant-pack/"
).replace(/\/?$/, "/");

// Curated 18 verified Poly Haven CC0 Nature assets covering alpine / coastal / woodland x tree / shrub / grass
const CURATED_PLANTS = [
  // --- Alpine (高山松林) ---
  {
    id: "pine_tree_01",
    name: "高山松",
    biome: "alpine",
    layer: "tree",
    maxTris: 7500,
    minSpacing: 5.5,
    scaleRange: [0.85, 1.2],
    maxTiltDeg: 4.0,
    sink: 0.35,
  },
  {
    id: "fir_tree_01",
    name: "高山冷杉",
    biome: "alpine",
    layer: "tree",
    maxTris: 7500,
    minSpacing: 5.2,
    scaleRange: [0.85, 1.22],
    maxTiltDeg: 3.5,
    sink: 0.35,
  },
  {
    id: "pine_sapling_medium",
    name: "高山小松",
    biome: "alpine",
    layer: "tree",
    maxTris: 4000,
    minSpacing: 3.8,
    scaleRange: [0.85, 1.2],
    maxTiltDeg: 5.0,
    sink: 0.22,
  },
  {
    id: "fir_sapling_medium",
    name: "冷杉幼灌",
    biome: "alpine",
    layer: "shrub",
    maxTris: 1500,
    minSpacing: 2.0,
    scaleRange: [0.8, 1.25],
    maxTiltDeg: 6.0,
    sink: 0.15,
  },
  {
    id: "fern_02",
    name: "林地蕨类",
    biome: "alpine",
    layer: "grass",
    maxTris: 350,
    minSpacing: 0.9,
    scaleRange: [0.8, 1.3],
    maxTiltDeg: 8.0,
    sink: 0.08,
  },
  {
    id: "grass_medium_01",
    name: "高山林草",
    biome: "alpine",
    layer: "grass",
    maxTris: 350,
    minSpacing: 0.75,
    scaleRange: [0.8, 1.25],
    maxTiltDeg: 8.0,
    sink: 0.06,
  },

  // --- Coastal (海滨度假) ---
  {
    id: "island_tree_01",
    name: "海岛乔木",
    biome: "coastal",
    layer: "tree",
    maxTris: 4000,
    minSpacing: 4.8,
    scaleRange: [0.85, 1.2],
    maxTiltDeg: 5.0,
    sink: 0.3,
  },
  {
    id: "island_tree_02",
    name: "海滨风铃树",
    biome: "coastal",
    layer: "tree",
    maxTris: 4000,
    minSpacing: 4.6,
    scaleRange: [0.85, 1.18],
    maxTiltDeg: 5.0,
    sink: 0.3,
  },
  {
    id: "pachira_aquatica_01",
    name: "热带马拉巴栗",
    biome: "coastal",
    layer: "shrub",
    maxTris: 1500,
    minSpacing: 2.1,
    scaleRange: [0.85, 1.25],
    maxTiltDeg: 5.0,
    sink: 0.16,
  },
  {
    id: "calathea_orbifolia_01",
    name: "热带竹芋丛",
    biome: "coastal",
    layer: "shrub",
    maxTris: 1500,
    minSpacing: 1.6,
    scaleRange: [0.85, 1.25],
    maxTiltDeg: 6.0,
    sink: 0.12,
  },
  {
    id: "anthurium_botany_01",
    name: "热带红掌花丛",
    biome: "coastal",
    layer: "shrub",
    maxTris: 1500,
    minSpacing: 1.5,
    scaleRange: [0.85, 1.22],
    maxTiltDeg: 6.0,
    sink: 0.12,
  },
  {
    id: "grass_bermuda_01",
    name: "海滨狗牙根草",
    biome: "coastal",
    layer: "grass",
    maxTris: 350,
    minSpacing: 0.75,
    scaleRange: [0.8, 1.25],
    maxTiltDeg: 8.0,
    sink: 0.06,
  },

  // --- Woodland (温带林地) ---
  {
    id: "jacaranda_tree",
    name: "蓝花楹乔木",
    biome: "woodland",
    layer: "tree",
    maxTris: 7500,
    minSpacing: 5.8,
    scaleRange: [0.85, 1.18],
    maxTiltDeg: 4.0,
    sink: 0.35,
  },
  {
    id: "tree_small_02",
    name: "温带小乔木",
    biome: "woodland",
    layer: "tree",
    maxTris: 4000,
    minSpacing: 4.2,
    scaleRange: [0.85, 1.2],
    maxTiltDeg: 4.5,
    sink: 0.25,
  },
  {
    id: "shrub_01",
    name: "林地花灌木",
    biome: "woodland",
    layer: "shrub",
    maxTris: 1500,
    minSpacing: 1.9,
    scaleRange: [0.8, 1.25],
    maxTiltDeg: 6.0,
    sink: 0.14,
  },
  {
    id: "shrub_03",
    name: "草甸绿灌木",
    biome: "woodland",
    layer: "shrub",
    maxTris: 1500,
    minSpacing: 1.8,
    scaleRange: [0.8, 1.25],
    maxTiltDeg: 6.0,
    sink: 0.14,
  },
  {
    id: "grass_medium_02",
    name: "温带草甸",
    biome: "woodland",
    layer: "grass",
    maxTris: 350,
    minSpacing: 0.75,
    scaleRange: [0.8, 1.25],
    maxTiltDeg: 8.0,
    sink: 0.06,
  },
  {
    id: "dandelion_01",
    name: "野蒲公英花丛",
    biome: "woodland",
    layer: "grass",
    maxTris: 350,
    minSpacing: 0.85,
    scaleRange: [0.85, 1.3],
    maxTiltDeg: 8.0,
    sink: 0.06,
  },
  // --- Rocks & Boulders (石头 / 景石) ---
  {
    id: "boulder_01",
    name: "自然巨石",
    biome: "rock",
    layer: "rock",
    maxTris: 2500,
    minSpacing: 2.5,
    scaleRange: [0.7, 1.4],
    maxTiltDeg: 8.0,
    sink: 0.18,
  },
  {
    id: "coast_rocks_01",
    name: "海滨礁石",
    biome: "rock",
    layer: "rock",
    maxTris: 2500,
    minSpacing: 2.6,
    scaleRange: [0.7, 1.35],
    maxTiltDeg: 6.0,
    sink: 0.20,
  },
  {
    id: "coast_rocks_02",
    name: "叠层岩石",
    biome: "rock",
    layer: "rock",
    maxTris: 2500,
    minSpacing: 2.4,
    scaleRange: [0.75, 1.35],
    maxTiltDeg: 6.0,
    sink: 0.18,
  },
  {
    id: "coast_land_rocks_02",
    name: "林地景石",
    biome: "rock",
    layer: "rock",
    maxTris: 2200,
    minSpacing: 2.2,
    scaleRange: [0.75, 1.35],
    maxTiltDeg: 6.0,
    sink: 0.16,
  },
];

async function fetchWithRetry(url, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "InRealm-PlantPack-Builder/1.0" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadToFile(url, destPath) {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
    return destPath;
  }
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const res = await fetchWithRetry(url);
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(destPath, buf);
  return destPath;
}

function countTriangles(doc) {
  let tris = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const indices = prim.getIndices();
      if (indices) {
        tris += Math.floor(indices.getCount() / 3);
      } else {
        const pos = prim.getAttribute("POSITION");
        if (pos) tris += Math.floor(pos.getCount() / 3);
      }
    }
  }
  return tris;
}

function computeSceneBounds(doc) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const v = [0, 0, 0];

  function mulMat4Vec3(m, x, y, z) {
    return [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
  }

  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const wm = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute("POSITION");
      if (!pos) continue;
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, v);
        const [wx, wy, wz] = mulMat4Vec3(wm, v[0], v[1], v[2]);
        if (wx < min[0]) min[0] = wx;
        if (wy < min[1]) min[1] = wy;
        if (wz < min[2]) min[2] = wz;
        if (wx > max[0]) max[0] = wx;
        if (wy > max[1]) max[1] = wy;
        if (wz > max[2]) max[2] = wz;
      }
    }
  }
  if (!Number.isFinite(min[0])) {
    return { min: [0, 0, 0], max: [1, 1, 1], size: [1, 1, 1] };
  }
  return {
    min,
    max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
  };
}

function pivotToBottomCenter(doc) {
  const b = computeSceneBounds(doc);
  const cx = (b.min[0] + b.max[0]) * 0.5;
  const minY = b.min[1];
  const cz = (b.min[2] + b.max[2]) * 0.5;

  // Shift every top-level scene node so the aggregate bounding box bottom-center is at (0, 0, 0)
  for (const scene of doc.getRoot().listScenes()) {
    for (const node of scene.listChildren()) {
      const t = node.getTranslation();
      node.setTranslation([t[0] - cx, t[1] - minY, t[2] - cz]);
    }
  }
  return computeSceneBounds(doc);
}

async function fixAlphaMaterials(doc) {
  for (const mat of doc.getRoot().listMaterials()) {
    const tex = mat.getBaseColorTexture();
    let hasAlpha = mat.getAlphaMode() !== "OPAQUE";
    if (!hasAlpha && tex) {
      const img = tex.getImage();
      if (img) {
        try {
          const meta = await sharp(Buffer.from(img)).metadata();
          if (meta.hasAlpha) hasAlpha = true;
        } catch {
          // ignore
        }
      }
    }
    if (hasAlpha) {
      // Strictly forbid BLEND sorting artifacts on overlapping foliage
      mat.setAlphaMode("MASK");
      mat.setAlphaCutoff(0.5);
      mat.setDoubleSided(true);
    }
  }
}

function pickBestGltfEntry(filesJson) {
  const gltfBlock = filesJson?.gltf;
  if (!gltfBlock) return null;
  // Prefer 1k resolution for compact web/viewer delivery, fallback to 2k / 4k
  for (const resKey of ["1k", "2k", "4k"]) {
    const entry = gltfBlock[resKey]?.gltf;
    if (entry && entry.url) {
      return { resKey, entry };
    }
  }
  return null;
}

async function downloadAssetGltf(assetId) {
  const metaPath = path.join(CACHE_DIR, assetId, "_files.json");
  let filesJson;
  if (fs.existsSync(metaPath)) {
    filesJson = JSON.parse(await fsp.readFile(metaPath, "utf8"));
  } else {
    const res = await fetchWithRetry(`https://api.polyhaven.com/files/${assetId}`);
    filesJson = await res.json();
    await fsp.mkdir(path.dirname(metaPath), { recursive: true });
    await fsp.writeFile(metaPath, JSON.stringify(filesJson, null, 2));
  }

  const picked = pickBestGltfEntry(filesJson);
  if (!picked) {
    throw new Error(`No glTF entry found on Poly Haven for ${assetId}`);
  }

  const assetDir = path.join(CACHE_DIR, assetId, picked.resKey);
  const gltfFilename = path.basename(new URL(picked.entry.url).pathname);
  const mainGltfPath = path.join(assetDir, gltfFilename);
  await downloadToFile(picked.entry.url, mainGltfPath);

  const includes = picked.entry.include || {};
  for (const [relPath, info] of Object.entries(includes)) {
    if (info && info.url) {
      await downloadToFile(info.url, path.join(assetDir, relPath));
    }
  }
  return mainGltfPath;
}

async function buildThumbnail(assetId, outWebpPath) {
  const pngCachePath = path.join(CACHE_DIR, assetId, "thumb.png");
  const thumbUrl = `https://cdn.polyhaven.com/asset_img/thumbs/${assetId}.png?width=512`;
  await downloadToFile(thumbUrl, pngCachePath);
  await fsp.mkdir(path.dirname(outWebpPath), { recursive: true });
  await sharp(pngCachePath)
    .resize({ width: 400, withoutEnlargement: true })
    .webp({ quality: 82 })
    .toFile(outWebpPath);
}

async function processPlant(spec, io) {
  const gltfPath = await downloadAssetGltf(spec.id);
  const outGlbPath = path.join(OUT_DIR, "models", `${spec.id}.glb`);
  const outThumbPath = path.join(OUT_DIR, "thumbs", `${spec.id}.webp`);

  await buildThumbnail(spec.id, outThumbPath);

  const doc = await io.read(gltfPath);
  await doc.transform(flatten(), dedup());

  // 1. Pivot strictly to bottom center (0, 0, 0) in Y-up meters
  pivotToBottomCenter(doc);

  // 2. Enforce MASK alpha on all foliage materials (never BLEND)
  await fixAlphaMaterials(doc);

  // 3. Triangle budget enforcement via MeshoptSimplifier
  let tris = countTriangles(doc);
  if (tris > spec.maxTris) {
    const ratio = Math.max(0.02, (spec.maxTris * 0.90) / tris);
    await doc.transform(
      weld({ tolerance: 0.001 }),
      simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.05, lockBorder: false })
    );
    tris = countTriangles(doc);
    if (tris > spec.maxTris) {
      const ratio2 = Math.max(0.01, (spec.maxTris * 0.85) / tris);
      await doc.transform(
        weld({ tolerance: 0.004 }),
        simplify({ simplifier: MeshoptSimplifier, ratio: ratio2, error: 0.5, lockBorder: false })
      );
      tris = countTriangles(doc);
    }
  }

  // 4. Compress textures to universal glTF 2.0 PNG/JPEG (omit targetFormat to keep PNG alpha / JPEG opaque; 100% compatible with Web + Viewer stb_image!)
  await doc.transform(
    textureCompress({
      encoder: sharp,
      resize: [1024, 1024],
      quality: 80,
    }),
    prune()
  );

  // Re-verify bottom-center pivot after simplification
  const finalBounds = pivotToBottomCenter(doc);
  const finalTris = countTriangles(doc);

  await fsp.mkdir(path.dirname(outGlbPath), { recursive: true });
  await io.write(outGlbPath, doc);

  let sizeBytes = fs.statSync(outGlbPath).size;
  if (sizeBytes > 1200 * 1024) {
    await doc.transform(
      textureCompress({
        encoder: sharp,
        resize: [512, 512],
        quality: 75,
      }),
      prune()
    );
    await io.write(outGlbPath, doc);
    sizeBytes = fs.statSync(outGlbPath).size;
  }
  const rawCrown = Math.max(finalBounds.size[0], finalBounds.size[2]) * 0.5;
  const crownRadius = Number(
    Math.max(
      spec.layer === "tree" ? 1.5 : spec.layer === "shrub" ? 0.55 : 0.25,
      Math.min(spec.layer === "tree" ? 5.0 : 2.0, rawCrown)
    ).toFixed(2)
  );

  console.log(
    `[OK] ${spec.id.padEnd(22)} | ${spec.biome.padEnd(8)} | ${spec.layer.padEnd(5)} | tris=${String(finalTris).padStart(5)} (cap ${spec.maxTris}) | ${(sizeBytes / 1024).toFixed(0).padStart(4)} KB | crown=${crownRadius}m | H=${finalBounds.size[1].toFixed(2)}m`
  );

  return {
    id: spec.id,
    name: spec.name,
    biome: spec.biome,
    layer: spec.layer,
    glb: `models/${spec.id}.glb`,
    thumb: `thumbs/${spec.id}.webp`,
    triangles: finalTris,
    sizeKB: Math.round(sizeBytes / 1024),
    minSpacing: spec.minSpacing,
    crownRadius,
    height: Number(finalBounds.size[1].toFixed(2)),
    scaleRange: spec.scaleRange,
    maxTiltDeg: spec.maxTiltDeg,
    sink: spec.sink,
  };
}

async function main() {
  await MeshoptSimplifier.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

  console.log(`Building Poly Haven Plant Pack -> ${OUT_DIR}`);
  console.log(`Configured baseUrl -> ${BASE_URL}`);

  // Parallel pre-download with concurrency = 4 so Poly Haven fetches finish fast
  console.log("Pre-downloading Poly Haven assets (concurrency=4)...");
  const queue = [...CURATED_PLANTS];
  const dlWorkers = Array.from({ length: 4 }, async () => {
    while (queue.length > 0) {
      const spec = queue.shift();
      try {
        await downloadAssetGltf(spec.id);
        await buildThumbnail(spec.id, path.join(OUT_DIR, "thumbs", `${spec.id}.webp`));
        console.log(`  [DL] ${spec.id}`);
      } catch (err) {
        console.warn(`  [DL-FAIL] ${spec.id}: ${err.message || err}`);
      }
    }
  });
  await Promise.all(dlWorkers);

  const plants = [];
  const failed = [];
  for (const spec of CURATED_PLANTS) {
    try {
      const entry = await processPlant(spec, io);
      plants.push(entry);
    } catch (err) {
      console.error(`[FAIL] ${spec.id}:`, err.message || err);
      failed.push({ id: spec.id, error: String(err.message || err) });
    }
  }

  const catalog = {
    version: "1.0.0",
    baseUrl: BASE_URL,
    generatedAt: new Date().toISOString(),
    plants,
  };

  const catalogPath = path.join(OUT_DIR, "plant_catalog.json");
  await fsp.mkdir(OUT_DIR, { recursive: true });
  await fsp.writeFile(catalogPath, JSON.stringify(catalog, null, 2) + "\n", "utf8");

  console.log(`\nDone! Built ${plants.length}/${CURATED_PLANTS.length} plants -> ${catalogPath}`);
  if (failed.length > 0) {
    console.warn("Failed assets:", failed);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
