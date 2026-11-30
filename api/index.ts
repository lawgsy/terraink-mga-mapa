import { chromium } from "playwright";
import sharp from "sharp";

const PORT = Number(process.env.PORT || 3000);
const TERRAINK_URL = process.env.TERRAINK_URL || "http://terraink:80";
const NOMINATIM_UA =
  "MgaMapaTerrainkX4/1.0 (https://github.com/crosspoint-reader/crosspoint-reader)";

interface RenderRequest {
  name?: string;
  country?: string;
  displayName?: string;
  lat: number;
  lon: number;
}

function buildLocationLabel(req: RenderRequest, city: string, country: string): string {
  if (req.displayName && req.displayName.trim()) {
    return req.displayName.trim();
  }
  return [city, country].filter(Boolean).join(", ") || `${req.lat.toFixed(4)}, ${req.lon.toFixed(4)}`;
}

async function renderPosterPng(req: RenderRequest): Promise<Buffer> {
  const city = (req.name || "").trim();
  const country = (req.country || "").trim();
  const label = buildLocationLabel(req, city, country);
  const id = `x4:${req.lat.toFixed(5)},${req.lon.toFixed(5)}`;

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

//   const userDefaultsPayload = {
//     theme: "contrast",
//     fontFamily: "Righteous",
//   };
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
    await page.addStyleTag({
      content: `
        .poster-frame .map-controls,
        .poster-frame .poster-divider,
        .poster-frame .poster-template-frame,
        .location-search-main-row
        .poster-frame .poster-border-band {
          display: none !important;
        }
      `,
    });

    // Uncheck Landcover and Parks if checked in the UI so only water, roads, rail, and aeroway remain
    // await page.evaluate(() => {
    //   const inputs = Array.from(
    //     document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    //   );
    //   for (const input of inputs) {
    //     const key = (input.name || input.id || "").toLowerCase();
    //     if (
    //       (key.includes("landcover") || key.includes("park")) &&
    //       input.checked
    //     ) {
    //       input.click();
    //     }
    //   }
    // });
    // Uncheck Landcover, Parks, and Overlay layer (showMarkers) if present in the UI
    await page.evaluate(() => {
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
    });

    await page.addStyleTag({
      content: `
        .dsk-loc-bar,
        .location-search-stack,
        .location-search-main-row,
        .location-search-icons,
        .icon-only-btn.location-row-icon-btn,
        .poster-frame .map-controls,
        .poster-frame .map-control-btn,
        .poster-frame .poster-fade,
        .poster-frame .poster-attribution,
        .poster-frame .poster-credits,
        .poster-frame .poster-divider,
        .poster-frame .poster-template-frame,
        .poster-frame .poster-border-band,
        .poster-frame .maplibregl-control-container {
          display: none !important;
        }

        .poster-frame {
          --poster-aspect: 0.6 !important;
          border: none !important;
          outline: none !important;
          box-shadow: none !important;
        }

        .poster-frame .poster-text-overlay {
          border: none !important;
          box-shadow: none !important;
        }
      `,
    });

    // Wait for fonts, map tiles, and rendering to settle
    await page.evaluate(async () => {
      if (document.fonts?.ready) {
        await document.fonts.ready;
      }
    });
    await page.waitForTimeout(2500);

    const posterFrame = page.locator(".poster-frame").first();
    await posterFrame.waitFor({ state: "visible", timeout: 15000 });
    const rawPng = await posterFrame.screenshot({ type: "png" });

    return await sharp(rawPng)
      .resize(480, 800, {
        fit: "cover",
        position: "centre",
      })
      .png()
      .toBuffer();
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
      displayName: row.display_name || [name, country].filter(Boolean).join(", "),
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
    displayName: row.display_name || [name, country].filter(Boolean).join(", "),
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

      if (request.method === "POST" && path === "/render") {
        const body = (await request.json()) as Partial<RenderRequest>;
        const lat = Number(body.lat);
        const lon = Number(body.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "Invalid 'lat' or 'lon'" }, 400);
        }

        const png = await renderPosterPng({
          name: body.name,
          country: body.country,
          displayName: body.displayName,
          lat,
          lon,
        });

        return new Response(png, {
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