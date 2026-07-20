# Steam Price Watch

本地 Steam 游戏价格监控网页。

## 运行

```powershell
npm ci
npm start
```

打开 `http://localhost:5178`。

要求 Node.js 20+。

## 功能

- 按游戏名、Steam AppID 或 Steam 商店链接搜索并添加关注。
- 中文别名和相似词智能识别，例如“老头环”“大表哥”“给他爱”“巫师3”。
- 拉取 Steam 当前价格、折扣和商店链接。
- 保存从添加关注后开始的本地价格历史和本地最低价时间。
- 配置 IsThereAnyDeal API key 后展示发售至今的 Steam 历史价格图、逐个价格时间点、历史最低价、最近促销价、最低促销价和最大折扣。
- 设置目标价，降价、到价、本地低价刷新时生成提醒。
- 页面开启浏览器通知后，页面打开时会弹出提醒。
- 可选接入 IsThereAnyDeal API key，查询 Steam 商店历史低价和发生时间。

## ITAD Key

Steam 全量历史价格、历史低价和历史促销价需要 IsThereAnyDeal API key。两种方式任选一种：

1. 在网页右上设置区填写 `ITAD Key` 并保存。
2. 启动前设置环境变量：

```powershell
$env:ITAD_API_KEY="你的 key"
npm start
```

## 数据

数据保存在 `data/store.json`。后台轮询只在 `npm start` 进程运行期间生效，默认每 30 分钟刷新一次。

没有 ITAD key 时，页面会明确标记“全量历史数据授权未配置”。本地记录只显示自添加关注后开始的采样范围，绝不作为发售至今的历史价格区间。

## 公开部署与开源

不要提交 `data/store.json`、`.env` 或 ITAD Key。仓库已提供 `.gitignore` 和 `.env.example`。

公开演示建议将 Key 仅配置为服务器环境变量，并启用只读模式：

```text
ITAD_API_KEY=你的服务端 Key
PUBLIC_READ_ONLY=true
ALLOW_BROWSER_ITAD_KEY=false
```

只读模式允许所有人查看价格、历史和预测，但不会让访客修改共享关注列表、提醒或服务端设置。当前实现使用单一 `data/store.json`，若要让每位访客保存自己的关注列表，需要额外实现账号体系和数据库。

### Docker 与公网部署

项目提供 `Dockerfile`、`railway.toml` 和 `render.yaml`。它需要一个支持长期运行 Node 服务和持久化磁盘的托管平台；GitHub Pages、Vercel 静态托管不适用，因为它们不能运行轮询和安全保存 ITAD Key。

本地 Docker 验证：

```powershell
docker build -t steam-price-watch .
docker run --rm -p 5178:5178 `
  -e ITAD_API_KEY="你的服务端 Key" `
  -e PUBLIC_READ_ONLY=true `
  -e ALLOW_BROWSER_ITAD_KEY=false `
  -v "${PWD}/data:/data" `
  steam-price-watch
```

Railway 或 Render 部署时，配置以下环境变量，并将持久化卷挂载到 `/data`：

```text
DATA_DIR=/data
ITAD_API_KEY=你的服务端 Key
PUBLIC_READ_ONLY=true
ALLOW_BROWSER_ITAD_KEY=false
```

部署健康检查使用 `/healthz`。公开实例不要提交或在浏览器中填写 ITAD Key。


## 中文搜索别名

中文别名保存在 `game-aliases.json`。如果某个常用中文名搜不到，可以补一条：

```json
{
  "appid": 1245620,
  "title": "ELDEN RING",
  "aliases": ["艾尔登法环", "老头环", "法环"],
  "search": ["elden ring"]
}
```
