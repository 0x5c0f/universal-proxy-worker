/**
 * 回归测试：用 mock 上游驱动真实的 worker 代码，验证
 *   故障转移 / 上游冷却 / manifest 缓存 / stale-if-error / token 自管理 / blob 单跳 302
 * 全部离线运行，不依赖任何真实上游，结果确定性。
 *
 * 运行：node test/mirror-failover.test.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const SRC = new URL("../universal-proxy-worker.js", import.meta.url).pathname;
// 复制到临时目录：ESM 不能用同一路径重复加载，用 ?v=N 附带查询串来重置模块内的内存状态
const MOD = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-test-")), "worker-under-test.mjs");
fs.copyFileSync(SRC, MOD);

// ── 内存版 Cache API（记录存储的响应，并支持“手动变旧”）──
const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(key) {
      const e = cacheStore.get(key.url);
      if (!e) return null;
      return new Response(e.body.slice(0), { status: e.status, headers: new Headers(e.headers) });
    },
    async put(key, resp) {
      cacheStore.set(key.url, { status: resp.status, headers: [...resp.headers], body: await resp.clone().arrayBuffer() });
    },
  },
};
function ageCacheEntries(seconds) {
  for (const [k, e] of cacheStore) {
    const h = new Headers(e.headers);
    h.set("x-mirror-stored-at", String(Date.now() - seconds * 1000));
    cacheStore.set(k, { ...e, headers: [...h] });
  }
}
// ── 内存 KV（统计测试用）──
const kvStore = new Map();
const kvPutOpts = [];
const kv = {
  async get(k) { return kvStore.has(k) ? kvStore.get(k) : null; },
  async put(k, v, opts) { kvStore.set(k, v); kvPutOpts.push({ k, opts }); },
  async delete(k) { kvStore.delete(k); },
  async list({ prefix = "" } = {}) {
    return { keys: [...kvStore.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  },
};

function reset() { calls = []; cacheStore.clear(); modes = {}; kvStore.clear(); kvPutOpts.length = 0; }

// ── mock 上游 ──
let calls = [];
let modes = {}; // host → "ratelimited" | "servererror" | "neterror" | "normal"
const MANIFEST = JSON.stringify({
  schemaVersion: 2,
  mediaType: "application/vnd.oci.image.index.v1+json",
  manifests: [{ digest: "sha256:aaaa", platform: { os: "linux", architecture: "amd64" } }],
});

const json = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } });

const CHALLENGES = {
  "registry-1.docker.io": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"',
  "docker.m.daocloud.io": 'Bearer realm="https://m.daocloud.io/auth/token",service="docker.m.daocloud.io",scope="repository:library/nginx:pull"',
  "docker.1ms.run": 'Bearer realm="https://docker.1ms.run/openapi/v1/auth/token", service="docker.1ms.run", scope="repository:library/nginx:pull"',
};
const VALID_TOKEN = {
  "registry-1.docker.io": "Bearer tok-dockerhub",
  "docker.m.daocloud.io": "Bearer tok-daocloud",
  "docker.1ms.run": "Bearer tok-1ms",
};
const CDN = {
  "registry-1.docker.io": "https://production.cloudfront.docker.com/blob",
  "docker.m.daocloud.io": "https://image-mirror.r2.daocloud.vip/data?sig=abc",
  "docker.1ms.run": "https://1ms-cdn.example.com/blob",
};
// 故障转移链上的全部 registry 上游 host（含新增的 gh-proxy）
const ALL_HOSTS = [...Object.keys(CHALLENGES), "gh-proxy.com"];

// 三个 registry 上游行为一致（token 值 / CDN 地址不同）
function registryResponse(host, url, headers, init) {
  if (!CHALLENGES[host]) return new Response("unexpected host " + host, { status: 500 });
  const auth = headers.get("Authorization");
  if (!auth) return json("unauthorized", 401, { "WWW-Authenticate": CHALLENGES[host] });
  if (auth !== VALID_TOKEN[host]) return json("bad token", 401, { "WWW-Authenticate": CHALLENGES[host] });
  if (url.includes("/blobs/")) {
    // 模拟运行时行为：redirect:manual 时把 307 交给调用方，follow 时返回最终内容
    if (init.redirect === "manual") return new Response(null, { status: 307, headers: { Location: CDN[host] } });
    return new Response("BLOBDATA", { status: 200, headers: { "Content-Type": "application/octet-stream" } });
  }
  return new Response(MANIFEST, {
    status: 200,
    headers: { "Content-Type": "application/vnd.oci.image.index.v1+json", "Docker-Content-Digest": "sha256:" + host },
  });
}

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const headers = new Headers(init.headers || {});
  const host = new URL(url).host;
  calls.push({ host, url, method: init.method || "GET", auth: headers.get("Authorization"), range: headers.get("Range"), acceptEncoding: headers.get("Accept-Encoding") });
  const mode = modes[host] || "normal";

  if (mode === "ratelimited") {
    return json(JSON.stringify({ errors: [{ code: "TOOMANYREQUESTS", message: "You have reached your unauthenticated pull rate limit." }] }), 429, {
      "ratelimit-limit": "100;w=3600",
      "ratelimit-remaining": "0;w=3600",
      "docker-ratelimit-source": "2a06:98c0:3600::",
    });
  }
  if (mode === "servererror") return json("upstream boom", 503);
  if (mode === "forbidden-401") return json("mirror refuses this repo", 401, { "WWW-Authenticate": CHALLENGES[host] });
  if (mode === "neterror") throw new TypeError("Network connection lost");

  switch (host) {
    case "auth.docker.io":
      return json(JSON.stringify({ token: "tok-dockerhub", expires_in: 300 }), 200, { "Set-Cookie": "__cf_bm=xyz; Domain=auth.docker.io" });
    case "m.daocloud.io":
      return json(JSON.stringify({ token: "tok-daocloud", expires_in: 300 }));
    case "registry.npmjs.org":
      return json(JSON.stringify({ name: "x", dist: { tarball: "https://registry.npmjs.org/x/-/x-1.0.0.tgz" } }), 200, { "Content-Length": "999", ETag: '"abc"', "Content-Encoding": "identity" });
    case "docker.1ms.run": {
      if (url.includes("/openapi/v1/auth/token")) return json(JSON.stringify({ token: "tok-1ms", expires_in: 300 }));
      return registryResponse(host, url, headers, init);
    }
    case "raw.githubusercontent.com":
      return new Response("RAW-FILE\n", { status: 200, headers: { "Content-Type": "text/plain", "Content-Length": "9" } });
    case "gh-proxy.com":
      // 真实行为：公开镜像匿名直接 200（无 challenge、不需 token）；blob 也直接 200 给内容（不 302）
      if (url.includes("/blobs/")) {
        return new Response("BLOBDATA", { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      }
      return new Response(MANIFEST, {
        status: 200,
        headers: { "Content-Type": "application/vnd.oci.image.index.v1+json", "Docker-Content-Digest": "sha256:gh-proxy.com" },
      });
    case "github.com":
      if (url.includes("/releases/download/")) {
        return new Response(null, { status: 302, headers: { Location: "https://release-assets.githubusercontent.com/x" } });
      }
      return new Response("<html>github</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    case "pypi.org":
      return new Response('<html><a href="https://files.pythonhosted.org/packages/x.whl">x</a></html>', { status: 200, headers: { "Content-Type": "text/html", "Content-Length": "999" } });
    default:
      return registryResponse(host, url, headers, init);
  }
};

// ── 测试脚手架 ──
let worker = null;
let modSeq = 0;
function ctx() { const p = []; return { waitUntil: (x) => p.push(x), _p: p }; }
async function req(path, init = {}, host = "docker.51ac.cc", extraEnv = {}) {
  const c = ctx();
  const resp = await worker.fetch(new Request("https://" + host + path, init), { MIRROR_STATS: null, ...extraEnv }, c);
  await Promise.allSettled(c._p);
  return resp;
}
const ACC = "application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json";

let passed = 0, failed = 0;
async function test(name, fn) {
  modSeq++;
  worker = (await import(`${MOD}?v=${modSeq}`)).default; // 每个用例重新加载模块，顺带重置内存里的冷却/token 状态
  reset();
  try { await fn(); console.log(`  ✅ ${name}`); passed++; }
  catch (e) { console.error(`  ❌ ${name}\n     ${e.message}`); failed++; }
}

console.log("\n【Docker Hub 限流后的故障转移】");
await test("primary 429 → 自动切 daocloud，200 且标记上游", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  const r = await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "daocloud");
  assert.equal(r.headers.get("x-mirror-cache"), "MISS");
  assert.equal(r.headers.get("docker-content-digest"), "sha256:docker.m.daocloud.io");
  assert.equal(r.headers.get("x-mirror-ratelimited"), "dockerhub", "故障转移后仍要暴露限流来源，便于统计");
  assert.equal(calls[0].host, "registry-1.docker.io", "应先尝试 primary");
  assert.ok(calls.some((c) => c.host === "docker.m.daocloud.io" && c.auth === "Bearer tok-daocloud"), "应带上自己申请的 token");
  assert.ok(calls.some((c) => c.host === "m.daocloud.io"), "应自己申请镜像上游 token");
});

await test("primary 网络不可达 → 切到下一个上游（不是首个可用就放弃）", async () => {
  modes["registry-1.docker.io"] = "neterror";
  const r = await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "daocloud");
});

await test("daocloud 5xx → 继续切到 1ms（1ms 的 token 端点带路径前缀也能走通）", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  modes["docker.m.daocloud.io"] = "servererror";
  const r = await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "1ms");
  assert.ok(calls.some((c) => c.host === "docker.1ms.run" && c.auth === "Bearer tok-1ms"), "1ms 应带上自己申请的 token");
  assert.ok(calls.some((c) => c.url.includes("openapi/v1/auth/token")), "应命中 1ms 带路径前缀的 token 端点");
});

await test("被限流的上游进入冷却期，后续请求直接跳过", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  await req("/v2/library/redis/manifests/latest", { headers: { Accept: ACC } });
  const before = calls.length;
  await req("/v2/library/rabbitmq/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(calls.slice(before).filter((c) => c.host === "registry-1.docker.io").length, 0, "冷却期内不该再打 primary");
});

await test("冷却状态跨 isolate 共享（新 isolate 不会重复撞 429）", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  const r1 = await req("/v2/library/aaa/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r1.headers.get("x-mirror-ratelimited"), "dockerhub");
  // 模拟请求落到另一个 isolate：重新加载模块（进程内冷却清空），共享缓存里的冷却标记仍在
  modSeq++;
  worker = (await import(`${MOD}?v=${modSeq}`)).default;
  const before = calls.length;
  const r2 = await req("/v2/library/bbb/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r2.status, 200);
  assert.equal(calls.slice(before).filter((c) => c.host === "registry-1.docker.io").length, 0, "新 isolate 也应跳过冷却中的上游");
  assert.equal(r2.headers.get("x-mirror-ratelimited"), null);
});

await test("全部上游 429 且无缓存 → 透传 429 + 说明原因", async () => {
  for (const h of ALL_HOSTS) modes[h] = "ratelimited";
  const r = await req("/v2/library/alpine/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("x-mirror-error"), "all-upstreams-failed");
  assert.match(r.headers.get("x-mirror-cooldown") || "", /dockerhub:600s/);
  assert.equal(r.headers.get("ratelimit-remaining"), "0;w=3600", "上游限流头要保留，方便排查");
  assert.equal(r.headers.get("x-mirror-ratelimited"), "dockerhub,daocloud,1ms,ghproxy", "要记录是哪些上游限流了我们");
  assert.match(await r.text(), /TOOMANYREQUESTS/);
});

await test("全部上游不可达 → 502", async () => {
  for (const h of ALL_HOSTS) modes[h] = "neterror";
  const r = await req("/v2/library/alpine/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 502);
});

console.log("\n【manifest 边缘缓存 / stale-if-error】");
await test("重复请求同一 tag → HIT 且零回源", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  const r1 = await req("/v2/library/busybox/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r1.status, 200);
  const after1 = calls.length;
  const r2 = await req("/v2/library/busybox/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r2.headers.get("x-mirror-cache"), "HIT");
  assert.equal(r2.headers.get("x-mirror-ratelimited"), null, "缓存命中不应接触上游，也就没有限流");
  assert.equal(r2.headers.get("cache-control"), "public, max-age=300", "不能把 7 天存储期泄漏给客户端");
  assert.equal(calls.length, after1, "HIT 不应产生任何上游请求");
  assert.equal(await r2.text(), MANIFEST);
});

await test("digest 寻址永不回源（内容不可变）", async () => {
  const p = "/v2/library/busybox/manifests/sha256:feedface";
  await req(p, { headers: { Accept: ACC } });
  ageCacheEntries(90 * 86400);
  const before = calls.length;
  const r = await req(p, { headers: { Accept: ACC } });
  assert.equal(r.headers.get("x-mirror-cache"), "HIT", "digest manifest 过期也应直接用缓存");
  assert.equal(calls.length, before);
});

await test("Accept 变体互不污染", async () => {
  await req("/v2/library/busybox/manifests/latest", { headers: { Accept: "application/vnd.oci.image.index.v1+json" } });
  const before = calls.length;
  const r = await req("/v2/library/busybox/manifests/latest", { headers: { Accept: "application/vnd.docker.distribution.manifest.v2+json" } });
  assert.equal(r.headers.get("x-mirror-cache"), "MISS");
  assert.ok(calls.length > before);
  const r2 = await req("/v2/library/busybox/manifests/latest", { headers: { Accept: "application/vnd.oci.image.index.v1+json" } });
  assert.equal(r2.headers.get("x-mirror-cache"), "HIT");
});

await test("Accept 顺序不同但语义相同 → 命中同一缓存", async () => {
  await req("/v2/library/busybox/manifests/latest", { headers: { Accept: "a/b, c/d" } });
  const r = await req("/v2/library/busybox/manifests/latest", { headers: { Accept: "c/d ,a/b" } });
  assert.equal(r.headers.get("x-mirror-cache"), "HIT", "Accept 应做规范化");
});

await test("tag 过期 + 全上游限流 → 用旧缓存兜底(STALE)", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  await req("/v2/library/nginx/manifests/1.25", { headers: { Accept: ACC } });
  ageCacheEntries(3600);
  modes["docker.m.daocloud.io"] = "ratelimited";
  modes["docker.1ms.run"] = "ratelimited";
  modes["gh-proxy.com"] = "ratelimited";
  const r = await req("/v2/library/nginx/manifests/1.25", { headers: { Accept: ACC } });
  assert.equal(r.status, 200, "应拿到旧缓存而不是 429");
  assert.equal(r.headers.get("x-mirror-cache"), "STALE");
  assert.equal(await r.text(), MANIFEST);
});

await test("tag 过期 + 上游可用 → 回源拿新的（不能用旧缓存糊弄）", async () => {
  await req("/v2/library/nginx/manifests/1.27", { headers: { Accept: ACC } });
  ageCacheEntries(3600);
  const r = await req("/v2/library/nginx/manifests/1.27", { headers: { Accept: ACC } });
  assert.equal(r.headers.get("x-mirror-cache"), "MISS", "新鲜度过期且上游可用时应回源");
});

await test("带 Authorization 的请求不写缓存，且客户端 token 不被转发给镜像上游", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  const r = await req("/v2/library/private/manifests/latest", { headers: { Accept: ACC, Authorization: "Bearer user-token" } });
  assert.equal(r.status, 200);
  const manifestEntries = [...cacheStore.keys()].filter((k) => k.includes("manifest.cache.internal"));
  assert.equal(manifestEntries.length, 0, "带认证的请求不应产生 manifest 缓存条目");
  const mirrorCalls = calls.filter((c) => c.host === "docker.m.daocloud.io");
  assert.ok(!mirrorCalls.some((c) => c.auth === "Bearer user-token"), "客户端的私库 token 不能转发给镜像上游");
  assert.ok(mirrorCalls.some((c) => c.auth === "Bearer tok-daocloud"));
});

await test("客户端 token 有效时优先用客户端的（支持 docker login 私库）", async () => {
  const r = await req("/v2/library/private/manifests/latest", { headers: { Accept: ACC, Authorization: "Bearer tok-dockerhub" } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "dockerhub");
  const toPrimary = calls.find((c) => c.host === "registry-1.docker.io");
  assert.equal(toPrimary.auth, "Bearer tok-dockerhub");
});

console.log("\n【blob 路径】");
await test("blob 默认走官方（302 模式），单跳无多余 HEAD 子请求", async () => {
  const r = await req("/v2/library/nginx/blobs/sha256:6310eb16bf4251731feab01e8f633bf5e2d75a657ccad97f420b1f83cce457be");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("Location"), CDN["registry-1.docker.io"]);
  assert.equal(r.headers.get("x-mirror-upstream"), "dockerhub");
  assert.equal(calls.filter((c) => c.host === "registry-1.docker.io").length, 2, "1 次 401 + 1 次带 token");
  assert.equal(calls.filter((c) => c.host === "docker.m.daocloud.io").length, 0, "官方可用时不该绕第三方");
});

await test("manifest 顺序不受影响：仍优先官方", async () => {
  const r = await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "dockerhub");
  assert.equal(calls[0].host, "registry-1.docker.io");
});

await test("blob：指定镜像优先时，镜像没有该 blob（401/404）会回退到官方", async () => {
  modes["docker.m.daocloud.io"] = "forbidden-401";
  const r = await req("/v2/library/nginx/blobs/sha256:deadbeef", {}, "docker.51ac.cc", { BLOB_UPSTREAMS: "daocloud,dockerhub" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("x-mirror-upstream"), "dockerhub", "最后应回退到官方");
  assert.equal(r.headers.get("Location"), CDN["registry-1.docker.io"]);
});

await test("BLOB_UPSTREAMS 可覆盖 blob 取源顺序", async () => {
  const r = await req("/v2/library/nginx/blobs/sha256:deadbeef", {}, "docker.51ac.cc", { BLOB_UPSTREAMS: "daocloud" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("x-mirror-upstream"), "daocloud");
  assert.ok(!calls.some((c) => c.host === "registry-1.docker.io"), "严格模式：不该再碰官方");
});

await test("Range 头透传给上游（断点续传）", async () => {
  const r = await req("/v2/library/nginx/blobs/sha256:deadbeef", { headers: { Range: "bytes=100-200" } });
  assert.equal(r.status, 302);
  const up = calls.find((c) => c.host === "registry-1.docker.io" && c.auth);
  assert.equal(up.range, "bytes=100-200");
});

await test("PROXY_BLOBS=true 时改为 Worker 流式中转（不 302）", async () => {
  const r = await req("/v2/library/nginx/blobs/sha256:deadbeef", {}, "docker.51ac.cc", { PROXY_BLOBS: "true" });
  assert.equal(r.status, 200, "中转模式应把内容透传回来");
  assert.equal(r.headers.get("Location"), null, "不应再返回 302");
  assert.equal(await r.text(), "BLOBDATA");
});

console.log("\n【token 流程】");
await test("/token 代理到 primary 的 token 端点", async () => {
  const r = await req("/token?service=registry.docker.io&scope=repository:library/nginx:pull");
  assert.equal(r.status, 200);
  assert.equal((await r.json()).token, "tok-dockerhub");
  assert.equal(calls[0].host, "auth.docker.io");
});

await test("/token 注入 Docker Hub 账号（Basic）并剥离上游 cookie", async () => {
  const r = await req("/token?service=registry.docker.io&scope=repository:library/nginx:pull", {}, "docker.51ac.cc", {
    DOCKERHUB_USERNAME: "u",
    DOCKERHUB_TOKEN: "p",
  });
  assert.equal(r.status, 200);
  assert.equal(calls[0].auth, "Basic " + Buffer.from("u:p").toString("base64"));
  assert.equal(r.headers.get("set-cookie"), null, "上游 cookie 不能透传");
});

await test("401 → 自己申请 token 重试（客户端未带 token）", async () => {
  const r = await req("/v2/library/nginx/manifests/sha256:feedface");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "dockerhub");
  const toPrimary = calls.filter((c) => c.host === "registry-1.docker.io");
  assert.equal(toPrimary[0].auth, null, "第一次不带 token");
  assert.equal(toPrimary[1].auth, "Bearer tok-dockerhub", "401 后应带上自己申请的 token 重试");
  assert.ok(calls.some((c) => c.host === "auth.docker.io"));
});

console.log("\n【短名规范化（library/）与 401 故障转移】");
await test("短名 manifest：/v2/nginx/... 上游收到 library/ 前缀路径", async () => {
  const r = await req("/v2/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "dockerhub");
  const up = calls.find((c) => c.host === "registry-1.docker.io" && c.url.includes("/manifests/"));
  assert.ok(up.url.includes("/v2/library/nginx/manifests/latest"), "上游路径应带 library/ 前缀，实际: " + up.url);
});

await test("短名 blob 同样带 library/ 前缀", async () => {
  const r = await req("/v2/nginx/blobs/sha256:deadbeef");
  assert.equal(r.status, 302);
  const up = calls.find((c) => c.host === "registry-1.docker.io" && c.url.includes("/blobs/"));
  assert.ok(up.url.includes("/v2/library/nginx/blobs/"), "实际: " + up.url);
});

await test("已带命名空间的 repo 不被二次加前缀", async () => {
  const r = await req("/v2/myuser/myimage/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  const up = calls.find((c) => c.host === "registry-1.docker.io" && c.url.includes("/manifests/"));
  assert.ok(up.url.includes("/v2/myuser/myimage/manifests/latest"), "实际: " + up.url);
  assert.ok(!up.url.includes("/library/"), "不该加 library/ 前缀");
});

await test("短名与 library 全名共享同一份缓存", async () => {
  const r1 = await req("/v2/redis/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r1.status, 200);
  const r2 = await req("/v2/library/redis/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r2.headers.get("x-mirror-cache"), "HIT", "两种写法应命中同一缓存键");
});

await test("/token 短名 scope 规范化为 library/<repo>", async () => {
  const r = await req("/token?service=registry.docker.io&scope=repository:nginx:pull");
  assert.equal(r.status, 200);
  const decoded = decodeURIComponent(calls[0].url);
  assert.ok(decoded.includes("scope=repository:library/nginx:pull"), "上游应收到规范化 scope，实际: " + decoded);
});

await test("/token 带命名空间的 scope 不被改写", async () => {
  const r = await req("/token?service=registry.docker.io&scope=repository:foo/bar:pull");
  assert.equal(r.status, 200);
  const decoded = decodeURIComponent(calls[0].url);
  assert.ok(decoded.includes("scope=repository:foo/bar:pull"), "实际: " + decoded);
  assert.ok(!decoded.includes("library/foo"), "不该改写带命名空间的 scope");
});

await test("前三上游全挂 → gh-proxy 最后兜底（匿名 200，不带任何凭证）", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  modes["docker.m.daocloud.io"] = "servererror";
  modes["docker.1ms.run"] = "neterror";
  const r = await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-upstream"), "ghproxy");
  const toGh = calls.filter((c) => c.host === "gh-proxy.com");
  assert.ok(toGh.length > 0, "应打到 gh-proxy");
  assert.ok(toGh.every((c) => !c.auth), "绝不能把任何 Authorization（含客户端/账号 token）发给第三方代理");
});

await test("primary token 重试后仍 401 → 故障转移到 daocloud（不是直接透传）", async () => {
  modes["registry-1.docker.io"] = "forbidden-401";
  const r = await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } });
  assert.equal(r.status, 200, "应由镜像上游接管而不是把 401 透传给客户端");
  assert.equal(r.headers.get("x-mirror-upstream"), "daocloud");
  assert.ok(calls.some((c) => c.host === "auth.docker.io"), "换上游前应先试过自己的 token 重试");
});

await test("统计：短名 pull 与 library 全名合并到同一行", async () => {
  await req("/v2/alpine/manifests/latest", { headers: { Accept: ACC } }, "docker.51ac.cc", { MIRROR_STATS: kv });
  const today = new Date().toISOString().slice(0, 10);
  const data = JSON.parse(kvStore.get(`stats:v2:img:${today}`));
  assert.ok(data["library/alpine"], "短名应计入 library/alpine，实际 keys: " + Object.keys(data));
  assert.ok(!data["alpine"], "不该产生不带前缀的独立行");
});

console.log("\n【/api/diag】");
await test("diag 返回各上游状态 + 限流头", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  const r = await req("/api/diag");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.upstreams.length, 4);
  const dh = j.upstreams.find((u) => u.upstream === "dockerhub");
  assert.equal(dh.status, 429);
  assert.equal(dh.ratelimit["docker-ratelimit-source"], "2a06:98c0:3600::");
  assert.equal(j.upstreams.find((u) => u.upstream === "daocloud").ok, true);
});

await test("diag 结果缓存 300s：重复调用不再打上游（不重复烧账号额度）", async () => {
  const r1 = await req("/api/diag");
  assert.equal(r1.headers.get("x-mirror-cache"), null, "首次应是回源");
  const before = calls.length;
  assert.ok(before > 0, "首次应探测过上游");
  const r2 = await req("/api/diag");
  assert.equal(r2.headers.get("x-mirror-cache"), "HIT");
  assert.equal(calls.length, before, "缓存命中不应再打上游");
  assert.deepEqual((await r2.json()).upstreams.length, 4);
});

console.log("\n【npm / PyPI】");
await test("npm 元数据改写 tarball 域名，且丢掉失效的 Content-Length/ETag", async () => {
  const r = await req("/x", {}, "npm.51ac.cc");
  const body = await r.text();
  assert.ok(body.includes("npm.51ac.cc"), "tarball URL 应改写到本站");
  assert.equal(r.headers.get("content-length"), null, "改写后长度已变，必须丢弃");
  assert.equal(r.headers.get("etag"), null);
});

await test("npm 元数据二次请求命中缓存", async () => {
  await req("/x", {}, "npm.51ac.cc");
  const before = calls.length;
  const r = await req("/x", {}, "npm.51ac.cc");
  assert.equal(r.headers.get("x-mirror-cache"), "HIT");
  assert.equal(calls.length, before);
});

await test("PyPI simple 页面改写下载链接", async () => {
  const r = await req("/simple/x/", {}, "pypi.51ac.cc");
  const body = await r.text();
  assert.ok(body.includes("pypi.51ac.cc"), "下载链接应改写到本站");
});

console.log("\n【统计：按天分桶 / 今日视图】");
await test("manifest 事件写入按天分桶 key，不再产生永久累计 key", async () => {
  modes["registry-1.docker.io"] = "ratelimited";
  await req("/v2/library/nginx/manifests/latest", { headers: { Accept: ACC } }, "docker.51ac.cc", { MIRROR_STATS: kv });
  const r = await req("/api/stats", {}, "docker.51ac.cc", { MIRROR_STATS: kv });
  const j = await r.json();
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(j.today.pulls, 1, "今日拉取应为 1");
  assert.ok(j.today.images.some((i) => i.image === "library/nginx"));
  assert.ok(kvStore.has(`stats:v2:img:${today}`), "应写入按天分桶 key");
  assert.ok(![...kvStore.keys()].some((k) => k.startsWith("stats:image:")), "不应再写永久累计 key");
  const imgPut = kvPutOpts.find((x) => x.k.startsWith("stats:v2:img:"));
  assert.equal(imgPut.opts.expirationTtl, 60 * 60 * 24 * 8, "TTL 应为 8 天");
});

await test("今日 / 近7天 / 最近拉取 三个视图数据正确", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const longAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
  kvStore.set(`stats:v2:img:${today}`, JSON.stringify({ "library/redis": { t: 2, f: 0, r: 0, last: new Date().toISOString() } }));
  kvStore.set(`stats:v2:img:${yest}`, JSON.stringify({ "library/nginx": { t: 1, f: 0, r: 0, last: new Date(Date.now() - 86400000).toISOString() } }));
  kvStore.set(`stats:v2:img:${longAgo}`, JSON.stringify({ "library/old": { t: 9, f: 0, r: 0, last: new Date(Date.now() - 10 * 86400000).toISOString() } }));
  kvStore.set(`stats:daily:${today}`, JSON.stringify({ total: 3, pulls: 2, byPlatform: { dockerhub: 3 }, byEvent: {}, errors: 0, rateLimited: 0 }));
  kvStore.set(`stats:daily:${yest}`, JSON.stringify({ total: 1, pulls: 1, byPlatform: { dockerhub: 1 }, byEvent: {}, errors: 0, rateLimited: 0 }));

  const r = await req("/api/stats", {}, "docker.51ac.cc", { MIRROR_STATS: kv });
  const j = await r.json();
  assert.deepEqual(j.today.images.map((i) => i.image), ["library/redis"], "今日榜不含昨天");
  assert.deepEqual(j.images7d.map((i) => i.image).sort(), ["library/nginx", "library/redis"], "7天榜合并两天");
  assert.equal(j.total7.pulls, 3);
  assert.equal(j.recent[0].image, "library/redis", "最近拉取按时间倒序");
  assert.ok(!j.images7d.some((i) => i.image === "library/old"), "超出保留期的数据不应出现");
});

await test("/api/stats 结果缓存 40s（避免首页轮询放大 KV 读）", async () => {
  await req("/api/stats", {}, "docker.51ac.cc", { MIRROR_STATS: kv });
  const before = kvPutOpts.length;
  const r = await req("/api/stats", {}, "docker.51ac.cc", { MIRROR_STATS: kv });
  assert.equal(r.headers.get("x-mirror-cache"), "HIT");
  assert.equal(kvPutOpts.length, before, "缓存命中不应产生新的 KV 写");
});

await test("历史天的 KV 读走 cacheTtl 边缘缓存（今天直读保实时）", async () => {
  const gets = [];
  const spy = { ...kv, async get(k, opts) { gets.push({ k, opts }); return kv.get(k); } };
  await req("/api/stats", {}, "docker.51ac.cc", { MIRROR_STATS: spy });
  const today = new Date().toISOString().slice(0, 10);
  const todayGets = gets.filter((g) => g.k.endsWith(`:${today}`));
  const histGets = gets.filter((g) => !g.k.endsWith(`:${today}`));
  assert.equal(todayGets.length, 3, "今天应有 3 个直读");
  assert.ok(todayGets.every((g) => g.opts === undefined), "今天不能走边缘缓存（要看到刚 flush 的增量）");
  assert.equal(histGets.length, 18, "历史 6 天 x 3 类 = 18 个读");
  assert.ok(histGets.every((g) => g.opts && g.opts.cacheTtl === 60), "历史天应带 cacheTtl:60");
});

console.log("\n【GitHub raw / Release】");
await test("raw 子域：纯域名替换，请求 raw.githubusercontent.com", async () => {
  const r = await req("/torvalds/linux/master/README", {}, "raw.51ac.cc");
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "RAW-FILE\n");
  assert.equal(calls[0].host, "raw.githubusercontent.com");
});

await test("raw 子域：小文件二次请求命中边缘缓存", async () => {
  await req("/torvalds/linux/master/README", {}, "raw.51ac.cc");
  const before = calls.length;
  const r = await req("/torvalds/linux/master/README", {}, "raw.51ac.cc");
  assert.equal(r.headers.get("x-mirror-cache"), "HIT");
  assert.equal(calls.length, before, "HIT 不应回源");
});

await test("gh 子域的 /raw/ 别名等价", async () => {
  const r = await req("/raw/torvalds/linux/master/README", {}, "gh.51ac.cc");
  assert.equal(r.status, 200);
  assert.equal(calls[0].host, "raw.githubusercontent.com");
});

await test("raw 两种写法共用同一份边缘缓存（不重复存储）", async () => {
  await req("/torvalds/linux/master/README", {}, "raw.51ac.cc");
  const before = calls.length;
  const r = await req("/raw/torvalds/linux/master/README", {}, "gh.51ac.cc");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-mirror-cache"), "HIT", "换一种写法应命中同一缓存");
  assert.equal(calls.length, before, "不应回源");
});

await test("Release 资产保持 302 直连（不占 Worker 带宽）", async () => {
  const r = await req("/cli/cli/releases/download/v2.40.1/x.tar.gz", {}, "gh.51ac.cc");
  assert.equal(r.status, 302);
  assert.match(r.headers.get("Location"), /release-assets\.githubusercontent\.com/);
});

console.log("\n【扫描器防护 / 统计口径】");
await test("扫描器路径直接 404，不打上游", async () => {
  const r = await req("/.env", {}, "gh.51ac.cc");
  assert.equal(r.status, 404);
  assert.equal(calls.length, 0, "不应该产生任何上游请求");
});

await test("github 文件下载不计入拉取统计（避免扫描器污染）", async () => {
  await req("/raw/torvalds/linux/master/README", {}, "gh.51ac.cc", { MIRROR_STATS: kv });
  const r = await req("/api/stats", {}, "docker.51ac.cc", { MIRROR_STATS: kv });
  const j = await r.json();
  assert.equal(j.today.total, 0, "github-file 不应计入今日请求数");
  assert.equal(j.today.errors, 0);
});

console.log("\n【路由 / 其它】");
await test("favicon.ico → 404（不掉进 docker 路由报 400）", async () => {
  const r = await req("/favicon.ico");
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("cache-control"), "public, max-age=86400");
});

await test("回源后端统计：真实回源计入 byBackend，缓存命中不计", async () => {
  const env = { MIRROR_STATS: kv };
  // 第一次：MISS 回源 → dockerhub 计入
  await req("/v2/library/redis/manifests/latest", { headers: { Accept: ACC } }, "docker.51ac.cc", env);
  // 第二次：HIT 缓存 → 不应重复计入
  await req("/v2/library/redis/manifests/latest", { headers: { Accept: ACC } }, "docker.51ac.cc", env);
  const today = new Date().toISOString().slice(0, 10);
  const daily = JSON.parse(kvStore.get(`stats:daily:${today}`) || "null");
  assert.ok(daily, "今日 daily 应已落盘");
  assert.equal(daily.byBackend && daily.byBackend.dockerhub, 1, "仅真实回源计入一次，实际: " + JSON.stringify(daily.byBackend));
  const payload = await (await req("/api/stats", {}, "docker.51ac.cc", env)).json();
  assert.equal(payload.today.byBackend.dockerhub, 1, "payload 应透出 byBackend");
});

await test("/v2/ 探活：401 且 realm 被改写回自己的 /token", async () => {
  const r = await req("/v2/");
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("www-authenticate"), 'Bearer realm="https://docker.51ac.cc/token",service="registry.docker.io",scope="repository:library/nginx:pull"');
});

await test("robots.txt 禁止收录", async () => {
  const r = await req("/robots.txt");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Disallow: \//);
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
