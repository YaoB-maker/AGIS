// 假执行器：不联网、不花额度，专门用来验证编排管线本身。
// 它不是玩具——当你想确认「契约有没有写清楚、验收会不会误判」时，
// 跑 mock 比跑真模型快一百倍，而且结果可复现。

// 演示用：让指定 id 的第一次尝试必定失败，这样改派链路能稳定演出来
let OPTIONS = { failFirstIds: new Set() };

export function configureMock(opts = {}) {
  OPTIONS = { failFirstIds: new Set(opts.failFirstIds || []) };
}

/**
 * @param {object} p
 * @param {object} p.task 任务契约
 * @param {number} [p.failRate] 模拟失败率，默认 0
 */
export async function runMock({ task, failRate = 0, signal }) {
  const started = Date.now();
  const forced = OPTIONS.failFirstIds.has(task.id) && task.attempt === 1;
  const willFail = forced || Math.random() < failRate;
  // 用真实延迟而不是忙等：这样并发调度的行为在日志里看得见
  await new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, 300 + Math.random() * 500);
    signal?.addEventListener('abort', done, { once: true });
  });
  if (signal?.aborted) return { ok: false, text: '', raw: null, durationMs: Date.now() - started, cancelled: true, error: '已取消' };

  if (willFail) {
    return {
      ok: true,
      text: JSON.stringify({
        status: "failed",
        summary: `模拟失败：${task.title}`,
        evidence: { changedFiles: [], commands: [], notes: "mock 模式主动制造失败" },
        failure: {
          blockedAt: "模型在第一步就没有产出可用内容",
          changed: "没有落盘改动",
          nextApproach: "把目标拆得更小，或换一个执行器重试",
        },
      }),
      raw: null,
      durationMs: Date.now() - started,
      error: null,
    };
  }

  return {
    ok: true,
    text: JSON.stringify({
      status: "ok",
      summary: `模拟完成：${task.title}`,
      evidence: {
        changedFiles: task.allowedPaths.slice(0, 1),
        commands: ["(mock) 未执行真实命令"],
        notes: "mock 模式，没有产生真实文件",
      },
    }),
    raw: null,
    durationMs: Date.now() - started,
    error: null,
  };
}
