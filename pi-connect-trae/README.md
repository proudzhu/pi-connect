# Pi Connect Trae

把本机已登录的 **Trae**（国内版 / 国际版）模型接入 Pi coding agent，国内版与国际版双供应商并行，
并提供额度查看与每日签到命令。

本包是 DeepSeek Harness 插件 `dsh-connect-trae` 的 Pi 移植版：凭据存储与刷新、设备身份、
回环 shim、SOLO 上游协议、远程模型目录与 SSE 桥全部复用原插件（`lib/trae-core.js` 由
`build-core.mjs` 从 DSH bundle 手术提取），只把 DSH 的 adapter/卡片/web 路由换成 Pi 的
`registerProvider` 原生供应商接口与斜杠命令。

## 供应商

| provider | 说明 |
| --- | --- |
| `trae` | 国内版（CN 网关）；企业租户的**企业内置模型**也列在这里 |
| `trae-global` | 国际版（trae.ai 网关） |

只注册本机**实际已登录**的区域；未登录的区域安静跳过，不会在模型列表里留下死路由。
企业内置模型仅在「国内版已登录 + 租户控制台配了企业内置模型」时出现。

## 工作原理

```
Pi 模型运行时（openai-completions API）
  -> 回环 shim（127.0.0.1 随机端口 + 进程内随机 secret）
  -> Trae SOLO 协议（llm_utils_chat / get_detail_param）
  -> CN https://trae-api-cn.mchost.guru（企业版：自动探测到租户网关）/ 国际 https://coresg-normal.trae.ai
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `/trae-usage` | 查看各区域额度（CN 为 Work 积分，国际为订阅状态）与今日签到状态 |
| `/trae-checkin` | 领取今日签到奖励（仅国内版；唯一会改动账号状态的操作，会先确认） |

签到守卫与原插件一致：**先读状态**，账号今日已领或本设备今日已签到就不发起领取请求。

## 安装

方式一 —— 直接放进 Pi 的扩展目录（推荐，自动发现）：

```powershell
Copy-Item <本包目录> $env:USERPROFILE\.pi\agent\extensions\pi-connect-trae -Recurse
```

方式二 —— 用 npm 源安装：

```powershell
pi install npm:@citie114514/pi-connect-trae
```

> 两种方式**不要同时使用**，否则供应商会注册两次。

## 配置

| 环境变量 | 作用 |
| --- | --- |
| `TRAE_AUTH_FILE` | 覆盖 `storage.json` 路径（可选） |
| `PI_TRAE_CN_CHAT_BASE` | 强制指定国内版网关（企业版租户用，见下节） |
| `TRAE_CN_APP_ROOT` | 桌面版装在非默认目录时指向安装根（取封套密钥用） |
| `TRAE_CLI_BIN` | 直接指定 `traex` 可执行文件（CLI 装在非默认位置 / 多版本共存时） |
| `TRAECLI_HOME` | `traex` 的 CLI home（默认 `~/.local/share/traecli`） |

插件自有刷新后的凭据副本存放在 `~/.pi/agent/cache/dsh-connect-trae/`（原 DSH 版放在 DSH home）。

凭据来源（按顺序探测，读到即用，都只认已登录账号）：

| 来源 | 路径 |
| --- | --- |
| Trae 桌面版 | Linux `~/.config/{trae-cn,Trae CN,trae,Trae}/User/globalStorage/storage.json`；macOS / Windows 对应目录 |
| traex CLI（旧版裸 JWT） | `~/.trae-cn/trae-jwt-token`、`~/.trae/trae-jwt-token` |
| traex CLI（新版 auth.json） | `~/.trae-cn/cli/auth.json`、`~/.trae/cli/auth.json` |

新版 CLI 的 `auth.json` 形如 `{ trae: { access_token, refresh_token, user_id, user_name,
expires_at, region, endpoints: { api_base_url }, tenant } }`，`credential_kind` 为
`cloud_ide_jwt`，与桌面版是同一类令牌。插件只读该文件、不在本地刷新：CLI 会自己原地更新，
若插件拿同一个 refresh token 去换新令牌，可能把 CLI 仍在使用的令牌轮换掉。令牌过期后跑一次
Trae CLI 即可刷新。

## 企业版（企业租户）账号

企业版 TRAE CN 席位**不走公共网关**。公共网关 `trae-api-cn.mchost.guru` 只看个人额度包，
企业席位的个人包是空的，所以不管企业控制台里还有多少额度，每个请求都回
`event:error {"code":4008,"message":"Your requests have exceeded the quota."}`。
企业账号实际走租户网关：登录响应的 `HostInfo` 里 `Api`/`Core` = `https://console.enterprise.trae.cn`，
`SoloDomain` = `https://work.enterprise.trae.cn`（实测租户）。

插件在 import 时按下列顺序解析租户网关，解析到就把 `REGION_GATEWAYS.cn.chat/remote` 覆写掉：

1. 环境变量 `PI_TRAE_CN_CHAT_BASE`（最高优先级，直接覆盖）
2. TRAE CN 桌面版最新的 `logs/<会话>/main.log` 里的 `"HostInfo"` 块
   （取最近 4 个会话，匹配 `Api`/`Core`/`Console`/`SoloDomain` 中形如 `enterprise.trae.*` 的地址）
3. 纯 CLI 机器（没有桌面版日志会话）→ traex `cli/auth.json` 的
   `trae.endpoints.api_base_url`（回退 `trae.tenant.proxy_domain`），只接受租户域名
4. 缓存 `~/.pi/agent/cache/dsh-connect-trae/gateway-cn.json`
   （日志被轮转或清理后兜底，避免静默回落公共网关又撞 4008）
5. 都没有 → 公共网关，个人账号行为不变

扫描只在**每个 IDE 会话**里做一次：会话目录名（`logs/20261026T083754` 这种）就是日志的「代」，
同一个会话的日志里不可能出现第二个租户，而下次启动 IDE 会写新目录 —— 也正是重新登录、
`HostInfo` 被重写的时候。所以缓存不会掩盖换租户，个人账号也不会每次启动 pi 都重读日志。

个人账号无需任何配置。注意已探测到的租户网关是**粘性**的（日志被清掉也不会自己退回公共网关，
否则企业席位就静默 4008 了）。从企业账号换成个人账号、或换到别的租户时，删掉上面的缓存文件，
或者直接设环境变量：

```powershell
setx PI_TRAE_CN_CHAT_BASE "https://console.enterprise.trae.cn"
```

租户网关的两处额外要求已一并处理：SOLO 请求体必须带 `request_id`/`session_id`
（缺失会回 `4001 "param is invalid"`，缺省时自动生成），并且 `/trae-usage` 会在检测到企业网关时
提示「额度由企业控制台管理，个人额度包可能显示为 0」。

## 使用

```powershell
pi --list-models                                     # trae（SOLO + N 企业内置）、trae-global
pi --provider trae --model DeepSeek-V4-Flash-Official --print "你好"
pi --model "trae/<企业内置显示名>" --print "你好"     # 企业内置模型（同一个 trae 目录）
```

## 企业内置模型（企业控制台直连）

企业租户在「企业配置 > 模型 > 企业内置模型」里添加的模型（`config_source: 2`）**不走 Trae 的
SOLO 网关**：它们的 `custom_config.client_connect` 为 `true`，由企业配置的第三方 base_url + key
直连，公共网关对它们一律回 `4001 param is invalid`。

这些模型列在 `trae` 供应商目录里，与 SOLO 模型同列，一个供应商就能看全账号：

```
trae/<显示名>              # 显示名由租户控制台配置
```

- 模型用**显示名**做 id，避免与同名 SOLO 模型撞车；
  真正发出去的请求体里仍是上游 `config_name`。
- `stream` / `streamSimple` 按模型分发：企业行走各自的 `api` / `baseUrl` / `key`，
  其余模型照旧过回环 shim。

`pi --list-models` 里 `trae` 会同时列出两批（SOLO + N 个企业内置）：

```
trae                      <企业内置显示名>              1.0M     32.8K    yes       yes
```

- 思考档位列现在按上面的推断规则给出（能识别的模型族为 `yes`）；企业行默认只提供
  `low` / `medium` / `high` 三档，`off` 不在选择器里（原因见下）。

- **密钥只在本进程内存里。** 目录里的 `custom_config.ak` 是 Trae 原生凭据封套
  （`base64(nonce[12] || AES-256-GCM 密文 || tag[16])`），key/AAD 从本机 Trae CN 客户端的
  构建常量派生：桌面版读 `modules/ai-agent/ai_agent.dll` / `harness.dll` 的标记字节；
  只装了 CLI 的机器（Linux 常态）读 `traex` 二进制里
  `traex_model_gateway::custom_model_ak::decrypt_custom_model_api_key` 的常量
  （8 字节前缀 + `.rodata` 里 32 字节 key 块的后 24 位 + 10 位 AAD）。两者都只读标记/常量，
  不碰客户端自己的凭据；CLI 侧的候选 key 必须能真正打开租户下发的封套才会被采用。
  解封套发生在**发现目录时**（冷启动首次发现或快照过期后的刷新），解出的明文只留在本进程内存；
  落盘快照永远只有元数据。
- **客户端装在哪儿都能找到。** 桌面版默认装在 `%LOCALAPPDATA%\Programs\Trae CN`，但安装程序
  允许改目录（例如 `D:\Program Files\Trae.CN`），所以先读注册表 Uninstall 项里的
  `InstallLocation`（HKCU / HKLM / WOW6432Node），再退回默认路径扫；都不对时用环境变量
  `TRAE_CN_APP_ROOT` 直接指向安装目录。
- **DLL 布局都支持。** 2.3.x 在 `ai_agent.dll` 里放 `key(64 hex) + AAD(10 位数字) + salt(20 hex)`，
  并在 `harness.dll` 的 `key too shortrandom too short` panic 串前再放一份 `key + salt`；
  3.4.x 去掉了 `harness.dll` 那份，`ai_agent.dll` 自己就够。较新的 3.4.x（实测 3.4.33）连
  `ai_agent.dll` 都不再携带，只留 `harness.dll`：`key + salt` 仍在 panic 串前，10 位 AAD 改为在代码里
  用立即数写入栈槽（`movabs` + `mov` 指令序列），插件从该序列读取。存在 `ai_agent.dll` 时仍以它为准，
  `harness.dll` 有副本时只用来交叉校验（两份不一致说明 DLL 版本不匹配，宁可报错也不发错 key）。
- **首帧不阻塞列表。** 快照里没有 key，所以冷启动后的首个请求需要在 `stream`/`streamSimple`
  里等一次解封：这两个钩子必须同步返回，插件用一个 deferred 流先把事件转发出来，同一进程
  后续请求直接同步命中。
- **目录快照 6 小时 TTL。** `~/.pi/agent/cache/dsh-connect-trae/enterprise-models.json` 记录
  目录元数据与所属账号；冷启动直接同步命中（`pi --list-models`、启动时的模型选择器都能看到），
  过期后后台刷新。快照不含明文 key，换账号也不会沿用上一份。
- **空结果也是结果。** 租户没有配置企业内置模型时，同一份快照里记一条空目录（30 分钟 TTL），
  这样普通账号只在**首次**（或换号后首次）为一次租户读取付等待，之后启动都是纯文件读取；
  被授予新模型后最多半小时就会出现在列表里。
- **Anthropic 路由要补 bearer。** 租户的 Anthropic 兼容网关在 beta 端点只看
  `Authorization: Bearer`，而 pi-ai 的 anthropic 实现发的是 `x-api-key`，会回
  `401 apikey is empty`；插件在解析凭据时把 bearer 头一并交给 Pi。
- **与 SOLO 模型互不影响。** 个人额度用尽时 SOLO 行回 `4222`，企业内置行照常；反过来租户目录
  读取失败（没装桌面版、DLL 布局变了、租户接口抖动）只跳过企业模型，`trae` 供应商不受影响；
  已注册的企业行在失败时保留上一份快照，不会中途消失。失败且列表里一条企业行都没有时，
  会话启动会弹一次 `ctx.ui.notify` 说明原因（默认日志静默，开 `PI_CONNECT_DEBUG=1` 才进 stderr）。
- **思考档位由「模型族 + 线路」推导**：租户目录确实不发布任何思考字段（实测 `batch_get_detail_param`
  的自定义行只有 `custom_model_type`、`provider`、`multimodal`、`prompt_max_tokens`、`max_tokens`，
  没有 `reasoning_effort_config`，也没有 feature 开关），所以能力只能从控制台确实发布的元数据里推断：
  - 只认明确列出的**模型族 + 最低版本**：GPT-5+/o 系列、Gemini 3 / 2.5、Claude 4+ / 3.7、Qwen 3+、
    Kimi K3+（K2 仅 `thinking` 变体）、DeepSeek R1 / V3.2+、GLM 4.5+、MiniMax M2+、Doubao Seed 1.6+，
    或名字里明写 `thinking` / `reasoning` / `推理`；控制台的 `custom_model_type`（`gpt5`/`gpt6`/`claude4`…）
    同样参与判定。识别不了的模型保持 `reasoning: false`，不盲探。
  - **传输形态跟随线路**：只有 Anthropic 线路上的 Claude 4+ 拿到
    `compat.forceAdaptiveThinking`（Pi 会发 `thinking: {type:"adaptive"}` + `output_config.effort`）；
    该线路上的非 Claude 一律不广告，因为 `enabled`/`disabled` 两种形态对自适应模型都是 400，
    租户在这条协议上代理的别家模型更不值得猜。
  - **默认只给 low / medium / high，`off` 一律隐藏。** 实测（本机 CN 租户）：`gemini_pro3.1` 接受
    low/medium/high，`minimal` / `xhigh` 回 `thinking_level ... is not supported`；`海外GPT5.5`
    接受 low/medium/high/xhigh，但 `minimal` 回 400；DashScope 的 `qwen4-max` / `kimi-k3.1-pro` 全都接受；
    `GPT-6`（responses 线路）接受 `reasoning.effort`；`Opus_Claude_5.5` 只接受
    `thinking.type: "adaptive"`，`enabled` 与 `disabled` 都回
    `"thinking.type.enabled" is not supported`。`xhigh` / `max` 不广告：网关之间不一致。
  - `off` 隐藏是故意的：OpenAI 兼容线路没有「关掉思考」的表达（省略字段只是回到网关默认），
    Anthropic 线路则直接拒绝 `thinking.type: "disabled"`。
- **旧快照不必等 TTL**：升级前写下的快照里每一行都是 `reasoning: false` 且没有新字段，加载时会用同一套
  推导按名称重算，不需要等 6 小时 TTL、也不需要重扫 DLL 才能看到档位。
- **想覆盖单个模型**：Pi 的 `models.json` `modelOverrides` 对扩展模型同样生效，键是 `trae` 供应商下的
  模型 id（企业内置行的 id 就是租户显示名）：

  ```json
  {
    "providers": {
      "trae": {
        "modelOverrides": {
          "阿里qwen4-max": {
            "reasoning": true,
            "thinkingLevelMap": { "off": null, "low": "low", "medium": "medium", "high": "high" },
            "compat": { "supportsReasoningEffort": true }
          },
          "某个不该发思考参数的模型": { "reasoning": false }
        }
      }
    }
  }
  ```

  `modelOverrides` 的 `thinkingLevelMap` 与 `compat` 都与模型原值逐字段合并，所以只写要改的键即可。
- **失败退避**：一次发现失败后 60 秒内不再重扫 DLL（否则每个请求都要读几百 MB），显式刷新不受限。
  但显式的模型刷新（`refreshModels`）不会强制重扫企业目录：它仍按快照 TTL 走，否则每次点刷新
  都要扫一遍客户端（约 6 秒）；SOLO 目录本身仍是立即刷新。
- **桌面版与 CLI 两种客户端都支持（含 Linux）。** 桌面版在 Windows（注册表 `InstallLocation`，
  或默认的 `%LOCALAPPDATA%\Programs\Trae CN*`，或 `TRAE_CN_APP_ROOT`）与 macOS 的
  `Trae CN.app` 里探测 DLL 标记；没有桌面版时改读 `traex` 的 CLI 安装
  （`~/.local/share/traecli/current/traex`，或 `TRAECLI_HOME` / `TRAE_CLI_BIN`），
  因此 Linux 上只有 CLI 也能拿到企业内置模型。`traex` 是 ELF64；有符号表时从 helper
  符号定位，stripped 版本则流式扫描可执行节区里的相邻指令，再在局部窗口读取指令与
  `.rodata` 常量，不依赖固定文件偏移；换版本后仍以“能否打开租户封套”作最终校验，
  读不到就报错、绝不猜 key。
- **WSL 里残留的 Windows 桌面 profile 不再挡路。** 只有 `%APPDATA%\Trae CN\...\storage.json`
  而没有 `telemetry.machineId` 时，身份改由 CLI 自己的稳定标识
  （`~/.trae-cn` / `~/.trae` 下的 CLI 状态）派生；CLI 也没有时才报
  “no stable machine identity”。
- **同一份目录也给 OMP 适配层用。** `provider.enterprise` 把这份目录（id 分配、快照、TTL、key 缓存、
  按模型分发）暴露给 `omp-connect-trae`，适配层只做合并/转发，不会自己再发现一次租户目录。

> 合规提醒：key/AAD 的派生方式与 Trae 原生客户端（以及 magpie-agent-trae-intl 等第三方项目）一致，
> 只读取本机已安装客户端里的标记字节，不修改也不上传任何客户端文件；解出的 key 仅用于本进程对
> 该租户网关的调用。请确认这符合你所处环境的使用条款。

## 与 DSH 版的差异

- **模型目录有 30 分钟 TTL。** 请求路径（`auth.apiKey.resolve`）在目录过期后才重新发现；
  Pi 的显式模型刷新（`refreshModels`）传 `force`，跳过 TTL 立即刷新。此前成功发现一次后
  `modelsReady` 永不复位，进程存活期间不会再看上游的新增/下线。
- **目录并发刷新单飞。** 多个请求或「请求 + 显式刷新」同时到达时共用同一趟发现，
  既不会重复拉取，也不会让晚返回的旧结果覆盖新目录。
- **上游报错不再让 Pi 闪退。** 原 bundle 把上游错误用 `controller.error()` 推进响应流；
  在 Bun 下这会变成 unhandled rejection，直接杀掉整个 Pi 进程。现在改为输出一帧
  OpenAI 风格的 `{"error":{"message":…,"type":"trae_upstream_error"}}` + `[DONE]`，
  Pi 把它当普通模型错误呈现，会话存活。
- **企业版（企业租户）网关自动探测**，见上节。
- **企业内置模型直连**：`config_source: 2` 的模型列在 `trae` 目录里（用显示名做 id，按模型
  分发到各自的 api/baseUrl/key）；密钥只在本进程内存，目录快照（无 key）落盘、6 小时 TTL（空目录
  30 分钟），见上节。
- **目录函数并集覆盖全量模型。** Trae 把可调用名单分散在多个 function 下，且某行只有在列它的
  那个 function 下才真的能调。CN 侧并集 `solo_work_remote` + `solo_work_lite` + `solo_agent`
  （`solo_agent` 排在最后，已解析的行保持原有 wire function）。少了 `solo_agent` 时，
  远端骨架里的 `MiniMax-M4` / `GLM-5.4` / `Step-5` / `Doubao_1_6` 因拿不到 wire 匹配而被整批
  丢弃 —— 而 Trae 自己的选择器仍能看到它们（其企业租户只在 `solo_agent` 下注册这几行，
  发到 `solo_work_remote`/`solo_work_lite` 一律回 `4001 param is invalid`）。
  合并按目录函数顺序**两级都是先到先得**：追加的函数只能新增行，不会把已解析行的
  `wireFunction` 改写成 `solo_agent`（name 层若后写覆盖，会把一个本来可用的模型静默路由到
  对这些 body 回 `4001` 的那个 function）。
- **`solo_agent` 缺失不算目录不完整。** 它在 CN 侧只是补齐另两个函数不列的行，所以租户没注册
  它是确定性状态而非故障：不计入 `failures`，目录照常推进 30 分钟 TTL，只记一条日志。否则
  `complete` 永远为 false，发现会从每 30 分钟一次退化成每 60 秒一次（3 个函数全量重打）。
- **`x-ide-version-code` 决定模型可见性。** 该数字码不仅是格式要求（`iCubeLastVersion` 是
  `2.3.108162` 这种点分串，上游绑定数字会回 4001），还是 `get_detail_param` 的过滤键：低于
  模型自身阈值时该模型**静默不出现在名单里**（实测租户：`MiniMax-M4`/`GLM-5.4`/`Step-5`
  需要 `>= 20260818`，冻结的 `20260716` 会丢掉它们）。改为读本机客户端自己的模型缓存
  （`<cli home>/cli/models_cache.json` 与 `model-provider/trae/models_cache.json` 的
  `client_version.version_code`，取最新；按 8 位数字校验后比较，所以字典序即数值序），
  首次构造 header 时读一次并缓存（不在 import 时做阻塞文件读）。
  - 机器上没有客户端缓存时用静态兜底 `20260908` —— 它同样会随时间过期，届时该机器会重新
    丢掉新模型，所以升级客户端后请确认缓存已写入。
  - `PI_TRAE_VERSION_CODE` 显式覆盖，**优先于检测值和已持久化的数字 `iCubeLastVersion`**；
    非 8 位数字的取值会被忽略（回落到检测/兜底），因为上游把它绑定为数字，写错一个字符就会
    让整个区域回 `4001 ... parameter type does not match binding data`。
- **部分发现不丢弃可用模型。** Trae 的目录分散在多个 function 下。某个 function 失败
  （HTTP 5xx、超时，或该账号本就无权访问某个模式）时，其余 function 返回的模型照常启用，
  只是不推进 TTL，下一个请求会重试补齐；只有全部失败才保留上一份目录。此前任一 function
  失败会让整个区域不可用，而「账号无权访问某模式」是确定性条件，等于永久失效。
- **失败退避与后台刷新。** 发现失败后 60 秒内不再重试（显式刷新除外）；已有可用目录时，
  过期目录的重发现转后台进行，不再把最多 ~90 秒（3 个目录函数 × 30s 上限）的等待加在
  每个请求上。只有本地完全没有目录时请求才等待发现。失败不会清空已有的 wire 映射。
- **模型目录会落盘缓存**（`~/.pi/agent/cache/dsh-connect-trae/catalog-<region>.json`）。
  `TraeCatalog` 本身只在内存里、且以 4 条静态 fallback 起步，而实时目录是异步发现的 ——
  任何在发现落地之前读模型清单的路径（新进程、`pi --list-models`、`/scoped-models`、
  启动时的模型选择器）都只能看到那 4 条。表现就是「模型加载不全」（`qwen3.8-max` 这类
  模型不在列表里）和「scoped-models 重启后丢失」（保存的 id 拿 fallback 名单去匹配，
  自然匹配不上）。现在每次发现成功都写盘，新进程首次读取是同步命中，和 Qoder 版一致。
- **默认不往控制台写东西。** Pi 的 TUI 独占终端，激活期一句 `console.info` 就会打在输入行上
  并把它弄乱。进度信息默认静默，需要时设 `PI_CONNECT_DEBUG=1`；用户真正需要看到的失败走
  `ctx.ui.notify`（TUI 里是提示条，不是裸 stderr）。
- 移除了 DSH 的设置卡片与私有 web 路由；用量/签到改为上面的斜杠命令。
- **默认广告最大上下文窗口。** DSH 的卡片里有按模型选择 dev / Max 窗口的上下文预算，Pi
  没有对应 UI，于是每行都停在目录的 dev 窗口（200K / 256K）。此处在 Trae 公布 Max 时
  （实时目录的 `context_window_tokens.max` → `maxContextWindow`）广告该模型自己的 Max，
  没公布 Max 的模型（如 `kimi-k2.6`、`Doubao-Seed-2.1-Turbo`）仍保持 dev，不编造数值。
  CN 静态 fallback 同步补上了已公布的 Max。
- 未包含 Trae 的 Raw Chat 回退通道（协议核心仍在 `lib/trae-core.js`，需要时可再接线）。
- **思考档位如实广告**（三处修正）：
  1. **不提供「关闭」是故意的**：Trae 的 SOLO 请求体只有 `reasoning_effort` 一个思考字段，没有
     「关掉思考」的表达，所以推理模型一律 `off: null`（不可选），与上游 DSH 插件一致 ——
     而不是允选后静默回落成默认档位。
  2. **档位词表补全**：Trae 自己的 `reasoning_effort_options` 允许
     `minimal / low / medium / high / xhigh`，但旧的反向映射把不认识的档位一律写成 `high`
     —— 上游给了 `medium` 也会被当成 high 显示、发成 high。现在 `EFFORT_MAP` 与
     `TRAE_REASONING_WIRE` 是两张显式表（`light → low`、`extra_high → xhigh` 仍保留）。
  3. **CN 静态 fallback 补上已公布的窗口与档位**（它在实时目录拉不到时就是模型清单）：
     DeepSeek-V4-Flash/Pro-Official 为 low/high/xhigh，glm-5.2 为 high/xhigh，
     kimi-k2.6 上游未公布故保持无档位。此前 4 个 fallback 模型只有 dev 窗口、
     且因为不带 `reasoningEfforts` 被当成非推理模型（`--list-models` 的 thinking 列显示 `no`）。
- **企业内置模型也广告思考档位**（推断规则见上节）：描述符带 `thinkingLevelMap`
  （low/medium/high；`off`/`minimal`/`xhigh`/`max` 为 `null`）与按线路选择的 `compat`
  （`openai-completions` → `supportsReasoningEffort`，自适应 Claude → `forceAdaptiveThinking`，
  `openai-responses` 不需要）。此前一律 `reasoning: false`，`/thinking` 里根本没有企业模型的档位。
  实测 `pi --list-models` 的 thinking 列现在都是 `yes`，`--thinking high` 的回复里网关会计出
  reasoning token（gemini / GPT-6 / GPT5.5 / Opus 均已验证）。
- 模型描述符广告 `maxTokens`：Pi 的 `--list-models` 不做 undefined 保护，而该字段只约束
  思考预算（请求上限走 `options.maxTokens`），因此不会截断回复。

## 构建

`lib/trae-core.js` 是生成物，从 DSH bundle 重新生成：

```powershell
# 需要在 <DSH_HOME>/profiles/desktop/node_modules/dsh-connect-trae 存在
node build-core.mjs
```

> ⚠️ **当前不要直接重建。** 仓库里这份 `lib/trae-core.js` 已经比 `build-core.mjs` 的产物多出
> 约 840 行（41 处差异），主要集中在模型 `multimodal` 标志驱动的图像输入（issue #16）等改动上
> ——那些是直接改在产物上的，脚本还没有对应的补丁步骤。直接跑 `node build-core.mjs` 会把这些
> 改动抹掉。要重建，先把这些差异补进脚本，再对比产物确认无回退。
>
> 其中也包括 `resolveTraeIdentity` 的 CLI 身份回退（桌面 `storage.json` 存在但没有
> `telemetry.machineId` 时改用 CLI 标识），重建前同样要补进脚本。
>
> 脚本已经包含「删掉每请求调试输出」这一步（`4e`），所以重建至少不会把 issue #1 里那条
> `chat request received {...}` 带回来。

## 测试

企业内置模型这条线的回归测试全离线（无网络、无登录、无 Pi 宿主、不读本机 DLL）：

```powershell
cd pi-connect-trae
npm test
# 或者单独跑：
node test-enterprise-models.cjs      # 目录解析 + 原生封套解密 + 1 MiB 分块扫描 + CLI(ELF) 常量 + 身份回退
node test-enterprise-providers.cjs   # 描述符/请求改写/快照去 key
node test-enterprise-directory.cjs   # 快照播种、TTL、退避、换号、按模型分发、deferred 首帧
node test-enterprise.cjs             # 企业网关探测（既有）
```

`lib/enterprise-providers.js` 不引用 `@earendil-works/pi-ai`（事件流工厂与 discovery 都是注入的），
所以这些测试不需要安装宿主包。OMP 适配层的合并规则在 `omp-connect-trae/test-merge.cjs`。

## 许可

MIT
