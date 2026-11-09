// AGIS 前端的全部逻辑。独立文件，避免和 HTML 模板的转义打架。

let state = { adapters: [], runs: [] };
let currentId = null;
let refreshTimer = null;
let sending = false;

// ---------- 面板 ----------

async function loadState() {
  try {
    const r = await fetch("/api/state");
    state = await r.json();
    renderAdapters();
    renderAttention();
    renderRuns();
    if (currentId) loadDetail(currentId);
  } catch (e) {
    console.error(e);
  }
}

// 面板先回答一个问题：现在有没有事需要我。
// 没有就整条横幅不出现——健康状态不占空间。
function renderAttention() {
  const el = document.getElementById("attention");
  const groups = state.needsAttention || [];
  const total = groups.reduce((s, g) => s + g.count, 0);
  if (!total) {
    el.style.display = "none";
    el.innerHTML = "";
    return;
  }
  el.style.display = "block";
  const head = `<div class="head">${total} 件事需要你处理</div>`;
  const items = groups
    .flatMap((g) =>
      g.items.map(
        (it) =>
          `<div class="item" data-run="${esc(g.runId)}"><span class="run">${esc(g.runId.slice(11, 19))}</span>` +
          `<span class="t">${esc(it.title)}</span><span class="why">${esc(it.reason)}</span></div>`
      )
    )
    .join("");
  el.innerHTML = head + items;
  el.querySelectorAll(".item").forEach((node) => {
    node.onclick = () => {
      currentId = node.dataset.run;
      renderRuns();
      loadDetail(currentId);
    };
  });
}

function renderAdapters() {
  const el = document.getElementById("adapters");
  el.innerHTML = state.adapters
    .map((a) => {
      const cls = a.ok ? "chip ok" : "chip bad";
      const q = { subscription: "订阅", credits: "积分", api: "按量", free: "免费" }[a.quota] || a.quota;
      return `<div class="${cls}" title="${esc(a.reason)}"><span class="dot"></span>${esc(a.name)} · ${q}</div>`;
    })
    .join("");
}

function renderRuns() {
  const el = document.getElementById("runs");
  if (!state.runs.length) {
    el.innerHTML = '<div class="empty" style="padding:20px 16px">还没有运行记录</div>';
    return;
  }
  // 有未完成任务的排前面，其余保持时间倒序
  const sorted = [...state.runs].sort((a, b) => {
    const pa = a.badCount && a.finishedAt ? 1 : 0;
    const pb = b.badCount && b.finishedAt ? 1 : 0;
    return pb - pa;
  });
  el.innerHTML = sorted
    .map((r) => {
      const active = r.id === currentId ? " active" : "";
      const warn = r.badCount && r.finishedAt ? ' style="border-left:2px solid var(--amber)"' : "";
      return `<div class="run-item${active}" data-id="${r.id}"${warn}>
        <div class="run-goal">${esc(r.goal || "（无目标）")}</div>
        <div class="run-meta"><span>${esc(r.adapter)}</span><span>${r.okCount || 0}✓/${r.badCount || 0}✗</span><span>${esc((r.startedAt || "").slice(11, 16))}</span></div>
      </div>`;
    })
    .join("");
  el.querySelectorAll(".run-item").forEach((node) => {
    node.onclick = () => {
      currentId = node.dataset.id;
      renderRuns();
      loadDetail(currentId);
    };
  });
}

async function loadDetail(id) {
  const el = document.getElementById("detail");
  try {
    const r = await fetch("/api/run/" + id);
    if (!r.ok) {
      el.innerHTML = '<div class="empty">读不到这条运行</div>';
      return;
    }
    const data = await r.json();
    renderDetail(data);
    if (data.meta && !data.meta.finishedAt) scheduleRefresh(id);
  } catch (e) {
    el.innerHTML = '<div class="empty">加载失败：' + esc(String(e)) + "</div>";
  }
}

function scheduleRefresh(id) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (currentId === id) loadDetail(id);
  }, 1500);
}

function renderDetail(data) {
  const el = document.getElementById("detail");
  const m = data.meta || {};
  const tasks = data.tasks || [];
  const groups = new Map();
  for (const t of tasks) {
    const base = t.id.replace(/-r\d+$/, "");
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(t);
  }
  let okCount = 0;
  let badCount = 0;
  for (const attempts of groups.values()) {
    const last = attempts[attempts.length - 1];
    if (last.status === "ok") okCount++;
    else badCount++;
  }

  const running = !m.finishedAt;
  let html = '<div class="run-head">';
  html += `<h1>${esc(m.goal || "（无目标）")}</h1>`;
  html += `<div class="meta">${esc(m.runId)} · ${esc(m.adapter)} · ${esc((m.startedAt || "").replace("T", " ").slice(0, 19))}`;
  if (running) html += ' · <span class="live">运行中</span>';
  html += "</div></div>";
  html += `<div class="summary-bar"><span class="pill">${groups.size} 条任务</span><span class="pill good">${okCount} 通过</span>`;
  if (badCount) html += `<span class="pill bad">${badCount} 未通过</span>`;
  html += "</div>";

  if (!tasks.length) {
    html += '<div class="empty-run">这条运行还没落任务数据（可能正在规划）</div>';
  }

  for (const [base, attempts] of groups) {
    const last = attempts[attempts.length - 1];
    const icon = last.status === "ok" ? "✓" : "✗";
    const color = last.status === "ok" ? "var(--green)" : "var(--red)";
    html += '<div class="task">';
    html += `<div class="task-head"><span style="color:${color};font-weight:700">${icon}</span>
      <span class="task-title">${esc(attempts[0].title.replace(/（改派）$/, ""))}</span>
      <span class="task-id">${esc(base)}${attempts.length > 1 ? " · 尝试 " + attempts.length + " 次" : ""}</span></div>`;
    for (const t of attempts) {
      if (attempts.length > 1) {
        html += `<div class="attempt-label">第 ${t.attempt} 次 · ${esc(t.id)}</div>`;
      }
      html += '<div class="task-body">';
      html += `<div class="kv"><span class="k">状态</span><span class="v">${esc(t.status)} · ${esc(t.adapterId || "?")}</span></div>`;
      if (t.summary) html += `<div class="kv"><span class="k">摘要</span><span class="v">${esc(t.summary)}</span></div>`;
      if (t.changedFiles && t.changedFiles.length) {
        html += `<div class="kv"><span class="k">改动</span><span class="v">${t.changedFiles.map(esc).join("、")}</span></div>`;
      }
      if (t.failure) {
        html += `<div class="failure"><b>卡在：</b>${esc(t.failure.blockedAt)}<br><b>已改：</b>${esc(t.failure.changed)}<br><b>下次：</b>${esc(t.failure.nextApproach)}</div>`;
      }
      if (t.verify) {
        const cls = t.verify.verdict === "pass" ? "verdict pass" : "verdict fail";
        html += `<div class="${cls}"><b>验收 ${esc(t.verify.verdict)}</b> — ${esc(t.verify.reason)}</div>`;
      }
      html += "</div>";
    }
    html += "</div>";
  }
  el.innerHTML = html;
}

// ---------- 对话 ----------

const chatLog = () => document.getElementById("chat-log");

function appendMsg(kind, text, extra) {
  const el = chatLog();
  const div = document.createElement("div");
  div.className = "msg " + kind;
  if (kind === "user") {
    div.innerHTML = `<div class="bubble">${esc(text)}</div>`;
  } else if (kind === "assistant") {
    div.innerHTML = `<div class="bubble">${esc(text).replace(/\n/g, "<br>")}</div>`;
  } else if (kind === "status") {
    div.innerHTML = `<div class="status">${esc(text)}</div>`;
  } else if (kind === "plan") {
    div.innerHTML = `<div class="plan-card"><div class="plan-head">拆成 ${extra.tasks.length} 个任务</div>${extra.tasks
      .map((t) => `<div class="plan-item"><span class="pi-id">${esc(t.id)}</span>${esc(t.title)}</div>`)
      .join("")}</div>`;
  } else if (kind === "log") {
    div.innerHTML = `<div class="logline">${esc(text)}</div>`;
  }
  el.appendChild(div);
  el.scrollTop = el.scrollHeight;
  return div;
}

async function send() {
  const input = document.getElementById("chat-input");
  const text = input.value.trim();
  if (!text || sending) return;
  input.value = "";
  input.style.height = "auto";
  sending = true;
  document.getElementById("send-btn").disabled = true;

  appendMsg("user", text);
  const statusEl = appendMsg("status", "思考中…");

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    });
    if (!res.ok || !res.body) throw new Error("HTTP " + res.status);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        try {
          const ev = JSON.parse(line.slice(6));
          applyEvent(ev, statusEl);
        } catch {
          /* 忽略坏帧 */
        }
      }
    }
  } catch (e) {
    statusEl.innerHTML = `<div class="status err">出错了：${esc(String(e))}</div>`;
  } finally {
    sending = false;
    document.getElementById("send-btn").disabled = false;
    loadState();
  }
}

function applyEvent(ev, statusEl) {
  if (ev.type === "status") {
    statusEl.innerHTML = `<div class="status">${esc(ev.text)}</div>`;
  } else if (ev.type === "reply") {
    statusEl.remove();
    appendMsg("assistant", ev.text);
  } else if (ev.type === "plan") {
    statusEl.remove();
    appendMsg("plan", "", ev);
  } else if (ev.type === "log") {
    appendMsg("log", ev.text);
  } else if (ev.type === "done") {
    appendMsg("assistant", ev.text);
    appendMsg("status", `运行记录已保存：${ev.runId}`);
    currentId = ev.runId;
    if (typeof loadState === "function") loadState();
  }
}

function autoGrow(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 140) + "px";
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

window.addEventListener("DOMContentLoaded", () => {
  const input = document.getElementById("chat-input");
  input.addEventListener("input", () => autoGrow(input));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  document.getElementById("send-btn").onclick = send;
  appendMsg(
    "assistant",
    "我是 AGIS 的主 agent。说一件要做的事，我会拆成任务派给 Codex / Qoder 那些 agent 去干，干完验收，再把证据摆给你。"
  );
  loadState();
  setInterval(loadState, 4000);
});
