<h1 align="center"><img src="web/src/sprout-mark.svg" width="38" alt=""> Sproutdex</h1>

<p align="center"><strong>基于 Hyperliquid 的中文交易终端</strong></p>

<p align="center">
  <a href="#永续交易">永续交易</a> ·
  <a href="#事件合约">事件合约</a> ·
  <a href="#预测市场">预测市场</a> ·
  <a href="#个人中心">个人中心</a> ·
  <a href="#现货申购">现货申购</a> ·
  <a href="#代理与渠道">代理与渠道</a> ·
  <a href="#运营后台">运营后台</a> ·
  <a href="#本地启动">本地启动</a>
</p>

Sproutdex 把永续交易、事件合约和预测市场放在同一个终端里。无需连接钱包就能查看行情。以 **HYPE / USDC 永续合约**为例，桌面端同屏展示 K 线、订单簿和下单区，手机端可以在「交易」与「图表」之间切换。

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="76%" align="center" valign="top"><a href="docs/screenshots/web/trade.webp"><img src="docs/screenshots/web/trade.webp" width="100%" alt="HYPE / USDC 永续合约，主网盘口与下单面板 · Web"></a></td>
    <td width="24%" align="center" valign="top"><a href="docs/screenshots/h5/trade.webp"><img src="docs/screenshots/h5/trade.webp" width="100%" alt="HYPE / USDC 永续合约，主网盘口与下单面板 · H5"></a></td>
  </tr>
</table>

**截图说明**　以下截图于 2026 年 12 月 29 日从本地运行的 Sprout 界面截取。永续行情、事件合约预言机和预测市场报价来自 Hyperliquid 主网。两端分时截取，价格可能不同。点击图片可查看原图。

截图时未连接个人钱包。运营后台使用独立的本地账本，余额、限额和审核状态仅反映该实例的初始配置。现货申购、收益卡及部分渠道管理页面标为开发预览，当前仓库版本尚未包含这些功能的全部代码。

## 永续交易

在 `/trade` 点击左上角的交易对，搜索 HYPE 或切换到美股永续。选中合约后，图表、盘口和下单区会一起切换。最新成交价、标记价格与预言机价格分列显示，便于对照。

| 页面 | 可查看的内容 | Web | H5 |
| :--- | :--- | :---: | :---: |
| 合约市场 | 按币种搜索，比较涨跌、资金费率与成交额 | [桌面图](docs/screenshots/web/markets.webp) | [手机图](docs/screenshots/h5/markets.webp) |
| 美股永续 | 按股票代码或公司名筛选 HIP-3 合约 | [桌面图](docs/screenshots/web/equities.webp) | [手机图](docs/screenshots/h5/equities.webp) |
| K 线与成交 | 桌面端对照逐笔成交，手机端打开独立图表 | [桌面图](docs/screenshots/web/chart.webp) | [手机图](docs/screenshots/h5/chart.webp) |
| 资金费率 | 切换统计周期，比较单期与累计资金费率 | [桌面图](docs/screenshots/web/funding-rate.webp) | [手机图](docs/screenshots/h5/funding-rate.webp) |
| 连接钱包 | 检查可用的钱包及当前网络 | [桌面图](docs/screenshots/web/wallet.webp) | [手机图](docs/screenshots/h5/wallet.webp) |

## 事件合约

`/events` 用 Hyperliquid 主网预言机价格记录入场和到期时点。以 BTC 为例，选择期限后可以分别查看买涨和买跌的净赔付率，再核对单笔金额和持仓上限。图中保留了暂停接单时的页面状态。

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="77%" align="center" valign="top"><a href="docs/screenshots/web/events.webp"><img src="docs/screenshots/web/events.webp" width="100%" alt="BTC 事件合约，主网预言机分钟线与结算期限 · Web"></a></td>
    <td width="23%" align="center" valign="top"><a href="docs/screenshots/h5/events.webp"><img src="docs/screenshots/h5/events.webp" width="100%" alt="BTC 事件合约，主网预言机分钟线与结算期限 · H5"></a></td>
  </tr>
</table>

| 页面 | 可查看的内容 | Web | H5 |
| :--- | :--- | :---: | :---: |
| 交易参数 | 每个期限的最低金额、最高金额和持仓上限 | [桌面图](docs/screenshots/web/event-terms.webp) | [手机图](docs/screenshots/h5/event-terms.webp) |
| 历史订单 | 持仓、历史订单和资金流水入口 | [桌面图](docs/screenshots/web/event-history.webp) | [手机图](docs/screenshots/h5/event-history.webp) |

## 预测市场

`/predictions` 按主题列出市场和各结果的每份报价。打开一个市场，可以切换结果、查看裁决截止时间，并对照近 24 小时价格、盘口和最近成交。

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="76%" align="center" valign="top"><a href="docs/screenshots/web/predictions.webp"><img src="docs/screenshots/web/predictions.webp" width="100%" alt="Hyperliquid 主网预测市场，焦点市场与分类报价 · Web"></a></td>
    <td width="24%" align="center" valign="top"><a href="docs/screenshots/h5/predictions.webp"><img src="docs/screenshots/h5/predictions.webp" width="100%" alt="Hyperliquid 主网预测市场，焦点市场与分类报价 · H5"></a></td>
  </tr>
</table>

<details>
<summary><strong>查看单个市场的份额价格与委托面板</strong></summary>

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="76%" align="center" valign="top"><a href="docs/screenshots/web/prediction-detail.webp"><img src="docs/screenshots/web/prediction-detail.webp" width="100%" alt="预测市场详情，结果选项、每份价格与委托面板 · Web"></a></td>
    <td width="24%" align="center" valign="top"><a href="docs/screenshots/h5/prediction-detail.webp"><img src="docs/screenshots/h5/prediction-detail.webp" width="100%" alt="预测市场详情，结果选项、每份价格与委托面板 · H5"></a></td>
  </tr>
</table>

</details>

## 个人中心

在 `/account` 查看资产总览和账户走势。桌面端在「资产与流水」切换账户，手机端从「我的」进入持仓、成交历史、资金流水和钱包资产。钱包连接后才显示个人数据。

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="75%" align="center" valign="top"><a href="docs/screenshots/web/account.webp"><img src="docs/screenshots/web/account.webp" width="100%" alt="个人中心，未连接钱包时的资产总览与账户入口 · Web"></a></td>
    <td width="25%" align="center" valign="top"><a href="docs/screenshots/h5/account.webp"><img src="docs/screenshots/h5/account.webp" width="100%" alt="个人中心，未连接钱包时的资产总览与账户入口 · H5"></a></td>
  </tr>
</table>

| 页面 | 可查看的内容 | Web | H5 |
| :--- | :--- | :---: | :---: |
| 交易说明 | 协议撮合、资产归属及服务费说明 | [桌面图](docs/screenshots/web/account-rules.webp) | [手机图](docs/screenshots/h5/account-rules.webp) |
| 通知中心 | 公开公告与需钱包验证的站内信 | [桌面图](docs/screenshots/web/notifications.webp) | [手机图](docs/screenshots/h5/notifications.webp) |

## 现货申购

**开发预览**　`/spot` 将锁仓申购和 15 天收益卡放在同一页。申购区按期限展示基础数量与奖励，收益卡可按天试算累计产量。SPROUT 的报价由站内运营发布，与 HYPE 的主网行情分开。截图中产品尚未报价，申购和开卡均关闭。

<details>
<summary><strong>查看现货申购、收益卡试算和持仓入口</strong></summary>

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="81%" align="center" valign="top"><a href="docs/screenshots/web/spot.webp"><img src="docs/screenshots/web/spot.webp" width="100%" alt="平台币报价、挖矿收益卡与锁仓申购 · Web"></a></td>
    <td width="19%" align="center" valign="top"><a href="docs/screenshots/h5/spot.webp"><img src="docs/screenshots/h5/spot.webp" width="100%" alt="平台币报价、挖矿收益卡与锁仓申购 · H5"></a></td>
  </tr>
</table>

</details>

## 代理与渠道

代理站使用独立域名。推广用户和代理从 `/` 进入，渠道人员从 `/manage/` 进入。代理通过钱包验证身份，渠道人员使用运营账号登录。

<details>
<summary><strong>查看代理中心与佣金规则</strong></summary>

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="76%" align="center" valign="top"><a href="docs/screenshots/web/partner-portal.webp"><img src="docs/screenshots/web/partner-portal.webp" width="100%" alt="代理中心登录入口与分级佣金规则 · Web"></a></td>
    <td width="24%" align="center" valign="top"><a href="docs/screenshots/h5/partner-portal.webp"><img src="docs/screenshots/h5/partner-portal.webp" width="100%" alt="代理中心登录入口与分级佣金规则 · H5"></a></td>
  </tr>
</table>

</details>

<details>
<summary><strong>查看渠道运营总览与各模块原图 · 开发预览</strong></summary>

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="82%" align="center" valign="top"><a href="docs/screenshots/web/partner-overview.webp"><img src="docs/screenshots/web/partner-overview.webp" width="100%" alt="渠道运营总览与推广预算 · Web"></a></td>
    <td width="18%" align="center" valign="top"><a href="docs/screenshots/h5/partner-overview.webp"><img src="docs/screenshots/h5/partner-overview.webp" width="100%" alt="渠道运营总览与推广预算 · H5"></a></td>
  </tr>
</table>

| 页面 | 可查看的内容 | Web | H5 |
| :--- | :--- | :---: | :---: |
| 代理审核 | 查询申请，查看代理状态与审核入口 | [桌面图](docs/screenshots/web/partner-applications.webp) | [手机图](docs/screenshots/h5/partner-applications.webp) |
| 客户归属 | 按代理编号、客户钱包及归因状态查找绑定 | [桌面图](docs/screenshots/web/partner-referrals.webp) | [手机图](docs/screenshots/h5/partner-referrals.webp) |
| 佣金流水 | 核对订单、计佣层级、预留与入账状态 | [桌面图](docs/screenshots/web/partner-ledger.webp) | [手机图](docs/screenshots/h5/partner-ledger.webp) |
| 渠道业绩 | 按北京时间查看日报与导出入口 | [桌面图](docs/screenshots/web/partner-report.webp) | [手机图](docs/screenshots/h5/partner-report.webp) |
| 审核记录 | 按代理和处理动作查询审核反馈 | [桌面图](docs/screenshots/web/partner-activity.webp) | [手机图](docs/screenshots/h5/partner-activity.webp) |
| 预算与规则 | 推广预算、全站限额和单钱包限额 | [桌面图](docs/screenshots/web/partner-budget.webp) | [手机图](docs/screenshots/h5/partner-budget.webp) |

</details>

## 运营后台

`admin-web/` 提供独立的管理界面。客服可以查找用户与充提记录，运营人员维护公告和交易参数，审批员复核配置，管理员管理成员权限。各入口按角色与启用的服务显示。

<details>
<summary><strong>查看托管事件合约的交易规则与各模块原图</strong></summary>

<table>
  <tr><th>Web</th><th>H5</th></tr>
  <tr>
    <td width="81%" align="center" valign="top"><a href="docs/screenshots/web/admin-rules.webp"><img src="docs/screenshots/web/admin-rules.webp" width="100%" alt="运营后台，BTC 各期限的交易规则 · Web"></a></td>
    <td width="19%" align="center" valign="top"><a href="docs/screenshots/h5/admin-rules.webp"><img src="docs/screenshots/h5/admin-rules.webp" width="100%" alt="运营后台，BTC 各期限的交易规则 · H5"></a></td>
  </tr>
</table>

| 页面 | 可查看的内容 | Web | H5 |
| :--- | :--- | :---: | :---: |
| 用户 | 钱包验证记录与最近活跃时间 | [桌面图](docs/screenshots/web/admin-users.webp) | [手机图](docs/screenshots/h5/admin-users.webp) |
| 充提流水 | 处理进度、待核查事项与链上记录 | [桌面图](docs/screenshots/web/admin-transfers.webp) | [手机图](docs/screenshots/h5/admin-transfers.webp) |
| 公告 | 草稿、发布状态与编辑时间 | [桌面图](docs/screenshots/web/admin-announcements.webp) | [手机图](docs/screenshots/h5/admin-announcements.webp) |
| 站内信 | 发送范围与历史记录 | [桌面图](docs/screenshots/web/admin-inbox.webp) | [手机图](docs/screenshots/h5/admin-inbox.webp) |
| 托管对账 | HyperCore 主网余额、赔付储备与提现复核 | [桌面图](docs/screenshots/web/admin-real-events.webp) | [手机图](docs/screenshots/h5/admin-real-events.webp) |
| 事件风控 | 钱包限制、全体赔付上限与触发记录 | [桌面图](docs/screenshots/web/admin-risk.webp) | [手机图](docs/screenshots/h5/admin-risk.webp) |
| 现货申购 · 开发预览 | 平台币报价、期限奖励与开卡开关 | [桌面图](docs/screenshots/web/admin-spot-product.webp) | [手机图](docs/screenshots/h5/admin-spot-product.webp) |
| 运营配置 | 充值开关、服务费率与配置版本 | [桌面图](docs/screenshots/web/admin-config.webp) | [手机图](docs/screenshots/h5/admin-config.webp) |
| 审计 | 经手人、操作时间与关联记录 | [桌面图](docs/screenshots/web/admin-audit.webp) | [手机图](docs/screenshots/h5/admin-audit.webp) |
| 管理员 | 角色、登录方式和权限管理 | [桌面图](docs/screenshots/web/admin-staff.webp) | [手机图](docs/screenshots/h5/admin-staff.webp) |

</details>

## 本地启动

需要 Go 1.24+、Node.js 22.12+ 和 pnpm 11 或 12。在仓库根目录分别打开两个终端。

**1. 启动主网行情网关**

```sh
cd backend
DEX_MODE=mainnet go run ./cmd/gateway
```

**2. 启动交易站**

```sh
cd web
pnpm install --frozen-lockfile
pnpm dev --host 127.0.0.1
```

打开 [本地交易页](http://127.0.0.1:5173/trade)，确认右上角显示「主网」，再从合约列表选择 HYPE。主网下单会使用真实资金。只看行情时，无需授权交易或签名。

这两个进程即可浏览永续行情。事件合约、公告、站内信、代理和后台还依赖运营服务及 PostgreSQL。公共通知另需推送服务。

## 项目结构

| 目录 | 职责 |
| --- | --- |
| [web](web/) | React 与 TypeScript 交易前端，共用桌面和 H5 路由，处理钱包授权、签名和账户展示 |
| [backend/cmd/gateway](backend/cmd/gateway/) | Go 行情网关，提供合约目录、行情快照、WebSocket 订阅和资金报价 |
| [backend/cmd/ops](backend/cmd/ops/) | 钱包会话、事件合约、资金记录、配置审批和审计 |
| [backend/cmd/push](backend/cmd/push/) | 监听 PostgreSQL 变更并推送公共主题 |
| [admin-web](admin-web/) | 独立运营后台 |
| [partners-web](partners-web/) | 代理中心及渠道运营页面 |
| [deploy](deploy/) | Nginx 路由示例与 Render 部署说明 |

## 开发与部署参考

<details>
<summary><strong>钱包、网络与 Sprout 服务费</strong></summary>

### 钱包与网络

点击「连接钱包」后，从 Wagmi 检测到的浏览器钱包中选择。列表固定显示 MetaMask、Trust Wallet、Rainbow、OKX Wallet、Bitget Wallet，已检测到的钱包排在前面，其余钱包提供官方安装入口。在下单面板选择「授权交易」可授权当前网络的 API 钱包。主网交易使用真实资金。 [Hyperliquid 交易接口](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint)

可用以下命令明确指定测试网模式。

```sh
cd backend
DEX_MODE=testnet go run ./cmd/gateway
```

测试网水龙头要求同一地址已在 Hyperliquid 主网入金。 [官方测试币文档](https://hyperliquid.gitbook.io/hyperliquid-docs/onboarding/testnet-faucet)

会话签名密钥保存在当前页面内存中。重新授权会替换当前网络同名的 Sprout API Wallet。断开连接会清除本地密钥。待确认订单按网络与地址分别保存，刷新后继续在原网络对账。

### Sprout 服务费

默认关闭 Sprout 服务费。

网关启动时显式设置 `SPROUT_BUILDER_ADDRESS` 和 `SPROUT_BUILDER_FEE_TENTH_BPS=10`，对应按实际成交额收取 0.01%。两个变量均未设置时免收 Sprout 服务费。测试网使用该环境独立的收款地址，模拟模式始终免收 Sprout 服务费。先部署包含交易配置接口的网关，再发布前端。主网开启前在测试网验证授权、成交与收款，并确认收款账户使用标准模式且至少有 100 USDC 合约权益。 [官方收费规则](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes)

用户用主钱包确认服务费上限后可提交收费订单。尚未授权时允许撤单和免收 Sprout 服务费的只减仓单。关闭服务费时清空两个变量并重启网关。配置刷新后，新订单按新配置签名。现有委托的收费参数以原始委托为准。

预测市场卖出成交复用主网公布的 Sprout 收款地址、费率和钱包授权。买入份额以及暂时无法读取服务费配置时提交的预测订单，Sprout 服务费为 0%。

</details>

<details>
<summary><strong>行情 API、WebSocket 与部署</strong></summary>

### 行情 API 与部署

在 Render 发布钱包、公告和站内信预览时，使用项目根目录的 Blueprint。 [Render 部署说明](deploy/render/README.md)

Go 网关定期同步所选 Hyperliquid 网络的永续目录，保留原生及 HIP-3 合约的上游资产 ID、报价币和保证金约束。列表行情来自聚合永续行情流，网关共享并压缩行情快照，盘口、逐笔成交和 K 线按需订阅。持仓和委托汇总各市场，账户权益显示所选交易场的余额。 [Hyperliquid 永续元数据](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals)

| 接口 | 用途 |
| --- | --- |
| `GET /v1/markets` | 网关模式、完整永续目录、合约 ID、报价币和交易约束 |
| `GET /v1/trading-config` | 网关模式、公开收款地址和服务费率 |
| `GET /v1/market-summaries` | 已启用合约的最近成交与行情快照，用于合约选择器 |
| `GET /v1/markets/HYPE/candles?interval=5m` | 对应周期最近 300 根 K 线。默认 `1m`，可选 `5m`、`15m`、`1h`、`4h`、`1d` |
| `GET /v1/markets/HYPE/book` | 盘口缺档时按需补取完整深度快照。传入 `nSigFigs` 可获取聚合盘口 |
| `GET /v1/ws?symbol=HYPE&mode=mainnet` | 实时盘口快照、市场指标、成交与 K 线 |
| `GET /healthz`、`GET /readyz` | 进程存活，或上游元数据与至少一个盘口已就绪 |
| `GET /metrics` | 订阅连接数、行情年龄、重连、慢客户端及写入延迟 |

WebSocket 使用 `{type, symbol, ts, data}` 消息。 `status` 帧的 `data.stale` 表示可交易报价是否过期。 `book` 帧提供最多各 20 档。主网的 `fastBook` 帧即时补充未聚合盘口的近档，深档来自最近一次完整快照。市价保护使用最新的原始快照。价格、数量及资金费率使用原始十进制字符串。 `candle` 帧的 `data.i` 为 K 线周期。

运行 `go build -o bin/vector-gateway ./cmd/gateway` 构建 Go 服务，运行 `pnpm build` 生成前端 `web/dist/`。部署时在同一 HTTPS 域名上托管静态文件并将 `/v1/` 代理到独立 Go 服务。代理需要保留原始 Host，并支持 WebSocket Upgrade。可参考 [Nginx 配置](deploy/nginx.conf.example)。 `DEX_ADDR` 默认监听 `127.0.0.1:8080`，Vite 本地代理可通过 `DEX_GATEWAY` 更换目标。

</details>

<details>
<summary><strong>TradingView 图表、界面组件与资源许可</strong></summary>

### TradingView 图表

终端使用 `web/public/charting_library` 里的 TradingView Trading Platform 30.1.0。图表支持当前网络中未下架的原生和 HIP-3 永续合约，并通过 Go 网关获取 1 分钟、5 分钟、15 分钟、1 小时、4 小时和日线的历史及实时 K 线。图表保留周期切换、绘图工具和指标。构建时将本地 TradingView 资源和图表样式复制到 `web/dist/`。

终端和图表使用项目内的 Maple Mono 可变 WOFF2 字体，中文由系统字体渲染。SIL OFL 1.1 许可证随生产构建分发。 [Maple Mono v7.9](https://github.com/subframe7536/maple-font/releases/tag/v7.9)

### 前端界面

合约选择器展示 Hyperliquid 原生永续和已核实标的的美股永续。美股按完整合约名称匹配，名单见 [market-sections.ts](web/src/market-sections.ts)。每栏支持搜索和成交额排序，报价币有多种时显示报价筛选。使用 TanStack Virtual 按需渲染列表。 [TanStack Virtual](https://tanstack.com/virtual/latest)

常用币种图标随前端构建分发，其余市场使用占位图标。

钱包图标使用 RainbowKit 的图标资源，许可证随生产构建分发。 [RainbowKit 图标](https://github.com/rainbow-me/rainbowkit/tree/03360ee924cfa6af13ff1d623b356bf5a170348e/packages/rainbowkit/src/wallets/walletConnectors)

交易终端使用 Ant Design 6.7.1 的简体中文配置、暗色主题和紧凑尺寸。合约选择器、钱包弹窗、委托表单、杠杆弹窗及账户表格使用 Ant Design 组件。账户表格和杠杆弹窗按需加载。 [Ant Design 组件总览](https://ant.design/components/overview-cn/)

交易页使用绿色主题，主交易面板间距和导航下方留白为 2px。面板、下拉框和菜单圆角为 8px，菜单选项圆角为 4px。盘口根据可用高度选择默认档位，切到更深的档位时可按整行滚动。

交易工作区使用 React Grid Layout。拖动面板标题可移动图表、盘口和下单区，拖边可调整大小。各屏幕尺寸的布局分别保存在当前浏览器。聚焦面板拖动图标后，方向键移动，Shift 加方向键缩放，按 Enter 或双击恢复当前尺寸的默认布局。 [React Grid Layout](https://github.com/react-grid-layout/react-grid-layout)

账户权益使用 Dissolve NumberTicker。系统启用减少动态效果时，权益以静态数字显示，Ant Design 控件即时切换。Dissolve 的许可证随生产构建分发。 [Dissolve Web 源码](https://github.com/rs-4/dissolve/tree/06eddec11725e5874eafce69e97d10cca0f7f882/registry/web)

界面的入场、弹窗和订单反馈使用 Animate.css。生产构建只打包所用的 `fadeIn`、`bounceIn`、`headShake`。最新成交价的涨跌提示作用于数字底色，盘口和成交行随行情直接更新。自定义动效遵循系统的减少动态效果设置。 [Animate.css](https://animate.style/)

</details>

<details>
<summary><strong>站内保证金、数据库、管理员与消息推送</strong></summary>

### 站内保证金与运营后台

资金路径采用 Circle CCTP。用户主钱包自己签署原生 USDC 的金额授权、充值交易和提现请求。充值目的地是同一地址的链上交易账户，提现返回同一地址的 Arbitrum 钱包。运营服务只同步证据和状态，账户的可用保证金仍读取交易协议。开发预览中的平台币申购使用 HyperCore 托管平台资金余额。 [Circle 资金模型](https://developers.circle.com/cctp/concepts/cctp-on-hypercore) · [官方合约地址](https://developers.circle.com/cctp/references/hypercore-contract-addresses)

交易前端默认在 `127.0.0.1:5173`，行情网关在 `127.0.0.1:8080`。单独运行下面两个入口启动运营服务与管理界面。运营服务启动时在专用 PostgreSQL 数据库上应用表结构。

```sh
# backend/
go run ./cmd/ops

# admin-web/
pnpm install --frozen-lockfile
pnpm dev --host 127.0.0.1
```

| 配置 | 用途 |
| --- | --- |
| `SPROUT_OPS_DATABASE_URL` | 专用 PostgreSQL 连接，服务账号需要初始化运营表 |
| `SPROUT_OPS_DATABASE_SCHEMA` | 运营服务专用 PostgreSQL schema，使用 Supabase 时必填，建议设为 `sprout_ops` |
| `SPROUT_OPS_INTERNAL_TOKEN` | 运营服务和网关共用的内部随机令牌，至少 32 字符 |
| `SPROUT_OPS_TRADE_ORIGIN` / `SPROUT_OPS_ADMIN_ORIGIN` | 交易站和独立管理站的完整 HTTPS 源 |
| `SPROUT_OPS_ALLOW_LOOPBACK_HTTP=1` | 仅用于开发机环回，默认两站分别为 `http://127.0.0.1:5173` 和 `http://127.0.0.1:5174` |
| `SPROUT_OPS_AUTH_KEY` 或 `SPROUT_OPS_AUTH_KEY_FILE` | 启用本地管理员登录。使用 32 字节随机密钥的 64 位十六进制编码，同一数据库对应的运营服务实例使用同一密钥 |
| `SPROUT_OPS_OIDC_ISSUER`、`SPROUT_OPS_OIDC_CLIENT_ID`、`SPROUT_OPS_OIDC_CLIENT_SECRET`、`SPROUT_OPS_OIDC_MFA_ACR` | 管理员身份提供方及其 MFA 等级声明 |
| `SPROUT_OPS_STAFF_ROLES` | OIDC subject 到 `superadmin`、`support`、`operator`、`approver` 的 JSON 映射 |
| `SPROUT_OPS_URL` | 网关读取已审批版本的内部运营服务地址，本地为 `http://127.0.0.1:8081` |
| `SPROUT_ARBITRUM_RPC_URL`、`SPROUT_HYPEREVM_RPC_URL` | 主网只读 RPC，运营服务和网关均需配置 |
| `SPROUT_ARBITRUM_TESTNET_RPC_URL`、`SPROUT_HYPEREVM_TESTNET_RPC_URL` | 测试网只读 RPC，选择测试网时使用 |
| `SPROUT_DEPOSIT_READY=true` | 启用充值网关。站内充值随对应网络的运营配置发布生效 |
| `SPROUT_MAINNET_PUBLIC_DEPOSITS=true` | 允许已开放的主网站内充值服务向所有钱包报价 |
| `SPROUT_FUNDING_READY=true` | 已核对链、费用和钱包验收结果后，由部署开启当前网络的充提能力 |
| `SPROUT_CORE_WITHDRAW_PROTOCOL_FEE` | 部署时独立核对的协议出金收费，USDC 十进制字符串。跨链费另外从合约读取 |
| `SPROUT_CORE_ACTIVATION_RESERVE` | 出金预览的首次操作预留，默认 1 USDC，实收以链上证据为准 |
| `SPROUT_MAINNET_PILOT_WALLETS` | 灰度模式的主网充值地址，逗号分隔，单笔上限 100 USDC |

生产使用独立管理域名和私有入口，网关通过内部令牌读取已发布的配置。交易域将钱包会话、自助充提记录、消息和事件合约路由转到运营服务。配置读取、行情和资金报价使用网关。 [站点路由示例](deploy/nginx.conf.example)

#### 首次管理员登录

本地账号模式使用密码和验证器的 6 位一次性验证码。在部署环境生成并保存认证密钥，确保运营服务和开户命令读取同一份密钥和数据库配置。密钥用于加密数据库中保存的验证器密钥，部署时与数据库分开持久保存和备份。 [TOTP 标准](https://www.rfc-editor.org/info/rfc6238)

首次部署可在服务端使用以下命令。最后一条在 `backend/` 运行，用户名可替换。已有认证密钥时直接复用密钥文件。

```sh
mkdir -p "$HOME/.config/sprout"
(umask 077; set -C; openssl rand -hex 32 > "$HOME/.config/sprout/ops-auth.key")
export SPROUT_OPS_AUTH_KEY_FILE="$HOME/.config/sprout/ops-auth.key"
go run ./cmd/ops bootstrap-admin sprout-admin
```

在私有终端中打开命令给出的 30 分钟一次性链接，设置密码并绑定验证器。绑定成功后直接进入后台。下次登录先验证账号和密码，再输入验证器生成的 6 位动态验证码。邀请链接等同于一次开户凭据，应通过私密渠道交付。

登录后打开「管理员」邀请成员或更改权限。客服可查阅用户、充提和运营记录，运营可创建配置草稿，审批员可发布配置。超级管理员可管理这三类账号并执行运营操作。主网配置仍需另一位有权限的人员发布。角色变更会撤销该成员的现有会话，邀请和权限变更会进入审计。

已有组织身份系统时，也可用 OIDC。在服务端配置组织的身份提供方、MFA ACR 和 subject 角色映射，用 `superadmin` 授权所选管理员。将回调注册为管理源下的 `/admin-api/callback`，并让身份提供方强制完成 MFA 后返回配置匹配的 `acr` 和本次认证的 `auth_time`。 [OIDC 认证请求规范](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)

主网默认关闭新的站内充值。先在 Arbitrum Sepolia 使用已具备官方资格的专用测试钱包完整充值和提现，核对来源回执、转发及实际到账。确认部署参数后，运营创建主网草稿，由另一位管理员发布。需要紧急处理时暂停新的站内充值。已提交的交易仍可追踪，提现依赖用户主钱包和协议，独立于运营配置。 [测试账户限制](https://developers.circle.com/cctp/concepts/cctp-on-hypercore#testnet-recipient-address-limitations)

#### 使用 Supabase PostgreSQL

用管理账号创建运营服务专用的 PostgreSQL 登录角色，并让该角色拥有 `sprout_ops` schema。将该 schema 保留为内部数据库结构，避免添加到项目的 Data API 暴露列表。运营服务启动时验证连接的 schema，然后初始化表结构。 [Supabase 自定义 schema 文档](https://supabase.com/docs/guides/api/using-custom-schemas)

在项目的 **Connect** 面板选择 **Session pooler**（端口 5432），服务有 IPv6 连通性时也可以选择 **Direct connection**。使用专用角色，将连接 URI 放在服务端的 `SPROUT_OPS_DATABASE_URL`，设置 `sslmode=verify-full` 并按需用 `sslrootcert` 指定 Supabase 的 CA 证书文件。同时设置 `SPROUT_OPS_DATABASE_SCHEMA=sprout_ops`。运营表会在指定 schema 初始化，旧数据库的记录需要单独迁移。 [Supabase PostgreSQL 连接文档](https://supabase.com/docs/guides/database/connecting-to-postgres)

#### 公告与站内信

运营与超级管理员可以在后台保存、预览、发布和撤下公告，也可以选择正式网或测试网，给全体已验证用户或指定钱包发站内信。公告发布和站内信发送均记录操作人，发送历史保存在独立运营库中。全体站内信面向同一网络中在发出时已验证的钱包。

交易页使用独立 Go 推送服务提供的 `/v1/push/ws?mode=mainnet` 接收公共主题变更。同一个页面只建立一条公共连接。公告使用 `announcements` 主题，交易端收到信号和断线重连时刷新列表，在右下角提醒约 6 秒，点击后请求正文。站内信复用钱包签名会话，在线正文由私有 SSE 发送，断线时通过事件游标补送，选择「查看历史」后调用分页接口。

在运营服务初始化数据库后，从 `backend/` 运行 `go run ./cmd/push`。推送服务默认监听 `127.0.0.1:8086`，可以通过 `SPROUT_PUSH_ADDR` 配置。设置 `SPROUT_PUSH_DATABASE_URL` 和 `SPROUT_PUSH_DATABASE_SCHEMA` 指向运营数据库。生产的推送数据库角色仅需对该 schema 的 `public_push_versions` 具备读取权限，并使用支持 `LISTEN` 的连接。用逗号分隔的 `SPROUT_PUSH_ORIGINS` 指定可连接的交易站源，本地默认 `http://127.0.0.1:5173`。

Vite 使用 `SPROUT_PUSH_URL` 配置独立推送目标，默认 `http://127.0.0.1:8086`。如果运营服务绑定另一个本地交易预览源，可以在 `web/.env.local` 设置 `SPROUT_DEV_ANNOUNCEMENTS_ORIGIN` 为那个预览源，让 Vite 开发页复用其公开公告列表和详情。

接入新的公共主题时，在写入公开业务数据的同一个数据库事务中调用 `publicevent.Publish(ctx, tx, mode, topic)`。前端用 `usePublicTopic(topic)` 读取对应主题的变更信号。连接就绪时返回各主题版本，更新使用 `public.changed` 帧，包含 `mode`、`topic` 和 `version`。同一主题的连续变更可以合并到最新版本，由业务接口读取最新数据。面向指定用户的数据使用独立的私有消息通道。部署时将 `/v1/push/ws` 转发到推送进程。 [代理示例](deploy/nginx.conf.example) · [PostgreSQL NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html)

</details>

<details>
<summary><strong>HyperCore 托管事件合约与出款复核</strong></summary>

### HyperCore 托管事件合约

托管事件合约和模拟事件合约使用独立的 PostgreSQL schema、账户、规则、订单和价格采集状态。永续交易继续走现有 Hyperliquid 集成。在资金页，用户用本人主钱包签署 HyperCore 现货 USDC 转账，到账后从平台资金划入事件账户。提取时先划回平台资金，申请金额冻结，原路转回本人 HyperCore 现货账户。

默认关闭托管事件入口。仅在明确配置试运行后，为交易和运营服务配置相同的以下变量。首次启用应使用测试网，并让交易端的 `DEX_MODE` 匹配。

| 环境变量 | 值 |
| --- | --- |
| `SPROUT_REAL_EVENTS` | `true` |
| `SPROUT_REAL_EVENTS_DATABASE_SCHEMA` | 预先创建的专用 schema，例如 `sprout_event_custody_test` |
| `SPROUT_REAL_EVENTS_NETWORK` | `testnet` 或 `mainnet` |
| `SPROUT_REAL_EVENTS_CUSTODY` | 专用 HyperCore 现货托管钱包，首次启动时余额为零 |
| `SPROUT_REAL_EVENTS_TREASURY` | 独立的赔付储备拨款钱包 |
| `SPROUT_REAL_EVENTS_TOKEN` | 从对应网络的官方 `spotMeta` 验证后配置的 `USDC:0x…` |
| `SPROUT_REAL_EVENTS_MAX_TRANSFER` | 单次充值、下单本金、提现金额上限，单位 USDC |
| `SPROUT_REAL_EVENTS_MAX_CUSTODY` | 新充值和新单使用的托管总额度上限，单位 USDC |

首次建账时固化这些参数。测试网和主网各使用独立的 schema、钱包与参数。后台验证官方原生 USDC 元数据，再比对托管钱包流水和现货余额。资金页的签名充值按请求 nonce、账户地址、币种和金额匹配。页面允许在创建请求后 15 分钟内发起签名，已提交的转账即使稍晚到账，也按原请求入账。开发预览中的收益卡直接充值按充值单匹配。协议哈希用于防止同一笔流水重复入账。未匹配的收款进入待认领余额，由运营人工核查。金额精确到 6 位小数，自动入账支持免手续费的原生 USDC 现货转账。已有持仓在对账异常时继续按原规则结算，对账恢复前暂停新单和出款复核，并隐藏已复核的出款指令。

可用赔付储备从零开始。用设定的拨款钱包发送 USDC 到托管钱包，等后台的储备金额和对账状态更新。再进入「托管事件合约 → 交易规则」发布开放新单。接受订单时同时冻结用户本金和最高净赔付。开单前确认独立签名权限、运营限额、对账异常处理和适用合规要求。

#### 出款

1. 运营人员初审，另一位审批员复核。复核绑定原钱包、金额、币种、网络和 nonce。审批员从后台复制该笔出款 JSON 给独立签名环境。
2. 在独立环境核对后台审批记录。用独立配置的网络、托管钱包、原生 USDC 标识和出款限额准备 EIP-712 文件。以下命令在 `web` 目录执行，依赖使用应用锁文件安装。

   ```sh
   node scripts/event-cash-signer.mjs typed-data manifest.json > typed-data.json
   ```

3. 用指定托管钱包在钱包工具或签名设备签署 `typed-data.json`，将 65 字节十六进制签名保存为 `signature.txt`。独立环境验证签名和配置，并提交同一个 nonce。

   ```sh
   node scripts/event-cash-signer.mjs submit manifest.json signature.txt
   ```

4. 后台根据托管钱包的规范流水确认实际到账。交易接口应答表示接单，最终状态以账本为准。超时或结果不明确时保持冻结，核查同一 nonce。工具只允许在复核后一小时内签署或提交。已复核的请求需要核清链上结果后人工处置，避免换 nonce 重复付款。托管私钥由独立环境管理。

</details>

<details>
<summary><strong>平台币申购与收益卡规则 · 开发预览</strong></summary>

### 平台币锁仓申购

交易端「现货申购」位于 `/spot`。用户可从此页给平台资金账户充值原生 USDC，选择期限并用主钱包签名确认申购。成交时一次扣款，按该版本的单价计算买入枚数，再按该档奖励比例计算额外枚数，两步均向下取至 6 位小数。两部分一同锁仓，到期由交易服务自动解锁至站内现货账户。个人中心「现货账户」可查看锁仓、可用持仓、解锁日和按最新平台申购报价计算的参考市值。

产品沿用 HyperCore 托管配置和对账状态，主网和测试网各自发布。首次初始化时申购关闭，默认最低 100 USDC、30 天、奖励 0%，申购价留空。运营在「现货申购」填入币种、价格及期限奖励后，打开「开放新申购」并发布。首笔成交后币种代号锁定。后续改价、调奖励或暂停申购时，已成交订单按原规则到期。当前平台币仅支持站内持仓，现货卖出和链上提币需要独立的交易或转出通道。

#### 15 天收益卡

在 `/spot#mining-card`，余额不足时可以直接充值。已登录的用户先登记充值金额，再从本人钱包的 HyperCore 现货账户，按页面显示的网络、收款地址和金额发送原生 USDC。转账在转出端确认。平台根据实际到账流水更新可用余额。交易所共用出款地址及其他网络的转账不支持自动入账。

余额充足后，用户核对开卡费与 15 天总产量，点击确认即可从平台余额购卡。充值和购卡分别确认，购卡无需再次签名。每个钱包同一时间可有一张生效卡。购卡费一次扣除，到期只发放该卡产出的站内平台币。满 24 小时累计第一天产量，满 15 个完整日后，全部产出自动计入现货可用余额。到期后可以再次购卡。

10 USDC 卡日产 0.5 枚，15 天合计 7.5 枚；1000 USDC 卡日产 10 枚，15 天合计 150 枚。其他金额按同一直线计算。日产量等于 `0.5 + (购卡金额 − 10) × 9.5 / 990` 枚，向下保留 6 位小数。购卡金额从 10 USDC 起，受托管单笔限额约束。

运营在「现货申购」的「开放收益卡购卡」单独控制新卡销售。平台报价适用于新现货申购和持仓参考估值。每张卡按购买时确认的日产量履行，调价和暂停开卡均保留已生效卡的产出。平台币当前仅用于站内持仓。

</details>

<details>
<summary><strong>代理归因、佣金与预算 · 含开发预览功能</strong></summary>

### 事件合约代理中心

代理系统由 `partners-web/` 提供，运行在独立域名。外部代理打开 `/`，用钱包签名进入代理中心，查看自己的推广团队和佣金。通过推广链接来的用户验证钱包并确认归因后，可跳转至交易站。内部渠道运营打开 `/manage/`，使用运营账号、密码和动态验证码登录。超级管理员可进入，其他本地运营和审批员需加入 `SPROUT_PARTNERS_STAFF_SUBJECTS`。运营可读，审批员可以审核申请和管理预算。代理钱包和渠道运营会话分别校验。

代理提交申请时可以填写上级邀请码。审核通过后可复制用户推广链接和下级申请链接。三级代理可以推广用户。推广用户在第一笔订单请求提交前确认归因，绑定一次，计佣资格从确认起维持 90 天。代理的自有账户、仅邀请下级、充值、输单、退款和 60 分钟订单的佣金为零。

已绑定的用户可在代理中心查看绑定的推广码、起止时间和到期状态。代理可按订单翻页查看佣金，已入账记录列出资金流水号和入账时间，可与交易站的资金流水核对。渠道运营可用完整钱包地址、推广码或代理编号精确查找代理，按申请状态筛选，并打开指定代理的佣金明细。

| 入口 | 日常操作 |
| --- | --- |
| 代理中心 `/` | 推广用户可通过链接或手动输入推广码完成绑定。代理申请人可提交代理名称、推广渠道和可选上级码。被拒后可查看反馈，补充资料并沿用原上级重新申请。 |
| 推广概览与我的团队 | 复制推广链接或下级申请链接，查看三级分布。启用中的代理可以分页查看直属用户的脱敏钱包、归因期限和直属代理的审核状态。 |
| 推广业绩与佣金明细 | 选择北京时间截止日，查看或导出 7、30、90 天的日报。用订单编号和入账状态查佣金，再到交易站个人中心用流水号核对。暂停期间可继续查看历史业绩和佣金。 |
| 渠道运营 `/manage/` | 从待审核队列打开申请资料和处理记录。审批员可通过、拒绝、暂停和恢复代理。新版表单对拒绝或暂停要求填写反馈，申请人可以看到。运营角色可查询全渠道业绩、名单和明细。 |
| 运营总览与审核记录 | 查看各状态代理数、累计绑定客户和待入账佣金。从最近记录打开申请，也可按代理和处理动作查找历史反馈。 |
| 客户归属与佣金流水 | 按客户钱包、归属代理和归因状态查询绑定。按订单、收益代理和流水状态核对各级分佣、额度归属日及资金流水号。 |
| 预算与规则 | 查看可用预算、预留额、当日额度占用和累计支出。审批员可调整限额、开关计佣和拨入模拟预算。 |

日报的“新增直属绑定”按绑定日统计，全渠道报表汇总所有直属绑定。“计佣赢单”按结算计提日统计，单笔订单向三级代理分佣时，全渠道赢单数计一次，计提金额累加三级佣金。“实际入账”按代理资金流水生成日统计。导出的 CSV 包含所选周期的每一天。

服务启动时会为已有代理补齐资料和版本字段，并用原申请时间及当前账本已有的审批日志恢复处理记录。升级后的申请快照、审批反馈和状态变更在同一数据库事务内保存。新界面提交审核时带上读取到的版本，过期页面需要重新读取申请。

| 推广关系 | 占有效赢单基础净盈利 |
| --- | ---: |
| 用户的直属代理 | 0.60% |
| 直属代理的上级 | 0.30% |
| 再上一级代理 | 0.10% |

可计佣订单是归因期内、短于 60 分钟并正常结算的赢单。接单时锁定启用的代理链和各级金额，佣金总额最高为基础盈利的 1%。遇到暂停的代理节点，从该节点起停止向上计提。每被邀请钱包默认每天最多 1 USDC，全站默认每天最多 50 USDC。以北京时间合约到期日占用额度，剩余额度不足时按各层级应得份额比例预留。正式赢单在北京时间次日零点后转入各级代理的资金账户，退款和亏单释放预留额。关闭活动或暂停代理只影响后续新单。充值、佣金计提和入账使用同一套复式分录，并且可以按订单查到入账记录。

按比例分配剩余额度时，先将各级金额向下取整到 0.000001 USDC，再按各级小数余数从大到小分配尾差。余数相同时，优先分给离该用户更近的代理。

模拟、托管测试网和托管主网使用各自的账本。若部署同时开启模拟和托管，外部入口使用托管网络。模拟站可以在运营后台补充模拟推广预算并试跑。实盘按以下顺序启用：

1. 代理与交易服务配置相同的 `SPROUT_PARTNER_TREASURY`，使用与托管地址、基础赔付拨款钱包都不同的 HyperCore 钱包。首个设置的地址固定在该托管账本。
2. 在渠道运营端确认网络、推广钱包（转出）和托管钱包（转入）。从推广钱包向托管钱包拨入该 HyperCore 网络的原生 USDC，待渠道运营端显示可用推广预算。
3. 在渠道运营端审核代理，并设置全站与单钱包限额。确认目标市场允许相应推广与渠道报酬安排后，由审批员启用计佣。代理提取已入账佣金时走托管账户的提现申请及复核。

若同时试点用户赢单返奖，建议运营侧为全站 200 USDC 总营销预算分配代理 50 USDC、用户 150 USDC。两类活动的拨款、支出和增量收益可以分别核算。代理后的平台收益等于现有事件合约损益扣除代理佣金、其他奖励和实际成本。

</details>

<details>
<summary><strong>可选的模拟模式与模拟事件合约</strong></summary>

### 模拟模式

用 `DEX_MODE=demo go run ./cmd/gateway` 启动网关并刷新页面。模拟账户有 10,000 模拟 USDC，点击「启动模拟交易」可体验限价挂撤、市价成交和只减仓平仓。模拟账户在重载页面时重置。

### 模拟事件合约

在交易站的「事件合约」里签名验证当前网络的钱包，领取一次 10,000 模拟 USDC，再从模拟资金账户划转到事件合约账户。同一钱包地址在主网和测试网共用模拟事件余额和订单记录。BTC 和 ETH 的分时、K 线及结算使用同一套 Hyperliquid 主网预言机采样。买涨、买跌的净赔付率可分别配置，入场价、期限和所选方向的赔付率随订单锁定。到期按价格方向结算，同价或行情证据不足时退还本金。所有事件余额均为不可兑换的模拟 USDC。

本地在运营服务环境设置 `SPROUT_EVENTS_SIMULATION=true`，交易网关可选择 `DEX_MODE=mainnet` 或 `DEX_MODE=testnet`。Render Blueprint 默认使用主网永续交易，并在交易站和管理站开启模拟事件合约。行情采集及结算由交易服务运行，管理站负责配置和核查。暂停新单可在管理站发布规则时关闭「开放新单」，已受理订单会继续结算。

钱包会话下的 `/v1/events/` 私有接口需要 `X-Sprout-Wallet` 与当前会话钱包一致。模拟充值、划转和下单接受 `Idempotency-Key`。网络结果未确认时，用原请求参数和同一个键重试。管理接口沿用后台会话和 CSRF 校验。

</details>

<details>
<summary><strong>测试、构建与行情压测</strong></summary>

### 验证

```sh
# 在 backend/ 下
go test -race ./...
GOMAXPROCS=2 GOMEMLIMIT=2GiB go run ./cmd/bench

# 在 web/ 下
pnpm test
pnpm build
```

压测默认将每秒 10 条盘口快照发给 1,000 个连接，持续 60 秒。输出到达客户端的 P50、P95、P99 和交付率。测试网验收使用有测试余额的钱包完成限价单挂撤、IOC 开仓和只减仓平仓，核对成交记录和持仓。主网与测试网页面底部显示当前钱包会话最多 100 笔签名到回执的 P50 和 P95。

本机 macOS arm64 复测设置 `GOMAXPROCS=2` 和 `GOMEMLIMIT=2GiB`，共交付 600,000 / 600,000 条快照。P50 为 9.15 ms，P95 为 22.00 ms，P99 为 63.13 ms。该测量使用本机回环连接。

</details>
