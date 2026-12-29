import { readFileSync } from 'node:fs';
import { createDashboard } from './dashboard-ui.mjs';

export const UI_VERSION = 31;
const dashboardCss = readFileSync(new URL('./dashboard.css', import.meta.url), 'utf8');

export function buildUiHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" translate="no">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Subagent Hub 调度台</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: var(--color-background-primary, var(--vscode-sideBar-background, #14161a));
      --bg-elevated: var(--color-background-secondary, var(--vscode-editorWidget-background, #1b1e24));
      --bg-card: var(--color-background-tertiary, #22262e);
      --border: var(--color-border-primary, rgba(255, 255, 255, 0.09));
      --border-strong: rgba(255, 255, 255, 0.16);
      --text: var(--color-text-primary, var(--vscode-foreground, #e6e8ec));
      --text-dim: var(--color-text-secondary, #9aa2b1);
      --text-muted: var(--color-text-tertiary, #6d7584);
      --accent: #3b82f6;
      --accent-soft: rgba(59, 130, 246, 0.14);
      --ok: #10b981;
      --ok-soft: rgba(16, 185, 129, 0.15);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.16);
      --err: #ef4444;
      --err-soft: rgba(239, 68, 68, 0.15);
      --purple: #a855f7;
      --purple-soft: rgba(168, 85, 247, 0.16);
      --cache: #06b6d4;
      --radius: 8px;
      --gemini-ring: linear-gradient(135deg, #6366f1, #a855f7, #ec4899);
      --gpt-ring: linear-gradient(135deg, #93c5fd, #e0e7ff, #c4b5fd);
      --chat-canvas: rgba(9, 11, 16, 0.45);
      --bubble-gemini-bg: linear-gradient(135deg, rgba(99, 102, 241, 0.24), rgba(168, 85, 247, 0.18));
      --bubble-gemini-border: rgba(139, 92, 246, 0.36);
      --bubble-gpt-bg: rgba(34, 39, 50, 0.94);
      --bubble-gpt-border: rgba(148, 163, 184, 0.22);
      --bubble-shadow: 0 2px 8px rgba(0, 0, 0, 0.22);
      --font-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif);
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    @media (prefers-color-scheme: light) {
      :root {
        color-scheme: light;
        --bg: var(--color-background-primary, #f6f7f9);
        --bg-elevated: var(--color-background-secondary, #ffffff);
        --bg-card: var(--color-background-tertiary, #f0f2f5);
        --border: var(--color-border-primary, rgba(15, 23, 42, 0.09));
        --border-strong: rgba(15, 23, 42, 0.18);
        --text: var(--color-text-primary, #111827);
        --text-dim: var(--color-text-secondary, #4b5563);
        --text-muted: var(--color-text-tertiary, #828b99);
        --chat-canvas: #eef1f7;
        --bubble-gemini-bg: linear-gradient(135deg, #e7e8ff, #f1e8ff);
        --bubble-gemini-border: rgba(99, 102, 241, 0.28);
        --bubble-gpt-bg: #ffffff;
        --bubble-gpt-border: rgba(15, 23, 42, 0.11);
        --bubble-shadow: 0 1px 4px rgba(15, 23, 42, 0.08);
      }
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 12.5px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    /* Sleek thin scrollbars across all containers (eliminates clunky native Windows light bars) */
    * {
      scrollbar-width: thin;
      scrollbar-color: rgba(148, 163, 184, 0.24) transparent;
    }
    *::-webkit-scrollbar {
      width: 5px;
      height: 5px;
    }
    *::-webkit-scrollbar-track {
      background: transparent;
    }
    *::-webkit-scrollbar-thumb {
      background: rgba(148, 163, 184, 0.22);
      border-radius: 999px;
    }
    *::-webkit-scrollbar-thumb:hover {
      background: rgba(148, 163, 184, 0.45);
    }
    *::-webkit-scrollbar-button,
    *::-webkit-scrollbar-corner {
      display: none;
      background: transparent;
    }
    @media (prefers-color-scheme: light) {
      * {
        scrollbar-color: rgba(100, 116, 139, 0.28) transparent;
      }
      *::-webkit-scrollbar-thumb {
        background: rgba(100, 116, 139, 0.24);
      }
      *::-webkit-scrollbar-thumb:hover {
        background: rgba(100, 116, 139, 0.48);
      }
    }

    .app {
      display: flex;
      flex-direction: column;
      min-height: 100vh;
    }

    /* Sticky Top Header */
    .header {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
      padding: 10px 12px 0;
    }

    .header-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .brand-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--text-muted);
      flex-shrink: 0;
    }
    .brand-dot.live {
      background: var(--ok);
      box-shadow: 0 0 0 3px var(--ok-soft);
      animation: pulse 1.6s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.45; }
    }

    .brand-title {
      font-weight: 700;
      font-size: 13.5px;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .header-controls {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .seg-group {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-elevated);
      overflow: hidden;
    }

    .seg-btn {
      border: none;
      background: transparent;
      color: var(--text-dim);
      font-size: 11px;
      font-weight: 600;
      padding: 3px 8px;
      cursor: pointer;
    }

    .seg-btn + .seg-btn { border-left: 1px solid var(--border); }
    .seg-btn.active {
      background: var(--accent-soft);
      color: var(--accent);
    }

    .icon-btn {
      border: 1px solid var(--border);
      background: var(--bg-elevated);
      color: var(--text-dim);
      border-radius: 6px;
      width: 24px;
      height: 24px;
      display: grid;
      place-items: center;
      cursor: pointer;
    }
    .icon-btn:hover { color: var(--text); border-color: var(--border-strong); }

    .tabs {
      display: flex;
      gap: 4px;
    }

    .tab-btn {
      border: none;
      background: transparent;
      color: var(--text-dim);
      font-size: 12px;
      font-weight: 600;
      padding: 6px 10px;
      border-bottom: 2px solid transparent;
      cursor: pointer;
    }
    .tab-btn.active {
      color: var(--text);
      border-bottom-color: var(--accent);
    }

    .content {
      padding: 10px 12px 24px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .scope-banner {
      font-size: 11px;
      color: var(--text-dim);
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 8px;
    }

    .card {
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 11px;
    }

    .card-title {
      font-size: 11.5px;
      font-weight: 700;
      color: var(--text-dim);
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    /* Badges */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 4px;
      border: 1px solid transparent;
      white-space: nowrap;
    }
    .b-ok { background: var(--ok-soft); color: var(--ok); }
    .b-run { background: var(--accent-soft); color: var(--accent); }
    .b-err { background: var(--err-soft); color: var(--err); }
    .b-warn { background: var(--warn-soft); color: var(--warn); }
    .b-purple { background: var(--purple-soft); color: var(--purple); }
    .b-muted { background: var(--bg-card); color: var(--text-dim); border-color: var(--border); }

    /* Job Picker List */
    .job-list { display: grid; min-width: 0; gap: 2px; }
    .job-mini-av {
      width: 24px;
      height: 24px;
      border-radius: 7px;
      flex-shrink: 0;
      padding: 1.5px;
      background: var(--gpt-ring);
      position: relative;
      overflow: hidden;
    }
    .job-mini-av img {
      width: 100%;
      height: 100%;
      border-radius: 6px;
      object-fit: cover;
      display: block;
      background: var(--bg-elevated);
    }
    .job-mini-av.tone-run { background: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
    .job-mini-av.tone-ok { background: var(--ok); }
    .job-mini-av.tone-warn { background: var(--warn); }
    .job-mini-av.tone-err { background: var(--err); }
    /* Inspector Header & Token Bar */
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px 10px;
      font-size: 11.5px;
      margin-bottom: 9px;
    }
    .meta-item {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .meta-k { font-size: 10.5px; color: var(--text-muted); }
    .meta-v {
      font-family: var(--font-mono);
      font-size: 11px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .token-box {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 9px;
    }
    .token-head {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      margin-bottom: 5px;
      font-variant-numeric: tabular-nums;
    }
    .token-bar {
      height: 7px;
      border-radius: 999px;
      background: rgba(128, 128, 128, 0.16);
      overflow: hidden;
      display: flex;
    }
    .t-seg-read { background: var(--cache); }
    .t-seg-uncached { background: var(--warn); }
    .t-seg-out { background: var(--purple); }

    .token-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 6px;
      font-size: 10.5px;
      color: var(--text-dim);
      font-variant-numeric: tabular-nums;
    }
    .dot-i {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 2px;
      margin-right: 4px;
    }

    /* Sub-tabs & Filter Chips */
    .sub-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }

    .chip-row {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .chip {
      border: 1px solid var(--border);
      background: var(--bg-card);
      color: var(--text-dim);
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      cursor: pointer;
    }
    .chip.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }

    /* Telegram / QQ / WeChat Style Chat Stream */
    .chat-room-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 9px;
      margin-bottom: 8px;
      border-radius: 9px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .chat-duo {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .chat-duo-avs {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .chat-duo-link {
      font-size: 11px;
      color: var(--text-muted);
      font-weight: 700;
    }
    .chat-duo-link.live {
      color: var(--accent);
      animation: pulse 1.3s ease-in-out infinite;
    }
    .chat-duo-meta {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .chat-duo-title {
      font-size: 11.5px;
      font-weight: 700;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .chat-duo-sub {
      font-size: 10.5px;
      color: var(--text-dim);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .chat-stream {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 12px 10px 14px;
      border-radius: 10px;
      background: var(--chat-canvas);
      border: 1px solid var(--border);
    }

    .chat-row {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      width: 100%;
    }
    .chat-row.from-gemini {
      flex-direction: row-reverse;
    }
    .chat-row.from-gpt {
      flex-direction: row;
    }

    .chat-av-btn {
      width: 52px;
      height: 52px;
      border-radius: 14px;
      padding: 2px;
      border: none;
      background: var(--gpt-ring);
      cursor: pointer;
      flex-shrink: 0;
      position: relative;
      box-shadow: 0 3px 10px rgba(0, 0, 0, 0.24);
      transition: transform 0.16s ease, box-shadow 0.16s ease;
    }
    .chat-av-btn.sm {
      width: 38px;
      height: 38px;
      border-radius: 11px;
      padding: 1.5px;
    }
    .chat-av-btn:hover {
      transform: translateY(-1px) scale(1.06);
      box-shadow: 0 6px 16px rgba(0, 0, 0, 0.34);
    }
    .chat-av-btn img {
      width: 100%;
      height: 100%;
      border-radius: 12px;
      object-fit: cover;
      display: block;
      background: var(--bg-elevated);
    }
    .chat-av-btn.sm img {
      border-radius: 9.5px;
    }
    .chat-av-fallback {
      width: 100%;
      height: 100%;
      border-radius: 12px;
      display: grid;
      place-items: center;
      font-size: 14px;
      font-weight: 800;
      background: var(--bg-elevated);
      color: var(--text);
    }
    .chat-av-btn.tone-gemini { background: var(--gemini-ring); }
    .chat-av-btn.tone-gpt { background: var(--gpt-ring); }
    .chat-av-btn.tone-qwen { background: linear-gradient(135deg, #38bdf8, #4f46e5); }
    .badge.b-local { background: rgba(56, 189, 248, 0.14); color: #0284c7; border: 1px solid rgba(56, 189, 248, 0.35); }
    @media (prefers-color-scheme: dark) {
      .badge.b-local { color: #7dd3fc; background: rgba(56, 189, 248, 0.16); }
    }
    .chat-av-btn.tone-run {
      background: linear-gradient(135deg, #38bdf8, #6366f1);
      box-shadow: 0 0 0 3px var(--accent-soft);
      animation: avPulse 1.8s ease-in-out infinite;
    }
    .chat-av-btn.tone-ok { background: linear-gradient(135deg, #34d399, #10b981); }
    .chat-av-btn.tone-warn { background: linear-gradient(135deg, #fbbf24, #f59e0b); }
    .chat-av-btn.tone-err { background: linear-gradient(135deg, #f87171, #ef4444); }

    @keyframes avPulse {
      0%, 100% { box-shadow: 0 0 0 2px var(--accent-soft); }
      50% { box-shadow: 0 0 0 5px rgba(59, 130, 246, 0.25); }
    }

    .chat-col {
      display: flex;
      flex-direction: column;
      max-width: calc(100% - 66px);
      min-width: 0;
    }
    .chat-row.from-gemini .chat-col {
      align-items: flex-end;
    }
    .chat-row.from-gpt .chat-col {
      align-items: flex-start;
    }

    .chat-meta {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10.5px;
      color: var(--text-dim);
      margin-bottom: 3px;
      padding: 0 2px;
      flex-wrap: wrap;
    }
    .chat-row.from-gemini .chat-meta {
      justify-content: flex-end;
    }
    .chat-sender {
      font-weight: 700;
      color: var(--text);
    }
    .chat-mood-tag {
      font-size: 9.5px;
      font-weight: 600;
      padding: 0 5px;
      border-radius: 999px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-dim);
    }
    .chat-mood-tag.t-ok { background: var(--ok-soft); border-color: rgba(16, 185, 129, 0.35); color: var(--ok); }
    .chat-mood-tag.t-run { background: var(--accent-soft); border-color: rgba(59, 130, 246, 0.35); color: var(--accent); }
    .chat-mood-tag.t-warn { background: var(--warn-soft); border-color: rgba(245, 158, 11, 0.38); color: var(--warn); }
    .chat-mood-tag.t-err { background: var(--err-soft); border-color: rgba(239, 68, 68, 0.38); color: var(--err); }

    .chat-bubble {
      position: relative;
      padding: 8px 11px;
      font-size: 12px;
      line-height: 1.55;
      white-space: normal;
      box-shadow: var(--bubble-shadow);
      max-width: 100%;
    }
    .chat-bubble-body {
      position: relative;
      white-space: normal;
      word-break: break-word;
    }
    .md-p {
      margin: 0 0 6px;
    }
    .md-p:last-child { margin-bottom: 0; }
    .md-h {
      font-weight: 700;
      color: var(--text);
      margin: 8px 0 4px;
      line-height: 1.4;
    }
    .md-h:first-child { margin-top: 0; }
    .md-h1 { font-size: 13.5px; }
    .md-h2 { font-size: 13px; }
    .md-h3 { font-size: 12.5px; }
    .md-h4 { font-size: 12px; color: var(--text-dim); }
    .md-list {
      margin: 3px 0 6px;
      padding-left: 18px;
    }
    .md-list:last-child { margin-bottom: 0; }
    .md-list li {
      margin: 2px 0;
      line-height: 1.52;
    }
    .md-list li.md-li-sub {
      margin-left: 12px;
      list-style-type: circle;
    }
    .md-code {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(148, 163, 184, 0.16);
      border: 1px solid rgba(148, 163, 184, 0.2);
      color: var(--text);
      word-break: break-all;
    }
    .md-pre {
      position: relative;
      margin: 6px 0;
      padding: 8px 10px;
      border-radius: 7px;
      background: rgba(9, 11, 16, 0.55);
      border: 1px solid var(--border);
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 11px;
      line-height: 1.48;
      white-space: pre;
      color: var(--text);
    }
    @media (prefers-color-scheme: light) {
      .md-pre { background: rgba(15, 23, 42, 0.05); }
    }
    .md-pre:last-child { margin-bottom: 0; }
    .md-lang {
      display: inline-block;
      font-size: 9.5px;
      color: var(--text-muted);
      margin-bottom: 4px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .md-quote {
      margin: 5px 0;
      padding: 4px 9px;
      border-left: 2.5px solid var(--accent);
      background: rgba(59, 130, 246, 0.07);
      border-radius: 0 6px 6px 0;
      color: var(--text-dim);
    }
    .md-quote:last-child { margin-bottom: 0; }
    .md-hr {
      border: none;
      border-top: 1px solid var(--border);
      margin: 7px 0;
    }
    .md-link {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 2px;
      word-break: break-all;
    }
    .md-link:hover { opacity: 0.85; }
    .md-file-link {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      border: 1px solid rgba(59, 130, 246, 0.3);
      background: rgba(59, 130, 246, 0.1);
      color: var(--accent);
      font-family: var(--font-mono);
      font-size: 10.5px;
      line-height: 1.3;
      padding: 0 5px;
      border-radius: 4px;
      cursor: pointer;
      vertical-align: baseline;
    }
    .md-file-link:hover {
      border-color: var(--accent);
      background: rgba(59, 130, 246, 0.18);
    }
    .md-table-wrap {
      margin: 6px 0;
      overflow-x: auto;
    }
    .md-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
    }
    .md-table th, .md-table td {
      border: 1px solid var(--border);
      padding: 4px 7px;
      text-align: left;
    }
    .md-table th {
      background: rgba(148, 163, 184, 0.1);
      font-weight: 700;
      color: var(--text);
    }
    .seq-orig-label {
      font-weight: 700;
      margin-bottom: 3px;
      color: var(--text-dim);
    }
    .chat-bubble.is-collapsible:not(.is-expanded) .chat-bubble-body {
      max-height: 168px;
      overflow: hidden;
      -webkit-mask-image: linear-gradient(to bottom, #000 72%, transparent 100%);
      mask-image: linear-gradient(to bottom, #000 72%, transparent 100%);
    }
    .bubble-expand-bar {
      display: flex;
      justify-content: flex-end;
      margin-top: 4px;
      padding-top: 4px;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
    }
    .bubble-expand-btn {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      border: none;
      background: transparent;
      color: var(--text-dim);
      font-size: 10.5px;
      font-weight: 600;
      padding: 0 2px;
      cursor: pointer;
      transition: color 0.15s ease;
    }
    .bubble-expand-btn:hover {
      color: var(--accent);
    }
    .chat-row.from-gemini .chat-bubble {
      background: var(--bubble-gemini-bg);
      border: 1px solid var(--bubble-gemini-border);
      border-radius: 14px 4px 14px 14px;
    }
    .chat-row.from-gpt .chat-bubble {
      background: var(--bubble-gpt-bg);
      border: 1px solid var(--bubble-gpt-border);
      border-radius: 4px 14px 14px 14px;
    }
    .chat-bubble.st-steer {
      border-color: rgba(245, 158, 11, 0.55);
      box-shadow: 0 0 0 1px rgba(245, 158, 11, 0.16), var(--bubble-shadow);
    }
    .chat-bubble.st-timeout {
      border-color: rgba(245, 158, 11, 0.55);
      background: linear-gradient(135deg, rgba(245, 158, 11, 0.14), var(--bubble-gpt-bg));
    }
    .chat-bubble.st-error {
      border-color: rgba(239, 68, 68, 0.52);
      background: linear-gradient(135deg, rgba(239, 68, 68, 0.13), var(--bubble-gpt-bg));
    }
    .chat-bubble.st-success {
      border-color: rgba(16, 185, 129, 0.36);
    }
    .chat-bubble.st-running {
      border-color: rgba(59, 130, 246, 0.45);
    }
    .chat-bubble.st-ack {
      border-color: rgba(168, 85, 247, 0.44);
    }
    .chat-bubble.st-accept {
      border-color: rgba(16, 185, 129, 0.48);
      box-shadow: 0 0 0 1px rgba(16, 185, 129, 0.14), var(--bubble-shadow);
    }

    .chat-sys-row {
      display: flex;
      justify-content: center;
      margin: 2px 0;
    }
    .chat-sys-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 10.5px;
      color: var(--text-dim);
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 10px;
      max-width: 94%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .chat-sys-pill.warn {
      color: var(--warn);
      border-color: rgba(245, 158, 11, 0.35);
      background: var(--warn-soft);
    }

    .typing-row {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 11.5px;
      color: var(--text);
    }
    .typing-dots {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      height: 14px;
    }
    .typing-dots i {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--accent);
      display: block;
      animation: typingBounce 1.2s ease-in-out infinite;
    }
    .typing-dots i:nth-child(2) { animation-delay: 0.18s; }
    .typing-dots i:nth-child(3) { animation-delay: 0.36s; }
    @keyframes typingBounce {
      0%, 80%, 100% { transform: translateY(0); opacity: 0.4; }
      40% { transform: translateY(-4px); opacity: 1; }
    }
    .live-act-line {
      margin-top: 4px;
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--text-dim);
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* Codex-Desktop-style Thinking & Progress Timeline inside GPT bubbles */
    .think-box {
      margin-bottom: 8px;
      padding-bottom: 7px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.16);
    }
    .think-toggle-btn {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      border: 1px solid rgba(168, 85, 247, 0.24);
      background: rgba(168, 85, 247, 0.08);
      color: var(--text-dim);
      border-radius: 7px;
      padding: 4px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      text-align: left;
      transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
    }
    .think-toggle-btn:hover {
      color: var(--text);
      border-color: rgba(168, 85, 247, 0.45);
      background: rgba(168, 85, 247, 0.14);
    }
    .think-timeline {
      margin: 7px 0 2px 5px;
      padding-left: 10px;
      border-left: 1.5px solid rgba(148, 163, 184, 0.24);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .think-step-commentary {
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--text);
      white-space: normal;
      word-break: break-word;
    }
    .think-step-think {
      font-size: 11px;
      line-height: 1.48;
      color: var(--text-dim);
      background: rgba(168, 85, 247, 0.08);
      border: 1px solid rgba(168, 85, 247, 0.2);
      border-radius: 7px;
      padding: 5px 8px;
      white-space: normal;
      word-break: break-word;
    }
    .think-step-kicker {
      display: block;
      font-size: 9.5px;
      font-weight: 700;
      color: var(--purple);
      margin-bottom: 2px;
      letter-spacing: 0.02em;
    }
    .think-step-action {
      font-size: 10.5px;
      color: var(--text-muted);
    }
    .think-step-action summary {
      cursor: pointer;
      list-style: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 0;
      user-select: none;
    }
    .think-step-action summary::-webkit-details-marker { display: none; }
    .think-step-action summary:hover { color: var(--text-dim); }
    .think-step-code {
      margin-top: 3px;
      padding: 4px 7px;
      border-radius: 5px;
      background: rgba(0, 0, 0, 0.22);
      border: 1px solid var(--border);
      font-family: var(--font-mono);
      font-size: 10px;
      color: var(--text-dim);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .live-think-box {
      margin-top: 6px;
      padding: 6px 8px;
      border-radius: 7px;
      background: rgba(168, 85, 247, 0.09);
      border: 1px solid rgba(168, 85, 247, 0.24);
      font-size: 11px;
      line-height: 1.48;
      color: var(--text);
      white-space: normal;
      word-break: break-word;
    }

    .chat-attach-wrap {
      padding-left: 62px;
      margin-top: -2px;
    }

    /* Avatar Lightbox Preview */
    .av-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 120;
      background: rgba(8, 10, 16, 0.72);
      backdrop-filter: blur(6px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px;
    }
    .av-modal-backdrop[hidden] { display: none; }
    .av-modal-card {
      background: var(--bg-elevated);
      border: 1px solid var(--border-strong);
      border-radius: 14px;
      padding: 14px;
      width: min(280px, 92vw);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
    }
    .av-modal-img {
      width: 210px;
      height: 210px;
      border-radius: 16px;
      object-fit: cover;
      border: 2px solid var(--border-strong);
      background: var(--bg-card);
    }
    .av-modal-title {
      font-size: 13px;
      font-weight: 700;
      color: var(--text);
    }
    .av-modal-mood {
      font-size: 11px;
      color: var(--text-dim);
    }
    .seq-time {
      color: var(--text-muted);
      font-family: var(--font-mono);
      font-size: 10px;
    }

    /* Trace Events */
    .trace-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 400px;
      overflow-y: auto;
    }
    .trace-row {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 5px 8px;
      font-size: 11px;
    }
    .trace-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 2px;
    }
    .trace-text {
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--text-dim);
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 84px;
      overflow: hidden;
    }
    .trace-row.expanded .trace-text { max-height: none; }

    /* Waterfall View */
    .wf-group {
      margin-bottom: 10px;
    }
    .wf-group-head {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: var(--text-dim);
      margin-bottom: 6px;
      font-family: var(--font-mono);
    }
    .wf-row {
      margin-bottom: 7px;
      cursor: pointer;
    }
    .wf-row-label {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      margin-bottom: 3px;
    }
    .wf-track {
      height: 14px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 4px;
      position: relative;
      overflow: hidden;
    }
    .wf-bar {
      position: absolute;
      top: 1px;
      bottom: 1px;
      border-radius: 3px;
      min-width: 6px;
      background: var(--accent);
    }
    .wf-bar.ok { background: var(--ok); }
    .wf-bar.err { background: var(--err); }
    .wf-bar.run { background: var(--accent); }

    /* Stats Dashboard */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .kpi-card {
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 9px 10px;
    }
    .kpi-label { font-size: 11px; color: var(--text-muted); }
    .kpi-val {
      font-size: 18px;
      font-weight: 700;
      margin: 2px 0;
      font-variant-numeric: tabular-nums;
    }
    .kpi-sub { font-size: 10.5px; color: var(--text-dim); font-variant-numeric: tabular-nums; }

    .stat-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
    }
    .stat-table th, .stat-table td {
      text-align: left;
      padding: 5px 4px;
      border-bottom: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }
    .stat-table th { color: var(--text-muted); font-weight: 600; }

    .empty-state {
      text-align: center;
      padding: 28px 16px;
      color: var(--text-dim);
      font-size: 12px;
      line-height: 1.7;
    }

    .diff-box {
      font-family: var(--font-mono);
      font-size: 10.5px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      white-space: pre-wrap;
      word-break: break-word;
      margin-top: 6px;
    }

    /* Cost & Multiplier */
    .cost-hero {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
      flex-wrap: wrap;
    }
    .cost-main-val {
      font-size: 20px;
      font-weight: 700;
      color: var(--ok);
      font-variant-numeric: tabular-nums;
    }
    .cost-official-ref {
      font-size: 11px;
      color: var(--text-dim);
      font-variant-numeric: tabular-nums;
    }
    .multiplier-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding-top: 8px;
      margin-top: 8px;
      border-top: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .multiplier-input-wrap {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .multiplier-input {
      width: 64px;
      padding: 3px 6px;
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      background: var(--bg-card);
      color: var(--text);
      font-family: var(--font-mono);
      font-size: 11.5px;
      outline: none;
    }
    .multiplier-input:focus {
      border-color: var(--accent);
    }
    .apply-btn {
      border: 1px solid var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 11px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 5px;
      cursor: pointer;
    }
    .rate-note {
      font-size: 10.5px;
      color: var(--text-muted);
      line-height: 1.5;
      padding: 2px 2px 0;
    }

    /* Translation Controls */
    .trans-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 6px 8px;
      margin-bottom: 8px;
      border-radius: 6px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .trans-left, .trans-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .trans-meta {
      font-size: 10.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }
    .mini-btn {
      border: 1px solid var(--border-strong);
      background: var(--bg-elevated);
      color: var(--text-dim);
      font-size: 10.5px;
      font-weight: 500;
      padding: 2px 7px;
      border-radius: 4px;
      cursor: pointer;
    }
    .mini-btn:hover { color: var(--text); border-color: var(--accent); }
    .mini-btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }
    .mini-btn:disabled { opacity: 0.55; cursor: wait; }
    .seq-orig {
      margin-top: 6px;
      padding-top: 5px;
      border-top: 1px dashed var(--border);
      font-size: 10.5px;
      color: var(--text-muted);
      line-height: 1.45;
    }
    .seq-tag-zh {
      font-size: 9.5px;
      padding: 0 5px;
      border-radius: 3px;
      background: var(--accent-soft);
      color: var(--accent);
      font-weight: 600;
    }
    .turn-divider {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 6px 0 2px;
      font-size: 10.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }
    .turn-divider::before, .turn-divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: var(--border);
    }
    .turn-divider-pill {
      padding: 1px 8px;
      border-radius: 999px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-dim);
      font-weight: 600;
      white-space: nowrap;
    }

    /* Filter Bar, File Chips, Colorized Diff, Bidirectional Controls & Quota Strip */
    .filter-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .filter-select {
      border: 1px solid var(--border-strong);
      background: var(--bg-card);
      color: var(--text);
      font-size: 11px;
      border-radius: 5px;
      padding: 2px 6px;
      max-width: 150px;
      outline: none;
    }
    .danger-btn {
      border: 1px solid rgba(239, 68, 68, 0.35);
      background: var(--err-soft);
      color: var(--err);
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 4px;
      cursor: pointer;
    }
    .danger-btn:hover { border-color: var(--err); }
    .danger-btn:disabled { opacity: 0.5; cursor: wait; }
    .file-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 8px;
    }
    .file-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: 1px solid var(--border);
      background: var(--bg-card);
      color: var(--text);
      font-family: var(--font-mono);
      font-size: 10.5px;
      padding: 2px 7px;
      border-radius: 5px;
      cursor: pointer;
      max-width: 100%;
    }
    .file-chip:hover { border-color: var(--accent); }
    .file-badge {
      font-weight: 700;
      font-size: 10px;
      padding: 0 3px;
      border-radius: 3px;
    }
    .fs-add { background: var(--ok-soft); color: var(--ok); }
    .fs-mod { background: var(--warn-soft); color: var(--warn); }
    .fs-del { background: var(--err-soft); color: var(--err); }
    .file-dir { color: var(--text-muted); }
    .file-name { color: var(--text); font-weight: 600; }
    .diff-plus { color: var(--ok); }
    .diff-minus { color: var(--err); }
    .diff-path { color: var(--accent); font-weight: 600; }
    .quota-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 7px;
    }
    .quota-tile {
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
      min-width: 0;
    }
    .quota-tile-info { min-width: 0; }
    .quota-tile-title { font-size: 11px; font-weight: 700; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .quota-tile-sub { font-size: 10px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .toast-pop {
      position: fixed;
      right: 12px;
      bottom: 12px;
      z-index: 99;
      background: var(--bg-elevated);
      border: 1px solid var(--accent);
      color: var(--text);
      font-size: 11.5px;
      padding: 6px 10px;
      border-radius: 6px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
    }
    ${dashboardCss}
  </style>
</head>
<body>
  <div class="app">
    <header class="header">
      <div class="header-top">
        <div class="brand">
          <span id="live-dot" class="brand-dot"></span>
          <span class="brand-title">Subagent Hub 调度台</span>
          <span id="live-count-badge" class="badge b-muted">空闲</span>
        </div>
        <div class="header-controls">
          <div class="seg-group" role="group" aria-label="数据范围">
            <button id="scope-current-btn" class="seg-btn" data-scope="current">当前会话</button>
            <button id="scope-all-btn" class="seg-btn active" data-scope="all">全部历史</button>
          </div>
          <button id="refresh-btn" class="icon-btn" title="立即刷新">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
            </svg>
          </button>
        </div>
      </div>

      <nav class="tabs" role="tablist">
        <button class="tab-btn active" data-tab="flow">交互流</button>
        <button class="tab-btn" data-tab="waterfall">并发瀑布图</button>
        <button class="tab-btn" data-tab="stats">数据统计</button>
      </nav>
      <button type="button" id="live-locator" hidden></button>
    </header>

    <main id="main" class="content">
      <div class="empty-state">正在加载 Subagent Hub 多模型遥测数据...</div>
    </main>
  </div>
  <div id="toast-pop" class="toast-pop" hidden></div>
  <div id="avatar-lightbox" class="av-modal-backdrop" hidden>
    <div class="av-modal-card" role="dialog" aria-modal="true" aria-label="头像表情预览">
      <img id="av-modal-img" class="av-modal-img" src="" alt="" />
      <div id="av-modal-title" class="av-modal-title"></div>
      <div id="av-modal-mood" class="av-modal-mood"></div>
      <button id="av-modal-close" type="button" class="mini-btn">关闭</button>
    </div>
  </div>

  <script>
  (() => {
    'use strict';

    const AVATAR_META = {
      gemini_base: { name: 'Gemini 主代理', mood: '元气派活中', fallback: 'G', tone: 'gemini' },
      gemini_thinking: { name: 'Gemini 主代理', mood: '审视与审查', fallback: 'G', tone: 'gemini' },
      gemini_steer: { name: 'Gemini 主代理', mood: '中途纠偏提醒', fallback: 'G', tone: 'warn' },
      gemini_alert: { name: 'Gemini 主代理', mood: '紧急中断 / 警报', fallback: 'G', tone: 'err' },
      luna_base: { name: 'Luna', mood: '月光观察员', fallback: '☾', tone: 'luna' },
      gpt_base: { name: 'GPT 子代理', mood: '冷静待命', fallback: 'C', tone: 'gpt' },
      gpt_working: { name: 'GPT 子代理', mood: '深度思考 / 执行中', fallback: 'C', tone: 'run' },
      gpt_success: { name: 'GPT 子代理', mood: '圆满交付', fallback: 'C', tone: 'ok' },
      gpt_timeout: { name: 'GPT 子代理', mood: '超时过载眩晕', fallback: 'C', tone: 'warn' },
      gpt_error: { name: 'GPT 子代理', mood: '执行异常 / 中断', fallback: 'C', tone: 'err' },
      qwen_base: { name: 'Qwen4 本地子代理', mood: '温婉待命 · $0 离线', fallback: 'Q', tone: 'qwen' },
      qwen_working: { name: 'Qwen4 本地子代理', mood: '本地凝神推理中', fallback: 'Q', tone: 'run' },
      qwen_success: { name: 'Qwen4 本地子代理', mood: '圆满交付 · $0', fallback: 'Q', tone: 'ok' },
      qwen_timeout: { name: 'Qwen4 本地子代理', mood: '超时过热眩晕', fallback: 'Q', tone: 'warn' },
      qwen_error: { name: 'Qwen4 本地子代理', mood: '本地执行异常', fallback: 'Q', tone: 'err' },
    };

    const state = {
      data: null,
      health: null,
      quota: null,
      avatars: {},
      avatarsVersion: '',
      tab: 'flow', // 'flow' | 'waterfall' | 'stats'
      scope: 'all', // 'current' | 'all'
      subTab: 'summary', // 'summary' | 'interactions' | 'trace'
      traceFilter: 'ALL',
      projectFilter: 'ALL',
      changedOnly: false,
      page: 0,
      selectedFlowId: null,
      selectedJobId: null,
      loading: false,
      loadingHealth: false,
      error: null,
      translatingJobs: new Set(),
      translatingSnippets: false,
      autoAttempts: new Map(),
      translationErrors: new Map(),
      snippetTranslateErr: null,
      busyActions: new Set(),
      confirmingKey: null,
      expandedBubbles: new Set(),
      expandedProcesses: new Set(),
      lastRenderSig: '',
    };

    let toastTimer = null;
    let confirmTimer = null;
    function showToast(msg) {
      const el = document.getElementById('toast-pop');
      if (!el) return;
      el.textContent = String(msg || '');
      el.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
    }

    function armInlineConfirm(key) {
      state.confirmingKey = key || null;
      clearTimeout(confirmTimer);
      if (key) {
        confirmTimer = setTimeout(() => {
          if (state.confirmingKey === key) {
            state.confirmingKey = null;
            render(true);
          }
        }, 6000);
      }
      render(true);
    }

    const mainEl = document.getElementById('main');
    const liveDotEl = document.getElementById('live-dot');
    const liveBadgeEl = document.getElementById('live-count-badge');
    const scopeCurrentBtn = document.getElementById('scope-current-btn');
    const scopeAllBtn = document.getElementById('scope-all-btn');
    const refreshBtn = document.getElementById('refresh-btn');
    const tabBtns = document.querySelectorAll('.tab-btn');
    const dashboard = (${createDashboard.toString()})({
      state, mainEl, esc, fmtDur, fmtNum, fmtUsd, fmtTime, statusBadge, selectedFlow, renderMiniJobAvatar, renderAvatarBtn,
      getActiveContext, saveSettingsPatch, fetchOverview, render, showToast,
    });

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function renderMdInline(raw) {
      const codeSpans = [];
      const rawCodes = [];
      const linkSpans = [];
      let s = String(raw ?? '').replace(/\\x60([^\\x60]+?)\\x60/g, (_, code) => {
        const idx = codeSpans.length;
        rawCodes.push(String(code));
        codeSpans.push('<code class="md-code">' + esc(code) + '</code>');
        return '\\u0000MDCODE' + idx + '\\u0000';
      });

      s = esc(s);

      // Bold, strikethrough, italic (non-greedy, avoid mangling snake_case or math *)
      const formatEmphasis = (txt) =>
        txt
          .replace(/\\*\\*([^\\n*](?:[^\\n]*?[^\\n*])?)\\*\\*/g, '<strong>$1</strong>')
          .replace(/~~([^\\n~](?:[^\\n]*?[^\\n~])?)~~/g, '<del>$1</del>')
          .replace(/(^|[\\s(>\\[【（“"':：,，;；])\\*([^\\s*](?:[^\\n*]*?[^\\s*])?)\\*(?=[\\s)<\\]】）”"'.。,，;；!！?？:]|$)/g, '$1<em>$2</em>');

      // Markdown links: [label](url) -> safe web link or clickable local file chip (supports 1-level balanced parens in URLs)
      s = s.replace(/\\[([^\\]]+)\\]\\(((?:[^()\\s]+|\\([^()\\s]*\\))+)\\)/g, (_, label, hrefEsc) => {
        const restoredHref = hrefEsc
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/\\u0000MDCODE(\\d+)\\u0000/g, (__, idx) => rawCodes[Number(idx)] ?? '');
        const formattedLabel = formatEmphasis(label);
        const stashLink = (tagHtml) => {
          const idx = linkSpans.length;
          linkSpans.push(tagHtml);
          return '\\u0000MDLINK' + idx + '\\u0000';
        };
        if (/^(?:https?:\\/\\/|mailto:)/i.test(restoredHref)) {
          return stashLink('<a class="md-link" href="' + esc(restoredHref) + '" target="_blank" rel="noopener noreferrer">' + formattedLabel + '</a>');
        }
        if (/^file:\\/\\//i.test(restoredHref) || /^[A-Za-z]:[\\\\/]/.test(restoredHref)) {
          let localPath = restoredHref.replace(/^file:\\/\\/\\/?/i, '').replace(/#.*$/, '');
          try { localPath = decodeURIComponent(localPath); } catch {}
          if (/^\\/[A-Za-z]:\\//.test(localPath)) localPath = localPath.slice(1);
          return stashLink('<button type="button" class="md-file-link" data-chip-cwd="" data-chip-path="' + esc(localPath) + '" title="点击复制路径: ' + esc(localPath) + '">' + formattedLabel + '</button>');
        }
        return formattedLabel;
      });

      s = formatEmphasis(s);
      s = s.replace(/\\u0000MDLINK(\\d+)\\u0000/g, (_, idx) => linkSpans[Number(idx)] || '');
      s = s.replace(/\\u0000MDCODE(\\d+)\\u0000/g, (_, idx) => codeSpans[Number(idx)] || '');
      return s;
    }

    function renderMarkdown(rawText) {
      const normalized = String(rawText ?? '').replace(/\\r\\n/g, '\\n').trim();
      if (!normalized) return '';
      const lines = normalized.split('\\n');
      const out = [];
      let para = [];
      let quote = [];
      let listType = null;
      let listItems = [];

      const flushPara = () => {
        if (!para.length) return;
        out.push('<p class="md-p">' + para.map(renderMdInline).join('<br>') + '</p>');
        para = [];
      };
      const flushQuote = () => {
        if (!quote.length) return;
        out.push('<blockquote class="md-quote">' + quote.map(renderMdInline).join('<br>') + '</blockquote>');
        quote = [];
      };
      const flushList = () => {
        if (!listItems.length) return;
        const tag = listType === 'ol' ? 'ol' : 'ul';
        out.push('<' + tag + ' class="md-list">' + listItems.join('') + '</' + tag + '>');
        listItems = [];
        listType = null;
      };
      const flushAll = () => { flushPara(); flushQuote(); flushList(); };

      const splitTableRow = (line) => {
        let trimmed = line.trim();
        if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
        if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
        return trimmed.split('|').map((c) => c.trim());
      };

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];

        // Fenced code block
        const fenceOpen = line.match(/^\\s*\\x60\\x60\\x60([A-Za-z0-9_.+-]*)\\s*$/);
        if (fenceOpen) {
          flushAll();
          const lang = fenceOpen[1] || '';
          const codeLines = [];
          i += 1;
          while (i < lines.length && !/^\\s*\\x60\\x60\\x60\\s*$/.test(lines[i])) {
            codeLines.push(lines[i]);
            i += 1;
          }
          const langBadge = lang ? ('<span class="md-lang">' + esc(lang) + '</span>\\n') : '';
          out.push('<pre class="md-pre">' + langBadge + '<code>' + esc(codeLines.join('\\n')) + '</code></pre>');
          continue;
        }

        // Blank line
        if (!line.trim()) {
          flushAll();
          continue;
        }

        // Horizontal rule
        if (/^\\s*(?:---+|___+|\\*\\*\\*+)\\s*$/.test(line)) {
          flushAll();
          out.push('<hr class="md-hr" />');
          continue;
        }

        // Heading (# to ####)
        const hMatch = line.match(/^\\s*(#{1,4})\\s+(.+)$/);
        if (hMatch) {
          flushAll();
          const lvl = hMatch[1].length;
          out.push('<div class="md-h md-h' + lvl + '">' + renderMdInline(hMatch[2].trim()) + '</div>');
          continue;
        }

        // Markdown table (header + separator row)
        if (
          line.includes('|') &&
          i + 1 < lines.length &&
          /^\\s*\\|?(?:\\s*:?-{3,}:?\\s*\\|)+\\s*:?-{3,}:?\\s*\\|?\\s*$/.test(lines[i + 1])
        ) {
          flushAll();
          const headers = splitTableRow(line);
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
            rows.push(splitTableRow(lines[i]));
            i += 1;
          }
          i -= 1;
          const thead = '<thead><tr>' + headers.map((h) => '<th>' + renderMdInline(h) + '</th>').join('') + '</tr></thead>';
          const tbody = '<tbody>' + rows.map((r) => '<tr>' + headers.map((_, idx) => '<td>' + renderMdInline(r[idx] || '') + '</td>').join('') + '</tr>').join('') + '</tbody>';
          out.push('<div class="md-table-wrap"><table class="md-table">' + thead + tbody + '</table></div>');
          continue;
        }

        // Blockquote
        const qMatch = line.match(/^\\s*>\\s?(.*)$/);
        if (qMatch) {
          flushPara();
          flushList();
          quote.push(qMatch[1]);
          continue;
        }

        // Unordered list item
        const ulMatch = line.match(/^(\\s*)[-*+]\\s+(.+)$/);
        if (ulMatch) {
          flushPara();
          flushQuote();
          if (listType && listType !== 'ul') flushList();
          listType = 'ul';
          const subCls = ulMatch[1].length >= 2 ? ' class="md-li-sub"' : '';
          let itemText = ulMatch[2];
          if (/^\\[ \\]\\s+/.test(itemText)) itemText = '☐ ' + itemText.slice(4);
          else if (/^\\[[xX]\\]\\s+/.test(itemText)) itemText = '☑ ' + itemText.slice(4);
          listItems.push('<li' + subCls + '>' + renderMdInline(itemText) + '</li>');
          continue;
        }

        // Ordered list item
        const olMatch = line.match(/^(\\s*)\\d+\\.\\s+(.+)$/);
        if (olMatch) {
          flushPara();
          flushQuote();
          if (listType && listType !== 'ol') flushList();
          listType = 'ol';
          const subCls = olMatch[1].length >= 2 ? ' class="md-li-sub"' : '';
          listItems.push('<li' + subCls + '>' + renderMdInline(olMatch[2]) + '</li>');
          continue;
        }

        // Normal paragraph text
        flushQuote();
        flushList();
        para.push(line);
      }

      flushAll();
      return out.join('');
    }

    function fmtDur(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
      if (ms < 1000) return ms + 'ms';
      const s = ms / 1000;
      if (s < 60) return s.toFixed(1) + 's';
      const m = Math.floor(s / 60);
      const rem = Math.round(s % 60);
      return m + 'm ' + rem + 's';
    }

    function fmtNum(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
      if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
      if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
      return String(n);
    }

    function fmtUsd(usd) {
      if (typeof usd !== 'number' || !Number.isFinite(usd)) return '$0.00';
      if (usd === 0) return '$0.00';
      if (usd < 0.01) return '$' + usd.toFixed(4);
      if (usd < 1) return '$' + usd.toFixed(3);
      return '$' + usd.toFixed(2);
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function statusBadge(job) {
      if (job.status === 'running') return '<span class="badge b-run">运行中</span>';
      if (job.ok) return '<span class="badge b-ok">完成</span>';
      if (job.status === 'partial_failure') return '<span class="badge b-err">部分失败</span>';
      if (job.status === 'timed_out' || /timed?\\s*out|超时/i.test(String(job.error || ''))) return '<span class="badge b-warn">超时</span>';
      if (job.status === 'interrupted') return '<span class="badge b-warn">中断</span>';
      if (job.status === 'archived') return '<span class="badge b-muted">历史归档</span>';
      if (job.status === 'cancelled') return '<span class="badge b-muted">已取消</span>';
      return '<span class="badge b-err">' + esc(job.status === 'failed' ? '失败' : job.status || '失败') + '</span>';
    }

    function isLocalQwenFlow(flow) {
      if (!flow) return false;
      if (flow.route === 'local' || flow.turnRoute === 'local') return true;
      return /qwen|strata/i.test(String(flow.model || flow.modelShort || flow.turnModel || flow.turnModelShort || ''));
    }

    function workerShortTitle(flow) {
      if (flow?.isMultiAgent) return 'Qwen4 · GPT';
      return isLocalQwenFlow(flow) ? 'Qwen4' : 'GPT';
    }

    function resolveItemWorker(item, flow) {
      if (item && (item.turnRoute || item.turnModel || item.turnModelShort)) {
        return {
          route: item.turnRoute || flow?.route,
          model: item.turnModel || flow?.model,
          modelShort: item.turnModelShort || flow?.modelShort,
          mode: item.turnMode || flow?.mode,
          kind: item.turnKind || flow?.kind,
        };
      }
      return flow || {};
    }

    function routeBadge(flow) {
      if (flow?.isMultiAgent) {
        const localBadge = '<span class="badge b-local">本地 · $0</span>';
        const cloudBadge = (flow.turns || []).some((t) => t.route === 'relay')
          ? '<span class="badge b-purple">my-codex</span>'
          : '<span class="badge b-ok">Plus 订阅</span>';
        return localBadge + ' ' + cloudBadge;
      }
      if (flow?.route === 'local' || isLocalQwenFlow(flow)) {
        const label = flow?.mode === 'direct' || flow?.kind === 'direct' ? '本地直连 · $0' : '本地 Strata · $0';
        return '<span class="badge b-local">' + label + '</span>';
      }
      if (flow?.route === 'subscription') return '<span class="badge b-ok">Plus 订阅</span>';
      if (flow?.route === 'relay') return '<span class="badge b-purple">my-codex</span>';
      return '';
    }

    function fmtPctNum(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return '0';
      return Number.isInteger(n) ? String(n) : n.toFixed(1);
    }

    function formatQuotaUsageHtml(quotaUsage, { compact = false } = {}) {
      if (!quotaUsage) return compact ? 'Plus 订阅' : '<span style="color:var(--ok)">Plus 订阅额度</span>';
      if (quotaUsage.used5hPct == null || quotaUsage.usedWeeklyPct == null) return 'Plus · 额度数据不完整';
      const p5 = fmtPctNum(quotaUsage.used5hPct);
      const pw = fmtPctNum(quotaUsage.usedWeeklyPct);
      if (quotaUsage.measured) {
        if (compact) return '5h -' + p5 + '% / 周 -' + pw + '%';
        return '5h 额度 <strong style="color:var(--ok)">-' + p5 + '%</strong> · 周额度 <strong style="color:var(--cache)">-' + pw + '%</strong>';
      }
      if (compact) return '5h ~' + p5 + '% / 周 ~' + pw + '%';
      return '5h 预估 <strong style="color:var(--ok)">~' + p5 + '%</strong> · 周预估 <strong style="color:var(--cache)">~' + pw + '%</strong>';
    }

    function resolveGeminiAvatar(item) {
      if (item?.action === 'steer') return 'gemini_steer';
      if (item?.action === 'cancel') return 'gemini_alert';
      if (item?.action === 'review_dispatch') return 'gemini_thinking';
      if (item?.action === 'parent_ack') {
        const ta = item?.meta?.terminalAction;
        if (ta === 'failed' || ta === 'interrupted' || ta === 'cancelled') return 'gemini_alert';
        return 'gemini_thinking';
      }
      if (item?.action === 'parent_accept') {
        const ta = item?.meta?.terminalAction;
        if (ta === 'failed' || ta === 'interrupted' || ta === 'cancelled') return 'gemini_alert';
        if (ta === 'timed_out') return 'gemini_thinking';
        return 'gemini_base';
      }
      return 'gemini_base';
    }

    function resolveGptAvatar(item, flow = null) {
      const prefix = isLocalQwenFlow(flow) ? 'qwen' : 'gpt';
      const act = item?.action;
      if (act === 'running') return prefix + '_working';
      if (act === 'completed') return prefix + '_success';
      if (act === 'timed_out' || /timed?\\s*out|超时/i.test(String(item?.terminalStatus || item?.label || ''))) return prefix + '_timeout';
      if (act === 'failed' || act === 'interrupted' || act === 'cancelled') return prefix + '_error';
      return prefix + '_base';
    }

    function resolveFlowGptMood(flow) {
      const prefix = isLocalQwenFlow(flow) ? 'qwen' : 'gpt';
      if (!flow) return prefix + '_base';
      if (flow.status === 'running') return prefix + '_working';
      if (flow.ok) return prefix + '_success';
      if (flow.status === 'timed_out' || /timed?\\s*out|超时/i.test(String(flow.error || ''))) return prefix + '_timeout';
      if (flow.status === 'failed' || flow.status === 'interrupted' || flow.status === 'cancelled') return prefix + '_error';
      return prefix + '_base';
    }

    function resolveFlowGeminiMood(flow) {
      if (!flow) return 'gemini_base';
      if ((flow.scopeViolationsCount || 0) > 0 || (flow.interactions || []).some((it) => it.action === 'steer')) {
        return 'gemini_steer';
      }
      if (
        flow.status === 'failed' ||
        flow.status === 'timed_out' ||
        flow.status === 'interrupted' ||
        flow.status === 'cancelled'
      ) {
        return 'gemini_alert';
      }
      if (flow.kind === 'review') return 'gemini_thinking';
      return 'gemini_base';
    }

    function getAvatarSrc(key) {
      const raw = String(key || '');
      const baseKey = raw.startsWith('luna_') ? 'luna_base' : raw.startsWith('gemini_') ? 'gemini_base' : (raw.startsWith('qwen_') ? 'qwen_base' : 'gpt_base');
      if (state.data?.meta?.settings?.avatarExpressions === false) return state.avatars?.[baseKey] || '';
      return state.avatars?.[raw] || state.avatars?.[baseKey] || '';
    }

    function renderAvatarBtn(key, { size = 'md', extraMood = '' } = {}) {
      const meta = AVATAR_META[key] || AVATAR_META.gpt_base;
      const src = getAvatarSrc(key);
      const mood = extraMood || meta.mood;
      const cls = 'chat-av-btn tone-' + meta.tone + (size === 'sm' ? ' sm' : '');
      const inner = src
        ? '<img src="' + src + '" alt="' + esc(meta.name + ' · ' + mood) + '" loading="lazy" />'
        : '<span class="chat-av-fallback">' + esc(meta.fallback) + '</span>';
      return '<button type="button" class="' + cls + '" data-av-key="' + esc(key) + '" data-av-mood="' + esc(mood) + '" title="' + esc(meta.name + '（' + mood + '）· 点击查看大图') + '">' + inner + '</button>';
    }

    function renderMiniJobAvatar(flow) {
      const key = resolveFlowGptMood(flow);
      const meta = AVATAR_META[key] || AVATAR_META.gpt_base;
      const src = getAvatarSrc(key);
      const inner = src
        ? '<img src="' + src + '" alt="' + esc(meta.mood) + '" loading="lazy" />'
        : '<span class="chat-av-fallback" style="font-size:10px">' + esc(meta.fallback) + '</span>';
      return '<span class="job-mini-av tone-' + meta.tone + '" title="' + esc(meta.name + ' · ' + meta.mood) + '">' + inner + '</span>';
    }

    function openAvatarLightbox(key, customMood) {
      const modal = document.getElementById('avatar-lightbox');
      const img = document.getElementById('av-modal-img');
      const title = document.getElementById('av-modal-title');
      const mood = document.getElementById('av-modal-mood');
      const src = getAvatarSrc(key);
      if (!modal || !img || !src) return;
      const meta = AVATAR_META[key] || AVATAR_META.gpt_base;
      img.src = src;
      img.alt = meta.name;
      title.textContent = meta.name;
      mood.textContent = '当前状态：' + (customMood || meta.mood);
      modal.hidden = false;
    }

    function closeAvatarLightbox() {
      const modal = document.getElementById('avatar-lightbox');
      if (modal) modal.hidden = true;
    }

    function formatRouteReasonLabel(reason) {
      const map = {
        insufficient_5h_quota: '5h 订阅额度不足，已自动回退至 my-codex 中转',
        insufficient_weekly_quota: '周订阅额度不足，已自动回退至 my-codex 中转',
        insufficient_both_windows: '5h 与周额度不足，已自动回退至 my-codex 中转',
        non_plus_relay_only: '当前非 Plus 订阅账号，使用 my-codex 中转',
        not_plus_subscription: '非订阅计划，使用 my-codex 中转',
        subscription_probe_unavailable: '订阅探测未取得有效信息，已回退至中转',
        quota_unavailable: '额度窗口信息不完整，已回退至中转',
        runtime_usage_limit_failover: '本次触发订阅限额，已切换到中转重试',
        astra_relay_only: '历史 Astra 中转策略：走 my-codex 中转执行',
        usage_limit_failover: 'Plus 触发限额，已自动故障转移至 my-codex 重试',
        local_strata_model: '本地 Strata 离线执行（Qwen4-35B-A3B · $0）',
        explicit_route_local: '显式路由到本地 Strata 离线执行（$0）',
        local_strata_direct: '本地 Strata 直连快通道（零额外提示词开销 · $0）',
      };
      return map[reason] || '';
    }

    async function fetchAvatars() {
      try {
        const { token } = getActiveContext();
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;
        const res = await (window.sidecar?.fetch || fetch)('/api/avatars', {
          method: 'POST',
          headers,
          body: '{}',
        });
        if (!res.ok) return;
        const pack = await res.json();
        if (pack && pack.avatars && pack.version !== state.avatarsVersion) {
          state.avatars = pack.avatars;
          state.avatarsVersion = pack.version || '';
          render(true);
        }
      } catch {}
    }

    function getActiveContext() {
      const params = new URLSearchParams(window.location.search);
      const conversationId = window.sidecar?.conversationId || params.get('conversationId') || '';
      const token = params.get('token') || window.sidecar?.token || window.__SUBAGENT_VIZ_TOKEN__ || '';
      return { conversationId, token };
    }

    function selectedFlow() {
      return state.data?.threads?.find((flow) => flow.id === state.selectedFlowId);
    }

    function selectedTask(flow) {
      const turns = flow?.turns || [];
      return turns.find(t => t.jobId === state.selectedJobId) ||
        turns.find(t => t.jobId === flow.activeCancelJobId) ||
        turns.find(t => t.jobId === flow.activeWorktreeJobId) || turns.at(-1);
    }

    function showPage(page = 0) {
      state.page = page;
      state.selectedFlowId = null;
      state.selectedJobId = null;
      state.confirmingKey = null;
      fetchOverview();
    }

    async function fetchOverview(force = false) {
      if (state.loading) {
        state.reloadPending = true;
        return;
      }
      state.loading = true;
      try {
        const { conversationId, token } = getActiveContext();
        const requestedScope = state.scope;
        const requestedFlow = state.selectedFlowId;
        const filters = { page: state.page, project: state.projectFilter, changedOnly: state.changedOnly };
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;

        const res = await (window.sidecar?.fetch || fetch)('/api/overview', {
          method: 'POST',
          headers,
          body: JSON.stringify({ conversationId, scope: state.scope, selectedFlowId: state.selectedFlowId, ...filters,
            revision: force || (!requestedFlow && state.data?.threads?.length) ? null : state.data?.meta?.revision }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (requestedScope !== state.scope || requestedFlow !== state.selectedFlowId || conversationId !== getActiveContext().conversationId ||
            filters.page !== state.page || filters.project !== state.projectFilter || filters.changedOnly !== state.changedOnly) {
          state.reloadPending = true;
          return;
        }
        if (data?.meta?.uiVersion && data.meta.uiVersion !== ${UI_VERSION}) {
          window.location.reload();
          return;
        }
        if (data.unchanged) {
          state.error = null;
          return;
        }
        state.data = data;
        if (!state.quota && data?.meta?.cachedQuota) {
          state.quota = data.meta.cachedQuota;
        }
        state.error = null;

        state.page = data.pageInfo?.page ?? 0;
        if (!selectedFlow()) {
          state.selectedFlowId = data.threads[0]?.id || null;
          state.selectedJobId = null;
          state.confirmingKey = null;
        }
      } catch (err) {
        state.error = err.message || '加载失败';
      } finally {
        state.loading = false;
        if (state.reloadPending) {
          state.reloadPending = false;
          void fetchOverview();
        }
        if (document.activeElement?.id !== 'multiplier-input') {
          render(false);
        }
        if (state.data && !state.loading && !state.error) {
          void dashboard.observe();
          maybeAutoTranslate(state.data);
        }
      }
    }

    async function fetchHealthAndQuota({ forceQuota = false } = {}) {
      if (state.loadingHealth) return;
      state.loadingHealth = true;
      render(true);
      try {
        const { token } = getActiveContext();
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;
        const doFetch = window.sidecar?.fetch || fetch;
        const [qRes, hRes] = await Promise.all([
          doFetch('/api/quota', { method: 'POST', headers, body: JSON.stringify({ force: forceQuota }) }).catch(() => null),
          doFetch('/api/health', { method: 'POST', headers, body: '{}' }).catch(() => null),
        ]);
        if (qRes && qRes.ok) state.quota = await qRes.json().catch(() => state.quota);
        if (hRes && hRes.ok) state.health = await hRes.json().catch(() => state.health);
      } finally {
        state.loadingHealth = false;
        render(true);
      }
    }

    async function runControlAction(actionKey, payload) {
      if (state.busyActions.has(actionKey)) return;
      state.busyActions.add(actionKey);
      if (state.confirmingKey === actionKey) {
        state.confirmingKey = null;
        clearTimeout(confirmTimer);
      }
      render(true);
      try {
        const { token } = getActiveContext();
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;
        const res = await (window.sidecar?.fetch || fetch)('/api/control', {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
        if (!res.ok || data.ok === false) {
          if (
            payload.action === 'cleanup_worktree' &&
            !payload.force &&
            /modified|untracked|dirty|force|unintegrated|未合入提交/i.test(String(data.error || ''))
          ) {
            armInlineConfirm(actionKey);
            showToast('Worktree 含未提交或未合入改动：再次点击“确认强删?”将强制删除');
            return;
          }
          showToast((data.applied ? '已合入，目标待复核 ' : '操作失败: ') + (data.error || ('HTTP ' + res.status)));
        } else {
          let msg = data.message || '';
          if (!msg) {
            if (payload.action === 'integrate_worktree') {
              if (payload.mode === 'verify') {
                msg = data.status === 'running' ? '组合验证已启动，完成后请重新检查合入资格' : '组合验证结束，请复查结果';
              } else if (payload.mode === 'check') {
                msg = data.canApply !== true ? '尚未确认合入资格，请检查交付和测试证据' : data.noop
                  ? 'Worktree 无新增改动'
                  : ('检查通过，可合入 ' + (data.changedFiles?.length || 0) + ' 个文件' + (data.threeWayRequired ? '（3-way）' : ''));
              } else {
                msg = data.noop
                  ? 'Worktree 无新增改动'
                  : ('已成功合入主仓（' + (data.changedFiles?.length || 0) + ' 个文件）');
              }
            } else if (payload.action === 'cancel_job') {
              msg = '已发送中断指令';
            } else if (payload.action === 'cleanup_worktree') {
              msg = 'Worktree 已清理';
            } else if (payload.action === 'start_strata') {
              msg = '本地 Qwen4 已就绪';
            } else if (payload.action === 'stop_strata') {
              msg = '本地 Qwen4 显存已释放';
            } else {
              msg = '会话已关闭';
            }
          }
          showToast(msg);
          await fetchOverview();
        }
      } catch (err) {
        showToast('操作异常: ' + (err.message || err));
      } finally {
        state.busyActions.delete(actionKey);
        render(true);
      }
    }

    function renderColorizedDiff(diffStat) {
      return String(diffStat || '').split('\\n').map((line) => {
        if (line.startsWith('+')) return '<span class="diff-plus">' + esc(line) + '</span>';
        if (line.startsWith('-')) return '<span class="diff-minus">' + esc(line) + '</span>';
        const m = line.match(/^(.*?)(\\s+\\|\\s+)(.*)$/);
        const colorPart = (v) =>
          esc(v).replace(/(\\++|-+|\\d+\\s+(?:insertions?|deletions?)\\([+-]\\))/g, (tok) =>
            '<span class="' + (tok.includes('+') ? 'diff-plus' : 'diff-minus') + '">' + tok + '</span>'
          );
        if (m) return '<span class="diff-path">' + esc(m[1]) + '</span>' + esc(m[2]) + colorPart(m[3]);
        return colorPart(line);
      }).join('\\n');
    }

    function renderFileChips(files, baseCwd) {
      if (!Array.isArray(files) || files.length === 0) return '';
      return '<div class="file-chips">' + files.slice(0, 16).map((f) => {
        const rawPath = String(f.path || '');
        const norm = rawPath.replace(/\\\\/g, '/');
        const idx = norm.lastIndexOf('/');
        const dir = idx >= 0 ? norm.slice(0, idx + 1) : '';
        const name = idx >= 0 ? norm.slice(idx + 1) : norm;
        const st = String(f.status || 'M').toUpperCase();
        const badge = st === '??' ? 'A' : (st[0] || 'M');
        const tone = (st === '??' || st.includes('A')) ? 'fs-add' : st.includes('D') ? 'fs-del' : 'fs-mod';
        return '<button type="button" class="file-chip" data-chip-cwd="' + esc(baseCwd || '') + '" data-chip-path="' + esc(rawPath) + '" title="点击复制路径: ' + esc(rawPath) + '"><span class="file-badge ' + tone + '">' + esc(badge) + '</span><span>' + (dir ? '<span class="file-dir">' + esc(dir) + '</span>' : '') + '<span class="file-name">' + esc(name) + '</span></span></button>';
      }).join('') + '</div>';
    }

    async function copyFileChipPath(cwd, relPath) {
      const full = cwd ? (String(cwd).replace(/[\\\\/]+$/, '') + '/' + relPath) : relPath;
      try {
        await navigator.clipboard.writeText(full);
        showToast('已复制路径: ' + relPath);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = full;
        ta.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); showToast('已复制路径: ' + relPath); } catch { showToast(full); }
        ta.remove();
      }
    }

    function renderMiniRing(pct, title, sub) {
      const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
      const r = 11;
      const c = 2 * Math.PI * r;
      const off = c * (1 - clamped / 100);
      const color = clamped <= 10 ? 'var(--err)' : clamped <= 30 ? 'var(--warn)' : 'var(--ok)';
      return '<div class="quota-tile"><svg width="28" height="28" viewBox="0 0 28 28" style="flex:none"><circle cx="14" cy="14" r="' + r + '" fill="none" stroke="var(--border-strong)" stroke-width="2.8"/><circle cx="14" cy="14" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="2.8" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 14 14)"/></svg><div class="quota-tile-info"><div class="quota-tile-title">' + esc(title) + ' ' + clamped + '%</div><div class="quota-tile-sub">' + esc(sub) + '</div></div></div>';
    }

    async function saveSettingsPatch(patch) {
      try {
        const { token } = getActiveContext();
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;
        const res = await (window.sidecar?.fetch || fetch)('/api/settings', {
          method: 'POST',
          headers,
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        await fetchOverview(true);
      } catch (err) {
        state.error = err.message || '保存设置失败';
        showToast(state.error);
      }
    }

    async function saveMultiplier(val) {
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0 || num > 100) return;
      return saveSettingsPatch({ multiplier: num });
    }

    function confirmRelay(key, message) {
      if (state.confirmingKey === key) {
        state.confirmingKey = null;
        return true;
      }
      armInlineConfirm(key);
      showToast(message);
      return false;
    }

    async function translateTask(flowId, jobId, manual = false) {
      const settings = state.data?.meta?.settings;
      if (!flowId || !jobId || settings?.metadataOnly || settings?.translationDisabled || state.translatingJobs.has(jobId)) return;
      state.translatingJobs.add(jobId);
      state.translationErrors.delete(jobId);
      render();
      try {
        const { conversationId, token } = getActiveContext();
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;
        const res = await (window.sidecar?.fetch || fetch)('/api/translate', {
          method: 'POST',
          headers,
          body: JSON.stringify({ flowId, jobId, conversationId, scope: state.scope, manual }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || payload.ok !== true) {
          throw new Error(payload.error || ('HTTP ' + res.status));
        }
        await fetchOverview();
      } catch (err) {
        state.translationErrors.set(jobId, { manual, message: err.message || '翻译服务暂不可用' });
        await fetchOverview().catch(() => {});
      } finally {
        state.translatingJobs.delete(jobId);
        render();
      }
    }

    function snippetKey(flows) {
      return 'snippets:' + JSON.stringify(flows.slice(0, 20).map((flow) => flow.id));
    }

    async function triggerTranslateSnippets() {
      const settings = state.data?.meta?.settings;
      if (state.translatingSnippets || settings?.metadataOnly || settings?.translationDisabled) return;
      const flows = state.data.threads.slice(0, 20);
      if (flows.some((flow) => flow.hasLocal && !flow.autoTranslate) &&
          !confirmRelay(snippetKey(flows), '本页含本地任务，再次点击将摘要发送到 Luna 中转站')) return;
      const flowIds = flows.map((flow) => flow.id);
      state.translatingSnippets = true;
      state.snippetTranslateErr = null;
      render();
      try {
        const { conversationId, token } = getActiveContext();
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Sidecar-Token'] = token;
        const res = await (window.sidecar?.fetch || fetch)('/api/translate', {
          method: 'POST',
          headers,
          body: JSON.stringify({ mode: 'snippets', conversationId, scope: state.scope, flowIds }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || payload.ok !== true) {
          throw new Error(payload.error || ('HTTP ' + res.status));
        }
        await fetchOverview();
      } catch (err) {
        state.snippetTranslateErr = err.message || '列表翻译失败';
        showToast('摘要已保留原文，请重试：' + state.snippetTranslateErr);
        await fetchOverview().catch(() => {});
      } finally {
        state.translatingSnippets = false;
        render();
      }
    }

    function maybeAutoTranslate(data) {
      const settings = data?.meta?.settings || {};
      const viewMode = settings.translationView || 'zh';
      if (settings.metadataOnly || settings.translationDisabled || viewMode === 'en') return;
      if (state.tab !== 'flow' || state.subTab === 'trace') return;
      const sel = selectedFlow();
      if (!sel?.autoTranslate) return;
      const flowKey = sel?.id || sel?.jobId;
      if (!sel || !flowKey || sel.summaryOnly || !sel.hasUntranslated) return;
      const task = selectedTask(sel);
      if (!task?.hasUntranslated || document.visibilityState === 'hidden') return;
      const attemptKey = task.jobId + ':' + task.status + ':' + task.processSteps.length;
      if (state.autoAttempts.get(task.jobId) === attemptKey || state.translatingJobs.has(task.jobId) ||
          state.translationErrors.has(task.jobId)) return;
      state.autoAttempts.set(task.jobId, attemptKey);
      translateTask(flowKey, task.jobId);
    }

    function renderHeader() {
      const summary = state.data?.summary;
      const running = summary?.runningJobs || 0;
      liveDotEl.className = 'brand-dot' + (running > 0 ? ' live' : '');
      liveBadgeEl.className = 'badge ' + (running > 0 ? 'b-run' : 'b-muted');
      liveBadgeEl.textContent = running > 0 ? ('运行中 ' + running) : ('共 ' + (summary?.totalJobs || 0) + ' 次');

      scopeCurrentBtn.disabled = !state.data?.meta?.activeConversationId;
      scopeCurrentBtn.classList.toggle('active', state.scope === 'current');
      scopeAllBtn.classList.toggle('active', state.scope === 'all');

      tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
    }

    function networkInfo(turn, now = Date.now()) {
      if (!turn) return '';
      const n = turn.network;
      const running = turn.status === 'running';
      const parts = [];
      const active = running && n?.reconnecting;
      const credit = active ? Math.min(n.capMs, n.bankedMs + Math.min(30000, Math.max(0, now - n.windowStart))) : n?.compensationMs || 0;
      const end = n?.baseDeadlineAt ? n.baseDeadlineAt + credit : turn.deadlineAt;
      if (running && end) parts.push('剩余 ' + fmtDur(Math.max(0, end - now)));
      if (n?.count) {
        const reason = { routing: '工作区路由发现失败', websocket: 'WebSocket 中断', transport: '传输中断',
          reconnect: '连接重试', https_fallback: '切换至 HTTPS' }[n.reason] || '连接异常';
        parts.push((active ? '正在重连 · ' : '') + reason + ' · ' + n.count + ' 次连接事件');
        if (n.reconnects) parts.push('重连 ' + n.reconnects + ' 次');
        if (credit) parts.push('已补偿 ' + fmtDur(credit));
      }
      if (n?.retries) parts.push('审查重试 ' + n.retries + ' 次');
      if (turn.canContinue) parts.push('已保留工作树 · 可检查后接续');
      if (turn.continuedFrom) parts.push('接续 ' + String(turn.continuedFrom).slice(0, 8));
      return parts.length ? '<div class="meta-item"><span class="meta-k">时间与恢复</span><span class="meta-v" style="color:var('
        + (active ? '--warn' : '--text-dim') + ')">' + esc(parts.join(' · ')) + '</span></div>' : '';
    }

    function commandBadge(step) {
      if (step.exitCode == null || step.exitCode === 0) return { cls: 'b-run', label: '' };
      const state = step.diagnostic?.state;
      const code = 'exit=' + step.exitCode;
      if (state === 'no_match') return { cls: 'b-muted', label: '未匹配 · ' + code };
      if (state === 'recovered') return { cls: 'b-warn', label: '重跑成功 · ' + code };
      return { cls: 'b-err', label: code };
    }

    function commandDetails(step) {
      const diag = step.diagnostic;
      return esc(diag?.command || step.text) + (diag?.summary ? '<br><strong>错误摘要</strong><br>' + esc(diag.summary) : '');
    }

    function renderProcessStepHtml(step, viewMode) {
      if (!step) return '';
      const rawText = String(step.text || '').trim();
      const zhText = String(step.textZh || '').trim();
      const hasZh = Boolean(zhText);
      const displayHtml = hasZh && viewMode === 'zh'
        ? renderMarkdown(zhText)
        : hasZh && viewMode === 'bilingual'
          ? renderMarkdown(zhText) + '<div class="seq-orig"><div class="seq-orig-label">原文</div>' + renderMarkdown(rawText) + '</div>'
          : renderMarkdown(rawText);

      if (step.kind === 'commentary') {
        return '<div class="think-step-commentary">' + displayHtml + '</div>';
      }
      if (step.kind === 'think') {
        return '<div class="think-step-think"><span class="think-step-kicker">💭 思考摘要</span>' + displayHtml + '</div>';
      }
      if (step.kind === 'cmd') {
        const badge = commandBadge(step);
        const failTag = badge.label
          ? ' <span class="badge ' + badge.cls + '" style="font-size:10px;padding:0 4px">' + esc(badge.label) + '</span>'
          : '';
        const body = (step.diagnostic?.command || rawText)
          .replace(/^(?:"[^"]*\\\\(?:pwsh|powershell)\\.exe"|pwsh|powershell)\\s+-Command\\s+['"]?/i, '')
          .replace(/^\\$OutputEncoding\\s*=[^;\\r\\n]+[;\\r\\n]+\\s*/, '').trim();
        const preview = body.slice(0, 54);
        return '<details class="think-step-action"><summary>⌘ 运行了命令' + failTag + (preview ? (' · ' + esc(preview) + (body.length > 54 ? '…' : '')) : '') + '</summary><div class="think-step-code">' + commandDetails(step) + '</div></details>';
      }
      if (step.kind === 'patch') {
        const preview = rawText.slice(0, 42);
        return '<details class="think-step-action"><summary>✎ 编辑了文件' + (preview ? (' · ' + esc(preview) + (rawText.length > 42 ? '…' : '')) : '') + '</summary><div class="think-step-code">' + esc(rawText) + '</div></details>';
      }
      if (['steer', 'network', 'warning', 'error'].includes(step.kind) || step.kind === 'scope_violation') {
        const icon = step.kind === 'steer' ? '🧭' : '⚠';
        return '<div class="think-step-action" style="color:' + (step.kind === 'error' && rawText !== 'error:completed' ? 'var(--err)' : 'var(--warn)') + '">' + icon + ' ' + esc(rawText) + '</div>';
      }
      return '';
    }

    function renderProcessTimelineBox(steps, procKey, viewMode) {
      if (!Array.isArray(steps) || steps.length === 0) return '';
      const narCount = steps.filter((s) => s.kind === 'think' || s.kind === 'commentary').length;
      const actCount = steps.length - narCount;
      const summaryParts = [];
      if (narCount > 0) summaryParts.push(narCount + ' 段思考/旁白');
      if (actCount > 0) summaryParts.push(actCount + ' 次操作');
      const isOpen = state.expandedProcesses.has(procKey);
      const bodyHtml = isOpen
        ? '<div class="think-timeline">' + steps.map((s) => renderProcessStepHtml(s, viewMode)).join('') + '</div>'
        : '';
      return '<div class="think-box"><button type="button" class="think-toggle-btn" data-toggle-proc="' + esc(procKey) + '"><span>✦ 思考与执行过程 · ' + esc(summaryParts.join(' · ')) + '</span><span>' + (isOpen ? '收起 ▴' : '展开 ▾') + '</span></button>' + bodyHtml + '</div>';
    }

    function renderTokenBox(usage, cost, flow) {
      const isSub = flow?.route === 'subscription' || cost?.route === 'subscription';
      if (!usage || (!usage.inputTokens && !usage.outputTokens)) {
        const rightFallback = isSub
          ? formatQuotaUsageHtml(flow?.quotaUsage)
          : '<span style="color:var(--text-muted)">暂无该任务 Token 明细</span>';
        return '<div class="token-box"><div class="token-head"><span>Token 统计</span><span>' + rightFallback + '</span></div></div>';
      }
      const total = Math.max(1, (usage.uncachedInputTokens || 0) + (usage.cachedInputTokens || 0) + (usage.outputTokens || 0));
      const pRead = Math.round(((usage.cachedInputTokens || 0) / total) * 100);
      const pUnc = Math.round(((usage.uncachedInputTokens || 0) / total) * 100);
      const pOut = Math.max(0, 100 - pRead - pUnc);
      const hitPct = ((usage.cacheHitRatio || 0) * 100).toFixed(1);
      const ctxPct = usage.contextUsed && usage.contextWindow
        ? Math.round((usage.contextUsed / usage.contextWindow) * 100) + '% 上下文'
        : '';
      const rightSummary = isSub
        ? formatQuotaUsageHtml(flow?.quotaUsage)
        : cost
          ? ('费用 <strong>' + fmtUsd(cost.actualUsd) + '</strong>' + (cost.multiplier !== 1 ? (' (×' + cost.multiplier + ')') : ''))
          : ('净耗 ' + fmtNum((usage.uncachedInputTokens || 0) + (usage.outputTokens || 0)));

      return \`
        <div class="token-box">
          <div class="token-head">
            <span>缓存命中率 <strong>\${hitPct}%</strong>\${ctxPct ? (' · ' + esc(ctxPct)) : ''}</span>
            <span>\${rightSummary}</span>
          </div>
          <div class="token-bar">
            <span class="t-seg-read" style="width:\${pRead}%"></span>
            <span class="t-seg-uncached" style="width:\${pUnc}%"></span>
            <span class="t-seg-out" style="width:\${pOut}%"></span>
          </div>
          <div class="token-legend">
            <span><i class="dot-i" style="background:var(--cache)"></i>Cache Read \${fmtNum(usage.cachedInputTokens)}</span>
            <span><i class="dot-i" style="background:var(--warn)"></i>Uncached \${fmtNum(usage.uncachedInputTokens)}</span>
            <span><i class="dot-i" style="background:var(--purple)"></i>Output \${fmtNum(usage.outputTokens)}</span>
          </div>
        </div>\`;
    }

    function metadataButton(preferences) {
      const label = preferences.metadataLocked ? '已锁定仅元数据' : preferences.metadataOnly ? '显示正文' : '仅元数据';
      return '<button type="button" id="toggle-metadata" class="mini-btn" ' +
        (preferences.metadataLocked ? 'disabled' : '') + ' title="切换面板展示，保留任务结果">' + label + '</button>';
    }

    function renderFlowTab(data) {
      const flows = data.threads || [];
      if (flows.length === 0 && !state.changedOnly && state.projectFilter === 'ALL') {
        return '<div class="card empty-state">暂未监测到 Subagent Hub 调用记录。<br/>当主代理调用 <code>subagent_direct</code>、<code>subagent_delegate</code> 或 <code>subagent_review</code> 时，交互流与遥测将自动呈现于此。</div>';
      }

      const { projects, page, pages, matches } = data.pageInfo;

      const settings = data?.meta?.settings || {};
      const viewMode = settings.translationView || 'zh'; // 'zh' | 'bilingual' | 'en'
      const transStats = data?.meta?.translation || {};
      const translationDisabled = settings.metadataOnly || settings.translationDisabled;

      const group = selectedFlow() || flows[0];
      if (!group) return '<div class="card empty-state">当前筛选条件下无匹配会话。 <button type="button" id="reset-filters" class="mini-btn">清除筛选</button></div>';
      const targets = group.turns || [];
      const target = selectedTask(group);
      const sel = dashboard.focus(group, target);
      const listHtml = dashboard.tree(flows, group, target);
      const autoTrans = sel.autoTranslate === true;
      const selKey = sel.jobId;
      const isTranslatingThis = state.translatingJobs.has(selKey);

      let detailBody = '';
      if (state.subTab !== 'trace') {
        const transTokens = (transStats.promptTokens || 0) + (transStats.completionTokens || 0);
        const transCostVal = transStats.actualCostUsd ?? transStats.costUsd ?? 0;
        const failure = state.translationErrors.get(selKey);
        const curTranslateErr = !translationDisabled && (autoTrans || failure?.manual) && failure?.message;
        const autoLabel = state.confirmingKey === 'auto-trans:' + sel.projectKey ? '确认自动中转？' :
          (autoTrans && settings.alwaysAutoTranslate ? '全局自动翻译已开' : autoTrans ? '自动翻译: 开' : '自动翻译: 关');
        const translateLabel = isTranslatingThis ? '翻译中...' :
          state.confirmingKey === 'translate:' + selKey ? '确认发送至中转站？' :
          curTranslateErr ? '重试翻译' : '立即翻译';
        let transSummary = 'GPT-6 Luna · 中转站 · 缓存 ' + (transStats.cacheEntries || 0) +
          ' 条 · 累计 ' + fmtNum(transTokens) + ' tok · 预估 ' + fmtUsd(transCostVal);
        if (sel.hasLocal) transSummary += ' · 翻译时会发送本地内容';
        if (translationDisabled) transSummary = settings.metadataOnly ? '仅元数据视图不提供翻译' : '已禁止翻译外发';
        else if (isTranslatingThis) transSummary = 'GPT-6 Luna · 中转站翻译中…';
        else if (curTranslateErr) transSummary = 'Luna 中转翻译未完成，已保留原文：' + curTranslateErr;

        const transBarHtml = \`
          <div class="trans-bar">
            <div class="trans-left">
              <div class="seg-group" role="group" aria-label="交互流语言显示">
                <button type="button" class="seg-btn\${viewMode === 'zh' ? ' active' : ''}" data-trans-view="zh">中文</button>
                <button type="button" class="seg-btn\${viewMode === 'bilingual' ? ' active' : ''}" data-trans-view="bilingual">双语</button>
                <button type="button" class="seg-btn\${viewMode === 'en' ? ' active' : ''}" data-trans-view="en">原文</button>
              </div>
              <button type="button" id="toggle-auto-trans" class="mini-btn\${autoTrans ? ' active' : ''}" \${!sel.projectKey || sel.relayBlocked || translationDisabled || settings.alwaysAutoTranslate ? 'disabled' : ''} title="按项目保存，仅将当前选中会话的待译文本（含本地任务）发送至 Luna 中转站">\${autoLabel}</button>
              <button type="button" id="translate-job-btn" class="mini-btn" \${isTranslatingThis || translationDisabled || sel.summaryOnly ? 'disabled' : ''} title="将所选任务的待译文本发送至 Luna 中转站">\${translateLabel}</button>
            </div>
            <span class="trans-meta"\${curTranslateErr ? ' style="color:var(--err)"' : ''}>\${esc(transSummary)}</span>
          </div>\`;

        if (state.subTab === 'summary') {
          detailBody = dashboard.summary(group, target) +
            '<details class="fold" data-fold="lang"><summary>语言与翻译' + (curTranslateErr ? ' · ' + esc(curTranslateErr) : '') + '</summary>' + transBarHtml + '</details>';
        } else {
          const routeNoticeText = formatRouteReasonLabel(sel.routeReason);
          const topSysPills = [];
          if (routeNoticeText) {
            topSysPills.push('<div class="chat-sys-row"><span class="chat-sys-pill">⚡ ' + esc(routeNoticeText) + '</span></div>');
          }
          const failureLabels = { environment: '验证环境缺失', scope: '写入越界', test_failed: '测试失败',
            delivery: '交付缺项', verification: '验证证据不足', input_integrity: '临时依赖有改动',
            snapshot_changed: '复验期间文件有改动', execution: '执行失败' };
          if (sel.failureKind && !sel.ok) {
            topSysPills.push('<div class="chat-sys-row"><span class="chat-sys-pill warn">' + esc(failureLabels[sel.failureKind] || sel.failureKind) + '</span></div>');
          }
          if (sel.unreadChars > 0) {
            topSysPills.push('<div class="chat-sys-row"><span class="chat-sys-pill warn">主模型待续读 ' + esc(sel.unreadChars) + ' 字符</span></div>');
          }
          if ((sel.scopeViolationsCount || 0) > 0) {
            topSysPills.push('<div class="chat-sys-row"><span class="chat-sys-pill warn">⚠ 检测到 ' + sel.scopeViolationsCount + ' 处写范围越界提示</span></div>');
          }

          const chatItemsHtml = (sel.interactions || []).map((item, idx) => {
            if (item.action === 'wait' || item.action === 'worktree') return '';
            const isParent = item.role === 'parent';
            const itemWorker = resolveItemWorker(item, sel);
            const avKey = isParent ? resolveGeminiAvatar(item) : resolveGptAvatar(item, itemWorker);
            const hasZh = Boolean(item.textZh);

            let bodyInner = '';
            const cleanEn = String(item.text || '').trim();
            const cleanZh = String(item.textZh || '').trim();
            if (cleanEn) {
              if (viewMode === 'zh' && hasZh) {
                bodyInner = renderMarkdown(cleanZh);
              } else if (viewMode === 'bilingual' && hasZh) {
                bodyInner = renderMarkdown(cleanZh) + '<div class="seq-orig"><div class="seq-orig-label">原文</div>' + renderMarkdown(cleanEn) + '</div>';
              } else {
                bodyInner = renderMarkdown(cleanEn);
              }
            } else {
              bodyInner = '<span style="color:var(--text-muted)">' + esc(item.label || '已发送指令') + '</span>';
            }

            let bubbleStateCls = '';
            let tagToneCls = '';
            let displayLabel = item.label || '';
            if (item.action === 'parent_ack') displayLabel = '后续跟进';
            if (item.action === 'parent_accept') displayLabel = '主代理回复';
            if (isParent) {
              const ta = item?.meta?.terminalAction;
              const isFailTerm = ta === 'failed' || ta === 'interrupted' || ta === 'cancelled';
              if (item.action === 'steer') { bubbleStateCls = ' st-steer'; tagToneCls = ' t-warn'; }
              else if (item.action === 'cancel') { bubbleStateCls = ' st-error'; tagToneCls = ' t-err'; }
              else if (item.action === 'parent_ack') {
                if (isFailTerm) { bubbleStateCls = ' st-error'; tagToneCls = ' t-err'; }
                else if (ta === 'timed_out') { bubbleStateCls = ' st-steer'; tagToneCls = ' t-warn'; }
                else { bubbleStateCls = ' st-ack'; tagToneCls = ' t-run'; }
              } else if (item.action === 'parent_accept') {
                if (isFailTerm) { bubbleStateCls = ' st-error'; tagToneCls = ' t-err'; }
                else if (ta === 'timed_out') { bubbleStateCls = ' st-steer'; tagToneCls = ' t-warn'; }
                else {
                  bubbleStateCls = ' st-accept';
                  tagToneCls = ' t-ok';
                  displayLabel = '主代理回复';
                }
              }
            } else {
              if (item.action === 'completed') { bubbleStateCls = ' st-success'; tagToneCls = ' t-ok'; }
              else if (item.action === 'timed_out') { bubbleStateCls = ' st-timeout'; tagToneCls = ' t-warn'; }
              else if (item.action === 'failed' || item.action === 'interrupted' || item.action === 'cancelled') { bubbleStateCls = ' st-error'; tagToneCls = ' t-err'; }
            }

            const senderName = isParent
              ? 'Gemini'
              : ((isLocalQwenFlow(itemWorker) ? 'Qwen4' : 'GPT') + ' · ' + (itemWorker.modelShort || (isLocalQwenFlow(itemWorker) ? 'qwen4' : 'sol')));
            const zhTag = hasZh && viewMode !== 'en' ? ' <span class="seq-tag-zh">译</span>' : '';
            const metaInner = isParent
              ? ('<span class="seq-time">' + fmtTime(item.ts) + '</span>' + zhTag + '<span class="chat-mood-tag' + tagToneCls + '">' + esc(displayLabel) + '</span><span class="chat-sender">' + esc(senderName) + '</span>')
              : ('<span class="chat-sender">' + esc(senderName) + '</span><span class="chat-mood-tag' + tagToneCls + '">' + esc(displayLabel) + '</span>' + zhTag + '<span class="seq-time">' + fmtTime(item.ts) + '</span>');

            const visiblePlainText = viewMode === 'zh' && hasZh ? cleanZh : (viewMode === 'bilingual' && hasZh ? (cleanZh + '\\n' + cleanEn) : cleanEn);
            const lineCount = visiblePlainText ? visiblePlainText.split('\\n').length : 0;
            const isLongBubble = visiblePlainText.length > 360 || lineCount > 9;
            const bubbleKey = selKey + ':' + (item.turnIndex || 1) + ':' + idx;
            const isExpanded = state.expandedBubbles.has(bubbleKey);
            const collapseCls = isLongBubble ? (' is-collapsible' + (isExpanded ? ' is-expanded' : '')) : '';
            const expandBtnHtml = isLongBubble
              ? ('<div class="bubble-expand-bar"><button type="button" class="bubble-expand-btn" data-expand-bubble="' + esc(bubbleKey) + '">' + (isExpanded ? '收起 ▴' : '展开全文 ▾') + '</button></div>')
              : '';

            const procKey = selKey + ':proc:' + (item.turnIndex || 1) + ':' + idx;
            const processBoxHtml = !isParent ? renderProcessTimelineBox(item.processSteps, procKey, viewMode) : '';

            return \`
              <div class="chat-row \${isParent ? 'from-gemini' : 'from-gpt'}">
                \${renderAvatarBtn(avKey, { extraMood: item.label })}
                <div class="chat-col">
                  <div class="chat-meta">\${metaInner}</div>
                  <div class="chat-bubble\${bubbleStateCls}\${collapseCls}">\${processBoxHtml}<div class="chat-bubble-body">\${bodyInner}</div>\${expandBtnHtml}</div>
                </div>
              </div>\`;
          }).join('');

          let liveTypingHtml = '';
          if (sel.status === 'running') {
            const liveAct = sel.liveActivity || {};
            const actTypeMap = { cmd: '正在执行命令', think: '正在深度推理', commentary: '正在汇报阶段进展', patch: '正在修改代码', diff: '正在生成 Diff', routing: '正在路由调度' };
            const phaseLabel = actTypeMap[liveAct.type] || '正在思考并执行任务';
            const elapsedText = typeof liveAct.elapsedMs === 'number' && liveAct.elapsedMs > 0 ? (' · 已耗时 ' + fmtDur(liveAct.elapsedMs)) : '';
            const liveThinkHtml = sel.liveThinkingSummary
              ? ('<div class="live-think-box"><span class="think-step-kicker">💭 实时思考摘要</span>' + renderMarkdown(String(sel.liveThinkingSummary).trim()) + '</div>')
              : '';
            const liveSteps = Array.isArray(sel.liveProcessSteps) ? sel.liveProcessSteps.slice(-5) : [];
            const liveTimelineHtml = liveSteps.length > 0
              ? ('<div class="think-timeline" style="margin-top:6px">' + liveSteps.map((s) => renderProcessStepHtml(s, viewMode)).join('') + '</div>')
              : (liveAct.text && !sel.liveThinkingSummary ? ('<div class="live-act-line">' + esc(String(liveAct.text).slice(0, 180)) + '</div>') : '');
            liveTypingHtml = \`
              <div class="chat-row from-gpt">
                \${renderAvatarBtn(isLocalQwenFlow(sel) ? 'qwen_working' : 'gpt_working', { extraMood: phaseLabel })}
                <div class="chat-col">
                  <div class="chat-meta">
                    <span class="chat-sender">\${esc(workerShortTitle(sel) + ' · ' + (sel.modelShort || (isLocalQwenFlow(sel) ? 'qwen4' : 'sol')))}</span>
                    <span class="chat-mood-tag t-run">\${esc(phaseLabel)}</span>
                    <span class="seq-time">\${fmtTime(liveAct.ts || sel.updatedAt)}</span>
                  </div>
                  <div class="chat-bubble st-running">
                    <div class="typing-row">
                      <span class="typing-dots"><i></i><i></i><i></i></span>
                      <span>\${esc(phaseLabel + elapsedText)}</span>
                    </div>
                    \${liveThinkHtml}\${liveTimelineHtml}
                  </div>
                </div>
              </div>\`;
          }

          const chipsHtml = renderFileChips(sel.changedFiles, sel.worktreePath || sel.cwd);
          const diffHtml = sel.diffStat
            ? '<div class="diff-box"><strong>Diff 快照:</strong>\\n' + renderColorizedDiff(sel.diffStat) + '</div>'
            : '';
          const attachHtml = chipsHtml || diffHtml ? ('<div class="chat-attach-wrap">' + chipsHtml + diffHtml + '</div>') : '';
          const streamInner = topSysPills.join('') + chatItemsHtml + liveTypingHtml + attachHtml;
          detailBody = transBarHtml + '<div class="chat-stream">' + (streamInner || '<div class="empty-state">暂无对话记录</div>') + '</div>' +
            dashboard.systemLog(sel.interactions);
        }
      } else {
        const traces = (sel.trace || []).filter((t) => {
          if (state.traceFilter === 'ALL') return true;
          if (state.traceFilter === 'patch') return t.type === 'patch' || t.type === 'diff';
          return t.type === state.traceFilter;
        });

        const startMs = Date.parse(sel.startedAt || 0);
        const traceHtml = traces.map((t) => {
          const offset = startMs && t.ts ? '+' + fmtDur(Math.max(0, Date.parse(t.ts) - startMs)) : fmtTime(t.ts);
          let tagCls = 'b-muted';
          const badge = commandBadge(t);
          if (t.type === 'cmd') tagCls = badge.cls;
          else if (t.type === 'think') tagCls = 'b-purple';
          else if (t.type === 'patch' || t.type === 'diff') tagCls = 'b-ok';
          else if (['steer', 'network', 'warning'].includes(t.type) || (t.type === 'error' && t.text === 'error:completed')) tagCls = 'b-warn';
          else if (t.type === 'error') tagCls = 'b-err';

          return \`
            <div class="trace-row" onclick="this.classList.toggle('expanded')">
              <div class="trace-top">
                <span><span class="badge \${tagCls}">\${esc(t.type)}\${badge.label ? ' ' + esc(badge.label) : t.exitCode === 0 ? ' exit=0' : ''}</span></span>
                <span class="seq-time">\${esc(offset)}</span>
              </div>
              <div class="trace-text">\${commandDetails(t)}</div>
            </div>\`;
        }).join('');

        const chips = [
          ['ALL', '全部 (' + (sel.trace?.length || 0) + ')'],
          ['cmd', '命令'],
          ['think', '思考'],
          ['patch', '修改'],
          ['steer', '纠偏'],
          ['error', '错误'],
          ['warning', '告警'],
        ].map(([k, lbl]) =>
          '<button type="button" class="chip' + (state.traceFilter === k ? ' active' : '') + '" data-trace-filter="' + k + '">' + lbl + '</button>'
        ).join('');

        detailBody = \`
          <div class="sub-bar"><div class="chip-row">\${chips}</div></div>
          <div class="trace-list">\${traceHtml || '<div class="empty-state">该会话暂无匹配的 Trace 事件</div>'}</div>\`;
      }

      const listTitle = '需求 · ' + matches + ' 组' + (matches === data.summary.totalThreads ? ' / ' + data.summary.totalJobs + ' 次调用' : '（已筛选）');
      const detailTitle = '任务详情 · ' + sel.jobId.slice(0, 8);
      const cancelTargetId = target?.status === 'running' ? target.jobId : null;
      const wtTargetId = target?.worktreePath && target.status !== 'running' ? target.jobId : null;
      const targetOptions = targets.map((turn) => '<option value="' + esc(turn.jobId) + '" ' +
        (turn === target ? 'selected' : '') + '>' + esc((turn.stepId || '任务 ' + turn.turnIndex) + ' · ' +
        turn.jobId.slice(0, 8) + ' · ' + turn.status) + '</option>').join('');
      const cancelBusy = state.busyActions.has('cancel:' + cancelTargetId);
      const wtCheckBusy = state.busyActions.has('wt-check:' + wtTargetId);
      const wtApplyKey = 'wt-apply:' + wtTargetId;
      const wtApplyBusy = state.busyActions.has(wtApplyKey);
      const wtApplyConfirm = state.confirmingKey === wtApplyKey;
      const wtCleanKey = 'wt:' + wtTargetId;
      const wtBusy = state.busyActions.has(wtCleanKey);
      const wtCleanConfirm = state.confirmingKey === wtCleanKey;
      const cancelLabel = cancelBusy
        ? '中断中...'
        : '中断选中任务';
      const actionBtns =
        (sel.status === 'running' && cancelTargetId
          ? '<button type="button" class="danger-btn" data-cancel-job="' + esc(cancelTargetId) + '" ' + (cancelBusy ? 'disabled' : '') + '>' + esc(cancelLabel) + '</button>'
          : '') +
        (wtTargetId
          ? '<button type="button" class="mini-btn" data-integrate-wt-check="' + esc(wtTargetId) + '" ' + (wtCheckBusy ? 'disabled' : '') + ' title="使用临时索引无损检测补丁能否应用到主仓">' + (wtCheckBusy ? '检测中...' : '检查合入') + '</button>' +
            '<button type="button" class="mini-btn" data-integrate-wt-verify="' + esc(wtTargetId) + '" title="在隔离副本中运行宿主批准的测试">组合验证</button>' +
            '<button type="button" class="mini-btn' + (wtApplyConfirm ? ' active' : '') + '" data-integrate-wt-apply="' + esc(wtTargetId) + '" ' + (wtApplyBusy ? 'disabled' : '') + ' title="将隔离 Worktree 改动安全合入主仓工作区">' + (wtApplyBusy ? '合入中...' : (wtApplyConfirm ? '确认合入主仓?' : '合入主仓')) + '</button>' +
            '<button type="button" class="danger-btn" data-clean-wt-job="' + esc(wtTargetId) + '" ' + (wtBusy ? 'disabled' : '') + '>' + (wtBusy ? '清理中...' : (wtCleanConfirm ? '确认强删?' : '清理 Worktree')) + '</button>'
          : '');

      const projOptions = '<option value="ALL">全部项目</option>' + projects.map((p) =>
        '<option value="' + esc(p) + '"' + (state.projectFilter === p ? ' selected' : '') + '>' + esc(p) + '</option>'
      ).join('');

      const listPanel = \`
        <div class="card">
          <div class="card-title">
            <span>\${esc(listTitle)}</span>
            <div style="display:flex;gap:5px;align-items:center">
              <button type="button" id="export-json-btn" class="mini-btn" title="导出当前对话或全部历史范围，不受项目筛选限制">导出范围</button>
              <button type="button" id="translate-snippets-btn" class="mini-btn" \${state.translatingSnippets || translationDisabled || !flows.length ? 'disabled' : ''} title="将当前页前 20 条任务摘要发送至 Luna 中转站">\${state.translatingSnippets ? '翻译中...' : state.confirmingKey === snippetKey(flows) ? '确认中转？' : '批量译摘要'}</button>
            </div>
          </div>
          <div class="filter-bar">
            \${metadataButton(settings)}
            <select id="project-filter-select" class="filter-select" aria-label="按项目筛选">\${projOptions}</select>
            <button type="button" id="changed-only-toggle" class="mini-btn\${state.changedOnly ? ' active' : ''}">\${state.changedOnly ? '✓ 仅看有文件改动' : '仅看有文件改动'}</button>
          </div>
          <div class="job-list">\${listHtml}</div>
          \${pages > 1 ? '<div class="filter-bar"><button type="button" id="prev-page" class="mini-btn" ' +
            (page === 0 ? 'disabled' : '') + '>上一页</button><span>' + (page + 1) + ' / ' + pages +
            '</span><button type="button" id="next-page" class="mini-btn" ' + (page + 1 >= pages ? 'disabled' : '') + '>下一页</button></div>' : ''}
        </div>\`;
      if (sel.summaryOnly) return listPanel + '<div class="card empty-state">正在加载所选任务详情…</div>';
      return dashboard.panel(group) + listPanel + \`
        <div class="card task-detail" data-detail="\${esc(sel.jobId)}">
          <div class="card-title">
            <span>\${esc(detailTitle)}</span>
            <div class="task-buttons">\${actionBtns}\${statusBadge(sel)}<span>\${esc(target?.brief.handoff || '')}</span></div>
          </div>
          \${target?.workflow ? '<div class="meta-item"><span class="meta-k">' + esc(target.workflow.runLabel || '执行进度') + '</span><span class="meta-v">' + esc(target.workflow.label) + '</span></div>' : ''}
          <details class="fold" data-fold="technical"><summary>技术详情与用量 · \${esc(sel.modelShort)} · \${fmtDur(sel.durationMs)}</summary>
          <div class="meta-grid">
            <div class="meta-item"><span class="meta-k">目标模型 / 推理深度</span><span class="meta-v">\${esc(target?.modelShort || sel.modelShort)} · \${esc(target?.reasoningEffort || sel.reasoningEffort || 'high')}</span></div>
            \${target?.workflow?.durationLabel ? '<div class="meta-item"><span class="meta-k">用时</span><span class="meta-v">' + esc(target.workflow.durationLabel) + '</span></div>' : ''}
            \${(target?.workflow?.attemptLabels || []).map((line,i) => '<div class="meta-item"><span class="meta-k">尝试 ' + (i+1) + '</span><span class="meta-v">' + esc(line) + '</span></div>').join('')}
            \${networkInfo(target)}
            \${target?.accountWindow ? '<div class="meta-item"><span class="meta-k">账户窗口变化（非本任务用量）</span><span class="meta-v">5h ' + esc(target.accountWindow.used5hPct ?? '—') + ' / 周 ' + esc(target.accountWindow.usedWeeklyPct ?? '—') + ' 个百分点</span></div>' : ''}
            <div class="meta-item"><span class="meta-k">本次用时 / 需求累计计算</span><span class="meta-v">\${fmtDur(sel.durationMs)} / \${fmtDur(group.computeMs)}</span></div>
            <div class="meta-item"><span class="meta-k">操作目标 · 完成 \${sel.completedCount || 0} / 失败或中断 \${sel.failedCount || 0}</span><select class="filter-select" id="job-target" aria-label="选择具体操作任务">\${targetOptions}</select></div>
            <div class="meta-item"><span class="meta-k">实际目录 · 基准 \${esc(target?.worktreeBase?.slice(0, 10) || '—')}</span><span class="meta-v" title="\${esc(target?.worktreePath || target?.cwd || sel.cwd)}">\${esc(target?.worktreePath || target?.cwd || sel.cwd || '—')}</span></div>
            <div class="meta-item"><span class="meta-k">Session / Thread</span><span class="meta-v" title="\${esc(sel.threadId)}">\${esc(sel.sessionKey || (sel.threadId ? sel.threadId.slice(0, 12) : '临时'))}</span></div>
          </div>
          \${renderTokenBox(sel.tokenUsage, sel.cost, sel)}
          </details>
          <div class="chat-room-head">
            <div class="chat-duo">
              <div class="chat-duo-avs">
                \${renderAvatarBtn(resolveFlowGptMood(sel), { size: 'sm' })}
                <span class="chat-duo-link\${sel.status === 'running' ? ' live' : ''}">⇄</span>
                \${renderAvatarBtn(resolveFlowGeminiMood(sel), { size: 'sm' })}
              </div>
              <div class="chat-duo-meta">
                <div class="chat-duo-title">\${esc(workerShortTitle(sel))} ⇄ Gemini \${routeBadge(sel)}</div>
                <div class="chat-duo-sub">\${esc(target && (group.digest?.tasks?.[target.turnIndex]?.name || target.brief.title))}</div>
              </div>
            </div>
            <div class="seg-group">
              <button type="button" class="seg-btn\${state.subTab === 'summary' ? ' active' : ''}" data-subtab="summary">协作摘要</button>
              <button type="button" class="seg-btn\${state.subTab === 'interactions' ? ' active' : ''}" data-subtab="interactions">气泡对话</button>
              <button type="button" class="seg-btn\${state.subTab === 'trace' ? ' active' : ''}" data-subtab="trace">执行轨迹</button>
            </div>
          </div>
          \${detailBody}
          \${dashboard.report(group)}
        </div>\`;
    }

    function renderWaterfallTab(data) {
      const jobs = (data.jobs || []).slice(0, 24);
      if (jobs.length === 0) {
        return '<div class="card empty-state">暂无可绘制并发瀑布图的调度记录。</div>';
      }

      const groups = new Map();
      for (const j of jobs) {
        const key = j.conversationId || '独立 / 未知会话';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(j);
      }

      let html = '';
      for (const [convId, list] of groups) {
        const sorted = [...list].sort((a, b) => Date.parse(a.startedAt || 0) - Date.parse(b.startedAt || 0));
        const starts = sorted.map((j) => Date.parse(j.startedAt || 0)).filter(Number.isFinite);
        const ends = sorted.map((j) => {
          const s = Date.parse(j.startedAt || 0);
          if (j.finishedAt) return Date.parse(j.finishedAt);
          if (Number.isFinite(s) && typeof j.durationMs === 'number') return s + j.durationMs;
          return Date.now();
        }).filter(Number.isFinite);

        const minT = Math.min(...starts);
        const maxT = Math.max(minT + 1000, ...ends);
        const span = maxT - minT;

        const rows = sorted.map((j) => {
          const s = Date.parse(j.startedAt || minT);
          const dur = typeof j.durationMs === 'number' ? j.durationMs : Math.max(500, (j.finishedAt ? Date.parse(j.finishedAt) : Date.now()) - s);
          const leftPct = Math.max(0, Math.min(96, ((s - minT) / span) * 100));
          const widthPct = Math.max(3, Math.min(100 - leftPct, (dur / span) * 100));
          const barCls = j.status === 'running' ? 'run' : (j.ok ? 'ok' : 'err');
          return \`
            <div class="wf-row" data-wf-flow="\${esc(j.flowId || j.jobId)}" data-wf-job="\${esc(j.jobId)}">
              <div class="wf-row-label">
                <span>\${esc(j.modelShort)} (\${esc(j.reasoningEffort || 'high')}) · \${esc(j.kind)}</span>
                <span style="font-variant-numeric:tabular-nums">\${fmtDur(dur)}</span>
              </div>
              <div class="wf-track">
                <div class="wf-bar \${barCls}" style="left:\${leftPct.toFixed(1)}%;width:\${widthPct.toFixed(1)}%"></div>
              </div>
            </div>\`;
        }).join('');

        html += \`
          <div class="card wf-group">
            <div class="wf-group-head">
              <span>会话 \${esc(convId === '独立 / 未知会话' ? convId : convId.slice(0, 8))}</span>
              <span>跨度 \${fmtDur(span)} · \${sorted.length} 个任务</span>
            </div>
            \${rows}
          </div>\`;
      }
      return html;
    }

    function renderStatsTab(data) {
      const s = data.summary || {};
      const t = data.traceStats || {};
      const models = data.modelStats || [];
      const sessions = data.sessions || [];
      const mult = typeof s.multiplier === 'number' ? s.multiplier : 1.0;
      const routingUpgrade = data?.meta?.settings?.subscriptionSolUpgradeToAstra === true;
      const latestJob = (data.jobs || []).slice().sort((a, b) =>
        Date.parse(b.finishedAt || b.startedAt || 0) - Date.parse(a.finishedAt || a.startedAt || 0))[0] || null;
      const actualModel = latestJob?.modelShort || latestJob?.model || '暂无任务';
      const actualRoute = latestJob?.route || null;
      const actualRouteLabel = actualRoute === 'subscription' ? 'Plus 订阅' : actualRoute === 'relay' ? 'my-codex 中转' : actualRoute === 'local' ? '本地 Strata' : actualRoute || '未知';

      const modelRows = models.map((m) => \`
        <tr>
          <td><strong>\${esc(m.model)}</strong> <span class="badge b-purple">\${esc(m.effort)}</span></td>
          <td>\${m.count} (\${m.completed}✓)</td>
          <td>\${fmtDur(m.avgDurationMs)}</td>
          <td>\${fmtNum(m.netTokens)}</td>
          <td><strong>\${m.route === 'subscription' ? '订阅窗口' : m.route === 'local' ? '本地' : m.unknown === m.count ? '待核' : fmtUsd(m.actualUsd)}</strong></td>
        </tr>\`).join('');

      const sessionRows = sessions.map((sess) => {
        const pct = sess.used && sess.contextWindow ? Math.round((sess.used / sess.contextWindow) * 100) + '%' : '—';
        const sKey = sess.sessionKey || '';
        const wtKey = 'wt-sess:' + (sKey || sess.threadId);
        const wtSessConfirm = state.confirmingKey === wtKey;
        const closeKey = 'close-sess:' + (sKey || sess.threadId);
        const wtBtn = sess.worktreePath && !sess.worktreeCleaned
          ? '<button type="button" class="danger-btn" data-clean-wt-sess="' + esc(sKey) + '" ' + (state.busyActions.has(wtKey) ? 'disabled' : '') + '>' + (wtSessConfirm ? '确认强删?' : '清WT') + '</button> '
          : '';
        const closeBtn = '<button type="button" class="mini-btn" data-close-sess="' + esc(sKey) + '" data-close-tid="' + esc(sess.threadId) + '" data-close-cwd="' + esc(sess.originCwd || sess.cwd || '') + '" ' + (state.busyActions.has(closeKey) ? 'disabled' : '') + '>关闭</button>';
        return \`
          <tr>
            <td><strong>\${esc(sess.sessionKey || sess.threadId.slice(0, 8))}</strong></td>
            <td>\${esc(sess.sandbox)}</td>
            <td>\${pct}</td>
            <td>\${sess.worktreePath && !sess.worktreeCleaned ? '<span class="badge b-warn">未清理</span>' : '正常'}</td>
            <td style="white-space:nowrap">\${wtBtn}\${closeBtn}</td>
          </tr>\`;
      }).join('');

      const q = state.quota || data?.meta?.cachedQuota || null;
      const h = state.health || null;
      const quotaTiles = [];
      if (q?.primary) {
        quotaTiles.push(renderMiniRing(q.primary.remainingPercent, '5h 剩余', '已用 ' + q.primary.usedPercent + '%'));
      }
      if (q?.secondary) {
        quotaTiles.push(renderMiniRing(q.secondary.remainingPercent, '周额度', '已用 ' + q.secondary.usedPercent + '%'));
      }
      const ls = q?.localStrata || h?.localStrata || null;
      if (ls) {
        const lsCtx = ls.maxContext && ls.available ? (Math.round(ls.maxContext / 1024) + 'K') : '上下文未知';
        const lsBadge = ls.available
          ? '<span class="badge b-local">在线 ' + esc(ls.latencyMs ?? 0) + 'ms</span>'
          : '<span class="badge b-warn">' + (ls.responding ? '服务响应，模型未就绪' : '暂不可达') + '</span>';
        const lc = ls.lifecycle || null;
        const idleText =
          lc?.managed && typeof lc.idleRemainingMs === 'number' && lc.idleRemainingMs > 0
            ? ' · ' + Math.ceil(lc.idleRemainingMs / 60000) + 'm后自动释放'
            : (lc?.managed ? ' · 托管模式' : '');
        const strataAction = ls.available ? 'stop_strata' : 'start_strata';
        const strataBusy = state.busyActions.has('strata:' + strataAction);
        const strataBtnLabel = strataBusy
          ? (ls.available ? '释放中...' : '启动中...')
          : (ls.available ? '释放显存' : '启动本地');
        const strataBtnCls = ls.available ? 'danger-btn' : 'mini-btn';
        quotaTiles.push(
          '<div class="quota-tile">' +
            renderAvatarBtn(ls.available ? 'qwen_base' : 'qwen_error', { size: 'sm', extraMood: ls.available ? '本地 Strata 在线待命' : '本地 Strata 未启动' }) +
            '<div class="quota-tile-info" style="flex:1"><div class="quota-tile-title">Qwen4 本地 ' + lsBadge +
            '</div><div class="quota-tile-sub">' + esc(ls.model || 'qwen4-35b-a3b-compact') + ' · ' + lsCtx + ' · $0' + esc(idleText) + '</div></div>' +
            '<button type="button" class="' + strataBtnCls + '" data-strata-action="' + strataAction + '" ' + (strataBusy ? 'disabled' : '') + '>' + strataBtnLabel + '</button></div>'
        );
      }
      if (q?.gateway) {
        quotaTiles.push(
          '<div class="quota-tile"><div class="quota-tile-info"><div class="quota-tile-title">Magpie 网关 ' +
            (q.gateway.reachable ? '<span class="badge b-ok">在线 ' + esc(q.gateway.latencyMs ?? 0) + 'ms</span>' : '<span class="badge b-warn">探测未通过</span>') +
            '</div><div class="quota-tile-sub">' + esc(q.gateway.url || '') + (q.cached ? ' · SWR缓存' : ' · 实时') + '</div></div></div>'
        );
      }
      if (h) {
        quotaTiles.push(
          '<div class="quota-tile"><div class="quota-tile-info"><div class="quota-tile-title">协议自检 ' +
            (h.ok ? '<span class="badge b-ok">OK</span>' : '<span class="badge b-err">异常</span>') +
            '</div><div class="quota-tile-sub">模型 ' + (h.modelCount || 0) + ' · 残留WT ' + (h.storage?.residualWorktrees ?? 0) + '</div></div></div>'
        );
      }
      const healthQuotaCard = \`
        <div class="card">
          <div class="card-title">
            <span>环境健康与网关/额度（SWR 缓存）</span>
            <button type="button" id="refresh-health-btn" class="mini-btn" \${state.loadingHealth ? 'disabled' : ''}>\${state.loadingHealth ? '自检中...' : '刷新自检/额度'}</button>
          </div>
          \${quotaTiles.length ? '<div class="quota-strip">' + quotaTiles.join('') + '</div>' : '<div class="empty-state" style="padding:10px">点击右上角“刷新自检/额度”读取网关延迟、官方窗口额度与 Doctor 状态</div>'}
          <div class="quota-strip" style="margin-top:8px"><div class="quota-tile"><div class="quota-tile-info"><div class="quota-tile-title">当前实际模型 <strong>\${esc(actualModel)}</strong> <span class="badge \${actualRoute === 'subscription' ? 'b-ok' : actualRoute === 'relay' ? 'b-purple' : 'b-muted'}">\${esc(actualRouteLabel)}</span></div><div class="quota-tile-sub">最近一次任务的实际执行模型和路线</div></div></div><div class="quota-tile"><div class="quota-tile-info"><div class="quota-tile-title">订阅路线模型升级 <span class="badge \${routingUpgrade ? 'b-ok' : 'b-muted'}">\${routingUpgrade ? '已开启' : '已关闭'}</span></div><div class="quota-tile-sub">开启后，Sol 任务在 Plus 订阅路线使用 GPT-6.3 Astra，中转路线仍使用 GPT-6.2 Sol</div></div><button type="button" id="toggle-subscription-sol-upgrade" class="mini-btn\${routingUpgrade ? ' active' : ''}">切换</button></div></div>
        </div>\`;

      const totalCostSafe = Math.max(0.000001, s.actualCostUsd || 0);
      const pUncCost = Math.round(((s.uncachedCostUsd || 0) / totalCostSafe) * 100);
      const pCacheCost = Math.round(((s.cachedCostUsd || 0) / totalCostSafe) * 100);
      const pOutCost = Math.max(0, 100 - pUncCost - pCacheCost);

      const presetChips = [0.15, 0.2, 0.5, 0.8, 1.0].map((v) =>
        '<button type="button" class="chip' + (Math.abs(mult - v) < 0.0001 ? ' active' : '') + '" data-preset-mult="' + v + '">' + v + '×</button>'
      ).join('');

      return \`
        \${healthQuotaCard}
        \${data.relaySpending?.groups?.length ? '<section class="card"><div class="card-title">中转账本 · ' + esc(data.relaySpending.day) + '</div>' +
          data.relaySpending.groups.map(row => '<div class="meta-item"><span class="meta-k">' +
            esc(({translation:'翻译',observer:'观察',question:'问答',legacy:'旧记录',delegate:'委派',review:'审查',standalone:'未关联'})[row.source] || row.source) +
            ' · ' + esc(row.requests) + ' 次</span><span class="meta-v">' + (row.status === 'held' ? '保留 / 用量待核 ' : '已结算估值 ') + fmtUsd(row.usd) + '</span></div>').join('') + '</section>' : ''}

        <div class="card">
          <div class="card-title">
            <span>中转费用估算 · 按面板倍率</span>
            <span class="badge \${mult < 1 ? 'b-ok' : 'b-muted'}">倍率 ×\${mult}</span>
          </div>
          <div class="cost-hero">
            <span class="cost-main-val">\${models.some(m => m.route === 'relay' && m.unknown < m.count) ? fmtUsd(s.actualCostUsd) : '—'}</span>
            <span class="cost-official-ref">
              \${mult !== 1 ? ('官方原价 ' + fmtUsd(s.officialCostUsd) + ' · ') : ''}缓存已省 \${fmtUsd(s.cacheSavedUsd)}
            </span>
          </div>
          <div class="token-bar">
            <span class="t-seg-read" style="width:\${pCacheCost}%"></span>
            <span class="t-seg-uncached" style="width:\${pUncCost}%"></span>
            <span class="t-seg-out" style="width:\${pOutCost}%"></span>
          </div>
          <div class="token-legend">
            <span><i class="dot-i" style="background:var(--warn)"></i>Uncached \${fmtUsd(s.uncachedCostUsd)}</span>
            <span><i class="dot-i" style="background:var(--cache)"></i>Cached \${fmtUsd(s.cachedCostUsd)}</span>
            <span><i class="dot-i" style="background:var(--purple)"></i>Output \${fmtUsd(s.outputCostUsd)}</span>
          </div>

          <div class="multiplier-bar">
            <div class="multiplier-input-wrap">
              <span style="font-size:11px;color:var(--text-dim)">中转倍率</span>
              <input id="multiplier-input" class="multiplier-input" type="number" min="0" max="100" step="0.05" value="\${mult}" aria-label="计费倍率" />
              <button id="apply-multiplier-btn" type="button" class="apply-btn">应用</button>
            </div>
            <div class="chip-row">\${presetChips}</div>
          </div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">总调度 / 成功率</div>
            <div class="kpi-val">\${s.totalJobs || 0} 次</div>
            <div class="kpi-sub">成功 \${s.completedJobs || 0} · 失败/中断 \${s.failedJobs || 0} (\${s.successRate || 0}%)</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">平均单次耗时</div>
            <div class="kpi-val">\${fmtDur(s.avgDurationMs)}</div>
            <div class="kpi-sub">累计等待/执行 \${fmtDur(s.totalDurationMs)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">净消耗 Token</div>
            <div class="kpi-val">\${fmtNum(s.netTokens)}</div>
            <div class="kpi-sub">Uncached \${fmtNum(s.totalUncachedInput)} + Out \${fmtNum(s.totalOutput)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">缓存命中率</div>
            <div class="kpi-val">\${((s.cacheHitRatio || 0) * 100).toFixed(1)}%</div>
            <div class="kpi-sub">Cache Read \${fmtNum(s.totalCachedInput)} · Worktree \${s.uncleanedWorktrees || 0}</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title"><span>模型与推理深度分布</span></div>
          \${models.length ? \`<table class="stat-table"><thead><tr><th>模型 · 深度</th><th>尝试次数</th><th>均耗</th><th>净Token</th><th>费用</th></tr></thead><tbody>\${modelRows}</tbody></table>\` : '<div class="empty-state">暂无统计数据</div>'}
        </div>

        <div class="card">
          <div class="card-title"><span>内部执行活动健康度（来自 Trace）</span></div>
          <div class="meta-grid" style="margin-bottom:0">
            <div class="meta-item"><span class="meta-k">命令执行</span><span class="meta-v">\${t.cmdTotal || 0} 次 · \${t.cmdNoMatch || 0} 未匹配 · \${t.cmdRecovered || 0} 重跑成功 · \${t.cmdFailed || 0} 其他非零退出</span></div>
            <div class="meta-item"><span class="meta-k">思考推理块</span><span class="meta-v">\${t.think || 0} 段</span></div>
            <div class="meta-item"><span class="meta-k">文件改动 / Diff</span><span class="meta-v">\${t.patch || 0} 次</span></div>
            <div class="meta-item"><span class="meta-k">中途纠偏 / 诊断去重</span><span class="meta-v">纠偏 \${t.steer || 0} · 异常 \${t.error || 0} · 告警 \${t.warning || 0}</span></div>
          </div>
        </div>

        <div class="card">
          <div class="card-title"><span>持久会话与隔离 Worktree（\${sessions.length}）</span></div>
          \${sessions.length ? \`<table class="stat-table"><thead><tr><th>SessionKey</th><th>沙盒</th><th>上下文</th><th>Worktree</th><th>操作</th></tr></thead><tbody>\${sessionRows}</tbody></table>\` : '<div class="empty-state" style="padding:14px">当前无活跃持久会话</div>'}
        </div>

        <div class="rate-note">
          计费基准（OpenAI 标准价 $/1M，输入 / 缓存 / 输出）：gpt-6.2-sol $2/$0.1/$10 · gpt-6.3-astra $8/$0.4/$40 · gpt-6.1-terra $0.5/$0.025/$2.5 · gpt-6-luna $0.1/$0.01/$0.5（output 已含 reasoning）。
        </div>\`;
    }

    function computeRenderSig(data) {
      const flows = data?.threads || data?.jobs || [];
      const sel = flows.find((f) => (f.id || f.jobId) === state.selectedFlowId) || flows[0] || null;
      return JSON.stringify([
        state.avatarsVersion,
        dashboard.signature,
        state.tab,
        state.scope,
        state.subTab,
        state.traceFilter,
        state.projectFilter,
        state.changedOnly,
        state.selectedFlowId,
        state.selectedJobId,
        data?.meta?.revision,
        state.error,
        data?.meta?.settings?.metadataOnly,
        data?.meta?.settings?.translationDisabled,
        data?.meta?.settings?.autoTranslate,
        state.loadingHealth,
        state.translatingSnippets,
        state.translationErrors.get(selectedTask(sel)?.jobId) || null,
        state.snippetTranslateErr,
        state.confirmingKey,
        [...state.translatingJobs].sort(),
        [...state.busyActions].sort(),
        [...state.expandedBubbles].sort(),
        [...state.expandedProcesses].sort(),
        data?.meta?.settings,
        data?.meta?.translation?.cacheEntries,
        data?.meta?.translation?.model,
        data?.meta?.translation?.route,
        data?.meta?.translation?.requests,
        data?.summary?.totalJobs,
        data?.summary?.runningJobs,
        data?.summary?.actualCostUsd,
        flows.slice(0, 30).map((f) => [f.id || f.jobId, f.status, f.route, f.turnCount, f.durationMs, f.worktreePath, f.snippetZh ? 1 : 0]),
        sel ? [sel.id || sel.jobId, sel.status, sel.route, sel.routeReason, sel.activeCancelJobId, sel.activeWorktreeJobId, sel.runningJobIds?.length, sel.quotaUsage?.measured, sel.quotaUsage?.used5hPct, sel.quotaUsage?.usedWeeklyPct, sel.scopeViolationsCount, sel.network, sel.deadlineAt, sel.status === "running" ? Math.floor(Date.now() / 5000) : null, sel.liveActivity?.ts, sel.liveActivity?.text, sel.liveThinkingSummary, sel.liveProcessSteps?.length, sel.processSteps?.length, sel.interactions?.length, sel.trace?.length, sel.diffStat?.length, sel.changedFiles?.length, sel.hasUntranslated, sel.promptZh ? 1 : 0] : null,
        state.quota?.fetchedAt,
        state.quota?.gateway?.reachable,
        state.health?.ok,
        state.health?.modelCount,
      ]);
    }

    const globalOptions = [
      ['avatarExpressions', '表情差分'],
      ['alwaysAutoTranslate', '始终自动翻译', '所选会话的待译内容'],
      ['alwaysObserver', '始终开启 Luna 观察', '所选需求和任务记录摘要'],
    ];

    function globalControls(settings) {
      return '<div class="filter-bar">全局设置' + globalOptions.map(([key, label, payload]) => {
        const on = settings[key];
        const paused = payload && (settings.metadataOnly || settings.translationDisabled);
        const title = payload ? '覆盖所有项目，关闭后恢复项目设置。' + payload + '（含本地任务）将发送到 Luna 中转站' : '关闭后所有角色使用默认头像';
        const status = state.confirmingKey === key ? '确认所有项目？' : on ? (paused ? '已暂停' : '开') : '关';
        return '<button type="button" id="toggle-' + key + '" class="mini-btn' + (on ? ' active' : '') +
          '" aria-pressed="' + on + '" title="' + title + '"' + (paused && !on ? ' disabled' : '') +
          '>' + label + ' · ' + status + '</button>';
      }).join('') + '</div>';
    }

    function render(force = true) {
      dashboard.sync();
      renderHeader();
      dashboard.locator();
      if (!force && document.activeElement?.id === 'luna-question' && selectedFlow()?.observerEnabled) return;
      if (state.error && !state.data) {
        mainEl.innerHTML = '<div class="card empty-state">读取数据失败：' + esc(state.error) + '</div>';
        state.lastRenderSig = '';
        return;
      }
      if (!state.data) return;

      // Zero-flicker guard: skip background poll redraw when user is selecting text or content signature is unchanged
      const activeSel = window.getSelection ? String(window.getSelection()) : '';
      if (!force && activeSel) return;
      const sig = computeRenderSig(state.data);
      if (!force && sig === state.lastRenderSig) return;
      state.lastRenderSig = sig;

      const prevWinScroll = window.scrollY;
      const anchorTop = mainEl.querySelector('[data-detail]')?.getBoundingClientRect().top;
      const previousTask = mainEl.querySelector('[data-detail]')?.dataset.detail;
      const opened = [...mainEl.querySelectorAll('details[data-fold][open]')].map(node => node.dataset.fold);

      let banner = '';
      if (state.scope === 'current' && !state.data.meta.hasCurrentConvJobs) {
        banner = '<div class="scope-banner">尚未找到属于当前对话的任务。未归属任务请切换到“全部历史”查看。</div>';
      }
      if (state.error) banner += '<div class="scope-banner">刷新失败：' + esc(state.error) + '，当前显示上次数据。</div>';
      const preferences = state.data.meta.settings;
      const latestRoutingJob = (state.data.jobs || []).slice().sort((a, b) =>
        Date.parse(b.finishedAt || b.startedAt || 0) - Date.parse(a.finishedAt || a.startedAt || 0))[0] || null;
      const latestRoutingModel = latestRoutingJob?.modelShort || latestRoutingJob?.model || '暂无任务';
      const latestRoutingRoute = latestRoutingJob?.route === 'subscription' ? 'Plus 订阅' : latestRoutingJob?.route === 'relay' ? 'my-codex 中转' : latestRoutingJob?.route === 'local' ? '本地 Strata' : '未知路线';
      const routingEnabled = preferences.subscriptionSolUpgradeToAstra === true;
      banner += '<div class="scope-banner">当前实际模型 <strong>' + esc(latestRoutingModel) + '</strong> · ' + esc(latestRoutingRoute) + ' · 订阅 Sol→Astra <strong>' + (routingEnabled ? '已开启' : '已关闭') + '</strong> <button type="button" id="toggle-subscription-sol-upgrade-global" class="mini-btn">切换</button></div>';
      banner += globalControls(preferences);
      if (state.tab !== 'flow' || !state.data.threads.length) {
        banner += '<div class="filter-bar">' + metadataButton(preferences) + '</div>';
      }

      if (state.tab === 'flow') {
        mainEl.innerHTML = banner + renderFlowTab(state.data);
      } else if (state.tab === 'waterfall') {
        mainEl.innerHTML = banner + renderWaterfallTab(state.data);
      } else {
        mainEl.innerHTML = banner + renderStatsTab(state.data);
      }

      if (previousTask && mainEl.querySelector('[data-detail]')?.dataset.detail === previousTask) {
        mainEl.querySelectorAll('details[data-fold]').forEach(node => { node.open = opened.includes(node.dataset.fold); });
      }
      if (prevWinScroll > 0) {
        const detail = mainEl.querySelector('[data-detail]');
        const pinned = !force && previousTask === detail?.dataset.detail && anchorTop < 100;
        window.scrollTo(0, pinned ? window.scrollY + detail.getBoundingClientRect().top - anchorTop : prevWinScroll);
      }

      bindDynamicEvents();
    }

    function bindDynamicEvents() {
      dashboard.bind();
      document.getElementById('prev-page')?.addEventListener('click', () => showPage(state.page - 1));
      document.getElementById('next-page')?.addEventListener('click', () => showPage(state.page + 1));
      document.getElementById('reset-filters')?.addEventListener('click', () => {
        state.projectFilter = 'ALL';
        state.changedOnly = false;
        showPage();
      });
      document.getElementById('job-target')?.addEventListener('change', (event) => {
        state.selectedJobId = event.target.value;
        state.confirmingKey = null;
        render(true);
      });
      for (const [key, label, payload] of globalOptions) {
        document.getElementById('toggle-' + key)?.addEventListener('click', () => {
          const enable = !state.data.meta.settings[key];
          if (enable && payload && !confirmRelay(key, '再次点击为所有项目启用「' + label + '」，' +
              payload + '（含本地任务）将发送至 Luna 中转站')) return;
          if (key === 'alwaysAutoTranslate') {
            state.autoAttempts.clear();
            state.translationErrors.clear();
          }
          saveSettingsPatch({ [key]: enable });
        });
      }
      document.getElementById('toggle-metadata')?.addEventListener('click', () =>
        saveSettingsPatch({ metadataOnly: !state.data?.meta?.settings?.metadataOnly }));
      document.getElementById('toggle-subscription-sol-upgrade-global')?.addEventListener('click', () =>
        saveSettingsPatch({ subscriptionSolUpgradeToAstra: !state.data?.meta?.settings?.subscriptionSolUpgradeToAstra }));

      mainEl.querySelectorAll('[data-trans-view]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextView = btn.dataset.transView;
          saveSettingsPatch({ translationView: nextView });
        });
      });

      const toggleAutoBtn = document.getElementById('toggle-auto-trans');
      if (toggleAutoBtn) {
        toggleAutoBtn.addEventListener('click', () => {
          const flow = selectedFlow();
          if (!flow?.projectKey) return;
          if (!flow.autoTranslate && !confirmRelay('auto-trans:' + flow.projectKey,
              '再次点击将为本项目开启中转翻译，包括本地任务的待译内容')) return;
          for (const turn of flow.turns) {
            state.autoAttempts.delete(turn.jobId);
            state.translationErrors.delete(turn.jobId);
          }
          saveSettingsPatch({ projectKey: flow.projectKey, autoTranslate: !flow.autoTranslate });
        });
      }

      const transJobBtn = document.getElementById('translate-job-btn');
      if (transJobBtn) {
        transJobBtn.addEventListener('click', () => {
          const flow = selectedFlow();
          if (!flow || flow.summaryOnly) return;
          const task = selectedTask(flow);
          if (!task) return;
          if (flow.hasLocal && !flow.autoTranslate && !confirmRelay('translate:' + task.jobId,
              '再次点击将本地任务的待译文本发送至 Luna 中转站')) return;
          translateTask(flow.id, task.jobId, true);
        });
      }

      const transSnipBtn = document.getElementById('translate-snippets-btn');
      if (transSnipBtn) {
        transSnipBtn.addEventListener('click', () => triggerTranslateSnippets());
      }

      mainEl.querySelectorAll('[data-subtab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.subTab = btn.dataset.subtab;
          render();
        });
      });

      mainEl.querySelectorAll('[data-trace-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.traceFilter = btn.dataset.traceFilter;
          render();
        });
      });

      mainEl.querySelectorAll('[data-wf-flow]').forEach((row) => {
        row.addEventListener('click', () => {
          state.selectedFlowId = row.dataset.wfFlow;
          state.selectedJobId = row.dataset.wfJob;
          state.page = 0;
          state.projectFilter = 'ALL';
          state.changedOnly = false;
          state.confirmingKey = null;
          state.tab = 'flow';
          fetchOverview();
        });
      });

      const multInput = document.getElementById('multiplier-input');
      const applyMultBtn = document.getElementById('apply-multiplier-btn');
      if (multInput && applyMultBtn) {
        applyMultBtn.addEventListener('click', () => saveMultiplier(multInput.value));
        multInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            multInput.blur();
            saveMultiplier(multInput.value);
          }
        });
      }

      const upgradeBtn = document.getElementById('toggle-subscription-sol-upgrade');
      if (upgradeBtn) upgradeBtn.addEventListener('click', () =>
        saveSettingsPatch({ subscriptionSolUpgradeToAstra: !state.data?.meta?.settings?.subscriptionSolUpgradeToAstra }));

      mainEl.querySelectorAll('[data-preset-mult]').forEach((btn) => {
        btn.addEventListener('click', () => saveMultiplier(btn.dataset.presetMult));
      });

      const projSel = document.getElementById('project-filter-select');
      if (projSel) {
        projSel.addEventListener('change', () => {
          state.projectFilter = projSel.value;
          showPage();
        });
      }

      const changedToggle = document.getElementById('changed-only-toggle');
      if (changedToggle) {
        changedToggle.addEventListener('click', () => {
          state.changedOnly = !state.changedOnly;
          showPage();
        });
      }

      const exportBtn = document.getElementById('export-json-btn');
      if (exportBtn) {
        exportBtn.addEventListener('click', async () => {
          try {
            const { conversationId, token } = getActiveContext();
            const headers = { 'Content-Type': 'application/json' };
            if (token) headers['X-Sidecar-Token'] = token;
            const response = await (window.sidecar?.fetch || fetch)('/api/overview', {
              method: 'POST', headers, body: JSON.stringify({ conversationId, scope: state.scope, full: true }),
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const detail = await response.json();
            if (!detail.threads || detail.threads.some((flow) => flow.summaryOnly)) throw new Error('未取得完整详情');
            const blob = new Blob([JSON.stringify(detail, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'subagent-hub-telemetry-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showToast('已导出遥测 JSON');
          } catch (e) {
            showToast('导出失败: ' + e.message);
          }
        });
      }

      mainEl.querySelectorAll('[data-chip-path]').forEach((btn) => {
        btn.addEventListener('click', () => {
          copyFileChipPath(btn.dataset.chipCwd || '', btn.dataset.chipPath || '');
        });
      });

      mainEl.querySelectorAll('[data-cancel-job]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const jobId = btn.dataset.cancelJob;
          if (!jobId) return;
          runControlAction('cancel:' + jobId, { action: 'cancel_job', jobId });
        });
      });

      mainEl.querySelectorAll('[data-integrate-wt-check]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const jobId = btn.dataset.integrateWtCheck;
          if (!jobId) return;
          runControlAction('wt-check:' + jobId, { action: 'integrate_worktree', jobId, mode: 'check' });
        });
      });

      mainEl.querySelectorAll('[data-integrate-wt-verify]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const jobId = btn.dataset.integrateWtVerify;
          runControlAction('wt-verify:' + jobId, { action: 'integrate_worktree', jobId, mode: 'verify' });
        });
      });

      mainEl.querySelectorAll('[data-integrate-wt-apply]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const jobId = btn.dataset.integrateWtApply;
          if (!jobId) return;
          const actionKey = 'wt-apply:' + jobId;
          if (state.confirmingKey !== actionKey) {
            armInlineConfirm(actionKey);
            showToast('再次点击“确认合入主仓?”即可将 Worktree 补丁应用到主仓');
            return;
          }
          runControlAction(actionKey, { action: 'integrate_worktree', jobId, mode: 'apply', cleanupAfter: false });
        });
      });

      mainEl.querySelectorAll('[data-clean-wt-job]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const jobId = btn.dataset.cleanWtJob;
          if (!jobId) return;
          const actionKey = 'wt:' + jobId;
          const force = state.confirmingKey === actionKey;
          runControlAction(actionKey, { action: 'cleanup_worktree', jobId, force });
        });
      });

      mainEl.querySelectorAll('[data-clean-wt-sess]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const sessionKey = btn.dataset.cleanWtSess;
          if (!sessionKey) return;
          const actionKey = 'wt-sess:' + sessionKey;
          const force = state.confirmingKey === actionKey;
          runControlAction(actionKey, { action: 'cleanup_worktree', sessionKey, force });
        });
      });

      mainEl.querySelectorAll('[data-close-sess]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const sessionKey = btn.dataset.closeSess || undefined;
          const threadId = btn.dataset.closeTid || undefined;
          const cwd = btn.dataset.closeCwd || undefined;
          runControlAction('close-sess:' + (sessionKey || threadId), { action: 'close_session', sessionKey, threadId, cwd });
        });
      });

      mainEl.querySelectorAll('[data-strata-action]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.strataAction;
          if (!act) return;
          await runControlAction('strata:' + act, { action: act, force: true });
          fetchHealthAndQuota({ forceQuota: true });
        });
      });

      mainEl.querySelectorAll('[data-av-key]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openAvatarLightbox(btn.dataset.avKey, btn.dataset.avMood || '');
        });
      });

      mainEl.querySelectorAll('[data-expand-bubble]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const key = btn.dataset.expandBubble;
          if (!key) return;
          if (state.expandedBubbles.has(key)) state.expandedBubbles.delete(key);
          else state.expandedBubbles.add(key);
          render(true);
        });
      });

      mainEl.querySelectorAll('[data-toggle-proc]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const key = btn.dataset.toggleProc;
          if (!key) return;
          if (state.expandedProcesses.has(key)) state.expandedProcesses.delete(key);
          else state.expandedProcesses.add(key);
          render(true);
        });
      });

      const refreshHealthBtn = document.getElementById('refresh-health-btn');
      if (refreshHealthBtn) {
        refreshHealthBtn.addEventListener('click', () => fetchHealthAndQuota({ forceQuota: true }));
      }
    }

    // Avatar lightbox close handlers
    const avLightboxEl = document.getElementById('avatar-lightbox');
    const avCloseBtn = document.getElementById('av-modal-close');
    if (avCloseBtn) avCloseBtn.addEventListener('click', closeAvatarLightbox);
    if (avLightboxEl) {
      avLightboxEl.addEventListener('click', (e) => {
        if (e.target === avLightboxEl) closeAvatarLightbox();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAvatarLightbox();
    });

    // Header events
    tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tab = btn.dataset.tab;
        render(true);
        void dashboard.observe();
        if (state.tab === 'stats' && !state.health) {
          fetchHealthAndQuota({ forceQuota: false });
        }
      });
    });

    scopeCurrentBtn.addEventListener('click', () => {
      state.scope = 'current';
      state.projectFilter = 'ALL';
      state.changedOnly = false;
      showPage();
    });

    scopeAllBtn.addEventListener('click', () => {
      state.scope = 'all';
      state.projectFilter = 'ALL';
      state.changedOnly = false;
      showPage();
    });

    refreshBtn.addEventListener('click', () => {
      state.lastRenderSig = '';
      fetchOverview(true);
    });

    // Initial load + adaptive polling while visible + immediate refresh on tab wake
    if (getActiveContext().conversationId) state.scope = 'current';
    fetchAvatars();
    fetchOverview();
    document.addEventListener('visibilitychange', () => {
      dashboard.sync();
      if (document.visibilityState === 'visible') {
        fetchOverview();
      }
    });
    setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchOverview();
      }
    }, 2500);
  })();
  </script>
</body>
</html>`;
}
