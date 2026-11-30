import assert from "node:assert/strict";
import test from "node:test";
import * as entry from "../index.mjs";
import { authorize, refresh } from "../src/auth.mjs";
import { CozeError, withCli } from "../src/cli.mjs";
import { messagesOf } from "../src/home.mjs";
import { createProvider } from "../src/provider.mjs";

const auth = { type: "oauth", access: "access", cozeAccount: "account" };
const signal = () => new AbortController().signal;

test("plugin exposes one direct Coze provider and the official CLI client ID", async () => {
  assert.deepEqual(Object.keys(entry), ["CozeHomePlugin"]);
  const hooks = await entry.CozeHomePlugin();
  const config = {};
  await hooks.config(config);
  assert.equal(hooks.provider.id, "coze-home");
  assert.equal(config.provider["coze-home"].models["doubao-seed-2-1-turbo-260628"].tool_call, false);
  assert.equal(hooks.auth.methods[0].type, "oauth");
  const info = await withCli(null, run => run(["config", "get", "clientId"]));
  assert.match(info.value, /\.app\.coze$/);
});

const device = { verification_uri: "https://www.coze.cn/activate", device_code: "device", user_code: "ABC", interval: 1, expires_in: 300 };
const loginEnv = () => ({ client: async () => "app", pause: async () => {}, profile: async () => ({ user_id: "uid" }) });

test("official device login, callback, expiry and refresh rotation", async () => {
  const delays = [];
  const responses = [device, { error: "authorization_pending" }, { error: "slow_down" },
    { access_token: "token", refresh_token: "r1", expires_in: 3600 }];
  const start = await authorize(undefined, {}, {
    ...loginEnv(), pause: async ms => delays.push(ms),
    request: async () => responses.shift(),
  });
  assert.equal(start.method, "auto");
  const saved = await start.callback();
  assert.deepEqual(delays, [1000, 1000, 6000]);
  assert.equal(saved.cozeAccount, "uid");
  const expiry = Math.floor(Date.now() / 1000) + 7200;
  assert.deepEqual(await refresh(saved, null, async () => ({
    access_token: "token2", refresh_token: "r2", expires_in: expiry,
  })), { access: "token2", refresh: "r2", expires: expiry * 1000 });
  await assert.rejects(refresh(saved, null, async () => ({ error: "invalid_grant" })), { signIn: "expired" });
});

test("Magpie model discovery and chat transport use the same live IDs", async () => {
  const catalog = async () => new Map([
    ["l2", { id: "l2", name: "Live 2", tool_call: false, modalities: { input: ["text"], output: ["text"] } }],
  ]);
  const calls = [];
  const hooks = createProvider({ catalog, reply: async ({ body }) => {
    calls.push(body);
    return body.stream
      ? new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
      : Response.json({ model: body.model, choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  } });
  const provider = { models: { "doubao-seed-2-1-turbo-260628": { api: { id: "doubao-seed-2-1-turbo-260628" } } } };
  const live = await hooks.provider.models(provider, { auth, signal: signal() });
  assert.deepEqual(Object.keys(live), ["l2"]);
  assert.equal(live.l2.api.id, "l2");
  const loader = await hooks.auth.loader(() => auth);
  const listed = await (await loader.fetch(loader.baseURL + "/models")).json();
  assert.deepEqual(listed.data.map(item => item.id), ["l2"]);
  for (const stream of [false, true]) {
    const response = await loader.fetch(loader.baseURL + "/chat/completions", { method: "POST",
      body: JSON.stringify({ model: "l2", stream, messages: [{ role: "user", content: "hello" }] }) });
    if (stream) assert.match(await response.text(), /\[DONE\]/);
    else assert.equal((await response.json()).model, "l2");
  }
  assert.deepEqual(calls.map(call => call.model), ["l2", "l2"]);
  assert.deepEqual(calls[0].messages, [{ role: "user", content: "hello" }]);
});

test("default model metadata does not leak into other models", async () => {
  const hooks = createProvider({
    catalog: async () => new Map([
      ["l2", { id: "l2", name: "Live 2", modalities: { input: ["text"], output: ["text"] } }],
    ]),
    reply: async () => Response.json({}),
  });
  const provider = { models: {
    "doubao-seed-2-1-turbo-260628": {
      name: "Default", description: "default only", quota_percent: 77,
      api: { id: "doubao-seed-2-1-turbo-260628" },
    },
  } };
  const live = await hooks.provider.models(provider, { auth, signal: signal() });
  assert.equal(live.l2.name, "Live 2");
  assert.equal(live.l2.description, undefined);
  assert.equal(live.l2.quota_percent, undefined);
  assert.equal(live.l2.id, "l2");
});

test("client tools, empty histories and hidden upstream errors are rejected", async () => {
  assert.throws(() => messagesOf({ model: "m", messages: [] }), { status: 400 });
  assert.throws(() => messagesOf({ model: "m", messages: [{ role: "user", content: "hello" }],
    tools: [{ type: "function" }] }), { status: 400 });
  assert.throws(() => messagesOf({ model: "m", messages: [{ role: "user", tool_calls: [{}], content: "hello" }] }), { status: 400 });
  const hooks = createProvider({ catalog: async () => new Map(), reply: async () => { throw new CozeError("token expired", 401); } });
  const loader = await hooks.auth.loader(() => auth);
  const response = await loader.fetch(loader.baseURL + "/chat/completions", { method: "POST",
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }) });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 401);
});
