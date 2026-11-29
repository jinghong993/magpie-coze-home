import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const require = createRequire(import.meta.url);
const maxRecord = 8 * 1024 * 1024;
const directHosts = [
  "coze.cn",
  ".coze.cn",
  "www.coze.cn",
  "api.coze.cn",
  "code.coze.cn",
  "integration.coze.cn",
];

// Magpie inherits the desktop proxy settings. Coze's official endpoints are
// reachable directly, and keeping them outside a stale local proxy prevents
// model refresh and app login from failing before they reach Coze.
function configureDirectCozeNetwork() {
  const current = process.env.NO_PROXY || process.env.no_proxy || "";
  const entries = current.split(",").map(item => item.trim()).filter(Boolean);
  const missing = directHosts.filter(host => !entries.some(entry =>
    entry === host || entry === host.replace(/^\./, "")
  ));
  if (!missing.length) return;
  const value = [...entries, ...missing].join(",");
  process.env.NO_PROXY = value;
  process.env.no_proxy = value;
}

configureDirectCozeNetwork();

export class CozeError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function cliFailure(exitCode, stderr) {
  // The JSON formatter writes a pretty-printed diagnostic to stderr. Other
  // stderr lines can contain user input, so never repeat the whole log.
  const start = stderr.lastIndexOf('\n{');
  let detail = {};
  try { detail = JSON.parse(stderr.slice(start < 0 ? 0 : start + 1).trim()); } catch {}
  const code = String(detail.code ?? "");
  const status = exitCode === 2 || /^E?2\d{3}$/.test(code) ? 401
    : exitCode === 4 || /^E?1\d{3}$/.test(code) ? 400
    : /^E?4\d{3}$/.test(code) ? 429 : 502;
  const reason = typeof detail.desc === "string" ? detail.desc
    .replace(/Bearer\s+\S+|(?:pat|sat|oauth)_[\w.-]+/gi, "[已隐藏]")
    .slice(0, 350) : "";
  return new CozeError(`扣子 CLI 请求失败（${code || exitCode}）${reason ? "，" + reason : ""}`, status);
}

// Regular commands print indented JSON. The session renderer writes one
// compact JSON object per event, followed by an optional indented task record.
function readRecords(stream, onRecord) {
  return (async () => {
    let partial = "";
    let last;
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!partial && !/^[{[]/.test(line)) continue;
      partial += line + "\n";
      if (partial.length > maxRecord) throw new CozeError("扣子返回的单条事件超过 8 MiB。");
      if (!/^[}\]]/.test(line.trimEnd()) || (partial !== line + "\n" && line.trimEnd() !== "}" && line.trimEnd() !== "]")) continue;
      try { last = JSON.parse(partial); }
      catch { throw new CozeError("扣子 CLI 返回了无效的 JSON 事件。"); }
      partial = "";
      onRecord?.(last);
    }
    if (partial) throw new CozeError("扣子的 JSON 事件在传输中断开了。");
    return last;
  })();
}

async function runCli(directory, env, args, { input = "", signal, onRecord } = {}) {
  signal?.throwIfAborted();
  const bin = require.resolve("@coze/cli/bin/main");
  const node = process.versions.bun ? "node" : process.execPath;
  const child = spawn(node, [bin, ...args, "--format", "json", "--no-color"], {
    cwd: directory, env, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
  });
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop, { once: true });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (part) => { stderr = (stderr + part).slice(-8192); });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const spawned = new Promise((resolve, reject) => {
    child.once("error", (error) => reject(new CozeError(
      error.code === "ENOENT" ? "找不到 Node.js，请安装 Node.js 22.13 或更新版本并重新打开 Magpie。" : "无法启动扣子 CLI。"
    )));
    child.once("spawn", resolve);
  });
  // EPIPE can arrive when the CLI exits on validation before consuming stdin.
  child.stdin.on("error", () => {});
  child.stdin.end(input, "utf8");
  try {
    const [record, exitCode] = await Promise.all([readRecords(child.stdout, onRecord), closed, spawned]);
    signal?.throwIfAborted();
    if (exitCode !== 0) throw cliFailure(exitCode, stderr);
    return record;
  } finally {
    signal?.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}

export async function withCli(access, fn) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-coze-"));
  try {
    // CLI expands @file only inside its working tree. Keep that directory
    // empty, separate from its temporary profile, even for long user prompts.
    const work = join(directory, "input");
    const profile = join(directory, "profile");
    await Promise.all([mkdir(work, { mode: 0o700 }), mkdir(profile, { mode: 0o700 })]);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG|LC_ALL|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|NODE_USE_ENV_PROXY)$/i.test(key)
    ));
    Object.assign(env, {
      HOME: profile, USERPROFILE: profile, COZE_CONFIG_FILE: join(profile, "config.json"),
      CI: "1", COZE_CLI_NO_UPDATE_NOTIFIER: "1", COZE_CLI_NO_SKILL_NOTIFIER: "1",
      COZE_DISABLE_TELEMETRY: "true", NO_COLOR: "1",
    });
    if (access) env.COZE_API_TOKEN = access;
    return await fn((args, options) => runCli(work, env, args, options));
  } finally {
    // Only this call's private mkdtemp directory is ever removed.
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}
