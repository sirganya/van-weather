// van-weather — location-based weather warnings for campervan life.
//
// Phone posts its location → stored in KV → hourly cron checks
// Meteoalarm (official national warnings, all of Europe) and Open-Meteo
// (wind gusts / frost / heavy rain thresholds) → pushes to your phone via Pushover.

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // The page itself is just static HTML; it shows nothing until the token is right.
    if (path === "/" && request.method === "GET") return page(env);

    // Read-only position for side projects (scheduled tasks etc). Separate key: exposes location only.
    if (path === "/where" && request.method === "GET") {
      if (!env.LOCATION_KEY || url.searchParams.get("key") !== env.LOCATION_KEY) return new Response("unauthorised", { status: 401 });
      const [loc, place] = await Promise.all([env.WX.get("loc", "json"), env.WX.get("place", "json")]);
      if (!loc) return json({ ok: false, reason: "no location yet" });
      const samePlace = place && place.lat === loc.lat && place.lon === loc.lon;
      return json({
        ok: true, lat: loc.lat, lon: loc.lon, ts: loc.ts, source: loc.source,
        ageHours: +((Date.now() - Date.parse(loc.ts)) / 3600e3).toFixed(1),
        label: samePlace ? place.label : null, country: samePlace ? place.country : null, names: samePlace ? place.names : [],
      });
    }

    // Calendar file for an alert. Ids are random, so no token needed (the link lives in the push itself).
    const ics = path.match(/^\/ics\/([A-Za-z0-9_-]{16,})\.ics$/);
    if (ics && request.method === "GET") return serveIcs(env, ics[1]);

    // Record every attempt to post a location, even bad ones, so OwnTracks problems are visible in /status.
    const isLoc = path === "/loc" && request.method === "POST";
    const authed = authorised(request, url, env);
    if (isLoc && !authed) {
      await logPost(env, request, 401, "bad or missing token: " + tokenShape(request, url, env));
      return new Response("unauthorised", { status: 401 });
    }
    // Everything below needs the shared token.
    if (!authed) return new Response("unauthorised", { status: 401 });

    if (path === "/status") return json(await status(env));
    if (path === "/loc" && request.method === "POST") return receiveLocation(request, env);
    if (path === "/check") return json(await runCheck(env, { force: url.searchParams.has("force") }));
    if (path === "/test") {
      try {
        const type = url.searchParams.get("type") || "push";
        const a = await sampleAlert(env, type);
        const res = await notify(env, { title: `TEST — ${a.title}`, body: a.body, priority: a.priority, click: await calendarLink(env, { ...a, title: `TEST — ${a.title}` }, null) });
        return json({ ok: true, type, sent: res, title: a.title, body: a.body, priority: a.priority });
      } catch (e) {
        return json({ ok: false, error: String(e.message || e), pushoverConfigured: !!(env.PUSHOVER_TOKEN && env.PUSHOVER_USER) });
      }
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env, {}));
  },
};

// ---------------------------------------------------------------- auth

function authorised(request, url, env) {
  const want = (env.TOKEN || "").trim();
  if (!want) return false;
  const ok = (got) => typeof got === "string" && got.trim() === want;
  if (ok(url.searchParams.get("token"))) return true;
  const h = request.headers.get("authorization") || "";
  if (h.startsWith("Bearer ") && ok(h.slice(7))) return true;
  if (h.startsWith("Basic ")) {
    // OwnTracks HTTP mode uses basic auth: any username, password = token
    try {
      const pass = atob(h.slice(6)).split(":").slice(1).join(":");
      if (ok(pass)) return true;
    } catch {}
  }
  return false;
}

// Describes what token arrived (length, route, first/last char) vs. the secret — for debugging only.
function tokenShape(request, url, env) {
  const want = (env.TOKEN || "").trim();
  const h = request.headers.get("authorization") || "";
  let got = null, via = "none";
  if (url.searchParams.has("token")) { got = url.searchParams.get("token"); via = "query"; }
  else if (h.startsWith("Bearer ")) { got = h.slice(7); via = "bearer"; }
  else if (h.startsWith("Basic ")) { try { got = atob(h.slice(6)).split(":").slice(1).join(":"); via = "basic"; } catch {} }
  if (got == null) return `no token sent; secret is ${want.length} chars`;
  const t = got.trim();
  const shape = (x) => `${x.length} chars, starts '${x[0] || ""}' ends '${x[x.length - 1] || ""}'`;
  return `got ${shape(t)} via ${via}${got !== t ? " (had whitespace)" : ""}; secret ${shape(want)}`;
}

// ---------------------------------------------------------------- location in

async function receiveLocation(request, env) {
  let body = {};
  const ct = request.headers.get("content-type") || "";
  try {
    if (ct.includes("json")) body = await request.json();
    else if (ct.includes("form")) body = Object.fromEntries(await request.formData());
    else body = JSON.parse(await request.text() || "{}");
  } catch {
    await logPost(env, request, 400, "unparseable body");
    return new Response("bad body", { status: 400 });
  }
  // OwnTracks sends {_type:"location", lat, lon, tst, acc}. Ignore its other message types.
  if (body._type && body._type !== "location") {
    await logPost(env, request, 200, `ignored _type=${body._type}`);
    return json([]);
  }

  const lat = Number(body.lat ?? body.latitude);
  const lon = Number(body.lon ?? body.lng ?? body.longitude);
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    await logPost(env, request, 400, "no lat/lon in body: " + JSON.stringify(body).slice(0, 120));
    return new Response("need lat/lon", { status: 400 });
  }
  await logPost(env, request, 200, body._type ? "owntracks location accepted" : "manual location accepted");
  const prev = await env.WX.get("loc", "json");
  const loc = {
    lat: +lat.toFixed(4),
    lon: +lon.toFixed(4),
    acc: body.acc ? Number(body.acc) : undefined,
    ts: new Date().toISOString(),
    source: body._type ? "owntracks" : (body.source || "manual"),
  };
  await env.WX.put("loc", JSON.stringify(loc));

  // Moved more than ~15 km? Re-check straight away so you're not waiting an hour.
  if (!prev || distKm(prev, loc) > 15) {
    await env.WX.delete("place");
    await runCheck(env, {});
  }
  // OwnTracks expects a JSON array back.
  return json(body._type ? [] : { ok: true, loc });
}

// No location for STALE_HOURS → one push a day until it's fixed. OwnTracks goes quiet after
// reboots/updates and the app would otherwise keep checking an old spot without saying so.
async function staleLocationWatchdog(env, loc) {
  const staleH = +env.STALE_HOURS || 48;
  const ageH = (Date.now() - Date.parse(loc.ts)) / 3600e3;
  if (!(ageH >= staleH)) return;
  const nagged = await env.WX.get("stale-nag", "json");
  if (nagged && Date.now() - nagged.at < 24 * 3600e3) return;
  try {
    await notify(env, {
      title: `Location stale — ${Math.round(ageH / 24)} day${ageH >= 48 ? "s" : ""} old`,
      body: `Last position ${fmtT(loc.ts)} (${loc.source}). Alerts are for that spot, not where you are. Open OwnTracks and publish, or tap I'm here.`,
      priority: 3,
    });
    await env.WX.put("stale-nag", JSON.stringify({ at: Date.now() }));
  } catch {}
}

async function logPost(env, request, status, note) {
  try {
    const log = (await env.WX.get("posts", "json")) || [];
    log.unshift({ at: new Date().toISOString(), status, note, ua: (request.headers.get("user-agent") || "").slice(0, 60), ct: request.headers.get("content-type") || "" });
    await env.WX.put("posts", JSON.stringify(log.slice(0, 10)));
  } catch {}
}

function distKm(a, b) {
  const R = 6371, d = Math.PI / 180;
  const x = (b.lon - a.lon) * d * Math.cos(((a.lat + b.lat) / 2) * d);
  const y = (b.lat - a.lat) * d;
  return Math.sqrt(x * x + y * y) * R;
}

// ---------------------------------------------------------------- the check

async function runCheck(env, { force }) {
  const loc = await env.WX.get("loc", "json");
  if (!loc) return { ok: false, reason: "no location yet" };
  await staleLocationWatchdog(env, loc);

  const place = await resolvePlace(env, loc);
  const [official, forecast] = await Promise.all([
    meteoalarm(place).catch((e) => ({ error: String(e), alerts: [] })),
    openMeteo(env, loc).catch((e) => ({ error: String(e), alerts: [] })),
  ]);

  const sent = (await env.WX.get("sent", "json")) || {};
  const now = Date.now();
  // Drop expired dedupe entries
  for (const k of Object.keys(sent)) if (sent[k].until < now) delete sent[k];

  const pushed = [], pushErrors = [];
  for (const a of [...official.alerts, ...forecast.alerts]) {
    const prev = sent[a.id];
    const escalated = prev && a.level > prev.level;
    if (force || !prev || escalated) {
      try {
        await notify(env, {
          title: a.title,
          body: a.body + (place.label ? `\n📍 ${place.label}` : ""),
          priority: a.priority,
          click: await calendarLink(env, a, place),
        });
        sent[a.id] = { level: a.level, until: a.until || now + 12 * 3600e3 };
        pushed.push(a.id);
      } catch (e) {
        pushErrors.push(`${a.id}: ${e.message}`); // not marked sent → retried next run
      }
    }
  }
  await env.WX.put("sent", JSON.stringify(sent));

  const result = {
    ok: true,
    checked: new Date(now).toISOString(),
    loc,
    place,
    official: { feed: official.feed, matched: official.alerts.length, total: official.total, note: official.note, error: official.error || (place.country ? undefined : "no country: " + place.error) },
    forecast: { summary: forecast.summary, alerts: forecast.alerts.map((a) => a.id), error: forecast.error },
    pushed,
    pushErrors: pushErrors.length ? pushErrors : undefined,
  };
  await env.WX.put("last", JSON.stringify(result));
  return result;
}

// ---------------------------------------------------------------- where am I (country + region names)

async function resolvePlace(env, loc) {
  const cached = await env.WX.get("place", "json");
  if (cached && cached.lat === loc.lat && cached.lon === loc.lon && cached.country) return cached;

  const errors = [];
  let place = null;
  try { place = await geocodeBigDataCloud(loc); } catch (e) { errors.push("bdc: " + e.message); }
  if (!place?.country) {
    try { place = await geocodeNominatim(loc); } catch (e) { errors.push("osm: " + e.message); }
  }
  if (!place?.country) {
    // Don't cache a failure; next run retries. Return what we have so the forecast part still runs.
    return { lat: loc.lat, lon: loc.lon, country: null, label: "", names: [], error: errors.join(" | ") || "no country from geocoders" };
  }
  await env.WX.put("place", JSON.stringify(place), { expirationTtl: 7 * 86400 });
  return place;
}

async function geocodeBigDataCloud(loc) {
  const r = await fetch(
    `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${loc.lat}&longitude=${loc.lon}&localityLanguage=en`,
    { headers: { "user-agent": "van-weather/1.0" } }
  );
  if (!r.ok) throw new Error(`${r.status}`);
  const g = await r.json();
  if (!g.countryCode) throw new Error("no countryCode");
  // Collect every administrative name we can — Meteoalarm areas are named
  // differently per country (county, département, Landkreis, region...).
  const names = new Set();
  for (const a of g.localityInfo?.administrative || []) if (a.name) names.add(a.name);
  for (const k of ["principalSubdivision", "locality", "city"]) if (g[k]) names.add(g[k]);
  return {
    lat: loc.lat, lon: loc.lon,
    country: g.countryCode, countryName: g.countryName || null,
    label: [g.locality || g.city, g.principalSubdivision, g.countryCode].filter(Boolean).join(", "),
    names: [...names], source: "bigdatacloud",
  };
}

async function geocodeNominatim(loc) {
  const r = await fetch(
    `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${loc.lat}&lon=${loc.lon}&zoom=10&accept-language=en`,
    { headers: { "user-agent": "van-weather/1.0 (+https://github.com/sirganya/van-weather)" } }
  );
  if (!r.ok) throw new Error(`${r.status}`);
  const g = await r.json();
  const a = g.address || {};
  if (!a.country_code) throw new Error("no country_code");
  const names = new Set();
  for (const k of ["county", "state_district", "state", "region", "province", "municipality", "city", "town", "village"]) if (a[k]) names.add(a[k]);
  return {
    lat: loc.lat, lon: loc.lon,
    country: a.country_code.toUpperCase(), countryName: a.country || null,
    label: [a.town || a.village || a.city || a.municipality, a.county || a.state, a.country_code.toUpperCase()].filter(Boolean).join(", "),
    names: [...names], source: "nominatim",
  };
}

// ---------------------------------------------------------------- Meteoalarm

// ISO country code → Meteoalarm feed slug
const FEEDS = {
  AT: "austria", BE: "belgium", BA: "bosnia-herzegovina", BG: "bulgaria", HR: "croatia", CY: "cyprus",
  CZ: "czechia", DK: "denmark", EE: "estonia", FI: "finland", FR: "france", DE: "germany", GR: "greece",
  HU: "hungary", IS: "iceland", IE: "ireland", IL: "israel", IT: "italy", LV: "latvia", LT: "lithuania",
  LU: "luxembourg", MT: "malta", MD: "moldova", ME: "montenegro", NL: "netherlands", MK: "republic-of-north-macedonia",
  NO: "norway", PL: "poland", PT: "portugal", RO: "romania", RS: "serbia", SK: "slovakia", SI: "slovenia",
  ES: "spain", SE: "sweden", CH: "switzerland", UA: "ukraine", GB: "united-kingdom", AD: "andorra",
};

const SEVERITY = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1 };
const COLOUR = { 4: "RED", 3: "ORANGE", 2: "YELLOW", 1: "green" };

async function meteoalarm(place) {
  const slug = FEEDS[place.country];
  if (!slug) return { feed: null, total: 0, alerts: [] };
  const errors = [];
  // 1. Legacy Atom feed
  const atomUrl = `https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-${slug}`;
  try {
    const r = await fetch(atomUrl, { headers: { "user-agent": "van-weather/1.0 (+https://github.com/sirganya/van-weather)", accept: "application/atom+xml, application/xml, text/xml, */*" } });
    if (!r.ok) throw new Error(`atom ${r.status} ${r.headers.get("content-type") || ""}: ${(await r.text()).replace(/\s+/g, " ").slice(0, 160)}`);
    const xml = await r.text();
    const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
    return { feed: atomUrl, total: entries.length, alerts: matchAtom(entries, place) };
  } catch (e) { errors.push(String(e.message || e)); }
  // 2. JSON API
  const apiUrl = `https://feeds.meteoalarm.org/api/v1/warnings/feeds-${slug}`;
  try {
    const r = await fetch(apiUrl, { headers: { "user-agent": "van-weather/1.0 (+https://github.com/sirganya/van-weather)", accept: "application/json" } });
    if (!r.ok) throw new Error(`api ${r.status} ${r.headers.get("content-type") || ""}: ${(await r.text()).replace(/\s+/g, " ").slice(0, 160)}`);
    const j = await r.json();
    const warnings = j.warnings || j.alerts || (Array.isArray(j) ? j : []);
    return { feed: apiUrl, total: warnings.length, alerts: matchJson(warnings, place), note: errors[0] };
  } catch (e) { errors.push(String(e.message || e)); }
  throw new Error("meteoalarm: " + errors.join(" | "));
}

function matchAtom(entries, place) {
  const mine = norm(place.names);
  const now = Date.now();
  const alerts = [];
  for (const e of entries) {
    const tag = (t) => (e.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1]?.trim();
    const area = tag("cap:areaDesc") || "";
    const status = tag("cap:status");
    const msgType = tag("cap:msgType");
    if (status && status !== "Actual") continue;
    if (msgType === "Cancel") continue;
    const expires = Date.parse(tag("cap:expires") || "");
    if (expires && expires < now) continue;
    const a = norm([area]);
    if (!a.some((x) => mine.some((y) => x === y || x.includes(y) || y.includes(x)))) continue;
    const sev = tag("cap:severity") || "Minor";
    const level = SEVERITY[sev] || 1;
    if (level < 2) continue;
    const event = tag("cap:event") || tag("title") || "Weather warning";
    const onset = tag("cap:onset") || tag("cap:effective");
    const link = (e.match(/<link[^>]*href="([^"]+)"/) || [])[1];
    const id = "ma:" + (tag("id") || tag("cap:identifier") || `${event}:${area}:${onset}`);
    alerts.push(officialAlert({ id, level, event, area, onset, expires: tag("cap:expires"), expiresMs: expires, description: tag("cap:description") || tag("summary") || "", link }));
  }
  return alerts;
}

// Meteoalarm JSON API: [{ alert: { identifier, status, msgType, info: [{ language, event, severity, onset, expires, description, area: [{ areaDesc }] }] }, uuid }]
function matchJson(warnings, place) {
  const mine = norm(place.names);
  const now = Date.now();
  const alerts = [];
  for (const w of warnings) {
    const alert = w.alert || w;
    if (alert.status && alert.status !== "Actual") continue;
    if (alert.msgType === "Cancel") continue;
    const infos = Array.isArray(alert.info) ? alert.info : [alert.info].filter(Boolean);
    const info = infos.find((i) => /^en/i.test(i.language || "")) || infos[0];
    if (!info) continue;
    const expiresMs = Date.parse(info.expires || "");
    if (expiresMs && expiresMs < now) continue;
    const areas = (Array.isArray(info.area) ? info.area : [info.area]).filter(Boolean).map((a) => a.areaDesc || "");
    const hit = areas.find((area) => norm([area]).some((x) => mine.some((y) => x === y || x.includes(y) || y.includes(x))));
    if (!hit) continue;
    const level = SEVERITY[info.severity] || 1;
    if (level < 2) continue;
    const id = "ma:" + (alert.identifier || w.uuid || `${info.event}:${hit}:${info.onset}`);
    alerts.push(officialAlert({ id, level, event: info.event || "Weather warning", area: hit, onset: info.onset || info.effective, expires: info.expires, expiresMs, description: info.description || "", link: info.web }));
  }
  return alerts;
}

function officialAlert({ id, level, event, area, onset, expires, expiresMs, description, link }) {
  return {
    id,
    level,
    priority: level >= 3 ? 5 : 4,
    title: `${COLOUR[level]} ${event} — ${area}`,
    body: `${fmtRange(onset, expires)}\n${description.replace(/<[^>]+>/g, "").slice(0, 400)}${link ? `\n${link}` : ""}`.trim(),
    link,
    start: isNaN(Date.parse(onset)) ? undefined : new Date(onset).toISOString(),
    end: expiresMs ? new Date(expiresMs).toISOString() : undefined,
    until: expiresMs || undefined,
  };
}

function norm(list) {
  return list
    .filter(Boolean)
    .map((s) =>
      s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\b(county|co\.?|departement|department|province|region|district|kreis|landkreis|canton|comarca|provincia|comune)\b/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
    )
    .filter((s) => s.length > 2);
}

function fmtRange(a, b) {
  const f = (s) => {
    const d = new Date(s);
    return isNaN(d) ? "" : d.toLocaleString("en-IE", { weekday: "short", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" });
  };
  const x = f(a), y = f(b);
  return x && y ? `${x} → ${y}` : x || y || "";
}

// ---------------------------------------------------------------- Open-Meteo thresholds

async function openMeteo(env, loc) {
  const hours = +env.FORECAST_HOURS || 36;
  const u = new URL("https://api.open-meteo.com/v1/forecast");
  u.searchParams.set("latitude", loc.lat);
  u.searchParams.set("longitude", loc.lon);
  u.searchParams.set("hourly", "wind_gusts_10m,wind_direction_10m,temperature_2m,precipitation");
  u.searchParams.set("forecast_hours", hours);
  u.searchParams.set("wind_speed_unit", "kmh");
  u.searchParams.set("timezone", "auto");
  const r = await fetch(u);
  if (!r.ok) throw new Error(`open-meteo ${r.status}`);
  const d = await r.json();
  const h = d.hourly;
  const temps = h.temperature_2m, rain = h.precipitation, times = h.time;
  // Open-Meteo returns local times; convert to UTC for calendar entries.
  const off = (d.utc_offset_seconds || 0) * 1000;
  const utc = (i) => new Date(Date.parse(times[Math.min(i, times.length - 1)] + ":00Z") - off).toISOString();
  const utcEnd = (i) => (i < times.length ? utc(i) : new Date(Date.parse(times[times.length - 1] + ":00Z") - off + 3600e3).toISOString());

  const minT = Math.min(...temps), iT = temps.indexOf(minT);
  const rain24 = rain.slice(0, 24).reduce((s, x) => s + (x || 0), 0);
  const today = times[0].slice(0, 10);

  const alerts = [];
  const gustWarn = +env.GUST_WARN_KMH || 70, gustSevere = +env.GUST_SEVERE_KMH || 90;
  const wind = windOutlook(h, { warn: gustWarn, severe: gustSevere });
  if (wind.alert) {
    alerts.push({
      id: `fc:gust:${today}`,
      level: wind.severe ? 2 : 1,
      priority: wind.severe ? 5 : 4,
      title: wind.title,
      body: wind.body,
      start: utc(wind.windows[0].from),
      end: utcEnd(wind.windows[0].to + 1),
    });
  }
  // Grey tank (external, heated): more sensitive. Heads-up when the spell first appears in the
  // forecast, then an emergency "heater on" when it's within GREY_LEAD_HOURS.
  const grey = coldSpell(temps, times, {
    cold: env.GREY_FREEZE_C === undefined ? 0 : +env.GREY_FREEZE_C,
    hours: +env.GREY_FREEZE_HOURS || 2,
    hard: env.GREY_HARD_C === undefined ? -2 : +env.GREY_HARD_C,
  });
  if (grey) {
    const lead = +env.GREY_LEAD_HOURS || 3;
    const startDay = times[grey.start].slice(0, 10);
    const onBy = grey.start > 0 ? fmtT(times[Math.max(0, grey.start - 1)]) : "now";
    alerts.push({
      id: `fc:grey:${startDay}`,
      level: grey.min <= -5 ? 2 : 1,
      priority: 4,
      title: `GREY TANK — heater on by ${onBy}`,
      body: grey.body,
      start: utc(Math.max(0, grey.start - 1)),
      end: utcEnd(grey.end + 1),
    });
    if (grey.start <= lead) {
      alerts.push({
        id: `fc:grey:${startDay}:now`,
        level: 1,
        priority: 5,
        title: grey.start === 0 ? "GREY TANK HEATER ON — freezing now" : `GREY TANK HEATER ON — freezing in ${grey.start}h`,
        body: grey.body,
        start: utc(grey.start),
        end: utcEnd(grey.end + 1),
      });
    }
  }
  // Fresh tank (inboard): a sustained spell at or below TANK_FREEZE_C, or any hour at or below TANK_HARD_C.
  const tank = coldSpell(temps, times, {
    cold: env.TANK_FREEZE_C === undefined ? -2 : +env.TANK_FREEZE_C,
    hours: +env.TANK_FREEZE_HOURS || 4,
    hard: env.TANK_HARD_C === undefined ? -5 : +env.TANK_HARD_C,
  });
  if (tank) {
    alerts.push({
      id: `fc:tank:${times[tank.start].slice(0, 10)}`,
      level: tank.min <= -8 ? 3 : tank.min <= -5 ? 2 : 1,
      priority: 4,
      title: `FRESH TANK FREEZE RISK — down to ${tank.min.toFixed(1)}°C`,
      body: tank.body,
      start: utc(tank.start),
      end: utcEnd(tank.end + 1),
    });
  }
  const frostC = +env.FROST_C || 0;
  if (minT <= frostC && !tank && !grey) {
    alerts.push({
      id: `fc:frost:${today}`,
      level: minT <= -5 ? 2 : 1,
      priority: 3,
      title: `Frost — down to ${minT.toFixed(1)}°C`,
      body: `From ${fmtT(times[temps.findIndex((t) => t <= frostC)])}${frostEnd(temps, times, frostC)}.`,
      start: utc(temps.findIndex((t) => t <= frostC)),
      end: utcEnd(frostEndIndex(temps, frostC)),
    });
  }
  // Serious rain only: a big 24h total, or a torrential hour. Ordinary wet days don't alert.
  const maxHr = Math.max(...rain.slice(0, 24)), iHr = rain.indexOf(maxHr);
  const rainTotal = +env.RAIN_24H_MM || 40, rainHourly = +env.RAIN_HOURLY_MM || 10;
  if (rain24 >= rainTotal || maxHr >= rainHourly) {
    const torrential = maxHr >= rainHourly;
    alerts.push({
      id: `fc:rain:${today}`,
      level: rain24 >= 1.5 * rainTotal || maxHr >= 2 * rainHourly ? 2 : 1,
      priority: 3,
      title: torrential ? `Torrential rain — ${Math.round(maxHr)} mm/h` : `Heavy rain — ${Math.round(rain24)} mm in 24h`,
      body: torrential ? `Heaviest ${fmtT(times[iHr])}; ${Math.round(rain24)} mm over 24h.` : `Starts ${fmtT(times[Math.max(0, rain.findIndex((x) => x >= 1))])}.`,
      start: utc(torrential ? iHr : Math.max(0, rain.findIndex((x) => x >= 1))),
      end: utcEnd(torrential ? iHr + 1 : 24),
    });
  }
  return {
    summary: { maxGustKmh: wind.maxGust, peak: wind.peakAt, minTempC: +minT.toFixed(1), rainMm: +rain24.toFixed(1), hours },
    wind,
    alerts,
  };
}

// Finds the first cold spell: at or below `cold` for at least `hours` consecutive hours, or any hour at or below `hard`.
function coldSpell(temps, times, { cold, hours, hard }) {
  const n = temps.length;
  let i = 0;
  while (i < n) {
    if (temps[i] > cold) { i++; continue; }
    let j = i;
    while (j + 1 < n && temps[j + 1] <= cold) j++;
    const len = j - i + 1;
    const min = Math.min(...temps.slice(i, j + 1));
    if (len >= hours || min <= hard) {
      let k = j + 1, extra = 0;
      while (k < n) { if (temps[k] <= cold) { extra++; while (k + 1 < n && temps[k + 1] <= cold) k++; } k++; }
      const lines = [
        `Below ${cold}°C from ${fmtT(times[i])} ${j + 1 < n ? `until ${fmtT(times[j + 1])}` : "beyond the forecast"} (${len}h)`,
        `Coldest ${min.toFixed(1)}°C ${fmtT(times[temps.indexOf(min)])}`,
      ];
      if (extra) lines.push(`${extra} more cold spell${extra > 1 ? "s" : ""} later in the forecast`);
      return { start: i, end: j, min, len, body: lines.join("\n") };
    }
    i = j + 1;
  }
  return null;
}

// index of the first hour after the first frost spell (or length if it runs to the end)
function frostEndIndex(temps, frostC) {
  const i = temps.findIndex((t) => t <= frostC);
  if (i < 0) return temps.length;
  let j = i;
  while (j + 1 < temps.length && temps[j + 1] <= frostC) j++;
  return j + 1;
}

// " until Mon 09:00" if the forecast shows the thaw, else ""
function frostEnd(temps, times, frostC) {
  const i = temps.findIndex((t) => t <= frostC);
  if (i < 0) return "";
  let j = i;
  while (j + 1 < temps.length && temps[j + 1] <= frostC) j++;
  return j + 1 < temps.length ? ` until ${fmtT(times[j + 1])}` : "";
}

// ---------------------------------------------------------------- wind: direction, duration, swing

const POINTS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compass = (deg) => POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
const fmtT = (iso) => new Date(iso).toLocaleString("en-IE", { weekday: "short", hour: "2-digit", minute: "2-digit" });
const fmtH = (iso) => new Date(iso).toLocaleString("en-IE", { hour: "2-digit", minute: "2-digit" });
// signed angular difference b - a in (-180, 180]
const angDiff = (a, b) => ((b - a + 540) % 360) - 180;

// Builds the wind alert text from Open-Meteo hourly arrays.
// Reports: peak gust and when, the window(s) of strong wind, the direction at onset,
// and every meaningful swing (≥ 30°) with the time it happens — i.e. when to turn the van.
function windOutlook(h, { warn, severe }) {
  const times = h.time, gusts = h.wind_gusts_10m, dirs = h.wind_direction_10m;
  const n = times.length;
  const maxGust = Math.round(Math.max(...gusts)), iPeak = gusts.indexOf(Math.max(...gusts));
  const out = { maxGust, peakAt: fmtT(times[iPeak]), peakDir: compass(dirs[iPeak]), alert: maxGust >= warn, severe: maxGust >= severe, windows: [] };

  // Strong-wind windows: consecutive hours with gusts ≥ warn (bridge single-hour lulls).
  let i = 0;
  while (i < n) {
    if (gusts[i] < warn) { i++; continue; }
    let j = i;
    while (j + 1 < n && (gusts[j + 1] >= warn || (j + 2 < n && gusts[j + 2] >= warn))) j++;
    out.windows.push({ from: i, to: j }); // inclusive hour indices
    i = j + 1;
  }

  // Direction track across the whole forecast (so we also see a swing coming before the wind picks up).
  // Walk hourly; emit a change whenever the direction has moved ≥ 30° from the last emitted direction.
  const track = [{ i: 0, deg: dirs[0] }];
  for (let k = 1; k < n; k++) {
    const last = track[track.length - 1];
    if (Math.abs(angDiff(last.deg, dirs[k])) >= 30) track.push({ i: k, deg: dirs[k] });
  }

  if (!out.alert) {
    out.title = `Wind outlook — gusts to ${maxGust} km/h`;
  } else {
    out.title = `${out.severe ? "SEVERE WIND" : "Wind"} — gusts to ${maxGust} km/h from ${out.peakDir}`;
  }

  const lines = [];
  lines.push(`Peak ${maxGust} km/h ${fmtT(times[iPeak])} from ${out.peakDir} (${Math.round(dirs[iPeak])}°)`);

  if (out.windows.length) {
    for (const w of out.windows) {
      const dur = w.to - w.from + 1;
      const wmax = Math.round(Math.max(...gusts.slice(w.from, w.to + 1)));
      lines.push(`Strong ${fmtT(times[w.from])} → ${w.to + 1 < n ? fmtT(times[w.to + 1]) : "end of forecast"} (${dur}h, to ${wmax} km/h)`);
    }
  }

  // Swings
  const swings = track.slice(1);
  if (!swings.length) {
    lines.push(`Direction steady from ${compass(dirs[0])} — no swing expected`);
  } else {
    const parts = swings.map((t, k) => {
      const prev = k === 0 ? track[0] : swings[k - 1];
      const d = angDiff(prev.deg, t.deg);
      const how = d > 0 ? "veers" : "backs";
      return `${fmtT(times[t.i])} ${how} to ${compass(t.deg)} (${Math.round(t.deg)}°)`;
    });
    lines.push(`Swing: ${parts.join("; ")}`);
    const total = angDiff(dirs[0], dirs[n - 1]);
    lines.push(`Overall ${Math.abs(Math.round(total))}° ${total > 0 ? "clockwise" : "anticlockwise"} by ${fmtT(times[n - 1])}`);
  }

  out.body = lines.join("\n");
  return out;
}

// ---------------------------------------------------------------- calendar (.ics) for an alert

// Stores the alert and returns a link to an .ics file for it; iOS opens it with "Add to Calendar".
async function calendarLink(env, a, place) {
  if (!env.BASE_URL || !a.start) return a.link;
  const id = randomId();
  const ev = { title: a.title, body: a.body, start: a.start, end: a.end || new Date(Date.parse(a.start) + 3600e3).toISOString(), location: place?.label || "" };
  await env.WX.put(`ics:${id}`, JSON.stringify(ev), { expirationTtl: 14 * 86400 });
  return `${env.BASE_URL.replace(/\/$/, "")}/ics/${id}.ics`;
}

function randomId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function serveIcs(env, id) {
  const ev = await env.WX.get(`ics:${id}`, "json");
  if (!ev) return new Response("expired", { status: 404 });
  const stamp = (iso) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (t) => String(t).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//van-weather//EN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${id}@van-weather`,
    `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(ev.start)}`,
    `DTEND:${stamp(ev.end)}`,
    `SUMMARY:${esc(ev.title)}`,
    `DESCRIPTION:${esc(ev.body)}`,
    ev.location ? `LOCATION:${esc(ev.location)}` : null,
    "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(ev.title)}`, "TRIGGER:-PT1H", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean);
  // fold long lines per RFC 5545
  const folded = lines.flatMap((l) => { const out = []; while (l.length > 73) { out.push(l.slice(0, 73)); l = " " + l.slice(73); } out.push(l); return out; });
  return new Response(folded.join("\r\n") + "\r\n", {
    headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": `inline; filename="van-weather.ics"`, "cache-control": "no-store" },
  });
}

// ---------------------------------------------------------------- sample alerts for the test buttons
// Each one goes through the same formatting code as a real alert, with realistic sample data,
// and at the priority the real alert would use — so a wind test will nag until acknowledged.

async function sampleAlert(env, type) {
  const loc = await env.WX.get("loc", "json");
  const place = loc ? await resolvePlace(env, loc) : { label: "Westport, County Mayo, IE", names: ["Mayo"] };
  const tag = place.label ? `\n📍 ${place.label}` : "";
  const start = new Date(); start.setMinutes(0, 0, 0);
  const times = Array.from({ length: 36 }, (_, i) => new Date(start.getTime() + i * 3600e3).toISOString().slice(0, 16));
  const at = (i) => new Date(start.getTime() + i * 3600e3).toISOString();

  if (type === "wind") {
    const h = {
      time: times,
      wind_gusts_10m: times.map((_, i) => (i >= 6 && i <= 14 ? (i === 9 ? 104 : 78) : 45)),
      wind_speed_10m: times.map((_, i) => (i >= 6 && i <= 14 ? 60 : 28)),
      wind_direction_10m: times.map((_, i) => (i < 9 ? 215 : i < 12 ? 260 : 305)),
    };
    const w = windOutlook(h, { warn: +env.GUST_WARN_KMH || 70, severe: +env.GUST_SEVERE_KMH || 90 });
    return { title: w.title, body: w.body + tag, priority: 5, start: at(6), end: at(15) };
  }
  if (type === "grey") {
    return { title: `GREY TANK — heater on by ${fmtT(times[22])}`, body: `Below 0°C from ${fmtT(times[23])} until ${fmtT(times[33])} (10h)\nColdest -3.1°C ${fmtT(times[29])}${tag}`, priority: 4, start: at(22), end: at(34) };
  }
  if (type === "greynow") {
    return { title: "GREY TANK HEATER ON — freezing in 2h", body: `Below 0°C from ${fmtT(times[2])} until ${fmtT(times[12])} (10h)\nColdest -3.1°C ${fmtT(times[8])}${tag}`, priority: 5, start: at(2), end: at(13) };
  }
  if (type === "tank") {
    return { title: "FRESH TANK FREEZE RISK — down to -4.6°C", body: `Below -2°C from ${fmtT(times[15])} until ${fmtT(times[23])} (8h)\nColdest -4.6°C ${fmtT(times[20])}\n1 more cold spell later in the forecast${tag}`, priority: 4, start: at(15), end: at(24) };
  }
  if (type === "frost") {
    return { title: "Frost — down to -2.4°C", body: `From ${fmtT(times[17])} until ${fmtT(times[23])}.${tag}`, priority: 3, start: at(17), end: at(23) };
  }
  if (type === "rain") {
    return { title: "Heavy rain — 42 mm in 24h", body: `Starts ${fmtT(times[5])}.${tag}`, priority: 3, start: at(5), end: at(29) };
  }
  if (type === "official") {
    const area = (place.names?.find((n) => !/ireland|connacht|munster|leinster|ulster/i.test(n)) || "Mayo").replace(/^County /, "");
    return {
      title: `ORANGE Wind — ${area}`,
      body: `${fmtRange(times[6] + ":00", times[18] + ":00")}\nSouthwest winds veering westerly will reach mean speeds of 65 to 80 km/h with gusts of 110 to 130 km/h.${tag}`,
      priority: 5,
      link: "https://www.meteoalarm.org",
      start: at(6), end: at(18),
    };
  }
  return { title: "van-weather", body: "Push is working.", priority: 3 };
}

// ---------------------------------------------------------------- push

// `priority` uses a 1–5 scale throughout: 5 = emergency, 4 = high, 3 = normal.
async function notify(env, { title, body, priority = 3, click }) {
  if (!env.PUSHOVER_TOKEN || !env.PUSHOVER_USER) throw new Error("PUSHOVER_TOKEN and PUSHOVER_USER secrets must be set on the Worker");
  return pushover(env, { title, body, priority, click });
}

async function pushover(env, { title, body, priority, click }) {
  // Pushover priorities: 2 emergency (repeats until acknowledged), 1 high (bypasses quiet hours), 0 normal.
  const p = priority >= 5 ? 2 : priority >= 4 ? 1 : 0;
  const form = new URLSearchParams({
    token: env.PUSHOVER_TOKEN.trim(),
    user: env.PUSHOVER_USER.trim(),
    title,
    message: body.slice(0, 1024),
    priority: String(p),
    sound: p === 2 ? "siren" : p === 1 ? "alien" : "pushover",
  });
  if (p === 2) { form.set("retry", "300"); form.set("expire", "3600"); } // nag every 5 min for up to an hour
  if (click) { form.set("url", click); form.set("url_title", /\.ics$/.test(click) ? "Add to calendar" : "Open warning"); }
  if (env.PUSHOVER_DEVICE) form.set("device", env.PUSHOVER_DEVICE);
  const r = await fetch("https://api.pushover.net/1/messages.json", { method: "POST", body: form });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.status !== 1) throw new Error(`pushover ${r.status}: ${(j.errors || []).join(", ") || "unknown error"}`);
  return { service: "pushover", request: j.request, priority: p };
}

// ---------------------------------------------------------------- status + manual page

async function status(env) {
  const [loc, last, place, posts] = await Promise.all([
    env.WX.get("loc", "json"),
    env.WX.get("last", "json"),
    env.WX.get("place", "json"),
    env.WX.get("posts", "json"),
  ]);
  return { loc, place, recentPosts: posts || [], last };
}

function json(x) {
  return new Response(JSON.stringify(x, null, 2), { headers: { "content-type": "application/json" } });
}

function page() {
  return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
}

const HTML = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>van-weather</title>
<style>
  body{font:17px/1.4 -apple-system,system-ui,sans-serif;margin:0;padding:24px;max-width:480px;background:#111;color:#eee}
  h1{font-size:22px;margin:0 0 16px}
  button{width:100%;padding:18px;font-size:20px;border:0;border-radius:12px;background:#2d7ef7;color:#fff;margin:8px 0}
  button.sec{background:#333}
  .row{display:flex;gap:6px;flex-wrap:wrap}.row button{flex:1;min-width:80px;padding:12px;font-size:16px}
  input{width:100%;padding:12px;font-size:16px;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#eee;box-sizing:border-box}
  pre{background:#1a1a1a;padding:12px;border-radius:8px;white-space:pre-wrap;font-size:13px;overflow:auto}
  .ok{color:#6c6}.err{color:#f66}
  .tokrow{display:flex;align-items:center;gap:8px}.tokrow input{flex:1}#tokstate{width:24px;text-align:center}
</style>
<h1>🚐 van-weather</h1>
<div class="tokrow"><input id="tok" placeholder="token" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" inputmode="text"><span id="tokstate"></span></div>
<button onclick="here()">📍 I'm here</button>
<button class="sec" onclick="check()">Check now</button>
<p style="margin:16px 0 4px;color:#999">Test alerts</p>
<div class="row">
<button class="sec" onclick="test('push')">Push</button>
<button class="sec" onclick="test('wind')">Wind</button>
<button class="sec" onclick="test('official')">Official</button>
<button class="sec" onclick="test('frost')">Frost</button>
<button class="sec" onclick="test('grey')">Grey tank</button>
<button class="sec" onclick="test('greynow')">Heater on</button>
<button class="sec" onclick="test('tank')">Fresh tank</button>
<button class="sec" onclick="test('rain')">Rain</button>
</div>
<div id="msg"></div>
<pre id="out">loading…</pre>
<script>
const tok=document.getElementById('tok'),out=document.getElementById('out'),msg=document.getElementById('msg'),st=document.getElementById('tokstate');
const q=new URLSearchParams(location.search);
if(q.get('token')){tok.value=q.get('token').trim();history.replaceState({}, '', '/')}else tok.value=localStorage.token||'';
const T=()=>tok.value.trim();
const auth=()=>({authorization:'Bearer '+T()});
const say=(t,c)=>msg.innerHTML='<p class="'+c+'">'+t+'</p>';
let t;tok.oninput=()=>{st.textContent='…';clearTimeout(t);t=setTimeout(refresh,500)};
tok.onblur=refresh;tok.onkeydown=e=>{if(e.key==='Enter'){tok.blur();refresh()}};
async function refresh(){
  if(!T()){st.textContent='';out.textContent='🔒 Enter the token to see status.';return}
  let r;try{r=await fetch('/status',{headers:auth()})}catch(e){st.textContent='⚠️';out.textContent='Network error: '+e.message;return}
  if(r.status===401){delete localStorage.token;st.textContent='✗';out.textContent='🔒 Wrong token ('+T().length+' chars sent).';return}
  if(!r.ok){st.textContent='⚠️';out.textContent='Server error '+r.status;return}
  localStorage.token=T();st.textContent='✓';
  out.textContent=JSON.stringify(await r.json(),null,2);
}
function here(){
  if(!tok.value)return say('Enter the token first','err');
  say('Getting GPS…','');
  navigator.geolocation.getCurrentPosition(async p=>{
    const r=await fetch('/loc',{method:'POST',headers:{'content-type':'application/json',...auth()},
      body:JSON.stringify({lat:p.coords.latitude,lon:p.coords.longitude,acc:p.coords.accuracy,source:'manual'})});
    say(r.ok?'Location saved':r.status===401?'Wrong token':'Failed: '+r.status,r.ok?'ok':'err');refresh();
  },e=>say('GPS error: '+e.message,'err'),{enableHighAccuracy:true,timeout:15000});
}
async function check(){say('Checking…','');const r=await fetch('/check?force=1',{headers:auth()});say(r.ok?'Done':r.status===401?'Wrong token':'Failed: '+r.status,r.ok?'ok':'err');refresh()}
async function test(type){say('Sending '+type+' test…','');const r=await fetch('/test?type='+type,{headers:auth()});if(r.status===401)return say('Wrong token','err');const j=await r.json();say(j.ok?'Test push sent:<br><b>'+j.title+'</b><br><small>'+j.body.split(String.fromCharCode(10)).join('<br>')+'</small>':'Push failed: '+j.error,j.ok?'ok':'err')}
refresh();
</script>`;
