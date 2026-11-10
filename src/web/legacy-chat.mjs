// AGIS 的主 agent：坐在对话框里，负责听懂人话、拆活、派出去、汇报。
// 它自己不动手——所有工作都交给外部 CLI agent，这是设计的核心约束。
//
// 判断意图只需要一次模型调用：要么直接回答，要么派活。
// 派活时走 AGIS 既有的规划 → 执行 → 验收 → 汇总管线。

import { runMagpie } from "../adapters/magpie.mjs";
import { runPipeline } from "../pipeline.mjs";

const MAX_HISTORY = 12; // 保留最近几轮对话，防止上下文无限膨胀

const SYSTEM = `你是 AGIS 的主 agent，一个帮用户调度外部 AI agent 的助手。

你的处境：
- 你自己没有文件读写和命令执行能力。
- 所有实际工作（写代码、改文件、分析项目、跑命令）都必须派给外部 agent 去做。
- 你能做的是：理解意图、拆任务、派发、验收、汇报。

判断用户这句话属于哪一种：
1. 闲聊、提问、要解释、要建议 → 直接回答。
2. 让用户真正做事（改代码、建文件、分析项目、跑命令、写文档） → 派活。

只输出一段 JSON，不要任何解释，二选一：

直接回答：
{"action":"reply","text":"你的回答，用中文，简洁"}

派活：
{"action":"dispatch","say":"先跟用户说的一句话，说明你打算怎么做","goal":"给规划器的完整任务描述，必须包含背景、目标、验收标准"}

判断原则：
- 用户问"这个是什么""为什么""怎么办" → reply
- 用户说"帮我做""改一下""写一个""跑一下" → dispatch
- 拿不准时选 reply，多问一句比乱派活好。`;

export function createChat({ model = "deepseek/deepseek-flash" } = {}) {
  const history = [];

  /**
   * 处理一条用户消息，边跑边通过 emit 汇报进度。
   * @param {string} message
   * @param {(event:object)=>void} emit
   */
  async function handle(message, emit, {signal}={}) {
    signal?.throwIfAborted();
    history.push({ role: "user", content: message });
    trimHistory();

    // 1) 让主 agent 判断意图
    emit({ type: "status", text: "思考中…" });
    const context = history
      .map((h) => `${h.role === "user" ? "用户" : "你"}：${h.content}`)
      .join("\n");
    const decision = await decide(context,signal);

    if (decision.action === "reply") {
      history.push({ role: "assistant", content: decision.text });
      emit({ type: "reply", text: decision.text });
      return;
    }

    // 2) 派活
    emit({ type: "reply", text: decision.say || "好，我拆一下任务。" });
    await dispatch(decision.goal, emit,signal);
  }

  async function decide(context,signal) {
    const prompt = `${SYSTEM}\n\n--- 对话记录 ---\n${context}\n\n现在轮到你说。只输出 JSON。`;
    const r = await runMagpie({ prompt, model,signal, timeoutMs: 90_000 });
    signal?.throwIfAborted();
    if (!r.ok) {
      return { action: "reply", text: `（模型没接上：${r.error}）` };
    }
    const parsed = parseJson(r.text);
    if (!parsed || !parsed.action) {
      // 兜底：模型没按格式回，就当普通回答
      return { action: "reply", text: r.text.trim().slice(0, 1200) };
    }
    if (parsed.action === "dispatch" && parsed.goal) {
      return {
        action: "dispatch",
        say: String(parsed.say || "").trim(),
        goal: String(parsed.goal).trim(),
      };
    }
    return { action: "reply", text: String(parsed.text || "").trim() };
  }

  async function dispatch(goal, emit,signal) {
    const cwd = process.cwd();
    // 主流程只有一份，命令行和网页共用（见 src/pipeline.mjs）
    const { runCtx, summary } = await runPipeline({
      goal,
      cwd,
      adapter: "auto",
      concurrency: 1,signal,
      log: (line) => emit({ type: "log", text: line }),
      emit,
    });
    history.push({ role: "assistant", content: summary });
    emit({ type: "done", runId: runCtx.id, text: summary });
  }

  function trimHistory() {
    while (history.length > MAX_HISTORY) history.shift();
  }

  return { handle, history };
}

function parseJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}
