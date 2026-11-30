import { chromium } from "playwright";
import sharp from "sharp";

const PORT = Number(process.env.PORT || 3000);
const TERRAINK_URL = process.env.TERRAINK_URL || "http://terraink:80";
// const NOMINATIM_UA = "MgaMapaCrossPointPlugin/1.0 (contact@example.com)";
const NOMINATIM_UA = "MgaMapaTerrainkX4/1.0 (https://github.com/crosspoint-reader/crosspoint-reader)";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

async function searchPlaces(query: string) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("limit", "10");

//   const res = await fetch(url.toString(), {
//     headers: { "User-Agent": NOMINATIM_UA, "Accept-Language": "en" },
//   });
    const res = await fetch(url.toString(), {
    headers: {
        "User-Agent": NOMINATIM_UA,
        "Referer": TERRAINK_URL,
        "Accept": "application/json",
        "Accept-Language": "en",
    },
    });
  if (!res.ok) throw new Error(`Nominatim search failed: ${res.status}`);
  const rows = (await res.json()) as Array<any>;

  return rows.map((r) => {
    const addr = r.address || {};
    const name =
      addr.city ||
      addr.town ||
      addr.municipality ||
      addr.village ||
      addr.suburb ||
      r.name ||
      (r.display_name ? String(r.display_name).split(",")[0].trim() : "Location");
    const country = addr.country || "";
    return {
      name,
      country,
      displayName: r.display_name || name,
      lat: Number(r.lat),
      lon: Number(r.lon),
    };
  });
}

async function reversePlace(lat: number, lon: number) {
  const url = new URL("https://nominatim.openstreetmap.org/reverse");
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("lon", String(lon));
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");

//   const res = await fetch(url.toString(), {
//     headers: { "User-Agent": NOMINATIM_UA, "Accept-Language": "en" },
//   });
    const res = await fetch(url.toString(), {
    headers: {
        "User-Agent": NOMINATIM_UA,
        "Referer": TERRAINK_URL,
        "Accept": "application/json",
        "Accept-Language": "en",
    },
    });
  if (!res.ok) throw new Error(`Nominatim reverse failed: ${res.status}`);
  const data = (await res.json()) as any;
  const addr = data.address || {};
  const name =
    addr.city ||
    addr.town ||
    addr.municipality ||
    addr.village ||
    addr.suburb ||
    data.name ||
    "Current Location";
  const country = addr.country || "";

  return {
    name,
    country,
    displayName: data.display_name || name,
    lat,
    lon,
  };
}

let browserPromise: ReturnType<typeof chromium.launch> | null = null;

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
      ],
    });
  }
  return browserPromise;
}

async function renderPosterPng(params: {
  name: string;
  country: string;
  lat: number;
  lon: number;
}): Promise<Buffer> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1024 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  try {
    // Seed localStorage before page scripts boot so Terraink loads with X4 presets
    await page.addInitScript(
      ({ name, country, lat, lon }) => {
        const presetForm = {
          location: country ? `${name}, ${country}` : name,
          latitude: Number(lat).toFixed(6),
          longitude: Number(lon).toFixed(6),
          distance: "4000",
          theme: "contrast",
          layout: "wallpaper_xteink_x4",
          displayCity: name,
          displayCountry: country,
          displayContinent: "",
          posterTitle: name,
          posterSubtitle: country,
          fontFamily: "righteous",
          showPosterText: true,
          showCoordinates: true,
          coordinateFormat: "nsew",
          coordinateSeparator: "/",
          includeCredits: true,
          includeLandcover: false,
          includeBuildings: false,
          includeWater: true,
          includeParks: false,
          includeAeroway: true,
          includeRail: true,
          includeRoads: true,
          includeRoadPath: true,
          includeRoadMinorLow: true,
          includeRoadOutline: true,
          includeBorders: false,
          showMarkers: false,
          showRoutes: false,
        };

        try {
          window.localStorage.setItem("terraink_form", JSON.stringify(presetForm));
          window.localStorage.setItem("terraink.form", JSON.stringify(presetForm));
        } catch (_) {}
      },
      params
    );

    await page.goto(TERRAINK_URL, { waitUntil: "networkidle", timeout: 45000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(3500);

    // Locate the rendered poster element if present; fallback to full page/viewport
    const posterLocator = page
      .locator(
        '[data-testid="poster-preview"], [class*="poster-frame"], [class*="poster-canvas"], [class*="poster-stage"], [class*="preview-poster"]'
      )
      .first();

    let rawPng: Buffer;
    if ((await posterLocator.count()) > 0) {
      rawPng = await posterLocator.screenshot({ type: "png" });
    } else {
      rawPng = await page.screenshot({ type: "png" });
    }

    // Enforce exact 480x800 (3:5) PNG for Xteink X4
    return await sharp(rawPng)
      .resize(480, 800, { fit: "cover", position: "center" })
      .png()
      .toBuffer();
  } finally {
    await context.close();
  }
}

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (url.pathname === "/api/health") {
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/search") {
        const q = (url.searchParams.get("q") || "").trim();
        if (!q) return jsonResponse({ error: "Missing query parameter 'q'" }, 400);
        const results = await searchPlaces(q);
        return jsonResponse(results);
      }

      if (url.pathname === "/api/reverse") {
        const lat = Number(url.searchParams.get("lat"));
        const lon = Number(url.searchParams.get("lon"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "Invalid 'lat' or 'lon'" }, 400);
        }
        const place = await reversePlace(lat, lon);
        return jsonResponse(place);
      }

      if (url.pathname === "/api/render") {
        let body: Record<string, any> = {};
        if (req.method === "POST") {
          body = await req.json().catch(() => ({}));
        } else {
          body = {
            name: url.searchParams.get("name"),
            country: url.searchParams.get("country"),
            lat: url.searchParams.get("lat"),
            lon: url.searchParams.get("lon"),
          };
        }

        const lat = Number(body.lat);
        const lon = Number(body.lon);
        const name = String(body.name || "Location").trim() || "Location";
        const country = String(body.country || "").trim();

        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "Valid 'lat' and 'lon' are required" }, 400);
        }

        const png = await renderPosterPng({ name, country, lat, lon });
        return new Response(png, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            ...CORS_HEADERS,
          },
        });
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err: any) {
      return jsonResponse({ error: err?.message || "Internal server error" }, 500);
    }
  },
});

console.log(`Terraink X4 API listening on :${PORT} -> ${TERRAINK_URL}`);