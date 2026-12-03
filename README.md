# Pi Connect — Qoder / Trae for Pi

把 DeepSeek Harness 的两个插件移植为 **Pi coding agent** 扩展，直接生效可用：

| 上游插件 | Pi provider | 说明 |
| --- | --- | --- |
| `@eghrhegpe/dsh-connect-qoder` v0.3.2 | `qoder-cn`、`qoder` | 国内版 / 国际版 Qoder 并行 |
| `dsh-connect-trae` v2.3.1 | `trae`、`trae-global` | 国内版 / 国际版 Trae 并行 |

本仓库（`pi-connect`）是一个 npm workspaces 单仓库，产出两个可发布到 npm 的 Pi 扩展包
（`@citie114514/pi-connect-qoder`、`@citie114514/pi-connect-trae`），另含一个本地的
**OMP（oh-my-pi）适配包** `omp-connect-trae/`（不发 npm，见「OMP 宿主」一节）。


## 工作原理

两个扩展都复用了 DSH 插件的协议与凭据逻辑，改造成 Pi 的 **native provider**（与 Pi 内置 llama.cpp 扩展同一套接口）：

```
Pi 模型运行时（openAI-completions API）
  -> 回环 shim（127.0.0.1 随机端口 + 进程内随机 secret）
  -> 原插件的上游协议（Qoder COSY 签名 / Trae SOLO 协议）
  -> 各自网关
```

- **凭据**：读取本机 Qoder / Trae 桌面应用自己的登录（OSCrypt/DPAPI、storage.json），零配置，不写应用文件，不启动 OAuth。Trae 侧另支持 traex CLI 的登录（旧版 `~/.trae*/trae-jwt-token`、新版 `~/.trae*/cli/auth.json`，含企业租户网关），纯 CLI 机器也能直接接入。企业租户的**企业内置模型**（`config_source: 2`）自带 base_url/key，列在 `trae` 目录里按模型分发直连，明文 key 只在本进程内存里。
- **认证**：`auth.apiKey.check()` 只认已登录的区域（未登录的区域不出现）；`auth.apiKey.resolve()` 每次请求把 shim 的 bearer token 交给 Pi。Qoder/Trae 的真实令牌从不进入 Pi。
- **目录**：`refreshModels()` 拉取实时模型目录；失败时保留磁盘缓存的最后一份（Qoder CatalogStore / Trae 静态 fallback）。
- **推理档位**：保留了 DSH 插件的关键决策 —— `compat.supportsDeveloperRole: false`（Qoder 不接受 developer 角色，缺了它每个请求都会 403 并报一个虚构的「排队中」错误），以及 Qoder 侧**刻意不声明 `maxTokens`**（声明后 pi-ai 会把它作为输出上限发成 `max_tokens`，推理与回答共用该预算会截断长回复），只广告 `contextWindow` 供 `--list-models` 显示。

## 目录

```
pi-connect/                            (仓库根：npm workspaces)
├─ package.json          workspaces + pack/publish 脚本
├─ .gitignore            node_modules / dist / *.tgz
├─ .gitattributes        LF 归一
├─ LICENSE               MIT（含上游归属说明）
├─ README.md             本文件
├─ pi-connect-qoder/
│  ├─ index.js            Pi 扩展入口（注册 qoder-cn / qoder）
│  ├─ commands.js         /qoder-usage、/qoder-checkin
│  ├─ package.json        npm 包元数据 + pi.extensions / pi.skills 清单
│  ├─ skills/model-catalog/  随包 skill：查/刷新模型目录（/skill:pi-connect-model-catalog）
│  ├─ README.md           包说明
│  ├─ THIRD_PARTY_NOTICES.md  上游 MIT 归属
│  └─ lib/                原插件无依赖协议模块（原样复用）
├─ pi-connect-trae/
│  ├─ index.js            Pi 扩展入口（注册 trae / trae-global，企业内置模型并入 trae）
│  ├─ commands.js         /trae-usage、/trae-checkin
│  ├─ build-core.mjs      从 DSH bundle 生成 lib/trae-core.js 的构建脚本
│  ├─ package.json        npm 包元数据 + pi.extensions 清单
│  ├─ README.md           包说明
│  ├─ THIRD_PARTY_NOTICES.md  上游 MIT 归属
│  ├─ test-enterprise-models.cjs   企业模型发现/解封套/分块扫描的离线回归测试
│  ├─ test-enterprise-providers.cjs  企业模型 -> Pi 描述符与请求改写的离线回归测试
│  ├─ test-enterprise-directory.cjs  企业目录（快照/TTL/退避/分发/换号）的离线回归测试
│  └─ lib/trae-core.js    从 DSH bundle 手术提取的协议核心
│     lib/enterprise-models.js     企业内置模型发现 + 原生凭据封套解密
│     lib/enterprise-providers.js  企业目录：快照、id 分配、按模型分发（Pi + OMP 共用）
├─ omp-connect-trae/     OMP（oh-my-pi）适配包（本地 link，不发 npm）
│  ├─ index.js            OMP 扩展入口：捕获 Pi provider 对象 -> OMP registerProvider(name, config)
│  ├─ lib/merge.js        纯合并规则：企业行交回 Pi 分发器，SOLO 行走 shim
│  ├─ test-merge.cjs      合并规则的离线回归测试
│  └─ package.json        omp.extensions 清单
├─ cyrene/ide-account-bridge/    昔涟（Cyrene）宿主版（见下方说明）
│  ├─ src/entry.js         插件入口：register / unregister / open，IPC + 三个 Agent 工具
│  ├─ src/endpoints.js     回环端点持久化（端口 + bearer token，跨重启稳定）
│  ├─ src/qoder/、src/trae/  区域运行时 + 协议模块（与 Pi 版共用协议层）
│  ├─ panel/               配置面板（端点 / 模型 / 额度 / 签到按钮）
│  ├─ README.md           源码说明 + 使用方法（构建、安装、模型档案、工具）
│  └─ smoke-test.cjs / test-*.cjs   Mock Context 冒烟与回归测试
└─ dist/                  npm pack 产物（.tgz，已 gitignore）
```

### trae-core.js 的提取方式

`build-core.mjs` 对 `profiles/desktop/node_modules/dsh-connect-trae/lib/index.js` 做四处手术：

1. 替换 `@deepseek-ai/*` 依赖为 Node 内置（`node:fs/promises` 等）；
2. 删除 DSH 专用 adapter 区（`createTraeAdapter` / `PiAiAdapter` / `resolveRetryPolicy`）；
3. 插件自有凭据副本路径从 `resolveDshHome()` 改为 `~/.pi/agent/cache/dsh-connect-trae/`；
4. 保留协议核心 **与 usage/web-status 的纯逻辑**（`TraeUsageClient`、`toCredits`、`toCheckin`、
   签到守卫），只剥离 model-config/model-detail/DSH 入口区，并补 `pi-entry` 导出。

## 安装

**推荐做法：把仓库里的包目录注册为本地包（不复制）**，这样 `git pull` 之后就生效，
不必再手动拷贝：Pi 对本地包只记录路径，启动 / `/reload` 时直接从该路径加载资源。

```powershell
# 从本仓库根目录执行一次（写入 ~/.pi/agent/settings.json 的 packages 列表）
pi install ~/pi-connect/pi-connect-trae
pi install ~/pi-connect/pi-connect-qoder      # 用到 Qoder 时再装

pi list        # 应看到 ..\..\pi-connect\pi-connect-trae -> C:\Users\<你>\pi-connect\pi-connect-trae
```

之后的更新流程只有两步：

```powershell
cd ~/pi-connect
git pull          # 或本地改动后重启 Pi
```

Pi 下次启动（或在 TUI 里 `/reload`）读到的就是仓库里的最新代码，**没有第二份副本需要同步**。

> 旧做法是 `Copy-Item ... ~/.pi/agent/extensions/pi-connect-trae`，那会生成一份独立副本，
> `git pull` 之后必须重新拷贝（且容易忘，出现“代码已修好但 Pi 还在跑旧版”）。
> 若曾用过该做法，先删掉 `~/.pi/agent/extensions/pi-connect-trae` —— 同一扩展同时出现在
> `extensions/` 与 `packages` 里会注册两次。

Pi 启动时还会自动发现 `~/.pi/agent/extensions/` 下的扩展（目录级 `package.json` 的 `pi.extensions` 清单），
这条路径适合临时试验，不适合长期跟仓库。

### 从 npm 包安装

两个包也可打成 npm 包分发：

```powershell
npm run pack          # 在本仓库根目录执行，产物写入 dist/
pi install npm:@citie114514/pi-connect-qoder
pi install npm:@citie114514/pi-connect-trae
```

> **两种方式二选一**：`extensions/` 目录直接安装与 `pi install`（写入 settings.json）同时使用会让
> 供应商注册两次。

### OMP（oh-my-pi）宿主

OMP 是 Pi 的分支，但 provider 注册接口不同：

| 宿主 | 接口 |
| --- | --- |
| Pi | `pi.registerProvider(providerObject)` |
| OMP | `pi.registerProvider(name, config)` |

直接把 `pi-connect-trae` 加载进 OMP 会在注册时崩溃：
`TypeError: undefined is not an object (evaluating 'p.streamSimple')` —— Pi 的 provider 对象被当成
OMP 的 `name`，`config` 为 `undefined`。`omp-connect-trae/` 是适配层：用 Proxy 跑 Pi 工厂并捕获
provider 对象，逐个区域调用 `auth.apiKey.resolve()` 启动回环 shim，再用 OMP 的
`registerProvider(name, { baseUrl, apiKey, api: "openai-completions", models })` 重新注册；
`/trae-usage`、`/trae-checkin` 一并可用。

```powershell
omp plugin install ~/.pi/packages/pi-connect/omp-connect-trae
# 或者不装插件，直接把目录加进 ~/.omp/agent/config.yml：
# extensions:
#   - ~/.pi/packages/pi-connect/omp-connect-trae

omp plugin list                        # ● omp-connect-trae@1.1.0
omp models                             # trae (N)：SOLO + 企业内置模型
omp -p "Reply with exactly: ok" --model trae/DeepSeek-V4.1-Flash
```

企业租户的「企业内置模型」（`config_source: 2`）不走 Trae 公共网关，两个宿主都把它们列进 `trae` 供应商：

- **Pi**：`trae` 目录里同时列出 SOLO 与企业内置（企业行用显示名做 id，`stream*` 按模型分发到
  各自的 api/baseUrl/key）；目录快照落盘（无 key），解封套发生在发现目录时，明文只在本进程内存。
- **OMP**：静态 provider 配置没有「按请求注入 baseUrl/token」的钩子，所以用一条自定义
  `streamSimple`：企业行原样交回 Pi 的分发器（wire id、租户 baseUrl/key、Anthropic bearer 都在
  Pi 侧一处决定），SOLO 行继续走回环 shim。适配层直接复用 Pi 的**同一份目录**
  （`provider.enterprise`：id 分配、快照、TTL、key 缓存），不会自己再发现一遍租户目录，
  也不会再扫一遍客户端 DLL。

两边都复用同一套解密：从本机 Trae CN 客户端的 DLL 派生原生凭据封套的 key/AAD（桌面版安装目录
先按注册表 `InstallLocation` 找，找不到才回默认路径；也可用 `TRAE_CN_APP_ROOT` 指定），在内存中
解开 `custom_config.ak`，明文 key 不落盘。`traecli models` 可用来核对账户当前可用的模型名。

企业行的**思考档位**由 Pi 侧按「模型族 + 线路」推导（租户目录本身不发布任何思考字段）：默认只广告
`low` / `medium` / `high`，`off` 不可选；OpenAI 兼容线路发 `reasoning_effort`（responses 线路发
`reasoning.effort`），Anthropic 线路的 Claude 4+ 走 `compat.forceAdaptiveThinking`
（`thinking.type: "adaptive"` + `output_config.effort`）。识别不了的模型保持非推理，
`models.json` 的 `modelOverrides` 可按模型覆盖。细节见 `pi-connect-trae/README.md`。

注意：

- OMP 的 provider 配置没有「按请求注入 baseUrl/token」的钩子，所以适配层只能在注册前解析区域。
  每次启动都要解析一次 shim（缓存命中约 2–3 秒，首次模型目录发现可能更久）。这与 Pi 侧
  「factory 不开 socket」的约定不同，是 OMP 静态配置的必然代价。
- 只注册已登录的区域：本机只有国内版登录时只出现 `trae`，`trae-global` 不出现。
- 适配层用相对路径引用 `../pi-connect-trae/index.js`，升级只需 `git pull` 本仓库克隆。
- 不要同时保留其他独立的 trae 适配文件（如 `~/.omp/agent/extensions/*trae*.js`），否则会注册两次。


### 发布到 Pi 官方包画廊（pi.dev/packages）

Pi 没有独立的插件服务器 —— **官方包画廊索引的就是 npm**。按 Pi 官方
[package docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)：
带 `"keywords": ["pi-package"]` 的 npm 包会被 [pi.dev/packages](https://pi.dev/packages) 自动收录。

已满足的发布要求：

| 要求 | 状态 |
| --- | --- |
| `keywords` 含 `pi-package` | ✅ 两个包都有 |
| `pi.extensions` 清单 | ✅ |
| 导入的 Pi 包声明为 `peerDependencies`（`"*"`，不打包） | ✅ `@earendil-works/pi-ai` |
| `license` | ✅ MIT |
| 上游归属（MIT 要求保留版权） | ✅ `THIRD_PARTY_NOTICES.md` |
| `repository` / `homepage` / `bugs` | ✅ 指向本仓库 |
| scoped 包 `publishConfig.access = public` | ✅ |

**npm 现在强制发布者启用 2FA**：账号若未开 2FA，`npm publish` 会报
`E403 ... Two-factor authentication or granular access token with bypass 2fa enabled is required`。
先到 npmjs.com → Account → Two-Factor Authentication 开启（TOTP），然后带一次性码发布：

```powershell
npm run publish:qoder -- --otp=<6位验证码>
npm run publish:trae  -- --otp=<6位验证码>
```

（替代方案：创建勾选 “Bypass 2FA” 的 granular access token，但 npm 正在收紧该能力。）

**发布前先验证凭据。** `npm whoami` 返回 `E401` 说明本地 token 已失效（过期 / 被撤销 / 权限不足）。
此时 `npm publish` 会以**匿名**身份发出，被 registry 以 **E404 Not Found** 拒绝 —— npm 对无权写入的
scoped 包返回 404 而不是 401，极易误判成“包名不存在”而白折腾半天。**先修认证，再怀疑包名。**

**Trusted Publishing（OIDC）救不了首次发布。** npm 的可信发布者配置入口在「包的设置页」，
而包必须先存在才有设置页。所以首次发布仍须用传统凭据（granular token 或 `--otp` 一次性码）；
OIDC 只适用于后续版本。首次发布成功后，再为这两个包配置 GitHub Actions 可信发布者，
之后即可免 token 自动发布，并自动附带 provenance 签名。

发布成功后画廊会在数分钟内自动收录，用户即可 `pi install npm:@citie114514/pi-connect-qoder`。

### 发布状态（2026-09-29）

两个包均已发布到 npm，并被 Pi 官方画廊自动收录：

| 包 | 版本 | npm | Pi 画廊 |
| --- | --- | --- | --- |
| `@citie114514/pi-connect-qoder` | 0.3.2 | [npm](https://www.npmjs.com/package/@citie114514/pi-connect-qoder) | [pi.dev/packages](https://pi.dev/packages/@citie114514/pi-connect-qoder) |
| `@citie114514/pi-connect-trae` | 2.3.1 | [npm](https://www.npmjs.com/package/@citie114514/pi-connect-trae) | [pi.dev/packages](https://pi.dev/packages/@citie114514/pi-connect-trae) |

```powershell
pi install npm:@citie114514/pi-connect-qoder
pi install npm:@citie114514/pi-connect-trae
```

**验证 npm 上的包本身**（而不是 `extensions/` 目录里的工作副本）：用 `-ne` 禁用本地扩展发现，
只加载指定的 npm 源。已实测两个包均能正确注册全部供应商：

```powershell
pi -ne -e npm:@citie114514/pi-connect-qoder --list-models   # qoder-cn 14 + qoder 2
pi -ne -e npm:@citie114514/pi-connect-trae  --list-models   # trae 4
```

> 画廊首页只列下载量最高的前 50 个包，新包不会出现在首页；详情页与 `pi install` 均可正常访问。


## 扩展生命周期（遵循 Pi 官方约定）

Pi 官方 `docs/extensions.md` 要求：**不要在扩展 factory 里启动 socket/进程，长生命周期资源应在
`session_start` 或首次真正需要时启动**。两个扩展都遵循该约定：

- **factory** 只 `registerProvider`（读缓存目录/静态 fallback，**不开 socket、不联网、不读凭据**）；
- **`session_start`** 预热 shim 并拉取实时模型目录；
- **`auth.apiKey.resolve`**（请求路径）按需启动 shim，并把实时 `baseUrl` 随 auth 一起交给 Pi
  （`ModelRuntime.prepareRequest` 会用它覆盖模型的 baseUrl）；
- **`session_shutdown`** 关闭 shim；两个 shim 的 server 都调用了 `unref()`，因此即使某个
  session-less 调用触发了 shim，也绝不会拖住进程退出。

实测：`pi --list-models` 期间 **0 个 socket**（日志无 `ready:`），会话内才启动 3 个 shim。

> OMP 适配层（`omp-connect-trae/`）不适用这条约定：OMP 的静态 provider 配置没有按请求注入
> baseUrl/token 的钩子，必须在注册前解析区域并启动 shim。原因与代价见上文「OMP 宿主」。


## 命令

DSH 版把用量/签到放在设置卡片里；Pi 没有卡片，因此改为斜杠命令：

| 命令 | 作用 |
| --- | --- |
| `/qoder-usage` | Qoder 各区域额度、促销活动、今日签到状态 |
| `/qoder-checkin` | 领取 Qoder 今日签到额度（唯一改动账号状态的操作，先确认） |
| `/trae-usage` | Trae 各区域额度（CN 积分 / 国际订阅）与今日签到状态 |
| `/trae-checkin` | 领取 Trae 今日签到奖励（仅国内版，先确认） |

签到守卫与 DSH 版一致：**先读状态**，账号今日已领或本设备今日已签到则不发起领取请求。

## 使用

```powershell
pi --list-models                       # trae（含企业内置）/ trae-global / qoder-cn / qoder
pi --provider qoder-cn --model DeepSeek-Flash --print "你好"
pi --provider trae --model DeepSeek-V4-Flash-Official --print "你好"
pi --model "trae/<企业内置显示名>" --print "你好"     # 企业内置模型（同一个 trae 目录）
# 在交互式会话中：
/qoder-usage
/trae-checkin
/skill:pi-connect-model-catalog        # 让 agent 自己查/刷新模型目录（见「随包 skill」）
```

企业内置模型只在「国内版已登录 + 租户控制台配置了企业内置模型」时出现，其余情况安静跳过。
它们的目录快照写在 `~/.pi/agent/cache/dsh-connect-trae/enterprise-models.json`（**只有元数据**，
不含 key），TTL 6 小时，过期后台刷新；换账号后不会沿用上一份快照。租户没有配置企业内置模型时
同一文件记一条空目录（TTL 30 分钟），所以普通账号只在首次（或换号后首次）为一次租户读取付等待。

### 昔涟（Cyrene）宿主

昔涟版不打 npm 包，而是把 `cyrene/ide-account-bridge` 打成插件目录 / ZIP 导入：安装并启用插件
→ 面板上复制每个区域的 **Base URL + token** → 在 Cyrene「设置 → 模型 → 新增模型档案」里填成
OpenAI 兼容档案（`contextWindowTokens` 手填）。

完整用法（安装与启用、模型档案字段、面板按钮、Agent 工具、端口与 token 为何跨重启稳定）
见 **`cyrene/ide-account-bridge/README.md` 的「使用方法」一节**；随插件分发的用户版说明是
打包产物里的 `dist/README.md`（另含网络访问 / 文件读写 / 子进程 / 风险披露）。

## 验证结果（2026-09-28）

- `pi --list-models`：qoder-cn 14 模型、qoder 2 模型、trae 4 模型全部列出；
- `pi --print` 实测对话：qoder-cn（DeepSeek-Flash）、trae（DeepSeek-V4-Flash-Official）均正常回复；
- `trae` 完整 agent 工具会话（14 工具）实测算出 17×23=391、12×34=408；
- 命令实测：`/trae-usage` 读到 CN 额度 650/650 与今日已签到；`/qoder-usage` 读到 CN 额度
  167/300 与今日可领 100 credits；
- `trae-global` 本机无国际版登录，正确跳过；`qoder`（国际版）上游偶发 `provider_error` 为该账号额度/网关问题（与 DSH 插件 README 记录的已知行为一致），非移植缺陷。
- `npm pack` 产物解包后单独加载，14+2+4 模型全部注册、对话正常。
- OMP（oh-my-pi 18.18.3）：`omp plugin install` link `omp-connect-trae` 后，`omp models` 列出
  `trae (N)`；`omp -p "Reply with exactly: ok" --model trae/<企业内置显示名>` 实测返回 `ok`
  （SOLO 行走回环 shim，企业内置行走直连）。直接加载 Pi 包则复现 `p.streamSimple` 崩溃，
  故必须有适配层。
- 企业内置模型（企业租户实测）：`omp models` 同时列出 SOLO 与全部企业内置行，逐个实测均返回 `ok`；
  个人额度用尽时 SOLO 行回 `4222`，企业内置行不受影响。
- Pi 侧同一批企业内置模型（2026-11-21）：`pi --list-models` 的 `trae` 同时列出 SOLO 与企业内置
  （后者用显示名做 id），逐个实测均返回 `ok`（`openai-completions` / `openai-responses` /
  `anthropic-messages` 三条线都通）；SOLO 与企业内置互不影响。OMP 侧同样实测 `ok`。
  两边的企业内置模型走同一份目录与同一套解密：冷启动后的首个请求解封一次 key（本机 DLL 扫描
  约 6 秒），之后按进程缓存；目录本身按快照 TTL 后台刷新，不再阻塞激活。

## 与 DSH 版本的差异

- 移除了 DSH 专属的**设置卡片与私有 web 路由**（依赖 DSH 宿主）；用量 / 每日签到改为斜杠命令，
  逻辑与守卫完整保留；
- **上下文窗口的默认值按宿主不同**（同一套协议层，三种宿主的可达性不一样）：

  | 宿主 | 窗口由谁定 | 默认 | 用户能不能改 |
  | --- | --- | --- | --- |
  | Pi（本仓库两个包） | 扩展广告的 `contextWindow` | **上游真正公布的最大档**：Qoder 取 `contextOptions` 最大（200K/400K/1M），Trae 公布 Max 时取 `maxContextWindow`，未公布的模型保持 dev | 无 UI，写在 `index.js` 里 |
  | DSH（上游插件，非本仓库） | 插件设置卡片 | 保守：Qoder `useMaximumContextWindow` 默认关 = 200K；Trae 每模型「DSH 上下文预算」默认 dev（200K/256K） | 卡片里可切到 400K/1M —— Qoder 是开关，Trae 是每模型的 dev/Max 单选（无 `maxContextWindow` 的模型 Max 置灰） |
  | 昔涟 Cyrene（`cyrene/ide-account-bridge`） | 用户在模型档案里手填 `contextWindowTokens` | 手填值（宿主给的默认是 256K） | 直接改档案即可，插件不参与 |

  Pi 端原本继承 DSH 的保守默认，但设置卡片没移植、偏好源恒为空（`preferMaximumContext({})` 永远
  false），于是所有模型被钉在目录的 200K / 256K dev 窗口**且无处可改** —— 这才是本仓库要修的那个
  缺陷。修法是只广告上游真正公布的窗口、不编造数值：Qoder 取 `contextOptions` 里最大的一档，Trae
  在公布 Max 时取 `maxContextWindow`（未公布 Max 的模型保持 dev）。

  **昔涟侧不需要改**：`model-settings.json` 的每个档案自带 `contextWindowTokens`，手填即可（本机四个
  档案都是 `1000000`）。唯一残留：回环 shim 的 `/v1/models` 只返回 `{id, object, created, owned_by}`，
  不带上下文字段，所以**新增端点或换模型时仍要手填**；Cyrene 侧的 `subscription-oauth` 插件其实认
  `context_length` / `context_window` / `max_input_tokens` 等字段，要自动识别就得给 shim 补上。
- **思考档位（reasoning effort）按上游公布的原样广告**：Trae 的 SOLO 请求体只有
  `reasoning_effort`，没有关闭思考的表达，所以推理模型不可选「关闭」（`off: null`，与上游 DSH
  插件一致）；档位词表按 Trae 自己的 `reasoning_effort_options`（minimal/low/medium/high/xhigh）
  完整建立，不再把不认识的档位一律写成 `high`；CN 静态 fallback 也带上了已公布的 dev/Max 窗口
  与档位，不再在实时目录拉不到时把模型当成非推理模型（thinking 列显示 `no`）；
- Trae 的 Raw Chat 回退通道未接线（协议核心仍在 `lib/trae-core.js`，需要时可再补）；
- 插件自有凭据副本落在 `~/.pi/agent/cache/<name>/`；
- **输出上限（`maxTokens`）两个包处理相反，各自继承对应 DSH 插件的原决策**：
  - `pi-connect-trae` **广告** `maxTokens = contextWindow`。Pi 的 `--list-models` 不做 undefined
    保护，而该字段只约束思考预算（请求上限走 `options.maxTokens`），因此展示安全、不截断回复。
  - `pi-connect-qoder` **刻意不声明**。其推理与回答共用输出预算，声明会让 pi-ai 把它发成
    `max_tokens` 从而截断长回复，所以只广告 `contextWindow`。
  - 此前 README 把这条笼统写成「额外广告 `maxTokens`」，对 Qoder 侧是错的（代码一直正确），
    0.3.3 已修正。
