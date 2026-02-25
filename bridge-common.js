"use strict";

const fs = require("node:fs");
const net = require("node:net");

function parseWslDefaultGateway() {
  try {
    const raw = fs.readFileSync("/proc/net/route", "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) {
        continue;
      }
      const cols = line.split(/\s+/);
      if (cols.length < 3) {
        continue;
      }
      const destinationHex = cols[1];
      const gatewayHex = cols[2];
      if (destinationHex !== "00000000" || !/^[0-9A-Fa-f]{8}$/.test(gatewayHex)) {
        continue;
      }
      const bytes = gatewayHex.match(/../g);
      if (!bytes || bytes.length !== 4) {
        continue;
      }
      const addr = bytes
        .reverse()
        .map((b) => Number.parseInt(b, 16))
        .join(".");
      if (net.isIP(addr) === 4) {
        return addr;
      }
    }
  } catch (_) {}
  return null;
}

function parseWslNameserver() {
  try {
    const resolv = fs.readFileSync("/etc/resolv.conf", "utf8");
    const match = resolv.match(/^nameserver\s+([^\s#]+)\s*$/m);
    return match ? match[1] : null;
  } catch (_) {
    return null;
  }
}

function detectWslWindowsHosts() {
  if (process.platform !== "linux") {
    return [];
  }

  const isLikelyWsl = (() => {
    if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
      return true;
    }
    try {
      const release = fs
        .readFileSync("/proc/sys/kernel/osrelease", "utf8")
        .toLowerCase();
      if (release.includes("microsoft")) {
        return true;
      }
    } catch (_) {}
    return fs.existsSync("/mnt/c/Windows/System32/cmd.exe");
  })();

  if (!isLikelyWsl) {
    return [];
  }

  const out = [];
  const seen = new Set();
  const add = (host) => {
    if (typeof host !== "string") {
      return;
    }
    const trimmed = host.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    out.push(trimmed);
  };

  // In WSL2, default gateway is usually the correct Windows host IP.
  add(parseWslDefaultGateway());
  // Keep nameserver as fallback for environments that route through it.
  add(parseWslNameserver());

  return out;
}

function isNativeDaemonProcess() {
  const scriptPath = String(process.argv[1] || "").toLowerCase();
  return scriptPath.includes("native-host-daemon");
}

function buildConnectHosts() {
  const hosts = [];
  const seen = new Set();

  const add = (host) => {
    if (typeof host !== "string") {
      return;
    }
    const trimmed = host.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    hosts.push(trimmed);
  };

  add(process.env.CLAUDE_EXT_BRIDGE_HOST);
  // Prefer localhost first; nameserver IPs can be stale in some WSL setups.
  add("127.0.0.1");
  add("localhost");
  for (const wslHost of detectWslWindowsHosts()) {
    add(wslHost);
  }

  return hosts.length ? hosts : ["127.0.0.1"];
}

const IPC_PORT = Number.parseInt(
  process.env.CLAUDE_EXT_BRIDGE_PORT || "48765",
  10
);

const CONNECT_HOSTS = buildConnectHosts();
const IPC_CONNECT_HOST = CONNECT_HOSTS[0];

const IPC_BIND_HOST =
  process.env.CLAUDE_EXT_BRIDGE_BIND_HOST ||
  (process.platform === "win32" && isNativeDaemonProcess()
    ? "0.0.0.0"
    : "127.0.0.1");

const IPC_CONNECT_ENDPOINTS = CONNECT_HOSTS.map((host) => ({
  host,
  port: IPC_PORT,
}));
const IPC_CONNECT_ENDPOINT = IPC_CONNECT_ENDPOINTS[0];
const IPC_BIND_ENDPOINT = { host: IPC_BIND_HOST, port: IPC_PORT };

const TOOL_DEFS = [
  {
    name: "computer",
    description:
      "Use mouse/keyboard interactions in the browser and take screenshots.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: [
            "left_click",
            "right_click",
            "type",
            "screenshot",
            "wait",
            "scroll",
            "key",
            "left_click_drag",
            "double_click",
            "triple_click",
            "zoom",
            "scroll_to",
            "hover",
          ],
        },
        tabId: { type: "number" },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
        start_coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
        text: { type: "string" },
        duration: { type: "number", minimum: 0, maximum: 30 },
        scroll_direction: { type: "string", enum: ["up", "down", "left", "right"] },
        scroll_amount: { type: "number", minimum: 1, maximum: 10 },
        region: {
          type: "array",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
        },
        repeat: { type: "number", minimum: 1, maximum: 100 },
        ref: { type: "string" },
        modifiers: { type: "string" },
      },
      required: ["action", "tabId"],
    },
  },
  {
    name: "javascript_tool",
    description: "Run JavaScript in the current page context.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["javascript_exec"] },
        text: { type: "string" },
        tabId: { type: "number" },
      },
      required: ["action", "text", "tabId"],
    },
  },
  {
    name: "navigate",
    description: "Navigate to a URL or move browser history forward/back.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string" },
        tabId: { type: "number" },
      },
      required: ["url", "tabId"],
    },
  },
  {
    name: "file_upload",
    description: "Upload local files to page file inputs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        paths: { type: "array", items: { type: "string" } },
        ref: { type: "string" },
        tabId: { type: "number" },
      },
      required: ["paths", "ref", "tabId"],
    },
  },
  {
    name: "find",
    description: "Find elements on the page using natural language.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string" },
        tabId: { type: "number" },
      },
      required: ["query", "tabId"],
    },
  },
  {
    name: "form_input",
    description: "Fill form elements by accessibility ref IDs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ref: { type: "string" },
        value: { type: ["string", "boolean", "number"] },
        tabId: { type: "number" },
      },
      required: ["ref", "value", "tabId"],
    },
  },
  {
    name: "get_page_text",
    description: "Extract raw text content from the current page.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "number" },
        max_chars: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "gif_creator",
    description: "Record/export a workflow GIF from browser actions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["start_recording", "stop_recording", "export", "clear"] },
        tabId: { type: "number" },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
        download: { type: "boolean" },
        filename: { type: "string" },
        options: { type: "object" },
      },
      required: ["action", "tabId"],
    },
  },
  {
    name: "read_console_messages",
    description: "Read browser console logs for the current tab/domain.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "number" },
        onlyErrors: { type: "boolean" },
        clear: { type: "boolean" },
        pattern: { type: "string" },
        limit: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "read_network_requests",
    description: "Read network requests captured for the current tab.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "number" },
        urlPattern: { type: "string" },
        clear: { type: "boolean" },
        limit: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "read_page",
    description: "Read page accessibility tree representation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        filter: { type: "string", enum: ["interactive", "all"] },
        tabId: { type: "number" },
        depth: { type: "number" },
        ref_id: { type: "string" },
        max_chars: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "resize_window",
    description: "Resize the active browser window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        width: { type: "number" },
        height: { type: "number" },
        tabId: { type: "number" },
      },
      required: ["width", "height", "tabId"],
    },
  },
  {
    name: "tabs_context",
    description: "Get tab context for the current tab group.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "number" },
      },
    },
  },
  {
    name: "tabs_create",
    description: "Create a new tab in the current tab group.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "number" },
      },
    },
  },
  {
    name: "update_plan",
    description: "Request user approval for a proposed action plan.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        domains: { type: "array", items: { type: "string" } },
        approach: { type: "array", items: { type: "string" } },
      },
      required: ["domains", "approach"],
    },
  },
  {
    name: "upload_image",
    description: "Upload captured/user image into page targets.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        imageId: { type: "string" },
        ref: { type: "string" },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
        tabId: { type: "number" },
        filename: { type: "string" },
      },
      required: ["imageId", "tabId"],
      anyOf: [{ required: ["ref"] }, { required: ["coordinate"] }],
    },
  },
  {
    name: "tabs_context_mcp",
    description: "Get MCP tab-group context (recommended first call).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        createIfEmpty: { type: "boolean" },
      },
    },
  },
  {
    name: "tabs_create_mcp",
    description: "Create a new tab inside the MCP tab group.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "shortcuts_list",
    description: "List Claude shortcuts/workflows.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "shortcuts_execute",
    description: "Execute a Claude shortcut/workflow.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        shortcutId: { type: "string" },
        command: { type: "string" },
      },
      anyOf: [{ required: ["shortcutId"] }, { required: ["command"] }],
    },
  },
  {
    name: "turn_answer_start",
    description:
      "Call immediately before writing the final text response to the user (extension internal marker).",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];

function nowIso() {
  return new Date().toISOString();
}

function logErr(...parts) {
  process.stderr.write(`[${nowIso()}] ${parts.join(" ")}\n`);
}

function decodeNativeMessages(chunk, state) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  const messages = [];

  while (state.buffer.length >= 4) {
    const messageLength = state.buffer.readUInt32LE(0);
    if (state.buffer.length < 4 + messageLength) {
      break;
    }

    const payload = state.buffer.subarray(4, 4 + messageLength);
    state.buffer = state.buffer.subarray(4 + messageLength);

    try {
      messages.push(JSON.parse(payload.toString("utf8")));
    } catch (err) {
      logErr("Failed to parse native message JSON:", String(err));
    }
  }

  return messages;
}

function encodeNativeMessage(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function writeNativeMessage(stream, message) {
  stream.write(encodeNativeMessage(message));
}

function createJsonLineClient(endpoint, onDisconnect) {
  const socket = net.createConnection(endpoint);
  const pending = new Map();
  let nextId = 1;
  let lineBuf = "";

  socket.setEncoding("utf8");

  socket.on("data", (chunk) => {
    lineBuf += chunk;
    for (;;) {
      const idx = lineBuf.indexOf("\n");
      if (idx < 0) {
        break;
      }
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (!line) {
        continue;
      }
      try {
        const msg = JSON.parse(line);
        if (msg && Object.prototype.hasOwnProperty.call(msg, "id")) {
          const p = pending.get(msg.id);
          if (p) {
            pending.delete(msg.id);
            if (msg.error) {
              p.reject(new Error(String(msg.error)));
            } else {
              p.resolve(msg.result);
            }
          }
        }
      } catch (err) {
        logErr("Invalid JSON line from daemon:", String(err));
      }
    }
  });

  socket.on("close", () => {
    for (const [id, p] of pending) {
      pending.delete(id);
      p.reject(new Error(`Daemon socket closed (pending id: ${id})`));
    }
    if (onDisconnect) {
      onDisconnect();
    }
  });

  socket.on("error", () => {
    // close event handles cleanup
  });

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  return {
    socket,
    request,
  };
}

module.exports = {
  IPC_PORT,
  IPC_CONNECT_HOST,
  IPC_BIND_HOST,
  IPC_CONNECT_ENDPOINTS,
  IPC_CONNECT_ENDPOINT,
  IPC_BIND_ENDPOINT,
  // Backward compatibility for older imports.
  IPC_ENDPOINT: IPC_CONNECT_ENDPOINT,
  TOOL_DEFS,
  decodeNativeMessages,
  writeNativeMessage,
  createJsonLineClient,
  logErr,
};
