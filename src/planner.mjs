// 规划器：主 agent 的唯一职责是把「一句人话」拆成「几份能派的活」。
// 输出必须是严格 JSON，解析失败会重试一次；再失败就退化成单任务，
// 宁可派一个大活，也不让整条链路卡在解析上。

import { getAdapter } from "./adapters/registry.mjs";

const MAX_TASKS = 4; // 第一版故意收紧：任务越少，验收越认真

// 规划器默认用谁：可以用 AGIS_PLANNER 覆盖（如 magpie，更快更省）
const DEFAULT_PLANNER = process.env.AGIS_PLANNER || "claude";

const PLANNER_PROMPT = (goal, cwd) => `你是一个任务规划器。把下面这件事拆成 1-${MAX_TASKS} 个可以并行执行的子任务。

# 要完成的事
${goal}

# 工作目录
${cwd}

# 规则
1. 每个子任务必须是自包含的：执行者看不到你的思考过程，只能看到你写下的目标。
2. 子任务之间不要互相依赖。有依赖的活合并成一个任务，不要拆。
3. acceptance 必须逐条可检查（能通过看文件、跑命令验证），不要写"代码质量好"这种空话。
4. allowedPaths 要尽量窄，只写执行者真正需要改的路径前缀。
5. goal 里要把背景讲够，至少 50 个字。

# 输出
只输出一段 JSON，不要 markdown 代码围栏，不要任何解释：
{"tasks":[{"id":"t1","title":"短标题","goal":"完整背景和目标","acceptance":["检查项1","检查项2"],"allowedPaths":["相对路径前缀"]}]}`;

/** 拆任务。返回 {tasks, fallback, adapter} */
export async function planTask({ goal, cwd, timeoutMs = 180_000, adapter = DEFAULT_PLANNER, signal }) {
  signal?.throwIfAborted();
  const ad = getAdapter(adapter);
  const res = await ad.run({ prompt: PLANNER_PROMPT(goal, cwd), cwd, timeoutMs, signal });
  signal?.throwIfAborted();
  let parsed = parsePlan(res.text);
  if (!parsed) {
    // 重试一次，明确要求"上次格式不对"
    const retry = await ad.run({
      prompt:
        PLANNER_PROMPT(goal, cwd) +
        "\n\n上次的输出不是合法 JSON。这次只输出 JSON 本体，第一个字符必须是 {。",
      cwd,
      timeoutMs,
      signal,
    });
    signal?.throwIfAborted();
    parsed = parsePlan(retry.text);
  }
  if (!parsed) {
    return {
      tasks: [
        {
          id: "t1",
          title: "整体完成",
          goal,
          acceptance: ["目标中描述的内容全部完成"],
          allowedPaths: ["."],
        },
      ],
      fallback: true,
      adapter,
    };
  }
  return { tasks: parsed.tasks.slice(0, MAX_TASKS), fallback: false, adapter };
}

/** 从模型输出里榨出 JSON。容忍代码围栏和前后废话。 */
export function parsePlan(text) {
  if (!text) return null;
  let s = String(text).trim();
  // 去掉 ```json ... ``` 围栏
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  // 取第一个 { 到最后一个 }
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    const tasks = Array.isArray(obj.tasks) ? obj.tasks : null;
    if (!tasks || !tasks.length) return null;
    return {
      tasks: tasks.map((t, i) => ({
        id: String(t.id || `t${i + 1}`),
        title: String(t.title || `任务 ${i + 1}`),
        goal: String(t.goal || ""),
        acceptance: Array.isArray(t.acceptance) ? t.acceptance : [],
        allowedPaths: Array.isArray(t.allowedPaths) && t.allowedPaths.length
          ? t.allowedPaths
          : ["."],
      })),
    };
  } catch {
    return null;
  }
}
