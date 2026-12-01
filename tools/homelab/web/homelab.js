/* One request on page load; no timers or visibility-triggered background work. */
"use strict";

const byId = (id) => document.getElementById(id);
const bytes = (value) => `${(value / 1024 ** 3).toFixed(2)} GiB`;
let busy = false;
let hasSnapshot = false;
const expandedGroups = new Set();
const groups = [
  { name: "Immich", project: "homelab-immich", components: {
    "immich-server": "Server", "immich-machine-learning": "Machine Learning",
    database: "Database", redis: "Cache",
  } },
  { name: "Network", project: "homelab", components: { proxy: "Caddy" } },
  { name: "Pi-hole", project: "homelab", components: { pihole: "Pi-hole" } },
  { name: "mathijs.se", project: "homelab", components: { website: "Website" } },
  { name: "Valheim Dedicated Server", components: { valheim: "Game Server" } },
  { name: "Local AI", project: "homelab-local-ai", components: { assistant: "llama.cpp server" } },
  { name: "Other", components: {} },
];

function groupFor(service) {
  return groups.find((group) => Object.hasOwn(group.components, service.component)
    && (group.project ? service.project === group.project : service.name === "valheim-server"))
    ?? groups.at(-1);
}

function problem(service) {
  if (service.missing) return "missing";
  if (["restarting", "paused", "removing", "dead"].includes(service.state)) return service.state;
  if (service.state !== "running") return "stopped";
  if (/\(unhealthy\)/i.test(service.status)) return "unhealthy";
  if (/\(health: starting\)/i.test(service.status)) return "starting";
  return null;
}

function groupStatus(services, group) {
  const problems = services.map(problem).filter(Boolean);
  if (!problems.length) return "OK";
  if (group.name === "Valheim Dedicated Server" && services.length === 1
      && services[0].state === "exited") return "Stopped";
  const kinds = new Set(problems);
  return `${problems.length}/${services.length} ${kinds.size === 1 ? problems[0] : "need attention"}`;
}

function updateStatus(services) {
  if (services.some((service) => service.update?.status === "available")) return "↑ Update available";
  if (services.length && services.every((service) => service.update?.status === "current")) return "✓ Up to date";
  if (services.length && services.every((service) => service.update?.status === "unsupported")) return "N/A";
  if (services.some((service) => service.update?.status === "unknown")) return "? Check failed";
  if (services.some((service) => service.update?.status === "stale")) return "? Stale";
  if (services.some((service) => !service.update || service.update.status === "not_checked")) return "? Not checked";
  return "? Partial";
}

function serviceGroups(services) {
  return groups.flatMap((group) => {
    const members = services.filter((service) => groupFor(service) === group);
    if (!members.length) return [];
    const expected = Object.entries(group.components)
      .filter(([component]) => !members.some((service) => service.component === component))
      .map(([component, name]) => ({ component, name, missing: true, state: "missing" }));
    return [{ group, members: [...members, ...expected] }];
  });
}

function renderServices(services) {
  const rows = [];
  for (const { group, members } of serviceGroups(services)) {
    const row = element("tr", "service-group");
    const name = element("td", "");
    const toggle = element("button", "group-toggle", `${expandedGroups.has(group.name) ? "▾" : "▸"} ${group.name}`);
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(expandedGroups.has(group.name)));
    toggle.addEventListener("click", () => {
      if (expandedGroups.has(group.name)) expandedGroups.delete(group.name);
      else expandedGroups.add(group.name);
      renderServices(services);
    });
    name.append(toggle);
    row.append(name);
    for (const value of [String(members.filter((service) => !service.missing).length),
      groupStatus(members, group), updateStatus(members)]) row.append(element("td", "", value));
    rows.push(row);
    if (!expandedGroups.has(group.name)) continue;
    const detail = element("tr", "service-details");
    const cell = element("td", "");
    cell.colSpan = 4;
    const table = element("table", "container-details");
    const head = element("thead", "");
    const headings = element("tr", "");
    for (const label of ["Component", "Status", "Updates", "CPU", "Memory / limit", "Network RX / TX", "Disk read / write", "PIDs"]) {
      const heading = element("th", "", label);
      heading.setAttribute("scope", "col");
      if (label === "CPU") heading.setAttribute("title", "100% means one logical core fully used; containers can exceed 100%");
      headings.append(heading);
    }
    head.append(headings);
    table.append(head);
    const body = element("tbody", "");
    for (const service of members) {
      const child = element("tr", "");
      const title = element("td", "");
      title.append(element("span", "", group.components[service.component] ?? service.name));
      if (!service.missing) {
        title.append(element("small", "image-reference", service.name));
        title.append(element("small", "image-reference", service.image || "Image unavailable"));
      }
      child.append(title);
      const status = element("td", "", service.missing ? "Missing" : service.status || service.state);
      if (service.state === "running" && !/\((healthy|unhealthy|health: starting)\)/i.test(service.status)) {
        status.append(element("small", "image-reference", "No health check"));
      }
      child.append(status);
      const update = element("td", "", updateStatus([service]));
      update.append(element("small", "image-reference", service.update
        ? `${service.update.checked_at ? `Checked ${new Date(service.update.checked_at).toLocaleString()} · ` : ""}${service.update.reason || ""}${service.update.target ? ` · Channel: ${service.update.target}` : ""}`
        : "No result for this container/image yet"));
      child.append(update);
      for (const value of [service.cpu, service.memory, service.network, service.block_io, service.pids]) {
        child.append(element("td", "", value ?? "—"));
      }
      body.append(child);
    }
    table.append(body);
    cell.append(table);
    detail.append(cell);
    rows.push(detail);
  }
  byId("services").replaceChildren(...rows);
}

function appendMeter(target, percent, label) {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return;
  const meter = document.createElement("meter");
  meter.min = 0;
  meter.max = 100;
  meter.value = percent;
  meter.setAttribute("aria-label", `${label}: ${percent.toFixed(1)}% used`);
  meter.textContent = `${percent.toFixed(1)}%`;
  target.append(meter);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function diskRow(disk) {
  const row = element("div", "disk-row");
  const heading = element("div", "heading");
  heading.append(element("h3", "", disk.name));
  row.append(heading);
  row.append(element("p", "disk-mount", disk.mount));
  const total = disk.total_bytes;
  const used = disk.used_bytes;
  const available = disk.available_bytes;
  if (disk.status !== "Mounted" || ![total, used, available].every(Number.isFinite)
      || total <= 0 || used < 0 || available < 0 || used + available > total) {
    row.append(element("p", "disk-error", disk.status === "Not mounted"
      ? "Not mounted — space unavailable." : "Cannot read disk space."));
    return row;
  }
  const reserved = total - used - available;
  const bar = element("div", "disk-bar");
  bar.setAttribute("role", "meter");
  bar.setAttribute("aria-label", `${disk.name} disk space`);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(100 * used / total));
  bar.setAttribute("aria-valuetext", `${bytes(used)} used, ${bytes(available)} available, ${bytes(reserved)} reserved, ${bytes(total)} total`);
  const legend = element("div", "disk-legend");
  for (const [kind, value] of [["used", used], ["available", available], ["reserved", reserved]]) {
    const segment = element("span", `disk-${kind}`);
    segment.style.width = `${100 * value / total}%`;
    segment.setAttribute("aria-hidden", "true");
    bar.append(segment);
    if (kind !== "reserved" || value > 0) {
      legend.append(element("span", `disk-${kind}`, `${bytes(value)} ${kind}`));
    }
  }
  legend.append(element("span", "disk-total", `${bytes(total)} total`));
  row.append(bar);
  row.append(legend);
  return row;
}

async function refresh() {
  if (busy) return;
  busy = true;
  byId("refresh").disabled = true;
  byId("message").textContent = "Sampling statistics…";
  byId("message").dataset.error = "false";
  try {
    const response = await fetch("/api/metrics", {
      cache: "no-store",
      signal: AbortSignal.timeout(22000),
    });
    const reply = await response.json();
    if (!response.ok || !reply.ok) throw new Error(reply.error || "Statistics unavailable.");
    const snapshot = reply.result;
    const host = snapshot.host;
    const specs = host?.specs;
    byId("machine-model").textContent = specs?.machine ?? "—";
    byId("cpu-model").textContent = specs?.cpu_model ?? "—";
    byId("cpu-topology").textContent = `${specs?.cores ?? "—"} / ${specs?.threads ?? "—"}`;
    byId("ram-total").textContent = host ? bytes(host.memory_total_bytes) : "—";
    byId("cpu").textContent = host ? `${host.cpu_percent.toFixed(1)}%` : "—";
    byId("memory").textContent = host ? `${bytes(host.memory_used_bytes)} / ${bytes(host.memory_total_bytes)}` : "—";
    if (host && host.memory_total_bytes > 0) {
      const percent = 100 * host.memory_used_bytes / host.memory_total_bytes;
      byId("memory").textContent += ` · ${percent.toFixed(1)}%`;
      appendMeter(byId("memory"), percent, "Host memory");
    }
    byId("uptime").textContent = host ? `${Math.floor(host.uptime_seconds / 86400)}d ${Math.floor(host.uptime_seconds / 3600) % 24}h ${Math.floor(host.uptime_seconds / 60) % 60}m` : "—";
    byId("load").textContent = host ? host.load_average.map((v) => v.toFixed(2)).join(" / ") : "—";
    byId("disks").replaceChildren(...(snapshot.disks ?? []).map(diskRow));
    renderServices(snapshot.services);
    const running = snapshot.services.filter((s) => s.state === "running").length;
    byId("service-summary").textContent = snapshot.services.length
      ? `${running} running / ${snapshot.services.length} containers`
      : "No containers returned. Check warnings if Docker is unavailable.";
    byId("message").textContent = `Sampled ${new Date(snapshot.sampled_at).toLocaleString()}. ${snapshot.warnings.join(" ")}`;
    byId("message").dataset.error = String(snapshot.warnings.length > 0);
    hasSnapshot = true;
  } catch (error) {
    byId("message").textContent = `${error.message} ${hasSnapshot ? "Previous snapshot retained; it may be stale." : "No snapshot loaded."}`;
    byId("message").dataset.error = "true";
  } finally {
    busy = false;
    byId("refresh").disabled = false;
  }
}

byId("refresh").addEventListener("click", refresh);
refresh();
