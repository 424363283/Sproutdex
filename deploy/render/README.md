# 在 Render 发布 Sprout

项目根目录的 `render.yaml` 创建三个 Free Web Service 和一个 Free PostgreSQL 实例。交易站运行 React、行情网关、交易端运营 API 和公告推送，默认使用 Hyperliquid 主网永续交易和模拟事件合约。管理站运行总后台。`sprout-partners` 提供独立代理中心和渠道运营入口。三个服务共用数据库，各自使用独立的 `onrender.com` HTTPS 地址。数据库免费期限为 30 天。 [Render 免费计划](https://render.com/docs/free)

## 连接私有仓库

确认项目使用的 TradingView Trading Platform 授权覆盖这次预览。在项目根目录执行以下命令。通过 `git status` 检查提交列表，数据库连接信息和管理员密钥保存在对应平台的环境变量中。 [TradingView 授权说明](https://www.tradingview.com/free-charting-libraries/)

```sh
git init -b main
git add .
git status --short
git commit -m "Prepare Sprout testnet preview"
gh repo create sprout-perps-mvp --private --source=. --remote=origin --push
```

如果 GitHub CLI 尚未登录，先运行 `gh auth login`。也可以用已有的私有仓库，只要 `render.yaml` 在要部署的分支根目录。

## 部署 Blueprint

1. 在 Render Dashboard 选择 **New → Blueprint**，连接私有仓库，选择 `main` 分支，使用默认文件路径 `render.yaml`。
2. 在终端运行 `openssl rand -hex 32`，把结果填进管理站和代理站的 `SPROUT_OPS_AUTH_KEY`，并存入密码管理器。代理站的 `SPROUT_PARTNERS_TRADE_ORIGIN` 填实际交易站 HTTPS 源。数据库连接和内部令牌由 Blueprint 配置。
3. 核对三个服务和数据库都是 **Free**，然后点击 **Deploy Blueprint**。部署完成后，从服务详情页复制各站实际分配的 URL。交易站访问 `/readyz` 可检查行情是否就绪，代理站访问 `/healthz` 可检查服务与数据库。

[Render Blueprint 设置说明](https://render.com/docs/infrastructure-as-code)

## 开通首位管理员

在 Render 的 `sprout-perps-mvp` 数据库页面临时允许你当前的公网 IP，并复制 **External Database URL**。在本机的项目根目录运行下面的命令。数据库连接串和管理员密钥在输入时隐藏。

```sh
bash -c '
  set -e
  read -r -p "输入管理站 HTTPS 地址 " SPROUT_OPS_ADMIN_ORIGIN
  read -r -s -p "输入 External Database URL " SPROUT_OPS_DATABASE_URL
  printf "\n"
  read -r -s -p "输入部署时保存的管理员密钥 " SPROUT_OPS_AUTH_KEY
  printf "\n"
  export SPROUT_OPS_ADMIN_ORIGIN SPROUT_OPS_DATABASE_URL SPROUT_OPS_AUTH_KEY
  cd backend
  PGSSLMODE=verify-full go run ./cmd/ops bootstrap-admin sprout-admin
'
```

在私密终端中打开命令输出的 30 分钟一次性邀请链接，设置后台密码并绑定验证器。恢复数据库的外部访问规则为空，Render 服务会继续使用同地区内部连接。 [Render PostgreSQL 连接说明](https://render.com/docs/postgresql-creating-connecting)

## 开通渠道运营

外部代理访问代理站 `/`。内部渠道运营访问同站 `/manage/`。本地超级管理员可直接登录。为其他员工开通时，先通过总后台开通本地运营或审批员账号，然后将获授权账号的 `local:…` 标识逗号分隔填入代理服务的 `SPROUT_PARTNERS_STAFF_SUBJECTS`。运营角色可查看名单和预算，审批员可审核和管理。实盘使用与交易站一致的事件合约网络、数据库 schema 和推广拨款地址。

## 试用前验证

用桌面浏览器打开交易站，确认永续交易显示「主网」，验证行情更新和钱包连接。打开「事件合约」，确认页面标注模拟 USDC，验证签名后可读取对应钱包的模拟资金和订单。管理后台的公告和站内信应选择与交易站一致的网络。需要演示永续成交时，在独立的测试部署中设置 `DEX_MODE=testnet` 并使用已有测试余额的钱包。

## 开通主网站内充值

交易站负责报价，交易站和管理站同步链上记录。Render 启动脚本为两个服务提供以下公开只读 RPC，环境变量可指定专用地址。 [Arbitrum RPC](https://docs.arbitrum.io/chain-info) · [HyperEVM RPC](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm)

```dotenv
SPROUT_ARBITRUM_RPC_URL=https://arb1.arbitrum.io/rpc
SPROUT_HYPEREVM_RPC_URL=https://rpc.hyperliquid.xyz/evm
```

Blueprint 为交易站配置 `SPROUT_DEPOSIT_READY=true` 和 `SPROUT_MAINNET_PUBLIC_DEPOSITS=true`。手动创建的服务可在交易站环境变量中配置相同的值。灰度部署可关闭公开模式，并用逗号分隔的钱包地址配置 `SPROUT_MAINNET_PILOT_WALLETS`。 [Render 环境变量设置](https://render.com/docs/configure-environment-variables)

发布已打开「站内充值」的主网运营配置后，交易站的 `/v1/trading-config` 会显示 `funding.depositEnabled=true`。用户可在 Sprout 输入金额，核对 Arbitrum One、原生 USDC、到账钱包和费用，随后在钱包确认。充提进度根据链上证据更新。 [Circle 充值流程](https://developers.circle.com/cctp/howtos/transfer-usdc-from-arbitrum-to-hypercore)
