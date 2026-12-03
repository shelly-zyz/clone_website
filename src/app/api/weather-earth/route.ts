import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  WEATHER_METRICS,
  type WeatherField,
  type WeatherManifest,
  type WeatherMetricKey,
  type WeatherStatus,
  weatherMetricEndpoint,
} from "@/lib/weather-earth";
import { sampleWeatherField, sampleWeatherManifest } from "@/lib/weather-earth-sample";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cacheDir = path.resolve(process.env.WEATHER_EARTH_CACHE_DIR || ".weather-cache");
const decoder = process.env.WEATHER_WGRIB2 || "wgrib2";
const cacheMaxAgeMs = 75 * 60 * 1000;
const forecastMaxAgeMs = 9 * 60 * 60 * 1000;
const retryDelayMs = 10 * 60 * 1000;
const refreshTimeoutMs = 120 * 1000;
type CachedManifest = WeatherManifest & { cacheKey?: string };
type RefreshError = { at: string; message: string };
const responseHeaders = { "Cache-Control": "no-store" };
let refreshPromise: Promise<void> | null = null;

const metricKeys = new Set<WeatherMetricKey>(WEATHER_METRICS.map((metric) => metric.key));

export async function GET(request: Request) {
  const url = new URL(request.url);
  const requestType = url.searchParams.get("request");
  const metric = url.searchParams.get("metric") as WeatherMetricKey | null;

  if (requestType === "manifest") {
    await ensureFreshCache();
    return NextResponse.json(await readManifest(), { headers: responseHeaders });
  }

  if (requestType === "status") {
    return NextResponse.json(await readStatus(), { headers: responseHeaders });
  }

  if (metric) {
    if (!metricKeys.has(metric)) {
      return NextResponse.json({ error: "Unknown weather metric." }, { status: 400 });
    }

    await ensureFreshCache();
    const field = await readField(metric);
    if (!field && url.searchParams.get("actual") === "1") {
      return NextResponse.json({ error: "暂无可用的 NOAA GFS 格点。", dataStatus: "unavailable" }, {
        status: 503, headers: responseHeaders,
      });
    }
    return NextResponse.json(field ?? { ...sampleWeatherField(metric), dataStatus: "sample-fallback" }, {
      headers: responseHeaders,
    });
  }

  return NextResponse.json({ error: "Expected request=manifest or a metric parameter." }, { status: 400 });
}

async function ensureFreshCache() {
  const [manifest, failure] = await Promise.all([readCachedManifest(), readRefreshError()]);
  if (manifest && Date.now() - Date.parse(manifest.generatedAt) < cacheMaxAgeMs) return;
  if (failure && Date.now() - Date.parse(failure.at) < retryDelayMs) return;

  if (!refreshPromise) {
    refreshPromise = runRefreshScript().finally(() => {
      refreshPromise = null;
    });
  }
  try {
    await refreshPromise;
  } catch {
    // Keep serving the last complete NOAA snapshot if a refresh fails.
  }
}

function asCurrentManifest(manifest: CachedManifest, failure: RefreshError | null): CachedManifest {
  const failed = failure && Date.parse(failure.at) > Date.parse(manifest.generatedAt);
  const stale = Boolean(failed || Date.now() - Date.parse(manifest.validTimeUtc) > forecastMaxAgeMs);
  return stale ? { ...manifest, stale, refreshStatus: "cached",
    message: failed ? failure.message : "最新预报已超过有效更新周期，显示上次取得的 NOAA 网格。" } : manifest;
}

async function readManifest(): Promise<WeatherManifest> {
  const [manifest, failure] = await Promise.all([readCachedManifest(), readRefreshError()]);
  return manifest ? asCurrentManifest(manifest, failure)
    : sampleWeatherManifest(failure?.message ?? "暂未取得 NOAA GFS 预报，接口可返回内置演示场。");
}

function fieldPath(manifest: CachedManifest, metric: WeatherMetricKey) {
  const directory = manifest.cacheKey && /^snapshot-[a-f0-9-]{36}$/.test(manifest.cacheKey)
    ? path.join(cacheDir, manifest.cacheKey)
    : cacheDir;
  return path.join(directory, `${metric}.json`);
}

async function readField(metric: WeatherMetricKey): Promise<WeatherField | null> {
  const [manifest, failure] = await Promise.all([readCachedManifest(), readRefreshError()]);
  if (!manifest) return null;
  try {
    const raw = await fs.readFile(fieldPath(manifest, metric), "utf8");
    const field = JSON.parse(raw) as WeatherField;
    if (field.source !== "GFS" || field.validTimeUtc !== manifest.validTimeUtc) return null;
    return { ...field, dataStatus: asCurrentManifest(manifest, failure).stale ? "cached" : "live" };
  } catch {
    return null;
  }
}

async function readCachedManifest(): Promise<CachedManifest | null> {
  try {
    const raw = await fs.readFile(path.join(cacheDir, "manifest.json"), "utf8");
    const manifest = JSON.parse(raw) as CachedManifest;
    return manifest.refreshStatus === "live" && Number.isFinite(Date.parse(manifest.validTimeUtc))
      ? normalizeManifest(manifest)
      : null;
  } catch {
    return null;
  }
}

async function readRefreshError(): Promise<RefreshError | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(cacheDir, "refresh-error.json"), "utf8")) as RefreshError;
  } catch {
    return null;
  }
}

async function readStatus(): Promise<WeatherStatus> {
  const [cached, failure] = await Promise.all([readCachedManifest(), readRefreshError()]);
  const manifest = cached ? asCurrentManifest(cached, failure) : null;
  const cacheFresh = Boolean(manifest && !manifest.stale && Date.now() - Date.parse(manifest.generatedAt) < cacheMaxAgeMs);
  const fieldFilesPresent = await metricPresence(cached);
  const wgrib2 = spawnSync(decoder, ["-version"], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
  const wgrib2Available = !wgrib2.error && /\b\d+\.\d+\.\d+\b/.test(wgrib2.stdout + wgrib2.stderr);
  const lastRefreshError = failure && (!manifest || Date.parse(failure.at) > Date.parse(manifest.generatedAt))
    ? failure.message : undefined;
  const message = lastRefreshError ?? manifest?.message
    ?? (!wgrib2Available ? "未检测到 wgrib2，暂无自动更新。" : undefined);

  return {
    wgrib2Available,
    cacheFresh,
    refreshStatus: manifest?.refreshStatus ?? "error",
    generatedAt: manifest?.generatedAt ?? null,
    validTimeUtc: manifest?.validTimeUtc ?? null,
    fieldFilesPresent,
    message,
    lastRefreshError,
  };
}

async function metricPresence(manifest: CachedManifest | null) {
  const entries = await Promise.all(WEATHER_METRICS.map(async ({ key }) => {
    const present = manifest ? await fs.stat(fieldPath(manifest, key)).then(() => true, () => false) : false;
    return [key, present] as const;
  }));
  return Object.fromEntries(entries) as Record<WeatherMetricKey, boolean>;
}

function normalizeManifest(manifest: CachedManifest): CachedManifest {
  const metricMap = new Map(manifest.metrics.map((metric) => [metric.key, metric]));
  return {
    ...manifest,
    metrics: WEATHER_METRICS.map((metric) => ({
      ...metric,
      kind: metric.key === "wind" ? "vector" : "scalar",
      endpoint: metricMap.get(metric.key)?.endpoint ?? weatherMetricEndpoint(metric.key),
      nativeLevelLabel: metricMap.get(metric.key)?.nativeLevelLabel ?? "surface",
    })),
  };
}

function runRefreshScript() {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/update-weather-earth-data.mjs", "--quiet"], {
      cwd: process.cwd(),
      env: process.env,
      stdio: "ignore",
      windowsHide: true,
    });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Weather refresh timed out."));
    }, refreshTimeoutMs);

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Weather refresh exited with ${code ?? "unknown"}.`));
      }
    });
  });
}
