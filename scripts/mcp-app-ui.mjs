/**
 * Self-contained, zero-dependency SEP-1865 MCP App HTML for the global Codex Subagent Monitor.
 * Communicates with `codex-mcp-server.mjs` exclusively via app-only MCP tools (zero LLM tokens),
 * follows host light/dark theme variables, and opens changed files natively via
 * `com.google.antigravity/toggle-aux-pane` with clipboard fallback.
 */
import { HUB_VERSION } from "./version.mjs";

export const MONITOR_URI = "ui://subagent-hub/monitor.html";
export const MIME_MCP_APP = "text/html;profile=mcp-app";

export function buildMonitorAppHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" translate="no">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Subagent Hub Monitor</title>
  <style>
    :root {
      --bg: var(--color-background-primary, #14161a);
      --surface: var(--color-background-secondary, #1b1e24);
      --surface-2: var(--color-background-tertiary, #22262e);
      --border: var(--color-border-primary, rgba(255, 255, 255, 0.1));
      --text: var(--color-text-primary, #e6e8ec);
      --muted: var(--color-text-secondary, #9aa2b1);
      --subtle: var(--color-text-tertiary, #6d7584);
      --accent: #3b82f6;
      --ok: #10b981;
      --warn: #f59e0b;
      --err: #ef4444;
      --purple: #a855f7;
      --cache: #06b6d4;
      --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif);
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    :root[data-theme="light"] {
      --bg: var(--color-background-primary, #f6f7f9);
      --surface: var(--color-background-secondary, #ffffff);
      --surface-2: var(--color-background-tertiary, #f0f2f5);
      --border: var(--color-border-primary, rgba(15, 23, 42, 0.1));
      --text: var(--color-text-primary, #111827);
      --muted: var(--color-text-secondary, #4b5563);
      --subtle: var(--color-text-tertiary, #6b7280);
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 13px; line-height: 1.5; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 16px; display: grid; gap: 14px; }
    .topbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
    .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 15px; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--subtle); }
    .dot.live { background: var(--ok); box-shadow: 0 0 0 4px rgba(16,185,129,0.18); animation: pulse 1.6s infinite; }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.45; } }
    .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .btn { border: 1px solid var(--border); background: var(--surface); color: var(--text); border-radius: 7px; padding: 5px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .btn:hover { border-color: var(--accent); color: var(--accent); }
    .btn-danger { color: var(--err); border-color: rgba(239,68,68,0.35); }
    .btn-danger:hover { background: rgba(239,68,68,0.12); border-color: var(--err); color: var(--err); }
    .btn-sm { padding: 3px 8px; font-size: 11px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 13px 14px; display: grid; gap: 10px; min-width: 0; }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 700; color: var(--muted); }
    .badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; background: var(--surface-2); color: var(--muted); }
    .b-ok { background: rgba(16,185,129,0.15); color: var(--ok); }
    .b-run { background: rgba(59,130,246,0.15); color: var(--accent); }
    .b-warn { background: rgba(245,158,11,0.16); color: var(--warn); }
    .b-err { background: rgba(239,68,68,0.15); color: var(--err); }
    .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
    .kpi { background: var(--surface-2); border-radius: 8px; padding: 10px 12px; }
    .kpi-l { font-size: 11px; color: var(--muted); }
    .kpi-v { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
    .kpi-s { font-size: 11px; color: var(--subtle); margin-top: 2px; }
    .gauge-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .gauge { display: flex; align-items: center; gap: 9px; background: var(--surface-2); padding: 8px 11px; border-radius: 8px; flex: 1; min-width: 190px; }
    .mono { font-family: var(--mono); }
    .job-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 7px; }
    .job-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .file-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 11.5px; cursor: pointer; font-family: var(--mono); }
    .file-chip:hover { border-color: var(--accent); }
    .fs-a { color: var(--ok); font-weight: 700; }
    .fs-d { color: var(--err); font-weight: 700; }
    .fs-m { color: var(--warn); font-weight: 700; }
    .diff-pre { margin: 0; padding: 8px 10px; border-radius: 7px; background: var(--bg); border: 1px solid var(--border); font-family: var(--mono); font-size: 11px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
    .dp { color: var(--ok); }
    .dm { color: var(--err); }
    .filter-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    select { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 4px 8px; font-size: 12px; }
    .toast { position: fixed; right: 16px; bottom: 16px; background: var(--surface); color: var(--text); border: 1px solid var(--accent); padding: 8px 12px; border-radius: 8px; font-size: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.3); z-index: 99; }
    .empty { color: var(--subtle); text-align: center; padding: 18px; font-size: 12px; }
    .sidecar-banner { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 9px 13px; border-radius: 9px; background: rgba(59,130,246,0.11); border: 1px solid rgba(59,130,246,0.28); font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <div class="brand">
        <span id="live-dot" class="dot"></span>
        <span>Subagent Hub 状态伴侣卡</span>
        <span id="live-badge" class="badge">加载中</span>
      </div>
      <div class="controls">
        <button id="refresh-quota-btn" class="btn">刷新额度/网关</button>
        <button id="refresh-btn" class="btn">刷新数据</button>
      </div>
    </header>
    <div class="sidecar-banner">
      <span>💡 <strong>主力三角色调度台</strong>（气泡群聊 / 双语直译 / 并发瀑布图 / 14 表情头像与 Luna 专属头像）：在右侧栏打开 <code class="mono">子代理调度台</code></span>
      <span class="mono" style="font-size:11px;color:var(--muted)">sidecar://subagent-hub/subagent_viz/</span>
    </div>
    <main id="root"></main>
  </div>
  <div id="toast" class="toast" hidden></div>

  <script>
  (() => {
    "use strict";
    let rpcSeq = 0;
    const pending = new Map();
    let telemetry = null;
    let health = null;
    let quota = null;
    let nextQuotaRefreshAt = 0;
    let quotaRequest = null;
    const QUOTA_TTL_MS = 60_000;
    let projectFilter = "ALL";
    let changedOnly = false;
    let lastSig = "";
    let toastTimer = null;
    let hostConnected = false;
    let confirmKey = null;
    let confirmTimer = null;

    function armConfirm(key) {
      confirmKey = key || null;
      clearTimeout(confirmTimer);
      if (key) {
        confirmTimer = setTimeout(() => {
          if (confirmKey === key) {
            confirmKey = null;
            render(true);
          }
        }, 6000);
      }
      render(true);
    }

    function postRpc(msg) {
      window.parent.postMessage(msg, "*");
    }

    function requestHost(method, params, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const id = ++rpcSeq;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Host RPC timed out: " + method));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        postRpc({ jsonrpc: "2.0", id, method, params });
      });
    }

    function callAppTool(name, args = {}) {
      return requestHost("tools/call", { name, arguments: args }).then((res) => {
        if (res && res.structuredContent) return res.structuredContent;
        const txt = res && Array.isArray(res.content) && res.content[0] ? res.content[0].text : "";
        const idx = txt.indexOf("{");
        if (idx >= 0) return JSON.parse(txt.slice(idx));
        return res;
      });
    }

    function applyHostContext(ctx) {
      if (!ctx || typeof ctx !== "object") return;
      if (ctx.theme) document.documentElement.dataset.theme = ctx.theme;
      if (ctx.styles && ctx.styles.variables && typeof ctx.styles.variables === "object") {
        for (const [k, v] of Object.entries(ctx.styles.variables)) {
          if (typeof v === "string") document.documentElement.style.setProperty(k, v);
        }
      }
    }

    window.addEventListener("message", (event) => {
      if (event.source !== window.parent) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      if (msg.id !== undefined && msg.method === "ping") {
        postRpc({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || "RPC error"));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === "ui/notifications/host-context-changed") {
        applyHostContext(msg.params);
      } else if (msg.method === "ui/notifications/tool-result" && msg.params && msg.params.structuredContent) {
        telemetry = msg.params.structuredContent;
        render(false);
      }
    });

    function showToast(text) {
      const el = document.getElementById("toast");
      el.textContent = text;
      el.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
    }

    function esc(s) {
      return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function fmtDur(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
      if (ms < 1000) return ms + "ms";
      const s = ms / 1000;
      if (s < 60) return s.toFixed(1) + "s";
      return Math.floor(s / 60) + "m " + Math.round(s % 60) + "s";
    }

    function projectName(cwd) {
      if (!cwd) return "";
      const parts = String(cwd).replace(/\\\\/g, "/").replace(/\\/+$/, "").split("/").filter(Boolean);
      return parts.pop() || "";
    }

    function colorDiff(diff) {
      return String(diff || "").split("\\n").map((line) => {
        if (line.startsWith("+")) return '<span class="dp">' + esc(line) + "</span>";
        if (line.startsWith("-")) return '<span class="dm">' + esc(line) + "</span>";
        const m = line.match(/^(.*?)(\\s+\\|\\s+)(.*)$/);
        const colorRhs = (v) =>
          esc(v).replace(/(\\++|-+|\\d+\\s+(?:insertions?|deletions?)\\([+-]\\))/g, (tok) =>
            '<span class="' + (tok.includes("+") ? "dp" : "dm") + '">' + tok + "</span>"
          );
        if (m) return '<span>' + esc(m[1]) + "</span>" + esc(m[2]) + colorRhs(m[3]);
        return colorRhs(line);
      }).join("\\n");
    }

    function toFileUri(cwd, relPath) {
      const slash = (v) => String(v || "").replace(/\\\\/g, "/");
      const file = slash(relPath);
      const isAbs = /^(?:[a-z]:\\/|\\/)/i.test(file);
      const full = isAbs ? file : slash(cwd).replace(/\\/$/, "") + "/" + file;
      const isDrive = /^[a-z]:\\//i.test(full);
      const encoded = full.split("/").map((p, i) => (isDrive && i === 0 ? p : encodeURIComponent(p))).join("/");
      return "file:" + (isDrive ? "///" : "//") + encoded;
    }

    async function openFile(cwd, relPath) {
      const uri = toFileUri(cwd, relPath);
      try {
        const res = await requestHost("com.google.antigravity/toggle-aux-pane", { tabType: "fileView", uri }, 2500);
        if (res && res.isError) throw new Error("unavailable");
        showToast("已在侧栏打开: " + relPath);
        return;
      } catch {}
      try {
        await navigator.clipboard.writeText((cwd ? cwd + "/" : "") + relPath);
        showToast("已复制文件路径: " + relPath);
      } catch {
        showToast(relPath);
      }
    }

    function renderRing(pct, label, sub) {
      const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
      const r = 13;
      const c = 2 * Math.PI * r;
      const off = c * (1 - clamped / 100);
      const color = clamped <= 10 ? "var(--err)" : clamped <= 30 ? "var(--warn)" : "var(--ok)";
      return '<div class="gauge"><svg width="34" height="34" viewBox="0 0 34 34"><circle cx="17" cy="17" r="' + r + '" fill="none" stroke="var(--border)" stroke-width="3.2"/><circle cx="17" cy="17" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="3.2" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 17 17)"/></svg><div><div style="font-weight:700">' + esc(label) + " · " + clamped + '%</div><div style="font-size:11px;color:var(--muted)">' + esc(sub) + "</div></div></div>";
    }

    function render(force) {
      const selText = window.getSelection ? String(window.getSelection()) : "";
      if (!force && selText) return;
      const active = (telemetry?.activeJobs || []).filter((job) => job.status === "running");
      const unclaimed = (telemetry?.activeJobs || []).filter((job) => job.status === "completed_unclaimed");
      const recent = telemetry?.recentJobs || [];
      const sessions = telemetry?.sessions || [];
      const sig = JSON.stringify([
        projectFilter, changedOnly, confirmKey, hostConnected,
        active.map((j) => [j.jobId, j.status, j.telemetry?.phase, j.telemetry?.traceCount]),
        unclaimed.map((job) => [job.jobId, job.actualStatus]),
        recent.slice(0, 20).map((j) => [j.jobId, j.status, j.worktreePath, j.changedFilesCount, j.failureKind, j.workflow?.label, j.workflow?.runLabel, j.unread?.remainingChars]),
        sessions.map((s) => [s.sessionKey, s.threadId, s.worktreePath, s.warm]),
        quota?.fetchedAt, quota?.gateway?.reachable, quota?.localStrata?.available, quota?.cached, health?.ok, health?.modelCount,
      ]);
      if (!force && sig === lastSig) return;
      lastSig = sig;

      const dot = document.getElementById("live-dot");
      const badge = document.getElementById("live-badge");
      dot.className = "dot" + (active.length > 0 ? " live" : "");
      badge.className = "badge " + (active.length > 0 ? "b-run" : "b-ok");
      badge.textContent = active.length > 0 ? ("运行中 " + active.length) : ("空闲 · 热池 " + (telemetry?.warmWorkers || 0));

      const projects = [...new Set([...active, ...recent].map((j) => projectName(j.cwd)).filter(Boolean))].sort();
      const filterJob = (j) => {
        if (projectFilter !== "ALL" && projectName(j.cwd) !== projectFilter) return false;
        if (changedOnly && !(j.changedFiles && j.changedFiles.length > 0) && !(j.changedFilesCount > 0)) return false;
        return true;
      };
      const shownRecent = recent.filter(filterJob).slice(0, 25);

      const routeBadge = (j) => {
        const modelStr = String(j.model || "");
        const r = j.route || (/qwen|strata/i.test(modelStr) ? "local" : modelStr.startsWith("my-codex/") ? "relay" : "subscription");
        if (r === "local") return '<span class="badge b-run">Qwen4 本地 $0</span>';
        if (r === "subscription") return '<span class="badge b-ok">Plus 订阅</span>';
        if (r === "relay") return '<span class="badge b-warn">my-codex 中转</span>';
        return '<span class="badge">' + esc(r) + "</span>";
      };

      const policyBanner = quota ? (() => {
        const isPlus = quota.subscriptionEligible?.isPlusActive ?? (quota.planType === "plus" && quota.mode === "chatgpt_official");
        const pol = quota.routingPolicy || {};
        const inf = quota.inFlightReservation || {};
        const badgeHtml = quota.subscriptionEligible?.ineligibleReason === "subscription_probe_unavailable"
          ? '<span class="badge b-warn">订阅状态未知 · 自动路由回退至中转</span>'
          : isPlus
          ? '<span class="badge b-ok">路由策略：Plus 订阅优先 · 额度不足切中转</span>'
          : '<span class="badge b-warn">路由策略：仅 my-codex 中转站（非 Plus）</span>';
        const subParts = [];
        if (pol.reserve5hPct !== undefined) subParts.push("预留 5h " + pol.reserve5hPct + "% / 周 " + (pol.reserveWeeklyPct ?? 5) + "%");
        subParts.push("Astra 仅中转");
        if (inf.activeJobs > 0) subParts.push("并发预占 " + inf.activeJobs + " 任务 (~" + inf.estimated5hPct + "% 5h)");
        return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' + badgeHtml + '<span style="font-size:11px;color:var(--muted)">' + esc(subParts.join(" · ")) + "</span></div>";
      })() : "";

      const ls = quota?.localStrata || health?.localStrata || null;
      const strataTileHtml = ls
        ? '<div class="gauge" style="justify-content:space-between"><div style="min-width:0"><div style="font-weight:700">Qwen4 本地 ' +
          (ls.available ? '<span class="badge b-ok">在线 ' + esc(ls.latencyMs ?? 0) + "ms</span>" : '<span class="badge b-warn">未启动</span>') +
          '</div><div style="font-size:11px;color:var(--muted)">' + esc(ls.model || "qwen4-35b-a3b-compact") + " · $0 离线</div></div>" +
          '<button class="btn btn-sm' + (ls.available ? " btn-danger" : "") + '" data-strata-act="' + (ls.available ? "stop_strata" : "start_strata") + '">' +
          (ls.available ? "释放显存" : "启动本地") + "</button></div>"
        : "";

      const quotaHtml = quota ? (
        policyBanner +
        '<div class="gauge-row">' +
        (quota.primary ? renderRing(quota.primary.remainingPercent, "5h 剩余", "已用 " + quota.primary.usedPercent + "%") : "") +
        (quota.secondary ? renderRing(quota.secondary.remainingPercent, "周额度剩余", "已用 " + quota.secondary.usedPercent + "%") : "") +
        strataTileHtml +
        (quota.gateway ? '<div class="gauge"><div><div style="font-weight:700">Magpie 网关 ' + (quota.gateway.reachable ? '<span class="badge b-ok">在线 ' + esc(quota.gateway.latencyMs ?? 0) + 'ms</span>' : '<span class="badge b-warn">探测未通过</span>') + '</div><div style="font-size:11px;color:var(--muted)">' + esc(quota.gateway.url || "") + (quota.cached ? " · SWR 缓存" : " · 实时") + "</div></div></div>" : "") +
        (!quota.primary || !quota.secondary ? '<div class="empty">订阅窗口数据不完整</div>' : "") +
        "</div>"
      ) : '<div class="empty">正在读取网关与额度状态...</div>';

      const healthHtml = health ? (
        '<div class="kpi-row">' +
        '<div class="kpi"><div class="kpi-l">协议健康度</div><div class="kpi-v">' + (health.ok ? "OK" : "告警") + '</div><div class="kpi-s">' + esc(health.protocol || "app-server") + "</div></div>" +
        '<div class="kpi"><div class="kpi-l">可用模型 / 默认</div><div class="kpi-v">' + (health.modelCount || 0) + ' 个</div><div class="kpi-s">' + esc(health.pluginDefaultModel || "") + "</div></div>" +
        '<div class="kpi"><div class="kpi-l">持久化会话 / 热池</div><div class="kpi-v">' + sessions.length + " / " + (telemetry?.warmWorkers || 0) + '</div><div class="kpi-s">残留 Worktree: ' + (health.storage?.residualWorktrees ?? 0) + "</div></div>" +
        '<div class="kpi"><div class="kpi-l">Codex 客户端</div><div class="kpi-v" style="font-size:13px">' + esc(health.userAgent || "已连接") + '</div><div class="kpi-s">' + esc(health.nodeVersion || "") + "</div></div>" +
        "</div>"
      ) : '<div class="empty">正在自检环境...</div>';

      const activeHtml = unclaimed.map((job) => '<div class="job-card">待领取 · ' + esc(job.actualStatus || "completed") + ' · ' + esc(job.jobId) + '</div>').join("") + (active.length ? active.map((j) => (
        '<div class="job-card"><div class="job-top"><div><span class="badge b-run">运行中 · ' + esc(j.telemetry?.phase || "running") + '</span> <strong class="mono">' + esc(j.model || "") + '</strong> ' + routeBadge(j) + ' <span class="badge">' + esc(j.sandbox || "") + '</span></div>' +
        '<div><span class="mono" style="margin-right:8px;color:var(--muted)">' + fmtDur(j.elapsedMs) + '</span><button class="btn btn-sm btn-danger" data-cancel-job="' + esc(j.jobId) + '">中断任务</button></div></div>' +
        '<div style="font-size:11.5px;color:var(--muted)">' + esc(j.cwd || "") + (j.sessionKey ? " · #" + esc(j.sessionKey) : "") + "</div></div>"
      )).join("") : '<div class="empty">当前没有运行中的后台任务</div>');

      const recentHtml = shownRecent.length ? shownRecent.map((j) => {
        const files = Array.isArray(j.changedFiles) ? j.changedFiles : [];
        const chipsHtml = files.length ? '<div class="chips">' + files.slice(0, 12).map((f) => {
          const st = String(f.status || "M");
          const code = st === "??" ? "A" : st[0].toUpperCase();
          const cls = code === "A" ? "fs-a" : code === "D" ? "fs-d" : "fs-m";
          return '<button type="button" class="file-chip" data-open-cwd="' + esc(j.repoRoot || j.worktreePath || j.originRepoRoot || j.cwd || "") + '" data-open-file="' + esc(f.path) + '"><span class="' + cls + '">' + esc(code) + "</span><span>" + esc(f.path) + "</span></button>";
        }).join("") + "</div>" : "";
        const applyKey = "apply:" + j.jobId;
        const cleanKey = "clean:" + j.jobId;
        const wtBtn = j.worktreePath && j.kind !== "review" && j.status !== "running"
          ? '<button class="btn btn-sm" data-check-wt="' + esc(j.jobId) + '" style="margin-right:4px">检查合入</button>' +
            '<button class="btn btn-sm" data-verify-wt="' + esc(j.jobId) + '" style="margin-right:4px">组合验证</button>' +
            '<button class="btn btn-sm" data-apply-wt="' + esc(j.jobId) + '" style="margin-right:4px">' + (confirmKey === applyKey ? "确认合入?" : "合入主仓") + "</button>" +
            '<button class="btn btn-sm btn-danger" data-clean-wt="' + esc(j.jobId) + '">' + (confirmKey === cleanKey ? "确认强删?" : "清理 Worktree") + "</button>"
          : "";
        const progress = [j.workflow?.runLabel, j.workflow?.label, j.workflow?.durationLabel, ...(j.workflow?.attemptLabels || [])]
          .filter(Boolean).map(line => '<div style="margin-top:4px;font-size:12px">' + esc(line) + '</div>').join("");
        const stCls = j.ok ? "b-ok" : j.status === "cancelled" ? "b-warn" : "b-err";
        return '<div class="job-card"><div class="job-top"><div><span class="badge ' + stCls + '">' + esc(j.failureKind || j.status) + '</span> <strong class="mono">' + esc(j.model || "") + '</strong> ' + routeBadge(j) + ' <span class="badge">' + esc(j.sandbox || "") + '</span>' + (j.sessionKey ? ' <span class="badge">#' + esc(j.sessionKey) + "</span>" : "") + '</div><div><span class="mono" style="margin-right:8px;color:var(--muted)">' + fmtDur(j.durationMs) + "</span>" + wtBtn + '</div></div><div style="font-size:11.5px;color:var(--muted)">' + esc(j.cwd || "") + "</div>" + progress + (j.unread ? '<div>待续读 ' + esc(j.unread.remainingChars) + ' 字符</div>' : '') + chipsHtml + (j.diffStat ? '<pre class="diff-pre">' + colorDiff(j.diffStat) + "</pre>" : "") + "</div>";
      }).join("") : '<div class="empty">暂无符合筛选条件的历史任务</div>';

      const rootEl = document.getElementById("root");
      const scrollY = window.scrollY;
      rootEl.innerHTML =
        '<div class="grid-2"><section class="card"><div class="card-head"><span>网关与额度（SWR 缓存）</span></div>' + quotaHtml + '</section>' +
        '<section class="card"><div class="card-head"><span>环境健康自检（Doctor）</span></div>' + healthHtml + "</section></div>" +
        (telemetry?.runs?.length ? '<section class="card"><div class="card-head">需求进度</div>' +
          telemetry.runs.slice(0, 5).map(run => '<div class="job-card">' + esc(run.label) +
            '<div class="mono">' + esc(run.runId) + '</div></div>').join("") + '</section>' : "") +
        '<section class="card"><div class="card-head"><span>实时运行任务（' + active.length + "）</span></div>" + activeHtml + "</section>" +
        '<section class="card"><div class="card-head"><span>最近任务与改动文件（点击芯片在侧栏打开）</span><div class="filter-bar"><select id="proj-filter"><option value="ALL">全部项目</option>' + projects.map((p) => '<option value="' + esc(p) + '"' + (projectFilter === p ? " selected" : "") + ">" + esc(p) + "</option>").join("") + '</select><button id="changed-only-btn" class="btn btn-sm">' + (changedOnly ? "✓ 仅看有改动" : "仅看有改动") + "</button></div></div>" + recentHtml + "</section>";
      window.scrollTo(0, scrollY);

      const pf = document.getElementById("proj-filter");
      if (pf) pf.onchange = () => { projectFilter = pf.value; render(true); };
      const co = document.getElementById("changed-only-btn");
      if (co) co.onclick = () => { changedOnly = !changedOnly; render(true); };
      rootEl.querySelectorAll("[data-open-file]").forEach((btn) => {
        btn.onclick = () => openFile(btn.dataset.openCwd || "", btn.dataset.openFile || "");
      });
      rootEl.querySelectorAll("[data-strata-act]").forEach((btn) => {
        btn.onclick = async () => {
          const act = btn.dataset.strataAct;
          btn.disabled = true;
          try {
            const res = await callAppTool("subagent_app_control", { action: act, force: true });
            showToast(res?.ok ? (act === "stop_strata" ? "本地 Qwen4 显存已释放" : "本地 Qwen4 已就绪") : ("操作失败: " + (res?.error || "")));
            await refreshAll(true);
          } catch (e) {
            showToast("操作失败: " + e.message);
          } finally {
            btn.disabled = false;
          }
        };
      });
      rootEl.querySelectorAll("[data-cancel-job]").forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            const res = await callAppTool("subagent_app_control", { action: "cancel_job", jobId: btn.dataset.cancelJob });
            showToast(res?.ok ? "已发送中断指令" : ("中断失败: " + (res?.error || "")));
            await refreshAll(false);
          } catch (e) {
            showToast("中断失败: " + e.message);
          } finally {
            btn.disabled = false;
          }
        };
      });
      rootEl.querySelectorAll("[data-check-wt]").forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            const res = await callAppTool("subagent_app_control", { action: "integrate_worktree", jobId: btn.dataset.checkWt, mode: "check" });
            showToast(res?.ok && res.canApply ? (res.noop ? "Worktree 无新增改动" : ("冲突检测通过（" + (res.changedFiles?.length || 0) + " 文件）")) : ("暂不可合入 " + (res?.error || "请核实交付和测试证据")));
          } catch (e) {
            showToast("检测失败: " + e.message);
          } finally {
            btn.disabled = false;
          }
        };
      });
      rootEl.querySelectorAll("[data-verify-wt]").forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            const res = await callAppTool("subagent_app_control", { action: "integrate_worktree", jobId: btn.dataset.verifyWt, mode: "verify" });
            showToast(res?.ok ? "已提交组合验证，请在完成后检查合入" : res?.error || "验证未启动");
          } finally { btn.disabled = false; }
        };
      });
      rootEl.querySelectorAll("[data-apply-wt]").forEach((btn) => {
        btn.onclick = async () => {
          const jobId = btn.dataset.applyWt;
          const key = "apply:" + jobId;
          if (confirmKey !== key) {
            armConfirm(key);
            showToast("再次点击“确认合入?”将补丁应用到主仓");
            return;
          }
          armConfirm(null);
          btn.disabled = true;
          try {
            const res = await callAppTool("subagent_app_control", { action: "integrate_worktree", jobId, mode: "apply", cleanupAfter: false });
            showToast(res?.ok ? "已合入主仓" : ((res?.applied ? "已合入，目标待复核 " : "合入失败: ") + (res?.error || "")));
            await refreshAll(false);
          } catch (e) {
            showToast("合入失败: " + e.message);
          } finally {
            btn.disabled = false;
          }
        };
      });
      rootEl.querySelectorAll("[data-clean-wt]").forEach((btn) => {
        btn.onclick = async () => {
          const jobId = btn.dataset.cleanWt;
          const key = "clean:" + jobId;
          const force = confirmKey === key;
          btn.disabled = true;
          try {
            const res = await callAppTool("subagent_app_control", { action: "cleanup_worktree", jobId, force });
            if (res && res.ok === false && !force && /modified|untracked|dirty|force|unintegrated|未合入/i.test(String(res.error || ""))) {
              armConfirm(key);
              showToast("含未提交或未合入改动：再次点击“确认强删?”将强制删除");
              return;
            }
            armConfirm(null);
            showToast(res?.removed ? "Worktree 已清理" : (res?.error || res?.message || "已处理"));
            await refreshAll(false);
          } catch (e) {
            showToast("清理失败: " + e.message);
          } finally {
            btn.disabled = false;
          }
        };
      });
    }

    async function refreshAll(forceQuota = false) {
      if (!hostConnected) return;
      try {
        telemetry = await callAppTool("subagent_app_telemetry", { allConversations: true });
        render(false);
      } catch {}
      if (forceQuota || (!quotaRequest && Date.now() >= nextQuotaRefreshAt)) {
        const request = callAppTool("subagent_app_quota", { force: forceQuota });
        quotaRequest = request;
        request.then((value) => {
          if (quotaRequest !== request) return;
          quota = value;
          const ageMs = (quota?.cacheAgeSec || 0) * 1000;
          const delayMs = quota?.stale ? 3000 : Math.max(3000, QUOTA_TTL_MS - ageMs);
          nextQuotaRefreshAt = Date.now() + delayMs;
          render(false);
        }).catch(() => {
          if (quotaRequest === request) nextQuotaRefreshAt = Date.now() + 3000;
        }).finally(() => {
          if (quotaRequest === request) quotaRequest = null;
        });
      }
      if (!health) {
        callAppTool("subagent_app_health", {}).then((h) => { health = h; render(false); }).catch(() => {});
      }
    }

    document.getElementById("refresh-btn").onclick = () => refreshAll(false);
    document.getElementById("refresh-quota-btn").onclick = () => { health = null; refreshAll(true); };

    async function boot() {
      try {
        const init = await requestHost("ui/initialize", {
          appInfo: { name: "Subagent Hub Monitor", version: "${HUB_VERSION}" },
          appCapabilities: {},
          protocolVersion: "2026-01-26",
        }, 5000);
        hostConnected = true;
        applyHostContext(init?.hostContext);
        postRpc({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      } catch {
        const badge = document.getElementById("live-badge");
        if (badge) badge.textContent = "待接入宿主";
        const rootEl = document.getElementById("root");
        if (rootEl) {
          rootEl.innerHTML = '<section class="card"><div class="empty">当前未连接 MCP App 宿主。请在 Antigravity 右侧栏打开主力 <strong>子代理调度台</strong>（<code class="mono">sidecar://subagent-hub/subagent_viz/</code>）。</div></section>';
        }
        return;
      }
      await refreshAll(false);
      setInterval(() => {
        if (hostConnected && document.visibilityState === "visible") refreshAll(false);
      }, 3000);
      document.addEventListener("visibilitychange", () => {
        if (hostConnected && document.visibilityState === "visible") refreshAll(false);
      });
    }

    boot();
  })();
  </script>
</body>
</html>`;
}
