/**
 * ╔══════════════════════════════════════════════════════╗
 * ║     Universal Mirror Proxy — Cloudflare Workers      ║
 * ║  支持 Docker Hub / GHCR / GCR / Quay / npm / PyPI   ║
 * ╚══════════════════════════════════════════════════════╝
 *
 * 部署方式：
 *   方式一（Dashboard）：复制粘贴到 CF Workers 编辑器，Deploy
 *   方式二（Wrangler CLI）：
 *     npm install -g wrangler
 *     wrangler login
 *     wrangler deploy
 *
 * 路由规则（在 CF Dashboard 绑定域名后按子路径分流，或用子域名）：
 *
 *   子路径模式（一个 Worker，一个域名）：
 *     https://mirror.example.com/dockerhub/...  → Docker Hub
 *     https://mirror.example.com/ghcr/...       → ghcr.io
 *     https://mirror.example.com/gcr/...        → gcr.io
 *     https://mirror.example.com/quay/...       → quay.io
 *     https://mirror.example.com/npm/...        → npmjs.org
 *     https://mirror.example.com/pypi/...       → pypi.org
 *     https://mirror.example.com/github/...     → github.com (Releases/Raw)
 *
 *   子域名模式（更通用，推荐）：
 *     需在 CF DNS 为每个子域名建 CNAME → Worker，并在 Worker Routes 绑定
 *     dockerhub.example.com → Docker Hub（可直接配置 registry-mirrors）
 *     ghcr.example.com      → ghcr.io
 *     gcr.example.com       → gcr.io
 *     quay.example.com      → quay.io
 *     npm.example.com       → npmjs
 *     pypi.example.com      → PyPI
 *     github.example.com    → GitHub
 */

// ═══════════════════════════════════════════════════════
// ① 平台配置表
//    每个平台独立配置，新增平台只需在这里追加一项
// ═══════════════════════════════════════════════════════

const REGISTRY_CONFIGS = {

  // ── Docker Hub ─────────────────────────────────────
  // 子域名：docker.51ac.cc
  // registry-mirrors: ["https://docker.51ac.cc"]
  dockerhub: {
    pathPrefix: "/dockerhub",
    subdomainKeywords: ["docker"],
    type: "docker",
    upstream: {
      registry: "https://registry-1.docker.io",
      auth:     "https://auth.docker.io",
      authService: "registry.docker.io",
    },
    // ── 上游故障转移链（按顺序尝试，失败的上游进冷却期自动跳过）─────
    // 为什么必须有：Cloudflare Workers 的出口 IP 是全体 CF 用户共享的
    // （Docker Hub 返回的 docker-ratelimit-source 常见值就是 2a06:98c0:3600::），
    // 匿名 pull 额度 100 次/小时按源 IP 计，这个配额常年被别人打光，
    // 所以直连 registry-1.docker.io 大概率永远是 429 TOOMANYREQUESTS。
    //
    // 可用环境变量覆盖顺序（逗号分隔的 host 或 name），例如只想用官方：
    //   DOCKERHUB_UPSTREAMS = "registry-1.docker.io"
    upstreams: [
      {
        name: "dockerhub",
        registry: "https://registry-1.docker.io",
        tokenUrl: "https://auth.docker.io/token",
        service:  "registry.docker.io",
        primary:  true,  // 客户端拿到的 token 只对这个上游有效
        envAuth:  true,  // 配 DOCKERHUB_USERNAME/DOCKERHUB_TOKEN 可提额到 200 次/6h（按账号计）
      },
      {
        name: "daocloud",
        registry: "https://docker.m.daocloud.io",
        tokenUrl: "https://m.daocloud.io/auth/token",
        service:  "docker.m.daocloud.io",
      },
      {
        name: "1ms",
        registry: "https://docker.1ms.run",
        tokenUrl: "https://docker.1ms.run/openapi/v1/auth/token",
        service:  "docker.1ms.run",
      },
      {
        // 路径前缀型公开代理（真实地址 https://gh-proxy.com/docker/v2/...）。
        // 实测：公开镜像匿名直接 200，无 challenge、无需 token；blob 也是 200 直接给内容
        // （不 302，由它自己从 CloudFront 中转）。延迟：CF 出口 1~3s，仅作最后兜底。
        // 注意：不配 envAuth —— 绝不能把 Docker Hub PAT 泄给第三方代理；
        // 它的 401（仓库不存在时）challenge 直接指向 auth.docker.io，Worker 按 challenge 自己申请。
        // 匿名额度按它的出口 IP 算（100/h），打光会 429 → 走冷却自动跳过，不影响前面的上游。
        name: "ghproxy",
        registry: "https://gh-proxy.com/docker",
      },
    ],
    // ── blob（镜像层）取源 ──────────────────────────────
    // 这里结论是实测出来的，过程很反直觉，别想当然：
    //
    //  容器层占一次 pull 99% 的流量，而它的下载地址由上游 302 决定。
    //  镜像类上游（daocloud / 1ms）是按“请求方位置”做 CDN 调度的，
    //  而请求方是 Worker（CF 海外出口）而不是你的客户端，所以：
    //    · 国内客户端直问 daocloud → 拿到 R2 地址（快）
    //    · Worker 问 daocloud      → 拿到 production.cloudfront.docker.com（国内不可用）
    //  也就是说“blob 交给镜像上游 302 给客户端”这条路在 CN 是走不通的。
    //
    //  国内实测（同一个 15.5MB 层，三轮）：
    //    客户端直连 CloudFront              24KB/s、然后两次连接重置   ✗
    //    客户端直连 1ms 的 CDN（CF 反代）    32KB/s / 817KB/s / 23KB/s  ✗ 抖动极大
    //    客户端直连 daocloud 的 R2           1.10 / 1.00 / 1.14 MB/s    ✓（但 Worker 拿不到这个地址）
    //    Worker 中转（源=官方，CF 骨干到 CloudFront）  1.06~1.31 MB/s，整层实测 2.1MB/s ✓✓
    //
    //  所以 CN 场景下推荐 PROXY_BLOBS=true：客户端只和 CF 边缘打交道（它本来就连得快），
    //  且整层 sha256 已验证与 digest 一致。取源顺序保持和 manifest 一致（官方优先），
    //  因为 CF 骨干到 CloudFront 很快，不需要再绕第三方。
    //  需要微调时用环境变量：BLOB_UPSTREAMS="docker.m.daocloud.io"
    //
    // blob 默认 302 让 Docker 客户端直连上游 CDN（海外用户设 PROXY_BLOBS=false 更省资源）
    proxyBlobs: false,
  },

  // ── GitHub Container Registry ───────────────────────
  // 子域名：ghcr.51ac.cc
  // docker pull ghcr.51ac.cc/<owner>/<image>:<tag>
  ghcr: {
    pathPrefix: "/ghcr",
    subdomainKeywords: ["ghcr"],
    type: "docker",
    upstream: {
      registry: "https://ghcr.io",
      auth:     "https://ghcr.io",
      authService: "ghcr.io",
    },
    upstreams: [
      { name: "ghcr", registry: "https://ghcr.io", tokenUrl: "https://ghcr.io/token", service: "ghcr.io", primary: true },
    ],
    // blob（镜像层）默认 302 让 Docker 客户端直连上游 CDN，最省 CPU
    // 客户端访问不了上游 CDN（例如 CloudFront 被墙）时改成 true，由 Worker 流式中转
    proxyBlobs: false,
  },

  // ── Google Container Registry ───────────────────────
  // 子域名：gcr.51ac.cc
  gcr: {
    pathPrefix: "/gcr",
    subdomainKeywords: ["gcr"],
    type: "docker",
    upstream: {
      registry: "https://gcr.io",
      auth:     "https://gcr.io",
      authService: "gcr.io",
    },
    // 注意 gcr 的 token 端点在 /v2/token（不是 /token）；tokenUrl 写错也没关系，
    // Worker 会回退到解析上游 401 里的 WWW-Authenticate challenge 动态发现。
    upstreams: [
      { name: "gcr", registry: "https://gcr.io", tokenUrl: "https://gcr.io/v2/token", service: "gcr.io", primary: true },
    ],
    // blob（镜像层）默认 302 让 Docker 客户端直连上游 CDN，最省 CPU
    // 客户端访问不了上游 CDN（例如 CloudFront 被墙）时改成 true，由 Worker 流式中转
    proxyBlobs: false,
  },

  // ── Google Artifact Registry ────────────────────────
  // 子域名：gar.51ac.cc
  gar: {
    pathPrefix: "/gar",
    subdomainKeywords: ["gar"],
    type: "docker",
    upstream: {
      registry: "https://us-docker.pkg.dev",
      auth:     "https://us-docker.pkg.dev",
      authService: "us-docker.pkg.dev",
    },
    upstreams: [
      { name: "gar", registry: "https://us-docker.pkg.dev", tokenUrl: "https://us-docker.pkg.dev/v2/token", service: "us-docker.pkg.dev", primary: true },
    ],
    // blob（镜像层）默认 302 让 Docker 客户端直连上游 CDN，最省 CPU
    // 客户端访问不了上游 CDN（例如 CloudFront 被墙）时改成 true，由 Worker 流式中转
    proxyBlobs: false,
  },

  // ── Quay.io ─────────────────────────────────────────
  // 子域名：quay.51ac.cc
  quay: {
    pathPrefix: "/quay",
    subdomainKeywords: ["quay"],
    type: "docker",
    upstream: {
      registry: "https://quay.io",
      auth:     "https://quay.io",
      authService: "quay.io",
    },
    upstreams: [
      { name: "quay", registry: "https://quay.io", tokenUrl: "https://quay.io/v2/auth/token", service: "quay.io", primary: true },
    ],
    // blob（镜像层）默认 302 让 Docker 客户端直连上游 CDN，最省 CPU
    // 客户端访问不了上游 CDN（例如 CloudFront 被墙）时改成 true，由 Worker 流式中转
    proxyBlobs: false,
  },

  // ── npm Registry ─────────────────────────────────────
  // 子域名：npm.51ac.cc
  // npm config set registry https://npm.51ac.cc
  npm: {
    pathPrefix: "/npm",
    subdomainKeywords: ["npm"],
    type: "npm",
    upstream: {
      registry: "https://registry.npmjs.org",
    },
    rewriteTarballUrls: true,
  },

  // ── PyPI ─────────────────────────────────────────────
  // 子域名：pypi.51ac.cc
  // pip config set global.index-url https://pypi.51ac.cc/simple
  pypi: {
    pathPrefix: "/pypi",
    subdomainKeywords: ["pypi"],
    type: "pypi",
    upstream: {
      registry: "https://pypi.org",
      files:    "https://files.pythonhosted.org",
    },
    rewriteDownloadUrls: true,
  },

  // ── GitHub Releases / Raw ────────────────────────────
  // 子域名：gh.51ac.cc
  // https://gh.51ac.cc/<owner>/<repo>/releases/download/<tag>/<file>
  github: {
    pathPrefix: "/github",
    subdomainKeywords: ["gh"],
    type: "github",
    upstream: {
      main:     "https://github.com",
      raw:      "https://raw.githubusercontent.com",
      objects:  "https://objects.githubusercontent.com",
      codeload: "https://codeload.github.com",
    },
  },

  // ── GitHub Raw 文件（纯域名替换，最省事）────────────
  // 子域名：raw.51ac.cc
  //   https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>
  // → https://raw.51ac.cc/<owner>/<repo>/<branch>/<path>
  // raw.githubusercontent.com 在国内基本直连不可（实测 0.17s 就失败），
  // 所以这里除了代理还给小文件加了边缘缓存（安装脚本/配置类文件常被反复拉）。
  raw: {
    pathPrefix: "/raw",
    subdomainKeywords: ["raw"],
    type: "github",
    rawOnly: true,
    upstream: {
      raw: "https://raw.githubusercontent.com",
    },
  },

};

// ═══════════════════════════════════════════════════════
// ② 全局开关
// ═══════════════════════════════════════════════════════

const CONFIG = {
  // 访问日志（在 CF Dashboard → Workers → Logs 查看）
  enableLogs: true,
  // 首页展示使用说明
  showHomePage: true,

  // ── Docker manifest 边缘缓存 ────────────────────────
  // 被 Docker Hub 限流的是 manifest 请求（blob 不计入 pull 额度），
  // 所以把 manifest 缓存住是性价比最高的一招：重复 pull 同一个 tag/digest
  // 完全不回源，上游是 429 也照样能拉。
  manifestTagFreshSec: 300,               // tag manifest 的新鲜期，过期才回源校验
  manifestDigestStoreSec: 60 * 60 * 24 * 30, // digest 内容不可变，存 30 天
  manifestTagStoreSec: 60 * 60 * 24 * 7,  // tag 存 7 天，用于限流时兜底(stale-if-error)

  // ── npm / PyPI 元数据缓存（tarball、包文件不缓存）──
  metadataFreshSec: 300,
  metadataStoreSec: 60 * 60 * 24 * 7,

  // ── 统计落盘 ────────────────────────────────────────
  // 免费 KV 写额度 1000 次/天，内存聚合后批量写，避免被高频事件打满
  statsFlushIntervalMs: 15000,

  // ── GitHub raw 文件缓存 ─────────────────────────────
  rawFreshSec: 300,                    // 5 分钟内直接用缓存（GitHub 自家 CDN 也是 300s）
  rawStoreSec: 60 * 60 * 24,           // 缓存存 1 天，上游挂了可兜底
  rawCacheMaxBytes: 2 * 1024 * 1024,   // 只缓存 2MB 以下的小文件（脚本/配置）
};

// ═══════════════════════════════════════════════════════
// ③ 主入口
// ═══════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════
// 统计：内存聚合 + 按天分桶落 KV
//
// 为什么按天分桶：
//   旧实现里 `stats:image:{image}` / `stats:pkg:...` 是“永不过期”的全量累计
//   （每次写还会把 90 天 TTL 刷新回去），所以 Top 榜永远是历史总和、永不清零。
//   现在每天一个 map：stats:v2:img:{date} / stats:v2:pkg:{date}，
//   TTL 固定 8 天，过期自动删，容量有界。想看今日/近7天都在读侧算。
//
// 为什么先内存聚合：
//   免费额度只有 1000 写/天。旧实现每次 manifest 事件写 2 个 key，
//   500 次拉取就打满。现在每 15s（或累积 200 事件）才合并写一次，
//   而且每天每类只写 1 个 key，写入量跟拉取次数解耦。
// ═══════════════════════════════════════════════════════

const STATS_RETENTION_DAYS = 7;                              // 展示 7 天
const STATS_TTL = 60 * 60 * 24 * (STATS_RETENTION_DAYS + 1); // 存 8 天，保证近 7 天完整

const statsBuffer = {
  daily: new Map(),  // date → 计数增量
  images: new Map(), // `${date}|${image}` → { t, f, r, last }
  pkgs: new Map(),   // `${date}|${platform}|${package}` → { t, f, last }
  events: 0,
  lastFlush: 0,
  flushing: false,
};

const STATS_FLUSH_EVENTS = 200;

function dateStr(offsetDays = 0) {
  return new Date(Date.now() - offsetDays * 86400000).toISOString().slice(0, 10);
}

function bufferStats(event) {
  const date = dateStr();
  const isFailed = event.failed && event.status !== 401;
  // 上游限流命中次数（一个请求可能碰到多个上游 429；故障转移后仍返回 200 也算）
  const rateLimited = Number(event.rateLimited) || (event.status === 429 ? 1 : 0);

  const daily = statsBuffer.daily.get(date) || {
    total: 0, pulls: 0, byPlatform: {}, byEvent: {}, byBackend: {}, errors: 0, rateLimited: 0,
  };
  daily.total += 1;
  daily.byPlatform[event.platform] = (daily.byPlatform[event.platform] || 0) + 1;
  if (event.event) daily.byEvent[event.event] = (daily.byEvent[event.event] || 0) + 1;
  // 回源后端分布：仅真实回源的 manifest（HIT/STALE 不会带 backend 字段）
  if (event.event === "manifest" && event.backend) {
    daily.byBackend = daily.byBackend || {};
    daily.byBackend[event.backend] = (daily.byBackend[event.backend] || 0) + 1;
  }
  if (isFailed) daily.errors += 1;
  if (rateLimited) daily.rateLimited = (daily.rateLimited || 0) + rateLimited;
  if (event.event === "manifest") daily.pulls += 1;
  statsBuffer.daily.set(date, daily);

  if (event.event === "manifest" && event.image) {
    const key = `${date}|${event.image}`;
    const img = statsBuffer.images.get(key) || { t: 0, f: 0, r: 0, last: "" };
    img.t += 1;
    img.last = event.ts;
    if (isFailed) img.f += 1;
    if (rateLimited) img.r += rateLimited;
    statsBuffer.images.set(key, img);
  }

  if ((event.event === "npm-pkg" || event.event === "pypi-pkg") && event.package) {
    const key = `${date}|${event.platform}|${event.package}`;
    const pkg = statsBuffer.pkgs.get(key) || { t: 0, f: 0, last: "" };
    pkg.t += 1;
    pkg.last = event.ts;
    if (isFailed) pkg.f += 1;
    statsBuffer.pkgs.set(key, pkg);
  }

  statsBuffer.events += 1;
}

async function flushStats(kv) {
  if (!kv || statsBuffer.flushing) return;
  if (!statsBuffer.daily.size && !statsBuffer.images.size && !statsBuffer.pkgs.size) return;

  // 先把增量取走再写：写入失败时只丢这次统计，不会重复计数
  const daily = statsBuffer.daily;
  const images = statsBuffer.images;
  const pkgs = statsBuffer.pkgs;
  statsBuffer.daily = new Map();
  statsBuffer.images = new Map();
  statsBuffer.pkgs = new Map();
  statsBuffer.events = 0;
  statsBuffer.lastFlush = Date.now();
  statsBuffer.flushing = true;

  try {
    for (const [date, delta] of daily) {
      const key = `stats:daily:${date}`;
      const cur = JSON.parse((await kv.get(key)) || "null") || {
        total: 0, pulls: 0, byPlatform: {}, byEvent: {}, byBackend: {}, errors: 0, rateLimited: 0,
      };
      cur.total += delta.total;
      cur.pulls += delta.pulls;
      cur.errors = (cur.errors || 0) + delta.errors;
      cur.rateLimited = (cur.rateLimited || 0) + delta.rateLimited;
      for (const [k, v] of Object.entries(delta.byPlatform)) cur.byPlatform[k] = (cur.byPlatform[k] || 0) + v;
      for (const [k, v] of Object.entries(delta.byEvent)) cur.byEvent[k] = (cur.byEvent[k] || 0) + v;
      cur.byBackend = cur.byBackend || {};
      for (const [k, v] of Object.entries(delta.byBackend || {})) cur.byBackend[k] = (cur.byBackend[k] || 0) + v;
      await kv.put(key, JSON.stringify(cur), { expirationTtl: STATS_TTL });
    }

    // 镜像/pypi 等包：按 (date) 聚成一个 map，一天一次读改写
    const imgByDate = new Map();
    for (const [key, delta] of images) {
      const sep = key.indexOf("|");
      const date = key.slice(0, sep);
      const image = key.slice(sep + 1);
      if (!imgByDate.has(date)) imgByDate.set(date, {});
      imgByDate.get(date)[image] = delta;
    }
    for (const [date, deltaMap] of imgByDate) {
      const kvKey = `stats:v2:img:${date}`;
      const cur = JSON.parse((await kv.get(kvKey)) || "null") || {};
      for (const [image, d] of Object.entries(deltaMap)) {
        const e = cur[image] || { t: 0, f: 0, r: 0 };
        e.t += d.t; e.f += d.f; e.r += d.r;
        if (d.last) e.last = d.last;
        cur[image] = e;
      }
      await kv.put(kvKey, JSON.stringify(cur), { expirationTtl: STATS_TTL });
    }

    const pkgByDate = new Map();
    for (const [key, delta] of pkgs) {
      const sep = key.indexOf("|");
      const date = key.slice(0, sep);
      const name = key.slice(sep + 1); // platform|package
      if (!pkgByDate.has(date)) pkgByDate.set(date, {});
      pkgByDate.get(date)[name] = delta;
    }
    for (const [date, deltaMap] of pkgByDate) {
      const kvKey = `stats:v2:pkg:${date}`;
      const cur = JSON.parse((await kv.get(kvKey)) || "null") || {};
      for (const [name, d] of Object.entries(deltaMap)) {
        const e = cur[name] || { t: 0, f: 0 };
        e.t += d.t; e.f += d.f;
        if (d.last) e.last = d.last;
        cur[name] = e;
      }
      await kv.put(kvKey, JSON.stringify(cur), { expirationTtl: STATS_TTL });
    }
  } catch (e) {
    console.error("stats flush error:", e.message);
  } finally {
    statsBuffer.flushing = false;
  }
}

async function recordStats(kv, event) {
  if (!kv || !event) return;

  // 只统计有意义的事件
  //   manifest-digest: Docker 内部 multi-arch 二次解析，不是用户行为
  //   blob / auth: 频率极高，且 blob 完全不计入“拉取”语义
  //   github-file: 文件下载代理，常被扫描器刷（实测一天 276 次里 270 次是 4xx），
  //               计进来只会把首页的 total/errors 全污染掉；仍然保留 console 日志
  const SKIP_EVENTS = new Set(["manifest-digest", "blob", "auth", "github-file"]);
  if (SKIP_EVENTS.has(event.event)) return;

  bufferStats(event);

  const due = Date.now() - statsBuffer.lastFlush > CONFIG.statsFlushIntervalMs;
  if (due || statsBuffer.events >= STATS_FLUSH_EVENTS) await flushStats(kv);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const selfHost = url.host;
    const t0 = Date.now();

    // 根路径 → 统计首页
    if (url.pathname === "/" && CONFIG.showHomePage) {
      return renderHomePage(selfHost);
    }

    // /api/stats → JSON 统计接口（供首页 fetch）
    if (url.pathname === "/api/stats") {
      return handleStatsApi(env.MIRROR_STATS, ctx);
    }

    // /api/diag → 实时探测各 Docker 上游（排查 429 / 限流用）
    if (url.pathname === "/api/diag") {
      return handleDiagApi(url, env, ctx);
    }

    // 浏览器会自动请求图标：本项目没有图标，直接 404（必须在路由匹配前，
    // 否则会掉进 docker 路由返回 400，在浏览器控制台报错）
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=86400" } });
    }

    // 不希望这个首页被搜索引擎收录（被爬 = 白耗 10 万次/天免费额度）
    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" },
      });
    }

    // /api/debug → 直接dump KV原始数据，用于排查统计问题
    if (url.pathname === "/api/debug") {
      return handleDebugApi(env.MIRROR_STATS);
    }

    // 扫描器探测路径：不打上游直接 404（省子请求，也不污染统计）
    if (isJunkPath(url.pathname)) {
      return new Response("Not Found", { status: 404 });
    }

    // 路由匹配
    const { config, strippedPath } = resolveConfig(url, selfHost);

    if (!config) {
      return new Response(
        JSON.stringify({ error: "No matching proxy config. Check path prefix or subdomain." }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }

    let resp;
    try {
      switch (config.type) {
        case "docker":
          resp = await handleDocker(request, url, strippedPath, config, selfHost, env, ctx);
          break;
        case "npm":
          resp = await handleNpm(request, url, strippedPath, config, selfHost, env, ctx);
          break;
        case "pypi":
          resp = await handlePypi(request, url, strippedPath, config, selfHost, env, ctx);
          break;
        case "github":
          resp = await handleGithub(request, url, strippedPath, config, selfHost, env, ctx);
          break;
        default:
          return new Response("Unsupported proxy type", { status: 500 });
      }
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), type: config?.type, path: strippedPath, error: e.message }));
      return new Response(`Proxy Error: ${e.message}`, { status: 502 });
    }

    // 异步记录统计（不阻塞响应返回）
    const ms = Date.now() - t0;
    // 哪些上游返回了 429（故障转移后最终可能仍是 200，但限流事实要计入统计）
    const rateLimitedCount = (resp.headers.get("x-mirror-ratelimited") || "").split(",").filter(Boolean).length;
    // 回源后端：缓存命中（HIT/STALE）没打上游，不计入后端分布，否则会被缓存稀释成“全是 dockerhub”
    const cacheState = resp.headers.get("x-mirror-cache");
    const backend = (cacheState === "HIT" || cacheState === "STALE")
      ? null
      : (resp.headers.get("x-mirror-upstream") || null);
    const log = buildLog(config, selfHost, strippedPath, request.method, resp.status, ms, rateLimitedCount, backend);
    if (log) {
      if (CONFIG.enableLogs) console.log(JSON.stringify(log));
      if (env.MIRROR_STATS) ctx.waitUntil(recordStats(env.MIRROR_STATS, log));
    }

    return resp;
  },
};

// ═══════════════════════════════════════════════════════
// 统计 API：今日 / 近 7 天两个视图（按天分桶读出来再合并）
// ═══════════════════════════════════════════════════════
async function handleStatsApi(kv, ctx) {
  if (!kv) return new Response(JSON.stringify({ error: "KV not configured" }), {
    status: 503, headers: { "Content-Type": "application/json" }
  });

  // 首页 30s 轮询一次，每次要读 7 天 x 3 类 = 21 次 KV。
  // 双层降读：
  //   ① 结果缓存 40s（> 轮询间隔，隔一次轮询必命中一次）
  //   ② 今天以外的 6 天用 kv.get cacheTtl:60（CF 边缘缓存命中不计读额度）；
  //      今天的 3 个 key 保持直读 —— flushStats 刚写完就要读，用边缘缓存反而会
  //      把刚落盘的增量藏起来，今天的数据延迟最多 15s（内存聚合窗口）
  // 否则一个人开着页面就能把 10 万次/天读额度吃掉。
  const cacheKey = new Request("https://stats.cache.internal/v2");
  const { hit } = await cacheLookup(cacheKey, 40);
  if (hit) return cacheHitResponse(hit, "HIT", 40);

  try {
    // 先把内存里未落盘的增量写下去，否则首页会少显示最近 15s 的数据
    await flushStats(kv);

    const days = [];
    const imgDays = [];
    const pkgDays = [];
    for (let i = 0; i < STATS_RETENTION_DAYS; i++) {
      const d = dateStr(i);
      // 今天直读（要看到刚 flush 的增量）；历史天走边缘缓存（不计读额度）
      const readOpts = i === 0 ? undefined : { cacheTtl: 60 };
      const [rawDaily, rawImg, rawPkg] = await Promise.all([
        kv.get(`stats:daily:${d}`, readOpts),
        kv.get(`stats:v2:img:${d}`, readOpts),
        kv.get(`stats:v2:pkg:${d}`, readOpts),
      ]);
      days.push(rawDaily ? { date: d, ...JSON.parse(rawDaily) } : {
        date: d, total: 0, pulls: 0, byPlatform: {}, byEvent: {}, errors: 0, rateLimited: 0,
      });
      imgDays.push(rawImg ? JSON.parse(rawImg) : {});
      pkgDays.push(rawPkg ? JSON.parse(rawPkg) : {});
    }

    // 把多天的 map 合并成 [{ image, total, failed, rateLimited, lastPull }]
    const mergeImages = (maps) => {
      const out = new Map();
      for (const map of maps) {
        for (const [image, v] of Object.entries(map)) {
          const e = out.get(image) || { image, total: 0, failed: 0, rateLimited: 0, lastPull: "" };
          e.total += v.t || 0;
          e.failed += v.f || 0;
          e.rateLimited += v.r || 0;
          if (v.last && v.last > e.lastPull) e.lastPull = v.last;
          out.set(image, e);
        }
      }
      return [...out.values()];
    };
    const mergePkgs = (maps) => {
      const out = new Map();
      for (const map of maps) {
        for (const [name, v] of Object.entries(map)) {
          const sep = name.indexOf("|");
          const platform = sep === -1 ? name : name.slice(0, sep);
          const pkgName = sep === -1 ? "" : name.slice(sep + 1);
          const key = `${platform}|${pkgName}`;
          const e = out.get(key) || { platform, package: pkgName, total: 0, failed: 0, lastAccess: "" };
          e.total += v.t || 0;
          e.failed += v.f || 0;
          if (v.last && v.last > e.lastAccess) e.lastAccess = v.last;
          out.set(key, e);
        }
      }
      return [...out.values()];
    };

    const byTotal = (a, b) => (b.total || 0) - (a.total || 0);
    const byRecent = (a, b) => String(b.lastPull || "").localeCompare(String(a.lastPull || ""));

    const imagesToday = mergeImages(imgDays.slice(0, 1)).sort(byTotal);
    const images7d = mergeImages(imgDays).sort(byTotal);
    const recent = mergeImages(imgDays).sort(byRecent);
    const packagesToday = mergePkgs(pkgDays.slice(0, 1)).sort(byTotal);
    const packages7d = mergePkgs(pkgDays).sort(byTotal);
    const sum = (k) => days.reduce((s, d) => s + (d[k] || 0), 0);

    const payload = {
      retentionDays: STATS_RETENTION_DAYS,
      today: { ...days[0], images: imagesToday.slice(0, 20), packages: packagesToday.slice(0, 10) },
      days,
      images7d: images7d.slice(0, 20),
      packages7d: packages7d.slice(0, 10),
      recent: recent.slice(0, 12),
      total7: {
        requests: sum("total"),
        pulls: sum("pulls"),
        errors: sum("errors"),
        rateLimited: sum("rateLimited"),
      },
    };

    const body = JSON.stringify(payload);
    const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=40" };
    storeInCache(ctx, cacheKey, body, headers, 40, "stats");
    return new Response(body, { headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500, headers: { "Content-Type": "application/json" }
    });
  }
}

// ═══════════════════════════════════════════════════════
// Debug API：dump KV 所有原始数据，排查统计异常
// ═══════════════════════════════════════════════════════

async function handleDebugApi(kv) {
  if (!kv) return new Response(JSON.stringify({ error: "KV not configured" }), {
    status: 503, headers: { "Content-Type": "application/json" }
  });
  try {
    const today = dateStr(0);
    const yesterday = dateStr(1);

    const [todayRaw, yestRaw, imgToday, imgYest, pkgToday, pkgYest] = await Promise.all([
      kv.get(`stats:daily:${today}`),
      kv.get(`stats:daily:${yesterday}`),
      kv.get(`stats:v2:img:${today}`),
      kv.get(`stats:v2:img:${yesterday}`),
      kv.get(`stats:v2:pkg:${today}`),
      kv.get(`stats:v2:pkg:${yesterday}`),
    ]);

    // 旧版永久累计 key（只报剩余数量，方便确认清理是否完成）
    const [legacyImg, legacyPkg] = await Promise.all([
      kv.list({ prefix: "stats:image:" }),
      kv.list({ prefix: "stats:pkg:" }),
    ]);

    const result = {
      serverTime: new Date().toISOString(),
      retentionDays: STATS_RETENTION_DAYS,
      daily: {
        [today]: todayRaw ? JSON.parse(todayRaw) : null,
        [yesterday]: yestRaw ? JSON.parse(yestRaw) : null,
      },
      imageBuckets: {
        [today]: imgToday ? JSON.parse(imgToday) : null,
        [yesterday]: imgYest ? JSON.parse(imgYest) : null,
      },
      pkgBuckets: {
        [today]: pkgToday ? JSON.parse(pkgToday) : null,
        [yesterday]: pkgYest ? JSON.parse(pkgYest) : null,
      },
      legacyKeysRemaining: { images: legacyImg.keys.length, pkgs: legacyPkg.keys.length },
      kvBindingOk: true,
    };

    return new Response(JSON.stringify(result, null, 2), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message, kvBindingOk: !!kv }), {
      status: 500, headers: { "Content-Type": "application/json" }
    });
  }
}

// 常见扫描器探测路径：直接 404，不打上游。
// 理由：① 省子请求；② 这类流量会推高 GitHub 对我们共享出口 IP 的滥用计数（实测触发 429）；
// ③ 让统计只反映真实使用。真正合法的路径都是 /v2/...（docker）或 /<owner>/<repo>/...（github），
// 不会以这些根级探测前缀开头。
const JUNK_PATH_PREFIXES = [
  "/.env", "/.git/", "/.aws/", "/.ds_store", "/wp-admin", "/wp-login",
  "/wp-content", "/phpmyadmin", "/xmlrpc.php", "/actuator/", "/hnap1",
  "/vendor/phpunit", "/cgi-bin/", "/solr/", "/console/", "/boaform/",
];

function isJunkPath(pathname) {
  const p = pathname.toLowerCase();
  return JUNK_PATH_PREFIXES.some((prefix) => p.startsWith(prefix));
}

// Docker Hub 官方镜像协议约定：单段 repo 等价于 library/<repo>。
// docker pull docker.51ac.cc/nginx 会请求 /v2/nginx/...，但官方 registry 只服务
// /v2/library/nginx/...，且 auth.docker.io 对 repository:nginx:pull 这种无前缀 scope
// 一律签发 access=[] 的空 token（客户端表现为 insufficient_scope →
// "pull access denied for docker.51ac.cc/nginx"）。在 dockerhub 平台统一规范化，
// 短名与 library 全名行为、缓存、统计全部一致。
function normalizeDockerhubPath(path) {
  return path.replace(/^\/v2\/([^/:]+)\/(manifests|blobs)\//, "/v2/library/$1/$2/");
}

// 根据请求路径提取有意义的日志/统计字段
function buildLog(config, host, path, method, status, ms, rateLimitedCount, backend) {
  // name 是配置表的 key（dockerhub/ghcr/gcr/gar/quay/npm/pypi/github），比 type 更精确
  const base = { ts: new Date().toISOString(), platform: config.name || config.type, host, method, status, ms };
  if (rateLimitedCount) base.rateLimited = rateLimitedCount;

  if (config.type === "docker") {
    // 短名 pull（/v2/nginx）与全名（/v2/library/nginx）合并计数，避免同一镜像拆成两行
    if (config.name === "dockerhub") path = normalizeDockerhubPath(path);
    const mani = path.match(/^\/v2\/(.+)\/manifests\/([^?]+)/);
    if (mani) {
      const ref = mani[2];
      const image = mani[1];
      if (ref.startsWith("sha256:")) {
        // sha256 形式是 Docker 内部二次查询（multi-arch 解析），不计入"用户拉取次数"
        return { ...base, event: "manifest-digest", image, ref: ref.slice(0, 19) + "…" };
      }
      // tag 形式（latest / alpine / 3.19 等）才是真正的一次用户 pull
      const failed = status >= 400;
      const entry = { ...base, event: "manifest", image, ref, failed };
      if (backend) entry.backend = backend;
      return entry;
    }
    const blob = path.match(/^\/v2\/(.+)\/blobs\/(sha256:[a-f0-9]+)/);
    if (blob) {
      // blob 下载失败：上游返回非 200/302 均视为失败
      const failed = status >= 400;
      return { ...base, event: "blob", image: blob[1], digest: blob[2].slice(0, 19) + "…", failed };
    }
    if (path.startsWith("/token")) return { ...base, event: "auth" };
    return null;
  }
  if (config.type === "npm") {
    const pkg = path.match(/^\/(@[^/]+\/[^/?]+|[^/@][^/?]*)/);
    if (pkg) return { ...base, event: "npm-pkg", package: pkg[1], failed: status >= 400 };
  }
  if (config.type === "pypi") {
    const pkg = path.match(/^\/simple\/([^/?]+)/);
    if (pkg) return { ...base, event: "pypi-pkg", package: pkg[1], failed: status >= 400 };
  }
  if (config.type === "github") {
    return { ...base, event: "github-file", path, failed: status >= 400 };
  }
  return null;
}
// ═══════════════════════════════════════════════════════
// ④ 路由解析
// ═══════════════════════════════════════════════════════

function resolveConfig(url, selfHost) {
  const hostname = selfHost.split(":")[0]; // 去掉端口

  // 优先子域名匹配
  for (const [name, cfg] of Object.entries(REGISTRY_CONFIGS)) {
    for (const kw of cfg.subdomainKeywords) {
      if (hostname.startsWith(kw + ".") || hostname === kw) {
        return { config: { ...cfg, name }, strippedPath: url.pathname };
      }
    }
  }

  // 子路径匹配
  for (const [name, cfg] of Object.entries(REGISTRY_CONFIGS)) {
    if (url.pathname.startsWith(cfg.pathPrefix)) {
      const strippedPath = url.pathname.slice(cfg.pathPrefix.length) || "/";
      return { config: { ...cfg, name }, strippedPath };
    }
  }

  return { config: null, strippedPath: "/" };
}

// ═══════════════════════════════════════════════════════
// ⑤ Docker 协议代理（兼容所有 OCI Distribution Spec 平台）
//
//  与旧实现的区别：
//   ① 多上游故障转移：Docker Hub 在 CF 共享出口 IP 上常年 429，命中限流就换上游
//   ② token 自管理：上游之间 token 不通用，跨上游时由 Worker 自己申请 token
//   ③ manifest 边缘缓存：digest 长缓存、tag 短缓存，回源失败时用旧缓存兜底
//   ④ blob 单跳 302：不再多发一次 HEAD 子请求（旧实现每个 blob 要 2 次子请求 + 最多 5s 等待）
// ═══════════════════════════════════════════════════════

// 进程内状态（每个 isolate 一份，用来省掉重复的 token / challenge 请求）
const upstreamCooldown = new Map(); // upstream.name → 冷却截止时间戳
const tokenCache = new Map();       // `${upstream.name}|${repo}` → { token, exp }
const challengeCache = new Map();   // upstream.name → { realm, service, exp }

const COOLDOWN_MS = {
  rateLimited: 10 * 60 * 1000, // 429：Docker Hub 的窗口是 1 小时，冷却 10 分钟足够避开连续失败
  forbidden:    5 * 60 * 1000,
  serverError: 60 * 1000,
  network:     30 * 1000,
};

const UPSTREAM_TIMEOUT_MS = {
  manifest: 12000,      // manifest 很小，12s 还不回来就是不可达
  blobRedirect: 15000,  // blob 只等第一跳 302，不等文件本体
  token: 10000,
};

function cooldownRemaining(up) {
  return Math.max(0, (upstreamCooldown.get(up.name) || 0) - Date.now());
}

// 冷却标记同时写 Cache API：进程内 Map 只在单个 isolate 里有效，
// 而同一个机房有多个 isolate，共享缓存能让整个 POP 只交一次 429 过路费。
function cooldownKey(up) {
  return new Request(`https://cooldown.cache.internal/${up.name}`);
}

function markCooldown(up, ms, reason, ctx) {
  upstreamCooldown.set(up.name, Date.now() + ms);
  if (ctx) {
    cachePut(ctx, cooldownKey(up), new Response("1", { headers: { "Cache-Control": `public, max-age=${Math.ceil(ms / 1000)}` } }));
  }
  if (CONFIG.enableLogs) {
    console.log(JSON.stringify({ ts: new Date().toISOString(), event: "upstream-cooldown", upstream: up.name, ms, reason }));
  }
}

// 解析取源顺序：
//   默认：dockerhub → daocloud → 1ms → ghproxy（manifest 和 blob 一致，gh-proxy 仅最后兜底）
//   可用环境变量覆盖（严格模式，只试列表里的）：
//     DOCKERHUB_UPSTREAMS / BLOB_UPSTREAMS（逗号分隔的 name 或 host）
function resolveUpstreamList(config, env, kind) {
  const all = (config.upstreams || []).slice();
  const isBlob = kind === "blobs";
  const override = config.name === "dockerhub" && env
    ? (isBlob ? env.BLOB_UPSTREAMS : env.DOCKERHUB_UPSTREAMS)
    : null;
  if (!override) return all;

  const names = String(override).split(",").map((s) => s.trim()).filter(Boolean);
  const picked = [];
  for (const token of names) {
    const hit = all.find((u) => u.name === token || new URL(u.registry).host === token);
    if (hit && !picked.includes(hit)) picked.push(hit);
  }
  return picked.length ? picked : all;
}

// 上游候选列表：按用途排好序，并跳过冷却中的上游
async function pickUpstreams(config, env, ctx, kind) {
  const list = resolveUpstreamList(config, env, kind);
  // 进程内冷却 + 同机房共享冷却，两者任一命中就跳过
  const cooling = await Promise.all(list.map(async (u) => {
    if (cooldownRemaining(u) > 0) return true;
    return !!(await cacheMatch(cooldownKey(u)));
  }));
  const ready = list.filter((_, i) => !cooling[i]);
  return ready.length ? ready : list; // 全都在冷却也要试，否则只能直接失败
}

// 解析 WWW-Authenticate: Bearer realm="...",service="..."
function parseChallenge(headerValue) {
  if (!headerValue || !/^\s*bearer/i.test(headerValue)) return null;
  const realm = headerValue.match(/realm="([^"]+)"/i);
  if (!realm) return null;
  const service = headerValue.match(/service="([^"]+)"/i);
  return { realm: realm[1], service: service ? service[1] : null };
}

// 探测上游的 token 端点（tokenUrl 没配或配错时的兜底）
async function discoverChallenge(up) {
  const cached = challengeCache.get(up.name);
  if (cached && cached.exp > Date.now()) return cached;
  try {
    const resp = await fetch(up.registry + "/v2/", { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.token) });
    const ch = parseChallenge(resp.headers.get("WWW-Authenticate"));
    if (ch) {
      const entry = { ...ch, exp: Date.now() + 60 * 60 * 1000 };
      challengeCache.set(up.name, entry);
      return entry;
    }
  } catch (_) { /* 探测失败就当作未知 */ }
  return null;
}

function envBasicAuth(env) {
  if (!env || !env.DOCKERHUB_USERNAME || !env.DOCKERHUB_TOKEN) return null;
  return btoa(`${env.DOCKERHUB_USERNAME}:${env.DOCKERHUB_TOKEN}`);
}

// 向指定上游申请 token（按 repo 缓存到过期前 30s）
async function obtainUpstreamToken(up, repo, challengeHeader, env) {
  if (!repo) return null;
  const key = `${up.name}|${repo}`;
  const now = Date.now();
  const cached = tokenCache.get(key);
  if (cached && cached.exp > now) return cached.token;

  const challenge = parseChallenge(challengeHeader) || (await discoverChallenge(up));
  if (!challenge || !challenge.realm) return null;

  let target;
  try { target = new URL(challenge.realm); } catch (_) { return null; }
  if (challenge.service && !target.searchParams.has("service")) target.searchParams.set("service", challenge.service);
  if (!target.searchParams.has("scope")) target.searchParams.set("scope", `repository:${repo}:pull`);

  const headers = { Accept: "application/json" };
  const basic = up.envAuth ? envBasicAuth(env) : null;
  if (basic) headers.Authorization = "Basic " + basic;

  let resp;
  try { resp = await fetch(target.toString(), { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.token) }); } catch (_) { return null; }
  if (!resp.ok) return null;
  let data;
  try { data = await resp.json(); } catch (_) { return null; }
  const token = data.token || data.access_token;
  if (!token) return null;

  const ttlSec = Math.max(60, Math.min((Number(data.expires_in) || 300) - 30, 600));
  if (tokenCache.size > 500) tokenCache.clear();
  tokenCache.set(key, { token, exp: now + ttlSec * 1000 });
  return token;
}

// ── 缓存工具 ─────────────────────────────────────────
function hashString(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// Docker / containerd 发来的 Accept 顺序可能不同，规范化后再做缓存变体，
// 否则同一种 manifest 会因为头顺序不同而反复击穿缓存
function normalizeAccept(accept) {
  return (accept || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).sort().join(",");
}

// path：已规范化的完整请求路径（含子路径前缀），短名/library 全名归一到同一键
function manifestCacheKey(path, accept) {
  return new Request(`https://manifest.cache.internal${path}?a=${hashString(normalizeAccept(accept))}`);
}

function metadataCacheKey(kind, url, accept) {
  return new Request(`https://metadata.cache.internal/${kind}?u=${encodeURIComponent(url.pathname + url.search)}&a=${hashString(normalizeAccept(accept))}`);
}

async function cacheMatch(key) {
  try { return await caches.default.match(key); } catch (_) { return null; }
}

function cachePut(ctx, key, response) {
  try {
    const p = caches.default.put(key, response).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
    else if (ctx) ctx.waitUntil(p);
  } catch (_) { /* 本地 dev / 环境不支持 cache 时忽略 */ }
}

// 存缓存：用 x-mirror-stored-at 自己控制“新鲜度”
// （Docker Hub / daocloud 的 manifest 响应都没有 Cache-Control，不能靠它）
function storeInCache(ctx, key, body, headers, storeSec, upstream) {
  const stored = new Response(body, { status: 200, headers: new Headers(headers) });
  stored.headers.set("x-mirror-stored-at", String(Date.now()));
  stored.headers.set("x-mirror-upstream", upstream || "cache");
  stored.headers.set("Cache-Control", `public, max-age=${storeSec}`);
  stored.headers.delete("Vary");
  stored.headers.delete("Set-Cookie");
  stored.headers.delete("x-mirror-cache");
  cachePut(ctx, key, stored);
}

// 读缓存：调用方自己用 x-mirror-stored-at 判断新鲜度
// clientMaxAge：给客户端的 Cache-Control（存缓存的 TTL 比它长得多，
// 不能让“7 天存储期”泄漏给客户端/中间缓存，否则 tag manifest 会被缓存很久）
function cacheHitResponse(cached, cacheState, clientMaxAge) {
  const headers = filterResponseHeaders(cached.headers);
  headers.delete("x-mirror-stored-at");
  headers.set("x-mirror-cache", cacheState);
  if (clientMaxAge) headers.set("Cache-Control", `public, max-age=${clientMaxAge}`);
  else headers.delete("Cache-Control");
  return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
}

async function cacheLookup(key, freshSec) {
  const cached = await cacheMatch(key);
  if (!cached) return { hit: null, stale: null };
  const storedAt = Number(cached.headers.get("x-mirror-stored-at") || 0);
  const ageSec = (Date.now() - storedAt) / 1000;
  return ageSec < freshSec ? { hit: cached, stale: null } : { hit: null, stale: cached };
}

function pickHeaders(headers, names) {
  const out = {};
  for (const n of names) {
    const v = headers.get(n);
    if (v) out[n] = v;
  }
  return out;
}

// ── 请求 / 响应处理 ──────────────────────────────────

// 客户端 token 只对 primary 上游有效（/token 只从 primary 签发），
// 转发给镜像上游时必须丢掉客户端的 Authorization，改由 Worker 自己申请。
function buildUpstreamHeaders(original, up, clientAuth) {
  const headers = sanitizeRequestHeaders(original, new URL(up.registry).host);
  if (!(up.primary && clientAuth)) headers.delete("Authorization");
  return headers;
}

async function dockerFetch(up, strippedPath, search, request, headers, opts) {
  const h = new Headers(headers);
  // 需要在 Worker 里缓冲（manifest）或中转 body 的场景统一用 identity：
  // 避免“上游压缩 + 我们缓冲后重发”导致 Content-Encoding 与实际内容不一致
  if (opts.identityEncoding) h.set("Accept-Encoding", "identity");
  const init = {
    method: request.method,
    headers: h,
    redirect: opts.manualRedirect ? "manual" : "follow",
  };
  if (!["GET", "HEAD"].includes(request.method)) init.body = request.body;

  // 上游超时：主上游在国内网络下常常是“不可达”而不是“报错”，
  // 没有超时保护就会一直挂到 CF 的 30s 全局超时，故障转移根本没机会执行。
  // 定时器在拿到响应头后立即清理，不会打断后面的 body 流式传输。
  let timer = null;
  if (opts.timeoutMs) {
    const ctrl = new AbortController();
    init.signal = ctrl.signal;
    timer = setTimeout(() => ctrl.abort("upstream timeout"), opts.timeoutMs);
  }
  try {
    return await fetch(up.registry + strippedPath + search, init);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// blob：直接 302 给客户端去 CDN 下载（大文件不过 Worker，省 CPU 也不占缓存）
// 关键：转成 302 而不是透传 307，因为跨域重定向时客户端会自动丢掉 Authorization，
// 正好满足 S3/CDN 预签名 URL 不能带额外头的要求。
function blobResponse(resp, url, up, proxyBlobs) {
  if (!proxyBlobs && resp.status >= 300 && resp.status < 400) {
    const location = resp.headers.get("Location");
    if (location) {
      let target = location;
      try { target = new URL(location, url.toString()).toString(); } catch (_) {}
      const headers = new Headers();
      headers.set("Location", target);
      headers.set("x-mirror-upstream", up.name);
      headers.set("x-mirror-cache", "BYPASS");
      return new Response(null, { status: 302, headers });
    }
  }
  const headers = filterResponseHeaders(resp.headers);
  headers.set("x-mirror-upstream", up.name);
  headers.set("x-mirror-cache", "BYPASS");
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
}

async function handleDocker(request, url, strippedPath, config, selfHost, env, ctx) {
  // /token → 只向 primary 上游申请（客户端 token 的意义就是给 primary 用）
  if (strippedPath.startsWith("/token")) {
    return await handleDockerToken(request, url, config, env);
  }

  if (!strippedPath.startsWith("/v2/")) {
    return new Response("Docker proxy: invalid path", { status: 400 });
  }

  // Docker Hub 平台：单段 repo 规范化为 library/<repo>（官方只服务带前缀的路径，
  // 且对无前缀 scope 签发空 access token，见 normalizeDockerhubPath 注释）
  const upstreamPath = config.name === "dockerhub" ? normalizeDockerhubPath(strippedPath) : strippedPath;

  const matched = upstreamPath.match(/^\/v2\/(.+?)\/(manifests|blobs)\/([^/]+)$/);
  const repo = matched ? matched[1] : null;
  const kind = matched ? matched[2] : null;
  const ref = matched ? matched[3] : null;
  const isManifest = kind === "manifests";
  const isBlob = kind === "blobs";
  const isDigestRef = !!ref && ref.startsWith("sha256:");
  const clientAuth = request.headers.get("Authorization");
  const proxyBlobs = config.proxyBlobs || String((env && env.PROXY_BLOBS) || "") === "true";

  // ── manifest 缓存（只缓存匿名 GET：带 Authorization 的请求不缓存，避免私库内容串号）──
  const cacheable = isManifest && request.method === "GET" && !clientAuth;
  let cacheKey = null;
  let staleCopy = null;
  if (cacheable) {
    // 缓存键用规范化后的路径：docker.51ac.cc/nginx 与 /library/nginx 共享同一份缓存
    const prefixLen = url.pathname.length - strippedPath.length;
    cacheKey = manifestCacheKey(url.pathname.slice(0, prefixLen) + upstreamPath, request.headers.get("Accept"));
    const cached = await cacheMatch(cacheKey);
    if (cached) {
      const ageSec = (Date.now() - Number(cached.headers.get("x-mirror-stored-at") || 0)) / 1000;
      // digest 寻址的内容不可变，缓存里有就直接用，不管多旧
      if (isDigestRef || ageSec < CONFIG.manifestTagFreshSec) {
        return cacheHitResponse(cached, "HIT", isDigestRef ? 86400 : CONFIG.manifestTagFreshSec);
      }
      staleCopy = cached; // 过期副本：回源失败时拿它兜底
    }
  }

  // 只有 GET/HEAD 做故障转移：PUT/POST/PATCH 是 push 请求，重试可能写坏仓库
  const canFailover = request.method === "GET" || request.method === "HEAD";
  // blob 和 manifest 用不同的取源顺序（见 REGISTRY_CONFIGS.dockerhub.blobUpstreams 注释）
  const candidates = await pickUpstreams(config, env, ctx, isBlob ? "blobs" : "manifests");
  const list = canFailover ? candidates : candidates.slice(0, 1);

  // 记录“被上游限流”的次数：即使故障转移后最终返回 200，也要让首页能看到
  // Docker Hub 到底把我们挡了多少次（这是判断该不该配账号/换顺序的依据）
  const rateLimitedBy = [];
  const finish = (r) => {
    if (rateLimitedBy.length) r.headers.set("x-mirror-ratelimited", rateLimitedBy.join(","));
    return r;
  };

  let firstError = null;
  for (const up of list) {
    const headers = buildUpstreamHeaders(request.headers, up, clientAuth);
    let resp;
    try {
      resp = await dockerFetch(up, upstreamPath, url.search, request, headers, {
        manualRedirect: isBlob && !proxyBlobs,
        identityEncoding: isManifest || proxyBlobs,
        timeoutMs: isManifest ? UPSTREAM_TIMEOUT_MS.manifest : UPSTREAM_TIMEOUT_MS.blobRedirect,
      });
    } catch (e) {
      markCooldown(up, COOLDOWN_MS.network, "network:" + e.message, ctx);
      firstError = firstError || new Response(`upstream ${up.name} unreachable: ${e.message}`, { status: 502 });
      continue;
    }

    // 401：用 Worker 自己申请的 token 再试一次
    // （覆盖 token 过期、以及跨上游时客户端 token 根本不被接受的情况）
    if (resp.status === 401 && repo) {
      const token = await obtainUpstreamToken(up, repo, resp.headers.get("WWW-Authenticate"), env);
      if (token) {
        const retryHeaders = new Headers(headers);
        retryHeaders.set("Authorization", "Bearer " + token);
        try {
          const retry = await dockerFetch(up, upstreamPath, url.search, request, retryHeaders, {
            manualRedirect: isBlob && !proxyBlobs,
            identityEncoding: isManifest || proxyBlobs,
            timeoutMs: isManifest ? UPSTREAM_TIMEOUT_MS.manifest : UPSTREAM_TIMEOUT_MS.blobRedirect,
          });
          if (retry.status !== 401) resp = retry;
        } catch (_) { /* 保持原 401 */ }
      }
    }

    // 换上游：限流 / 拒绝 / 上游故障
    if (resp.status === 429 || resp.status === 403 || resp.status >= 500) {
      const ms = resp.status === 429 ? COOLDOWN_MS.rateLimited
        : resp.status === 403 ? COOLDOWN_MS.forbidden
          : COOLDOWN_MS.serverError;
      markCooldown(up, ms, "status:" + resp.status, ctx);
      if (resp.status === 429) rateLimitedBy.push(up.name);
      firstError = firstError || resp;
      continue;
    }
    // 404 可能只是这个镜像上游没同步，继续试下一个；
    // 401 在“Worker 自己的 token 重试后仍失败”时也换上游：典型是上游对无
    // library 前缀的 scope 签发 access=[] 空 token（insufficient_scope），
    // 而镜像上游能正常处理 —— 不换就只能把 401 透传给客户端导致 pull 失败。
    // blob 的 401 同理（镜像可能拒绝代理某个仓库），而 blob 是内容寻址的，换源无风险。
    // （repo 为空的 401 是 /v2/ 挑战响应，必须原样透传，不参与轮换）
    if (list.length > 1 && (resp.status === 404 || (resp.status === 401 && repo))) {
      firstError = firstError || resp;
      continue;
    }

    // ── blob：直接 302 到 CDN ──
    if (isBlob) return finish(blobResponse(resp, url, up, proxyBlobs));

    // ── manifest：命中后写缓存 ──
    if (resp.status === 200 && isManifest) {
      const body = await resp.arrayBuffer();
      const headers = filterResponseHeaders(resp.headers);
      headers.delete("Content-Encoding"); // 上面用的是 identity，防止上游仍然压缩导致头实不符
      headers.set("x-mirror-upstream", up.name);
      headers.set("x-mirror-cache", "MISS");
      if (cacheable) {
        headers.set("Vary", "Accept");
        headers.set("Cache-Control", `public, max-age=${isDigestRef ? 86400 : CONFIG.manifestTagFreshSec}`);
      }
      if (cacheable && cacheKey) {
        storeInCache(ctx, cacheKey, body, headers, isDigestRef ? CONFIG.manifestDigestStoreSec : CONFIG.manifestTagStoreSec, up.name);
      }
      return finish(new Response(body, { status: 200, headers }));
    }

    // 其它状态（401/404/400…）原样透传，并把 WWW-Authenticate 的 realm 指回自己的 /token
    const passthrough = filterResponseHeaders(resp.headers);
    passthrough.set("x-mirror-upstream", up.name);
    passthrough.set("x-mirror-cache", "BYPASS");
    const wwwAuth = resp.headers.get("WWW-Authenticate");
    if (wwwAuth) {
      passthrough.set("WWW-Authenticate", wwwAuth.replace(/realm="https?:\/\/[^"]+"/i, `realm="https://${selfHost}/token"`));
    }
    return finish(new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: passthrough }));
  }

  // ── 全部上游都失败 ──
  // 有旧缓存就用旧缓存兜底：用户宁愿拿到几分钟前的 manifest，也不想看到 429
  if (staleCopy) return finish(cacheHitResponse(staleCopy, "STALE", CONFIG.manifestTagFreshSec));
  if (firstError) {
    const headers = filterResponseHeaders(firstError.headers);
    headers.set("x-mirror-cache", "MISS");
    headers.set("x-mirror-error", "all-upstreams-failed");
    headers.set("x-mirror-cooldown", list.map((u) => `${u.name}:${Math.round(cooldownRemaining(u) / 1000)}s`).join(","));
    // firstError 是 401 时，WWW-Authenticate 的 realm 必须指回自己的 /token，
    // 否则客户端会拿着上游 realm 直连 auth.docker.io（绕过账号提额与 scope 规范化）
    const wwwAuth = firstError.headers.get("WWW-Authenticate");
    if (wwwAuth) headers.set("WWW-Authenticate", wwwAuth.replace(/realm="https?:\/\/[^"]+"/i, `realm="https://${selfHost}/token"`));
    return finish(new Response(firstError.body, { status: firstError.status, statusText: firstError.statusText, headers }));
  }
  return new Response("No upstream available", { status: 502 });
}

// /token：客户端从这里拿 primary 上游的 token
async function handleDockerToken(request, url, config, env) {
  const list = config.upstreams || [];
  const primary = list.find((u) => u.primary) || list[0];
  if (!primary) return new Response("Docker proxy: no upstream configured", { status: 502 });

  let tokenUrl = primary.tokenUrl;
  if (!tokenUrl) {
    const ch = await discoverChallenge(primary);
    if (ch) tokenUrl = ch.realm;
  }
  if (!tokenUrl) return new Response("Docker proxy: cannot determine token endpoint", { status: 502 });

  let target;
  try { target = new URL(tokenUrl); } catch (_) { return new Response("Docker proxy: bad token endpoint", { status: 502 }); }
  for (const [k, v] of url.searchParams) if (!target.searchParams.has(k)) target.searchParams.set(k, v);
  if (!target.searchParams.has("service") && primary.service) target.searchParams.set("service", primary.service);

  // Docker Hub：客户端可能用短名 scope（repository:nginx:pull）申请 token，
  // 而 auth.docker.io 对无 library 前缀的 scope 一律签发 access=[] 的空 token，
  // 客户端拿着它请求 manifest 会得到 insufficient_scope → "pull access denied"。
  // 单段 repo 在 docker.io 语义里就等于 library/<repo>，规范化后再向上游申请。
  if (config.name === "dockerhub" && target.searchParams.has("scope")) {
    const scopes = target.searchParams.getAll("scope").map((s) =>
      s.replace(/repository:([^/:()\s]+):/g, (m, name) => `repository:library/${name}:`)
    );
    target.searchParams.delete("scope");
    for (const s of scopes) target.searchParams.append("scope", s);
  }

  const headers = sanitizeRequestHeaders(request.headers, target.host);
  // 配了 Docker Hub 账号就把匿名请求升级成账号请求：
  // 认证额度按账号算（200 次/6h），不用再和全 CF 用户抢共享出口 IP 的 100 次/小时
  if (primary.envAuth && !headers.get("Authorization")) {
    const basic = envBasicAuth(env);
    if (basic) headers.set("Authorization", "Basic " + basic);
  }

  const resp = await fetch(target.toString(), { method: request.method, headers, redirect: "follow" });
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: filterResponseHeaders(resp.headers),
  });
}

// 诊断端点：实时探测每个 Docker Hub 上游，把限流响应头原样返回
//   用法：curl https://docker.51ac.cc/api/diag
//   （每次调用会在各上游产生 1 次 hello-world manifest 请求）
//
// 加 ?repo=library/nginx&blob=sha256:xxx 可以额外探测“各上游交给 Worker 的 blob CDN 是哪个”：
//   curl 'https://docker.51ac.cc/api/diag?repo=library/nginx&blob=sha256:xxx'
//   这个很重要：镜像类上游会按“请求方地理位置”返回不同 CDN，Worker 在海外拿到的
//   可能是指向 CloudFront 的地址（国内不可用），而客户端直接问却是另一个 CDN。
async function handleDiagApi(url, env, ctx) {
  // 探测会真实打上游（每次调用消耗 1 次 Docker Hub 账号额度，200 次/6h），
  // 且首页状态灯会自动拉取 —— 结果缓存 300s，同一时段反复看不重复烧额度。
  // repo/blob 参数不同的探测分开缓存。
  const diagKey = new Request(`https://diag.cache.internal${url.pathname}${url.search}`);
  const { hit } = await cacheLookup(diagKey, 300);
  if (hit) return cacheHitResponse(hit, "HIT", 300);

  const repo = url.searchParams.get("repo") || "library/hello-world";
  const blobDigest = url.searchParams.get("blob");
  const accept = "application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json";
  const results = [];

  for (const up of REGISTRY_CONFIGS.dockerhub.upstreams || []) {
    const row = { upstream: up.name, registry: up.registry, cooldownSec: Math.round(cooldownRemaining(up) / 1000), ok: false };
    try {
      const target = `${up.registry}/v2/${repo}/manifests/latest`;
      const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.manifest);
      let resp = await fetch(target, { headers: { Accept: accept }, redirect: "follow", signal });
      row.firstStatus = resp.status;
      if (resp.status === 401) {
        const ch = parseChallenge(resp.headers.get("WWW-Authenticate")) || (await discoverChallenge(up));
        row.tokenRealm = ch ? ch.realm : null;
        const token = await obtainUpstreamToken(up, repo, resp.headers.get("WWW-Authenticate"), env);
        row.tokenOk = !!token;
        if (token) {
          resp = await fetch(target, { headers: { Accept: accept, Authorization: "Bearer " + token }, redirect: "follow", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.manifest) });
        }
      }
      row.status = resp.status;
      row.ok = resp.status === 200;
      row.ratelimit = pickHeaders(resp.headers, [
        "ratelimit-limit", "ratelimit-remaining", "docker-ratelimit-source",
        "x-ratelimit-limit", "x-ratelimit-remaining", "retry-after",
      ]);
      try { if (resp.body) await resp.body.cancel(); } catch (_) {}

      // 额外探测 blob：只看 302 指向哪个 CDN（不把预签名 URL 整个回显）
      if (blobDigest) {
        const token = await obtainUpstreamToken(up, repo, null, env);
        const bh = { Accept: "*/*" };
        if (token) bh.Authorization = "Bearer " + token;
        try {
          const br = await fetch(`${up.registry}/v2/${repo}/blobs/${blobDigest}`, {
            headers: bh,
            redirect: "manual",
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.blobRedirect),
          });
          const loc = br.headers.get("Location");
          row.blob = { status: br.status, cdnHost: loc ? new URL(loc, up.registry).host : null };
          try { if (br.body) await br.body.cancel(); } catch (_) {}
        } catch (e) {
          row.blob = { error: e.message };
        }
      }
    } catch (e) {
      row.error = e.message;
    }
    results.push(row);
  }

  const body = JSON.stringify({
    ts: new Date().toISOString(),
    repo,
    blobDigest: blobDigest || null,
    dockerHubAuth: !!(env && env.DOCKERHUB_USERNAME),
    upstreamOverride: (env && env.DOCKERHUB_UPSTREAMS) || null,
    blobOverride: (env && env.BLOB_UPSTREAMS) || null,
    proxyBlobs: String((env && env.PROXY_BLOBS) || "") === "true",
    upstreams: results,
  }, null, 2);
  const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" };
  if (ctx) storeInCache(ctx, diagKey, body, headers, 300, "diag");
  return new Response(body, { headers });
}

// ═══════════════════════════════════════════════════════
// ⑥ npm 代理
// ═══════════════════════════════════════════════════════

async function handleNpm(request, url, strippedPath, config, selfHost, env, ctx) {
  const { upstream, rewriteTarballUrls } = config;
  const targetUrl = upstream.registry + strippedPath + url.search;
  const upstreamHost = new URL(upstream.registry).host;

  // 元数据（JSON）缓存：tarball 是本域名下的路径，体积大且不可变，不入缓存
  const isMetadata = !strippedPath.endsWith(".tgz");
  const cacheable = isMetadata && request.method === "GET" && !request.headers.get("Authorization");
  let cacheKey = null;
  let staleCopy = null;
  if (cacheable) {
    cacheKey = metadataCacheKey("npm", url, request.headers.get("Accept"));
    const { hit, stale } = await cacheLookup(cacheKey, CONFIG.metadataFreshSec);
    if (hit) return cacheHitResponse(hit, "HIT", CONFIG.metadataFreshSec);
    staleCopy = stale;
  }

  const resp = await fetchUpstream(targetUrl, request, upstreamHost, { identityEncoding: true });
  const headers = filterResponseHeaders(resp.headers);
  const ct = resp.headers.get("Content-Type") || "";

  // 上游挂了/被限流：能用旧缓存就用旧缓存
  if (staleCopy && (resp.status === 429 || resp.status >= 500)) {
    return cacheHitResponse(staleCopy, "STALE", CONFIG.metadataFreshSec);
  }

  // JSON 响应（包元数据）中的 tarball URL 需要改写，否则客户端会直接去 npmjs.org 下载
  if (rewriteTarballUrls && ct.includes("application/json") && resp.status === 200) {
    const text = await resp.text();
    const selfBase = `https://${selfHost}`;
    // 同时替换 https:// 和 http:// 变体，避免旧包元数据里的 http 链接漏掉
    const rewritten = text
      .replaceAll("https://" + upstreamHost, selfBase)
      .replaceAll("http://"  + upstreamHost, selfBase);
    headers.set("Content-Type", "application/json; charset=utf-8");
    dropStaleBodyHeaders(headers); // 改写后长度/编码/ETag 全部失效
    if (cacheable && cacheKey) storeInCache(ctx, cacheKey, rewritten, headers, CONFIG.metadataStoreSec, "npm");
    return new Response(rewritten, { status: 200, headers });
  }

  return new Response(resp.body, { status: resp.status, headers });
}

// ═══════════════════════════════════════════════════════
// ⑦ PyPI 代理
// ═══════════════════════════════════════════════════════

async function handlePypi(request, url, strippedPath, config, selfHost, env, ctx) {
  const { upstream, rewriteDownloadUrls } = config;

  // /packages/ 实际文件由 files.pythonhosted.org 提供，302 重定向最省流量
  if (strippedPath.startsWith("/packages/")) {
    const fileUrl = upstream.files + strippedPath + url.search;
    return Response.redirect(fileUrl, 302);
  }

  const targetUrl = upstream.registry + strippedPath + url.search;
  const upstreamHost = new URL(upstream.registry).host;

  // Simple API 的 HTML / JSON 元数据缓存（包文件已在上面 302 走了）
  const cacheable = request.method === "GET" && !request.headers.get("Authorization");
  let cacheKey = null;
  let staleCopy = null;
  if (cacheable) {
    cacheKey = metadataCacheKey("pypi", url, request.headers.get("Accept"));
    const { hit, stale } = await cacheLookup(cacheKey, CONFIG.metadataFreshSec);
    if (hit) return cacheHitResponse(hit, "HIT", CONFIG.metadataFreshSec);
    staleCopy = stale;
  }

  const resp = await fetchUpstream(targetUrl, request, upstreamHost, { identityEncoding: true });
  const headers = filterResponseHeaders(resp.headers);
  const ct = resp.headers.get("Content-Type") || "";

  if (staleCopy && (resp.status === 429 || resp.status >= 500)) {
    return cacheHitResponse(staleCopy, "STALE", CONFIG.metadataFreshSec);
  }

  // Simple API（HTML）/ JSON API 中的下载链接改写
  if (rewriteDownloadUrls && resp.status === 200 && (ct.includes("text/html") || ct.includes("application/json") || ct.includes("application/vnd.pypi"))) {
    const text = await resp.text();
    const rewritten = text
      .replaceAll("https://files.pythonhosted.org", `https://${selfHost}`)
      .replaceAll("https://pypi.org", `https://${selfHost}`);
    headers.set("Content-Type", ct);
    dropStaleBodyHeaders(headers); // 改写后长度/编码/ETag 全部失效
    if (cacheable && cacheKey) storeInCache(ctx, cacheKey, rewritten, headers, CONFIG.metadataStoreSec, "pypi");
    return new Response(rewritten, { status: 200, headers });
  }

  return new Response(resp.body, { status: resp.status, headers });
}

// ═══════════════════════════════════════════════════════
// ⑧ GitHub 文件代理
// ═══════════════════════════════════════════════════════

async function handleGithub(request, url, strippedPath, config, selfHost, env, ctx) {
  const { upstream } = config;

  // raw 文件：rawOnly 时整个 host 都是 raw（纯域名替换），否则以 /raw/ 开头
  const isRaw = config.rawOnly || strippedPath.startsWith("/raw/");
  if (isRaw) {
    const rawPath = config.rawOnly ? strippedPath : strippedPath.replace(/^\/raw/, "");
    const targetUrl = upstream.raw + rawPath + url.search;
    return await proxyGithubFile(request, targetUrl, new URL(upstream.raw).host, { raw: true, ctx });
  }

  if (
    strippedPath.includes("/releases/download/") ||
    strippedPath.includes("/archive/") ||
    strippedPath.includes("/zipball/") ||
    strippedPath.includes("/tarball/")
  ) {
    // Release 资产 / 源码包：实测国内直连很快（release-assets 2.2MB/s、codeload 5MB/s），
    // 所以直接把 302 透传给客户端，大文件不过 Worker
    const targetUrl = upstream.main + strippedPath + url.search;
    return await proxyGithubFile(request, targetUrl, "github.com", { ctx });
  }

  // 其他路径直接代理 github.com
  const targetUrl = upstream.main + strippedPath + url.search;
  return await proxyGithubFile(request, targetUrl, "github.com", { ctx });
}

async function proxyGithubFile(request, targetUrl, upstreamHost, opts = {}) {
  // raw 文件：小文件加边缘缓存（安装脚本、配置、脚本类常被反复拉）
  const canCache = opts.raw && request.method === "GET" && !request.headers.get("Authorization");
  let cacheKey = null;
  let staleCopy = null;
  if (canCache) {
    cacheKey = metadataCacheKey("gh-raw", new URL(targetUrl), request.headers.get("Accept"));
    const { hit, stale } = await cacheLookup(cacheKey, CONFIG.rawFreshSec);
    if (hit) return cacheHitResponse(hit, "HIT", CONFIG.rawFreshSec);
    staleCopy = stale;
  }

  // 用 GET + redirect:manual 一次请求同时处理两种情况：
  //   - 302/301 → 直接把 Location 作为 302 返回给客户端（大文件不过 Worker）
  //   - 200     → 直接流式透传（raw 文件等小文件）
  const resp = await fetch(targetUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: sanitizeRequestHeaders(request.headers, upstreamHost),
    redirect: "manual",
  });

  if (resp.status === 301 || resp.status === 302 || resp.status === 307 || resp.status === 308) {
    const location = resp.headers.get("Location");
    if (location) {
      // 解析相对 Location，否则客户端拿到相对地址会拼错
      let target = location;
      try { target = new URL(location, targetUrl).toString(); } catch (_) {}
      return Response.redirect(target, 302);
    }
  }

  const headers = filterResponseHeaders(resp.headers);
  headers.set("x-mirror-cache", "BYPASS");

  // 上游挂了：能用旧缓存就用旧缓存
  if (staleCopy && (resp.status === 429 || resp.status >= 500)) {
    return cacheHitResponse(staleCopy, "STALE", CONFIG.rawFreshSec);
  }

  // 只缓存小文件（脚本/配置），大文件走流式不占缓存
  const size = Number(resp.headers.get("Content-Length") || 0);
  if (cacheKey && resp.status === 200 && size > 0 && size <= CONFIG.rawCacheMaxBytes) {
    const buf = await resp.arrayBuffer();
    headers.set("x-mirror-cache", "MISS");
    const body = new Response(buf, { status: 200, headers });
    storeInCache(opts.ctx, cacheKey, buf, headers, CONFIG.rawStoreSec, "github-raw");
    return body;
  }

  return new Response(resp.body, {
    status: resp.status,
    headers,
  });
}

// ═══════════════════════════════════════════════════════
// ⑨ 工具函数
// ═══════════════════════════════════════════════════════

async function fetchUpstream(targetUrl, originalRequest, upstreamHost, opts) {
  const headers = sanitizeRequestHeaders(originalRequest.headers, upstreamHost);
  // 需要在 Worker 里缓冲并改写 body 的场景（npm/pypi 元数据）用 identity:
  // 否则“上游压缩 + 我们解压改写”会让 Content-Encoding 和实际内容对不上
  if (opts && opts.identityEncoding) headers.set("Accept-Encoding", "identity");
  const req = new Request(targetUrl, {
    method: originalRequest.method,
    headers,
    body: ["GET", "HEAD"].includes(originalRequest.method) ? null : originalRequest.body,
    redirect: "follow",
  });
  return await fetch(req);
}

function sanitizeRequestHeaders(original, newHost) {
  const headers = new Headers(original);
  headers.set("Host", newHost);
  // 移除 CF 注入头，避免上游混淆或泄露代理信息
  [
    "cf-connecting-ip", "cf-ipcountry", "cf-ray", "cf-visitor",
    "cf-ew-via", "x-forwarded-for", "x-real-ip", "x-forwarded-proto",
  ].forEach((h) => headers.delete(h));
  return headers;
}

function filterResponseHeaders(original) {
  const headers = new Headers();
  // 这些头由 CF / 浏览器自动处理，手动透传会报错或产生歧义
  const skip = new Set([
    "transfer-encoding", "connection", "keep-alive",
    "upgrade", "proxy-authenticate", "proxy-authorization",
    "te", "trailer",
    // 上游 cookie不能透给客户端（实测 auth.docker.io 会下发 __cf_bm，
    // 而它的 Domain 是 auth.docker.io，透传后行为不可预期）
    "set-cookie", "set-cookie2",
  ]);
  for (const [k, v] of original.entries()) {
    if (!skip.has(k.toLowerCase())) headers.set(k, v);
  }
  return headers;
}

// body 被改写过（长度一定变了）后必须丢弃这几个头，否则客户端会按错的长度/编码解析
function dropStaleBodyHeaders(headers) {
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  headers.delete("ETag");
  return headers;
}

// ═══════════════════════════════════════════════════════
// ⑩ 首页（含实时统计面板）
// ═══════════════════════════════════════════════════════

async function renderHomePage(selfHost) {
  // 从当前访问的 host 推断根域名，自动适配任意部署域名
  // 例：docker.example.com → rootDomain = example.com
  // 例：universal-mirror-proxy.xxx.workers.dev → 直接用 selfHost 作为单域名模式
  const parts = selfHost.split(".");
  const rootDomain = parts.length >= 2 ? parts.slice(-2).join(".") : selfHost;
  const D = {
    docker: `docker.${rootDomain}`,
    ghcr:   `ghcr.${rootDomain}`,
    gcr:    `gcr.${rootDomain}`,
    gar:    `gar.${rootDomain}`,
    quay:   `quay.${rootDomain}`,
    npm:    `npm.${rootDomain}`,
    pypi:   `pypi.${rootDomain}`,
    github: `gh.${rootDomain}`,
    raw:    `raw.${rootDomain}`,
  };

  const html = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex,nofollow">
<title>Universal Mirror Proxy </title>
<style>
:root{--bg:#0f1117;--card:#1a1d27;--card2:#1e2235;--border:#2a2d3e;--accent:#5b8af5;--accent2:#4ade80;--text:#e2e8f0;--muted:#8892a4;--code-bg:#0d1117;--danger:#f87171;--warn:#fbbf24}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;padding:2rem 1rem;line-height:1.6}
.container{max-width:920px;margin:0 auto}
h1{font-size:1.6rem;font-weight:700;color:var(--accent);margin-bottom:.2rem}
.subtitle{color:var(--muted);margin-bottom:1.5rem;font-size:.9rem}
/* 统计面板 */
.stats-panel{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem 1.5rem;margin-bottom:1.5rem}
.stats-panel h2{font-size:.95rem;font-weight:600;margin-bottom:1rem;color:var(--text);display:flex;align-items:center;gap:.5rem}
.kpi-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:.75rem;margin-bottom:1.25rem}
.kpi-row.mini{margin-top:-.75rem}
.kpi-row.mini .kpi{padding:.5rem .8rem}
.kpi-row.mini .kpi-val{font-size:1.05rem}
.seg{display:inline-flex;gap:2px;background:var(--card);border:1px solid var(--border);border-radius:6px;padding:2px;margin-left:auto}
.seg button{background:transparent;border:0;color:var(--muted);font-size:.72rem;padding:2px 9px;border-radius:4px;cursor:pointer;font-family:inherit}
.seg button.on{background:var(--accent);color:#fff}
.recent-item{display:flex;align-items:center;gap:.5rem;font-size:.8rem;margin-bottom:.42rem}
.recent-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.recent-time{color:var(--muted);font-size:.72rem;white-space:nowrap}
.kpi{background:var(--card2);border:1px solid var(--border);border-radius:8px;padding:.85rem 1rem}
.kpi-val{font-size:1.6rem;font-weight:700;color:var(--accent);line-height:1}
.kpi-label{font-size:.75rem;color:var(--muted);margin-top:.3rem}
.chart-row{display:grid;grid-template-columns:1fr 1fr;gap:1rem;margin-bottom:1.25rem}
@media(max-width:600px){.chart-row{grid-template-columns:1fr}}
.chart-box{background:var(--card2);border:1px solid var(--border);border-radius:8px;padding:.85rem 1rem}
.chart-title{font-size:.78rem;color:var(--muted);margin-bottom:.6rem;font-weight:500}
.bar-row{display:flex;align-items:center;gap:.5rem;margin-bottom:.4rem;font-size:.8rem}
.bar-label{min-width:90px;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
.bar-track{flex:1;height:8px;background:var(--border);border-radius:4px;overflow:hidden}
.bar-fill{height:100%;border-radius:4px;background:var(--accent);transition:width .6s ease}
.bar-num{min-width:28px;text-align:right;color:var(--muted)}
.day-chart{display:flex;align-items:flex-end;gap:3px;height:60px;margin-bottom:.4rem}
.day-bar{flex:1;border-radius:3px 3px 0 0;background:var(--accent);opacity:.7;min-height:2px;transition:height .4s ease;cursor:pointer;position:relative}
.day-bar:hover{opacity:1}
.day-bar .tip{display:none;position:absolute;bottom:110%;left:50%;transform:translateX(-50%);background:#1e2235;border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:.72rem;white-space:nowrap;pointer-events:none}
.day-bar:hover .tip{display:block}
.day-labels{display:flex;gap:3px;font-size:.65rem;color:var(--muted)}
.day-label{flex:1;text-align:center}
.status-dot{width:8px;height:8px;border-radius:50%;background:var(--accent2);display:inline-block;margin-right:4px;animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.loading{color:var(--muted);font-size:.85rem;padding:.5rem 0}
.err{color:var(--danger);font-size:.8rem}
/* 使用说明 */
.section{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:1.1rem 1.4rem;margin-bottom:1rem}
.section h2{font-size:.95rem;font-weight:600;margin-bottom:.85rem;display:flex;align-items:center;gap:.5rem}
.badge{font-size:.68rem;background:var(--accent);color:#fff;border-radius:4px;padding:1px 6px;font-weight:500}
pre{background:var(--code-bg);border:1px solid var(--border);border-radius:6px;padding:.65rem .9rem;font-size:.8rem;overflow-x:auto;color:#a8d8a8;margin:.4rem 0}
.note{font-size:.78rem;color:var(--muted);margin-top:.4rem}
table{width:100%;border-collapse:collapse;font-size:.82rem}
td,th{padding:.45rem .7rem;border-bottom:1px solid var(--border);text-align:left}
th{color:var(--muted);font-weight:500;font-size:.75rem;text-transform:uppercase}
code{background:var(--code-bg);border:1px solid var(--border);border-radius:4px;padding:1px 5px;font-size:.8rem;color:#7dd3fc}
</style>
</head>
<body>
<div class="container">
  <h1>🌐 Universal Mirror Proxy </h1>
  <p class="subtitle">Cloudflare Workers · 多平台镜像加速代理</p>

  <!-- 统计面板 -->
  <div class="stats-panel">
    <h2><span class="status-dot" id="health-dot" title="上游健康加载中…"></span>拉取统计 <span style="font-size:.75rem;color:var(--muted);font-weight:400" id="update-time"></span><span id="upstream-dots" style="margin-left:.5rem"></span>
      <a href="/api/diag" style="margin-left:auto;font-size:.72rem;font-weight:400;color:var(--accent);text-decoration:none">上游健康诊断 →</a></h2>
    <div id="stats-content"><p class="loading">加载统计数据…</p></div>
  </div>

  <!-- 使用说明 -->
  <div class="section">
    <h2>🐳 Docker Hub <span class="badge">OCI</span></h2>
    <pre># /etc/docker/daemon.json
{
  "registry-mirrors": ["https://${D.docker}"]
}
sudo systemctl daemon-reload && sudo systemctl restart docker
docker pull nginx:latest</pre>
    <p class="note">直接 pull（短名已支持，<code>library/</code> 前缀可省）：<code>docker pull ${D.docker}/nginx:latest</code>，全名写法 <code>${D.docker}/library/nginx:latest</code> 同样可用，两者共享缓存与统计。</p>
  </div>
  <div class="section">
    <h2>📦 GHCR / GCR / GAR / Quay <span class="badge">OCI</span></h2>
    <pre>docker pull ${D.ghcr}/&lt;owner&gt;/&lt;image&gt;:&lt;tag&gt;
docker pull ${D.gcr}/google-containers/pause:3.9
docker pull ${D.gar}/&lt;project&gt;/&lt;repo&gt;/&lt;image&gt;:&lt;tag&gt;
docker pull ${D.quay}/&lt;namespace&gt;/&lt;image&gt;:&lt;tag&gt;</pre>
  </div>
  <div class="section">
    <h2>📦 npm / PyPI <span class="badge">包管理器</span></h2>
    <pre>npm config set registry https://${D.npm}
pip config set global.index-url https://${D.pypi}/simple</pre>
  </div>
  <div class="section">
    <h2>🐙 GitHub 文件下载 <span class="badge">Raw / Release</span></h2>
    <pre># raw 文件：直接换域名（raw.githubusercontent.com 国内直连不可用）
https://raw.githubusercontent.com/owner/repo/main/install.sh
        ↓
https://${D.raw}/owner/repo/main/install.sh

# Release 附件 / 源码包：换掉 github.com 即可
https://${D.github}/owner/repo/releases/download/v1.0.0/file.tar.gz
https://${D.github}/owner/repo/archive/refs/heads/main.zip</pre>
    <p class="note">等价写法：<code>${D.github}/raw/owner/repo/main/file</code>。raw 小文件有边缘缓存，重复拉很快。</p>
  </div>
  <div class="section">
    <h2>🗺️ 子域名路由</h2>
    <table>
      <tr><th>子域名</th><th>代理目标</th></tr>
      <tr><td><code>${D.docker}</code></td><td>registry-1.docker.io</td></tr>
      <tr><td><code>${D.ghcr}</code></td><td>ghcr.io</td></tr>
      <tr><td><code>${D.gcr}</code></td><td>gcr.io</td></tr>
      <tr><td><code>${D.gar}</code></td><td>us-docker.pkg.dev</td></tr>
      <tr><td><code>${D.quay}</code></td><td>quay.io</td></tr>
      <tr><td><code>${D.npm}</code></td><td>registry.npmjs.org</td></tr>
      <tr><td><code>${D.pypi}</code></td><td>pypi.org</td></tr>
      <tr><td><code>${D.github}</code></td><td>github.com（Release / Archive）</td></tr>
      <tr><td><code>${D.raw}</code></td><td>raw.githubusercontent.com</td></tr>
    </table>
  </div>
</div>

<script>
const PLATFORM_COLORS = {dockerhub:'#5b8af5',docker:'#5b8af5',npm:'#f59e0b',pypi:'#4ade80',github:'#f472b6',ghcr:'#818cf8',gcr:'#34d399',gar:'#fb923c',quay:'#a78bfa',daocloud:'#22d3ee','1ms':'#a3e635',ghproxy:'#e879f9'};
const PLATFORM_LABEL = {dockerhub:'Docker Hub',docker:'Docker Hub',npm:'npm',pypi:'PyPI',github:'GitHub',ghcr:'GHCR',gcr:'GCR',gar:'GAR',quay:'Quay'};

async function loadStats() {
  try {
    const r = await fetch('/api/stats');
    const data = await r.json();
    if (data.error) { document.getElementById('stats-content').innerHTML = '<p class="err">⚠ ' + data.error + '</p>'; return; }
    renderStats(data);
    document.getElementById('update-time').textContent = '· 刚刚更新';
  } catch(e) {
    document.getElementById('stats-content').innerHTML = '<p class="err">⚠ 获取统计失败：' + e.message + '</p>';
  }
}

function ago(iso) {
  if (!iso) return '';
  const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 60) return Math.round(sec) + ' 秒前';
  if (sec < 3600) return Math.round(sec / 60) + ' 分钟前';
  if (sec < 86400) return (sec / 3600).toFixed(1) + ' 小时前';
  return Math.round(sec / 86400) + ' 天前';
}

let lastStats = null;
let imgView = 'today';
function setImgView(v) { imgView = v; if (lastStats) renderStats(lastStats); }
let beView = 'today';
function setBeView(v) { beView = v; if (lastStats) renderStats(lastStats); }
let pkgView = 'today';
function setPkgView(v) { pkgView = v; if (lastStats) renderStats(lastStats); }

// 上游健康状态灯：数据来自 /api/diag（服务端缓存 300s，不重复烧账号额度）
async function loadDiag() {
  try {
    const r = await fetch('/api/diag');
    const d = await r.json();
    if (!d.upstreams) return;
    const name = {dockerhub:'Docker Hub(官方)',daocloud:'DaoCloud','1ms':'1ms',ghproxy:'gh-proxy'};
    const dots = d.upstreams.map(u => {
      const c = u.ok ? 'var(--accent2)' : 'var(--danger)';
      const st = u.ok ? '正常' : ('异常' + (u.status ? ' (' + u.status + ')' : '') + (u.cooldownSec ? ' · 冷却中' : ''));
      return \`<span title="\${name[u.upstream]||u.upstream}: \${st}" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:\${c};margin-left:5px;vertical-align:middle"></span>\`;
    }).join('');
    document.getElementById('upstream-dots').innerHTML = dots;
    const allOk = d.upstreams.every(u => u.ok);
    const dot = document.getElementById('health-dot');
    if (dot) dot.style.background = allOk ? 'var(--accent2)' : 'var(--warn)';
  } catch(e) { /* 状态灯失败不影响主面板 */ }
}

function renderStats(data) {
  lastStats = data;
  const t = data.today || {};
  const total7 = data.total7 || {};
  const days = data.days || [];

  // 平台汇总（7天）
  const platformTotals = {};
  days.forEach(d => { Object.entries(d.byPlatform || {}).forEach(([k,v]) => { platformTotals[k] = (platformTotals[k]||0)+v; }); });
  const maxPlatform = Math.max(...Object.values(platformTotals), 1);

  // 每日柱状图
  const maxDay = Math.max(...days.map(d => d.total || 0), 1);
  const dayBars = [...days].reverse().map(d => {
    const h = Math.round(((d.total||0) / maxDay) * 56) + 4;
    return \`<div class="day-bar" style="height:\${h}px"><span class="tip">\${d.date} · \${d.total||0} 次</span></div>\`;
  }).join('');
  const dayLabels = [...days].reverse().map(d => \`<span class="day-label">\${d.date.slice(5)}</span>\`).join('');

  // 镜像 Top（今日 / 近7天可切换）
  const imgSource = imgView === '7d' ? (data.images7d || []) : (t.images || []);
  const maxImg = Math.max(...imgSource.map(i => i.total||0), 1);
  const imgRows = imgSource.slice(0, 8).map(i => {
    const pct = Math.round(((i.total||0)/maxImg)*100);
    const failBadge = i.failed ? \`<span style="color:var(--danger);font-size:.72rem;margin-left:4px" title="失败 \${i.failed} 次">✕\${i.failed}</span>\` : '';
    return \`<div class="bar-row"><span class="bar-label" title="\${i.image}">\${i.image.replace('library/','')}\${failBadge}</span><div class="bar-track"><div class="bar-fill" style="width:\${pct}%;background:var(--accent)"></div></div><span class="bar-num">\${i.total}</span></div>\`;
  }).join('') || '<p style="font-size:.8rem;color:var(--muted)">暂无数据</p>';

  // 最近拉取（按最后拉取时间倒序）
  const recentRows = (data.recent || []).slice(0, 8).map(i =>
    \`<div class="recent-item"><span class="recent-name" title="\${i.image}">\${i.image.replace('library/','')}</span><span class="recent-time">\${ago(i.lastPull)}</span></div>\`
  ).join('') || '<p style="font-size:.8rem;color:var(--muted)">暂无数据</p>';

  // 平台分布
  const platformRows = Object.entries(platformTotals).sort((a,b)=>b[1]-a[1]).map(([k,v]) => {
    const pct = Math.round((v/maxPlatform)*100);
    const color = PLATFORM_COLORS[k] || 'var(--accent)';
    return \`<div class="bar-row"><span class="bar-label">\${PLATFORM_LABEL[k]||k}</span><div class="bar-track"><div class="bar-fill" style="width:\${pct}%;background:\${color}"></div></div><span class="bar-num">\${v}</span></div>\`;
  }).join('') || '<p style="font-size:.8rem;color:var(--muted)">暂无数据</p>';

  const warn = v => v > 0 ? 'var(--warn)' : 'var(--accent2)';

  // 回源后端分布（仅真实回源；今日取 today.byBackend，7 天合并 days[].byBackend）
  const beTotals = {};
  const beDays = beView === '7d' ? days : days.slice(0, 1);
  beDays.forEach(d => Object.entries(d.byBackend || {}).forEach(([k, v]) => { beTotals[k] = (beTotals[k]||0)+v; }));
  const maxBe = Math.max(...Object.values(beTotals), 1);
  const BE_NAME = {dockerhub:'Docker Hub(官方)',daocloud:'DaoCloud','1ms':'1ms',ghproxy:'gh-proxy'};
  const beRows = Object.entries(beTotals).sort((a,b)=>b[1]-a[1]).map(([k,v]) => {
    const pct = Math.round((v/maxBe)*100);
    return \`<div class="bar-row"><span class="bar-label" title="\${k}">\${BE_NAME[k]||k}</span><div class="bar-track"><div class="bar-fill" style="width:\${pct}%;background:\${PLATFORM_COLORS[k]||'var(--accent)'}"></div></div><span class="bar-num">\${v}</span></div>\`;
  }).join('') || '<p style="font-size:.8rem;color:var(--muted)">暂无回源（全被缓存命中）</p>';

  // 包下载（npm / PyPI）
  const pkgSource = pkgView === '7d' ? (data.packages7d || []) : (t.packages || []);
  const maxPkg = Math.max(...pkgSource.map(p => p.total||0), 1);
  const pkgRows = pkgSource.slice(0, 8).map(p => {
    const pct = Math.round(((p.total||0)/maxPkg)*100);
    const color = PLATFORM_COLORS[p.platform] || 'var(--accent)';
    const failBadge = p.failed ? \`<span style="color:var(--danger);font-size:.72rem;margin-left:4px" title="失败 \${p.failed} 次">✕\${p.failed}</span>\` : '';
    return \`<div class="bar-row"><span class="bar-label" title="\${p.platform}:\${p.package}">\${p.package}\${failBadge}</span><div class="bar-track"><div class="bar-fill" style="width:\${pct}%;background:\${color}"></div></div><span class="bar-num">\${p.total}</span></div>\`;
  }).join('') || '<p style="font-size:.8rem;color:var(--muted)">暂无数据</p>';

  document.getElementById('stats-content').innerHTML = \`
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-val">\${t.pulls||0}</div><div class="kpi-label">今日镜像拉取</div></div>
      <div class="kpi"><div class="kpi-val">\${t.total||0}</div><div class="kpi-label">今日请求</div></div>
      <div class="kpi"><div class="kpi-val">\${total7.pulls||0}</div><div class="kpi-label">近7天镜像拉取</div></div>
      <div class="kpi"><div class="kpi-val">\${total7.requests||0}</div><div class="kpi-label">近7天请求</div></div>
    </div>
    <div class="kpi-row mini">
      <div class="kpi"><div class="kpi-val" style="color:\${(t.errors||0)>0?'var(--danger)':'var(--accent2)'}">\${t.errors||0}</div><div class="kpi-label">今日错误</div></div>
      <div class="kpi"><div class="kpi-val" style="color:\${warn(t.rateLimited||0)}" title="上游 429 次数（会自动切上游，拉取通常仍成功）">\${t.rateLimited||0}</div><div class="kpi-label">今日上游限流</div></div>
      <div class="kpi"><div class="kpi-val" style="color:\${(total7.errors||0)>0?'var(--danger)':'var(--accent2)'}">\${total7.errors||0}</div><div class="kpi-label">7天错误</div></div>
      <div class="kpi"><div class="kpi-val" style="color:\${warn(total7.rateLimited||0)}">\${total7.rateLimited||0}</div><div class="kpi-label">7天上游限流</div></div>
    </div>
    <div class="chart-row">
      <div class="chart-box">
        <div class="chart-title">近7天请求量</div>
        <div class="day-chart">\${dayBars}</div>
        <div class="day-labels">\${dayLabels}</div>
      </div>
      <div class="chart-box">
        <div class="chart-title">平台分布（7天）</div>
        \${platformRows}
      </div>
    </div>
    <div class="chart-row">
      <div class="chart-box">
        <div class="chart-title">镜像拉取 Top 8
          <span class="seg">
            <button class="\${imgView==='today'?'on':''}" onclick="setImgView('today')">今日</button>
            <button class="\${imgView==='7d'?'on':''}" onclick="setImgView('7d')">近7天</button>
          </span>
        </div>
        \${imgRows}
      </div>
      <div class="chart-box">
        <div class="chart-title">最近拉取</div>
        \${recentRows}
      </div>
    </div>
    <div class="chart-row">
      <div class="chart-box">
        <div class="chart-title">回源后端分布（仅真实回源）
          <span class="seg">
            <button class="\${beView==='today'?'on':''}" onclick="setBeView('today')">今日</button>
            <button class="\${beView==='7d'?'on':''}" onclick="setBeView('7d')">近7天</button>
          </span>
        </div>
        \${beRows}
      </div>
      <div class="chart-box">
        <div class="chart-title">包下载 Top（npm / PyPI）
          <span class="seg">
            <button class="\${pkgView==='today'?'on':''}" onclick="setPkgView('today')">今日</button>
            <button class="\${pkgView==='7d'?'on':''}" onclick="setPkgView('7d')">近7天</button>
          </span>
        </div>
        \${pkgRows}
      </div>
    </div>
    <p style="font-size:.72rem;color:var(--muted);margin-top:.2rem">统计按天分桶，仅保留近 \${data.retentionDays||7} 天，过期自动清除 · 每 30 秒刷新</p>
  \`;
}

loadStats();
loadDiag();
setInterval(loadStats, 30000); // 每30秒刷新
setInterval(loadDiag, 300000); // 状态灯每5分钟刷新（与服务端 diag 缓存同周期）
</script>
</body>
</html>`;
  return new Response(html, { headers: {
    "Content-Type": "text/html;charset=utf-8",
    // 纯静态生成（统计由页面自己 fetch /api/data），边缘缓存 60s 省重复渲染
    "Cache-Control": "public, max-age=60",
  } });
}
