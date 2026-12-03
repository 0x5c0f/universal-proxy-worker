# 🌐 Universal Mirror Proxy

基于 Cloudflare Workers 的多平台镜像加速代理，支持 Docker Hub、GHCR、GCR、Quay、npm、PyPI 和 GitHub 文件下载。无需服务器，免费计划即可运行。

## ✨ 功能特性

- **多平台支持**：一个 Worker 覆盖主流镜像源
- **子域名路由**：每个平台独立子域名，Docker 可直接配置 `registry-mirrors`，无需修改 pull 命令
- **Docker Hub 限流对抗**：多上游自动故障转移 + manifest 边缘缓存 + 可选账号提额，解决 CF 共享出口 IP 导致的 429
- **拉取统计**：基于 KV 持久化存储，首页实时展示请求量、镜像拉取排行、失败/限流统计
- **零运维**：部署在 Cloudflare 边缘网络，自动 HTTPS，全球加速
- **免费运行**：CF Workers 免费计划每日 10 万次请求，KV 1000 次写入，个人使用完全够用

## 📦 支持平台

| 平台 | 子域名 | 用途 |
|------|--------|------|
| Docker Hub | `docker.your-domain.com` | 拉取 Docker 官方及第三方镜像 |
| GitHub Container Registry | `ghcr.your-domain.com` | ghcr.io 镜像加速 |
| Google Container Registry | `gcr.your-domain.com` | gcr.io 镜像加速 |
| Google Artifact Registry | `gar.your-domain.com` | us-docker.pkg.dev 加速 |
| Quay.io | `quay.your-domain.com` | Red Hat 系镜像加速 |
| npm Registry | `npm.your-domain.com` | npm / yarn / pnpm 加速 |
| PyPI | `pypi.your-domain.com` | pip 加速 |
| GitHub 文件 | `gh.your-domain.com` | Release 附件 / 源码归档 / Raw（`/raw/` 别名）|
| GitHub Raw | `raw.your-domain.com` | raw.githubusercontent.com（纯域名替换）|

## 🚀 部署

### 前置条件

- Cloudflare 账号（免费计划即可）
- 域名托管在 Cloudflare（NS 指向 CF）
- Node.js 18+，已安装 [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)

```bash
npm install -g wrangler
wrangler login
```

### 步骤

**1. 克隆项目**

```bash
git clone https://github.com/0x5c0f/universal-proxy-worker.git
cd universal-proxy-worker
```

**2. 初始化配置文件**

```bash
cp wrangler.toml.example wrangler.toml
```

然后编辑 `wrangler.toml`，将所有 `your-domain.com` 替换为你自己的域名：

```toml
[[routes]]
pattern = "docker.your-domain.com/*"
zone_name = "your-domain.com"
# ... 其余平台同理
```

> `wrangler.toml` 已在 `.gitignore` 中排除，真实配置不会被提交。

**3. 创建 KV namespace（统计存储）**

```bash
wrangler kv namespace create MIRROR_STATS
```

将输出的 `id` 填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "MIRROR_STATS"
id = "你的 namespace id"
```

**4. 在 CF DNS 添加子域名记录**

为每个平台添加 CNAME 记录，内容填根域名，**必须开启橙云（Proxied）**：

| 名称 | 类型 | 内容 | 代理状态 |
|------|------|------|---------|
| `docker` | CNAME | `your-domain.com` | 🟠 已代理 |
| `ghcr` | CNAME | `your-domain.com` | 🟠 已代理 |
| `gcr` | CNAME | `your-domain.com` | 🟠 已代理 |
| `gar` | CNAME | `your-domain.com` | 🟠 已代理 |
| `quay` | CNAME | `your-domain.com` | 🟠 已代理 |
| `npm` | CNAME | `your-domain.com` | 🟠 已代理 |
| `pypi` | CNAME | `your-domain.com` | 🟠 已代理 |
| `gh` | CNAME | `your-domain.com` | 🟠 已代理 |
| `raw` | CNAME | `your-domain.com` | 🟠 已代理 |

> CNAME 内容填什么不重要，请求会被 Worker Route 拦截，橙云才是关键。

**5. 部署**

```bash
wrangler deploy
```

部署完成后访问 `https://docker.your-domain.com` 查看首页和统计面板。

## 🔧 客户端配置

### Docker Hub（透明加速，无需修改 pull 命令）

```json
// /etc/docker/daemon.json
{
  "registry-mirrors": ["https://docker.your-domain.com"]
}
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart docker
docker pull nginx:latest  # 自动走代理
```

### GHCR / GCR / GAR / Quay（手动指定代理域名）

```bash
docker pull ghcr.your-domain.com/<owner>/<image>:<tag>
docker pull gcr.your-domain.com/google-containers/pause:3.9
docker pull gar.your-domain.com/<project>/<repo>/<image>:<tag>
docker pull quay.your-domain.com/<namespace>/<image>:<tag>
```

### npm

```bash
# 全局配置
npm config set registry https://npm.your-domain.com
# 项目级 .npmrc
echo "registry=https://npm.your-domain.com" > .npmrc
```

### PyPI

```bash
pip install numpy -i https://pypi.your-domain.com/simple
# 永久配置
pip config set global.index-url https://pypi.your-domain.com/simple
pip config set global.trusted-host pypi.your-domain.com
```

### GitHub 文件下载

```bash
# Raw 文件：直接把 raw.githubusercontent.com 换成 raw.your-domain.com
# （实测 raw.githubusercontent.com 国内直连基本不可用，这条是刚需）
https://raw.your-domain.com/<owner>/<repo>/<branch>/<path>

# 等价的别名写法（不需要额外 DNS）
https://gh.your-domain.com/raw/<owner>/<repo>/<branch>/<path>

# Release 附件：把 github.com 换成 gh.your-domain.com
https://gh.your-domain.com/<owner>/<repo>/releases/download/<tag>/<file>

# 源码归档
https://gh.your-domain.com/<owner>/<repo>/archive/refs/heads/main.zip
```

> raw 小文件（≤2MB）会进边缘缓存，重复拉同一个脚本/配置几乎是秒回；
> Release 资产与归档实测国内直连就很快（release-assets 2.2MB/s、codeload 5MB/s），
> 所以保持 302 直连、不过 Worker 中转。

## 🚨 Docker 频繁 429 的原因与处理

### 先分清是哪种 429

```bash
curl -s https://docker.your-domain.com/api/diag | jq
```

| 现象 | 原因 | 处理 |
|------|------|------|
| 响应体是 `<html>` 且带 `error 1027` | CF 免费计划 10 万次/天用完了 | 等次日恢复，或升级 Workers 付费版（$5/月 = 1000 万次） |
| 响应体是 `{"errors":[{"code":"TOOMANYREQUESTS"}]}` | **Docker Hub 限流**（绝大多数情况） | 见下文 |
| `x-mirror-error: all-upstreams-failed` | 所有上游都不可用 | 看 `/api/diag` 里哪个上游 `ok:false` |

### 为什么 Docker Hub 会一直 429

Cloudflare Workers 的出口 IP 是**全体 CF 用户共享的**。实测 Docker Hub 返回：

```
HTTP/2 429
docker-ratelimit-source: 2a06:98c0:3600::   ← CF 的共享出口 IPv6 段
ratelimit-limit: 100;w=3600
ratelimit-remaining: 0;w=3600
```

匿名 pull 额度是 **100 次/小时，按源 IP 计**。全世界所有用 CF Workers 做 Docker 代理的人都在抢这一个配额，所以它常年是 0，**跟你的代码无关**。

另外：**只有 manifest 请求会被限流**，blob（镜像层）不计入 pull 额度，一直是正常的。所以一次 pull 会死在“解析 manifest”这一步。

### 本项目的三层防御

1. **manifest 边缘缓存**（最有效）
   - digest 寻址的 manifest 内容不可变 → 缓存 30 天，命中后完全不回源
   - tag manifest → 缓存 5 分钟新鲜期，存 7 天
   - 上游依然 429 时，用旧缓存兜底（`x-mirror-cache: STALE`）—— 你看到的永远是镜像，不是 429
2. **上游故障转移**
   - manifest 默认顺序：`registry-1.docker.io` → `docker.m.daocloud.io` → `docker.1ms.run` → `gh-proxy.com`（仅最后兜底）
   - 命中 429/403/5xx/超时的上游进入冷却期（429 冷却 10 分钟）自动跳过；
     冷却状态写入 Cache API，同一个机房内的多个 isolate 共享，不会反复撞墙
   - 上游之间的 token 不通用，Worker 会自己解析 `WWW-Authenticate` 并申请 token
3. **blob 走 Worker 中转**（`PROXY_BLOBS=true`，CN 必开）
   一次 pull 里 99% 的流量是镜像层（blob），而层的下载地址是上游 302 给的。
   实测发现镜像类上游是**按“请求方位置”调度 CDN 的，而请求方是 Worker（CF 海外出口），不是你的客户端**：

   - 国内客户端直接问 daocloud → 拿到 `image-mirror.r2.daocloud.vip`（快）
   - Worker 问 daocloud → 拿到 `production.cloudfront.docker.com`（国内不可用）

   所以“让镜像上游直接 302 给客户端”在 CN 是走不通的（拿到的是 CloudFront）。国内实测
   （同一个 15.5MB 层，各跑三轮）：

   | 下载路径 | 实测 | 结论 |
   |---|---|---|
   | 客户端直连 CloudFront | 24KB/s，随后两次连接重置 | ✗ 不可用 |
   | 客户端直连 1ms 的 CDN（CF 反代） | 32KB/s / 817KB/s / 23KB/s | ✗ 抖动极大 |
   | 客户端直连 daocloud 的 R2 | 1.10 / 1.00 / 1.14 MB/s | ✓（但 Worker 拿不到这个地址）|
   | **Worker 中转（源=官方）** | **1.06~1.31 MB/s，整层实测 2.1MB/s** | ✓✓ 推荐 |

   中转后客户端只和 CF 边缘打交道（它本来就连得快），源侧走 CF 骨干到 CloudFront，
   两边都不经过 CN 的出境瓶颈。已做完整性校验：完整拉一个 15.5MB 层，
   `sha256` 与请求的 digest **完全一致**。Range/断点续传也正常（206 + `Content-Range`）。

   > 海外用户可设 `PROXY_BLOBS = "false"`：客户端直连 CDN 更快也省 Worker 资源。
   > 想微调 blob 取源：`BLOB_UPSTREAMS = "docker.m.daocloud.io"`（严格模式）。
4. **可选：Docker Hub 账号提额**（建议配上）

```bash
# 生成 token：https://app.docker.com/ → 右上角头像 → Account settings
#            → Personal access tokens → Generate new token（权限选 Read）
wrangler secret put DOCKERHUB_USERNAME   # Docker ID（用户名），不是注册邮箱
wrangler secret put DOCKERHUB_TOKEN      # 刚生成的 PAT
```

配上后额度按**账号**计，不再和其他 CF 用户抢共享 IP。本项目线上实测（2026-09）：

```
配置前: docker-ratelimit-source: 2a06:98c0:3600::   ← CF 共享出口 IP
        ratelimit-limit: 100;w=3600  ratelimit-remaining: 0
配置后: docker-ratelimit-source: 0x5c0f             ← 账号
        ratelimit-limit: 200;w=3600  ratelimit-remaining: 199
```

即认证额度确实按账号计（不是按 IP），配置后官方上游恢复可用。
不配也不影响使用（自动走镜像上游）。

### 怎么确认当前走的是哪个上游

每次响应的头里都有：

```
x-mirror-upstream: daocloud      # 本次由哪个上游提供服务
x-mirror-cache:    HIT           # HIT / MISS / STALE / BYPASS
x-mirror-cooldown: dockerhub:412s,daocloud:0s   # 全部失败时给出冷却剩余时间
```

```bash
curl -sI -H 'Accept: application/vnd.oci.image.index.v1+json' \
  https://docker.your-domain.com/v2/library/nginx/manifests/latest | grep x-mirror
```

### 调整取源顺序

不用改代码，在 `wrangler.toml` 的 `[vars]` 里加：

```toml
# manifest 顺序（一般不需要动）
DOCKERHUB_UPSTREAMS = "registry-1.docker.io,docker.m.daocloud.io"
# blob 顺序（默认与 manifest 一致；中转模式下官方源最快，不建议改）
# BLOB_UPSTREAMS = "docker.m.daocloud.io,docker.1ms.run,registry-1.docker.io"
```

排查利器：`/api/diag` 能直接告诉你每个上游当前的真实状态，包括**它会把 blob 交给哪个 CDN**
（这正是上面那个反直觉问题的定位手段）：

```bash
curl -s 'https://docker.51ac.cc/api/diag?repo=library/nginx&blob=sha256:<任一层digest>' | jq
# 输出里每个上游带 blob.cdnHost，并回显当前 proxyBlobs / 各项覆盖变量
```

> 镜像上游都是第三方服务，随时可能失效。某个上游挂了不用管（会自动进冷却期），也可以直接用上面的变量把它摘掉。

## 📊 统计面板

部署完成后访问任意子域名根路径（如 `https://docker.your-domain.com`）即可看到统计面板：

**今日视图**（默认）
- 今日镜像拉取次数 / 今日请求数 / 今日错误 / 今日上游限流
- 今日镜像拉取 Top 8（含失败标记）
- **最近拉取**：按最后拉取时间倒序的镜像列表（“3 分钟前”这种）

**近 7 天视图**
- 近 7 天请求量趋势图、平台分布
- 近 7 天拉取/请求/错误/限流汇总，镜像 Top 8 可一键切回近 7 天

**存储方式**（重要）
- 统计按天分桶：`stats:daily:{date}`、`stats:v2:img:{date}`、`stats:v2:pkg:{date}`
- 每类每天只占 1 个 key，**TTL 固定 8 天，过期自动清除**，不会像早期版本那样永久累计
- 写入采用内存聚合 + 15 秒批量落盘（免费额度只有 1000 写/天）
- `/api/stats` 结果在边缘缓存 20 秒，避免首页轮询把你的 10 万次/天 KV 读额度吃掉

> 排查用的接口：`/api/diag`（实时探测各上游 + 限流响应头）、`/api/debug`（dump 原始分桶数据 + 旧版遗留 key 数量）。

## 🔍 实时日志

```bash
wrangler tail --format pretty
```

每次拉取会输出结构化日志，包含平台、镜像名、响应状态和耗时：

```json
{"ts":"2025-05-19T10:00:02Z","platform":"docker","event":"manifest","image":"library/nginx","ref":"latest","status":200,"ms":180}
{"ts":"2025-05-19T10:00:03Z","platform":"docker","event":"blob","image":"library/nginx","digest":"sha256:57fb712460…","status":302,"ms":95}
```

## 🏗️ 扩展新平台

在 `universal-proxy-worker.js` 的 `REGISTRY_CONFIGS` 对象中追加配置即可，无需修改主逻辑：

```js
// 示例：添加 k8s.gcr.io
k8sgcr: {
  pathPrefix: "/k8sgcr",
  subdomainKeywords: ["k8sgcr"],
  type: "docker",   // 复用 Docker OCI 协议处理器
  upstream: {
    registry: "https://k8s.gcr.io",
    auth:     "https://k8s.gcr.io",
    authService: "k8s.gcr.io",
  },
  // 可选：配置上游链即可获得故障转移；留空时会由 upstream 自动生成单项列表
  upstreams: [
    { name: "k8sgcr", registry: "https://k8s.gcr.io", tokenUrl: "https://k8s.gcr.io/token", service: "k8s.gcr.io", primary: true },
    { name: "k8sgcr-mirror", registry: "https://mirror.example.com", tokenUrl: "https://mirror.example.com/token", service: "mirror.example.com" },
  ],
},
```

支持的 `type`：
- `docker`：兼容 OCI Distribution Spec 的所有 registry
- `npm`：npm 兼容 registry
- `pypi`：PyPI 兼容 registry
- `github`：GitHub 文件下载

## ⚠️ 注意事项

- 本项目仅供个人学习和合规使用，请勿用于违反相关服务条款的用途
- CF Workers 免费计划每日 10 万次请求上限，超出后返回 429（`error 1027`），次日自动恢复，不产生额外费用。一次 `docker pull` 大约消耗 5~40 次请求，所以这个额度适合个人/小团队使用
- Docker Hub 会对 CF Worker 的共享出口 IP 做限流（见上文），这是结构性问题；本项目已用缓存 + 故障转移 + 账号提额三层防御，配上 `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` 后官方上游可恢复可用
- 镜像层的下载路径要特别注意：**CN 用户必须开 `PROXY_BLOBS=true`**，否则客户端会被上游 302 到国内不可用的 CloudFront（详见上文实测）
- `workers.dev` 默认域名在中国大陆可能受 SNI 阻断影响，建议使用自定义域名

## 🧪 回归测试

限流故障转移、stale-if-error、冷却期这些分支没法靠真实上游稳定复现，项目自带一个 mock 上游的测试：

```bash
node test/mirror-failover.test.mjs
```

它会用假的上游驱动真实的 worker 代码（不联网），覆盖 26 个用例：多上游故障转移、429 冷却、缓存命中/变体隔离/digest 永久缓存、过期兜底、客户 token 不被转发给镜像上游、blob 单跳 302、token 自管理、npm/pypi 改写等。改完上游列表或缓存逻辑后跑一下再部署。

## 📄 License

MIT
