// AGIS 面板的页面：HTML + 样式，内联，不引入任何前端依赖。
// 逻辑在 app.js 里，由 server 单独提供——避免和模板转义打架。
// 视觉：Modern Dark——深蓝灰底、亮绿强调、玻璃拟态、圆角 16、边框只用 rgba。

export const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AGIS — Agent Guild Intelligence System</title>
<style>
  :root {
    /* 底 */
    --bg: #0F172A;
    --bg-deep: #0B1120;
    --card: #1B2336;
    --card-2: #232D45;
    --sunken: #151D2E;
    /* 边（只用 rgba，不要实心灰） */
    --line: rgba(148,163,184,.14);
    --line-soft: rgba(148,163,184,.08);
    --line-strong: rgba(148,163,184,.24);
    /* 字 */
    --text: #F8FAFC;
    --text-2: #CBD5E1;
    --muted: #94A3B8;
    --faint: #64748B;
    /* 语义 */
    --green: #22C55E;
    --green-dim: rgba(34,197,94,.12);
    --red: #EF4444;
    --red-dim: rgba(239,68,68,.12);
    --amber: #F59E0B;
    --amber-dim: rgba(245,158,11,.12);
    --blue: #60A5FA;
    --violet: #A78BFA;
    /* 形状 */
    --r-sm: 8px;
    --r-md: 12px;
    --r-lg: 16px;
    --r-xl: 20px;
    --mono: "JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Consolas, monospace;
    --sans: Inter, "Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; color: var(--text); font: 13px/1.6 var(--sans);
    background:
      radial-gradient(900px 480px at 12% -8%, rgba(96,165,250,.10), transparent 60%),
      radial-gradient(760px 420px at 92% -4%, rgba(167,139,250,.08), transparent 62%),
      linear-gradient(180deg, var(--bg) 0%, var(--bg-deep) 100%);
    background-attachment: fixed;
    display: flex; flex-direction: column; overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  ::selection { background: rgba(96,165,250,.28); }

  /* 滚动条 */
  ::-webkit-scrollbar { width: 9px; height: 9px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: rgba(148,163,184,.18); border-radius: 99px;
    border: 2px solid transparent; background-clip: padding-box;
  }
  ::-webkit-scrollbar-thumb:hover { background: rgba(148,163,184,.32); background-clip: padding-box; }

  /* ── 顶栏：玻璃拟态 ── */
  header {
    display: flex; align-items: center; gap: 14px; flex-shrink: 0;
    padding: 11px 18px;
    background: rgba(15,23,42,.72);
    backdrop-filter: blur(18px) saturate(140%);
    -webkit-backdrop-filter: blur(18px) saturate(140%);
    border-bottom: 1px solid var(--line-soft);
    position: relative; z-index: 10;
  }
  .logo {
    font-family: var(--mono); font-weight: 700; font-size: 15px;
    letter-spacing: .14em; color: var(--text);
    display: flex; align-items: center; gap: 9px;
  }
  .logo::before {
    content: ""; width: 9px; height: 9px; border-radius: 3px;
    background: linear-gradient(135deg, var(--green), #4ADE80);
    box-shadow: 0 0 14px rgba(34,197,94,.55);
  }
  .logo span { color: var(--green); }
  .sub { color: var(--faint); font-size: 11px; letter-spacing: .02em; }

  .adapters { display: flex; gap: 6px; margin-left: auto; flex-wrap: wrap; }
  .chip {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 99px;
    background: rgba(148,163,184,.06);
    border: 1px solid var(--line);
    font-size: 10.5px; font-family: var(--mono); color: var(--text-2);
    cursor: default; transition: border-color .15s, background .15s;
  }
  .chip:hover { background: rgba(148,163,184,.1); border-color: var(--line-strong); }
  .dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
  .ok .dot { background: var(--green); box-shadow: 0 0 8px rgba(34,197,94,.7); }
  .bad .dot { background: var(--faint); }
  .bad { opacity: .5; }

  /* ── 需要处理横幅 ── */
  .attention {
    display: none; flex-shrink: 0;
    padding: 10px 18px;
    background: linear-gradient(90deg, rgba(245,158,11,.10), rgba(245,158,11,.03));
    border-bottom: 1px solid rgba(245,158,11,.18);
  }
  .attention .head {
    color: var(--amber); font-weight: 600; font-size: 11px;
    font-family: var(--mono); letter-spacing: .04em; margin-bottom: 6px;
    display: flex; align-items: center; gap: 7px;
  }
  .attention .head::before {
    content: ""; width: 6px; height: 6px; border-radius: 50%;
    background: var(--amber); box-shadow: 0 0 8px rgba(245,158,11,.7);
  }
  .attention .item {
    display: flex; gap: 10px; align-items: baseline;
    padding: 4px 8px; margin: 0 -8px; border-radius: var(--r-sm);
    cursor: pointer; transition: background .12s;
  }
  .attention .item:hover { background: rgba(245,158,11,.08); }
  .attention .run { font-family: var(--mono); font-size: 10px; color: var(--faint); flex-shrink: 0; }
  .attention .t { font-size: 12px; color: var(--text-2); }
  .attention .why {
    color: var(--faint); font-size: 11px; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
  }

  /* ── 三栏 ── */
  main { flex: 1; display: flex; min-height: 0; }

  /* 对话区 */
  .chat-pane {
    width: 430px; flex-shrink: 0; display: flex; flex-direction: column;
    background: rgba(15,23,42,.35);
    border-right: 1px solid var(--line-soft);
  }
  #chat-log { flex: 1; overflow-y: auto; padding: 20px 16px 8px; scroll-behavior: smooth; }

  .msg { margin-bottom: 12px; display: flex; animation: rise .22s cubic-bezier(.16,1,.3,1); }
  @keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
  .msg.user { justify-content: flex-end; }
  .msg .bubble {
    max-width: 90%; padding: 9px 13px; border-radius: var(--r-md);
    font-size: 12.5px; line-height: 1.62; word-break: break-word;
    background: var(--card); border: 1px solid var(--line);
    box-shadow: 0 1px 2px rgba(0,0,0,.2);
  }
  .msg.user .bubble {
    background: linear-gradient(135deg, rgba(96,165,250,.16), rgba(167,139,250,.12));
    border-color: rgba(96,165,250,.28);
    border-bottom-right-radius: 4px;
  }
  .msg.assistant .bubble { border-bottom-left-radius: 4px; }

  .msg .status {
    font-family: var(--mono); font-size: 10.5px; color: var(--faint);
    padding: 1px 4px; display: flex; align-items: center; gap: 7px;
  }
  .msg .status::before {
    content: ""; width: 5px; height: 5px; border-radius: 50%;
    background: var(--blue); animation: pulse 1.6s ease-in-out infinite;
  }
  .msg .status.err { color: var(--red); }
  .msg .status.err::before { background: var(--red); animation: none; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .25; } }

  .msg .logline {
    font-family: var(--mono); font-size: 10px; color: var(--faint);
    padding: 1px 0 1px 10px; border-left: 1px solid var(--line);
  }

  .plan-card {
    border: 1px solid var(--line); border-radius: var(--r-md);
    background: var(--card); padding: 10px 13px; max-width: 92%;
    box-shadow: 0 1px 2px rgba(0,0,0,.2);
  }
  .plan-head {
    color: var(--blue); font-family: var(--mono); font-size: 10.5px;
    margin-bottom: 7px; letter-spacing: .03em;
    display: flex; align-items: center; gap: 6px;
  }
  .plan-head::before { content: "◆"; font-size: 8px; }
  .plan-item { display: flex; gap: 9px; padding: 2.5px 0; color: var(--text-2); font-size: 12px; }
  .pi-id { font-family: var(--mono); font-size: 10px; color: var(--faint); min-width: 24px; }

  /* 输入区 */
  .composer {
    padding: 12px 14px 14px; display: flex; gap: 9px; align-items: flex-end;
    background: rgba(15,23,42,.55);
    border-top: 1px solid var(--line-soft);
    backdrop-filter: blur(12px);
  }
  #chat-input {
    flex: 1; resize: none; min-height: 40px; max-height: 150px;
    padding: 10px 13px; border-radius: var(--r-md);
    font: inherit; font-size: 12.5px; line-height: 1.5;
    background: var(--sunken); color: var(--text);
    border: 1px solid var(--line); outline: none;
    transition: border-color .15s, box-shadow .15s, background .15s;
  }
  #chat-input::placeholder { color: var(--faint); }
  #chat-input:focus {
    border-color: rgba(96,165,250,.5);
    box-shadow: 0 0 0 3px rgba(96,165,250,.12);
    background: var(--card);
  }
  #send-btn {
    height: 40px; padding: 0 18px; border-radius: var(--r-md);
    border: 1px solid rgba(34,197,94,.35);
    background: linear-gradient(135deg, #22C55E, #16A34A);
    color: #04160B; font: inherit; font-size: 12.5px; font-weight: 650;
    cursor: pointer; letter-spacing: .02em;
    box-shadow: 0 2px 12px rgba(34,197,94,.22), inset 0 1px 0 rgba(255,255,255,.18);
    transition: transform .12s, box-shadow .15s, opacity .15s;
  }
  #send-btn:hover:not(:disabled) {
    box-shadow: 0 3px 18px rgba(34,197,94,.34), inset 0 1px 0 rgba(255,255,255,.22);
  }
  #send-btn:active:not(:disabled) { transform: scale(.97); }
  #send-btn:disabled { opacity: .4; cursor: default; box-shadow: none; }

  /* 运行列表 */
  aside {
    width: 258px; flex-shrink: 0; overflow-y: auto;
    background: rgba(21,29,46,.4);
    border-right: 1px solid var(--line-soft);
  }
  aside h2 {
    font-size: 10px; text-transform: uppercase; letter-spacing: .12em;
    color: var(--faint); padding: 14px 16px 8px; margin: 0; font-weight: 600;
  }
  .run-item {
    padding: 9px 14px; margin: 2px 8px; border-radius: var(--r-sm);
    cursor: pointer; border: 1px solid transparent;
    transition: background .12s, border-color .12s, transform .12s;
  }
  .run-item:hover { background: rgba(148,163,184,.06); }
  .run-item.active {
    background: rgba(96,165,250,.1);
    border-color: rgba(96,165,250,.24);
  }
  .run-goal {
    font-size: 11.5px; color: var(--text-2);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .run-meta {
    font-family: var(--mono); font-size: 9.5px; color: var(--faint);
    display: flex; gap: 8px; margin-top: 3px;
  }

  /* 详情 */
  section { flex: 1; overflow-y: auto; padding: 22px 26px 40px; min-width: 0; }
  .empty {
    color: var(--faint); text-align: center; padding: 80px 0; font-size: 12.5px;
  }
  .run-head { margin-bottom: 16px; }
  .run-head h1 {
    font-size: 16px; margin: 0 0 7px; font-weight: 650;
    letter-spacing: -.01em; line-height: 1.4; color: var(--text);
  }
  .run-head .meta { font-family: var(--mono); font-size: 10.5px; color: var(--faint); }
  .summary-bar {
    display: flex; gap: 8px; align-items: center;
    margin: 14px 0 18px; font-family: var(--mono); font-size: 11px;
  }
  .pill {
    padding: 3px 11px; border-radius: 99px;
    background: rgba(148,163,184,.07); border: 1px solid var(--line);
    color: var(--text-2);
  }
  .pill.good { color: var(--green); background: var(--green-dim); border-color: rgba(34,197,94,.28); }
  .pill.bad { color: var(--red); background: var(--red-dim); border-color: rgba(239,68,68,.28); }

  .task {
    border: 1px solid var(--line); border-radius: var(--r-lg);
    background: var(--card); margin-bottom: 12px; overflow: hidden;
    box-shadow: 0 2px 10px rgba(0,0,0,.18);
    transition: border-color .15s;
  }
  .task:hover { border-color: var(--line-strong); }
  .task-head {
    display: flex; align-items: center; gap: 10px;
    padding: 11px 14px;
    background: rgba(148,163,184,.045);
    border-bottom: 1px solid var(--line-soft);
  }
  .task-title { font-weight: 600; font-size: 12.5px; color: var(--text); }
  .task-id {
    font-family: var(--mono); font-size: 9.5px; color: var(--faint);
    margin-left: auto; background: rgba(148,163,184,.07);
    padding: 2px 8px; border-radius: 99px;
  }
  .task-body { padding: 11px 14px; }
  .kv { display: flex; gap: 10px; margin: 4px 0; font-size: 12px; }
  .kv .k { color: var(--faint); flex-shrink: 0; min-width: 44px; font-size: 11px; }
  .kv .v { font-family: var(--mono); font-size: 10.5px; color: var(--text-2); word-break: break-word; line-height: 1.55; }

  .verdict {
    margin-top: 9px; padding: 9px 11px; border-radius: var(--r-sm);
    font-size: 11.5px; line-height: 1.55;
  }
  .verdict.pass {
    background: var(--green-dim); border: 1px solid rgba(34,197,94,.26);
    color: #BBF7D0;
  }
  .verdict.fail {
    background: var(--red-dim); border: 1px solid rgba(239,68,68,.26);
    color: #FECACA;
  }
  .verdict b { font-family: var(--mono); font-size: 10.5px; letter-spacing: .02em; }

  .failure {
    margin-top: 9px; padding: 9px 11px; border-radius: var(--r-sm);
    background: var(--amber-dim); border: 1px solid rgba(245,158,11,.26);
    font-size: 11.5px; line-height: 1.7; color: #FDE68A;
  }
  .failure b { font-family: var(--mono); font-size: 10.5px; color: var(--amber); }

  .attempt-label {
    font-family: var(--mono); font-size: 9.5px; color: var(--faint);
    padding: 10px 14px 0; text-transform: uppercase; letter-spacing: .1em;
  }
  .live {
    display: inline-flex; align-items: center; gap: 6px;
    color: var(--green); font-size: 10.5px; font-family: var(--mono);
  }
  .live::before {
    content: ""; width: 5px; height: 5px; border-radius: 50%;
    background: var(--green); animation: pulse 2s infinite;
  }
  .empty-run {
    border: 1px dashed var(--line); border-radius: var(--r-lg);
    padding: 30px; text-align: center; color: var(--faint); font-size: 12px;
    background: rgba(148,163,184,.02);
  }
</style>
</head>
<body>
<header>
  <div class="logo">AG<span>I</span>S</div>
  <div class="sub">任务契约 · 独立验收 · 额度路由</div>
  <div class="adapters" id="adapters"></div>
</header>
<div class="attention" id="attention"></div>
<main>
  <div class="chat-pane">
    <div id="chat-log"></div>
    <div class="composer">
      <textarea id="chat-input" rows="1" placeholder="说一件要做的事，或者问我点什么…（Enter 发送，Shift+Enter 换行）"></textarea>
      <button id="send-btn">发送</button>
    </div>
  </div>
  <aside>
    <h2>运行记录</h2>
    <div id="runs"></div>
  </aside>
  <section id="detail">
    <div class="empty">选一条运行记录看详情</div>
  </section>
</main>
<script src="/app.js"></script>
</body>
</html>`;
