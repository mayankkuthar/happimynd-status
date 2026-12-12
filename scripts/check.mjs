#!/usr/bin/env node
// Runs every 5 minutes on GitHub Actions: checks every service in services.json,
// updates the JSON files the status page reads, and opens/closes GitHub issues
// for outages. No dependencies (Node 20+).
//
// Usage: node scripts/check.mjs <dataDir>
// Env:   GITHUB_TOKEN + GITHUB_REPOSITORY  -> issue alerts (skipped when absent)
//        STATUS_TOKEN                      -> token for the server status endpoint

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";

const dataDir = process.argv[2] || "data";
const cfg = JSON.parse(await readFile(new URL("../services.json", import.meta.url), "utf8"));

const HISTORY_POINTS = 288; // 24 h of 5-minute checks
const DAILY_DAYS = 90;
const ALERT_AFTER = cfg.alertAfterFailures ?? 2;
const SLOW_MS = cfg.slowMs ?? 5000;
const SSL_WARN_DAYS = cfg.sslWarnDays ?? 14;
const SSL_ALERT_DAYS = cfg.sslAlertDays ?? 7;
const STATE_CODE = { down: 0, up: 1, degraded: 2, unknown: 3 };

const now = new Date();
const nowIso = now.toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(path.join(dataDir, name), "utf8"));
  } catch {
    return fallback;
  }
}

const prevStatus = await readJson("status.json", { services: [] });
const history = await readJson("history.json", {});
const daily = await readJson("daily.json", {});
let incidents = await readJson("incidents.json", []);
const alerts = await readJson("alerts.json", {});
const prevById = Object.fromEntries(prevStatus.services.map((s) => [s.id, s]));

// ---------------------------------------------------------------- checks

async function httpCheck(svc, headers = {}) {
  const timeoutSec = svc.timeoutSec ?? 15;
  const started = performance.now();
  try {
    const res = await fetch(svc.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutSec * 1000),
      headers: { "User-Agent": "HappiMynd-Uptime/1.0", "Cache-Control": "no-cache", ...headers },
    });
    const body = await res.text();
    const ms = Math.round(performance.now() - started);
    const [lo, hi] = svc.expectStatus ? [svc.expectStatus, svc.expectStatus] : [200, 399];
    if (res.status < lo || res.status > hi) return { ok: false, code: res.status, ms, detail: `HTTP ${res.status}`, body };
    if (svc.contains && !body.includes(svc.contains)) {
      return { ok: false, code: res.status, ms, detail: "Page loaded but expected content is missing", body };
    }
    return { ok: true, code: res.status, ms, detail: `HTTP ${res.status}`, body };
  } catch (e) {
    const ms = Math.round(performance.now() - started);
    const detail =
      e?.name === "TimeoutError" ? `No response within ${timeoutSec}s` : e?.cause?.code || e?.message || "Request failed";
    return { ok: false, code: null, ms, detail };
  }
}

// One retry after 5 s so a single dropped request doesn't count as a failure.
async function withRetry(fn) {
  const first = await fn();
  if (first.ok) return first;
  await sleep(5000);
  return fn();
}

function sslDaysLeft(host) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      resolve(cert?.valid_to ? Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000) : null);
    });
    sock.on("error", () => resolve(null));
    sock.on("timeout", () => {
      sock.destroy();
      resolve(null);
    });
  });
}

function stateOf(ok, ms, sslDays) {
  if (!ok) return "down";
  if (ms > SLOW_MS || (sslDays !== null && sslDays !== undefined && sslDays < SSL_WARN_DAYS)) return "degraded";
  return "up";
}

const hosts = [...new Set(cfg.services.filter((s) => s.url?.startsWith("https://")).map((s) => new URL(s.url).hostname))];
const sslByHost = Object.fromEntries(await Promise.all(hosts.map(async (h) => [h, await sslDaysLeft(h)])));

const results = []; // { svc, ok, state, code, ms, detail, sslDays, parent }

await Promise.all(
  cfg.services.map(async (svc) => {
    const sslDays = svc.url?.startsWith("https://") ? sslByHost[new URL(svc.url).hostname] : null;

    if (svc.type !== "server") {
      const r = await withRetry(() => httpCheck(svc));
      results.push({ svc, ...r, sslDays, state: stateOf(r.ok, r.ms, sslDays) });
      return;
    }

    // Server status endpoint: one result for the endpoint, one per reported check.
    const token = process.env[svc.tokenEnv || "STATUS_TOKEN"];
    if (!token) {
      results.push({ svc, ok: null, state: "unknown", code: null, ms: null, detail: "Status token not configured yet", sslDays });
      return;
    }
    const r = await withRetry(() => httpCheck(svc, { "X-Status-Token": token }));
    let report = null;
    try {
      report = r.code === 200 ? JSON.parse(r.body) : null;
    } catch {
      report = null;
    }
    const reachable = r.ok && Array.isArray(report?.checks);
    results.push({
      svc,
      ok: reachable,
      code: r.code,
      ms: r.ms,
      detail: reachable ? `${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks passing` : r.detail,
      sslDays,
      state: stateOf(reachable, r.ms, sslDays),
    });

    const children = reachable ? report.checks : (prevStatus.services.filter((s) => s.parent === svc.id));
    for (const c of children) {
      const id = reachable ? `${svc.id}-${c.id}` : c.id;
      results.push({
        svc: { id, name: c.name, group: svc.group },
        parent: svc.id,
        ok: reachable ? c.ok : null,
        code: null,
        ms: null,
        detail: reachable ? c.detail : "Unknown: status endpoint unreachable",
        sslDays: null,
        state: reachable ? (c.ok ? "up" : "down") : "unknown",
      });
    }
  })
);

// Keep services.json order, server children right after their endpoint.
const order = new Map(cfg.services.map((s, i) => [s.id, i]));
results.sort((a, b) => {
  const ka = order.get(a.parent ?? a.svc.id) ?? 999;
  const kb = order.get(b.parent ?? b.svc.id) ?? 999;
  if (ka !== kb) return ka - kb;
  return (a.parent ? 1 : 0) - (b.parent ? 1 : 0);
});

// ---------------------------------------------------------------- state, history, uptime

const istDate = new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const cutoff = new Date(now.getTime() - DAILY_DAYS * 86400000).toISOString().slice(0, 10);

const services = results.map((r) => {
  const prev = prevById[r.svc.id];
  const fails = r.state === "down" ? (prev?.fails ?? 0) + 1 : 0;
  const since = prev && prev.state === r.state ? prev.since : nowIso;

  (history[r.svc.id] ||= []).push([Math.floor(now.getTime() / 1000), STATE_CODE[r.state], r.ms]);
  history[r.svc.id] = history[r.svc.id].slice(-HISTORY_POINTS);

  if (r.state !== "unknown") {
    const day = ((daily[r.svc.id] ||= {})[istDate] ||= [0, 0, 0]); // [checks, up checks, total ms]
    day[0] += 1;
    if (r.state !== "down") day[1] += 1;
    day[2] += r.ms ?? 0;
  }
  for (const d of Object.keys(daily[r.svc.id] || {})) if (d < cutoff) delete daily[r.svc.id][d];

  return {
    id: r.svc.id,
    name: r.svc.name,
    group: r.svc.group,
    url: r.svc.type === "server" ? null : r.svc.url ?? null,
    parent: r.parent ?? null,
    state: r.state,
    code: r.code,
    ms: r.ms,
    detail: r.detail,
    ssl_days: r.sslDays ?? null,
    fails,
    since,
    checked_at: nowIso,
  };
});

// Drop history for services that were removed from services.json.
const liveIds = new Set(services.map((s) => s.id));
for (const store of [history, daily]) for (const id of Object.keys(store)) if (!liveIds.has(id)) delete store[id];

// ---------------------------------------------------------------- GitHub issue alerts

const repo = process.env.GITHUB_REPOSITORY;
const ghToken = process.env.GITHUB_TOKEN;

async function gh(method, url, body) {
  const res = await fetch(`https://api.github.com/repos/${repo}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "HappiMynd-Uptime",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && res.status !== 422) throw new Error(`GitHub ${method} ${url}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const fmt = (iso) =>
  new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) + " IST";
const duration = (fromIso) => {
  const min = Math.max(1, Math.round((now - new Date(fromIso)) / 60000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};

const wanted = []; // { key, title, body }
for (const s of services) {
  if (s.state === "down" && s.fails >= ALERT_AFTER) {
    wanted.push({
      key: `down:${s.id}`,
      title: `🔴 ${s.name} is down`,
      body: [
        `**${s.name}** has failed ${s.fails} checks in a row.`,
        "",
        `- **Since:** ${fmt(s.since)}`,
        `- **Error:** ${s.detail}`,
        s.url ? `- **URL:** ${s.url}` : null,
        "",
        "This issue closes automatically when the service recovers.",
      ]
        .filter((l) => l !== null)
        .join("\n"),
    });
  }
}
for (const [host, days] of Object.entries(sslByHost)) {
  if (days !== null && days < SSL_ALERT_DAYS) {
    wanted.push({
      key: `ssl:${host}`,
      title: `⚠️ SSL certificate for ${host} expires in ${days} days`,
      body: `The HTTPS certificate for **${host}** expires in ${days} days. Renew it before then or the site will show a security warning.`,
    });
  }
}

if (repo && ghToken) {
  try {
    await gh("POST", "/labels", { name: "outage", color: "d73a4a", description: "Opened by the uptime tracker" });
    const open = await gh("GET", "/issues?labels=outage&state=open&per_page=100");
    const openByTitle = new Map(open.map((i) => [i.title, i.number]));
    const wantedKeys = new Set(wanted.map((w) => w.key));

    for (const w of wanted) {
      if (alerts[w.key]) continue;
      const existing = openByTitle.get(w.title);
      const number = existing ?? (await gh("POST", "/issues", { title: w.title, body: w.body, labels: ["outage"] })).number;
      alerts[w.key] = { issue: number, since: nowIso };
      console.log(`alert opened: ${w.key} -> #${number}`);
    }

    for (const [key, a] of Object.entries(alerts)) {
      if (wantedKeys.has(key)) continue;
      // Down alerts close only once the service is actually reachable again (not "unknown").
      if (key.startsWith("down:")) {
        const s = services.find((x) => `down:${x.id}` === key);
        if (s && s.state === "unknown") continue;
      }
      await gh("POST", `/issues/${a.issue}/comments`, {
        body: `✅ Recovered at ${fmt(nowIso)} (open for ${duration(a.since)}).`,
      });
      await gh("PATCH", `/issues/${a.issue}`, { state: "closed" });
      delete alerts[key];
      console.log(`alert closed: ${key} (#${a.issue})`);
    }
  } catch (e) {
    console.error("Alerting failed (checks still saved):", e.message);
  }
}

// ---------------------------------------------------------------- incidents log

for (const s of services) {
  const openInc = incidents.find((i) => i.id === s.id && !i.ended);
  if (s.state === "down" && s.fails >= ALERT_AFTER && !openInc) {
    incidents.unshift({ id: s.id, name: s.name, started: s.since, ended: null, detail: s.detail, issue: alerts[`down:${s.id}`]?.issue ?? null });
  } else if (openInc && (s.state === "up" || s.state === "degraded")) {
    openInc.ended = nowIso;
  }
}
for (const inc of incidents) if (!inc.ended && !liveIds.has(inc.id)) inc.ended = nowIso;
incidents = incidents.slice(0, 100);

// ---------------------------------------------------------------- write

const summary = { up: 0, degraded: 0, down: 0, unknown: 0 };
for (const s of services) summary[s.state] += 1;

await mkdir(dataDir, { recursive: true });
const write = (name, value) => writeFile(path.join(dataDir, name), JSON.stringify(value));
await Promise.all([
  write("status.json", { updated_at: nowIso, interval_min: 5, summary, ssl: sslByHost, services }),
  write("history.json", history),
  write("daily.json", daily),
  write("incidents.json", incidents),
  write("alerts.json", alerts),
]);

for (const s of services) {
  console.log(`${s.state.padEnd(8)} ${String(s.ms ?? "-").padStart(5)} ms  ${s.name}  (${s.detail})`);
}
console.log(`summary: ${JSON.stringify(summary)}`);
