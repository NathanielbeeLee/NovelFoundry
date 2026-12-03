import { ZodError } from "zod";

function isAppErrorLike(error: unknown): boolean {
  return error instanceof Error
    && error.name === "AppError"
    && typeof (error as { statusCode?: unknown }).statusCode === "number";
}

export type ProviderErrorCategory =
  | "quota_exhausted"
  | "rate_limited"
  | "payment_required"
  | "auth_failed"
  | "model_not_found"
  | "context_length_exceeded"
  | "timeout"
  | "upstream_unavailable"
  | "connection_failed";

export interface ProviderErrorDiagnosis {
  statusCode: number;
  category: ProviderErrorCategory;
  message: string;
}

interface ExtractedErrorSignals {
  status: number | null;
  codes: string[];
  messages: string[];
  host?: string;
  port?: number | string;
  connectionCode?: string;
}

const MAX_CAUSE_DEPTH = 6;

const CONNECTION_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNABORTED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function readHttpStatus(record: Record<string, unknown>): number | null {
  const direct = record.status ?? record.statusCode;
  if (typeof direct === "number" && Number.isInteger(direct) && direct >= 400 && direct <= 599) {
    return direct;
  }
  const response = record.response;
  if (response && typeof response === "object") {
    const nested = (response as Record<string, unknown>).status ?? (response as Record<string, unknown>).statusCode;
    if (typeof nested === "number" && Number.isInteger(nested) && nested >= 400 && nested <= 599) {
      return nested;
    }
  }
  return null;
}

function extractSignals(error: unknown, depth = 0, out?: ExtractedErrorSignals): ExtractedErrorSignals {
  const signals: ExtractedErrorSignals = out ?? { status: null, codes: [], messages: [] };
  if (!error || depth > MAX_CAUSE_DEPTH) {
    return signals;
  }
  if (typeof error === "string") {
    if (error.trim()) signals.messages.push(error.trim());
    return signals;
  }
  if (typeof error !== "object") {
    return signals;
  }

  const record = error as Record<string, unknown>;
  if (signals.status === null) {
    signals.status = readHttpStatus(record);
  }
  if (typeof record.message === "string" && record.message.trim()) {
    signals.messages.push(record.message.trim());
  }
  if (typeof record.name === "string" && record.name.trim()) {
    signals.codes.push(record.name.trim());
  }
  for (const field of ["code", "type", "errorCode"]) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) {
      const trimmed = value.trim();
      signals.codes.push(trimmed);
      if (!signals.connectionCode && (CONNECTION_CODES.has(trimmed) || TIMEOUT_CODES.has(trimmed))) {
        signals.connectionCode = trimmed;
      }
    }
  }
  if (!signals.host && typeof record.host === "string" && record.host.trim()) {
    signals.host = record.host.trim();
    if (typeof record.port === "number" || typeof record.port === "string") {
      signals.port = record.port;
    }
  }

  if (record.error && typeof record.error === "object") {
    extractSignals(record.error, depth + 1, signals);
  }
  if (record.response && typeof record.response === "object") {
    const resp = record.response as Record<string, unknown>;
    if (resp.data && typeof resp.data === "object") {
      extractSignals(resp.data, depth + 1, signals);
    }
  }
  if ("cause" in record && record.cause) {
    extractSignals(record.cause, depth + 1, signals);
  }
  return signals;
}

export function diagnoseProviderError(error: unknown): ProviderErrorDiagnosis | null {
  if (!error || isAppErrorLike(error) || error instanceof ZodError) {
    return null;
  }

  const signals = extractSignals(error);
  const joinedCodes = signals.codes.join(" ").toLowerCase();
  const joinedMessages = signals.messages.join(" | ");
  const joinedLower = `${joinedCodes} ${joinedMessages.toLowerCase()}`;

  const isQuotaError = /insufficient_quota|quota[_\s-]*exceeded|billing|insufficient[_\s-]*balance|credit[_\s-]*balance|out of credits|余额不足|配额已用尽/.test(joinedLower);
  if (signals.status === 402 || (signals.status === 429 && isQuotaError) || (signals.status === null && /insufficient_quota|insufficient_balance/.test(joinedLower))) {
    return {
      statusCode: signals.status === 402 ? 402 : 429,
      category: signals.status === 402 ? "payment_required" : "quota_exhausted",
      message: "模型服务配额或账户余额不足。请前往对应模型提供商后台充值或检查额度，或在设置中切换到其它可用模型后重试。",
    };
  }

  if (signals.status === 429 || /rate[_\s-]*limit|too many requests|requests per minute|tokens per minute/.test(joinedLower)) {
    return {
      statusCode: 429,
      category: "rate_limited",
      message: "模型服务触发限流，当前请求过于频繁。请稍候片刻重试，或在设置中切换备用模型或降低并发。",
    };
  }

  if (
    signals.status === 401
    || signals.status === 403
    || /invalid_api_key|incorrect api key|authentication_error|permission_denied|unauthorized/.test(joinedLower)
  ) {
    return {
      statusCode: 502,
      category: "auth_failed",
      message: "上游模型服务鉴权失败（API Key 无效、已过期或无权访问所选模型）。请在设置中检查并更新 API Key、Base URL 与模型名称后重试。",
    };
  }

  if (
    /context_length_exceeded|maximum context length|max[_\s-]*context|prompt is too long|too many tokens|token limit/.test(joinedLower)
  ) {
    return {
      statusCode: 400,
      category: "context_length_exceeded",
      message: "本次请求内容超过所选模型的上下文上限。请缩小输入范围、减少附带资料，或切换到上下文窗口更大的模型后重试。",
    };
  }

  if (
    signals.status === 404
    && /model|endpoint|deployment|not[_\s-]*found|does not exist/.test(joinedLower)
  ) {
    return {
      statusCode: 502,
      category: "model_not_found",
      message: "上游模型服务未找到所选模型或接口地址无效。请在设置中核对模型名称、请求协议与 Base URL 后重试。",
    };
  }

  const isTimeout = signals.status === 408
    || signals.status === 504
    || signals.codes.some((code) => TIMEOUT_CODES.has(code) || code === "TimeoutError")
    || /\b(ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|request timed out|timed out|timeout exceeded/i.test(joinedMessages);
  if (isTimeout) {
    return {
      statusCode: 504,
      category: "timeout",
      message: "上游模型服务响应超时。请稍后重试，检查网络或代理连接，或在设置中切换响应更快的模型。",
    };
  }

  const isConnectionError = signals.codes.some((code) => CONNECTION_CODES.has(code))
    || /connection error|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|tls/i.test(joinedMessages);
  if (isConnectionError) {
    const target = signals.host
      ? `${signals.host}${signals.port ? `:${signals.port}` : ""}`
      : "上游模型服务";
    const codeSuffix = signals.connectionCode ? `（${signals.connectionCode}）` : "";
    return {
      statusCode: 502,
      category: "connection_failed",
      message: `上游模型服务连接失败：当前服务器无法连接到 ${target}${codeSuffix}。请检查该提供商的网络连通性、代理设置与 Base URL，或切换到其它可用模型提供商。`,
    };
  }

  if (
    (signals.status !== null && signals.status >= 500 && signals.status <= 599)
    || /overloaded_error|service[_\s-]*unavailable|bad gateway|internal server error/.test(joinedLower)
  ) {
    return {
      statusCode: 502,
      category: "upstream_unavailable",
      message: "上游模型服务暂时不可用或负载过高。请稍后重试，或在设置中切换到备用模型提供商。",
    };
  }

  return null;
}

export function formatProviderErrorMessage(error: unknown, fallback = "模型调用失败，请稍后重试。"): string {
  if (isAppErrorLike(error)) {
    return (error as Error).message;
  }
  const diagnosed = diagnoseProviderError(error);
  if (diagnosed) {
    return diagnosed.message;
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}
