# Sprout Perps

Sprout Perps 是一个链上永续交易终端。React 前端负责钱包授权、订单签名和账户状态。Go 网关负责市场元数据、订单簿、近期成交、标记价格和 K 线。主网订单由浏览器直接提交给 HyperCore。Sprout 服务费默认关闭。

## 启动

需要 Go 1.24+、Node.js 22.12+ 和 pnpm 11/12。

在项目根目录打开两个终端。

```sh
cd backend
go run ./cmd/gateway
```

```sh
cd web
pnpm install
pnpm dev
```

打开 http://127.0.0.1:5173 。页面默认显示「主网」。也可通过 `DEX_MODE=mainnet` 明确指定主网。

## 钱包与网络

点击「连接钱包」后，从 Wagmi 检测到的浏览器钱包中选择。列表固定显示 MetaMask、Trust Wallet、Rainbow、OKX Wallet、Bitget Wallet，已检测到的钱包排在前面，其余钱包提供官方安装入口。在下单面板选择「授权交易」可授权当前网络的 API 钱包。主网交易使用真实资金。 [Hyperliquid 交易接口](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint)

可用以下命令明确指定测试网模式。

```sh
cd backend
DEX_MODE=testnet go run ./cmd/gateway
```

测试网水龙头要求同一地址已在 Hyperliquid 主网入金。 [官方测试币文档](https://hyperliquid.gitbook.io/hyperliquid-docs/onboarding/testnet-faucet)

会话签名密钥保存在当前页面内存中。重新授权会替换当前网络同名的 Sprout API Wallet。断开连接会清除本地密钥。待确认订单按网络与地址分别保存，刷新后继续在原网络对账。

## Sprout 服务费

网关启动时显式设置 `SPROUT_BUILDER_ADDRESS` 和 `SPROUT_BUILDER_FEE_TENTH_BPS=10`，对应按实际成交额收取 0.01%。两个变量均未设置时免收 Sprout 服务费。测试网使用该环境独立的收款地址，模拟模式始终免收 Sprout 服务费。先部署包含交易配置接口的网关，再发布前端。主网开启前在测试网验证授权、成交与收款，并确认收款账户使用标准模式且至少有 100 USDC 合约权益。 [官方收费规则](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes)

用户用主钱包确认服务费上限后可提交收费订单。尚未授权时允许撤单和免收 Sprout 服务费的只减仓单。关闭服务费时清空两个变量并重启网关。配置刷新后，新订单按新配置签名。现有委托的收费参数以原始委托为准。

预测市场卖出成交复用主网公布的 Sprout 收款地址、费率和钱包授权。买入份额以及暂时无法读取服务费配置时提交的预测订单，Sprout 服务费为 0%。

## 模拟模式

用 `DEX_MODE=demo go run ./cmd/gateway` 启动网关并刷新页面。模拟账户有 10,000 模拟 USDC，点击「启动模拟交易」可体验限价挂撤、市价成交和只减仓平仓。模拟账户在重载页面时重置。

## 模拟事件合约

在交易站的「事件合约」里签名验证当前网络的钱包，领取一次 10,000 模拟 USDC，再从模拟资金账户划转到事件合约账户。同一钱包地址在主网和测试网共用模拟事件余额和订单记录。BTC 和 ETH 的分时、K 线及结算使用同一套 Hyperliquid 主网预言机采样。买涨、买跌的净赔付率可分别配置，入场价、期限和所选方向的赔付率随订单锁定。到期按价格方向结算，同价或行情证据不足时退还本金。所有事件余额均为不可兑换的模拟 USDC。

本地在运营服务环境设置 `SPROUT_EVENTS_SIMULATION=true`，交易网关可选择 `DEX_MODE=mainnet` 或 `DEX_MODE=testnet`。Render Blueprint 默认使用主网永续交易，并在交易站和管理站开启模拟事件合约。行情采集及结算由交易服务运行，管理站负责配置和核查。暂停新单可在管理站发布规则时关闭「开放新单」，已受理订单会继续结算。

钱包会话下的 `/v1/events/` 私有接口需要 `X-Sprout-Wallet` 与当前会话钱包一致。模拟充值、划转和下单接受 `Idempotency-Key`。网络结果未确认时，用原请求参数和同一个键重试。管理接口沿用后台会话和 CSRF 校验。

## 站内保证金与运营后台

资金路径采用 Circle CCTP。用户主钱包自己签署原生 USDC 的金额授权、充值交易和提现请求。充值目的地是同一地址的链上交易账户，提现返回同一地址的 Arbitrum 钱包。运营服务只同步证据和状态，账户的可用保证金仍读取交易协议。Sprout 托管资金账户和现货账户保持待开通。 [Circle 资金模型](https://developers.circle.com/cctp/concepts/cctp-on-hypercore) · [官方合约地址](https://developers.circle.com/cctp/references/hypercore-contract-addresses)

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

生产使用独立管理域名和私有入口，网关通过内部令牌读取已发布的配置。交易域只转发钱包会话及自助充提记录路由到运营服务，配置读取、行情和资金报价仍使用网关。 [站点路由示例](deploy/nginx.conf.example)

### 首次管理员登录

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

### 使用 Supabase PostgreSQL

用管理账号创建运营服务专用的 PostgreSQL 登录角色，并让该角色拥有 `sprout_ops` schema。将该 schema 保留为内部数据库结构，避免添加到项目的 Data API 暴露列表。运营服务启动时验证连接的 schema，然后初始化表结构。 [Supabase 自定义 schema 文档](https://supabase.com/docs/guides/api/using-custom-schemas)

在项目的 **Connect** 面板选择 **Session pooler**（端口 5432），服务有 IPv6 连通性时也可以选择 **Direct connection**。使用专用角色，将连接 URI 放在服务端的 `SPROUT_OPS_DATABASE_URL`，设置 `sslmode=verify-full` 并按需用 `sslrootcert` 指定 Supabase 的 CA 证书文件。同时设置 `SPROUT_OPS_DATABASE_SCHEMA=sprout_ops`。运营表会在指定 schema 初始化，旧数据库的记录需要单独迁移。 [Supabase PostgreSQL 连接文档](https://supabase.com/docs/guides/database/connecting-to-postgres)

### 公告与站内信

运营与超级管理员可以在后台保存、预览、发布和撤下公告，也可以选择正式网或测试网，给全体已验证用户或指定钱包发站内信。公告发布和站内信发送均记录操作人，发送历史保存在独立运营库中。全体站内信面向同一网络中在发出时已验证的钱包。

交易页使用独立 Go 推送服务提供的 `/v1/push/ws?mode=mainnet` 接收公共主题变更。同一个页面只建立一条公共连接。公告使用 `announcements` 主题，交易端收到信号和断线重连时刷新列表，在右下角提醒约 6 秒，点击后请求正文。站内信复用钱包签名会话，在线正文由私有 SSE 发送，断线时通过事件游标补送，选择「查看历史」后调用分页接口。

在运营服务初始化数据库后，从 `backend/` 运行 `go run ./cmd/push`。推送服务默认监听 `127.0.0.1:8086`，可以通过 `SPROUT_PUSH_ADDR` 配置。设置 `SPROUT_PUSH_DATABASE_URL` 和 `SPROUT_PUSH_DATABASE_SCHEMA` 指向运营数据库。生产的推送数据库角色仅需对该 schema 的 `public_push_versions` 具备读取权限，并使用支持 `LISTEN` 的连接。用逗号分隔的 `SPROUT_PUSH_ORIGINS` 指定可连接的交易站源，本地默认 `http://127.0.0.1:5173`。

Vite 使用 `SPROUT_PUSH_URL` 配置独立推送目标，默认 `http://127.0.0.1:8086`。如果运营服务绑定另一个本地交易预览源，可以在 `web/.env.local` 设置 `SPROUT_DEV_ANNOUNCEMENTS_ORIGIN` 为那个预览源，让 Vite 开发页复用其公开公告列表和详情。

接入新的公共主题时，在写入公开业务数据的同一个数据库事务中调用 `publicevent.Publish(ctx, tx, mode, topic)`。前端用 `usePublicTopic(topic)` 读取对应主题的变更信号。连接就绪时返回各主题版本，更新使用 `public.changed` 帧，包含 `mode`、`topic` 和 `version`。同一主题的连续变更可以合并到最新版本，由业务接口读取最新数据。面向指定用户的数据使用独立的私有消息通道。部署时将 `/v1/push/ws` 转发到推送进程。 [代理示例](deploy/nginx.conf.example) · [PostgreSQL NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html)

## TradingView 图表

终端使用 `web/public/charting_library` 里的 TradingView Trading Platform 30.1.0。图表支持当前网络中未下架的原生和 HIP-3 永续合约，并通过 Go 网关获取 1 分钟、5 分钟、15 分钟、1 小时、4 小时和日线的历史及实时 K 线。图表保留周期切换、绘图工具和指标。构建时将本地 TradingView 资源和图表样式复制到 `web/dist/`。

终端和图表使用项目内的 Maple Mono 可变 WOFF2 字体，中文由系统字体渲染。SIL OFL 1.1 许可证随生产构建分发。 [Maple Mono v7.9](https://github.com/subframe7536/maple-font/releases/tag/v7.9)

## 前端界面

合约选择器展示 Hyperliquid 原生永续和已核实标的的美股永续。美股按完整合约名称匹配，名单见 [market-sections.ts](web/src/market-sections.ts)。每栏支持搜索和成交额排序，报价币有多种时显示报价筛选。使用 TanStack Virtual 按需渲染列表。 [TanStack Virtual](https://tanstack.com/virtual/latest)

常用币种图标随前端构建分发，其余市场使用占位图标。

钱包图标使用 RainbowKit 的图标资源，许可证随生产构建分发。 [RainbowKit 图标](https://github.com/rainbow-me/rainbowkit/tree/03360ee924cfa6af13ff1d623b356bf5a170348e/packages/rainbowkit/src/wallets/walletConnectors)

交易终端使用 Ant Design 6.7.1 的简体中文配置、暗色主题和紧凑尺寸。合约选择器、钱包弹窗、委托表单、杠杆弹窗及账户表格使用 Ant Design 组件。账户表格和杠杆弹窗按需加载。 [Ant Design 组件总览](https://ant.design/components/overview-cn/)

交易页使用绿色主题，主交易面板间距和导航下方留白为 2px。面板、下拉框和菜单圆角为 8px，菜单选项圆角为 4px。盘口根据可用高度选择默认档位，切到更深的档位时可按整行滚动。

交易工作区使用 React Grid Layout。拖动面板标题可移动图表、盘口和下单区，拖边可调整大小。各屏幕尺寸的布局分别保存在当前浏览器。聚焦面板拖动图标后，方向键移动，Shift 加方向键缩放，按 Enter 或双击恢复当前尺寸的默认布局。 [React Grid Layout](https://github.com/react-grid-layout/react-grid-layout)

账户权益使用 Dissolve NumberTicker。系统启用减少动态效果时，权益以静态数字显示，Ant Design 控件即时切换。Dissolve 的许可证随生产构建分发。 [Dissolve Web 源码](https://github.com/rs-4/dissolve/tree/06eddec11725e5874eafce69e97d10cca0f7f882/registry/web)

界面的入场、弹窗和订单反馈使用 Animate.css。生产构建只打包所用的 `fadeIn`、`bounceIn`、`headShake`。最新成交价的涨跌提示作用于数字底色，盘口和成交行随行情直接更新。自定义动效遵循系统的减少动态效果设置。 [Animate.css](https://animate.style/)

## 行情 API 与部署

在 Render 发布钱包、公告和站内信预览时，使用项目根目录的 Blueprint。 [Render 测试网部署说明](deploy/render/README.md)

Go 网关定期同步所选 Hyperliquid 网络的永续目录，保留原生及 HIP-3 合约的上游资产 ID、报价币和保证金约束。列表行情来自聚合永续行情流，网关共享并压缩行情快照，盘口、逐笔成交和 K 线按需订阅。持仓和委托汇总各市场，账户权益显示所选交易场的余额。 [Hyperliquid 永续元数据](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals)

| 接口 | 用途 |
| --- | --- |
| `GET /v1/markets` | 网关模式、完整永续目录、合约 ID、报价币和交易约束 |
| `GET /v1/trading-config` | 网关模式、公开收款地址和服务费率 |
| `GET /v1/market-summaries` | 已启用合约的最近成交与行情快照，用于合约选择器 |
| `GET /v1/markets/BTC/candles?interval=5m` | 对应周期最近 300 根 K 线。默认 `1m`，可选 `5m`、`15m`、`1h`、`4h`、`1d` |
| `GET /v1/markets/BTC/book` | 盘口缺档时按需补取完整深度快照。传入 `nSigFigs` 可获取聚合盘口 |
| `GET /v1/ws?symbol=BTC&mode=mainnet` | 实时盘口快照、市场指标、成交与 K 线 |
| `GET /healthz`、`GET /readyz` | 进程存活，或上游元数据与至少一个盘口已就绪 |
| `GET /metrics` | 订阅连接数、行情年龄、重连、慢客户端及写入延迟 |

WebSocket 使用 `{type, symbol, ts, data}` 消息。 `status` 帧的 `data.stale` 表示可交易报价是否过期。 `book` 帧提供最多各 20 档。主网的 `fastBook` 帧即时补充未聚合盘口的近档，深档来自最近一次完整快照。市价保护使用最新的原始快照。价格、数量及资金费率使用原始十进制字符串。 `candle` 帧的 `data.i` 为 K 线周期。

运行 `go build -o bin/vector-gateway ./cmd/gateway` 构建 Go 服务，运行 `pnpm build` 生成前端 `web/dist/`。部署时在同一 HTTPS 域名上托管静态文件并将 `/v1/` 代理到独立 Go 服务。代理需要保留原始 Host，并支持 WebSocket Upgrade。可参考 [Nginx 配置](deploy/nginx.conf.example)。 `DEX_ADDR` 默认监听 `127.0.0.1:8080`，Vite 本地代理可通过 `DEX_GATEWAY` 更换目标。

## 验证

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

## HyperCore 托管事件合约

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

首次建账时固化这些参数。测试网和主网各使用独立的 schema、钱包与参数。后台验证官方原生 USDC 元数据，再比对托管钱包流水和现货余额。充值按签署请求的 nonce、账户地址、币种、金额和协议哈希入账。页面允许在创建请求后 15 分钟内发起签名。已经提交的转账即使稍晚到账，也按对应的签名请求记入原钱包。同路由无法对应请求的收款进入待认领余额，由运营人工核查。金额精确到 6 位小数，V1 自动处理免手续费的原生 USDC 现货转账。已有持仓在对账异常时继续按原规则结算，对账恢复前暂停新单和出款复核，并隐藏已复核的出款指令。

可用赔付储备从零开始。用设定的拨款钱包发送 USDC 到托管钱包，等后台的储备金额和对账状态更新。再进入「托管事件合约 → 交易规则」发布开放新单。接受订单时同时冻结用户本金和最高净赔付。开单前确认独立签名权限、运营限额、对账异常处理和适用合规要求。

### 出款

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

## 事件合约代理中心

代理系统由 `partners-web/` 提供，运行在独立域名。外部代理打开 `/`，用钱包签名进入代理中心，查看自己的推广团队和佣金。通过推广链接来的用户验证钱包并确认归因后，可跳转至交易站。内部渠道运营打开 `/manage/`，使用运营账号、密码和动态验证码登录。超级管理员可进入，其他本地运营和审批员需加入 `SPROUT_PARTNERS_STAFF_SUBJECTS`。运营可读，审批员可以审核申请和管理预算。代理钱包和渠道运营会话分别校验。

代理提交申请时可以填写上级邀请码。审核通过后可复制用户推广链接和下级申请链接。三级代理可以推广用户。推广用户在第一笔订单请求提交前确认归因，绑定一次，计佣资格从确认起维持 90 天。代理的自有账户、仅邀请下级、充值、输单、退款和 60 分钟订单的佣金为零。

| 推广关系 | 占有效赢单基础净盈利 |
| --- | ---: |
| 用户的直属代理 | 0.60% |
| 直属代理的上级 | 0.30% |
| 再上一级代理 | 0.10% |

可计佣订单是归因期内、短于 60 分钟并正常结算的赢单。接单时锁定启用的代理链和各级金额，佣金总额最高为基础盈利的 1%。遇到暂停的代理节点，从该节点起停止向上计提。每被邀请钱包默认每天最多 1 USDC，全站默认每天最多 50 USDC。以北京时间合约到期日占用额度，剩余额度不足时按各层级应得份额比例预留。正式赢单在北京时间次日零点后转入各级代理的资金账户，退款和亏单释放预留额。关闭活动或暂停代理只影响后续新单。充值、佣金计提和入账使用同一套复式分录，并且可以按订单查到入账记录。

模拟、托管测试网和托管主网使用各自的账本。若部署同时开启模拟和托管，外部入口使用托管网络。模拟站可以在运营后台补充模拟推广预算并试跑。实盘按以下顺序启用：

1. 代理与交易服务配置相同的 `SPROUT_PARTNER_TREASURY`，使用与托管地址、基础赔付拨款钱包都不同的 HyperCore 钱包。首个设置的地址固定在该托管账本。
2. 从该钱包向托管钱包拨入对应网络的原生 USDC，待渠道运营端显示可用推广预算。
3. 在渠道运营端审核代理，并设置全站与单钱包限额。确认目标市场允许相应推广与渠道报酬安排后，由审批员启用计佣。代理提取已入账佣金时走托管账户的提现申请及复核。

若同时试点用户赢单返奖，建议运营侧为全站 200 USDC 总营销预算分配代理 50 USDC、用户 150 USDC。两类活动的拨款、支出和增量收益可以分别核算。代理后的平台收益等于现有事件合约损益扣除代理佣金、其他奖励和实际成本。
