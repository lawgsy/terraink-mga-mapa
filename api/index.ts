import { chromium } from "playwright";
import sharp from "sharp";

const PORT = Number(process.env.PORT || 3000);
const TERRAINK_URL = process.env.TERRAINK_URL || "http://terraink:80";
const NOMINATIM_UA =
  "MgaMapaTerrainkX4/1.0 (https://github.com/crosspoint-reader/crosspoint-reader)";

type DitherMode =
  | "none"
  | "grayscale"
  | "floyd"
  | "floyd2"
  | "atkinson"
  | "atkinson2";

interface RenderRequest {
  name?: string;
  country?: string;
  displayName?: string;
  title?: string;
  subtitle?: string;
  lat: number;
  lon: number;
  distance?: number;
  zoom?: number;
  dither?: DitherMode;
  fadeEdges?: boolean;
  roadGlow?: boolean;
  titleBg?: boolean;
  showCoords?: boolean;
  inverse?: boolean;
}

function parseBoolParam(val: unknown, defaultValue: boolean): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") {
      return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "no") {
      return false;
    }
  }
  return defaultValue;
}

function parseDither(val: unknown): DitherMode {
  if (
    val === "none" ||
    val === "grayscale" ||
    val === "floyd" ||
    val === "floyd2" ||
    val === "atkinson" ||
    val === "atkinson2"
  ) {
    return val;
  }
  return "grayscale";
}

function buildLocationLabel(
  req: RenderRequest,
  city: string,
  country: string,
): string {
  if (req.displayName && req.displayName.trim()) {
    return req.displayName.trim();
  }
  return (
    [city, country].filter(Boolean).join(", ") ||
    `${req.lat.toFixed(4)}, ${req.lon.toFixed(4)}`
  );
}

function quantizeLevel(value: number, levels: number): number {
  if (levels <= 1) return value >= 128 ? 255 : 0;
  const step = 255 / (levels - 1);
  const idx = Math.max(0, Math.min(levels - 1, Math.round(value / step)));
  return Math.round(idx * step);
}

function diffuseError(
  buf: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
  err: number,
  weight: number,
): void {
  if (x < 0 || x >= width || y < 0 || y >= height) return;
  const idx = y * width + x;
  buf[idx] = Math.max(0, Math.min(255, buf[idx] + err * weight));
}

function errorDiffuseGrayscale(
  gray: Uint8Array,
  width: number,
  height: number,
  levels: number,
  algorithm: "floyd" | "atkinson",
): Uint8Array {
  const work = new Float32Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    work[i] = gray[i];
  }
  const out = new Uint8Array(gray.length);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldVal = work[idx];
      const newVal = quantizeLevel(oldVal, levels);
      out[idx] = newVal;
      const err = oldVal - newVal;

      if (algorithm === "floyd") {
        diffuseError(work, width, height, x + 1, y, err, 7 / 16);
        diffuseError(work, width, height, x - 1, y + 1, err, 3 / 16);
        diffuseError(work, width, height, x, y + 1, err, 5 / 16);
        diffuseError(work, width, height, x + 1, y + 1, err, 1 / 16);
      } else {
        // Atkinson: 1/8 to 6 neighbors (6/8 diffused, 2/8 intentionally discarded for crisp e-ink contrast)
        const w = 1 / 8;
        diffuseError(work, width, height, x + 1, y, err, w);
        diffuseError(work, width, height, x + 2, y, err, w);
        diffuseError(work, width, height, x - 1, y + 1, err, w);
        diffuseError(work, width, height, x, y + 1, err, w);
        diffuseError(work, width, height, x + 1, y + 1, err, w);
        diffuseError(work, width, height, x, y + 2, err, w);
      }
    }
  }

  return out;
}

async function applyEinkPostProcessing(
  rawPng: Buffer,
  dither: DitherMode = "grayscale",
  inverse = false,
): Promise<Buffer> {
  let pipeline = sharp(rawPng).resize(480, 800, {
    fit: "cover",
    position: "centre",
    kernel: sharp.kernel.lanczos3,
  });

  if (inverse) {
    pipeline = pipeline.negate({ alpha: false });
  }

  if (dither === "none") {
    return await pipeline.png().toBuffer();
  }

  if (dither === "grayscale") {
    return await pipeline
      .grayscale()
      .normalise({ lower: 2, upper: 98 })
      .sharpen({ sigma: 1.0, m1: 1.2, m2: 1.5 })
      .linear(1.25, -28)
      .png({ palette: true, colours: 4, dither: 0.65 })
      .toBuffer();
  }

  // For floyd, floyd2, atkinson, and atkinson2: prep contrast in grayscale, then run error diffusion
  const { data: grayData, info } = await pipeline
    .grayscale()
    .normalise({ lower: 2, upper: 98 })
    .sharpen({ sigma: 1.1, m1: 1.4, m2: 1.8 })
    .linear(1.25, -24)
    .raw()
    .toBuffer({ resolveWithObject: true });

  const levels = dither === "floyd2" || dither === "atkinson2" ? 4 : 2;
  const algorithm =
    dither === "atkinson" || dither === "atkinson2" ? "atkinson" : "floyd";

  const diffused = errorDiffuseGrayscale(
    new Uint8Array(grayData),
    info.width,
    info.height,
    levels,
    algorithm,
  );

  return await sharp(diffused, {
    raw: {
      width: info.width,
      height: info.height,
      channels: 1,
    },
  })
    .png({ palette: true, colours: levels, dither: 0 })
    .toBuffer();
}

async function renderPosterPng(req: RenderRequest): Promise<Buffer> {
  const city = (req.title ?? req.name ?? "").trim();
  const country = (req.subtitle ?? req.country ?? "").trim();
  const label = buildLocationLabel(req, city, country);
  const id = `x4:${req.lat.toFixed(5)},${req.lon.toFixed(5)}`;
  const fadeEdges = Boolean(req.fadeEdges);
  const roadGlow = Boolean(req.roadGlow);
  const titleBg = req.titleBg !== undefined ? Boolean(req.titleBg) : true;
  const showCoords = Boolean(req.showCoords);
  const inverse = Boolean(req.inverse);

  const recentPayload = {
    v: 1,
    items: [
      {
        id,
        label,
        city,
        country,
        continent: "",
        lat: req.lat,
        lon: req.lon,
        lastUsedAt: Date.now(),
      },
    ],
  };

  const userDefaultsPayload = {
    theme: "contrast_zones",
    fontFamily: "Righteous",
  };

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1,
    });

    await context.addInitScript(
      ({ hiddenKey, defaultsKey, recentKey, defaultsJson, recentJson }) => {
        try {
          window.localStorage.setItem(hiddenKey, "1");
          window.localStorage.setItem(defaultsKey, defaultsJson);
          window.localStorage.setItem(recentKey, recentJson);
        } catch {
          // Ignore storage restrictions
        }
      },
      {
        hiddenKey: "terraink:startup-window-hidden",
        defaultsKey: "terraink:user-defaults",
        recentKey: "terraink:recent-locations",
        defaultsJson: JSON.stringify(userDefaultsPayload),
        recentJson: JSON.stringify(recentPayload),
      },
    );

    const page = await context.newPage();
    await page.goto(TERRAINK_URL, {
      waitUntil: "networkidle",
      timeout: 30000,
    });

    await page.evaluate(
      ({ customTitle, customSubtitle, distance, zoom }) => {
        const setInputValue = (selector: string, val: string) => {
          const el = document.querySelector<HTMLInputElement>(selector);
          if (!el) return;
          const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value",
          )?.set;
          nativeSetter?.call(el, val);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        };

        if (customTitle) {
          setInputValue('input[name="posterTitle"]', customTitle);
        }
        if (customSubtitle) {
          setInputValue('input[name="posterSubtitle"]', customSubtitle);
        }
        if (typeof distance === "number" && Number.isFinite(distance)) {
          setInputValue('input[name="distance"]', String(Math.round(distance)));
        } else if (typeof zoom === "number" && Number.isFinite(zoom)) {
          const meters = Math.round(
            (40075016.686 * Math.cos(0)) / Math.pow(2, zoom + 1),
          );
          setInputValue('input[name="distance"]', String(meters));
        }

        const inputs = Array.from(
          document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
        );
        for (const input of inputs) {
          const key = (input.name || input.id || "").toLowerCase();
          if (
            (key.includes("landcover") ||
              key.includes("park") ||
              key.includes("showmarkers") ||
              key === "markers") &&
            input.checked
          ) {
            input.click();
          }
        }
      },
      {
        customTitle: req.title?.trim() || "",
        customSubtitle: req.subtitle?.trim() || "",
        distance: req.distance,
        zoom: req.zoom,
      },
    );

    const fadeCss = fadeEdges
      ? `
        .poster-frame .poster-fade {
          display: block !important;
        }
        .poster-frame::after {
          content: "";
          position: absolute;
          inset: 0;
          pointer-events: none;
          z-index: 4;
          background: linear-gradient(
            to bottom,
            rgba(255, 255, 255, 0.85) 0%,
            rgba(255, 255, 255, 0) 14%,
            rgba(255, 255, 255, 0) 75%,
            rgba(255, 255, 255, 0.85) 100%
          );
        }
      `
      : `
        .poster-frame .poster-fade {
          display: none !important;
        }
      `;

    const roadGlowCss = roadGlow
      ? `
        .poster-frame canvas,
        .poster-frame svg {
          filter: drop-shadow(0 0 2px rgba(255, 255, 255, 0.95))
                  drop-shadow(0 0 5px rgba(255, 255, 255, 0.75)) !important;
        }
      `
      : "";

    const coordsCss = showCoords
      ? `
        .poster-frame [class*="coord"],
        .poster-frame [class*="latlon"],
        .poster-frame .poster-coords {
          display: block !important;
          font-size: 16px !important;
          line-height: 1.3 !important;
          font-weight: 600 !important;
          color: #222222 !important;
          margin-top: 4px !important;
        }
      `
      : `
        .poster-frame [class*="coord"],
        .poster-frame [class*="latlon"],
        .poster-frame .poster-coords {
          display: none !important;
        }
      `;

    // Bottom 1/4th (25% height) white backing band starting from bottom edge upward
    const titleBgCss = titleBg
      ? `
        .poster-frame .poster-text-overlay {
          position: absolute !important;
          left: 0 !important;
          right: 0 !important;
          bottom: 0 !important;
          width: 100% !important;
          height: 25% !important;
          min-height: 25% !important;
          max-height: 25% !important;
          display: flex !important;
          flex-direction: column !important;
          justify-content: center !important;
          background: #ffffff !important;
          color: #111111 !important;
          padding: 14px 20px 18px !important;
          border: none !important;
          border-top: 2px solid #111111 !important;
          border-radius: 0 !important;
          box-shadow: none !important;
          z-index: 6 !important;
          box-sizing: border-box !important;
          overflow: hidden !important;
        }
        .poster-frame .poster-text-overlay * {
          background: transparent !important;
          color: #111111 !important;
          padding: 0 !important;
          border-radius: 0 !important;
          box-shadow: none !important;
        }
        .poster-frame .poster-text-overlay h1,
        .poster-frame .poster-text-overlay [class*="title"]:not([class*="subtitle"]) {
          font-size: clamp(24px, 3.2vw, 36px) !important;
          line-height: 1.12 !important;
          font-weight: 700 !important;
          margin: 0 0 6px 0 !important;
        }
        .poster-frame .poster-text-overlay h2,
        .poster-frame .poster-text-overlay h3,
        .poster-frame .poster-text-overlay p,
        .poster-frame .poster-text-overlay [class*="subtitle"] {
          font-size: clamp(14px, 1.8vw, 20px) !important;
          line-height: 1.25 !important;
          font-weight: 500 !important;
          margin: 0 !important;
        }
        ${!showCoords ? `
        .poster-frame .poster-text-overlay small,
        .poster-frame .poster-text-overlay [class*="coord"],
        .poster-frame .poster-text-overlay [class*="latlon"] {
          display: none !important;
        }` : ""}
      `
      : `
        .poster-frame .poster-text-overlay {
          background: transparent !important;
          border: none !important;
          box-shadow: none !important;
        }
        .poster-frame .poster-text-overlay h1,
        .poster-frame .poster-text-overlay [class*="title"]:not([class*="subtitle"]) {
          font-size: clamp(24px, 3.2vw, 36px) !important;
          line-height: 1.12 !important;
        }
        .poster-frame .poster-text-overlay h2,
        .poster-frame .poster-text-overlay h3,
        .poster-frame .poster-text-overlay p,
        .poster-frame .poster-text-overlay [class*="subtitle"] {
          font-size: clamp(14px, 1.8vw, 20px) !important;
          line-height: 1.25 !important;
        }
      `;

    await page.addStyleTag({
      content: `
        .dsk-loc-bar,
        .location-search-stack,
        .location-search-main-row,
        .location-search-icons,
        .icon-only-btn.location-row-icon-btn,
        .poster-frame .map-controls,
        .poster-frame .map-control-btn,
        .poster-frame .poster-attribution,
        .poster-frame .poster-credits,
        .poster-frame .poster-divider,
        .poster-frame .poster-template-frame,
        .poster-frame .poster-border-band,
        .poster-frame .maplibregl-control-container {
          display: none !important;
        }

        .poster-frame {
          position: relative !important;
          --poster-aspect: 0.6 !important;
          border: none !important;
          outline: none !important;
          box-shadow: none !important;
        }

        ${fadeCss}
        ${roadGlowCss}
        ${coordsCss}
        ${titleBgCss}
      `,
    });

    await page.evaluate(async () => {
      if (document.fonts?.ready) {
        await document.fonts.ready;
      }
    });
    await page.waitForTimeout(2800);

    const posterFrame = page.locator(".poster-frame").first();
    await posterFrame.waitFor({ state: "visible", timeout: 15000 });
    const rawPng = await posterFrame.screenshot({ type: "png" });

    return await applyEinkPostProcessing(
      rawPng,
      parseDither(req.dither ?? "grayscale"),
      inverse,
    );
  } finally {
    await browser.close();
  }
}

async function searchPlaces(q: string) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", q);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("limit", "6");

  const res = await fetch(url.toString(), {
    headers: {
      "User-Agent": NOMINATIM_UA,
      Referer: TERRAINK_URL,
      Accept: "application/json",
      "Accept-Language": "en",
    },
  });

  if (!res.ok) {
    throw new Error(`Nominatim search failed: ${res.status}`);
  }

  const rows = (await res.json()) as any[];
  return rows.map((row) => {
    const addr = row.address || {};
    const name =
      addr.city ||
      addr.town ||
      addr.municipality ||
      addr.county ||
      row.name ||
      (row.display_name || "").split(",")[0]?.trim() ||
      "Location";
    const country = addr.country || "";
    return {
      name,
      country,
      displayName:
        row.display_name || [name, country].filter(Boolean).join(", "),
      lat: Number(row.lat),
      lon: Number(row.lon),
    };
  });
}

async function reversePlace(lat: number, lon: number) {
  const url = new URL("https://nominatim.openstreetmap.org/reverse");
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("lon", String(lon));
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");

  const res = await fetch(url.toString(), {
    headers: {
      "User-Agent": NOMINATIM_UA,
      Referer: TERRAINK_URL,
      Accept: "application/json",
      "Accept-Language": "en",
    },
  });

  if (!res.ok) {
    throw new Error(`Nominatim reverse failed: ${res.status}`);
  }

  const row = (await res.json()) as any;
  const addr = row.address || {};
  const name =
    addr.city ||
    addr.town ||
    addr.municipality ||
    addr.county ||
    row.name ||
    (row.display_name || "").split(",")[0]?.trim() ||
    "Current Location";
  const country = addr.country || "";

  return {
    name,
    country,
    displayName:
      row.display_name || [name, country].filter(Boolean).join(", "),
    lat,
    lon,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

function buildRenderPayload(
  source: Record<string, unknown>,
  lat: number,
  lon: number,
): RenderRequest {
  const distanceRaw = source.distance;
  const zoomRaw = source.zoom;
  const distance =
    distanceRaw !== undefined && distanceRaw !== null && distanceRaw !== ""
      ? Number(distanceRaw)
      : undefined;
  const zoom =
    zoomRaw !== undefined && zoomRaw !== null && zoomRaw !== ""
      ? Number(zoomRaw)
      : undefined;

  return {
    name: typeof source.name === "string" ? source.name : undefined,
    country: typeof source.country === "string" ? source.country : undefined,
    displayName:
      typeof source.displayName === "string" ? source.displayName : undefined,
    title: typeof source.title === "string" ? source.title : undefined,
    subtitle: typeof source.subtitle === "string" ? source.subtitle : undefined,
    lat,
    lon,
    distance: distance !== undefined && Number.isFinite(distance) ? distance : undefined,
    zoom: zoom !== undefined && Number.isFinite(zoom) ? zoom : undefined,
    dither: parseDither(source.dither),
    fadeEdges: parseBoolParam(source.fadeEdges, false),
    roadGlow: parseBoolParam(source.roadGlow, false),
    titleBg: parseBoolParam(source.titleBg, true),
    showCoords: parseBoolParam(source.showCoords, false),
    inverse: parseBoolParam(source.inverse, false),
  };
}

Bun.serve({
  port: PORT,
  async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api(?=\/|$)/, "") || "/";

    try {
      if (request.method === "GET" && path === "/health") {
        return jsonResponse({ ok: true });
      }

      if (request.method === "GET" && path === "/search") {
        const q = (url.searchParams.get("q") || "").trim();
        if (!q) {
          return jsonResponse({ error: "Missing query parameter 'q'" }, 400);
        }
        const results = await searchPlaces(q);
        return jsonResponse(results);
      }

      if (request.method === "GET" && path === "/reverse") {
        const lat = Number(url.searchParams.get("lat"));
        const lon = Number(url.searchParams.get("lon"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "Invalid 'lat' or 'lon'" }, 400);
        }
        const result = await reversePlace(lat, lon);
        return jsonResponse(result);
      }

      if (request.method === "GET" && path === "/render") {
        const lat = Number(url.searchParams.get("lat"));
        const lon = Number(url.searchParams.get("lon"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "Invalid 'lat' or 'lon'" }, 400);
        }

        const queryObj: Record<string, unknown> = {};
        url.searchParams.forEach((v, k) => {
          queryObj[k] = v;
        });

        const png = await renderPosterPng(buildRenderPayload(queryObj, lat, lon));

        return new Response(new Uint8Array(png), {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      if (request.method === "POST" && path === "/render") {
        const body = (await request.json()) as Record<string, unknown>;
        const lat = Number(body.lat);
        const lon = Number(body.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "Invalid 'lat' or 'lon'" }, 400);
        }

        const png = await renderPosterPng(buildRenderPayload(body, lat, lon));

        return new Response(new Uint8Array(png), {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse({ error: message }, 500);
    }
  },
});

console.log(`Terraink X4 API listening on :${PORT} -> ${TERRAINK_URL}`);