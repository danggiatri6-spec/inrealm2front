#!/usr/bin/env node
/**
 * verify_basic_scenes.mjs
 * ---------------------------------------------------------------------------
 * Zero-dependency self-check for the 8 inrealm-scene-pack v1 archives produced
 * by generate_basic_scenes.mjs.
 *
 * Usage:
 *   node verify_basic_scenes.mjs
 *
 * Checks per archive:
 *   - exact file list (manifest.json, optional water/water.json, thumbnails/preview.jpg)
 *   - no .glb / extra payloads; CRC32 and uncompressed sizes
 *   - manifest fields, capabilities, env_settings, content.models === []
 *   - exact water parameters for ocean and stream
 *   - thumbnail is a 512x320, 3-component, 8-bit baseline JPEG (SOI ... EOI)
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCENE_DIR = path.join(__dirname, 'dist', 'basic-scenes');
const EXPECTED_THUMB = { width: 512, height: 320, components: 3 };

const EXPECTED_SCENES = [
  {
    slug: 'basic_ocean',
    title: 'Basic - Ocean',
    ground_type: 'ocean',
    ocean_enabled: true,
    capabilities: { sky: true, ocean: true, river_lake: false, season: false, wind: true, foliage_scale: false },
    env_settings: undefined,
    water: { water_mode: 0, water_level: 20.0, wave_height: 0.48, glass_sea: 0.35 },
  },
  {
    slug: 'basic_grass',
    title: 'Basic - Grass',
    ground_type: 'grassland',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: true },
    env_settings: undefined,
    water: undefined,
  },
  {
    slug: 'basic_slopes',
    title: 'Basic - Slopes',
    ground_type: 'alpine',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: true },
    env_settings: undefined,
    water: undefined,
  },
  {
    slug: 'basic_snow',
    title: 'Basic - Snow',
    ground_type: 'snow',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: false },
    env_settings: { season_mode: 3, weather_mode: 3 },
    water: undefined,
  },
  {
    slug: 'basic_stream',
    title: 'Basic - Stream',
    ground_type: 'stream',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: true, season: true, wind: true, foliage_scale: true },
    env_settings: undefined,
    water: { water_mode: 2, water_level: 20.0, wave_height: 0.18 },
  },
  {
    slug: 'basic_desert',
    title: 'Basic - Desert',
    ground_type: 'desert',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: false, season: false, wind: true, foliage_scale: false },
    env_settings: undefined,
    water: undefined,
  },
  {
    slug: 'basic_autumn',
    title: 'Basic - Autumn',
    ground_type: 'autumn',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: true },
    env_settings: { season_mode: 2 },
    water: undefined,
  },
  {
    slug: 'basic_forest',
    title: 'Basic - Forest',
    ground_type: 'forest',
    ocean_enabled: false,
    capabilities: { sky: true, ocean: false, river_lake: false, season: true, wind: true, foliage_scale: true },
    env_settings: undefined,
    water: undefined,
  },
];

// --- CRC32 (same polynomial as ZIP) ---------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// --- Minimal ZIP (central directory) reader --------------------------------
function readZip(buffer, label) {
  assert.ok(buffer.length >= 22, `${label}: file too small to be a ZIP`);
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 22 - 65535);
  for (let i = buffer.length - 22; i >= minPos; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, `${label}: EOCD signature not found`);

  const disk = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  const commentLen = buffer.readUInt16LE(eocd + 20);

  assert.equal(disk, 0, `${label}: multi-disk ZIP not supported`);
  assert.equal(cdDisk, 0, `${label}: multi-disk ZIP not supported`);
  assert.equal(entriesOnDisk, totalEntries, `${label}: inconsistent entry count`);
  assert.equal(eocd, cdOffset + cdSize, `${label}: EOCD does not immediately follow central directory`);
  assert.equal(eocd + 22 + commentLen, buffer.length, `${label}: unexpected trailing bytes`);

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buffer.readUInt32LE(p), 0x02014b50, `${label}: bad central directory signature at entry ${i}`);
    const flags = buffer.readUInt16LE(p + 8);
    const method = buffer.readUInt16LE(p + 10);
    const crc = buffer.readUInt32LE(p + 16);
    const compSize = buffer.readUInt32LE(p + 20);
    const uncompSize = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const entryCommentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer.subarray(p + 46, p + 46 + nameLen).toString('utf8');

    assert.equal(flags & 0x0008, 0, `${label}: data descriptors not expected (${name})`);
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `${label}: bad local header for ${name}`);
    const localFlags = buffer.readUInt16LE(localOffset + 6);
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const localName = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
    assert.equal(localName, name, `${label}: local/central name mismatch for ${name}`);
    assert.equal(localMethod, method, `${label}: local/central method mismatch for ${name}`);
    assert.equal(localFlags & 0x0008, 0, `${label}: local data descriptor flag not expected (${name})`);

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = buffer.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(payload);
    else if (method === 8) data = zlib.inflateRawSync(payload);
    else assert.fail(`${label}: unsupported compression method ${method} for ${name}`);

    assert.equal(data.length, uncompSize, `${label}: uncompressed size mismatch for ${name}`);
    assert.equal(crc32(data), crc, `${label}: CRC32 mismatch for ${name}`);
    entries.push({ name, data, method, compressedSize: compSize, uncompressedSize: uncompSize });
    p += 46 + nameLen + extraLen + entryCommentLen;
  }
  assert.equal(p, cdOffset + cdSize, `${label}: central directory size mismatch`);
  return entries;
}

// --- Minimal JPEG marker parser --------------------------------------------
function inspectJpeg(buf, label) {
  assert.ok(buf.length > 1024, `${label}: thumbnail is suspiciously small (${buf.length} bytes)`);
  assert.equal(buf[0], 0xff, `${label}: missing SOI marker`);
  assert.equal(buf[1], 0xd8, `${label}: missing SOI marker`);
  assert.equal(buf[buf.length - 2], 0xff, `${label}: missing EOI marker`);
  assert.equal(buf[buf.length - 1], 0xd9, `${label}: missing EOI marker`);

  let p = 2;
  let sof = null;
  let sawJfif = false;
  let sawSos = false;
  while (p + 4 <= buf.length) {
    assert.equal(buf[p], 0xff, `${label}: expected marker prefix at offset ${p}`);
    while (p < buf.length && buf[p] === 0xff) p++;
    const marker = buf[p++];
    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
    const segLen = buf.readUInt16BE(p);
    assert.ok(segLen >= 2 && p + segLen <= buf.length, `${label}: invalid JPEG segment length at offset ${p}`);
    if (marker === 0xe0) {
      if (buf.subarray(p + 2, p + 7).toString('latin1') === 'JFIF\0') sawJfif = true;
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const precision = buf[p + 2];
      const height = buf.readUInt16BE(p + 3);
      const width = buf.readUInt16BE(p + 5);
      const components = buf[p + 7];
      sof = { marker, precision, width, height, components };
    }
    p += segLen;
    if (marker === 0xda) {
      sawSos = true;
      break;
    }
  }
  assert.ok(sawJfif, `${label}: missing JFIF APP0 header`);
  assert.ok(sawSos, `${label}: missing SOS segment`);
  assert.ok(sof, `${label}: missing SOF segment`);
  assert.equal(sof.marker, 0xc0, `${label}: expected baseline SOF0 JPEG`);
  assert.equal(sof.precision, 8, `${label}: expected 8-bit JPEG`);
  assert.equal(sof.width, EXPECTED_THUMB.width, `${label}: JPEG width must be ${EXPECTED_THUMB.width}`);
  assert.equal(sof.height, EXPECTED_THUMB.height, `${label}: JPEG height must be ${EXPECTED_THUMB.height}`);
  assert.equal(sof.components, EXPECTED_THUMB.components, `${label}: JPEG must have 3 components`);
  return sof;
}

// --- Semantic checks --------------------------------------------------------
function verifyScene(spec) {
  const zipName = `${spec.slug}.zip`;
  const zipPath = path.join(SCENE_DIR, zipName);
  assert.ok(fs.existsSync(zipPath), `${zipName}: missing archive`);
  const zipBuf = fs.readFileSync(zipPath);
  const entries = readZip(zipBuf, zipName);
  const byName = new Map(entries.map((e) => [e.name, e]));

  // 1. Exact archive layout.
  const expectedNames = ['manifest.json'];
  if (spec.water) expectedNames.push('water/water.json');
  expectedNames.push('thumbnails/preview.jpg');
  assert.deepEqual(entries.map((e) => e.name), expectedNames, `${zipName}: unexpected archive layout`);
  for (const e of entries) {
    assert.ok(!e.name.includes('\\'), `${zipName}: backslash in entry name ${e.name}`);
    assert.ok(!e.name.startsWith('/') && !e.name.split('/').includes('..'), `${zipName}: unsafe entry path ${e.name}`);
    assert.ok(!/\.glb$/i.test(e.name), `${zipName}: archives must not contain .glb models`);
  }

  // 2. manifest.json.
  const manifestBuf = byName.get('manifest.json').data;
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const expectedTopKeys = ['format', 'formatVersion', 'scene', 'ground_type', 'ocean_enabled', 'capabilities'];
  if (spec.env_settings) expectedTopKeys.push('env_settings');
  expectedTopKeys.push('content');
  assert.deepEqual(Object.keys(manifest), expectedTopKeys, `${zipName}: manifest keys/order mismatch`);
  assert.equal(manifest.format, 'inrealm-scene-pack', `${zipName}: format must be inrealm-scene-pack`);
  assert.equal(manifest.formatVersion, 1, `${zipName}: formatVersion must be 1`);

  assert.deepEqual(Object.keys(manifest.scene), ['id', 'title', 'description'], `${zipName}: scene keys mismatch`);
  assert.equal(manifest.scene.id, spec.slug, `${zipName}: scene.id must equal ${spec.slug}`);
  assert.equal(manifest.scene.title, spec.title, `${zipName}: scene.title must equal "${spec.title}"`);
  assert.equal(typeof manifest.scene.description, 'string', `${zipName}: scene.description must be a string`);
  assert.ok(manifest.scene.description.trim().length >= 12, `${zipName}: scene.description is too short`);

  assert.equal(manifest.ground_type, spec.ground_type, `${zipName}: ground_type must be "${spec.ground_type}"`);
  assert.equal(manifest.ocean_enabled, spec.ocean_enabled, `${zipName}: ocean_enabled must be ${spec.ocean_enabled}`);
  assert.deepEqual(manifest.capabilities, spec.capabilities, `${zipName}: capabilities mismatch`);

  if (spec.env_settings) {
    assert.deepEqual(manifest.env_settings, spec.env_settings, `${zipName}: env_settings mismatch`);
  } else {
    assert.ok(!('env_settings' in manifest), `${zipName}: env_settings must be omitted for this scene`);
  }

  const expectedContentKeys = ['models', 'thumbnail'];
  if (spec.water) expectedContentKeys.push('water');
  assert.deepEqual(Object.keys(manifest.content), expectedContentKeys, `${zipName}: content keys/order mismatch`);
  assert.ok(Array.isArray(manifest.content.models), `${zipName}: content.models must be an array`);
  assert.equal(manifest.content.models.length, 0, `${zipName}: content.models must be []`);
  assert.equal(manifest.content.thumbnail, 'thumbnails/preview.jpg', `${zipName}: content.thumbnail path mismatch`);
  if (spec.water) assert.equal(manifest.content.water, 'water/water.json', `${zipName}: content.water path mismatch`);

  // 3. water/water.json (only for ocean + stream).
  if (spec.water) {
    const waterBuf = byName.get('water/water.json').data;
    const water = JSON.parse(waterBuf.toString('utf8'));
    assert.deepEqual(water, spec.water, `${zipName}: water/water.json values mismatch`);
    assert.deepEqual(Object.keys(water), Object.keys(spec.water), `${zipName}: water/water.json keys mismatch`);
  }

  // 4. thumbnails/preview.jpg.
  const thumb = byName.get('thumbnails/preview.jpg').data;
  const jpegInfo = inspectJpeg(thumb, `${zipName} thumbnails/preview.jpg`);

  return {
    zipName,
    bytes: zipBuf.length,
    entries: entries.length,
    groundType: manifest.ground_type,
    waterMode: spec.water ? spec.water.water_mode : null,
    thumbBytes: thumb.length,
    jpegWidth: jpegInfo.width,
    jpegHeight: jpegInfo.height,
  };
}

function main() {
  if (!fs.existsSync(SCENE_DIR)) {
    console.error(`FAIL: output directory not found: ${SCENE_DIR}`);
    console.error('Run "node generate_basic_scenes.mjs" first.');
    process.exitCode = 1;
    return;
  }

  const expectedZipNames = EXPECTED_SCENES.map((s) => `${s.slug}.zip`).sort();
  const actualZipNames = fs
    .readdirSync(SCENE_DIR)
    .filter((name) => name.toLowerCase().endsWith('.zip'))
    .sort();
  try {
    assert.deepEqual(actualZipNames, expectedZipNames, 'dist/basic-scenes must contain exactly the 8 expected .zip files');
  } catch (err) {
    console.error(`FAIL: ${err.message}`);
    console.error(`  expected: ${expectedZipNames.join(', ')}`);
    console.error(`  actual:   ${actualZipNames.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  let failures = 0;
  for (const spec of EXPECTED_SCENES) {
    try {
      const r = verifyScene(spec);
      const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
      const waterInfo = r.waterMode === null ? 'no water' : `water_mode=${r.waterMode}`;
      console.log(
        `PASS  ${r.zipName.padEnd(18)}  ${r.entries} files  ${kb(r.bytes).padStart(8)}  ` +
          `${r.groundType.padEnd(9)}  ${waterInfo.padEnd(11)}  thumb ${r.jpegWidth}x${r.jpegHeight} JPEG ${kb(r.thumbBytes)}`
      );
    } catch (err) {
      failures++;
      console.error(`FAIL  ${spec.slug}.zip`);
      console.error(`      ${err.message}`);
    }
  }

  console.log('');
  if (failures === 0) {
    console.log(`OK — ${EXPECTED_SCENES.length}/${EXPECTED_SCENES.length} Basic Scene packs passed all checks.`);
  } else {
    console.error(`FAILED — ${failures} of ${EXPECTED_SCENES.length} packs failed verification.`);
    process.exitCode = 1;
  }
}

main();
