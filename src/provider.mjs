import { authorize, refresh } from "./auth.mjs";
import { CozeError, errorBody } from "./cli.mjs";
import { directReply, requestOf } from "./home.mjs";
import { DEFAULT_MODEL, directModels, MODEL } from "./models.mjs";

const baseURL = "https://coze-home.invalid/v1";

function failure(error) {
  if (error instanceof CozeError) return error;
  if (error?.name === "AbortError") return new CozeError("请求已取消。", 499);
  if (error?.name === "TimeoutError") return new CozeError("等待扣子模型回复超时。", 504);
  return new CozeError("无法完成扣子直连请求，请检查网络和登录状态。");
}

export function createProvider({ reply = directReply, catalog = directModels } = {}) {
  return {
    async config(config) {
      config.provider ??= {};
      const prior = config.provider[MODEL] ?? {};
      config.provider[MODEL] = {
        name: "扣子直连", npm: "@ai-sdk/openai-compatible", api: baseURL, ...prior,
        options: { baseURL, ...prior.options },
        models: {
          [DEFAULT_MODEL]: {
            name: "Doubao-Seed-2.1-turbo", tool_call: true, attachment: true,
            reasoning: true, temperature: true,
            modalities: { input: ["text", "image", "file"], output: ["text"] },
            capabilities: {
              temperature: true, reasoning: true, attachment: true, toolcall: true,
              input: { text: true, image: true, audio: false, video: false, pdf: true },
              output: { text: true, image: false, audio: false, video: false, pdf: false },
              interleaved: false,
            },
          },
          ...prior.models,
        },
      };
    },
    provider: {
      id: MODEL,
      async models(provider, { auth, signal } = {}) {
        if (auth?.type !== "oauth" || !auth.access) {
          console.error("[coze-home] catalog skipped: no OAuth access credential");
          return provider.models;
        }
        let live;
        try {
          live = await catalog(auth.access, signal);
        } catch (error) {
          console.error("[coze-home] catalog refresh failed:", error?.message ?? error);
          throw error;
        }
        const defaultModel = provider.models?.[DEFAULT_MODEL] ?? {};
        const template = Object.fromEntries(Object.entries(defaultModel).filter(([key]) =>
          !["id", "name", "description", "quota_percent"].includes(key)
        ));
        return Object.fromEntries([...live.values()].map(choice => {
          const prior = provider.models?.[choice.id] ?? template;
          return [choice.id, {
            ...prior, ...choice, providerID: MODEL,
            api: { url: baseURL, npm: "@ai-sdk/openai-compatible", ...prior.api, id: choice.id },
          }];
        }));
      },
    },
    auth: {
      provider: MODEL,
      methods: [{ type: "oauth", label: "扣子账号（浏览器登录）", authorize }],
      refresh,
      async loader(getAuth) {
        return {
          baseURL, apiKey: "magpie-coze-direct",
          async fetch(input, init) {
            try {
              const req = new Request(input, init);
              const path = new URL(req.url).pathname.replace(/\/$/, "");
              if (req.method === "GET" && path === "/v1/models") {
                const auth = await getAuth();
                const options = auth?.type === "oauth" && auth.access
                  ? [...(await catalog(auth.access, req.signal)).values()]
                  : [{ id: DEFAULT_MODEL, name: "Doubao-Seed-2.1-turbo" }];
                return Response.json({ object: "list", data: options.map(({ id, name }) => ({
                  id, name, object: "model", owned_by: "coze",
                })) });
              }
              if (path !== "/v1/chat/completions") throw new CozeError("此入口只提供 Chat Completions。", 404);
              if (req.method !== "POST") throw new CozeError("对话需要使用 POST。", 405);
              req.signal.throwIfAborted();
              let body;
              try { body = await req.json(); } catch { throw new CozeError("请求正文需要为 JSON。", 400); }
              if (!body || typeof body !== "object" || Array.isArray(body)) throw new CozeError("请求正文需要为 JSON 对象。", 400);
              const { messages, toolOptions } = requestOf(body);
              const auth = await getAuth();
              if (auth?.type !== "oauth" || !auth.access) {
                throw new CozeError("请先在 Magpie 的扣子直连供应商中登录。", 401);
              }
              return await reply({
                access: auth.access,
                body: {
                  ...body,
                  messages,
                  tools: toolOptions.tools,
                  tool_choice: toolOptions.toolChoice,
                  parallel_tool_calls: toolOptions.parallelToolCalls,
                },
                signal: req.signal,
              });
            } catch (cause) {
              const error = failure(cause);
              return Response.json(errorBody(error), { status: error.status });
            }
          },
        };
      },
    },
  };
}