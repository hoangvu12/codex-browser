"use strict";

const { spawnSync } = require("node:child_process");
const net = require("node:net");

const {
  IPC_CONNECT_ENDPOINT,
  IPC_CONNECT_ENDPOINTS,
  TOOL_DEFS,
  logErr,
} = require("./bridge-common");

const SERVER_INFO = {
  name: "claude-extension-bridge",
  version: "0.1.0",
};

const AUTO_RECONNECT =
  String(process.env.CLAUDE_EXT_BRIDGE_AUTO_RECONNECT || "1").toLowerCase() !== "0";
const RECONNECT_URL =
  process.env.CLAUDE_EXT_BRIDGE_RECONNECT_URL || "https://clau.de/chrome/reconnect";
const RECONNECT_COOLDOWN_MS = Number.parseInt(
  process.env.CLAUDE_EXT_BRIDGE_RECONNECT_COOLDOWN_MS || "5000",
  10
);
const RECONNECT_RETRY_DELAY_MS = Number.parseInt(
  process.env.CLAUDE_EXT_BRIDGE_RECONNECT_RETRY_DELAY_MS || "1400",
  10
);
let lastReconnectAttemptAt = 0;

function sendMcpMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendMcpResult(id, result) {
  sendMcpMessage({ jsonrpc: "2.0", id, result });
}

function sendMcpError(id, code, message, data) {
  sendMcpMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message, data },
  });
}

function parseMcpFrames(chunk, state) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  const messages = [];

  for (;;) {
    const crlfHeaderEnd = state.buffer.indexOf("\r\n\r\n");
    const lfHeaderEnd = state.buffer.indexOf("\n\n");

    let headerEnd = -1;
    let headerBytes = 0;
    if (crlfHeaderEnd >= 0 && lfHeaderEnd >= 0) {
      if (crlfHeaderEnd <= lfHeaderEnd) {
        headerEnd = crlfHeaderEnd;
        headerBytes = 4;
      } else {
        headerEnd = lfHeaderEnd;
        headerBytes = 2;
      }
    } else if (crlfHeaderEnd >= 0) {
      headerEnd = crlfHeaderEnd;
      headerBytes = 4;
    } else if (lfHeaderEnd >= 0) {
      headerEnd = lfHeaderEnd;
      headerBytes = 2;
    }

    if (headerEnd < 0) {
      // Fallback: support line-delimited JSON transport.
      const lineEnd = state.buffer.indexOf("\n");
      if (lineEnd < 0) {
        break;
      }
      const raw = state.buffer.subarray(0, lineEnd).toString("utf8");
      state.buffer = state.buffer.subarray(lineEnd + 1);
      const line = raw.trim();
      if (!line) {
        continue;
      }
      if (line.startsWith("{") || line.startsWith("[")) {
        try {
          messages.push(JSON.parse(line));
        } catch (err) {
          logErr("Failed parsing line JSON:", String(err));
        }
        continue;
      }
      continue;
    }

    const headerText = state.buffer.subarray(0, headerEnd).toString("utf8");
    const headers = headerText.split(/\r?\n/);
    let contentLength = null;
    for (const h of headers) {
      const idx = h.indexOf(":");
      if (idx <= 0) {
        continue;
      }
      const key = h.slice(0, idx).trim().toLowerCase();
      const value = h.slice(idx + 1).trim();
      if (key === "content-length") {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          contentLength = parsed;
        }
      }
    }

    if (contentLength === null) {
      state.buffer = state.buffer.subarray(headerEnd + headerBytes);
      continue;
    }

    const fullLen = headerEnd + headerBytes + contentLength;
    if (state.buffer.length < fullLen) {
      break;
    }

    const body = state.buffer
      .subarray(headerEnd + headerBytes, fullLen)
      .toString("utf8");
    state.buffer = state.buffer.subarray(fullLen);

    try {
      messages.push(JSON.parse(body));
    } catch (err) {
      logErr("Failed parsing MCP JSON:", String(err));
    }
  }

  return messages;
}

function endpointLabel(endpoint) {
  return `${endpoint.host}:${endpoint.port}`;
}

function uniqueEndpoints(endpoints) {
  const seen = new Set();
  const out = [];
  for (const endpoint of endpoints) {
    if (!endpoint || typeof endpoint.host !== "string") {
      continue;
    }
    const host = endpoint.host.trim();
    const port = Number(endpoint.port);
    if (!host || !Number.isFinite(port)) {
      continue;
    }
    const key = `${host}:${port}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ host, port });
  }
  return out;
}

function getCandidateEndpoints() {
  return uniqueEndpoints([IPC_CONNECT_ENDPOINT, ...(IPC_CONNECT_ENDPOINTS || [])]);
}

function candidateEndpointsText() {
  return getCandidateEndpoints().map(endpointLabel).join(", ");
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRecoverableBridgeError(err) {
  const message = String((err && err.message) || err || "");
  const code = String((err && err.code) || "");

  if (
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ETIMEDOUT" ||
    code === "EACCES" ||
    code === "EPERM"
  ) {
    return true;
  }

  return (
    /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EACCES|EPERM/i.test(
      message
    ) ||
    /Timed out waiting for daemon/i.test(message) ||
    /Daemon socket closed before response/i.test(message) ||
    /Extension is not connected/i.test(message)
  );
}

function trySpawnLauncher(command, args) {
  try {
    const result = spawnSync(command, args, {
      stdio: "ignore",
      windowsHide: true,
    });
    if (result.error) {
      return false;
    }
    return result.status === 0 || result.status === null;
  } catch (_) {
    return false;
  }
}

function triggerExtensionReconnect() {
  if (!AUTO_RECONNECT) {
    return false;
  }

  const now = Date.now();
  if (
    Number.isFinite(RECONNECT_COOLDOWN_MS) &&
    RECONNECT_COOLDOWN_MS > 0 &&
    now - lastReconnectAttemptAt < RECONNECT_COOLDOWN_MS
  ) {
    return false;
  }
  lastReconnectAttemptAt = now;

  const launchers = [];
  if (process.platform === "win32") {
    launchers.push({
      command: "cmd.exe",
      args: ["/c", "start", "", RECONNECT_URL],
    });
  } else if (process.platform === "linux") {
    launchers.push({
      command: "/mnt/c/Windows/System32/cmd.exe",
      args: ["/c", "start", "", RECONNECT_URL],
    });
    launchers.push({
      command: "cmd.exe",
      args: ["/c", "start", "", RECONNECT_URL],
    });
    launchers.push({
      command: "wslview",
      args: [RECONNECT_URL],
    });
    launchers.push({
      command: "xdg-open",
      args: [RECONNECT_URL],
    });
  } else if (process.platform === "darwin") {
    launchers.push({
      command: "open",
      args: [RECONNECT_URL],
    });
  }

  for (const launcher of launchers) {
    if (trySpawnLauncher(launcher.command, launcher.args)) {
      logErr(
        "Triggered extension reconnect URL via",
        launcher.command,
        `(${RECONNECT_URL})`
      );
      return true;
    }
  }

  logErr("Failed to trigger reconnect URL automatically:", RECONNECT_URL);
  return false;
}

function daemonRequestSingle(endpoint, method, params, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let settled = false;
    let buf = "";

    const finish = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket.end();
      } catch (_) {}
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    const timer = setTimeout(() => {
      const err = new Error(`Timed out waiting for daemon (${method})`);
      err.code = "ETIMEDOUT";
      finish(err);
    }, timeoutMs);

    socket.setEncoding("utf8");

    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
    });

    socket.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx < 0) {
        return;
      }
      const line = buf.slice(0, idx).trim();
      if (!line) {
        return;
      }
      try {
        const msg = JSON.parse(line);
        if (msg.error) {
          finish(new Error(String(msg.error)));
          return;
        }
        finish(null, msg.result);
      } catch (err) {
        finish(err);
      }
    });

    socket.on("error", (err) => {
      finish(err);
    });

    socket.on("close", () => {
      if (!settled) {
        finish(new Error(`Daemon socket closed before response (${method})`));
      }
    });
  });
}

function formatFailures(failures) {
  return failures
    .map((failure) => {
      const endpoint = endpointLabel(failure.endpoint);
      const msg = String((failure.error && failure.error.message) || failure.error);
      return `${endpoint}: ${msg}`;
    })
    .join(" | ");
}

async function requestAcrossEndpoints(method, params, timeoutMs) {
  const failures = [];

  for (const endpoint of getCandidateEndpoints()) {
    try {
      const result = await daemonRequestSingle(endpoint, method, params, timeoutMs);
      return { ok: true, result, endpoint, failures };
    } catch (error) {
      failures.push({ endpoint, error });
      if (!isRecoverableBridgeError(error)) {
        break;
      }
    }
  }

  return { ok: false, failures };
}

async function daemonRequest(method, params, timeoutMs = 20000) {
  let attempt = await requestAcrossEndpoints(method, params, timeoutMs);
  if (attempt.ok) {
    return attempt.result;
  }

  const recoverable = attempt.failures.some((f) => isRecoverableBridgeError(f.error));
  let reconnectAttempted = false;

  if (recoverable && triggerExtensionReconnect()) {
    reconnectAttempted = true;
    if (RECONNECT_RETRY_DELAY_MS > 0) {
      await sleep(RECONNECT_RETRY_DELAY_MS);
    }
    attempt = await requestAcrossEndpoints(method, params, timeoutMs);
    if (attempt.ok) {
      return attempt.result;
    }
  }

  const base = `Failed contacting daemon (${method})`;
  const suffix = reconnectAttempted ? " after reconnect attempt" : "";
  const details = formatFailures(attempt.failures);
  const message = details ? `${base}${suffix}: ${details}` : `${base}${suffix}`;

  const err = new Error(message);
  const firstCode = attempt.failures.find((f) => f.error && f.error.code);
  if (firstCode && firstCode.error && firstCode.error.code) {
    err.code = firstCode.error.code;
  }
  throw err;
}

function toText(value) {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch (_) {
    return String(value);
  }
}

function normalizeExtensionToolContent(value) {
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }

  if (Array.isArray(value)) {
    const blocks = [];
    for (const item of value) {
      if (
        item &&
        typeof item === "object" &&
        item.type === "text" &&
        typeof item.text === "string"
      ) {
        blocks.push({ type: "text", text: item.text });
      } else {
        blocks.push({ type: "text", text: toText(item) });
      }
    }
    return blocks.length ? blocks : [{ type: "text", text: "No output" }];
  }

  return [{ type: "text", text: toText(value) }];
}

function normalizeToolArgs(name, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {};
  }

  if (name !== "javascript_tool") {
    return args;
  }

  const normalized = { ...args };

  // Backward compatibility for older callers that used PascalCase names.
  if (typeof normalized.text !== "string" && typeof normalized.Code === "string") {
    normalized.text = normalized.Code;
  }
  if (typeof normalized.action !== "string" && typeof normalized.Action === "string") {
    normalized.action = normalized.Action;
  }

  if (typeof normalized.tabId !== "number") {
    if (typeof normalized.TabId === "number") {
      normalized.tabId = normalized.TabId;
    } else if (typeof normalized.TabId === "string") {
      const parsed = Number.parseInt(normalized.TabId, 10);
      if (Number.isFinite(parsed)) {
        normalized.tabId = parsed;
      }
    }
  }

  return normalized;
}

function getMcpTools() {
  return [
    {
      name: "bridge_status",
      description: "Return bridge connectivity status (extension + queue).",
      inputSchema: { type: "object", additionalProperties: false },
    },
    ...TOOL_DEFS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema || { type: "object", additionalProperties: true },
    })),
  ];
}

async function handleToolsCall(id, params) {
  const name = params && params.name;
  const rawArgs = (params && params.arguments) || {};

  if (!name || typeof name !== "string") {
    sendMcpError(id, -32602, "tools/call missing tool name");
    return;
  }

  if (name === "bridge_status") {
    try {
      const status = await daemonRequest("status", {});
      sendMcpResult(id, {
        content: [{ type: "text", text: toText(status) }],
      });
    } catch (err) {
      sendMcpResult(id, {
        content: [
          {
            type: "text",
            text: `Bridge status failed (${candidateEndpointsText()}): ${String(err.message || err)}`,
          },
        ],
        isError: true,
      });
    }
    return;
  }

  const exists = TOOL_DEFS.some((t) => t.name === name);
  if (!exists) {
    sendMcpError(id, -32602, `Unknown tool: ${name}`);
    return;
  }

  try {
    const args = normalizeToolArgs(name, rawArgs);
    const res = await daemonRequest("call_tool", {
      tool: name,
      args,
      clientId: "codex-mcp",
    });

    if (res && res.type === "tool_response") {
      if (res.error) {
        sendMcpResult(id, {
          content: normalizeExtensionToolContent(res.error.content),
          isError: true,
        });
        return;
      }
      if (res.result) {
        sendMcpResult(id, {
          content: normalizeExtensionToolContent(res.result.content),
        });
        return;
      }
    }

    sendMcpResult(id, { content: normalizeExtensionToolContent(res) });
  } catch (err) {
    sendMcpResult(id, {
      content: [{ type: "text", text: `Tool call failed: ${String(err.message || err)}` }],
      isError: true,
    });
  }
}

async function handleMcpRequest(req) {
  const { id, method, params } = req;

  if (!method || typeof method !== "string") {
    if (typeof id !== "undefined") {
      sendMcpError(id, -32600, "Invalid request: missing method");
    }
    return;
  }

  if (method === "initialize") {
    sendMcpResult(id, {
      protocolVersion: "2024-11-05",
      capabilities: {
        tools: {
          listChanged: false,
        },
      },
      serverInfo: SERVER_INFO,
    });
    return;
  }

  if (method === "tools/list") {
    sendMcpResult(id, {
      tools: getMcpTools(),
    });
    return;
  }

  if (method === "tools/call") {
    await handleToolsCall(id, params);
    return;
  }

  if (method === "ping") {
    sendMcpResult(id, {});
    return;
  }

  if (
    method === "notifications/initialized" ||
    method === "notifications/cancelled" ||
    typeof id === "undefined"
  ) {
    return;
  }

  sendMcpError(id, -32601, `Method not found: ${method}`);
}

function main() {
  const state = { buffer: Buffer.alloc(0) };

  process.stdin.on("data", (chunk) => {
    const messages = parseMcpFrames(chunk, state);
    for (const msg of messages) {
      handleMcpRequest(msg).catch((err) => {
        const id = msg && Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : null;
        if (id !== null) {
          sendMcpError(id, -32000, "Internal error", String(err.message || err));
        }
      });
    }
  });

  process.stdin.on("end", () => {
    process.exit(0);
  });

  logErr(
    "MCP server ready. IPC endpoints:",
    candidateEndpointsText()
  );
}

main();
