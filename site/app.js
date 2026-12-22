// HappiMynd Status: reads the JSON the GitHub Action writes to the `data` branch.
const REPO_DATA = "https://raw.githubusercontent.com/mayankkuthar/happimynd-status/data";
const ISSUES = "https://github.com/mayankkuthar/happimynd-status/issues";
// ?data=/local-path previews against a local copy (same-origin paths only).
const override = new URLSearchParams(location.search).get("data");
const DATA_BASE = override && override.startsWith("/") && !override.startsWith("//") ? override : REPO_DATA;

const STATE = ["down", "up", "degraded", "unknown"]; // history codes
const MOOD = {
  up: { emoji: "😊", label: "Happy" },
  degraded: { emoji: "😐", label: "Sluggish" },
  down: { emoji: "😟", label: "Needs care" },
  unknown: { emoji: "🤔", label: "Unknown" },
};
const BAR_SLOTS = 48; // 24 h of 30-minute bars
const RING = 578; // circumference of the gauge circle (r = 92)

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//.test(u) ? u : null);
const hostOf = (u) => {
  try {
    const x = new URL(u);
    return x.hostname + (x.pathname === "/" ? "" : x.pathname);
  } catch {
    return "";
  }
};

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
const when = (iso) => new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
const pct = (v) => (v === null ? "–" : v >= 99.995 ? "100%" : `${v.toFixed(2)}%`);

// ---------------------------------------------------------------- data

let data = null;
let activeTab = "all";
let query = "";

// raw.githubusercontent.com caches the branch URL per edge (often well past
// its 5-min max-age, and query strings don't bust it). Pin reads to the data
// branch's latest commit instead; look it up at most every 3 minutes so we
// stay inside the API's 60 requests/hour limit, and fall back to the branch.
const SHA_API = "https://api.github.com/repos/mayankkuthar/happimynd-status/branches/data";
const SHA_TTL = 3 * 60000;
let pinned = { sha: null, at: 0 };

async function dataBase() {
  if (DATA_BASE !== REPO_DATA) return DATA_BASE;
  if (Date.now() - pinned.at > SHA_TTL) {
    pinned.at = Date.now();
    try {
      const r = await fetch(SHA_API, { cache: "no-store", headers: { Accept: "application/vnd.github+json" } });
      const sha = r.ok ? (await r.json())?.commit?.sha : null;
      if (typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)) pinned.sha = sha;
    } catch {
      // keep the previous sha (or none) and try again after SHA_TTL
    }
  }
  return pinned.sha ? REPO_DATA.replace(/\/data$/, `/${pinned.sha}`) : REPO_DATA;
}

async function getJson(name, base) {
  const res = await fetch(`${base}/${name}?t=${Math.floor(Date.now() / 60000)}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

const known = (points) => points.filter((p) => STATE[p[1]] !== "unknown");
function uptime24(points) {
  const k = known(points);
  return k.length ? (100 * k.filter((p) => STATE[p[1]] !== "down").length) / k.length : null;
}
function uptimeDays(days, n) {
  if (!days) return null;
  let total = 0;
  let up = 0;
  for (const k of Object.keys(days).sort().slice(-n)) {
    total += days[k][0];
    up += days[k][1];
  }
  return total ? (100 * up) / total : null;
}

// ---------------------------------------------------------------- pieces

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
      const t = from.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
      if (!states.length) return `<i class="s-empty" data-tip="${esc(t)} · no checks"></i>`;
      const worst = states.reduce((a, b) => (rank[b] > rank[a] ? b : a));
      const fails = states.filter((s) => s === "down").length;
      const tip = `${t} · ${MOOD[worst].emoji} ${MOOD[worst].label}${fails ? ` · ${fails}/${states.length} checks failed` : ""}`;
      return `<i class="s-${worst}" data-tip="${esc(tip)}"></i>`;
    })
    .join("");
}

function sparkline(points) {
  const ms = points.slice(-72).map((p) => p[2]).filter((v) => typeof v === "number");
  if (ms.length < 2) return `<svg class="spark" viewBox="0 0 120 34"></svg>`;
  const max = Math.max(...ms);
  const min = Math.min(...ms);
  const span = max - min || 1;
  const xy = ms.map((v, i) => [(i / (ms.length - 1)) * 120, 30 - ((v - min) / span) * 26]);
  const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true">
    <path class="area" d="${line} L120 34 L0 34 Z"/><path class="line" d="${line}"/></svg>`;
}

function card(s, i) {
  const url = safeUrl(s.url);
  const pts = data.history[s.id] ?? [];
  const title = url
    ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(s.name)}</a>`
    : `<strong>${esc(s.name)}</strong>`;
  const showDetail = s.state !== "up";
  return `
  <article class="card ${esc(s.state)}" style="animation-delay:${Math.min(i, 12) * 40}ms">
    <div class="card-top">
      <div class="mood" aria-hidden="true">${MOOD[s.state]?.emoji ?? "🤔"}</div>
      <div class="card-title">${title}<span>${esc(hostOf(s.url))}</span></div>
      <span class="pill s-${esc(s.state)}">${esc(MOOD[s.state]?.label ?? s.state)}</span>
    </div>
    ${showDetail ? `<p class="card-detail">${esc(s.detail)} · since ${esc(ago(s.since))}</p>` : ""}
    <div class="metrics">
      <div class="metric"><b>${s.ms ?? "–"}<small> ms</small></b><small>Response</small></div>
      <div class="metric"><b>${pct(uptime24(pts))}</b><small>24 h</small></div>
      <div class="metric"><b>${pct(uptimeDays(data.daily[s.id], 30))}</b><small>30 days</small></div>
      ${sparkline(pts)}
    </div>
    <div class="bars">${bars(pts)}</div>
    <div class="bars-foot"><span>24 hours ago</span><span>now</span></div>
  </article>`;
}

const VITAL_ICON = [
  [/apache/, "🌐"],
  [/mysql|db-/, "🗄️"],
  [/redis/, "⚡"],
  [/supervisor/, "👀"],
  [/invoice/, "🧾"],
  [/hr-/, "📄"],
  [/assessment|quizzard/, "🧩"],
  [/queue/, "📬"],
  [/node/, "🖨️"],
  [/disk/, "💾"],
];
const vitalIcon = (id) => VITAL_ICON.find(([re]) => re.test(id))?.[1] ?? "⚙️";

function serverBlock(endpoint, children) {
  const healthy = children.filter((c) => c.state === "up").length;
  // The header reflects the worst vital, not just whether the endpoint answered.
  const overall = !endpoint ? "unknown" : endpoint.state !== "up" ? endpoint.state : children.some((c) => c.state === "down") ? "down" : "up";
  return `
  <div class="vitals-card">
    <div class="vitals-top">
      <div class="card-top" style="flex:1">
        <div class="mood" aria-hidden="true">${MOOD[overall].emoji}</div>
        <div class="card-title"><strong>Server vitals</strong><span>${healthy}/${children.length} services healthy${
          endpoint?.ms != null ? ` · checked in ${endpoint.ms} ms` : ""
        }</span></div>
        <span class="pill s-${overall}">${MOOD[overall].label}</span>
      </div>
    </div>
    ${endpoint && endpoint.state !== "up" ? `<p class="card-detail" style="margin:0 0 12px">${esc(endpoint.detail)}</p>` : ""}
    <div class="vitals">
      ${children
        .map(
          (c, i) => `
        <div class="vital ${esc(c.state)}" style="animation-delay:${Math.min(i, 15) * 30}ms" data-tip="${esc(
            `${MOOD[c.state]?.label}: ${c.detail}`
          )}">
          <span class="v-icon" aria-hidden="true">${vitalIcon(c.id)}</span>
          <span><b>${esc(c.name)}</b><small>${esc(c.detail)}</small></span>
          <i class="dot s-${esc(c.state)}"></i>
        </div>`
        )
        .join("")}
    </div>
  </div>`;
}

// ---------------------------------------------------------------- render

function renderHero() {
  const { status, history } = data;
  const svcs = status.services;
  const counted = svcs.filter((s) => s.state !== "unknown");
  const up = counted.filter((s) => s.state !== "down").length;
  const down = svcs.filter((s) => s.state === "down");
  const slow = svcs.filter((s) => s.state === "degraded");
  const health = counted.length ? up / counted.length : 0;
  const stale = Date.now() - new Date(status.updated_at) > 30 * 60000;

  let emoji = "💜";
  let title = "Everything feels great";
  let text = `All ${counted.length} services are healthy, calm and responding.`;
  if (down.length) {
    emoji = "🩹";
    title = down.length === 1 ? `${down[0].name} needs some care` : `${down.length} services need some care`;
    text = `${down.map((s) => s.name).join(", ")} ${down.length === 1 ? "isn't" : "aren't"} responding. An issue is open on GitHub and it'll close itself on recovery.`;
  } else if (slow.length) {
    emoji = "🌤️";
    title = "Mostly well, a little sluggish";
    text = `${slow.map((s) => s.name).join(", ")} ${slow.length === 1 ? "is" : "are"} slow or ${slow.length === 1 ? "has" : "have"} a certificate expiring soon.`;
  }
  if (stale) text += " Heads up: these results are over 30 minutes old, so the checker may be paused.";

  $("hero").className = `hero${down.length ? " down" : ""}`;
  $("mood-title").textContent = title;
  $("mood-text").textContent = text;
  $("gauge-emoji").textContent = down.length ? "😟" : slow.length ? "😐" : "😊";
  $("gauge-num").textContent = `${Math.round(health * 100)}%`;
  $("gauge-label").textContent = `${up} of ${counted.length} healthy`;
  requestAnimationFrame(() => ($("gauge-fill").style.strokeDashoffset = String(RING * (1 - health))));

  const web = svcs.filter((s) => !s.parent && s.url && typeof s.ms === "number");
  const avg = web.length ? Math.round(web.reduce((a, s) => a + s.ms, 0) / web.length) : null;
  const allPts = svcs.filter((s) => !s.parent).flatMap((s) => history[s.id] ?? []);
  const openInc = data.incidents.filter((i) => !i.ended).length;
  $("hero-stats").innerHTML = [
    [emoji, `${svcs.length}`, "services watched"],
    ["⚡", avg === null ? "–" : `${avg} ms`, "avg response"],
    ["📈", pct(uptime24(allPts)), "uptime, 24 h"],
    [openInc ? "🚨" : "🌱", `${openInc}`, openInc === 1 ? "open incident" : "open incidents"],
  ]
    .map(([i, b, s]) => `<span class="chip">${i} <b>${esc(b)}</b><small>${esc(s)}</small></span>`)
    .join("");

  const live = document.querySelector(".live");
  live.classList.toggle("stale", stale);
  $("updated").textContent = `Last check-up ${ago(status.updated_at)}`;
  $("updated").title = when(status.updated_at);
}

function renderTabs(groups) {
  const tabs = [["all", "All", data.status.services]].concat([...groups].map(([g, list]) => [g, g, list]));
  $("tabs").innerHTML = tabs
    .map(([key, label, list]) => {
      const down = list.filter((s) => s.state === "down").length;
      const badge = down ? `<span class="badge bad">${down} down</span>` : `<span class="badge">${list.length}</span>`;
      return `<button type="button" class="tab" role="tab" data-tab="${esc(key)}" aria-selected="${key === activeTab}">${esc(label)} ${badge}</button>`;
    })
    .join("");
}

function renderGroups() {
  const groups = new Map();
  for (const s of data.status.services) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  if (activeTab !== "all" && !groups.has(activeTab)) activeTab = "all";
  renderTabs(groups);

  const q = query.trim().toLowerCase();
  const match = (s) => !q || s.name.toLowerCase().includes(q) || (s.url ?? "").toLowerCase().includes(q);
  let html = "";
  let shown = 0;
  for (const [group, list] of groups) {
    if (activeTab !== "all" && activeTab !== group) continue;
    const isServer = list.some((s) => s.parent);
    const visible = list.filter(match);
    if (!visible.length) continue;
    shown += visible.length;
    const up = list.filter((s) => s.state === "up").length;
    html += `<section class="group"><div class="group-head"><h2>${esc(group)}</h2><span class="muted">${up}/${list.length} happy</span></div>`;
    if (isServer) {
      const endpoint = list.find((s) => !s.parent);
      html += serverBlock(endpoint, visible.filter((s) => s.parent));
    } else {
      html += `<div class="grid">${visible.map(card).join("")}</div>`;
    }
    html += `</section>`;
  }
  $("groups").innerHTML = shown ? html : `<div class="empty-search">🔍 No service matches “${esc(query)}”.</div>`;
}

function renderPanels() {
  const ssl = Object.entries(data.status.ssl ?? {}).sort((a, b) => (a[1] ?? -1) - (b[1] ?? -1));
  $("ssl").innerHTML = ssl.length
    ? ssl
        .map(([host, days]) => {
          const cls = days === null || days < 7 ? "bad" : days < 14 ? "warn" : "";
          const width = days === null ? 4 : Math.max(4, Math.min(100, (days / 90) * 100));
          return `<div class="ssl-row"><span>${esc(host)}</span><em class="${cls}">${
            days === null ? "can't read" : `${days} days`
          }</em><div class="ssl-bar"><i class="${cls}" style="width:${width}%"></i></div></div>`;
        })
        .join("")
    : `<div class="calm">No certificate data yet.</div>`;

  const inc = data.incidents.slice(0, 12);
  $("incidents").innerHTML = inc.length
    ? inc
        .map((i) => {
          const issue = Number.isInteger(i.issue)
            ? ` · <a href="${ISSUES}/${i.issue}" target="_blank" rel="noopener">#${i.issue}</a>`
            : "";
          const state = i.ended ? `recovered after ${esc(dur(i.started, i.ended))}` : `<b style="color:var(--down)">ongoing, ${esc(dur(i.started))}</b>`;
          return `<li class="${i.ended ? "" : "open"}"><b>${esc(i.name)}</b> · ${state}${issue}
            <span class="when">${esc(when(i.started))} · ${esc(i.detail)}</span></li>`;
        })
        .join("")
    : `<li style="border:0;padding:0"><div class="calm"><div>🌱</div>No incidents so far. Everyone's been doing well.</div></li>`;
}

function render() {
  renderHero();
  renderGroups();
  renderPanels();
}

// ---------------------------------------------------------------- load + events

async function load() {
  $("refresh").disabled = true;
  try {
    const base = await dataBase();
    const [status, history, daily, incidents] = await Promise.all([
      getJson("status.json", base),
      getJson("history.json", base),
      getJson("daily.json", base),
      getJson("incidents.json", base),
    ]);
    data = { status, history, daily, incidents };
    $("error").innerHTML = "";
    render();
  } catch (e) {
    $("error").innerHTML = `<div class="alert">😶‍🌫️ Couldn't load the latest results (${esc(e.message)}). The first check-up may not have run yet.</div>`;
  } finally {
    setTimeout(() => ($("refresh").disabled = false), 400);
  }
}

$("refresh").addEventListener("click", load);
$("tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tab]");
  if (!btn || !data) return;
  activeTab = btn.dataset.tab;
  renderGroups();
});
$("search").addEventListener("input", (e) => {
  query = e.target.value;
  if (data) renderGroups();
});

// One shared tooltip for bars and vitals.
const tip = $("tooltip");
document.addEventListener("mouseover", (e) => {
  const el = e.target.closest("[data-tip]");
  if (!el) return (tip.hidden = true);
  const r = el.getBoundingClientRect();
  tip.textContent = el.dataset.tip;
  tip.style.left = `${Math.min(window.innerWidth - 120, Math.max(120, r.left + r.width / 2))}px`;
  tip.style.top = `${r.top}px`;
  tip.hidden = false;
});
window.addEventListener("scroll", () => (tip.hidden = true), { passive: true });

// Gradient used by every sparkline.
document.body.insertAdjacentHTML(
  "beforeend",
  `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
    <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#8453ED" stop-opacity="0.35"/><stop offset="100%" stop-color="#8453ED" stop-opacity="0"/>
    </linearGradient></defs></svg>`
);

load();
setInterval(load, 60000);
setInterval(() => data && renderHero(), 30000); // keep "x min ago" fresh
