// 主对话入口。Hermes 负责认知与规划，执行和验收仍由 AGIS 管线负责。
import { createMainAgent } from '../main-agent.mjs';
import { createNativeHermesAgent } from '../native-hermes.mjs';
import { createChat as createLegacyChat } from './legacy-chat.mjs';

export function mainAgentInfo() {
  const id = process.env.AGIS_MAIN_AGENT || 'hermes';
  return {id,name:id === 'hermes' ? 'Hermes' : id === 'magpie' ? 'Magpie' : id,memoryScope:id === 'hermes' ? 'project' : 'conversation'};
}

export function createChat(options = {}) {
  const id = options.mainAgent || process.env.AGIS_MAIN_AGENT || 'hermes';
  if (id === 'hermes') return options.runMain ? createMainAgent(options) : createNativeHermesAgent(options);
  if (id === 'magpie') return createLegacyChat(options);
  throw new Error(`未知主 Agent：${id}。可选 hermes 或 magpie。`);
}
