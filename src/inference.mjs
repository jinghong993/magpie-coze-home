import { CozeError } from "./cli.mjs";

const origin = "https://integration.coze.cn";
const cataloguePath = "/api/v1/integration/llm/models/list";
const chatPath = "/api/v3/chat/completions";

function failure(data, status) {
  const code = data?.error?.code ?? data?.code;
  const detail = data?.error?.message ?? data?.msg ?? data?.message;
  if (status === 401 || status === 403 || String(code) === "190000007") {
    return new CozeError("扣子未授予当前账号或项目模型直连权限，请重新登录后重试。", 401);
  }
  if (String(code) === "ErrNotFound" || /model not found/i.test(String(detail))) {
    return new CozeError("当前扣子项目不能使用所选模型，请刷新模型列表。", 400);
  }
  const message = typeof detail === "string"
    ? detail.replace(/Bearer\s+\S+|(?:pat|sat|oauth)_[\w.-]+/gi, "[已隐藏]").slice(0, 240)
    : "扣子模型服务请求失败。";
  return new CozeError(message, status === 429 ? 429 : status >= 400 ? status : 502);
}

function projectHeaders(projectId) {
  return {
    "X-Coze-Project-Id": projectId,
    "X-Coze-Runtime-Platform": "local",
    "X-Coze-Project-Env": "DEV",
  };
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

export async function readInferenceModels({ access, projectId, signal, fetcher = fetch }) {
  const response = await fetcher(origin + cataloguePath, {
    method: "POST", redirect: "error",
    headers: { ...projectHeaders(projectId), Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: "{}", signal,
  });
  const data = await readJson(response);
  if (!response.ok || !data || (data.code != null && Number(data.code) !== 0)) throw failure(data, response.status);
  if (!Array.isArray(data.data?.model_info_list)) throw new CozeError("扣子返回的直连模型目录无法识别。", 502);
  return data.data.model_info_list;
}

function directBody(body, stream) {
  const allowed = [
    "messages", "temperature", "top_p", "frequency_penalty", "presence_penalty",
    "max_tokens", "max_completion_tokens", "response_format", "reasoning_effort",
    "thinking_type", "stop",
  ];
  const out = { model: body.model, stream };
  for (const key of allowed) if (body[key] !== undefined) out[key] = body[key];
  return out;
}

async function responseFailure(response) {
  const type = response.headers.get("content-type") || "";
  if (!type.includes("text/event-stream")) throw failure(await readJson(response), response.status);
  const text = await response.text();
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).find(line => line.startsWith("data:"))?.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed?.error) throw failure(parsed, response.status);
    } catch (error) {
      if (error instanceof CozeError) throw error;
    }
  }
  throw new CozeError("扣子直连模型没有返回可读取的回复。", 502);
}

function parseEvent(block) {
  const data = block.split(/\r?\n/).find(line => line.startsWith("data:"))?.slice(5).trim();
  if (!data || data === "[DONE]") return null;
  try { return JSON.parse(data); } catch { throw new CozeError("扣子直连模型返回了无效的流式事件。", 502); }
}

function withDone(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let tail = "";
  const body = new ReadableStream({
    async start(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          tail = (tail + decoder.decode(value, { stream: true })).slice(-256);
          controller.enqueue(value);
        }
        tail += decoder.decode();
        if (!/data:\s*\[DONE\]\s*$/.test(tail)) {
          controller.enqueue(encoder.encode((tail.endsWith("\n\n") ? "" : "\n\n") + "data: [DONE]\n\n"));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

export async function inference({ access, projectId, body, signal, fetcher = fetch }) {
  const stream = body.stream === true;
  const response = await fetcher(origin + chatPath, {
    method: "POST", redirect: "error",
    headers: {
      ...projectHeaders(projectId), Authorization: "Bearer " + access, "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(directBody(body, true)), signal,
  });
  if (!response.ok) throw failure(await readJson(response), response.status);
  if (stream) return withDone(response);

  const text = await response.text();
  let content = "";
  let reasoning = "";
  let finish = null;
  let usage;
  let done = false;
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    if (block.includes("data: [DONE]")) done = true;
    const event = parseEvent(block);
    if (event?.error) throw failure(event, 502);
    const choice = event?.choices?.[0];
    if (choice) {
      content += choice.delta?.content ?? "";
      reasoning += choice.delta?.reasoning_content ?? "";
      finish = choice.finish_reason ?? finish;
    }
    usage = event?.usage ?? usage;
  }
  if (!done && !finish) throw new CozeError("扣子直连模型在本轮完成前断开了连接。", 502);
  if (!content && !reasoning) throw new CozeError("扣子直连模型未返回文本。", 502);
  const message = { role: "assistant", content };
  if (reasoning) message.reasoning_content = reasoning;
  return Response.json({
    id: "coze-direct", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model,
    choices: [{ index: 0, message, finish_reason: finish || "stop" }],
    ...(usage ? { usage } : {}),
  });
}
