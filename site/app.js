// Status page: reads the JSON files the GitHub Action writes to the `data` branch.
const REPO_DATA = "https://raw.githubusercontent.com/mayankkuthar/happimynd-status/data";
const ISSUES = "https://github.com/mayankkuthar/happimynd-status/issues";
// ?data=/local-path lets you preview against a local copy (same-origin paths only).
const override = new URLSearchParams(location.search).get("data");
const DATA_BASE = override && override.startsWith("/") && !override.startsWith("//") ? override : REPO_DATA;

const STATE = ["down", "up", "degraded", "unknown"]; // history codes
const LABEL = { up: "Up", degraded: "Slow", down: "Down", unknown: "Unknown" };
const BAR_SLOTS = 48; // 24 h in 30-minute bars

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//.test(u) ? u : null);

const ago = (iso) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min ago` : `${Math.floor(h / 24)} d ago`;
};
const dur = (fromIso, toIso) => {
  const m = Math.max(1, Math.round((new Date(toIso ?? Date.now()) - new Date(fromIso)) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
};
const when = (iso) =>
  new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });

async function getJson(name) {
  const res = await fetch(`${DATA_BASE}/${name}?t=${Math.floor(Date.now() / 60000)}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

function uptimeFromHistory(points) {
  const known = points.filter((p) => STATE[p[1]] !== "unknown");
  if (!known.length) return null;
  return (100 * known.filter((p) => STATE[p[1]] !== "down").length) / known.length;
}

function uptimeFromDaily(days, n) {
  if (!days) return null;
  const keys = Object.keys(days).sort().slice(-n);
  let total = 0;
  let up = 0;
  for (const k of keys) {
    total += days[k][0];
    up += days[k][1];
  }
  return total ? (100 * up) / total : null;
}

const pct = (v) => (v === null ? "–" : v >= 99.995 ? "100%" : `${v.toFixed(2)}%`);

// 48 half-hour bars; each bar shows the worst state seen in that slot.
function bars(points) {
  const slotSec = 1800;
  const end = Math.floor(Date.now() / 1000);
  const slots = Array.from({ length: BAR_SLOTS }, () => []);
  for (const [t, code] of points) {
    const idx = BAR_SLOTS - 1 - Math.floor((end - t) / slotSec);
    if (idx >= 0 && idx < BAR_SLOTS) slots[idx].push(STATE[code]);
  }
  const rank = { down: 3, degraded: 2, up: 1, unknown: 0 };
  return slots
    .map((states, i) => {
      const from = new Date((end - (BAR_SLOTS - i) * slotSec) * 1000);
      const label = from.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
      if (!states.length) return `<i class="s-empty" title="${label}: no data"></i>`;
      const worst = states.reduce((a, b) => (rank[b] > rank[a] ? b : a));
      const downs = states.filter((s) => s === "down").length;
      const tip = `${label}: ${LABEL[worst]}${downs ? ` (${downs} of ${states.length} checks failed)` : ""}`;
      return `<i class="s-${worst}" title="${esc(tip)}"></i>`;
    })
    .join("");
}

function renderRow(s, history, daily) {
  const url = safeUrl(s.url);
  const name = url
    ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(s.name)}</a>`
    : `<strong>${esc(s.name)}</strong>`;
  const meta = [
    s.ms !== null && s.ms !== undefined ? `${s.ms} ms` : null,
    `<span class="pill s-${esc(s.state)}">${LABEL[s.state] ?? esc(s.state)}</span>`,
  ]
    .filter(Boolean)
    .join(" &nbsp; ");
  const since = s.state === "up" ? "" : ` · since ${esc(ago(s.since))}`;
  const pts = history[s.id] ?? [];
  return `
    <div class="row${s.parent ? " child" : ""}">
      <div class="row-name"><span class="dot s-${esc(s.state)}"></span>${name}</div>
      <div class="row-meta">${meta}</div>
      ${s.state !== "up" ? `<div class="row-detail">${esc(s.detail)}${since}</div>` : ""}
      ${
        s.parent
          ? ""
          : `<div class="row-bars">
              <span class="bars-label">24 h</span>
              <div class="bars">${bars(pts)}</div>
              <span class="bars-label" title="Uptime last 24 hours">${pct(uptimeFromHistory(pts))}</span>
              <span class="bars-label" title="Uptime last 30 days">30 d ${pct(uptimeFromDaily(daily[s.id], 30))}</span>
            </div>`
      }
    </div>`;
}

function render(status, history, daily, incidents) {
  const { summary, services } = status;

  $("updated").textContent = `Last checked ${ago(status.updated_at)} · ${when(status.updated_at)}`;
  const stale = Date.now() - new Date(status.updated_at) > 30 * 60000;

  const banner = $("banner");
  const down = services.filter((s) => s.state === "down");
  const slow = services.filter((s) => s.state === "degraded");
  let cls = "up";
  let text = "All systems operational";
  if (down.length) {
    cls = "down";
    text = `${down.length} ${down.length === 1 ? "service is" : "services are"} down: ${down.map((s) => s.name).join(", ")}`;
  } else if (slow.length) {
    cls = "degraded";
    text = `Running slow or needs attention: ${slow.map((s) => s.name).join(", ")}`;
  }
  if (stale) text += " (results are over 30 minutes old: the checker may be paused)";
  banner.className = `banner banner-${cls}`;
  $("banner-text").textContent = text;

  $("counts").innerHTML = [
    ["up", "Up"],
    ["degraded", "Slow / warning"],
    ["down", "Down"],
    ["unknown", "Unknown"],
  ]
    .map(([k, label]) => `<div class="count"><b>${summary[k] ?? 0}</b><span><span class="dot s-${k}" style="display:inline-block"></span> ${label}</span></div>`)
    .join("");

  const groups = new Map();
  for (const s of services) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  $("groups").innerHTML = [...groups]
    .map(([group, list]) => {
      const bad = list.filter((s) => s.state === "down").length;
      const note = bad ? `${bad} down` : `${list.filter((s) => s.state === "up").length}/${list.length} up`;
      return `<section class="card"><h2>${esc(group)} <small>${esc(note)}</small></h2>${list
        .map((s) => renderRow(s, history, daily))
        .join("")}</section>`;
    })
    .join("");

  const ssl = Object.entries(status.ssl ?? {}).sort((a, b) => (a[1] ?? -1) - (b[1] ?? -1));
  $("ssl").innerHTML = ssl.length
    ? ssl
        .map(([host, days]) => {
          const cls = days === null || days < 7 ? "ssl-bad" : days < 14 ? "ssl-warn" : "";
          const txt = days === null ? "could not read" : `${days} days left`;
          return `<div class="ssl-item"><span>${esc(host)}</span><span class="${cls}">${esc(txt)}</span></div>`;
        })
        .join("")
    : `<div class="empty">No data yet.</div>`;

  $("incidents").innerHTML = incidents.length
    ? incidents
        .slice(0, 20)
        .map((i) => {
          const issue = Number.isInteger(i.issue) ? ` · <a href="${ISSUES}/${i.issue}" target="_blank" rel="noopener">issue #${i.issue}</a>` : "";
          const state = i.ended ? `resolved after ${esc(dur(i.started, i.ended))}` : `<b style="color:var(--down)">ongoing for ${esc(dur(i.started))}</b>`;
          return `<div class="inc"><b>${esc(i.name)}</b> was down · ${state}${issue}
            <div class="muted">${esc(when(i.started))} · ${esc(i.detail)}</div></div>`;
        })
        .join("")
    : `<div class="empty">No incidents recorded yet.</div>`;
}

async function load() {
  $("refresh").disabled = true;
  try {
    const [status, history, daily, incidents] = await Promise.all([
      getJson("status.json"),
      getJson("history.json"),
      getJson("daily.json"),
      getJson("incidents.json"),
    ]);
    document.querySelector(".error")?.remove();
    render(status, history, daily, incidents);
  } catch (e) {
    if (!document.querySelector(".error")) {
      const div = document.createElement("div");
      div.className = "error";
      div.textContent = `Could not load the latest results (${e.message}). The first check may not have run yet.`;
      $("banner").before(div);
    }
  } finally {
    $("refresh").disabled = false;
  }
}

$("refresh").addEventListener("click", load);
load();
setInterval(load, 60000);
