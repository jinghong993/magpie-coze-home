import { CozeError } from "./cli.mjs";
import { inference } from "./inference.mjs";
import { directModels, modelRoutes, resolveProject, routeOfModel } from "./models.mjs";
import { projectReply } from "./project-chat.mjs";

function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  if (content.every(part => part?.type === "text" && typeof part.text === "string")) {
    return content.map(part => part.text).join("");
  }
  return content;
}

export function messagesOf(body) {
  if (typeof body.model !== "string" || !body.model.trim()) throw new CozeError("请选择扣子直连供应商中的模型。", 400);
  if (body.n != null && body.n !== 1) throw new CozeError("扣子每轮生成一个回复。", 400);
  const wantsTools = body.tools?.length || (body.tool_choice && body.tool_choice !== "none" && body.tool_choice !== "auto");
  if ((body.tool_choice !== "none" && wantsTools) || body.functions?.length) {
    throw new CozeError("扣子直连模型当前不启用客户端函数调用。", 400);
  }
  if (!Array.isArray(body.messages) || !body.messages.length) throw new CozeError("messages 至少需要一条消息。", 400);
  const messages = body.messages.map(message => {
    const role = message?.role;
    if (!["user", "assistant", "system", "developer"].includes(role) || message.tool_calls?.length || message.function_call) {
      throw new CozeError("扣子直连只接受文本或多模态聊天记录。", 400);
    }
    const content = textContent(message.content);
    if (content == null) throw new CozeError("消息内容需要使用字符串或内容片段数组。", 400);
    return { role, content };
  });
  if (messages.at(-1).role !== "user") throw new CozeError("对话末尾需要一条用户消息。", 400);
  const size = messages.reduce((total, message) =>
    total + (typeof message.content === "string" ? message.content.length : JSON.stringify(message.content).length), 0);
  if (size > 1_048_576) throw new CozeError("这条消息超过 1,048,576 字符上限。", 413);
  return messages;
}

export async function directReply({
  access,
  body,
  signal,
  project = resolveProject,
  invoke = inference,
  extended = projectReply,
  route = routeOfModel,
}) {
  const projectId = await project(access, signal);
  if (route === routeOfModel && invoke === inference
      && extended === projectReply && modelRoutes.size === 0) {
    try {
      await directModels(access, signal, { projectId });
    } catch (error) {
      if (error?.status === 401) throw error;
    }
  }
  if (route(body.model) === "project") {
    return extended({
      access,
      projectId,
      model: body.model,
      messages: body.messages,
      stream: body.stream === true,
      signal,
    });
  }
  return invoke({ access, projectId, body, signal });
}
