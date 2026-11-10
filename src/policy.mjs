import { createHash } from 'node:crypto';

// 版本和内容只随代码发布改变，不读取模型输出或运行环境。
const POLICY = {
  version: '1.0.0',
  limits: {jobBudgetMs:900000,maxTasks:4,maxAttempts:2,maxContinuations:3},
  rulesText: [
    '遵守用户授权、项目规则和任务范围，保留既有改动，不覆盖他人工作。',
    '按原始目标和验收标准执行；任务最多 4 项，每项最多尝试 2 次，继续最多 3 次，整项工作最多 15 分钟。',
    '完成必须有真实证据并经过独立验收；如实区分已验证、失败与未验证，不把推测当事实。',
    '余额不足或认证失败时停止自动重试，不擅自切换模型；临时限流或网络故障也必须遵守次数和时间上限。',
    '阶段通过结构化事件报告；用户停止立即响应，暂停接单只影响新工作。',
  ].join('\n'),
};
const HASH = createHash('sha256').update(JSON.stringify(POLICY)).digest('hex');

export function policySnapshot() {
  return {...structuredClone(POLICY),hash:HASH};
}

// 提取常见 SDK / HTTP / Error.cause 的诊断信息；不把原始凭证保存进分类结果。
export function classifyFailure(error) {
  const parts = [], seen = new Set();
  function collect(value, depth = 0) {
    if (value == null || depth > 6) return;
    if (typeof value !== 'object') { parts.push(String(value)); return; }
    if (seen.has(value)) return;
    seen.add(value);
    for (const key of ['name','message','code','status','statusCode','type','error','cause','response','body','text','summary','failure','blockedAt']) {
      collect(value[key],depth+1);
    }
  }
  collect(error);
  const text = parts.join(' ');
  let kind = 'unknown';
  // 服务商可能把额度耗尽也返回 429，因此余额分类必须优先于限流。
  if (/\b402\b|insufficient[ _-]*(balance|quota|credits?|funds)|quota[ _-]*exceeded|credit[ _-]*balance|billing[ _-]*(limit|quota)|余额不足|额度(不足|耗尽|用尽)/i.test(text)) kind = 'balance';
  else if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[ _-]*(api[ _-]*)?key|authentication|permission[ _-]*denied|认证失败|鉴权失败|密钥无效/i.test(text)) kind = 'auth';
  else if (/\b429\b|rate[ _-]*limit|too many requests|限流|请求过于频繁/i.test(text)) kind = 'rate_limit';
  else if (/\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_\w+)\b|fetch failed|network|socket hang up|timed?\s*out|timeout|网络|连接(失败|超时|中断)/i.test(text)) kind = 'network';
  return {category:kind,retryable:kind === 'rate_limit' || kind === 'network'};
}
