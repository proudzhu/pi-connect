# omp-connect-trae

把本机已登录的 Trae（国内版 / 国际版）账号接入 **OMP（oh-my-pi）** 的适配包。协议、凭据、
模型目录与回环 shim 全部复用同仓库的 [`pi-connect-trae`](../pi-connect-trae/)，本包只负责
把 Pi 的 provider 注册接口翻译成 OMP 的接口。

## 为什么需要适配层

| 宿主 | 注册接口 |
| --- | --- |
| Pi | `pi.registerProvider(providerObject)` |
| OMP | `pi.registerProvider(name, config)` |

直接把 `pi-connect-trae` 加载进 OMP：Pi 的 provider 对象被当成 OMP 的 `name`，`config` 为
`undefined`，OMP 读取 `config.streamSimple` 时抛
`TypeError: undefined is not an object (evaluating 'p.streamSimple')`。

`index.js` 用 Proxy 运行 Pi 工厂并捕获 provider 对象，再对每个已登录区域调用
`auth.apiKey.resolve()`（启动回环 shim，拿到 baseUrl 与 bearer token），最后按 OMP 的
`registerProvider(name, { baseUrl, apiKey, api: "openai-completions", models })` 重新注册。
`/trae-usage`、`/trae-checkin` 也随代理一并注册。

## 企业内置模型

企业租户在「企业配置 > 模型 > 企业内置模型」里添加的模型（`config_source: 2`）不走 Trae
公共网关：它们的 `custom_config` 带自己的 `base_url`，并且 `client_connect: true`，用
`llm_utils_chat` 调用会回 `4001 param is invalid`。适配层把它们合并回同一个 `trae` provider：

1. 目录来自 **Pi 工厂的同一份企业目录**（`provider.enterprise`）：复用本机 Trae 登录调用
   `/api/ide/v1/batch_get_detail_param`，只取 `config_source: 2`、`client_connect: true`、
   `status !== false` 的行；`config_source: 3`（成员自己的自定义模型）不会出现。
  适配层自己不再发现一遍：只在其尚未读过任何快照（本机首次）时通过 `ensureCatalog()` 等一次
  租户读取，这次读取不解密任何 key。
2. 从已安装的 Trae CN 客户端两个 DLL 里派生 AES-256-GCM 的 key/AAD（只读标记字节），
   在内存中解开模型目录返回的 `ak` 原生封套；明文 key 不落盘、不写缓存，适配层根本看不到它。
3. 按模型自己的 `provider` 选择 `openai-completions` / `openai-responses` /
   `anthropic-messages`，去掉 transport 会自动追加的 `/chat/completions`、`/responses`、
   `/v1/messages`。
4. OMP 的静态 provider 只有一个 `baseUrl`/`apiKey`，所以 `trae` provider 通过自定义
   `streamSimple` 分发。企业行**原样交回 Pi 分发器**（wire id、租户 baseUrl/key、Anthropic 的
   bearer 头都在那里一处决定，首次请求自动 deferred 等解封），SOLO 行继续走回环 shim。
   模型仍显示为 `trae/<显示名>`；与 SOLO 重名的行用租户显示名区分，
   真正发给上游的仍是 `config_name`。
5. Pi 工厂把同一批行也列在 `trae` 里，适配层按目录的 id 集合把它们从 SOLO 列表里排掉再重新添加，
   所以每个企业模型只出现一次。

```powershell
omp models
# trae (N)           <- SOLO + 企业内置模型
omp -p "Reply with exactly: ok" --model trae/<企业内置显示名>
```

用 `traecli models` 可以核对账户当前可用的全部模型名；`trae/<name>` 的显示名与
`traecli models` 一致。SOLO 模型消耗个人额度，企业内置模型走企业额度；个人额度用尽时
SOLO 行会回 `4222`，企业内置行不受影响。

思考档位同样来自共享目录：企业行是否支持思考由 Pi 适配层按「模型族 + 线路」推导（见
`pi-connect-trae/README.md` 的「企业内置模型」一节），本适配层只把 `reasoning` 原样交给 OMP。

- `openai-completions` / `openai-responses` 行原样转发：真正发出的 `reasoning_effort` /
  `reasoning.effort` 仍由 Pi 分发器按模型描述符决定。
- **Anthropic 线路（如 `Opus_Claude_5.5`）降级为非推理行**：OMP 自带的 Anthropic 客户端只会发
  `thinking: {type: "enabled", budget_tokens}`，而租户网关只接受
  `thinking.type: "adaptive"` + `output_config.effort`，发前者每轮都回 400。降级后该行照常可用，
  只是 OMP 里没有思考档位（Pi 那边不受影响，仍走 adaptive）。同时必须保留一个 `compat` 对象：
  OMP 的兼容层会读自己的字段（`honorsClaudeCodeBetaKillSwitch` 等），`compat` 缺失会直接抛异常。
- **每条交给 Pi 分发器的行都带上 OMP 解析出的 `identity`**：OMP 19.4 的流包装层（loop guard、
  glyph tokenization、prompt cache）会无条件读 `model.identity.class`，而 Pi 的模型描述符没有
  这个字段。漏传时每个企业行都会在每轮开始处抛
  `undefined is not an object (evaluating 't.identity.class')`，OMP 侧表现为一轮空回复 + 报错。
  适配层把宿主行的 `identity` 原样带上，宿主缺该字段时补 `{class: "unknown"}`。
- **Responses 线路（如 `GPT6.3`）显式设置 `compat.connectionBoundNativeHistory: false`**：OMP 19.8
  会无条件读取该字段，而 Pi 在 Responses 无额外兼容配置时省略整个 `compat` 对象，直接委托会在
  原生历史初始化时崩溃。企业网关也不复用 OMP 的连接绑定历史，因此每条请求使用独立历史；
  这不改变 Pi/traex 的模型行为。

解封套失败（客户端升级换了 DLL 布局、或不是桌面版安装）时只跳过企业模型并打印警告，
`trae` 的 SOLO 模型不受影响。

## 安装

```powershell
omp plugin install ~/.pi/packages/pi-connect/omp-connect-trae
# 或写进 ~/.omp/agent/config.yml：
# extensions:
#   - ~/.pi/packages/pi-connect/omp-connect-trae
```

## 验证

```powershell
omp plugin list
omp models                                  # trae (N)，N = 已登录区域的模型数
omp -p "Reply with exactly: ok" --model trae/DeepSeek-V4.1-Flash
```

## 注意

- OMP 的静态 provider 配置没有按请求注入 baseUrl/token 的钩子，因此注册前必须解析区域并启动
  shim：每次启动都有一次解析（缓存命中约 2–3 秒，首次模型目录发现可能更久）。
- 只注册已登录的区域；未登录的 `trae-global` 不会出现，登录国际版后自动出现。
- 本包通过相对路径引用 `../pi-connect-trae/index.js`，升级只需更新本仓库克隆。
- 不要同时启用其他 trae 适配扩展，否则 provider 会注册两次。
