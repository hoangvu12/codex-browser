"use strict";

const net = require("node:net");

const { IPC_CONNECT_ENDPOINT, TOOL_DEFS, logErr } = require("./bridge-common");

const SERVER_INFO = {
  name: "claude-extension-bridge",
  version: "0.1.0",
};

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

function daemonRequest(method, params, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(IPC_CONNECT_ENDPOINT);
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
      finish(new Error(`Timed out waiting for daemon (${method})`));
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
  const args = (params && params.arguments) || {};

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
            text: `Bridge status failed (${IPC_CONNECT_ENDPOINT.host}:${IPC_CONNECT_ENDPOINT.port}): ${String(err.message || err)}`,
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
    "MCP server ready. IPC endpoint:",
    `${IPC_CONNECT_ENDPOINT.host}:${IPC_CONNECT_ENDPOINT.port}`
  );
}

main();
