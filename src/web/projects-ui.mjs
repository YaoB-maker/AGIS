// Integration supplies sidebar navigation/count, this fragment, styles and /projects.js.
export const PROJECTS_PAGE = String.raw`
<main class="projects-page" id="projects-view" hidden aria-labelledby="projects-title">
  <header class="projects-heading"><div><p class="projects-eyebrow">本机工作台</p><h1 id="projects-title">项目与目标</h1><p>每个项目独立推进，先核对计划，再批准和启动。</p></div><div class="projects-actions"><button type="button" id="projects-refresh">刷新</button><button type="button" id="projects-global-pause">暂停全局接单</button><button type="button" id="projects-startup">登录后后台运行</button><button type="button" id="projects-rehearsal" aria-describedby="projects-rehearsal-note">创建演练项目</button><button type="button" id="projects-register" class="projects-primary">注册项目</button></div></header>
  <p id="projects-status" class="projects-notice" role="status" aria-live="polite"></p>
  <p id="projects-limits" class="projects-muted"></p>
  <p id="projects-rehearsal-note" class="projects-muted">演练会创建两个本机 Git 夹具及合成基线提交，不调用模型。选中演练项目后可创建预填目标，仍需手动保存、生成计划和批准。</p>
  <div class="projects-columns"><section aria-label="已注册项目"><div id="projects-list" class="projects-list"><p class="projects-empty">正在读取项目…</p></div></section>
  <section class="projects-goal-section" aria-labelledby="projects-selected-title"><header class="projects-section-heading"><div><h2 id="projects-selected-title">选择一个项目</h2><p id="projects-selected-root" class="projects-muted"></p></div><div class="projects-actions"><button type="button" id="projects-settings" disabled hidden>主控设置</button><button type="button" id="projects-new-goal" disabled>创建目标</button></div></header><div id="projects-goals"><p class="projects-empty">选择项目后查看长期目标。</p></div></section></div>
</main>

<dialog class="projects-dialog" id="projects-register-dialog" aria-labelledby="projects-register-title">
  <form id="projects-register-form" class="projects-modal-layout">
    <header class="projects-modal-header"><h2 id="projects-register-title">注册本机项目</h2><button type="button" id="projects-register-close" aria-label="关闭注册">关闭</button></header>
    <div class="projects-modal-body"><p class="projects-muted">填写本机 Git 项目目录。注册后仍需单独创建目标与批准计划。</p><label for="projects-name">项目名称</label><input id="projects-name" name="name" required maxlength="200" autocomplete="off"><label for="projects-root">项目路径</label><input id="projects-root" name="root" required placeholder="C:/work/my-project" autocomplete="off"><p id="projects-register-status" class="projects-notice" role="status" aria-live="polite"></p></div>
    <footer class="projects-modal-footer"><button type="button" id="projects-register-cancel">取消</button><button type="submit" id="projects-register-save" class="projects-primary">注册项目</button></footer>
  </form>
</dialog>

<dialog class="projects-dialog" id="projects-settings-dialog" aria-labelledby="projects-settings-title" aria-describedby="projects-settings-note">
  <form id="projects-settings-form" class="projects-modal-layout">
    <header class="projects-modal-header"><div><p id="projects-settings-project" class="projects-eyebrow"></p><h2 id="projects-settings-title">项目主控设置</h2></div><button type="button" id="projects-settings-close">关闭</button></header>
    <div class="projects-modal-body">
      <p id="projects-settings-note" class="projects-muted">仅设置此项目的 Hermes 主控，不修改 native CLI。注册时已复制当前主控配置，各项目独立保存，不自动换模型。设置变化会撤销旧批准；保存后刷新目标，请重新核对计划。</p>
      <label for="projects-settings-url">Hermes API 地址</label><input type="url" id="projects-settings-url" required autocomplete="off" spellcheck="false" placeholder="https://example.com/v1" disabled>
      <label for="projects-settings-model">Hermes 模型</label><input id="projects-settings-model" required maxlength="256" autocomplete="off" spellcheck="false" disabled>
      <label for="projects-settings-key">替换 API 密钥 · 留空保留原密钥</label><input type="password" id="projects-settings-key" autocomplete="new-password" spellcheck="false" disabled aria-describedby="projects-settings-key-status">
      <p id="projects-settings-key-status" class="projects-muted"></p>
      <label class="projects-checkbox"><input type="checkbox" id="projects-settings-clear-key" disabled>明确清空此项目的 API 密钥（优先于替换输入）</label>
      <p class="projects-muted">只有点击保存才修改配置；不会测试连接、调用模型或产生测试费用。</p>
      <p id="projects-settings-status" class="projects-notice" role="status" aria-live="polite"></p>
    </div>
    <footer class="projects-modal-footer"><button type="button" id="projects-settings-cancel">取消</button><button type="submit" id="projects-settings-save" class="projects-primary" disabled>保存主控设置</button></footer>
  </form>
</dialog>

<dialog class="projects-dialog" id="projects-goal-dialog" aria-labelledby="projects-goal-title">
  <form id="projects-goal-form" class="projects-modal-layout">
    <header class="projects-modal-header"><h2 id="projects-goal-title">创建目标</h2><button type="button" id="projects-goal-close" aria-label="关闭目标表单">关闭</button></header>
    <div class="projects-modal-body"><p id="projects-goal-context" class="projects-muted"></p><label for="projects-goal">希望交付什么</label><textarea id="projects-goal" name="goal" required rows="3"></textarea><label for="projects-acceptance">验收标准 · 每行一条</label><textarea id="projects-acceptance" required rows="3" placeholder="例：首页可打开，检查全部通过"></textarea><label for="projects-paths">允许修改的路径 · 每行一条</label><textarea id="projects-paths" required rows="2" placeholder="src/&#10;tests/"></textarea><label for="projects-adapters">执行器 ID · 用逗号分隔</label><input id="projects-adapters" required list="projects-adapter-options" placeholder="例如 codex"><datalist id="projects-adapter-options"><option value="codex"><option value="claude"><option value="qoder"><option value="dsh"></datalist><div class="projects-field-row"><div><label for="projects-minutes">累计活动时间上限（分钟）</label><input type="number" id="projects-minutes" min="1" step="1" required value="60"></div><div><label for="projects-calls">累计 Agent 外层调用上限</label><input type="number" id="projects-calls" min="1" step="1" required value="20"></div></div><fieldset><legend>本目标额外权限 · 默认关闭</legend><label class="projects-checkbox"><input type="checkbox" id="projects-permission-commit">允许本地提交</label><label class="projects-checkbox"><input type="checkbox" id="projects-permission-push">允许推送</label><label class="projects-checkbox"><input type="checkbox" id="projects-permission-deploy">允许部署</label><label class="projects-checkbox"><input type="checkbox" id="projects-permission-paidServices">允许额外付费服务</label><label class="projects-checkbox"><input type="checkbox" id="projects-permission-install">允许安装依赖</label></fieldset><p class="projects-muted">仅在明确需要时勾选。保存不会调用模型；修改计划会使原批准失效。采用源项目仍需单独确认。</p><p id="projects-goal-status" class="projects-notice" role="status" aria-live="polite"></p></div>
    <footer class="projects-modal-footer"><button type="button" id="projects-goal-cancel">取消</button><button type="submit" id="projects-goal-save" class="projects-primary">保存目标</button></footer>
  </form>
</dialog>

<dialog class="projects-dialog projects-detail-dialog" id="projects-detail-dialog" aria-labelledby="projects-detail-title">
  <div class="projects-modal-layout">
    <header class="projects-modal-header"><div><p id="projects-detail-project" class="projects-eyebrow"></p><h2 id="projects-detail-title">目标详情</h2></div><button type="button" id="projects-detail-close">关闭</button></header>
    <div class="projects-modal-body">
      <p id="projects-detail-status" class="projects-notice" role="status" aria-live="polite"></p><div id="projects-detail-content"></div>
      <section class="projects-operation"><p id="projects-plan-note">生成计划会明确调用 Hermes prepare，规划使用单独额度；不会批准或启动目标。</p><div class="projects-actions"><button type="button" id="projects-edit">编辑目标</button><button type="button" id="projects-plan">生成计划（调用 Hermes）</button><button type="button" id="projects-review-approval">核对并批准计划</button></div></section>
      <section id="projects-approval-panel" class="projects-review" hidden aria-label="批准计划确认"><h3>确认本次计划</h3><div id="projects-approval-content"></div><label class="projects-checkbox"><input type="checkbox" id="projects-approval-check">我已核对目标、范围、验收、阶段、预算与权限</label><button type="button" id="projects-approve" class="projects-primary" disabled>仅批准此版本计划</button></section>
      <details class="projects-operation"><summary>调整累计预算上限</summary><p class="projects-muted">填写调整后的累计总上限，包含已经消耗的时间与调用次数。</p><form id="projects-extend-form"><div class="projects-field-row"><div><label for="projects-extend-minutes">新累计活动时间（分钟）</label><input id="projects-extend-minutes" type="number" min="1" step="1" required></div><div><label for="projects-extend-calls">新累计 Agent 外层调用次数</label><input id="projects-extend-calls" type="number" min="1" step="1" required></div></div><button type="submit" id="projects-extend">调整累计上限</button></form></details>
      <section class="projects-operation"><h3>本机交付</h3><div class="projects-actions"><button type="button" id="projects-preview">启动本机预览</button><button type="button" id="projects-review-adopt">查看变更并确认采用</button></div><div id="projects-preview-content" aria-live="polite"></div></section>
      <section id="projects-adopt-panel" class="projects-review" hidden aria-label="采用交付确认"><h3>采用前核对</h3><div id="projects-adopt-content"></div><label class="projects-checkbox"><input type="checkbox" id="projects-adopt-check">确认将上述交付增量应用到源项目</label><button type="button" id="projects-adopt" class="projects-primary" disabled>确认采用此交付</button></section>
    </div>
    <footer class="projects-modal-footer projects-detail-footer"><span id="projects-execution-hint" class="projects-muted">批准与启动是两个独立操作。</span><div class="projects-actions"><button type="button" id="projects-stop">停止当前目标</button><button type="button" id="projects-pause">暂停目标</button><button type="button" id="projects-resume">恢复目标</button><button type="button" id="projects-start" class="projects-primary" disabled>启动已批准目标</button></div></footer>
  </div>
</dialog>`;
