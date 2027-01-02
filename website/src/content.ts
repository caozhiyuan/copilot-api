export const repository = "https://github.com/caozhiyuan/copilot-api"
export const commands = {
  npx: "npx @jeffreycao/copilot-api@latest start",
  bunx: "bunx --bun @jeffreycao/copilot-api start",
}

export const copy = {
  en: {
    title: "Copilot API — Local AI gateway for Claude Code, Codex and OpenCode",
    description:
      "Connect Claude Code, Codex and OpenCode to your AI subscriptions and API keys with one local gateway. Continue Codex tasks on your phone with Copilot Remote.",
    language: "简体中文",
    nav: ["Features", "Quick start", "Remote", "FAQ"],
    docs: "Docs",
    heading: ["One gateway.", "Any coding agent."],
    subtitle:
      "Use Claude Code, Codex and OpenCode with your favorite models. Bring your own subscriptions or API keys; GitHub Copilot is optional.",
    release: "Release notes",
    scenario: "First request: verify your Codex model with GitHub Copilot",
    run: "Run with npx / bunx",
    download: "Download desktop",
    platforms: "Choose a platform",
    other: "All releases",
    install: "Install guide",
    theme: "Toggle light and dark themes",
    menu: "Menu",
    columns: ["Coding agents", "Model providers"],
    more: ["More clients", "More providers"],
    close: "Close",
    clientGuide: "Connect other compatible clients",
    providerGuide: "Configure a provider or add your own",
    diagram:
      "Claude Code, Codex CLI and OpenCode send requests through Copilot API to GitHub Copilot, OpenCode Go or Codex.",
    features: "A closer look",
    featureTitle: "Your AI setup in one place",
    tabs: [
      [
        "Client API Keys",
        "Control access to your gateway",
        "Create a key for each client, choose which models it can use and set a spending limit.",
      ],
      [
        "Providers",
        "Switch models without changing tools",
        "Manage multiple subscription accounts and API keys, choose routing strategies, and control which models appear in your client.",
      ],
      [
        "Clients",
        "Connect your coding tools",
        "Choose a model and apply the connection settings to your client. Restore your previous configuration whenever you need it.",
      ],
      [
        "Usage",
        "See where your tokens go",
        "Compare request counts, cache hits and estimated costs across models.",
      ],
      [
        "Request Trace",
        "Understand every request",
        "Inspect request timelines, retries, first-token latency, safeguard review time and token usage in the request history.",
      ],
      [
        "Model Mappings",
        "Route familiar model names",
        "Map Codex models or route Codex auto-review requests to GitHub Copilot. Route compatible models such as DeepSeek V4.1 Flash across providers with failover or session-balanced routing.",
      ],
      [
        "Advanced Settings",
        "Fine-tune your gateway",
        "Configure request handling, image limits, search and upstream transport with the Desktop visual or JSON editor.",
      ],
    ],
    start: "Send your first request",
    steps: [
      [
        "Set a client API key",
        "You can skip this for local use. To set a key, run either command above with “start” replaced by “auth keys --add <key>”.",
      ],
      [
        "Add a provider",
        "Run the start command above. Sign in to GitHub Copilot, Codex or xAI, or enter a provider API key.",
      ],
      [
        "Connect your client",
        "Point your client to http://localhost:4141, enter the gateway key if you set one and choose a model.",
      ],
      [
        "Check usage",
        "Restart your client and send a message. Open Token usage to check the model, token count and estimated cost.",
      ],
    ],
    terminal: "Gateway start commands",
    copy: "Copy command",
    copied: "Copied",
    failed: "Select the command to copy it manually",
    remote: {
      heading: "Pick up your Codex session on your phone",
      intro:
        "Leave Codex running on your computer. Open Copilot Remote in your phone’s browser to follow progress, approve commands and send the next instruction.",
      features: [
        "Keep your local Codex settings and model provider",
        "Switch projects and resume saved conversations",
        "Connect privately with Tailscale Serve",
      ],
      start: "Set up Remote",
      watch: "Watch demo",
      demo: "41 seconds · Simulated Codex session in English",
      official: "Have a ChatGPT account? If available, try ",
      link: "OpenAI’s official Codex mobile experience",
      suffix: " first.",
    },
    questions: "Frequently asked questions",
    faq: [
      [
        "Do I need a GitHub Copilot subscription?",
        "No. You can start with another supported account or a provider API key, including DeepSeek, Google Gemini and OpenRouter.",
      ],
      [
        "Is Copilot API free?",
        "The gateway is open source under the MIT license. Your model providers still apply their own subscription terms, usage charges and quotas.",
      ],
      [
        "Where do my requests go?",
        "The gateway runs on your machine by default. It forwards requests to the model provider you select. Using a cloud model still sends data to that provider.",
      ],
      [
        "Can I run it on a server?",
        "Yes. Run the CLI or Docker image and use the built-in web console to manage providers, API keys and usage.",
      ],
      [
        "Can I use Codex from my phone?",
        "Yes. Copilot Remote runs on your computer and lets you use Codex in a mobile browser. Keep the computer awake and connected while you work.",
      ],
      [
        "Does Copilot Remote require the Copilot API gateway?",
        "No. Copilot Remote is a separate Bun package that connects directly to your local Codex CLI. It currently supports Codex only.",
      ],
    ],
    usageGuide: "Usage monitoring",
    privacy: "Privacy & Security",
  },
  "zh-CN": {
    title: "Copilot API — 为 Claude Code、Codex 和 OpenCode 打造的本地 AI 网关",
    description:
      "通过一个本地 AI 网关，把 Claude Code、Codex 和 OpenCode 接入你已有的模型订阅和 API Key。用 Copilot Remote 在手机上继续电脑里的 Codex 任务。",
    language: "English",
    nav: ["功能", "快速开始", "Remote", "常见问题"],
    docs: "文档",
    heading: ["一个网关，", "连接你的编程助手"],
    subtitle:
      "用已有的订阅或 API Key，在 Claude Code、Codex 和 OpenCode 里使用你喜欢的模型，无需订阅 GitHub Copilot。",
    release: "更新日志",
    scenario: "第一条请求：确认 Codex 通过 GitHub Copilot 实际使用的模型",
    run: "用 npx / bunx 启动",
    download: "下载桌面端",
    platforms: "选择下载平台",
    other: "全部版本",
    install: "安装指南",
    theme: "切换明暗主题",
    menu: "菜单",
    columns: ["编程助手", "模型服务"],
    more: ["更多客户端", "更多模型服务"],
    close: "关闭",
    clientGuide: "接入其他兼容客户端",
    providerGuide: "配置模型服务或添加自定义服务",
    diagram:
      "Claude Code、Codex CLI 和 OpenCode 通过 Copilot API 向 GitHub Copilot、OpenCode Go 或 Codex 发送请求。",
    features: "功能一览",
    featureTitle: "在一处管理你的 AI 工具",
    tabs: [
      [
        "客户端密钥",
        "管理客户端对网关的访问",
        "为每个客户端创建网关密钥，指定可用模型，并设置消费上限。",
      ],
      [
        "模型服务",
        "更换模型，保留使用习惯",
        "管理多个订阅账号和 API Key，选择路由策略，并控制在客户端显示的模型。",
      ],
      [
        "客户端接入",
        "把模型接入常用的编程助手",
        "选好模型，将连接设置写入客户端。需要时，可以从备份恢复原有配置。",
      ],
      [
        "用量分析",
        "看清每个模型的用量",
        "按模型查看请求数、缓存命中和预估费用。",
      ],
      [
        "请求追踪",
        "看清每一次请求的过程",
        "在请求历史中查看请求时间线、重试、首 Token 延迟、Safeguard 审核耗时和 Token 用量。",
      ],
      [
        "模型映射",
        "灵活路由模型请求",
        "快速配置 Codex 模型映射，或将 Codex 自动审核请求路由到 GitHub Copilot。DeepSeek V4.1 Flash 等兼容模型可跨服务故障转移或会话均衡。",
      ],
      [
        "高级设置",
        "按需调整网关行为",
        "通过桌面端的可视化表单或 JSON 编辑器，配置请求行为、图片限制、搜索和上游传输。",
      ],
    ],
    start: "发出第一条请求",
    steps: [
      [
        "设置客户端密钥",
        "仅在本机使用时可跳过。如需设置网关密钥，先将上方命令中的 start 换成 auth keys --add <key> 并执行。",
      ],
      [
        "接入模型服务",
        "运行上方的 start 命令，按提示登录 GitHub Copilot、Codex 或 xAI，或填写模型服务的 API Key。",
      ],
      [
        "连接编程助手",
        "将服务地址设为 http://localhost:4141，填入网关密钥（如已设置），然后选择模型。",
      ],
      [
        "查看用量",
        "重启编程助手并发送一条消息。在「Token 用量」中查看实际使用的模型、Token 数和预估费用。",
      ],
    ],
    terminal: "网关启动命令（二选一）",
    copy: "复制命令",
    copied: "已复制",
    failed: "请选择命令后手动复制",
    remote: {
      heading: "在手机上继续 Codex 任务",
      intro:
        "Codex 在电脑上运行。离开电脑后，用手机浏览器打开 Copilot Remote，就能实时查看进度、审批命令、发送下一条指令。",
      features: [
        "沿用电脑上的 Codex 配置和模型服务",
        "切换项目，接着上次的会话继续工作",
        "通过 Tailscale Serve 在私有网络中访问",
      ],
      start: "配置 Remote",
      watch: "观看演示",
      demo: "41 秒 · 英文演示，使用模拟 Codex 会话",
      official: "有 ChatGPT 账号？如果功能可用，建议优先使用 ",
      link: "OpenAI 官方 Codex 远程方案",
      suffix: "。",
    },
    questions: "常见问题",
    faq: [
      [
        "必须订阅 GitHub Copilot 吗？",
        "不用。你可以登录其他支持的账号，或使用 DeepSeek、Google Gemini、OpenRouter 等模型服务的 API Key。",
      ],
      [
        "使用 Copilot API 要收费吗？",
        "网关按 MIT 许可开源，可免费使用。模型服务的订阅费、用量费用和额度由各服务商决定。",
      ],
      [
        "我的请求会发到哪里？",
        "默认情况下，网关在你的电脑上运行，并将请求转发给你选择的模型服务。使用云端模型时，请求内容仍会发送给对应的服务商。",
      ],
      [
        "可以部署到服务器吗？",
        "可以。用命令行或 Docker 镜像启动网关，然后通过内置的 Web 管理台管理模型服务、密钥和用量。",
      ],
      [
        "可以在手机上使用 Codex 吗？",
        "可以。在电脑上启动 Copilot Remote 后，用手机浏览器访问即可。使用期间，请让电脑保持唤醒并联网。",
      ],
      [
        "使用 Copilot Remote 需要安装 Copilot API 网关吗？",
        "不需要。Copilot Remote 是独立的 Bun 包，直接连接电脑上的 Codex CLI，目前仅支持 Codex。",
      ],
    ],
    usageGuide: "用量监控",
    privacy: "隐私与安全",
  },
} as const
