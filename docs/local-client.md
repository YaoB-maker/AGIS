# 本机应用请求协议

2026-11-12，T-105。服务默认只监听loopback，校验实际端口对应的Host；有Origin时必须与当前应用来源一致。写请求不得把JSON放进text/plain中发送。

浏览器按页面预先加载的session-client.js调用window.agisFetch；聊天、项目与巡检共用此入口。token只存在内存，不写URL、日志或浏览器持久存储。

Node调用可导入src/web/client-fetch.mjs的clientFetch，传入绝对本机URL与标准fetch选项；它使用显式X-AGIS-Client初始化应用会话并在写请求头附加token。普通JSON写请求使用application/json；POST /api/uploads使用application/octet-stream。启动器只读/api/identity不需要token。

桌面托盘停止请求同样先初始化会话再附加token。无Origin不代表受信任，CLI和桌面仍必须提供有效token。bootstrap没有CORS，并检查Host、Origin、Fetch-Metadata和显式自定义请求头。

服务重启后的明确403 unauthorized_write来自副作用前守卫；客户端可刷新token并对可重放body至多重试1次。其他失败不得自动重发。流式body不可盲目重放。

应用token只解决应用请求来源边界，不授予控制Hermes会话的权限。/api/dispatch还需要独立的X-AGIS-Tool-Token，经过主机resolveContext取得冻结授权；未配置派发服务与绑定时返回503。不得把模型传入的sessionId或应用token提升为主控授权。

T-108原生插件使用POST /api/native-tools：应用token和独立工具token均必需，插件来源与当前Gateway authority都须匹配主机冻结绑定。生产默认未启用，接线与限制见[Hermes原生工具](hermes-native-tools.md)。
