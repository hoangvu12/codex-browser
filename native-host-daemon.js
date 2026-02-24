"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const {
  IPC_BIND_ENDPOINT,
  TOOL_DEFS,
  decodeNativeMessages,
  writeNativeMessage,
  logErr,
} = require("./bridge-common");

const TOOL_TIMEOUT_MS = 180000;
const BRIDGE_TOOL_SOURCE = "bridge";
const BRIDGE_PERMISSION_MODE = "skip_all_permission_checks";
const BRIDGE_HANDLE_PERMISSION_PROMPTS = false;

const nativeState = { buffer: Buffer.alloc(0) };
const ipcClients = new Set();

let extensionConnected = false;
let currentToolCall = null;
const toolQueue = [];
let childInflightToolRequests = 0;

const proxyConfig = parseArgs(process.argv.slice(2));
let proxyChild = null;
const proxyState = { buffer: Buffer.alloc(0) };

function parseArgs(argv) {
  const out = {
    proxyManifest: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--proxy-manifest" && i + 1 < argv.length) {
      out.proxyManifest = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

function loadNativeHostManifest(manifestPath) {
  const raw = fs.readFileSync(manifestPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Manifest is not an object");
  }
  if (!parsed.path || typeof parsed.path !== "string") {
    throw new Error("Manifest missing 'path' string");
  }
  const args = Array.isArray(parsed.args)
    ? parsed.args.map((a) => String(a))
    : [];
  return {
    command: parsed.path,
    args,
  };
}

function cleanupEndpoint() {
  return;
}

function sendToExtension(message) {
  try {
    writeNativeMessage(process.stdout, message);
    return true;
  } catch (err) {
    logErr("Failed writing to native stdout:", String(err));
    return false;
  }
}

function sendToProxy(message) {
  if (!proxyChild || !proxyChild.stdin || proxyChild.killed) {
    return false;
  }
  try {
    writeNativeMessage(proxyChild.stdin, message);
    return true;
  } catch (err) {
    logErr("Failed writing to proxy child stdin:", String(err));
    return false;
  }
}

function isProxyEnabled() {
  return Boolean(proxyConfig.proxyManifest);
}

function quoteCmdArg(arg) {
  const s = String(arg);
  if (!s.length) {
    return "\"\"";
  }
  if (/[\s"&|<>^]/.test(s)) {
    return `"${s.replace(/"/g, "\"\"")}"`;
  }
  return s;
}

function startProxyChild() {
  if (!isProxyEnabled()) {
    return;
  }

  let host;
  try {
    host = loadNativeHostManifest(proxyConfig.proxyManifest);
  } catch (err) {
    logErr("Failed to load proxy manifest:", String(err));
    return;
  }

  logErr(
    "Starting proxy child host:",
    host.command,
    host.args.length ? host.args.join(" ") : "(no args)"
  );

  const isCmdScript =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(host.command);

  let childCommand = host.command;
  let childArgs = host.args;
  const childOptions = {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  };

  if (isCmdScript) {
    childCommand = [host.command, ...host.args].map(quoteCmdArg).join(" ");
    childArgs = [];
    childOptions.shell = true;
  }

  try {
    proxyChild = spawn(childCommand, childArgs, childOptions);
  } catch (err) {
    logErr("Failed to spawn proxy child:", String(err));
    proxyChild = null;
    return;
  }

  proxyChild.stdout.on("data", (chunk) => {
    const messages = decodeNativeMessages(chunk, proxyState);
    for (const msg of messages) {
      if (msg && msg.type === "tool_request") {
        childInflightToolRequests += 1;
      }
      sendToExtension(msg);
    }
  });

  proxyChild.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8").trim();
    if (text) {
      logErr("[proxy-child]", text);
    }
  });

  proxyChild.on("close", (code, signal) => {
    logErr("Proxy child exited:", `code=${String(code)}`, `signal=${String(signal)}`);
    proxyChild = null;
    childInflightToolRequests = 0;
  });

  proxyChild.on("error", (err) => {
    logErr("Proxy child error:", String(err));
  });
}

function notifyMcpState() {
  if (!extensionConnected) {
    return;
  }
  if (ipcClients.size > 0) {
    sendToExtension({ type: "mcp_connected" });
  } else {
    sendToExtension({ type: "mcp_disconnected" });
  }
}

function failToolCall(call, reason) {
  clearTimeout(call.timer);
  call.respond({ error: reason });
}

function processToolQueue() {
  if (!extensionConnected || currentToolCall || toolQueue.length === 0) {
    return;
  }
  if (childInflightToolRequests > 0) {
    // Avoid stealing tool responses that belong to the real host.
    return;
  }

  const next = toolQueue.shift();
  currentToolCall = next;

  const ok = sendToExtension({
    type: "tool_request",
    method: "execute_tool",
    params: {
      tool: next.tool,
      args: next.args || {},
      client_id: next.clientId || "codex-mcp",
      source: BRIDGE_TOOL_SOURCE,
      permissionMode: BRIDGE_PERMISSION_MODE,
      handlePermissionPrompts: BRIDGE_HANDLE_PERMISSION_PROMPTS,
    },
  });

  if (!ok) {
    currentToolCall = null;
    failToolCall(next, "Failed to send request to extension");
    processToolQueue();
    return;
  }

  next.timer = setTimeout(() => {
    if (currentToolCall === next) {
      currentToolCall = null;
      failToolCall(next, `Timed out waiting for tool_response (${TOOL_TIMEOUT_MS} ms)`);
      processToolQueue();
    }
  }, TOOL_TIMEOUT_MS);
}

function respondIpc(socket, id, result, error) {
  socket.write(`${JSON.stringify({ id, result, error })}\n`);
}

function handleIpcRequest(socket, req) {
  const { id, method, params } = req;
  if (typeof id === "undefined") {
    return;
  }

  if (method === "status") {
    respondIpc(socket, id, {
      extensionConnected,
      mcpClients: ipcClients.size,
      queueDepth: toolQueue.length + (currentToolCall ? 1 : 0),
      childInflightToolRequests,
    });
    return;
  }

  if (method === "list_tools") {
    respondIpc(socket, id, { tools: TOOL_DEFS });
    return;
  }

  if (method === "call_tool") {
    if (!extensionConnected) {
      respondIpc(
        socket,
        id,
        null,
        "Extension is not connected. Open the Claude extension sidepanel first."
      );
      return;
    }

    const tool = params && params.tool;
    const args = (params && params.args) || {};
    const clientId = (params && params.clientId) || "codex-mcp";

    if (!tool || typeof tool !== "string") {
      respondIpc(socket, id, null, "Missing or invalid 'tool' name");
      return;
    }

    toolQueue.push({
      tool,
      args,
      clientId,
      respond: (payload) => {
        respondIpc(socket, id, payload || null, null);
      },
      timer: null,
    });
    processToolQueue();
    return;
  }

  respondIpc(socket, id, null, `Unknown IPC method: ${String(method)}`);
}

function startIpcServer() {
  cleanupEndpoint();

  const server = net.createServer((socket) => {
    ipcClients.add(socket);
    notifyMcpState();

    socket.setEncoding("utf8");
    let buf = "";

    socket.on("data", (chunk) => {
      buf += chunk;
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx < 0) {
          break;
        }
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) {
          continue;
        }
        try {
          handleIpcRequest(socket, JSON.parse(line));
        } catch (err) {
          logErr("Invalid IPC JSON:", String(err));
        }
      }
    });

    socket.on("close", () => {
      ipcClients.delete(socket);
      notifyMcpState();
    });

    socket.on("error", () => {
      ipcClients.delete(socket);
      notifyMcpState();
    });
  });

  server.on("error", (err) => {
    logErr("IPC server error:", String(err));
  });

  server.listen(IPC_BIND_ENDPOINT.port, IPC_BIND_ENDPOINT.host, () => {
    logErr("IPC bridge listening at", IPC_BIND_ENDPOINT.host + ":" + String(IPC_BIND_ENDPOINT.port));
  });

  const stop = () => {
    try {
      server.close();
    } catch (_) {}
    cleanupEndpoint();
  };

  process.on("exit", stop);
  process.on("SIGINT", () => {
    stop();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    stop();
    process.exit(0);
  });
}

function handleNativeMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }
  extensionConnected = true;

  switch (msg.type) {
    case "ping":
      sendToExtension({ type: "pong" });
      if (isProxyEnabled()) {
        sendToProxy(msg);
      }
      processToolQueue();
      return;
    case "get_status":
      sendToExtension({ type: "status_response" });
      if (isProxyEnabled()) {
        sendToProxy(msg);
      }
      return;
    case "tool_response":
      if (!currentToolCall) {
        if (childInflightToolRequests > 0) {
          childInflightToolRequests -= 1;
        }
        if (isProxyEnabled()) {
          sendToProxy(msg);
        } else {
          logErr("Received tool_response with no in-flight request");
        }
        processToolQueue();
        return;
      }
      clearTimeout(currentToolCall.timer);
      currentToolCall.respond(msg);
      currentToolCall = null;
      processToolQueue();
      return;
    case "notification":
      if (isProxyEnabled()) {
        sendToProxy(msg);
      }
      return;
    default:
      if (isProxyEnabled()) {
        sendToProxy(msg);
      }
      return;
  }
}

function main() {
  if (isProxyEnabled()) {
    startProxyChild();
  }

  process.stdin.on("data", (chunk) => {
    const messages = decodeNativeMessages(chunk, nativeState);
    for (const msg of messages) {
      handleNativeMessage(msg);
    }
  });

  process.stdin.on("end", () => {
    extensionConnected = false;
    if (currentToolCall) {
      failToolCall(currentToolCall, "Extension disconnected");
      currentToolCall = null;
    }
    while (toolQueue.length) {
      const call = toolQueue.shift();
      failToolCall(call, "Extension disconnected");
    }
    if (proxyChild && !proxyChild.killed) {
      try {
        proxyChild.kill();
      } catch (_) {}
    }
    process.exit(0);
  });

  startIpcServer();
  logErr("Native host daemon started:", path.resolve(__filename));
}

main();
