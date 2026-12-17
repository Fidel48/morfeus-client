/**
 * api.ts
 *
 * All LLM API calls are routed through the Rust backend via Tauri commands.
 * This completely eliminates CORS issues — Rust's reqwest has no origin restrictions.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { AppSettings, ChatRequest, Model, StreamChunk, ToolDefinition } from '@/types';

export class LLMApiError extends Error {
  constructor(
    message: string,
    public status?: number,
    public code?: string
  ) {
    super(message);
    this.name = 'LLMApiError';
  }
}

export const WEB_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web using DuckDuckGo to find current information, live prices (Bitcoin, crypto, stocks), breaking news, weather, or current facts. You MUST call this tool whenever the user asks for current/live prices, today/latest news, or real-time information.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_webpage',
      description: 'Read the text content of a specific URL (website, article, documentation).',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full HTTP/HTTPS URL of the webpage to read.',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_youtube_video',
      description: 'Fetch the full spoken transcript of a YouTube video by its URL. Use this whenever the user pastes a YouTube link and wants a summary, key facts, or any information about the video content.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full YouTube video URL (e.g. https://www.youtube.com/watch?v=XXXXX or https://youtu.be/XXXXX)',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: "List the files and folders inside a directory on the user's local computer. ONLY use this when the user explicitly asks to browse or view a local folder on their computer or within their active workspace. NEVER use this on paths from pasted remote logs, Docker containers, or external systems.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: "The absolute path to the directory to list (e.g. /Users/john/Downloads on macOS or C:\\Users\\john\\Downloads on Windows).",
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_special_dirs',
      description: "Get the absolute paths to the user's standard directories: Home, Downloads, Documents, and Desktop. ONLY call this when the user asks to browse or locate files in standard system directories.",
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: "Recursively search for files or folders by name on the user's local host computer. ONLY use this when the user explicitly asks to find or locate a file on their own computer (e.g. 'find my report', 'where is file X'). NEVER use this tool when the user pastes remote logs (e.g. Raspberry Pi, Docker, SSH, server logs), stack traces, or asks general coding/debugging questions.",
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The filename or partial name to search for (case-insensitive). E.g. "resume", "fidel", "report 2024".',
          },
          root: {
            type: 'string',
            description: 'Optional: absolute path to start searching from. Defaults to the user home directory if not provided.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_local_file',
      description: "Read the full text content of a file on the user's local computer by its absolute path. Fully supports PDF documents (.pdf), Word documents (.docx), source code, and plain text files. Use this whenever the user asks to read, analyze, summarize, or inspect any local document, PDF, or file.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: "The absolute path to the local file to read (e.g. /Users/admin/Downloads/Live Scan Locations.pdf).",
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_python',
      description: "Write and execute Python code directly on the user's local machine. Use this to: run data analysis, execute automation scripts, process files, call APIs, fetch data from URLs, or run any Python logic. Always show the code you're about to run before executing it. The output (stdout + stderr) will be returned so you can explain the results.",
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'The complete Python code to execute. Must be valid Python 3 syntax.',
          },
          description: {
            type: 'string',
            description: 'A short one-line description of what this code does (shown to the user before execution).',
          },
        },
        required: ['code', 'description'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_python_file',
      description: "Run an existing .py script file on the user's local machine by its full file path. Use this when the user already has a Python script saved and wants to execute it. Use read_local_file first to inspect the script if needed.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The absolute path to the .py script to run (e.g. /Users/admin/Documents/fetch_data.py).',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'install_python_packages',
      description: "Install one or more Python packages using pip so they are available to run_python or run_python_file. Call this automatically when a run_python execution fails with a ModuleNotFoundError or ImportError. Pass all missing packages at once (space-separated).",
      parameters: {
        type: 'object',
        properties: {
          packages: {
            type: 'string',
            description: 'Space-separated list of pip package names to install. E.g. "requests pandas lxml" or "numpy matplotlib".',
          },
        },
        required: ['packages'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_terminal_command',
      description: "Execute a raw terminal command on the user's machine (mac/linux sh, windows cmd). Use this to install packages, scaffold projects (npm create), compile code, or interact with git. WARNING: This has full system access.",
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'The complete shell command to execute.',
          },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ssh_execute',
      description: "Execute a shell command on a remote machine or device (Raspberry Pi, Linux server, VPS, embedded system) over SSH. Automatically uses non-interactive batch mode and safe timeouts. Requires SSH key authentication configured on the host.",
      parameters: {
        type: 'object',
        properties: {
          host: {
            type: 'string',
            description: 'Remote hostname or IP address (e.g. "192.168.1.50" or "raspberrypi.local" or "myserver.com").',
          },
          command: {
            type: 'string',
            description: 'The shell command to execute remotely.',
          },
          user: {
            type: 'string',
            description: 'Optional remote username (e.g. "admin", "pi", "ubuntu").',
          },
          port: {
            type: 'number',
            description: 'Optional SSH port (defaults to 22).',
          },
          key_path: {
            type: 'string',
            description: 'Optional path to the SSH private key (e.g. "~/.ssh/id_ed25519").',
          },
        },
        required: ['host', 'command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spawn_background_process',
      description: "Start a long-running background command or dev server (e.g. 'npm run dev', 'python app.py', 'cargo run'). Does not block; returns a process ID. Use read_process_logs to check its output or kill_background_process to stop it.",
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'A unique identifier for this background process (e.g. "dev-server", "backend", "vite").',
          },
          command: {
            type: 'string',
            description: 'The complete command to run in the background.',
          },
          cwd: {
            type: 'string',
            description: 'Optional directory path to execute the command in. Defaults to the current active workspace.',
          },
        },
        required: ['id', 'command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_process_logs',
      description: "Read recent stdout and stderr output lines from a background process started with spawn_background_process.",
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'The identifier of the running background process.',
          },
          tail: {
            type: 'number',
            description: 'Maximum number of recent lines to return (default 50).',
          },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'kill_background_process',
      description: "Terminate a running background process by ID.",
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'The identifier of the process to stop.',
          },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_background_processes',
      description: "List all active and completed background processes with their running status, PID, and command.",
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_to_file',
      description: "Create a new file or overwrite an existing file with the provided content. Automatically creates parent directories. In Agent Coder mode, relative paths (e.g. 'index.html', 'src/App.tsx', 'server.py') automatically resolve into the active project workspace directory, and the file immediately opens in the editor.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The file path (relative to the active project workspace root, e.g. "index.html" or "src/app.js", or an absolute path) to create or overwrite.',
          },
          content: {
            type: 'string',
            description: 'The exact string content to write to the file.',
          },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: "Permanently delete a file or directory at the specified absolute path. WARNING: This action is irreversible.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The absolute path of the file or directory to delete.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: "Fast codebase search across workspace files. Searches file contents line-by-line for symbols, function definitions, variable names, or patterns. Skips build/dependency directories (node_modules, target, etc.). ONLY use this when searching the active local project codebase. NEVER use this on paths from pasted remote logs, Docker containers, or external systems.",
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search string or symbol to find across codebase files.',
          },
          root: {
            type: 'string',
            description: 'The root folder path to search within. If omitted, searches from project root or home.',
          },
          includes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional file extensions or patterns to include (e.g. ["*.rs", "*.tsx", "*.py"]).',
          },
          case_insensitive: {
            type: 'boolean',
            description: 'Whether search is case-insensitive. Defaults to true.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file_range',
      description: "Read a specific line range from a text file on the local computer with line numbers (e.g. lines 40 to 120). ONLY use this for files in the active local project workspace or when explicitly requested by the user. NEVER use this on remote or container paths.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The absolute path to the file to inspect.',
          },
          start_line: {
            type: 'number',
            description: 'The starting line number to read (1-indexed).',
          },
          end_line: {
            type: 'number',
            description: 'The ending line number to read (inclusive).',
          },
        },
        required: ['path', 'start_line', 'end_line'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'replace_in_file',
      description: "Surgically replace an exact code block in a file without rewriting the entire file. You must provide the exact existing target content (including indentation and newlines) and the replacement content. Preserves the rest of the file intact.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The absolute path of the file to modify.',
          },
          target_content: {
            type: 'string',
            description: 'The exact existing block of code to find and replace. Must match the file exactly.',
          },
          replacement_content: {
            type: 'string',
            description: 'The new block of code to replace target_content with.',
          },
          allow_multiple: {
            type: 'boolean',
            description: 'Whether to replace multiple occurrences if found. Default false (expects unique match).',
          },
        },
        required: ['path', 'target_content', 'replacement_content'],
      },
    },
  },
  // ── Vision & Control (Violoop Architecture) ──
  {
    type: 'function',
    function: {
      name: 'analyze_screen',
      description: "Capture the user's primary monitor as a screenshot and return it as a Base64-encoded PNG string. Use this to 'see' what the user is working on, read error messages, or find UI elements to click.",
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mouse_move',
      description: "Move the mouse cursor to absolute screen coordinates (x, y).",
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X coordinate' },
          y: { type: 'number', description: 'Y coordinate' },
        },
        required: ['x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mouse_click',
      description: "Click the mouse at the current cursor position.",
      parameters: {
        type: 'object',
        properties: {
          button: { type: 'string', description: "The button to click: 'left', 'right', or 'middle'." },
        },
        required: ['button'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'type_text',
      description: "Type a string of text at the current cursor location (simulates rapid keyboard input).",
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The text to type.' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'press_key',
      description: "Press and release a specific keyboard key (e.g., 'enter', 'tab', 'escape', 'space').",
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: "The key name to press." },
        },
        required: ['key'],
      },
    },
  },
  // ── MCP (Model Context Protocol) Extensibility Tools ──
  {
    type: 'function',
    function: {
      name: 'list_mcp_servers',
      description: 'List all configured Model Context Protocol (MCP) servers in Morfeus, including their live connection status, command details, and discovered tools.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'connect_mcp_server',
      description: 'Register and connect to a Model Context Protocol (MCP) server. Once connected, its tools become dynamically available in Morfeus. Supports stdio (command + args) or SSE (url). Use this when the user asks to connect or integrate with an MCP server (e.g. FreeCAD MCP, GitHub, SQLite, Postgres, or custom local tools).',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Unique slug/identifier for the server (e.g. "freecad", "github", "sqlite").',
          },
          name: {
            type: 'string',
            description: 'Human-friendly display name (e.g. "FreeCAD MCP", "GitHub Assistant").',
          },
          transport: {
            type: 'string',
            enum: ['stdio', 'sse'],
            description: 'Connection transport: "stdio" for local process or "sse" for remote URL. Defaults to "stdio".',
          },
          command: {
            type: 'string',
            description: 'Command or executable for stdio transport (e.g. "npx", "python", "uvx", "docker"). Required if transport is stdio.',
          },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'Command line arguments for the server (e.g. ["-y", "@modelcontextprotocol/server-filesystem", "/Users/admin/Documents"]).',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional environment variables needed by the server (e.g. {"GITHUB_PERSONAL_ACCESS_TOKEN": "..."}).',
          },
          url: {
            type: 'string',
            description: 'URL for SSE transport (e.g. "http://localhost:8000/sse"). Required if transport is sse.',
          },
        },
        required: ['id', 'name', 'transport'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remove_mcp_server',
      description: 'Disconnect and remove a configured MCP server by its unique ID.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'The ID of the MCP server to disconnect and remove.',
          },
        },
        required: ['id'],
      },
    },
  },
  // ── Session & Voice Call Control (`EndCallTool`) ──
  {
    type: 'function',
    function: {
      name: 'end_call',
      description:
        "Call when the user says 'end the call', 'end the chat', 'hang up', 'stop listening', 'goodbye', 'bye', 'that's all for now', or indicates they are done with the voice or chat session.",
      parameters: {
        type: 'object',
        properties: {
          farewell: {
            type: 'string',
            description:
              'A warm, concise 1-sentence farewell message to speak/show to the user before ending the session (e.g. "Goodbye! Have a great rest of your day.").',
          },
        },
        required: [],
      },
    },
  },
];

/**
 * Chat Toolset:
 * Minimal, lightweight read-only tools designed for lightning-fast response times
 * without heavy tool grammar prefill overhead. Allows web search and looking for/summarizing PC files.
 */
export const FAST_CHAT_TOOL_NAMES = new Set([
  'web_search',
  'read_webpage',
  'get_special_dirs',
  'search_files',
  'list_directory',
  'read_local_file',
  'end_call',
]);

export const FAST_CHAT_TOOLS: ToolDefinition[] = WEB_TOOLS.filter((t) =>
  FAST_CHAT_TOOL_NAMES.has(t.function.name)
);

// ─── Model Context Resolution ───────────────────────────────────────────────

/** In-memory cache for dynamic model context limits (e.g. from Ollama /api/show) */
const modelContextLimitCache = new Map<string, number>();

/**
 * Detect physical context window limits encoded in model identifiers
 * (e.g. "gemma-4-12b-16k", "qwen2.5-coder-32k", "llama-3-8k", "mistral-7b-4k", etc.)
 */
export function detectModelContextLimit(modelId?: string): number | null {
  if (!modelId) return null;
  const lower = modelId.toLowerCase();
  if (modelContextLimitCache.has(lower)) {
    return modelContextLimitCache.get(lower)!;
  }
  // Match explicit context tags in model name: e.g. "16k", "-16k", "_16k", ":16k", "8k", "32k", etc.
  const match = lower.match(/(?:^|[-_:])(2|4|8|16|32|64|128|256)k(?::|$|[-_])/);
  if (match) {
    const k = parseInt(match[1], 10);
    if (!isNaN(k)) return k * 1024;
  }
  if (lower.includes('phi-3-mini-4k') || lower.includes('phi-2')) return 4096;
  if (lower.includes('llama-2-')) return 4096;
  if (lower.includes('mistral-7b-v0.1') || lower.includes('mistral-7b-v0.2')) return 8192;
  return null;
}

/**
 * Resolves the effective context length for a given model.
 * If the user has explicitly configured a context length (e.g. 32K, 64K, 16K in Params/Settings),
 * respect the user's setting so users with capable GPUs are never artificially throttled.
 * Only fallback to detected model limits or default if no context was configured.
 */
export function resolveEffectiveContextLength(
  modelId: string | undefined,
  configuredContext: number | undefined
): number {
  if (configuredContext && configuredContext >= 1024) {
    return configuredContext;
  }
  const detected = detectModelContextLimit(modelId);
  return detected ?? 16384;
}

/** Record a dynamically detected context limit for a model (e.g. from Ollama /api/show) */
export function recordModelContextLimit(modelId: string, limit: number): void {
  if (modelId && limit >= 1024) {
    modelContextLimitCache.set(modelId.toLowerCase(), limit);
  }
}

/** Fetch dynamic context limit for Ollama models via Rust proxy (bypasses CORS) */
export async function fetchOllamaModelContext(baseUrl: string, modelName: string): Promise<number | null> {
  if (!baseUrl || !modelName) return null;
  try {
    const ctx = await invoke<number | null>('proxy_get_ollama_context', {
      baseUrl,
      modelName,
    });
    if (ctx && typeof ctx === 'number' && ctx >= 1024) {
      recordModelContextLimit(modelName, ctx);
      return ctx;
    }
  } catch (e) {
    console.debug('[OllamaContext] Failed to query model context:', e);
  }
  return null;
}

// ─── Model list ──────────────────────────────────────────────────────────────

/** Fetch available models via Rust backend (no CORS) */
export async function fetchModels(baseUrl: string, apiKey: string): Promise<Model[]> {
  try {
    const models = await invoke<Array<{ id: string; object?: string }>>('proxy_fetch_models', {
      baseUrl,
      apiKey,
    });
    return models.map((m) => ({ id: m.id, object: m.object ?? '' }));
  } catch (e) {
    throw new LLMApiError(String(e));
  }
}

// ─── Connection test ─────────────────────────────────────────────────────────

/** Test connection via Rust backend (no CORS) */
export async function testConnection(
  baseUrl: string,
  apiKey: string
): Promise<{ success: boolean; message: string }> {
  try {
    const message = await invoke<string>('proxy_test_connection', { baseUrl, apiKey });
    return { success: true, message };
  } catch (e) {
    return { success: false, message: String(e) };
  }
}

// ─── Streaming chat ──────────────────────────────────────────────────────────

/** Generate a unique stream ID */
function genStreamId() {
  return `stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Stream a chat completion via the Rust backend.
 * Rust opens the SSE connection to the LLM server and emits Tauri events for each token.
 * This yields StreamChunk objects just like the old fetch-based version.
 */
export async function* streamChat(
  settings: AppSettings,
  messages: ChatRequest['messages'],
  signal?: AbortSignal,
  extraTools?: ToolDefinition[],
  disableTools = false  // set true to omit the tools array (for models that don't support function calling)
): AsyncGenerator<StreamChunk, void, unknown> {
  const streamId = genStreamId();

  const allTools = disableTools ? [] : (extraTools !== undefined ? extraTools : WEB_TOOLS);

  const isThink = settings.think_enabled ?? true;
  const isLocalServer = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(settings.base_url || '');

  const effectiveContext = resolveEffectiveContextLength(settings.model_id, settings.context_length);

  // Auto Token Adjuster: Dynamically measure prompt token weight to calculate safe output headroom
  let estimatedPromptTokens = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      estimatedPromptTokens += Math.ceil(m.content.length / 3.8) + 12;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'text' && part.text) {
          estimatedPromptTokens += Math.ceil(part.text.length / 3.8);
        } else if (part.type === 'image_url') {
          estimatedPromptTokens += 1000;
        }
      }
    }
    const msgReasoning = (m as any).reasoning;
    if (msgReasoning && typeof msgReasoning === 'string') {
      estimatedPromptTokens += Math.ceil(msgReasoning.length / 3.8);
    }
    if (m.tool_calls && Array.isArray(m.tool_calls)) {
      try {
        estimatedPromptTokens += Math.ceil(JSON.stringify(m.tool_calls).length / 3.5) + 15 * m.tool_calls.length;
      } catch {
        estimatedPromptTokens += 60 * m.tool_calls.length;
      }
    }
  }
  if (allTools.length > 0) {
    try {
      estimatedPromptTokens += Math.ceil(JSON.stringify(allTools).length / 3.8);
    } catch {
      estimatedPromptTokens += 40 * allTools.length;
    }
  }

  // Ensure the context window always has at least 4096 tokens of headroom above the prompt
  // so multi-step tool turns never starve the model down to 0 generation tokens.
  const safeContextLength = Math.max(effectiveContext, estimatedPromptTokens + 4096, 4096);

  // Reserve safety headroom so the model never clips the context ceiling
  const availableHeadroom = Math.max(1024, safeContextLength - estimatedPromptTokens - 256);
  const isAutoTokens = !settings.max_tokens || settings.max_tokens === 0;
  const safeMaxTokens = isAutoTokens
    ? Math.min(8192, availableHeadroom)
    : Math.min(settings.max_tokens, availableHeadroom);

  const body: any = {
    model: settings.model_id,
    messages,
    temperature: settings.temperature,
    top_p: settings.top_p,
    max_tokens: safeMaxTokens,
    frequency_penalty:
      settings.frequency_penalty !== undefined && settings.frequency_penalty > 0
        ? settings.frequency_penalty
        : (isLocalServer ? 0.2 : 0.0),
    stream: true,
    think: isThink,
    reasoning_effort: isThink ? 'medium' : (isLocalServer ? 'none' : 'low'),
    include_reasoning: isThink,
    chat_template_kwargs: { think: isThink },
    ...(allTools.length > 0 ? { tools: allTools } : {}), // omit tools key entirely when empty — some servers reject tools: []
    num_ctx: safeContextLength,
    options: {
      num_ctx: safeContextLength,
      // For local Ollama/LM Studio endpoints, supply Ollama's standard 1.1 repetition penalty
      // so smaller 7B-14B models do not loop on structured multiple-choice questions or syntax.
      ...(isLocalServer ? { repeat_penalty: 1.1 } : {}),
    },
  };

  // Chunk queue + resolver for async push/pull
  let resolver: ((value: { chunk?: StreamChunk; done: boolean; error?: string }) => void) | null = null;
  const queue: Array<{ chunk?: StreamChunk; done: boolean; error?: string }> = [];

  function push(item: { chunk?: StreamChunk; done: boolean; error?: string }) {
    if (resolver) {
      const r = resolver;
      resolver = null;
      r(item);
    } else {
      queue.push(item);
    }
  }

  let streamDone = false;
  let upstreamFinished = false;
  let hasReceivedToken = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (streamDone) return;
    // Before the first token: give the LLM 10 minutes to cold-start and process the prompt.
    // After first token starts arriving: reset to a 5-minute inactivity window between tokens.
    const timeoutMs = hasReceivedToken ? 300000 : 600000;
    watchdogTimer = setTimeout(() => {
      if (!streamDone) {
        push({
          done: true,
          error: hasReceivedToken
            ? 'Stream paused: no new tokens received for 5 minutes. The LLM may have stalled — please try again.'
            : 'Connection timeout: LLM server did not respond within 10 minutes. Check that your local server (Ollama/LM Studio) is running and the model is loaded.',
        });
      }
    }, timeoutMs);
  };

  // Register all event listeners FIRST, then start the watchdog, then fire the request.
  // This order prevents a race where backend events arrive before JS listeners are ready.

  const unlistenToken = await listen<{ id: string; data: string }>('stream-token', (evt) => {
    if (evt.payload.id !== streamId) return;
    hasReceivedToken = true;
    resetWatchdog(); // reset rolling inactivity window on every token
    try {
      const chunk: StreamChunk = JSON.parse(evt.payload.data);
      push({ chunk, done: false });
    } catch {
      // Skip malformed SSE data
    }
  });

  const unlistenDone = await listen<{ id: string }>('stream-done', (evt) => {
    if (evt.payload.id !== streamId) return;
    upstreamFinished = true;
    push({ done: true });
  });

  const unlistenError = await listen<{ id: string; error: string }>('stream-error', (evt) => {
    if (evt.payload.id !== streamId) return;
    upstreamFinished = true;
    push({ done: true, error: evt.payload.error });
  });

  const cleanup = () => {
    streamDone = true;
    unlistenToken();
    unlistenDone();
    unlistenError();
    if (signal && abortHandler) {
      signal.removeEventListener('abort', abortHandler);
    }
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (!upstreamFinished) {
      invoke('proxy_cancel_stream', { streamId }).catch(() => {});
    }
  };

  // Handle abort
  let abortHandler: (() => void) | null = null;
  if (signal) {
    abortHandler = () => {
      if (streamDone) return;
      push({ done: true, error: 'Aborted' });
      // Actually stop the upstream generation (closes the HTTP connection in Rust) so the
      // local model doesn't keep computing and block the next request.
      invoke('proxy_cancel_stream', { streamId }).catch(() => {});
    };
    signal.addEventListener('abort', abortHandler);
  }

  // All listeners are ready. Start the watchdog NOW (before invoke) so the initial
  // 10-minute timeout is running from this point, not from before listeners were set up.
  resetWatchdog();

  // Fire the Rust command (non-awaited — it streams back via events)
  invoke('proxy_stream_chat', {
    baseUrl: settings.base_url,
    apiKey: settings.api_key,
    payload: JSON.stringify(body),
    streamId,
  }).catch((e: unknown) => {
    // Only push if stream not already terminated
    if (!streamDone) push({ done: true, error: String(e) });
  });

  // Yield chunks as they arrive
  try {
    while (true) {
      let item: { chunk?: StreamChunk; done: boolean; error?: string };

      if (queue.length > 0) {
        item = queue.shift()!;
      } else {
        item = await new Promise((resolve) => { resolver = resolve; });
      }

      if (item.error && item.error !== 'Aborted') {
        throw new LLMApiError(item.error);
      }
      if (item.done) break;
      if (item.chunk) {
        // Some servers report failures as a data frame: {"error": {...}}. Don't swallow it as an empty reply.
        const errPayload = (item.chunk as unknown as { error?: unknown }).error;
        if (errPayload && !item.chunk.choices) {
          const msg = typeof errPayload === 'string'
            ? errPayload
            : (errPayload as { message?: string })?.message ?? JSON.stringify(errPayload);
          throw new LLMApiError(msg);
        }
        yield item.chunk;
      }
    }
  } finally {
    cleanup();
  }
}

// ─── Audio Transcription ─────────────────────────────────────────────────────

/**
 * Transcribe base64 audio via standard fetch to the /audio/transcriptions endpoint.
 * (Compatible with OpenAI API and local servers like LM Studio)
 */
export async function transcribeAudio(base64Wav: string, settings: AppSettings): Promise<string> {
  const baseUrl = settings.base_url.replace(/\/$/, '');
  const url = `${baseUrl}/audio/transcriptions`;
  
  // Convert base64 to Blob
  const byteCharacters = atob(base64Wav);
  const byteNumbers = new Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i);
  }
  const byteArray = new Uint8Array(byteNumbers);
  const blob = new Blob([byteArray], { type: 'audio/wav' });

  return _postAudioBlob(url, blob, 'recording.wav', settings);
}

/**
 * Transcribe a raw audio Blob via the /audio/transcriptions endpoint.
 * Used by the macOS MediaRecorder path — avoids base64 round-tripping.
 * Signature: transcribeAudio(settings, blob, mimeType)
 */
export async function transcribeAudioBlob(settings: AppSettings, blob: Blob, mimeType: string): Promise<string> {
  const baseUrl = settings.base_url.replace(/\/$/, '');
  const url = `${baseUrl}/audio/transcriptions`;
  // Pick a sensible file extension from the mime type
  const ext = mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a'
    : mimeType.includes('wav') ? 'wav'
    : 'webm';
  return _postAudioBlob(url, blob, `recording.${ext}`, settings);
}

async function _postAudioBlob(url: string, blob: Blob, filename: string, settings: AppSettings): Promise<string> {
  const formData = new FormData();
  formData.append('file', blob, filename);
  formData.append('model', settings.stt_model_path || settings.model_id || 'whisper-1');

  const headers: Record<string, string> = {};
  if (settings.api_key) {
    headers['Authorization'] = `Bearer ${settings.api_key}`;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: formData
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => '');
    throw new Error(`Transcription failed (${res.status}): ${errorText}`);
  }

  const data = await res.json();
  return data.text || '';
}
