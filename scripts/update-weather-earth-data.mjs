#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const cacheDir = path.resolve(process.env.WEATHER_EARTH_CACHE_DIR || ".weather-cache");
const decoder = process.env.WEATHER_WGRIB2 || "wgrib2";
const quiet = process.argv.includes("--quiet");
const forecastHour = 3;
const missingValue = 65535;
const grid = { lo1: 0, la1: 90, dx: 0.5, dy: 0.5, nx: 720, ny: 361 };
const gridSize = grid.nx * grid.ny;
const hourMs = 3_600_000;
const metrics = [
  { key: "wind", variables: ["UGRD", "VGRD"], level: "10 m above ground", unit: "m/s", precision: 1, scale: 0.1, factor: 1, bias: 0 },
  { key: "temperature", variables: ["TMP"], level: "2 m above ground", unit: "degC", precision: 1, scale: 0.1, factor: 1, bias: -273.15 },
  { key: "relativeHumidity", variables: ["RH"], level: "2 m above ground", unit: "%", precision: 0, scale: 1, factor: 1, bias: 0 },
  { key: "cape", variables: ["CAPE"], level: "surface", unit: "J/kg", precision: 0, scale: 1, factor: 1, bias: 0 },
  { key: "mslp", variables: ["PRMSL"], level: "mean sea level", unit: "hPa", precision: 0, scale: 0.1, factor: 0.01, bias: 0 },
  { key: "precipitableWater", variables: ["PWAT"], level: "entire atmosphere (considered as a single layer)", unit: "kg/m2", precision: 1, scale: 0.1, factor: 1, bias: 0 },
];
const variables = new Map(metrics.flatMap(metric => metric.variables.map(variable => [variable, metric])));
const match = [...variables].map(([variable, { level }]) =>
  `:${variable}:${level.replace(/[()]/g, "\\$&")}:`).join("|");

async function readJson(name) {
  try {
    return JSON.parse(await readFile(path.join(cacheDir, name), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(name, data) {
  const target = path.join(cacheDir, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(data) + "\n");
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

function cycleUrl(runTime) {
  const stamp = runTime.toISOString();
  const date = stamp.slice(0, 10).replaceAll("-", "");
  const cycle = stamp.slice(11, 13);
  const url = new URL("https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p50.pl");
  url.searchParams.set("file", `gfs.t${cycle}z.pgrb2full.0p50.f003`);
  for (const [variable, { level }] of variables) {
    url.searchParams.set(`var_${variable}`, "on");
    url.searchParams.set(`lev_${level.replaceAll(" ", "_")}`, "on");
  }
  url.searchParams.set("dir", `/gfs.${date}/${cycle}/atmos`);
  return url;
}

async function download(sourceUrl, gribPath) {
  const response = await fetch(sourceUrl, {
    headers: { "user-agent": "OpenGridWorks weather-earth updater" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) throw new Error(`NOMADS HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(gribPath));
  if ((await stat(gribPath)).size < 10_000) throw new Error("NOMADS 响应不含完整的 GRIB2 场。");
}

async function decode(gribPath, binPath, runTime) {
  const inventory = execFileSync(decoder, [
    gribPath, "-match", match, "-order", "we:ns", "-s", "-grid", "-no_header", "-little_endian", "-bin", binPath,
  ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  const runStamp = runTime.toISOString().slice(0, 13).replace(/[-T]/g, "");
  const records = [...inventory.matchAll(/^\d+(?:\.\d+)?:\d+:d=(\d{10}):([^:]+):([^:]+):(\d+) hour fcst:.*\n([^\n]+)\n([^\n]+)\n([^\n]+)/gm)];
  const binary = await readFile(binPath);
  if (records.length !== variables.size || binary.length !== records.length * gridSize * 4) {
    throw new Error("GRIB2 缺少所需变量或格点。");
  }

  const fields = new Map();
  for (const [index, [, stamp, variable, level, hour, definition, latitudes, longitudes]] of records.entries()) {
    if (stamp !== runStamp || Number(hour) !== forecastHour || variables.get(variable)?.level !== level
      || fields.has(variable) || !definition.includes("(720 x 361)") || !definition.includes("output WE:NS")
      || !latitudes.includes("90.000000 to -90.000000 by 0.500000")
      || !longitudes.includes("0.000000 to 359.500000 by 0.500000")) {
      throw new Error(`GRIB2 的 ${variable} 时次、高度或网格不符合 NOAA 0.5° 产品定义。`);
    }
    fields.set(variable, binary.subarray(index * gridSize * 4, (index + 1) * gridSize * 4));
  }
  return fields;
}

function encodeField(components, metric) {
  const encoded = components.map(() => Array(gridSize));
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < gridSize; i++) {
    const values = components.map((component, componentIndex) => {
      const raw = component.readFloatLE(i * 4);
      const value = Number.isFinite(raw) && Math.abs(raw) < 1e19 ? raw * metric.factor + metric.bias : null;
      encoded[componentIndex][i] = value === null ? missingValue : Math.round(value / metric.scale);
      return value;
    });
    if (values.includes(null)) continue;
    const value = values.length === 2 ? Math.hypot(...values) : values[0];
    min = Math.min(min, value);
    max = Math.max(max, value);
    sum += value;
    count++;
  }
  if (!count) throw new Error(`GRIB2 的 ${metric.key} 缺少有效格点。`);
  const round = value => Number(value.toFixed(3));
  return { encoded, stats: { min: round(min), max: round(max), mean: round(sum / count) } };
}

async function publish(staging, runTime, sourceUrl, fields) {
  const cacheKey = `snapshot-${randomUUID()}`;
  const generatedAt = new Date().toISOString();
  const runTimeUtc = runTime.toISOString();
  const validTimeUtc = new Date(+runTime + forecastHour * hourMs).toISOString();
  const header = { ...grid, refTime: runTimeUtc, forecastTime: forecastHour };
  const manifestMetrics = [];
  for (const metric of metrics) {
    const { encoded, stats } = encodeField(metric.variables.map(variable => fields.get(variable)), metric);
    const vector = encoded.length === 2;
    const kind = vector ? "vector" : "scalar";
    const field = {
      key: metric.key, generatedAt, validTimeUtc, source: "GFS", sourceUrl, header, stats, kind,
      encoding: { kind: "linear", offset: 0, scale: metric.scale, missingValue },
      ...(vector ? { u: encoded[0], v: encoded[1] } : { values: encoded[0] }),
    };
    await writeFile(path.join(staging, `${metric.key}.json`), JSON.stringify(field) + "\n");
    manifestMetrics.push({
      key: metric.key, unit: metric.unit, precision: metric.precision, kind,
      endpoint: `/api/weather-earth?metric=${metric.key}`, nativeLevelLabel: metric.level,
    });
  }
  const current = await readJson("manifest.json");
  if (current && current.refreshStatus === "live" && Date.parse(current.runTimeUtc) > +runTime) return;
  await rename(staging, path.join(cacheDir, cacheKey));
  await writeJson("manifest.json", {
    cacheKey, generatedAt, source: "GFS", sourceUrl, runTimeUtc, forecastHour, validTimeUtc,
    stale: false, refreshStatus: "live", metrics: manifestMetrics,
  });
  await pruneOldSnapshots(cacheKey);
  if (!quiet) console.log(`NOAA GFS ${runTimeUtc} +${forecastHour}h, ${grid.nx}×${grid.ny} (${grid.dx}°)`);
}

async function pruneOldSnapshots(current) {
  for (const name of await readdir(cacheDir)) {
    if (name === current || !/^snapshot-[a-f0-9-]{36}$/.test(name)) continue;
    const snapshot = path.join(cacheDir, name);
    const info = await stat(snapshot).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 48 * hourMs) {
      await rm(snapshot, { recursive: true, force: true });
    }
  }
}

async function main() {
  await mkdir(cacheDir, { recursive: true });
  const staging = await mkdtemp(path.join(cacheDir, ".refresh-"));
  try {
    const version = spawnSync(decoder, ["-version"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
    if (version.error || !/\b\d+\.\d+\.\d+\b/.test(version.stdout + version.stderr)) {
      throw version.error ?? new Error("wgrib2 无法正常运行。");
    }
    const gribPath = path.join(staging, "source.grib2");
    const binPath = path.join(staging, "fields.bin");
    const newestCycle = Math.floor((Date.now() - 3 * hourMs) / (6 * hourMs)) * 6 * hourMs;
    const errors = [];
    for (let cycle = 0; cycle < 4; cycle++) {
      const runTime = new Date(newestCycle - cycle * 6 * hourMs);
      const url = cycleUrl(runTime);
      let fields;
      try {
        await download(url, gribPath);
        await rm(binPath, { force: true });
        fields = await decode(gribPath, binPath, runTime);
      } catch (error) {
        errors.push(`${runTime.toISOString()} ${error.message.slice(0, 180)}`);
        continue;
      }
      await rm(gribPath);
      await rm(binPath);
      await publish(staging, runTime, url.toString(), fields);
      return;
    }
    throw new Error(errors.join(" · "));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

main().catch(async error => {
  const message = error.code === "ENOENT" && error.path === decoder
    ? "未找到 wgrib2 解码工具。"
    : `NOAA GFS 更新失败：${error.message}`;
  await writeJson("refresh-error.json", { at: new Date().toISOString(), message }).catch(() => {});
  if (!quiet) console.error(message);
  process.exitCode = 1;
});
