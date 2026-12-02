import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CozeError, cozeFailure, errorBody } from "./cli.mjs";
import { createToolCallParser, createToolTag, toolInstructions } from "./tool-protocol.mjs";

const CODE_ORIGIN = "https://code.coze.cn";
const WEB_ORIGIN = "https://www.coze.cn";
const PROJECT_API = "/v1/api/project";
const CHAT_MODE_ASK = 1;
const FRONTIER_AID = "1008033";
const TEMP_TITLE = "Magpie 临时推理";
const CLEANUP_DELAYS = [0, 150, 500, 1_000];

const devices = new Map();

function apiHeaders(access, accept = "application/json") {
  return {
    Authorization: "Bearer " + access,
    Accept: accept,
    "Content-Type": "application/json",
    Origin: WEB_ORIGIN,
    Referer: WEB_ORIGIN + "/",
  };
}

function responseData(payload) {
  if (payload?.code != null && Number(payload.code) !== 0) {
    throw cozeFailure({
      code: payload.code,
      message: payload.msg || payload.message,
      fallback: "扣子接口请求失败。",
    });
  }
  return payload?.Data ?? payload?.data ?? payload;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requestJson(fetcher, url, init, what) {
  const response = await fetcher(url, { redirect: "error", ...init });
  const payload = await readJson(response);
  if (!response.ok) {
    throw cozeFailure({
      code: payload?.code ?? payload?.error?.code,
      message: payload?.msg ?? payload?.message ?? payload?.error?.message,
      status: response.status,
      fallback: `${what}失败（HTTP ${response.status}）。`,
    });
  }
  if (!payload || typeof payload !== "object") throw new CozeError(`${what}返回了无效数据。`, 502);
  return responseData(payload);
}

async function createConversation({ access, projectId, signal, fetcher }) {
  const row = await requestJson(
    fetcher,
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/create`,
    {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify({ title: TEMP_TITLE, new_worktree: false }),
      signal,
    },
    "创建扣子临时推理会话",
  );
  const id = row?.id;
  if (typeof id !== "string" || !id) throw new CozeError("扣子没有返回临时推理会话 ID。", 502);
  return id;
}

async function configureConversation({ access, projectId, conversationId, model, signal, fetcher }) {
  await requestJson(
    fetcher,
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/${conversationId}/update_setting`,
    {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify({
        mode: CHAT_MODE_ASK,
        model_setting: { model_name: model },
        agent_tools: { enable_image_gen: false, enable_web_search: false },
      }),
      signal,
    },
    "设置扣子临时推理模型",
  );
}

async function initializeSession({ access, projectId, conversationId, signal, fetcher }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await requestJson(
      fetcher,
      `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/history?limit=10&conversation_id=${encodeURIComponent(conversationId)}`,
      { method: "GET", headers: apiHeaders(access), signal },
      "初始化扣子临时推理会话",
    );
    if (typeof row?.session_id === "string" && row.session_id) return row.session_id;
    if (attempt < 2) await delay(150 * (attempt + 1), undefined, { signal });
  }
  throw new CozeError("扣子没有返回临时推理会话上下文 ID。", 502);
}

async function frontierDevice(access, signal, fetcher) {
  const cached = devices.get(access);
  if (cached && cached.expires > Date.now()) return cached.id;
  const row = await requestJson(
    fetcher,
    `${WEB_ORIGIN}/api/coze_claw/resource/get_frontier_key?aid=${FRONTIER_AID}`,
    { method: "GET", headers: apiHeaders(access), signal },
    "读取扣子推理设备标识",
  );
  const id = String(row?.device_id ?? "");
  if (!/^\d+$/.test(id)) throw new CozeError("扣子没有返回有效的推理设备标识。", 502);
  devices.set(access, { id, expires: Date.now() + 5 * 60_000 });
  if (devices.size > 16) devices.delete(devices.keys().next().value);
  return id;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (!Array.isArray(content) || !content.every(part =>
    part?.type === "text" && typeof part.text === "string"
  )) {
    throw new CozeError("扣子扩展模型通道目前只接受文本聊天内容。", 400);
  }
  return content.map(part => part.text).join("");
}

export function projectPrompt(messages, toolOptions) {
  const transcript = messages.map(message => {
    if (message.role === "assistant" && message.tool_calls?.length) {
      const calls = message.tool_calls.map(call =>
        `[ASSISTANT_TOOL_CALL id="${call.id}" name="${call.function.name}"]\n${call.function.arguments}`
      ).join("\n");
      const text = contentText(message.content);
      const body = text ? `[ASSISTANT]\n${text}` : "";
      return body ? `${body}\n${calls}` : calls;
    }
    if (message.role === "tool") {
      const id = message.tool_call_id ? ` tool_call_id="${message.tool_call_id}"` : "";
      const name = message.name ? ` name="${message.name}"` : "";
      return `[TOOL_RESULT${id}${name}]\n${contentText(message.content)}`;
    }
    return `[${message.role.toUpperCase()}]\n${contentText(message.content)}`;
  }).join("\n\n");
  const active = toolOptions?.active === true;
  const head = active
    ? [
      "这是一个由 Magpie 转发的模型推理请求，不是编程任务。",
      "请把下面的客户端对话记录作为完整上下文，回答最后一条消息。",
      "如果需要调用客户端工具，请按下面规定的标签格式输出；否则直接给出回复。",
      "不要修改项目文件，也不要把任务继续交给其他代理。",
      "只输出回复本身，不要复述角色标签或这段说明。",
    ]
    : [
      "这是一个由 Magpie 转发的纯文本模型推理请求，不是编程任务。",
      "请把下面的客户端对话记录作为完整上下文，直接回答最后一条 USER 消息。",
      "不要使用或调用任何工具，不要修改项目文件，也不要把任务继续交给其他代理。",
      "只输出 ASSISTANT 下一条回复本身，不要复述角色标签或这段说明。",
    ];
  const instructions = active
    ? ["", "===== CLIENT TOOL INSTRUCTIONS START =====", toolInstructions(toolOptions), "===== CLIENT TOOL INSTRUCTIONS END ====="]
    : [];
  return [
    ...head,
    ...instructions,
    "",
    "===== CLIENT CONVERSATION START =====",
    transcript,
    "===== CLIENT CONVERSATION END =====",
  ].join("\n");
}

function integerJson(payload, field, value) {
  if (!/^\d+$/.test(String(value))) throw new CozeError("扣子返回了无效的整数标识。", 502);
  const marker = `__MAGPIE_${field.toUpperCase()}_${randomUUID()}__`;
  const probe = { ...payload, [field]: marker };
  return JSON.stringify(probe).replace(JSON.stringify(marker), String(value));
}

async function sendMessage({
  access, projectId, conversationId, sessionId, prompt, deviceId, signal, fetcher,
}) {
  const marker = randomBytes(16).toString("base64url").slice(0, 21);
  const message = {
    content: {
      query: {
        prompt: [{ type: "text", content: { text: prompt } }],
      },
    },
    session_id: sessionId,
    type: "query",
    project_id: projectId,
    conversation_id: conversationId,
    context: { agent: { chat_mode: CHAT_MODE_ASK } },
    local_msg_id: marker,
  };
  const body = integerJson({ message, project_id: projectId }, "device_id", deviceId);
  const response = await fetcher(
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/message/send`,
    {
      method: "POST",
      redirect: "error",
      headers: apiHeaders(access, "text/event-stream"),
      body,
      signal,
    },
  );
  if (!response.ok) {
    const payload = await readJson(response);
    throw cozeFailure({
      code: payload?.code ?? payload?.error?.code,
      message: payload?.msg ?? payload?.message ?? payload?.error?.message,
      status: response.status,
      fallback: `发送扣子临时推理消息失败（HTTP ${response.status}）。`,
    });
  }
  const type = response.headers.get("content-type") || "";
  if (!type.includes("text/event-stream")) {
    const payload = await readJson(response);
    if (payload) responseData(payload);
    throw new CozeError("扣子扩展模型通道没有返回流式回复。", 502);
  }
  return response;
}

async function deleteConversation({ access, projectId, conversationId, fetcher }) {
  for (const wait of CLEANUP_DELAYS) {
    if (wait) await delay(wait);
    try {
      await requestJson(
        fetcher,
        `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/${conversationId}/delete`,
        {
          method: "POST",
          headers: apiHeaders(access),
          body: "{}",
          signal: AbortSignal.timeout(10_000),
        },
        "清理扣子临时推理会话",
      );
      return;
    } catch {
      // A later attempt uses a fresh timeout signal. Conversation creation is
      // already complete, so the caller's aborted signal must not block cleanup.
    }
  }
}

function safeError(error, status = 502) {
  if (error instanceof CozeError) return error;
  const message = String(error?.message || "");
  if (error?.name === "AbortError" || /aborted/i.test(message)) {
    return new CozeError("扣子扩展模型请求已取消。", 499);
  }
  if (error?.name === "TimeoutError" || /timeout/i.test(message)) {
    return new CozeError("等待扣子扩展模型回复超时。", 504);
  }
  return new CozeError("扣子扩展模型请求失败。", status);
}

function eventError(event) {
  const detail = event?.content?.error;
  if (!detail) return null;
  return cozeFailure({
    code: detail.code,
    message: detail.error_msg || detail.message,
    fallback: "扣子扩展模型请求失败。",
  });
}

// Turn a Coze SSE body into parsed events. Account level failures such as a
// depleted balance arrive as an error event instead of an HTTP error status,
// so the caller has to see them before any reply text is handed to Magpie.
async function* projectEvents(body) {
  if (!body) throw new CozeError("扣子扩展模型没有返回可读取的流。", 502);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          yield JSON.parse(raw);
        } catch {
          throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
        }
      }
    }
    buffer += decoder.decode();
    for (const line of buffer.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        yield JSON.parse(raw);
      } catch {
        throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // A cancelled or already closed stream needs no further release.
    }
  }
}

function usageOf(event) {
  const cost = event?.content?.message_end?.token_cost;
  if (!cost) return undefined;
  return {
    prompt_tokens: Number(cost.input_tokens) || 0,
    completion_tokens: Number(cost.output_tokens) || 0,
    total_tokens: Number(cost.total_tokens) || 0,
  };
}

function chunk({ id, created, model, delta, finishReason = null, usage }) {
  return "data: " + JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }) + "\n\n";
}

// The events Magpie needs, in order, with the error handling shared by both
// the streaming and the non-streaming path.
function replyDelta(event) {
  if (event.type === "thinking" && event.content?.thinking) {
    return { reasoning_content: String(event.content.thinking) };
  }
  if (event.type === "answer" && event.content?.answer) {
    return { content: String(event.content.answer) };
  }
  return null;
}

function openStream(events, { model, cleanup, signal, parser }) {
  const id = "chatcmpl-" + randomUUID().replaceAll("-", "");
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  let cleanupPromise;

  const finish = () => {
    cleanupPromise ??= (async () => {
      try {
        await events.return();
      } catch {
        // Closing a stream that already ended has nothing left to release.
      }
      await cleanup();
    })();
    return cleanupPromise;
  };

  const onAbort = () => { void finish(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const body = new ReadableStream({
    async start(controller) {
      let emittedFinish = false;
      let hasContent = false;
      try {
        controller.enqueue(encoder.encode(chunk({
          id, created, model, delta: { role: "assistant", content: "" },
        })));
        for await (const event of events) {
          const error = eventError(event);
          if (error) throw error;
          if (event.type === "answer" && parser) {
            for (const parsed of parser.push(String(event.content?.answer ?? ""))) {
              if (parsed.type === "text") {
                hasContent = true;
                controller.enqueue(encoder.encode(chunk({
                  id, created, model, delta: { content: parsed.text },
                })));
              } else {
                hasContent = true;
                controller.enqueue(encoder.encode(chunk({
                  id, created, model, delta: { tool_calls: [parsed.call] },
                })));
              }
            }
          } else {
            const delta = replyDelta(event);
            if (delta) {
              hasContent = true;
              controller.enqueue(encoder.encode(chunk({ id, created, model, delta })));
            }
          }
          if (event.type === "message_end") {
            emittedFinish = true;
            for (const parsed of parser?.flush() ?? []) {
              if (parsed.type !== "text" || !parsed.text) continue;
              hasContent = true;
              controller.enqueue(encoder.encode(chunk({
                id, created, model, delta: { content: parsed.text },
              })));
            }
            controller.enqueue(encoder.encode(chunk({
              id, created, model, delta: {},
              finishReason: parser?.toolCalls ? "tool_calls" : "stop",
              usage: usageOf(event),
            })));
          }
        }
        if (signal?.aborted) {
          throw new CozeError("扣子扩展模型请求已取消。", 499);
        }
        if (!emittedFinish) {
          throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
        }
        if (!hasContent) {
          throw new CozeError("扣子扩展模型未返回文本。", 502);
        }
        // Delete the temporary project conversation before telling Magpie the
        // stream is complete. Magpie can otherwise finish the client request
        // as soon as it sees [DONE] while this cleanup is still in flight.
        await finish();
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (cause) {
        const error = safeError(cause);
        await finish();
        try {
          controller.enqueue(encoder.encode("data: " + JSON.stringify(errorBody(error)) + "\n\n"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch {
          // The client may already have canceled the response.
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        await finish();
      }
    },
    async cancel() {
      await finish();
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  });
}

async function collectReply(events, model, parser) {
  let content = "";
  let reasoning = "";
  let usage;
  let ended = false;
  const toolCalls = [];
  for await (const event of events) {
    const error = eventError(event);
    if (error) throw error;
    if (event.type === "answer" && parser) {
      for (const parsed of parser.push(String(event.content?.answer ?? ""))) {
        if (parsed.type === "text") content += parsed.text;
        else toolCalls.push(parsed.call);
      }
    } else {
      const delta = replyDelta(event);
      if (delta?.reasoning_content) reasoning += delta.reasoning_content;
      if (delta?.content) content += delta.content;
    }
    if (event.type === "message_end") {
      ended = true;
      usage = usageOf(event) ?? usage;
    }
  }
  if (!ended) throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
  for (const parsed of parser?.flush() ?? []) {
    if (parsed.type === "text") content += parsed.text;
    else toolCalls.push(parsed.call);
  }
  if (!content && !reasoning && !toolCalls.length) {
    throw new CozeError("扣子扩展模型未返回文本。", 502);
  }
  const message = { role: "assistant", content: content || (toolCalls.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map(call => ({
      id: call.id, type: call.type, function: call.function,
    }));
  }
  return {
    id: "chatcmpl-" + randomUUID().replaceAll("-", ""),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
    ...(usage ? { usage } : {}),
  };
}

// Coze answers an unusable account with an error event inside an HTTP 200
// stream, so the reply has to be inspected before Magpie is told the request
// succeeded. Otherwise a depleted balance looks like a normal empty answer.
async function acceptedEvents(events) {
  let hasContent = false;
  for (;;) {
    const { value: event, done } = await events.next();
    if (done) {
      throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
    }
    const error = eventError(event);
    if (error) throw error;
    if (replyDelta(event)) hasContent = true;
    if (event?.type === "message_end" && !hasContent) {
      throw new CozeError("扣子扩展模型未返回文本。", 502);
    }
    // message_start only opens the turn, so a failure can still follow it.
    // Wait for the first event that proves an answer is on its way.
    if (["thinking", "answer", "message_end"].includes(event?.type)) return event;
  }
}

// Hand the event read by acceptedEvents back before continuing the live stream.
async function* replayEvents(first, events) {
  yield first;
  yield* events;
}

export async function projectReply({
  access,
  projectId,
  model,
  messages,
  toolOptions,
  stream = false,
  signal,
  fetcher = fetch,
}) {
  const tools = toolOptions?.active ? toolOptions : null;
  const effective = tools ? { ...tools, tag: createToolTag() } : null;
  const prompt = projectPrompt(messages, effective);
  const parser = effective
    ? createToolCallParser({
      tag: effective.tag,
      allowedNames: effective.tools.map(tool => tool.function.name),
      forcedName: typeof effective.toolChoice === "object" ? effective.toolChoice.function.name : "",
      parallelToolCalls: effective.parallelToolCalls !== false,
    })
    : null;
  let conversationId;
  let cleanupStarted = false;
  const cleanup = async () => {
    if (!conversationId || cleanupStarted) return;
    cleanupStarted = true;
    await deleteConversation({ access, projectId, conversationId, fetcher });
  };
  try {
    conversationId = await createConversation({ access, projectId, signal, fetcher });
    await configureConversation({
      access, projectId, conversationId, model, signal, fetcher,
    });
    const sessionId = await initializeSession({
      access, projectId, conversationId, signal, fetcher,
    });
    const deviceId = await frontierDevice(access, signal, fetcher);
    const upstream = await sendMessage({
      access,
      projectId,
      conversationId,
      sessionId,
      prompt,
      deviceId,
      signal,
      fetcher,
    });
    const events = projectEvents(upstream.body);
    // Stop once Coze commits to an answer. A rejected request throws here,
    // before a response exists, so Magpie reports the real status instead of a
    // successful reply with no text.
    const first = await acceptedEvents(events);
    const replay = replayEvents(first, events);
    if (stream) {
      return openStream(replay, { model, cleanup, signal, parser });
    }
    try {
      return Response.json(await collectReply(replay, model, parser));
    } finally {
      await cleanup();
    }
  } catch (cause) {
    await cleanup();
    throw safeError(cause);
  }
}
