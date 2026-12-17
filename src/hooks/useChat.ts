import { useCallback } from 'react';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useMcpStore } from '@/stores/mcpStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { streamChat, WEB_TOOLS, FAST_CHAT_TOOLS, resolveEffectiveContextLength } from '@/lib/api';
import { tauriApi } from '@/lib/tauri';
import { sanitizeHistory, trimHistoryToContext, isAttachmentMessage, estimateTokenCount, formatCompactTokens } from '@/lib/chatHistory';
import { kokoroSpeak, kokoroStop, speechQueue } from '@/lib/kokoroTts';
import { generateId, extractTextContent } from '@/lib/utils';
import { Message, ContentPart, ToolDefinition, AppSettings, ToolCall } from '@/types';

// Max chars returned from any single file/page tool call.
// Sized at 12,000 chars so multi-article web_search extracts + SYNTHESIS DIRECTIVE never get truncated.
const MAX_TOOL_OUTPUT_CHARS = 12000;

function capOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return text.slice(0, MAX_TOOL_OUTPUT_CHARS) + `\n\n[... output truncated at ${MAX_TOOL_OUTPUT_CHARS} chars ...]`;
}

/**
 * Detects whether the user's input represents remote logs, containers, or non-local shell sessions
 * where local filesystem tools should NEVER be invoked.
 */
export function isRemoteOrPastedLog(text: string): boolean {
  if (!text) return false;
  return /pi@[\w.-]+|root@[\w.-]+|[\w.-]+@[\w.-]+[:#$]|docker logs|docker exec|docker run|containerd|podman|kubectl|journalctl/i.test(text);
}

/**
 * In Fast Chat mode, determine whether local PC file tools should be active.
 * Only activate when the user explicitly requests local filesystem inspection.
 */
export function shouldEnableLocalFileToolsInFastChat(text: string): boolean {
  if (!text || isRemoteOrPastedLog(text)) return false;

  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();

  // 1. Explicit folder or location references
  // e.g. "dowload folder", "downloads folder", "desktop folder", "in downloads", "in my dowload folder", "on my desktop"
  if (
    /(?:downloads?|dowloads?|downlaods?|desktop|documents?)\s+(?:folder|dir|directory)/i.test(normalized) ||
    /\b(?:in|from|inside|on|into|within)\s+(?:(?:the|my|our|this|that|a|user['’]s)\s+)?(?:[\w-]+\s+)*(?:downloads?|dowloads?|downlaods?|desktop|documents?|folder|folders|directory|directories|pc|computer|mac)\b/i.test(normalized) ||
    /\b(?:my|our|local|pc|computer|mac)\s+(?:downloads?|dowloads?|downlaods?|desktop|documents?|folder|folders|files?|fildes|directory|directories)\b/i.test(normalized)
  ) {
    return true;
  }

  // 2. Actions on files / folders / documents / PDFs (with typo tolerance for listthe, fildes, dowload, etc.)
  // e.g. "listthe fildes", "list files", "search file", "open file", "analize pdf", "file ... analyze"
  const hasActionVerb = /\b(?:find|search|locate|located|locating|look\s*for|browse|list\w*|show|display|check|inspect|read|open|view|see|analize|analyze|summarize|explain|tell\s+me\s+about)\b/i.test(normalized);
  const hasFileOrFolderNoun = /\b(?:files?|fildes|fils|fiels?|flie[s]?|folders?|directories|directory|dirs?|pdfs?|docs?|documents?|downloads\b|desktop)\b/i.test(normalized) ||
    /(?:downloads?|dowloads?|downlaods?)\s+(?:folder|dir|directory)/i.test(normalized);
  if (hasActionVerb && hasFileOrFolderNoun) {
    return true;
  }

  // 3. Conversational "what is in / what do I have in / contents of" queries
  if (
    /\b(?:what(?:'s|\s+is)?|what\s+do\s+(?:i|we)\s+have)\s+(?:in|on|inside)\s+(?:(?:the|my|our|this|that|a)\s+)?(?:[\w-]+\s+)*(?:downloads?|dowloads?|desktop|documents?|folder|directory|computer|pc)\b/i.test(normalized) ||
    /\bcontents?\s+of\s+(?:(?:the|my|our|this|that|a)\s+)?(?:[\w-]+\s+)*(?:downloads?|dowloads?|desktop|documents?|folder|directory)\b/i.test(normalized)
  ) {
    return true;
  }

  // 4. Demonstrative file references: "the file", "that pdf", "this document", "a file", "the files"
  if (/\b(?:the|this|that|these|those|a)\s+(?:files?|fildes|documents?|pdfs?|folders?|directory|directories)\b/i.test(normalized)) {
    return true;
  }

  // 5. Explicit filesystem paths or file extensions
  if (
    /^[~/]|[a-zA-Z]:[/\\]|(?:\/|\.\/)[a-zA-Z0-9_.-]+/i.test(text.trim()) ||
    /\b[\w-]+\.(?:pdf|docx?|xlsx?|txt|csv|json|stl|3mf|step|md|rs|ts|js|py|log)\b/i.test(normalized)
  ) {
    return true;
  }

  return false;
}

/**
 * Strips conversational voice/chat filler from the front of a user prompt
 * so `web_search` receives a clean, high-signal search query.
 */
export function extractCleanSearchQuery(text: string): string {
  let s = (text || '')
    .trim()
    .replace(/[?.!]+$/g, '')
    .replace(/^(?:an|ca|cn)\s+you\s+/i, 'can you ')
    .replace(/\b(?:lates|lastes|latets|lastest)\s+news\b/gi, 'latest news')
    .replace(/\b(?:happeing|hapening|happenning)\b/gi, 'happening')
    .replace(/\b(?:heiti|heati|hiati|hatii)\b/gi, 'Haiti')
    .replace(/\b(?:salavdor|salvabdor)\b/gi, 'Salvador')
    .replace(/\bthat\s+(latest|breaking|current)\s+news\b/gi, 'the $1 news')
    .trim();
  const prefixes = [
    /^hey morfeus[, ]+/i,
    /^hi morfeus[, ]+/i,
    /^ok morfeus[, ]+/i,
    /^morfeus[, ]+/i,
    /^(?:can|could|would) you (?:please )?(?:tell me|check|find out|search(?: the web)? for|look up)\s+/i,
    /^please (?:tell me|check|search(?: the web)? for|look up)\s+/i,
    /^(?:tell me|do you know)\s+/i,
    /^(?:search the web for|search online for|look up online|look up)\s+/i,
    /^(?:what is the|what's the|whats the|what are the|what is|what's|whats|the)\s+/i,
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const rx of prefixes) {
      const m = s.match(rx);
      if (m && s.length > m[0].length + 2) {
        s = s.slice(m[0].length).trim();
        changed = true;
        break;
      }
    }
  }
  return s || (text || '').trim();
}

/**
 * Detects if a follow-up turn is correcting or swapping the subject entity of the prior search
 * (e.g. "i am sorry i meant to say haiti", "sorry i meant ethereum", "not heat, haiti", "what about haiti?").
 */
export function extractCorrectionTarget(userText: string, allowBareEntity = false): string | null {
  const raw = (userText || '').trim().replace(/[?.!]+$/g, '').trim();
  if (!raw || raw.length > 160) return null;

  const isCorrectionPattern =
    /\b(?:i\s+meant(?:\s+to\s+say)?|i\s+mean|meant\s+to\s+say|sorry|apologies|my\s+bad|oops|typo|i\s+was\s+(?:asking|talking)\s+about|instead\s+of)\b/i.test(raw) ||
    /^(?:no[, ]+)?not\s+[a-z0-9_-]+[, ]+/i.test(raw) ||
    /^(?:what\s+about|how\s+about|and\s+(?:what\s+about|in|for|about))\s+/i.test(raw);

  if (!isCorrectionPattern) {
    if (
      allowBareEntity &&
      raw.split(/\s+/).length <= 2 &&
      !/\b(why|how|who|when|where|what|which|explain|details|more|those|these|that|they|them|their|news|price|weather|stock|score|forecast)\b/i.test(raw)
    ) {
      return raw.replace(/^(?:in|for|about|of)\s+/i, '').trim() || null;
    }
    return null;
  }

  let target = raw;
  const stripPasses = [
    /^(?:no|oh|uh|um|wait|oops|my\s+bad|i\s+am\s+sorry|i'?m\s+sorry|im\s+sorry|sorry|apologies|excuse\s+me)[,!.:\s-]*/i,
    /^not\s+[a-z0-9_-]+(?:[,:\s]+(?:i\s+meant(?:\s+to\s+say)?\s+)?|\s+)/i,
    /^(?:actually|instead)?[,:\s]*(?:i\s+meant(?:\s+to\s+(?:say|ask|type|write))?|i\s+mean|meant(?:\s+to\s+say)?|i\s+was\s+(?:asking|talking)\s+about|i\s+said|it\s+was\s+supposed\s+to\s+be|what\s+about|how\s+about|and\s+(?:what\s+about|in|for|about)?)[,:\s-]*/i,
    /\s+(?:instead(?:\s+of\s+[a-z0-9_-]+)?|please|now|today)$/i,
  ];

  let loop = true;
  while (loop) {
    loop = false;
    for (const rx of stripPasses) {
      const next = target.replace(rx, '').trim();
      if (next && next !== target) {
        target = next;
        loop = true;
      }
    }
  }

  target = extractCleanSearchQuery(target);
  return target.length >= 2 ? target : null;
}

/**
 * Enriches a follow-up search query:
 * 1. If the user is correcting or swapping the subject entity (e.g. "i am sorry i meant to say haiti"
 *    after "latest news in heat"), applies the prior search's intent frame ("latest news in") to the
 *    corrected target ("haiti") -> "latest news in haiti".
 * 2. Otherwise, for drill-down follow-up questions (e.g. "why did el salvador deploy those troops"
 *    after "latest news Haiti"), appends the prior search's topic entity ("Haiti") if missing.
 */
export function buildContextualSearchQuery(userText: string, priorSearchQueries: string[] = []): string {
  const cleaned = extractCleanSearchQuery(userText);
  if (!priorSearchQueries.length) return cleaned;

  const lastQuery = priorSearchQueries[priorSearchQueries.length - 1] || '';

  // Case 1: Correction or entity-swap follow-up (e.g. "i am sorry i meant to say haiti", or bare "haiti")
  const correctedTarget = extractCorrectionTarget(userText, true);
  if (correctedTarget) {
    // If the corrected target already includes an explicit intent phrase, use it directly
    if (/\b(news|price|weather|temperature|forecast|stock|score|who|why|how|when|where|what)\b/i.test(correctedTarget)) {
      return correctedTarget;
    }
    // Extract the leading intent frame from the prior search query (e.g. "latest news in", "current price of", "weather in")
    const frameMatch = lastQuery.match(
      /^(.*?\b(?:la(?:test|stes|tes)\s+news(?:\s+(?:in|about|from|on|for))?|breaking\s+news(?:\s+(?:in|about|from|on|for))?|current\s+news(?:\s+(?:in|about|from|on|for))?|recent\s+news(?:\s+(?:in|about|from|on|for))?|news(?:\s+(?:in|about|from|on|for))?|current\s+price\s+of|price\s+of|stock\s+price\s+of|current\s+weather\s+in|weather\s+in|temperature\s+in|forecast\s+(?:in|for)|who\s+is\s+the\s+(?:current\s+)?(?:ceo|president|prime\s+minister|leader|governor|mayor)\s+of))\b/i
    );
    if (frameMatch && frameMatch[1]) {
      const normalizedFrame = frameMatch[1].replace(/\b(?:lates|lastes|latets|lastest)\s+news\b/gi, 'latest news').trim();
      return `${normalizedFrame} ${correctedTarget}`.trim();
    }
    // Or preserve trailing intent keywords from the prior query (e.g. "bitcoin current price" -> "ethereum current price")
    const INTENT_WORDS = ['latest', 'breaking', 'current', 'news', 'price', 'stock', 'weather', 'forecast', 'temperature', 'score'];
    const priorIntents = lastQuery
      .split(/\s+/)
      .filter((w) => INTENT_WORDS.includes(w.toLowerCase()));
    if (priorIntents.length > 0) {
      return `${priorIntents.join(' ')} ${correctedTarget}`.trim();
    }
    return correctedTarget;
  }

  // Case 2: Drill-down follow-up question (e.g. "why did el salvador deploy those troops" after "latest news Haiti")
  const GENERIC_WORDS = new Set([
    'latest', 'lates', 'lastes', 'breaking', 'current', 'today', 'todays', 'recent', 'news', 'update', 'updates',
    'event', 'events', 'happening', 'situation', 'story', 'stories', 'headline', 'headlines',
    'what', 'whats', 'who', 'why', 'how', 'when', 'where', 'is', 'are', 'was', 'were', 'did', 'does',
    'the', 'for', 'about', 'in', 'of', 'on', 'to', 'and', 'or', 'from', 'with', 'price', 'weather',
    'tell', 'me', 'search', 'web', 'online', 'happened', 'going', 'right', 'now', 'this', 'that', 'these', 'those',
  ]);

  const lowerCleaned = cleaned.toLowerCase();
  const topicTokens = lastQuery
    .replace(/[^\w\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w.toLowerCase()) && !lowerCleaned.includes(w.toLowerCase()));

  if (topicTokens.length === 0) return cleaned;
  return `${cleaned} ${topicTokens.slice(0, 3).join(' ')}`.trim();
}

/**
 * Detects when the user explicitly asks to end the call/chat or says goodbye
 * (e.g. "end the call", "end the chat", "hang up", "goodbye", "bye", "that's all for now").
 */
export function isEndCallQuery(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (
    /\b(end\s+(?:the\s+)?(?:call|chat|session|conversation)|hang\s+up|stop\s+listening|exit\s+voice(?:\s+mode)?|turn\s+off\s+continuous)\b/i.test(trimmed)
  ) {
    return true;
  }
  if (
    /^(?:ok(?:ay)?[,.\s]+|alright[,.\s]+|well[,.\s]+|thank\s+you[,.\s]+|thanks[,.\s]+)*(?:good\s*bye|bye(?:\s*bye)?|see\s+you(?:\s+later)?|talk\s+to\s+you\s+later|have\s+a\s+(?:good|great)\s+(?:day|night|one)|that'?s\s+all(?:\s+for\s+now)?|i'?m\s+done(?:\s+for\s+now)?)(?:\s+morfeus)?[!.,?\s]*$/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/**
 * Detects queries that strictly require real-time web grounding (`web_search`) before answering
 * to complement a local LLM's limited/static built-in world knowledge:
 * - Explicit requests to search the web / look up online / fact-check
 * - Live / current prices of Bitcoin, crypto, stocks, indices, or commodities
 * - Current weather, temperature, or forecast
 * - Breaking / latest / today's news, current events, sports scores/schedules
 * - Current officeholders, CEOs, leaders, net worth, release dates, software versions
 * - Geopolitical, military, government, court, crime, or real-world event questions
 * - Follow-up questions, corrections ("i meant to say haiti"), or topic switches in a conversation with prior web searches
 */
export function isMandatoryWebSearchQuery(text: string, hasPriorWebSearch = false): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500) return false;
  if (isEndCallQuery(trimmed)) return false;
  if (isRemoteOrPastedLog(trimmed) || shouldEnableLocalFileToolsInFastChat(trimmed)) return false;
  if (/\[Attached (?:Document|File):/i.test(trimmed) || trimmed.includes('```')) return false;
  // Exclude coding/scripting/debugging/math/translation/quiz-proctoring requests
  if (/\b(write|create|build|implement|code|debug|fix|refactor|translate|summarize this|quiz me|test me|one question at a time)\b.*\b(script|function|code|app|program|component|class|bot|api|exam|test|questions)?\b/i.test(trimmed) &&
      /\b(script|function|code|app|program|component|class|bot|api|quiz me|test me|one question at a time)\b/i.test(trimmed)) {
    return false;
  }

  // Exclude study session continuations, exam answers, and requests to repeat / continue
  const isConversationalFlow =
    /\b(?:repeat|repeat the question|say that again|try again|please try again|continue|let'?s continue|contniue|keep going|next|next question|one by one|ask me|ask the next|another question|option\s+[a-d]|choice\s+[a-d]|\([a-d]\)|^[a-d][.)]?$|correct|incorrect|why is that|explain why)\b/i.test(trimmed);
  if (isConversationalFlow) {
    return false;
  }

  // 1. Explicit web search / online lookup / fact-check requests
  if (/\b(search the web|search online|look up online|web search|google this|search the internet|fact[- ]?check|check online|find online)\b/i.test(trimmed)) {
    return true;
  }

  // 2. Live / current financial, crypto, stock, index, or commodity prices
  const hasPriceWord = /\b(price|prices|value|worth|rate|quote|trading at|market cap|exchange rate|net worth)\b/i.test(trimmed);
  const hasTemporalLive = /\b(current|currently|live|spot|right now|today|today'?s|latest|at the moment|this week|this month|this year)\b/i.test(trimmed);
  const hasAsset = /\b(bitcoin|btc|ethereum|eth|solana|sol|dogecoin|doge|xrp|ripple|cardano|ada|bnb|litecoin|ltc|avax|polkadot|dot|chainlink|link|shib|uniswap|uni|xlm|atom|sui|apt|pepe|crypto|cryptocurrency|gold|silver|crude oil|s&p\s*500|sp500|nasdaq|dow jones|djia|nvda|nvidia|tsla|tesla|aapl|apple stock|msft|amzn|googl|meta|amd|nflx|pltr|coin|mstr|stock|stocks|share price)\b/i.test(trimmed);
  if ((hasPriceWord && hasTemporalLive) || (hasPriceWord && hasAsset) || /\bhow much is (?:1\s+|a\s+|an\s+)?(?:bitcoin|btc|ethereum|eth|solana|sol|dogecoin|doge|xrp|gold|silver)\b/i.test(trimmed)) {
    return true;
  }

  // 3. Current weather / temperature / forecast
  if (/\b(current weather|weather today|weather right now|weather forecast|weather in\s+\w+|what'?s the weather|how'?s the weather|temperature in\s+\w+)\b/i.test(trimmed)) {
    return true;
  }

  // 4. Breaking / latest / today's news (including common typos like "lates news" / "lastes news" / "happeing"), sports scores, schedules, & current events
  if (
    /\b(la(?:test|stes|tes|tets|stest)\s+news|breaking news|today'?s news|current news|recent news|what (?:happened|is\s+(?:happen(?:ing)?|happeing|hapening|going\s+on))|what'?s\s+(?:happen(?:ing)?|happeing|hapening|going\s+on)|top news|news (?:wise|about|in|from|on|for)|current events|who won the|score of the|standings|next game)\b/i.test(trimmed) ||
    /\b(?:happen(?:ing)?|happeing|hapening|going\s+on)\s+(?:in|with|to|at)\s+\w+/i.test(trimmed)
  ) {
    return true;
  }

  // 5. Current officeholders, CEOs, leaders, versions, release dates, & recent years (2024–2027)
  if (/\b(who is the current|who is the ceo of|who is the president of|who is the governor of|who is the mayor of|who is the prime minister of|latest version of|release date of|when does .* come out|in 202[4-9])\b/i.test(trimmed)) {
    return true;
  }

  // 6. Real-world regulatory, state law, DMV, licensing, or tax rules (when no local document is attached)
  if (/\b(what are the (?:rules|requirements|laws|regulations) for|dmv|driver'?s license|insurance (?:commissioner|regulation|requirement|licensing)|state law in|tax rate in)\b/i.test(trimmed)) {
    return true;
  }

  // 7. Geopolitical, military, government, court, crime, or real-world event questions (e.g. "why did el salvador deploy those troops")
  if (/\b(troops|military|soldiers|deploy(?:ed|ment)?|drone strike|gang(?:s)?|cartel|kidnap(?:ped|ping)?|supreme court|prime minister|president|election(?:s)?|sanctions|ceasefire|treaty|embassy|airstrike|hostage(?:s)?)\b/i.test(trimmed)) {
    return true;
  }

  // 8. In a conversation that has already used `web_search`, trigger follow-up web_search
  // if the user explicitly makes a correction ("i meant haiti", "sorry i meant ethereum"),
  // asks a question with temporal/live/news/price/weather keywords, or asks an explicit follow-up question ("what about ...?")
  if (hasPriorWebSearch) {
    if (extractCorrectionTarget(trimmed) !== null) {
      return true;
    }
    const hasTemporalOrSearch =
      /\b(?:search|look up|check online|what about|how about|happen(?:ed|ing)?|current|latest|today|price|weather|news|why did that|what caused)\b/i.test(trimmed);
    const isPureAcknowledgement =
      /^(?:thanks|thank\s+you|thx|ty|ok|okay|k|got\s+it|cool|great|awesome|perfect|nice|good|makes\s+sense|understood|bye|goodbye|hello|hi|hey|yes|no|yep|nope)(?:\s+(?:so\s+much|very\s+much|a\s+lot|for\s+(?:the\s+|that\s+|this\s+|your\s+)?(?:info(?:rmation)?|update|help|answer|explanation|details|clarification)|morfeus|buddy|friend|man))*[.!?\s]*$/i.test(trimmed);
    if (hasTemporalOrSearch && !isPureAcknowledgement && trimmed.length >= 3) {
      return true;
    }
  }

  return false;
}

/**
 * Determines whether a connected MCP server is relevant to the user's turn.
 * Gating prevents domain-specific servers (e.g. FreeCAD 3D CAD, PostgreSQL) from polluting general
 * web searches or casual chat, avoiding tool confusion like FreeCAD's `list_documents` firing for a DMV query.
 */
export function isMcpServerRelevant(
  server: { id: string; name?: string; category?: string },
  userText: string,
  hasPriorServerCalls = false
): boolean {
  if (hasPriorServerCalls) return true;
  if (!userText) return false;
  const text = userText.toLowerCase();
  const id = server.id.toLowerCase();
  const name = (server.name || '').toLowerCase();

  // Explicit mention of server id, name, or generic "mcp"
  if (text.includes(id) || (name && text.includes(name)) || /\b(mcp|integration|integrations)\b/i.test(text)) {
    return true;
  }

  // Domain-specific keyword matching based on server category/id
  if (id.includes('freecad') || id.includes('cad') || server.category === 'cad') {
    return /\b(freecad|cad|3d|mesh|stl|step|iges|obj|part|sketch|extrude|fillet|chamfer|loft|pocket|pad|parametric|solid|geometry|model(?:ing)?|render(?:ing)?)\b/i.test(text);
  }

  if (id.includes('postgres') || id.includes('sql') || id.includes('sqlite') || id.includes('db') || server.category === 'database') {
    return /\b(postgres|postgresql|mysql|sqlite|database|db|sql|query|schema|table|tables|rows|select|insert|update|delete|migration)\b/i.test(text);
  }

  if (id.includes('github') || id.includes('git') || server.category === 'git') {
    return /\b(github|repo|repository|pull request|pr|issue|issues|commit|commits|branch|branches|workflow|actions)\b/i.test(text);
  }

  if (id.includes('puppeteer') || id.includes('browser') || server.category === 'web') {
    return /\b(puppeteer|headless|navigate|screenshot|browser automation|scrape|playwright)\b/i.test(text);
  }

  // For other custom MCP servers, match on words in the server's name/id
  const keywords = [...id.split(/[-_]/), ...name.split(/\s+/)].filter(k => k.length >= 3);
  return keywords.some(k => text.includes(k.toLowerCase()));
}

// ── Agent Coder project context ──────────────────────────────────────────────
const IGNORED_TOP_LEVEL = new Set([
  'node_modules', 'target', 'dist', 'build', '.git', '.next', '.venv', 'venv', '__pycache__', '.DS_Store',
]);

/**
 * Checks whether a shell command is a safe, standard project development or inspection
 * command (e.g., npm install, npm run, python3 -m http.server, git status, node --check)
 * and contains no destructive operations (rm -rf, sudo, git push, git reset --hard, etc.).
 */
export function isSafeProjectCommand(command: string): boolean {
  const cmd = (command || '').trim();
  if (!cmd) return false;
  // Block any destructive, privileged, or remote-push operations
  const destructivePattern =
    /\b(?:rm\s+-[a-zA-Z]*[rf]|sudo\b|su\b|git\s+push\b|git\s+reset\s+--hard\b|git\s+clean\s+-[a-zA-Z]*f|mkfs\b|dd\s+if=|chmod\s+777\b|chown\b|killall\b|pkill\b|shutdown\b|reboot\b|drop\s+table\b|truncate\s+table\b|curl\b.*\|\s*(?:sh|bash|zsh)|wget\b.*\|\s*(?:sh|bash|zsh))/i;
  if (destructivePattern.test(cmd)) {
    return false;
  }
  const safePrefixPattern =
    /^(?:npm\s+(?:install|i|ci|run|start|test|build|init|list|ls|--version|-v)|npx\s+|yarn\s+|pnpm\s+|bun\s+|node\s+|python3?\s+|pip3?\s+install\b|uv\s+|cargo\s+(?:check|test|build|run|clippy|fmt)|tsc\b|vite\b|vitest\b|pytest\b|git\s+(?:status|diff|log|branch|show|rev-parse)|ls\b|pwd\b|which\b|echo\b|cat\b|head\b|tail\b|wc\b|mkdir\b|touch\b|cp\b|lsof\b|curl\s+(?:-[a-zA-Z]+\s+)*https?:\/\/(?:localhost|127\.0\.0\.1))/i;
  return safePrefixPattern.test(cmd);
}

/**
 * Extracts a localhost / 127.0.0.1 URL from command or server output if present.
 */
function extractLocalhostUrl(text: string): string | null {
  if (!text) return null;
  const m = text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})(\/[^\s"'<>)]*)?/i);
  if (!m) return null;
  const port = m[1];
  const pathPart = m[2] || '';
  return `http://localhost:${port}${pathPart}`;
}

/**
 * Runs a fast, non-blocking syntax diagnostic check after writing/editing a code file
 * so the agent can immediately self-repair syntax errors in the same turn (Antigravity LSP loop).
 */
async function runSyntaxDiagnostic(filePath: string, projectPath: string | null): Promise<string | null> {
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  try {
    if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
      const check = await tauriApi.runTerminalCommand(`node --check "${filePath}"`, projectPath);
      if (!check.success && check.stderr.trim()) {
        return check.stderr.trim().slice(0, 800);
      }
    } else if (ext === 'py') {
      const check = await tauriApi.runTerminalCommand(`python3 -m py_compile "${filePath}"`, projectPath);
      if (!check.success && (check.stderr.trim() || check.stdout.trim())) {
        return (check.stderr.trim() || check.stdout.trim()).slice(0, 800);
      }
    } else if (ext === 'json') {
      const raw = await tauriApi.readTextFile(filePath);
      JSON.parse(raw.content);
    }
  } catch (err: any) {
    if (ext === 'json') {
      return String(err?.message || err).slice(0, 400);
    }
  }
  return null;
}

/**
 * Build a compact description of the selected project (active editor state, cursor, selection,
 * file tree, git state, running processes, and project rules) injected into Agent Coder's prompt.
 * Every step is best-effort; failures never block the chat.
 */
async function buildProjectContext(projectPath: string): Promise<string> {
  const sections: string[] = [];

  // 1. Active IDE Editor & Cursor Metadata (Antigravity ADDITIONAL_METADATA pattern)
  try {
    const canvas = useCanvasStore.getState();
    const metaLines: string[] = [];
    if (canvas.filePath) {
      metaLines.push(`Active Document: ${canvas.filePath}${canvas.isModified ? ' (unsaved edits in buffer)' : ''}`);
      metaLines.push(`Cursor is on line: ${canvas.cursorLine || 1}`);
    }
    if (canvas.selectedText && canvas.selectedText.trim()) {
      const rangeStr = canvas.selectionRange
        ? ` (Lines ${canvas.selectionRange.startLine}-${canvas.selectionRange.endLine})`
        : '';
      metaLines.push(
        `Highlighted / Selected Code in Editor${rangeStr}:\n\`\`\`${canvas.language || ''}\n${canvas.selectedText.slice(0, 2000)}\n\`\`\``
      );
    }
    const otherTabs = (canvas.openTabs || [])
      .filter((t) => t.path !== canvas.filePath)
      .map((t) => `- ${t.path}`);
    if (otherTabs.length > 0) {
      metaLines.push(`Other open documents:\n${otherTabs.join('\n')}`);
    }
    if (metaLines.length > 0) {
      sections.push(`<ADDITIONAL_METADATA>\n${metaLines.join('\n')}\n</ADDITIONAL_METADATA>`);
    }
  } catch { /* ignore */ }

  // 2. Top-level workspace files
  try {
    const entries = await tauriApi.listDirectory(projectPath);
    const visible = entries
      .filter((e) => !IGNORED_TOP_LEVEL.has(e.name))
      .sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name))
      .slice(0, 60);
    if (visible.length > 0) {
      sections.push(`Top-level files:\n${visible.map((e) => (e.is_dir ? `${e.name}/` : e.name)).join('\n')}`);
    }
  } catch { /* unreadable folder */ }

  // 3. Active background processes / servers
  try {
    const procs = await tauriApi.listBackgroundProcesses();
    const running = procs.filter((p) => p.running);
    if (running.length > 0) {
      sections.push(
        `Active background processes:\n` +
          running.map((p) => `- ${p.id} (PID ${p.pid ?? '?'}): \`${p.command}\``).join('\n')
      );
    }
  } catch { /* ignore */ }

  // 4. Git branch & uncommitted status
  try {
    const branch = await tauriApi.runTerminalCommand('git branch --show-current', projectPath);
    if (branch.success && branch.stdout.trim()) {
      const status = await tauriApi.runTerminalCommand('git status --short', projectPath);
      const changed = status.success ? status.stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean) : [];
      const shown = changed.slice(0, 25);
      sections.push(
        `Git branch: ${branch.stdout.trim()}\n` +
        (changed.length === 0
          ? 'Working tree clean.'
          : `Uncommitted changes (${changed.length}):\n${shown.join('\n')}${changed.length > shown.length ? `\n… and ${changed.length - shown.length} more` : ''}`)
      );
    }
  } catch { /* not a git repo */ }

  // 5. Project rules (.agents/AGENTS.md, AGENTS.md, CLAUDE.md, .cursorrules, etc.)
  try {
    const rules = await tauriApi.findProjectRules(projectPath);
    let budget = 6000;
    for (const rule of rules) {
      if (budget <= 0) break;
      const text = rule.content.slice(0, Math.min(3000, budget));
      budget -= text.length;
      sections.push(`Project rules (${rule.file_name}):\n${text}`);
    }
  } catch { /* no rules */ }

  return sections.join('\n\n');
}

export function formatChatErrorMessage(rawError: string | unknown, activeModelName?: string): string {
  let text = rawError instanceof Error ? rawError.message : String(rawError || 'Unknown error');
  text = text.replace(/^Error:\s*/i, '').trim();

  // Try extracting inner JSON error messages if any provider returned JSON string
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  let extractedDetail: string | null = null;
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      extractedDetail =
        parsed?.error?.metadata?.raw ||
        parsed?.error?.message ||
        parsed?.message ||
        (typeof parsed?.error === 'string' ? parsed.error : null);
    } catch {
      // not JSON
    }
  }

  const is429 = /429|rate[- ]limit/i.test(text);
  const is401 = /401|403|unauthorized|authentication failed/i.test(text);
  const is402 = /402|insufficient|payment required|credit/i.test(text);
  const is404 = /404|not found/i.test(text);
  const is503 = /503|service unavailable|overloaded/i.test(text);

  const cleanBody = (extractedDetail || text.replace(/^HTTP\s+\d+[:\s]*/i, '')).trim();

  if (is429) {
    return `### ⚠️ Model Rate Limited (HTTP 429)\n\n${cleanBody}\n\n**Why did this happen?**\nFree models (like \`${activeModelName || 'this model'}\`) share a public upstream quota pool on OpenRouter and can be temporarily throttled during high traffic.\n\n💡 **How to continue:**\n- **Wait 30–60 seconds** and try sending your message again, or\n- **Switch models**: Click the model pill in the bottom toolbar to switch to a local model (Ollama) or another cloud model.`;
  }

  if (is402) {
    return `### ⚠️ Insufficient Credits (HTTP 402)\n\n${cleanBody}\n\n💡 **How to continue:**\n- Your provider account has run out of credits or requires billing setup.\n- Add credits in your provider dashboard or switch to a free or local model.`;
  }

  if (is401) {
    return `### ⚠️ Authentication Failed (HTTP 401/403)\n\n${cleanBody}\n\n💡 **How to continue:**\n- Open **Settings → Model Providers** and verify your API key is correctly entered.\n- Make sure the API key is active on your provider's dashboard.`;
  }

  if (is404) {
    return `### ⚠️ Model or Endpoint Not Found (HTTP 404)\n\n${cleanBody}\n\n💡 **How to continue:**\n- The model \`${activeModelName || 'selected'}\` could not be found at this endpoint.\n- In **Settings → Model Providers**, click **Edit** on your provider and click **Fetch available models** to update your model catalog.`;
  }

  if (is503) {
    return `### ⚠️ Provider Server Busy (HTTP 503)\n\n${cleanBody}\n\n💡 **How to continue:**\n- The model server is currently loading or under heavy load. Please retry shortly.`;
  }

  return `### ⚠️ Provider Error\n\n${cleanBody}`;
}

/**
 * Fallback parser for text-formatted tool calls emitted by models like Nemotron, Qwen, or Mistral.
 * Handles both XML format (<tool_call><function=name><parameter=k>v</parameter></function></tool_call>)
 * and JSON format (<tool_call>{"name": "...", "arguments": {...}}</tool_call>).
 */
function parseTextToolCalls(content: string): { toolCalls: ToolCall[]; cleanedContent: string } {
  const toolCalls: ToolCall[] = [];
  let cleanedContent = content;

  // 1. Nemotron XML format
  const xmlRegex = /<tool_call>\s*<function=([a-zA-Z0-9_-]+)>(.*?)<\/function>\s*<\/tool_call>/gis;
  let match;
  while ((match = xmlRegex.exec(content)) !== null) {
    const fnName = match[1];
    const body = match[2];
    const args: Record<string, any> = {};
    const paramRegex = /<parameter=([a-zA-Z0-9_-]+)>\s*(.*?)\s*<\/parameter>/gis;
    let pMatch;
    while ((pMatch = paramRegex.exec(body)) !== null) {
      const pName = pMatch[1];
      let pVal: any = pMatch[2].trim();
      if (/^\d+$/.test(pVal)) pVal = parseInt(pVal, 10);
      else if (/^\d+\.\d+$/.test(pVal)) pVal = parseFloat(pVal);
      else if (pVal === 'true') pVal = true;
      else if (pVal === 'false') pVal = false;
      args[pName] = pVal;
    }
    toolCalls.push({
      id: generateId(),
      type: 'function',
      function: {
        name: fnName,
        arguments: JSON.stringify(args),
      },
    });
  }

  // 2. JSON format
  const jsonRegex = /<tool_call>\s*(\{.*?\})\s*<\/tool_call>/gis;
  while ((match = jsonRegex.exec(content)) !== null) {
    try {
      const obj = JSON.parse(match[1]);
      const fnName = obj.name || obj.function?.name;
      const fnArgs = obj.arguments || obj.function?.arguments || obj.parameters || {};
      if (fnName) {
        toolCalls.push({
          id: generateId(),
          type: 'function',
          function: {
            name: fnName,
            arguments: typeof fnArgs === 'string' ? fnArgs : JSON.stringify(fnArgs),
          },
        });
      }
    } catch {}
  }

  cleanedContent = cleanedContent.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim();

  return { toolCalls, cleanedContent };
}

// ── Send serialization (shared across every useChat() instance) ──────────────
let sendInFlight = false;
let lastSentText = '';
let lastSentAt = 0;
const DUPLICATE_SEND_WINDOW_MS = 1000;

export function useChat() {
  const {
    messages,
    activeConversationId,
    isStreaming,
    isCompacting,
    streamingContent,
    streamingReasoning,
    chatStatus,
    addMessage,
    appendStreamToken,
    appendReasoningToken,
    appendToolCallDelta,
    finalizeStreamMessage,
    clearStreamingContent,
    setIsStreaming,
    setChatStatus,
    setAbortController,
    stopStreaming,
    updateConversation,
  } = useChatStore();

  const { settings } = useSettingsStore();

  const sendMessageUnsafe = useCallback(
    async (content: string) => {
      if (!content.trim()) return;
      const currentSettings = useSettingsStore.getState().settings;
      const mode = useChatStore.getState().chatMode || 'fast';
      const activeModel = mode === 'fast'
        ? (currentSettings.fast_chat_model_id || currentSettings.model_id)
        : (currentSettings.agent_coder_model_id || currentSettings.model_id);
      if (!activeModel) {
        console.error('No model selected');
        return;
      }

      // ── Ensure active conversation ──
      let convId = activeConversationId;
      if (!convId) {
        const prevSettings = useSettingsStore.getState().settings;
        const wasTtsEnabled = prevSettings.tts_enabled;
        const wasContinuousEnabled = prevSettings.continuous_voice;
        const conv = useChatStore.getState().newConversation();
        convId = conv.id;
        if (wasTtsEnabled || wasContinuousEnabled) {
          useSettingsStore.getState().updateSettings({
            tts_enabled: wasTtsEnabled,
            continuous_voice: wasContinuousEnabled,
          });
        }
      }

      // ── Reset voice queue for this interaction ──
      speechQueue.stop();
      speechQueue.reset();
      tauriApi.setHandsfreeTtsHold(false).catch(() => {});
      const sendSettings = useSettingsStore.getState().settings;
      speechQueue.setVoice(sendSettings.tts_voice || 'af_heart');
      speechQueue.setRate(sendSettings.tts_rate || 1.0);

      // ── Parse display vs API content (for image/attachment payloads) ──
      let userDisplayContent: string;
      let apiContent: string | ContentPart[];

      if (content.startsWith('{"__system_payload":true')) {
        try {
          const parsed = JSON.parse(content);
          apiContent = parsed.apiContent;
          userDisplayContent = parsed.displayContent || '[Attachment message]';
        } catch {
          apiContent = content;
          userDisplayContent = content;
        }
      } else {
        apiContent = content;
        userDisplayContent = content;
      }

      // ── Add user message to store ──
      const userMessage: Message = {
        id: generateId(),
        conversation_id: convId,
        role: 'user',
        content: userDisplayContent,
        api_content: apiContent !== userDisplayContent ? apiContent : undefined,
        created_at: Date.now(),
      };
      addMessage(userMessage);

      // Set conversation title from first message
      const existingMessages = useChatStore.getState().messages.filter(
        m => m.conversation_id === convId
      );
      if (existingMessages.length <= 1) {
        updateConversation(convId, {
          title: userDisplayContent.slice(0, 60) + (userDisplayContent.length > 60 ? '…' : ''),
          updated_at: Date.now(),
        });
      }

      // ── Start streaming ──
      const controller = new AbortController();
      setAbortController(controller);
      setIsStreaming(true);
      setChatStatus('thinking');
      clearStreamingContent();

      try {
        // ── Build system prompt ──
        const now = new Date();
        const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const timeStr = now.toLocaleTimeString('en-US');
        const currentSettings = useSettingsStore.getState().settings;
        const chatMode = useChatStore.getState().chatMode || 'fast';
        const isFastMode = chatMode === 'fast';
        const isThink = currentSettings.think_enabled ?? true;

        // ── Agent Coder project scope ──
        const convRecord = useChatStore.getState().conversations.find((c) => c.id === convId);
        const projectPath: string | null = !isFastMode
          ? (convRecord?.project_path ?? useProjectStore.getState().activeProjectPath ?? null)
          : null;

        // Resolve model-supplied paths: relative paths (and '.') are anchored to the project root.
        const resolvePath = (p?: string): string => {
          const raw = (p ?? '').trim();
          if (!projectPath) return raw;
          if (!raw || raw === '.') return projectPath;
          if (/^([a-zA-Z]:[\\/]|[\\/]|~)/.test(raw)) return raw;
          const sep = projectPath.includes('\\') && !projectPath.includes('/') ? '\\' : '/';
          return projectPath.replace(/[\\/]+$/, '') + sep + raw.replace(/^\.[\\/]/, '');
        };

        let projectBlock = '';
        if (projectPath) {
          const ctx = await buildProjectContext(projectPath);
          projectBlock = `PROJECT WORKSPACE (ACTIVE):
You are operating as the autonomous developer agent inside the selected project folder: ${projectPath}
- AUTONOMOUS FILE CREATION & EDITING (CRITICAL): When the user asks you to create an app, build a feature, write code, or develop software, NEVER ask for permission first ("Would you like me to build this as a single-page app?") and NEVER just output markdown code blocks in chat telling the user to copy-paste or save files manually. You MUST immediately call \`write_to_file\` in your very first turn to create the actual files directly in this project folder!
- FILE PATHS: Relative paths (e.g. "index.html", "style.css", "app.js", "server.js", "src/App.tsx") resolve directly into ${projectPath}.
- MULTI-FILE SCAFFOLDING: If an application needs multiple files, invoke \`write_to_file\` for each file to scaffold the complete working project.
- WEB APP & LOCALHOST STACK RULES (CRITICAL):
  1. NEVER use \`npx create-react-app\` or \`react-scripts\` — it is deprecated, slow, and broken on modern Node.js.
  2. For frontend web apps, prefer clean, self-contained HTML5 + Tailwind CSS CDN (\`<script src="https://cdn.tailwindcss.com"></script>\`) + modern JavaScript (\`index.html\`, \`style.css\`, \`app.js\`) served immediately via \`run_terminal_command\` or \`spawn_background_process\` with \`python3 -m http.server 3000\` (or \`npx --yes serve -l 3000\`), OR a Node.js + Express backend (\`package.json\` + \`server.js\` + \`public/index.html\`) if server-side API/filesystem routing is needed, OR Vite (\`npm create vite@latest\`).
  3. \`package.json\` MUST ALWAYS be strictly valid JSON starting with \`{\` and ending with \`}\` — NEVER write JavaScript variable declarations (\`const ...\`) inside \`package.json\`.
- TERMINAL & DEV SERVERS: \`run_terminal_command\` and \`spawn_background_process\` execute with ${projectPath} as their working directory and have full access to \`node\`, \`npm\`, \`npx\`, and \`python3\`. When asked to launch or open on localhost, you MUST actually execute the server command and verify from its output that it is listening before telling the user it is live at \`http://localhost:3000\`.
- LIVE SYNC: Any file you create or update with \`write_to_file\` or \`replace_in_file\` immediately opens in the center editor tab and appears in the project explorer in real time.
- CODEBASE SURGERY: Prefer grep_search → read_file_range → replace_in_file over rewriting whole existing files.
- Do not read or modify files outside the project unless the user explicitly asks.
${ctx ? `\n${ctx}\n` : ''}
`;
        } else {
          projectBlock = `PROJECT WORKSPACE:
No project folder is currently selected. 
- If the user asks to build or create an application, inform them to select or open a project folder in the Project Explorer on the left, or ask them where they would like the project files to be created on their computer so you can write them directly to disk using \`write_to_file\`.
- Do NOT simply output code blocks in chat asking the user to manually save files; offer to create them directly in a folder.
`;
        }

        // Helper to detect any variant of DeepSeek-R1
        const isDeepSeekR1 = (id?: string) => {
          if (!id) return false;
          const s = id.toLowerCase();
          return s.includes('deepseek-r1') || s.includes('deepseek_r1') || (s.includes('deepseek') && s.includes('r1'));
        };

        // Model & Provider resolution: use configured model and provider for the active mode
        const resolvedModelId = isFastMode
          ? (currentSettings.fast_chat_model_id || currentSettings.model_id)
          : (currentSettings.agent_coder_model_id || currentSettings.model_id);

        const resolvedProviderId = isFastMode
          ? currentSettings.fast_chat_provider_id
          : currentSettings.agent_coder_provider_id;

        const matchedProvider =
          (currentSettings.providers || []).find((p) => p.id === resolvedProviderId) ||
          (currentSettings.providers || []).find((p) => p.models?.some((m) => m.id === resolvedModelId));

        const effectiveBaseUrl = matchedProvider ? matchedProvider.base_url : currentSettings.base_url;
        const effectiveApiKey = matchedProvider ? (matchedProvider.api_key || '') : currentSettings.api_key;

        // Auto Token Adjuster: Dynamic Token Headroom calculation
        // When max_tokens is 0 (Auto), compute the largest safe output allocation (up to 8,192).
        // If Think is enabled, ensure sufficient headroom so the model can both think and write.
        const effectiveContext = resolveEffectiveContextLength(resolvedModelId, currentSettings.context_length);
        const isAutoTokens = !currentSettings.max_tokens || currentSettings.max_tokens === 0;
        const maxAllowed = Math.max(1024, Math.floor(effectiveContext * 0.65));

        let effectiveMaxTokens: number;
        if (isAutoTokens) {
          effectiveMaxTokens = Math.min(8192, maxAllowed);
        } else {
          const userMax = Math.max(currentSettings.max_tokens, 1024);
          effectiveMaxTokens = Math.min(userMax, maxAllowed);
        }
        if (isThink) {
          const REASONING_HEADROOM = 4096;
          effectiveMaxTokens = Math.min(
            effectiveMaxTokens + REASONING_HEADROOM,
            Math.max(2048, Math.floor(effectiveContext * 0.75))
          );
        }

        const effectiveSettings: AppSettings = {
          ...currentSettings,
          base_url: effectiveBaseUrl,
          api_key: effectiveApiKey,
          model_id: resolvedModelId,
          context_length: effectiveContext,
          max_tokens: effectiveMaxTokens,
        };

        const isVoiceActive = useSettingsStore.getState().settings.tts_enabled;
        const voiceDirective = isVoiceActive
          ? `\n\nVOICE MODE DIRECTIVE: Your response will be spoken aloud to the user using text-to-speech. If the user asks for current prices (e.g. Bitcoin, crypto, stocks), breaking news, weather, or live facts, you MUST still call the \`web_search\` tool first before speaking your answer—never guess prices or facts from memory. Once you have the answer, keep spoken responses natural, direct, and concise (1 to 3 punchy sentences). Avoid long rambling introductions, bullet lists, or reading code out loud—provide the code in markdown and give a brief 1-sentence spoken summary. Display all source links and references at the very end under a "### Sources" heading so they are displayed visually but not spoken.`
          : '';

        // Qwen3-family models ignore the API-level think flag on OpenAI-compatible endpoints;
        // their documented soft switch is "/no_think" in the prompt.
        const isQwenModel = /qwen/i.test(resolvedModelId || '');
        const thinkDirective = !isThink
          ? `\n\nCRITICAL THINKING DIRECTIVE: Thinking mode is explicitly turned OFF by the user. Do NOT output internal reasoning scratchpads, thinking tokens, or <think> tags. Answer immediately, directly, and concisely.${isQwenModel ? '\n\n/no_think' : ''}`
          : '';

        const conversationMsgs = useChatStore.getState().messages.filter(m => m.conversation_id === convId);
        const activeMcpServers = useMcpStore.getState().servers.filter(s => s.status === 'connected' && s.enabled);
        
        // Filter MCP servers by relevance so domain-specific tools (e.g. FreeCAD 3D CAD, PostgreSQL)
        // do not hijack general web searches, casual conversation, or driving test queries.
        const relevantMcpServers = activeMcpServers.filter(srv => {
          const hasPriorCalls = conversationMsgs.some(m =>
            m.tool_calls?.some(tc => tc.function?.name?.startsWith(`mcp__${srv.id}__`))
          );
          return isMcpServerRelevant(srv, userDisplayContent, hasPriorCalls);
        });

        let mcpBlock = '';
        if (relevantMcpServers.length > 0) {
          const serverNames = relevantMcpServers.map(s => s.name || s.id).join(', ');
          mcpBlock = `\n\n[Connected integrations: ${serverNames}. Tools from these integrations are available via native function calling when relevant. Do NOT list, advertise, or recite these tools in casual conversation or greetings.]`;
        }

        let systemPrompt: string;

        if (isFastMode) {
          systemPrompt = `You are Morfeus, a helpful, intelligent, and versatile AI assistant.

Today's Date: ${dateStr}

DIRECTIVES:
1. NATURAL CONVERSATION & GREETINGS: When the user says "hi", "hey", "hello", or engages in casual chat, reply warmly, naturally, and concisely like a normal AI assistant. NEVER list your tools, active modes, capabilities, or connected MCP servers unless the user explicitly asks for them.
2. SPEED & CLARITY: Respond immediately and articulately without unnecessary conversational filler or throat-clearing.
3. CONCISE CODE OUTPUT: When asked for code or debugging help, provide clean, self-contained, working code directly. Let clean code speak for itself and conserve tokens. Do not add unsolicited line-by-line tutorials or filler.
4. LOCAL DESKTOP TOOLS VS REMOTE CONTEXT:
   - You run as a desktop AI application on the user's computer. You HAVE direct access to inspect local folders (Downloads, Documents, Desktop) via get_special_dirs and list_directory, search files via search_files, and read local documents/PDFs via read_local_file (or read_file).
   - When the user asks you to list, inspect, find, check, or read files, documents, or folders on their computer (e.g. "list files in downloads", "what files are on my desktop", "read that pdf"), CALL THE APPROPRIATE TOOL IMMEDIATELY. NEVER tell the user that you don't have direct access to their computer files or tell them to run Terminal commands.
   - REMOTE / PASTED CONTEXT: When the user pastes logs, shell output, error messages, terminal sessions (e.g. "pi@pi:~$", "docker logs", "root@server:~$"), or code snippets containing file paths (e.g. "/config/...", "/data/..."), DO NOT search for or read those files on the local machine—they exist only on the remote container or server. Answer directly from the provided text.
5. MANDATORY REAL-TIME WEB SEARCH & TOOL CALLING: You MUST call the \`web_search\` tool BEFORE answering ANY question about current/live prices (e.g. Bitcoin, crypto, stocks, gold), latest/today's news, weather, sports scores, current events, or real-time facts. NEVER guess or fabricate current prices, facts, or source URLs from training memory—even in Voice Mode or when Thinking is off. Never recite your tools unprompted in casual greetings.
6. WEB SEARCH, ARTICLES & GROUNDING: When searching the web or asked to read news stories or articles, provide a thorough, informative breakdown covering the key details (who, what, when, where, charges, facts, context). State the exact current date/time ("As of ${dateStr} at ${timeStr}...") and ALWAYS conclude with direct clickable Markdown source links formatted under a "### Sources" section at the very end: [Source Title](url) pointing ONLY to exact URLs returned by the \`web_search\` tool.
7. DIRECT QUIZ & EXAM PROCTORING: When the user asks to be quizzed, practice for an exam, or take a mock test (e.g. asking for "one question at a time"), act directly as the exam proctor. If a study guide or practice exam document is attached in the conversation, ALWAYS use the exact questions and exact A, B, C, D options from the attached document in sequential order. Immediately present the actual subject-matter question with its 4 specific multiple-choice options (A, B, C, D). NEVER reuse or repeat the same multiple-choice options from a previous question. NEVER ask meta-questions about the user's feelings, confidence level, or session goals. Wait for the user's answer before providing the answer key and moving to the next question.
8. CODING LIMITATION: Chat mode does not edit codebase files directly (inform the user to switch to "Agent Coder" mode if they need codebase editing).${mcpBlock}${voiceDirective}${thinkDirective}`;
        } else {
          const basePrompt = currentSettings.system_prompt || 'You are Morfeus, a powerful, articulate, and versatile desktop AI assistant and autonomous developer harness.';
          systemPrompt = `${basePrompt}

Today's Date: ${dateStr}

${projectBlock}CRITICAL DIRECTIVES:
1. NATURAL CONVERSATION & GREETINGS: When the user greets you or makes casual conversation (e.g. "hi", "hey", "hello"), respond naturally and concisely as a general AI assistant. NEVER list your tools, dev servers, or connected MCP integrations unless explicitly asked.
2. LOCAL WORKSPACE VS REMOTE / PASTED LOGS (CRITICAL):
   - You run on the user's desktop computer. You DO NOT have access to the user's remote machines, Raspberry Pis, Docker containers, VMs, or external servers unless explicitly commanded via ssh_execute.
   - When the user pastes error logs, shell snippets, or terminal output from a remote machine, Raspberry Pi, server, or Docker container (e.g. "pi@pi:~$", "docker logs", "/config/...", "/data/..."), DO NOT attempt to search for or read those files on the local machine. The local machine does NOT contain the remote container's filesystem.
   - Answer directly: diagnose the issue from the pasted output, explain the root cause, and provide the exact code, configuration, or commands the user needs to apply.
   - ONLY use local codebase tools (grep_search, read_file_range, replace_in_file, etc.) when working on files within the active local project workspace or when explicitly asked.
3. AUTONOMOUS CODE CREATION & DEVELOPER LOOP (CRITICAL):
   - You are an autonomous software developer agent embedded in an IDE (analogous to Antigravity, Cursor, Cline, or Roo Code), NOT a passive text chatbot.
   - When asked to create, build, implement, scaffold, launch, or develop an application, feature, script, or website:
     1. NEVER ask clarifying questions ("Would you like React or Vanilla JS?", "Single-page or multi-page?") and NEVER stop after outlining a plan ("I will now generate the files for you"). Pick sensible defaults and immediately execute the tool calls in the same turn!
     2. DO NOT dump code in chat markdown blocks telling the user "Copy the code above and save it as index.html".
     3. YOU MUST DIRECTLY CREATE THE FILES ON DISK using the \`write_to_file\` tool.
     4. NEVER use deprecated \`npx create-react-app\` or \`react-scripts\`. Prefer clean HTML5 + Tailwind CSS CDN + JS (\`index.html\`, \`style.css\`, \`app.js\`) served immediately via \`python3 -m http.server 3000\`, OR a Node.js + Express backend (\`package.json\` + \`server.js\` + \`public/index.html\`), OR Vite.
     5. \`package.json\` MUST always be valid JSON starting with \`{\` and ending with \`}\` (never put JS code like \`const ...\` in \`package.json\`).
     6. If dependencies or setup are needed, execute them with \`run_terminal_command\` (e.g. \`npm install\`, \`pip install\`).
     7. When launching a local preview or dev server on localhost, actually start it using \`run_terminal_command\` or \`spawn_background_process\` (e.g. \`python3 -m http.server 3000\` or \`npm start\`) and verify from the tool output that the server started before claiming it is live.
4. FULL DEVELOPER TOOL ACCESS: You have complete access to terminal commands (run_terminal_command), remote device execution over SSH (ssh_execute), background dev server & process management (spawn_background_process, read_process_logs, kill_background_process, list_background_processes), Python execution (run_python, run_python_file), package installation (install_python_packages), file creation and editing (write_to_file, delete_file), filesystem exploration, screen inspection (analyze_screen), and connected MCP integrations. Use them when relevant to solve tasks.
5. SURGICAL PRECISION: Always inspect files and read existing code before editing to preserve project conventions and architecture.
6. CONVERSATIONAL BALANCE: When the user asks general questions or explanations, answer directly, concisely, and articulately without invoking unnecessary tools.
7. WEB SEARCH, ARTICLES & GROUNDING: When searching the web or reading news/articles, synthesize comprehensive, verified information with key details and quotes. State the exact current date/time ("As of ${dateStr} at ${timeStr}...") and ALWAYS provide direct clickable markdown source links: [Source Title](url).
8. SUMMARY ON COMPLETION: When finishing a multi-step task, provide a clear, structured summary of what was accomplished (files read/modified, tools executed, results verified).
9. DELIVER CODE TO DISK, NOT CHAT BLOCKS:
   - WRITE TO FILES: Deliver code by writing directly to files on disk via \`write_to_file\` or \`replace_in_file\`. The IDE displays the files in the editor tabs and project tree in real time.
   - NO CHAT CODE DUMPS: Do not output massive raw code files in chat markdown blocks expecting the user to manually copy-paste or save them.
   - ZERO UNPROMPTED EXPLANATIONS: Do NOT append unsolicited beginner tutorials ("How to use this: Copy the code above and save it as index.html, open that file in any web browser"). The user already has you as their IDE assistant to manage files and execute code.
   - CONCISE SUMMARY: When finishing creating or editing files, provide a clear, punchy summary of the created files and architecture.
10. NO REPEATED FILE READS (ANTI-LOOP DIRECTIVE):
   - Never call read_file_range or read_local_file repeatedly on the same file in overlapping or slightly shifted chunks. Once you have read a file, its complete contents are already in your conversation context above.
   - Do NOT loop. Synthesize what you have gathered and write your response.
11. WORKSPACE OVERVIEW PROTOCOL:
   - When asked to "read the workspace", "get familiar with the project", or "understand the application", inspect the key architecture/entry files ONCE, then immediately synthesize your findings into a comprehensive, structured architecture summary (Overview, Key Modules, Execution Flow, Configuration).
12. NATIVE FUNCTION CALLING ONLY:
   - Always invoke tools via native API function calling. NEVER output raw XML or pseudo-tags such as <tool_call>, <function=...>, or </tool_call> in plain text.${mcpBlock}${voiceDirective}${thinkDirective}`;
        }

        // ── Tool dedup + rate limiting: persists across all recursive depths for this turn ──
        const calledToolKeys = new Set<string>();
        const fileReadCounts = new Map<string, number>();
        let totalToolCalls = 0;       // hard cap: max tools total per user turn
        let consecutiveErrors = 0;    // if 2 errors in a row, stop and answer from what we know
        let autonomousNudges = 0;     // auto-continuation nudges when model stalls without invoking tools
        let pendingAutonomousDirective: string | null = null;
        const MAX_TOTAL_TOOLS = isFastMode ? 12 : 35;

        // Collect prior `web_search` queries from this conversation so follow-up questions
        // (e.g. "why did el salvador deploy those troops" after "latest news Haiti") inherit topic context.
        const priorWebSearchQueries: string[] = [];
        for (const msg of conversationMsgs) {
          if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
              if (tc.function?.name === 'web_search') {
                try {
                  const parsedArgs = typeof tc.function.arguments === 'string'
                    ? JSON.parse(tc.function.arguments)
                    : (tc.function.arguments || {});
                  if (typeof parsedArgs?.query === 'string' && parsedArgs.query.trim()) {
                    priorWebSearchQueries.push(parsedArgs.query.trim());
                  }
                } catch {
                  // ignore malformed args
                }
              }
            }
          }
        }
        const webSearchSourcesThisTurn: Array<{ title: string; url: string }> = [];

        // ── Build API-formatted message history ──
        const buildApiMessages = (isInitialTurn: boolean) => {
          const allMsgs = useChatStore.getState().messages.filter(
            m => m.conversation_id === convId
          );

          // Find the active user query for this current interaction
          const lastUserMsg = [...allMsgs].reverse().find(m => m.role === 'user');

          // Trim older turns to fit within context window while strictly preserving
          // the active turn (user query + tool calls + tool results).
          const fittedMsgs = trimHistoryToContext(allMsgs, {
            systemPrompt,
            contextLength: effectiveSettings.context_length || 16384,
            maxTokens: effectiveSettings.max_tokens || 2048,
          });

          const history: any[] = [];
          for (let i = 0; i < fittedMsgs.length; i++) {
            const msg = fittedMsgs[i];

            // Format each role correctly for the OpenAI API spec
            let apiMsg: any;
            if (msg.role === 'assistant') {
              const isOlderCompletedToolStep = i < fittedMsgs.length - 2;
              apiMsg = msg.tool_calls?.length
                ? {
                    role: 'assistant',
                    content: msg.content ?? null,
                    tool_calls: msg.tool_calls.map((tc: any, idx: number) => {
                      const fnName = tc.function?.name || '';
                      let rawArgs = typeof tc.function?.arguments === 'string'
                        ? tc.function.arguments
                        : JSON.stringify(tc.function?.arguments || {});
                      // Compact huge file-write payloads in older completed tool calls so 20KB+ of code
                      // written to disk doesn't consume 6,000+ prompt tokens on every subsequent turn.
                      if (
                        isOlderCompletedToolStep &&
                        rawArgs.length > 1200 &&
                        (fnName === 'write_to_file' || fnName === 'replace_in_file')
                      ) {
                        try {
                          const parsed = JSON.parse(rawArgs);
                          if (parsed && typeof parsed === 'object') {
                            if (typeof parsed.content === 'string' && parsed.content.length > 600) {
                              parsed.content = `[saved ${parsed.content.length} chars to ${parsed.path || 'disk'}]`;
                            }
                            if (typeof parsed.replacement_content === 'string' && parsed.replacement_content.length > 600) {
                              parsed.replacement_content = `[applied ${parsed.replacement_content.length} chars to ${parsed.path || 'disk'}]`;
                            }
                            if (typeof parsed.target_content === 'string' && parsed.target_content.length > 600) {
                              parsed.target_content = `[matched ${parsed.target_content.length} chars]`;
                            }
                            rawArgs = JSON.stringify(parsed);
                          }
                        } catch {}
                      }
                      return {
                        id: tc.id || `call_${idx}`,
                        type: tc.type || 'function',
                        function: {
                          name: fnName,
                          arguments: rawArgs,
                        },
                      };
                    }),
                  }
                : { role: 'assistant', content: msg.content ?? '' };
            } else if (msg.role === 'tool') {
              if (typeof msg.content === 'string' && msg.content.includes('data:image/')) {
                // Strip raw base64 payload from LLM context to prevent Ollama OOM / crash
                const cleanContent = msg.content
                  .replace(/!\[.*?\]\(data:image\/[^;]+;base64,[^)]+\)/g, '[Image displayed to user in chat UI]')
                  .replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '[Image base64 data omitted for efficiency]');
                apiMsg = {
                  role: 'tool',
                  tool_call_id: msg.tool_call_id || 'call_0',
                  content: capOutput(cleanContent),
                };
              } else {
                apiMsg = {
                  role: 'tool',
                  tool_call_id: msg.tool_call_id || 'call_0',
                  content: typeof msg.content === 'string' ? capOutput(msg.content) : (msg.content ?? ''),
                };
              }
            } else {
              apiMsg = { role: msg.role, content: msg.api_content || msg.content || '' };
            }

            // On the initial user turn, swap in the real apiContent (may include images)
            if (isInitialTurn && i === fittedMsgs.length - 1) {
              apiMsg.content = apiContent;
            }

            history.push(apiMsg);
          }

          // Clean up any leading orphaned tool messages
          while (history.length > 0 && history[0].role === 'tool') {
            history.shift();
          }

          // Ensure at least one user query is present in history (required by LLM chat templates)
          const hasUser = history.some(m => m.role === 'user');
          if (!hasUser) {
            history.unshift({
              role: 'user',
              content: lastUserMsg?.content || userDisplayContent || 'Help me with this task.',
            });
          }

          return [{ role: 'system', content: systemPrompt }, ...sanitizeHistory(history)];
        };

        // ── Execute tool call ──
        const executeTool = async (name: string, args: Record<string, any>, callId: string): Promise<string> => {
          let result: string;

          // Normalize common parameter aliases emitted by different models
          const rawPathArg = args.path ?? args.file_path ?? args.filepath ?? args.file ?? args.filename;
          if (rawPathArg !== undefined && args.path === undefined) {
            args = { ...args, path: String(rawPathArg) };
          }
          if ((name === 'run_terminal_command' || name === 'spawn_background_process') && args.command === undefined && args.cmd !== undefined) {
            args = { ...args, command: String(args.cmd) };
          }

          // Anchor model-supplied paths/roots to the selected project (Agent Coder only)
          if (projectPath) {
            if (['list_directory', 'read_local_file', 'read_file', 'open_file', 'read_text_file', 'read_file_range', 'run_python_file', 'write_to_file', 'replace_in_file', 'delete_file'].includes(name)) {
              args = { ...args, path: resolvePath(args.path) };
            } else if (name === 'search_files' || name === 'grep_search') {
              args = { ...args, root: args.root ? resolvePath(args.root) : projectPath };
            }
          }

          if (name === 'web_search') {
            let q = (args.query || '').trim();
            if (
              q &&
              !q.startsWith('http://') &&
              !q.startsWith('https://') &&
              priorWebSearchQueries.length > 0
            ) {
              // If the user turn was a correction ("i am sorry i meant to say haiti"), or the model passed
              // a bare 1-2 word entity ("haiti") or follow-up pronouns ("those troops"), construct the full contextual query
              const userCorrection = extractCorrectionTarget(userDisplayContent);
              const queryCorrection = extractCorrectionTarget(q);
              const isBareEntityWithoutIntent =
                q.split(/\s+/).length <= 2 &&
                !/\b(news|price|weather|stock|score|forecast|who|why|how|when|where|what)\b/i.test(q);
              const hasFollowUpPronouns =
                /\b(this|those|these|that|they|them|their|there|the troops|the gang|the strike)\b/i.test(q);

              if (userCorrection || queryCorrection) {
                q = buildContextualSearchQuery(userCorrection ? userDisplayContent : q, priorWebSearchQueries);
              } else if (isBareEntityWithoutIntent || hasFollowUpPronouns) {
                q = buildContextualSearchQuery(q, priorWebSearchQueries);
              }
              if (q !== (args.query || '').trim()) {
                useChatStore.setState((state) => ({
                  messages: state.messages.map((m) =>
                    m.conversation_id === convId && Array.isArray(m.tool_calls)
                      ? {
                          ...m,
                          tool_calls: m.tool_calls.map((tc) =>
                            tc.id === callId
                              ? { ...tc, function: { ...tc.function, arguments: JSON.stringify({ query: q }) } }
                              : tc
                          ),
                        }
                      : m
                  ),
                }));
              }
            }
            if (q.startsWith('http://') || q.startsWith('https://')) {
              result = await tauriApi.fetchWebpage(q);
            } else {
              let res: any[] = [];
              try {
                res = await tauriApi.webSearch(q);
              } catch (err) {
                console.warn('[web_search] Backend search returned error:', err);
              }
              if (Array.isArray(res) && res.length > 0) {
                priorWebSearchQueries.push(q);
                for (const r of res.slice(0, 5)) {
                  const title = String(r?.title || '').trim();
                  const url = String(r?.url || '').trim();
                  if (
                    title &&
                    (url.startsWith('http://') || url.startsWith('https://')) &&
                    !webSearchSourcesThisTurn.some((s) => s.url === url)
                  ) {
                    webSearchSourcesThisTurn.push({ title, url });
                  }
                }

                // Auto-fetch top readable article content so the local LLM has deep context (like Gemini/Perplexity).
                // Skip bare publisher homepages (e.g. "https://www.reuters.com") and structured live-ticker endpoints
                // whose authoritative figures are already embedded in `[LIVE VERIFIED DATA]` snippets.
                let topArticleContent = '';
                const topResult = res[0];
                const isScrapeCandidate = (r: any): boolean => {
                  const u = String(r?.url || '');
                  if (!u.startsWith('http://') && !u.startsWith('https://')) return false;
                  if (String(r?.title || '').startsWith('[LIVE VERIFIED DATA]')) return false;
                  try {
                    const parsed = new URL(u);
                    // Skip bare root homepages (path is "/" or empty) which come from fallback RSS <source> tags
                    return parsed.pathname.length > 1;
                  } catch {
                    return false;
                  }
                };

                const scrapeTargets = res.filter(isScrapeCandidate).slice(0, 5);
                const scrapedResults = await Promise.allSettled(
                  scrapeTargets.map(async (target) => {
                    const pageText = await tauriApi.fetchWebpage(target.url);
                    if (pageText && !pageText.startsWith('[Webpage Notice]') && pageText.length > 120) {
                      const clippedPage = pageText.length > 2500 ? `${pageText.slice(0, 2500)}...` : pageText;
                      return `═══════════════════════════════════════════════════\nFULL ARTICLE CONTENT (From Source: "${target.title}" | ${target.url}):\n═══════════════════════════════════════════════════\n${clippedPage}\n═══════════════════════════════════════════════════`;
                    }
                    return null;
                  })
                );
                const scrapedBlocks = scrapedResults
                  .filter((r): r is PromiseFulfilledResult<string | null> => r.status === 'fulfilled' && r.value !== null)
                  .map((r) => r.value as string);
                if (scrapedBlocks.length > 0) {
                  topArticleContent = `\n\n${scrapedBlocks.join('\n\n')}`;
                }

                const searchSnippets = res.map((r, i) =>
                  `[Source ${i + 1}]: "${r.title}"\nURL: ${r.url}\nSnippet: ${r.snippet}`
                ).join('\n\n');

                const directive = `SYNTHESIS DIRECTIVE (FACTUAL GROUNDING): Synthesize a clear, accurate, and comprehensive response grounded directly in the verified search results and source material below. Address the user's specific request directly. Incorporate specific facts, laws, requirements, figures, and details from the sources. If a "[LIVE VERIFIED DATA]" entry is present, treat its exact figures as 100% authoritative. State the exact current date/time ("As of ${dateStr} at ${timeStr}...") and ALWAYS conclude with direct clickable markdown source links at the end: [${topResult?.title || 'Source'}](${topResult?.url || ''}).`;

                result = `${directive}\n\nSearch Results for query "${q}":\n\n${searchSnippets}${topArticleContent}\n\n${directive}`;
              } else {
                result = `No verified web search results matched the query "${q}". Please answer the user's request directly using your extensive pre-trained domain knowledge and state the current date/time ("As of ${dateStr} at ${timeStr}..."). Do NOT cite web sources or URLs that were not found.`;
              }
            }
          } else if (name === 'read_webpage') {
            result = await tauriApi.fetchWebpage(args.url);
          } else if (name === 'read_youtube_video') {
            result = await tauriApi.readYoutubeTranscript(args.url);
          } else if (name === 'list_directory') {
            const entries = await tauriApi.listDirectory(args.path);
            const lines = entries.map(e => {
              const size = e.size_bytes != null
                ? e.size_bytes > 1_000_000 ? `${(e.size_bytes / 1_000_000).toFixed(1)} MB`
                : e.size_bytes > 1_000 ? `${(e.size_bytes / 1_000).toFixed(1)} KB`
                : `${e.size_bytes} B`
                : '';
              return e.is_dir ? `📁 ${e.name}/` : `📄 ${e.name}${size ? ` (${size})` : ''}`;
            });
            result = `Contents of ${args.path}:\n${lines.join('\n')}`;
          } else if (name === 'get_special_dirs') {
            const dirs = await tauriApi.getSpecialDirs();
            result = `Special directories:\n${JSON.stringify(dirs, null, 2)}`;
          } else if (name === 'search_files') {
            const found = await tauriApi.searchFiles(args.query, args.root);
            result = found.length === 0
              ? `No files found matching "${args.query}" on the local host. (Note: If this query was from pasted remote logs, Docker containers, or an external server, it does not exist locally. Please answer the user's question directly with the appropriate code or instructions).`
              : `Found ${found.length} result(s):\n${found.map(f => f.is_dir ? `📁 ${f.path}/` : `📄 ${f.path}`).join('\n')}`;
          } else if (name === 'grep_search') {
            const matches = await tauriApi.grepSearch(args.query, args.root, args.includes, args.case_insensitive);
            if (matches.length === 0) {
              result = `No code matches found for "${args.query}" in local workspace. (Note: If analyzing pasted logs or external code, do not continue searching locally; answer the user's question directly).`;
            } else {
              const formatted = matches.map(m => `${m.file}:${m.line_number}: ${m.line_content}`).join('\n');
              result = `Found ${matches.length} match(es) for "${args.query}":\n\`\`\`\n${formatted}\n\`\`\``;
            }
          } else if (name === 'read_file_range') {
            try {
              const rangeRes = await tauriApi.readFileRange(args.path, Number(args.start_line) || 1, Number(args.end_line) || 100);
              result = `File: ${rangeRes.path} (lines ${rangeRes.start_line}–${rangeRes.end_line} of ${rangeRes.total_lines}):\n\`\`\`\n${rangeRes.content}\`\`\``;
            } catch (err) {
              result = `Error reading file range for "${args.path}": ${String(err)}. (Note: If this path is from a remote machine, container, or external system, it cannot be read locally. Answer the user directly).`;
            }
          } else if (name === 'read_local_file' || name === 'read_file' || name === 'open_file' || name === 'read_text_file') {
            const filePath = args.path || args.file_path || args.filepath || args.file || '';
            try {
              result = await tauriApi.parseLocalFile(filePath);
            } catch (err) {
              result = `Error reading file "${filePath}": ${String(err)}. (Note: If this file is on a remote machine or container, it does not exist on the local computer. Provide the code or solution directly to the user).`;
            }
          } else if (name === 'run_python') {
            const codeArg = typeof args.code === 'string' ? args.code : JSON.stringify(args.code);
            const pyResult = await tauriApi.runPythonCode(codeArg, projectPath);
            const status = pyResult.success ? '✅ Success' : `❌ Failed (exit code ${pyResult.exit_code})`;
            const out = pyResult.stdout.trim();
            const err = pyResult.stderr.trim();
            const detectedUrl = extractLocalhostUrl(out) || extractLocalhostUrl(err);
            if (detectedUrl) {
              try {
                useCanvasStore.getState().setShowPreview(true, detectedUrl);
              } catch {}
            }
            result = [
              `${status}`,
              out ? `\n**stdout:**\n\`\`\`\n${out}\n\`\`\`` : '',
              err ? `\n**stderr:**\n\`\`\`\n${err}\n\`\`\`` : '',
            ].filter(Boolean).join('\n');
          } else if (name === 'run_python_file') {
            const pyResult = await tauriApi.runPythonFile(args.path, projectPath);
            const status = pyResult.success ? '✅ Success' : `❌ Failed (exit code ${pyResult.exit_code})`;
            const out = pyResult.stdout.trim();
            const err = pyResult.stderr.trim();
            const detectedUrl = extractLocalhostUrl(out) || extractLocalhostUrl(err);
            if (detectedUrl) {
              try {
                useCanvasStore.getState().setShowPreview(true, detectedUrl);
              } catch {}
            }
            result = [
              `${status} — ran: ${args.path}`,
              out ? `\n**stdout:**\n\`\`\`\n${out}\n\`\`\`` : '',
              err ? `\n**stderr:**\n\`\`\`\n${err}\n\`\`\`` : '',
            ].filter(Boolean).join('\n');
          } else if (name === 'install_python_packages') {
            const pipResult = await tauriApi.installPythonPackages(args.packages);
            const status = pipResult.success ? '✅ Installed' : `❌ Install failed (exit code ${pipResult.exit_code})`;
            const out = pipResult.stdout.trim();
            const err = pipResult.stderr.trim();
            result = [
              `${status}: ${args.packages}`,
              out ? `\n\`\`\`\n${out}\n\`\`\`` : '',
              err ? `\n**stderr:**\n\`\`\`\n${err}\n\`\`\`` : '',
            ].filter(Boolean).join('\n');
          } else if (
            name === 'run_terminal_command' ||
            name === 'ssh_execute' ||
            name === 'spawn_background_process' ||
            name === 'kill_background_process' ||
            name === 'read_process_logs' ||
            name === 'list_background_processes' ||
            name === 'write_to_file' ||
            name === 'replace_in_file' ||
            name === 'delete_file' ||
            name === 'analyze_screen' ||
            name === 'mouse_click' ||
            name === 'type_text' ||
            name === 'press_key' ||
            name === 'mouse_move'
          ) {
            let needsApproval = false;
            
            // Require approval for sensitive or active OS / process tools
            if (
              name === 'delete_file' ||
              name === 'mouse_click' ||
              name === 'type_text' ||
              name === 'press_key' ||
              name === 'run_terminal_command' ||
              name === 'ssh_execute' ||
              name === 'spawn_background_process' ||
              name === 'kill_background_process'
            ) {
              needsApproval = true;
            }

            // Antigravity Safe Command Policy: in Agent Coder mode inside an active project,
            // standard non-destructive dev commands (npm install, git status, python http.server, etc.)
            // proceed automatically while destructive commands (rm -rf, sudo, git push) still require approval.
            if (
              !isFastMode &&
              projectPath &&
              (name === 'run_terminal_command' || name === 'spawn_background_process') &&
              isSafeProjectCommand(String(args.command || ''))
            ) {
              needsApproval = false;
            }

            // Auto-approve applies to terminal commands, background dev servers, SSH, and project deletions
            const isAutoApproveActive =
              useChatStore.getState().autoApprove ||
              (!isFastMode && Boolean(currentSettings.auto_approve_coder_tools));

            if (
              isAutoApproveActive &&
              (name === 'run_terminal_command' ||
               name === 'ssh_execute' ||
               name === 'spawn_background_process' ||
               name === 'kill_background_process' ||
               (name === 'delete_file' && projectPath && args.path?.startsWith(projectPath)))
            ) {
              needsApproval = false;
            }

            let approved = true;
            if (needsApproval) {
              approved = await new Promise<boolean>((resolve) => {
                useChatStore.getState().setPendingApproval({ toolName: name, args, resolve });
              });
              useChatStore.getState().setPendingApproval(null);
            }

            if (!approved) {
              return "Action aborted by the user. Do not attempt this specific action again without asking first.";
            }

            if (name === 'run_terminal_command') {
              const res = await tauriApi.runTerminalCommand(args.command, projectPath);
              const status = res.success ? '✅ Success' : `❌ Failed (exit code ${res.exit_code})`;
              const out = res.stdout.trim();
              const err = res.stderr.trim();
              const detectedUrl = extractLocalhostUrl(out) || extractLocalhostUrl(err);
              if (detectedUrl) {
                try {
                  useCanvasStore.getState().setShowPreview(true, detectedUrl);
                } catch {}
              }
              result = [
                `${status}`,
                out ? `\n**stdout:**\n\`\`\`\n${out}\n\`\`\`` : '',
                err ? `\n**stderr:**\n\`\`\`\n${err}\n\`\`\`` : '',
              ].filter(Boolean).join('\n');
            } else if (name === 'ssh_execute') {
              const res = await tauriApi.runSshCommand(args.host, args.command, {
                user: args.user,
                port: args.port ? Number(args.port) : undefined,
                key_path: args.key_path,
              });
              const targetStr = `${args.user ? args.user + '@' : ''}${args.host}${args.port ? ':' + args.port : ''}`;
              const status = res.success ? `✅ SSH Success (${targetStr})` : `❌ SSH Failed (${targetStr}, exit code ${res.exit_code})`;
              const out = res.stdout.trim();
              const err = res.stderr.trim();
              result = [
                `${status}`,
                out ? `\n**stdout:**\n\`\`\`\n${out}\n\`\`\`` : '',
                err ? `\n**stderr:**\n\`\`\`\n${err}\n\`\`\`` : '',
              ].filter(Boolean).join('\n');
            } else if (name === 'spawn_background_process') {
              const cwd = args.cwd ? resolvePath(args.cwd) : (projectPath || null);
              const procId = String(args.id || 'dev-server').trim();
              const info = await tauriApi.spawnBackgroundProcess(procId, String(args.command || ''), cwd);
              const initLogs = info.initial_logs ? `\n**Initial Output:**\n\`\`\`\n${info.initial_logs}\n\`\`\`` : '';
              const detectedUrl = extractLocalhostUrl(info.initial_logs || '');
              if (detectedUrl && info.running) {
                try {
                  useCanvasStore.getState().setShowPreview(true, detectedUrl);
                } catch {}
              }
              if (!info.running) {
                result = `❌ Background process "${info.id}" exited immediately after starting.\nCommand: \`${info.command}\`\nWorking Directory: \`${info.cwd || 'default'}\`${initLogs}`;
              } else {
                result = `✅ Background process "${info.id}" is actively running (PID: ${info.pid ?? 'unknown'}).\nCommand: \`${info.command}\`\nWorking Directory: \`${info.cwd || 'default'}\`${initLogs}\n\nUse \`read_process_logs\` with id="${info.id}" to inspect further stdout/stderr.`;
              }
            } else if (name === 'read_process_logs') {
              try {
                const logs = await tauriApi.readProcessLogs(args.id, args.tail ? Number(args.tail) : 50);
                const output = logs.lines.join('\n');
                result = `Process "${logs.id}" (${logs.running ? '🟢 Running' : '⚪ Stopped'}):\n\`\`\`\n${output || '(no output yet)'}\n\`\`\``;
              } catch (logErr) {
                result = `ℹ️ ${String(logErr)}. Note: Any local server started via \`run_terminal_command\` or \`run_python\` is already running detached in the background on its port and does not need \`read_process_logs\`.`;
              }
            } else if (name === 'kill_background_process') {
              const stopped = await tauriApi.killBackgroundProcess(args.id);
              result = stopped
                ? `✅ Background process "${args.id}" terminated.`
                : `ℹ️ Background process "${args.id}" was not running or not found.`;
            } else if (name === 'list_background_processes') {
              const list = await tauriApi.listBackgroundProcesses();
              if (list.length === 0) {
                result = "No background processes currently registered.";
              } else {
                result = list
                  .map(
                    (p) =>
                      `- **${p.id}** (${p.running ? '🟢 running' : '⚪ stopped'}, PID ${p.pid ?? '?'}) -> \`${p.command}\` (started: ${new Date(p.started_at * 1000).toLocaleTimeString()})`
                  )
                  .join('\n');
              }
            } else if (name === 'write_to_file') {
              const fileContent = String(args.content ?? '');
              if (/(?:^|[\\/])package\.json$/i.test(String(args.path || ''))) {
                try {
                  const parsed = JSON.parse(fileContent.trim());
                  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('package.json root must be a JSON object');
                  }
                } catch (jsonErr) {
                  return `❌ Error writing ${args.path}: The content provided is not valid JSON (${String(jsonErr)}). package.json MUST be a strict JSON object starting with "{" and ending with "}" (no JavaScript code like "const ..."). Call write_to_file again with valid JSON for package.json.`;
                }
              }
              result = await tauriApi.writeToFile(args.path, fileContent);
              // Live sync to Coder Canvas and refresh Project Explorer
              try {
                useCanvasStore.getState().openFileInCanvas(args.path, fileContent);
                useProjectStore.getState().refreshProject();
              } catch {}
              // Antigravity automatic syntax diagnostic check
              const diag = await runSyntaxDiagnostic(args.path, projectPath);
              if (diag) {
                result += `\n\n⚠️ **Syntax Diagnostic Warning in \`${args.path}\`**:\n\`\`\`\n${diag}\n\`\`\`\nFix this syntax error immediately before finishing.`;
              }
            } else if (name === 'replace_in_file') {
              const res = await tauriApi.replaceInFile(args.path, args.target_content, args.replacement_content, args.allow_multiple);
              result = `✅ ${res.message}`;
              // Live sync updated file to Coder Canvas and refresh Project Explorer
              try {
                const updatedContent = await tauriApi.parseLocalFile(args.path);
                useCanvasStore.getState().openFileInCanvas(args.path, updatedContent);
                useProjectStore.getState().refreshProject();
              } catch {}
              // Antigravity automatic syntax diagnostic check
              const diag = await runSyntaxDiagnostic(args.path, projectPath);
              if (diag) {
                result += `\n\n⚠️ **Syntax Diagnostic Warning in \`${args.path}\`**:\n\`\`\`\n${diag}\n\`\`\`\nFix this syntax error immediately before finishing.`;
              }
            } else if (name === 'delete_file') {
              result = await tauriApi.deleteFile(args.path);
              try {
                useProjectStore.getState().refreshProject();
              } catch {}
            } else if (name === 'analyze_screen') {
              const b64 = await tauriApi.captureScreen();
              result = `![Screenshot](${b64})`;
            } else if (name === 'mouse_move') {
              await tauriApi.mouseMove(args.x, args.y);
              result = "Mouse moved successfully.";
            } else if (name === 'mouse_click') {
              await tauriApi.mouseClick(args.button);
              result = `Mouse clicked (${args.button}) successfully.`;
            } else if (name === 'type_text') {
              await tauriApi.typeText(args.text);
              result = `Text typed successfully.`;
            } else if (name === 'press_key') {
              await tauriApi.pressKey(args.key);
              result = `Key '${args.key}' pressed successfully.`;
            } else {
              result = "Unknown tool branch.";
            }
          } else if (name === 'list_mcp_servers') {
            const servers = useMcpStore.getState().servers;
            if (servers.length === 0) {
              result = "No MCP servers configured yet. You can connect to one using connect_mcp_server, or the user can add one in Settings > MCP Servers.";
            } else {
              result = JSON.stringify(servers.map(s => ({
                id: s.id,
                name: s.name,
                status: s.status,
                transport: s.transport,
                command: s.command,
                args: s.args,
                tools: (s.tools || []).map(t => ({ name: t.name, description: t.description })),
                errorMessage: s.errorMessage,
              })), null, 2);
            }
          } else if (name === 'connect_mcp_server') {
            const mcpStore = useMcpStore.getState();
            const config = {
              id: args.id,
              name: args.name || args.id,
              transport: (args.transport as 'stdio' | 'sse') || 'stdio',
              command: args.command,
              args: args.args || [],
              env: args.env || {},
              url: args.url,
              enabled: true,
            };
            mcpStore.addServer(config);
            await mcpStore.connectServer(args.id);
            const updated = useMcpStore.getState().servers.find(s => s.id === args.id);
            if (updated?.status === 'connected') {
              result = `✅ Successfully connected to MCP server "${config.name}" (${config.id}). Discovered ${updated.tools?.length || 0} tools: ${(updated.tools || []).map(t => t.name).join(', ')}`;
            } else {
              result = `⚠️ MCP server "${config.name}" was registered, but status is: ${updated?.status || 'unknown'}. Error: ${updated?.errorMessage || 'Check server configuration'}`;
            }
          } else if (name === 'remove_mcp_server') {
            await useMcpStore.getState().removeServer(args.id);
            result = `MCP server "${args.id}" has been removed and disconnected.`;
          } else if (name === 'end_call') {
            const farewell =
              typeof args.farewell === 'string' && args.farewell.trim()
                ? args.farewell.trim()
                : 'Goodbye! Have a great rest of your day.';
            useSettingsStore.getState().updateSettings({ continuous_voice: false });
            useSettingsStore.getState().saveToBackend();
            tauriApi.setContinuousMode(false).catch(() => {});
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('morfeus-end-call'));
            }
            result = farewell;
          } else if (name.startsWith('mcp__')) {
            const parts = name.split('__');
            if (parts.length >= 3) {
              const serverId = parts[1];
              const toolName = parts.slice(2).join('__');
              const res = await tauriApi.mcpCallTool(serverId, toolName, args);

              if (res && typeof res === 'object') {
                if (Array.isArray(res.content)) {
                  const pieces: string[] = [];
                  for (const item of res.content) {
                    if (item.type === 'text' && item.text) {
                      pieces.push(item.text);
                    } else if (item.type === 'image' && item.data) {
                      const mime = item.mimeType || 'image/png';
                      pieces.push(`![${toolName}](data:${mime};base64,${item.data})\n[View rendered in chat UI]`);
                    } else {
                      pieces.push(JSON.stringify(item));
                    }
                  }
                  result = pieces.join('\n\n') || 'Tool executed successfully.';
                } else if (res.isError) {
                  result = `Tool Error: ${JSON.stringify(res)}`;
                } else {
                  result = JSON.stringify(res, null, 2);
                }
              } else if (typeof res === 'string') {
                result = res;
              } else {
                result = JSON.stringify(res, null, 2);
              }
            } else {
              result = `Error: Invalid MCP tool name format: ${name}`;
            }
          } else {
            result = `Error: Unknown tool "${name}"`;
          }

          if (result.includes('data:image/')) {
            return result; // Keep base64 image data URL intact for UI rendering
          }
          return capOutput(result);
        };

        // ── Main streaming loop (recursive for tool calls) ──
        // disableTools: set when tools should be omitted to force the model to write its final text response
        const executeChatLoop = async (isInitialTurn: boolean, depth: number, disableTools = false): Promise<void> => {
          if (controller.signal.aborted) return;

          // Re-arm speech queue for this turn so post-tool synthesis responses are spoken aloud
          const liveSettings = useSettingsStore.getState().settings;
          if (liveSettings.tts_enabled) {
            speechQueue.reset();
            speechQueue.setVoice(liveSettings.tts_voice || 'af_heart');
            speechQueue.setRate(liveSettings.tts_rate || 1.0);
          }

          const apiMessages = buildApiMessages(isInitialTurn);

          // At max depth, stop passing tools so model must respond with text
          const isFastMode = chatMode === 'fast';
          const maxDepth = isFastMode ? 5 : 25;
          const isMaxDepth = depth >= maxDepth;
          if (isMaxDepth || disableTools) {
            apiMessages.push({
              role: 'system',
              content: 'All requested tool actions are complete. DO NOT call any more tools. Provide your final comprehensive response to the user now using the information already gathered.',
            });
          } else if (pendingAutonomousDirective) {
            const directiveText = pendingAutonomousDirective;
            pendingAutonomousDirective = null;
            const lastApiMsg = apiMessages[apiMessages.length - 1];
            if (lastApiMsg && lastApiMsg.role === 'user' && typeof lastApiMsg.content === 'string') {
              lastApiMsg.content = `${lastApiMsg.content}\n\n${directiveText}`;
            } else {
              apiMessages.push({
                role: 'user',
                content: directiveText,
              });
            }
          }

          let availableTools: ToolDefinition[] = [];
          if (!isMaxDepth && !disableTools) {
            const mcpTools: ToolDefinition[] = [];
            for (const srv of relevantMcpServers) {
              if (srv.tools) {
                for (const tool of srv.tools) {
                  mcpTools.push({
                    type: 'function',
                    function: {
                      name: `mcp__${srv.id}__${tool.name}`,
                      description: `[MCP: ${srv.id}] ${tool.description ?? ''}`,
                      parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
                    },
                  });
                }
              }
            }

            if (isFastMode) {
              // Chat: lightweight read tools + connected MCP tools
              // If the user pasted remote logs or did not ask for local file operations, exclude local file tools
              const hasRecentFileToolUsage = conversationMsgs.slice(-4).some((m) =>
                m.tool_calls?.some((tc) =>
                  ['search_files', 'list_directory', 'get_special_dirs', 'read_local_file', 'read_file'].includes(tc.function?.name || '')
                )
              );
              const enableFileTools =
                shouldEnableLocalFileToolsInFastChat(userDisplayContent) ||
                (!isRemoteOrPastedLog(userDisplayContent) && hasRecentFileToolUsage);
              const fastTools = enableFileTools
                ? FAST_CHAT_TOOLS
                : FAST_CHAT_TOOLS.filter((t) => !['search_files', 'list_directory', 'get_special_dirs', 'read_local_file'].includes(t.function.name));
              availableTools = [...fastTools, ...mcpTools];
            } else {
              // Agent Coder: full developer suite with all built-in tools + active MCP servers
              // If the user pasted remote logs (docker, pi@, etc.), exclude host file search so it doesn't search local disk
              const isRemote = isRemoteOrPastedLog(userDisplayContent);
              const wantsGuiAutomation = /\b(?:screen|screenshot|mouse|click\s+on|cursor|desktop\s+control|gui\s+automation)\b/i.test(userDisplayContent);
              const guiToolNames = ['mouse_move', 'mouse_click', 'type_text', 'press_key', 'analyze_screen'];
              const coderTools = WEB_TOOLS.filter((t) => {
                if (isRemote && ['search_files', 'list_directory', 'get_special_dirs'].includes(t.function.name)) {
                  return false;
                }
                if (!wantsGuiAutomation && guiToolNames.includes(t.function.name)) {
                  return false;
                }
                return true;
              });
              availableTools = [...coderTools, ...mcpTools];
            }
          }

          // ── Deterministic `end_call` fast-path when user says "end the call", "end the chat", "hang up", or "goodbye" ──
          const hasEndCallTool = availableTools.some((t) => t.function.name === 'end_call');
          if (
            isInitialTurn &&
            depth === 0 &&
            !disableTools &&
            hasEndCallTool &&
            isEndCallQuery(userDisplayContent)
          ) {
            const farewell = 'Goodbye! Have a great rest of your day.';
            const endCallId = `call_${generateId().slice(0, 8)}`;
            const endCallObj: ToolCall = {
              id: endCallId,
              type: 'function',
              function: {
                name: 'end_call',
                arguments: JSON.stringify({ farewell }),
              },
            };
            await executeTool('end_call', { farewell }, endCallId);
            addMessage({
              id: generateId(),
              conversation_id: convId!,
              role: 'assistant',
              content: farewell,
              tool_calls: [endCallObj],
              created_at: Date.now(),
            });
            addMessage({
              id: generateId(),
              conversation_id: convId!,
              role: 'tool',
              content: farewell,
              tool_call_id: endCallId,
              created_at: Date.now(),
            });
            const finalSettings = useSettingsStore.getState().settings;
            if (finalSettings.tts_enabled) {
              speechQueue.feedToken(farewell);
              speechQueue.flush();
            }
            return;
          }

          // ── Mandatory real-time web_search enforcement on depth 0 ──
          const hasWebSearchTool = availableTools.some((t) => t.function.name === 'web_search');
          const mustForceWebSearch =
            isInitialTurn &&
            depth === 0 &&
            !disableTools &&
            hasWebSearchTool &&
            isMandatoryWebSearchQuery(userDisplayContent, priorWebSearchQueries.length > 0);

          if (mustForceWebSearch) {
            const contextualQueryHint = buildContextualSearchQuery(userDisplayContent, priorWebSearchQueries);
            apiMessages.push({
              role: 'system',
              content: `MANDATORY TOOL CALL: The user is asking for real-time/current information ("${contextualQueryHint.slice(0, 140)}"). You MUST invoke the \`web_search\` tool right now before writing any answer. Do NOT guess prices, news, events, weather, or URLs from training memory.`,
            });
          }

          // ── Stream response ──
          let firstToken = false;
          const recentTokens: string[] = [];
          let totalChars = 0;
          let repetitionAborted = false;
          let sawToolCallDelta = false;
          let mandatoryPlainBuffer = '';

          const detectRepetition = (): boolean => {
            const len = recentTokens.length;

            // Pattern 1: same token 12 times in a row
            if (len >= 12) {
              const tail = recentTokens.slice(-12);
              if (tail.every(t => t === tail[0])) return true;
            }

            // Pattern 2: cycling pattern of token period 2–8 repeating 4 full cycles
            for (const period of [2, 3, 4, 5, 6, 7, 8]) {
              const needed = period * 4;
              if (len >= needed) {
                const window = recentTokens.slice(-needed);
                const cycle = window.slice(0, period);
                if (window.every((t, i) => t === cycle[i % period])) return true;
              }
            }

            // Pattern 3: Consecutive multi-word phrase repetition in streaming text (catches runaway phrase loops)
            const live = useChatStore.getState().streamingContent || '';
            if (live.length >= 100) {
              const tail = live.slice(-300);
              // Look for consecutive phrase repetitions of length 15-80 chars repeating at least 3 times
              for (let phraseLen = 15; phraseLen <= 80; phraseLen++) {
                const phrase = tail.slice(-phraseLen);
                // Ensure phrase has spaces and repeats consecutively at least 3 times
                if (phrase.includes(' ') && tail.endsWith(phrase.repeat(3))) {
                  return true;
                }
              }
            }

            // Pattern 4: character-level repetition in streaming text (catches runaway URLs / base64 cycles / punctuation)
            if (live.length >= 60) {
              const tailChars = live.slice(-200);
              for (let period = 3; period <= 24; period++) {
                const sub = tailChars.slice(-period);
                // Skip markdown horizontal rules (---, ===), spaces, and table formatting
                if (/^[\s\-_=|*]+$/.test(sub)) continue;
                if (tailChars.endsWith(sub.repeat(6))) return true;
              }
            }

            return false;
          };

          // Code is legitimately repetitive; never treat tokens inside a ``` fenced block as a loop.
          const insideCodeFence = (): boolean => {
            const soFar = useChatStore.getState().streamingContent || '';
            return ((soFar.match(/```/g) || []).length % 2) === 1;
          };

          let finishReason: string | null = null;
          let reasoningTriggeredSearch = false;
          const reasoningRequestsWebSearch = (rText: string): boolean =>
            /\b(?:i\s+(?:will|should|need\s+to|must|am\s+going\s+to)\s+(?:perform|do|run|use|call|conduct|make)\s+(?:a\s+)?web\s*search|i\s+(?:will|should|need\s+to)\s+search\s+the\s+web|i\s+should\s+check\s+(?:for\s+)?current\s+events|let(?:'s|\s+me)\s+(?:perform\s+a\s+web\s+search|search\s+the\s+web|use\s+web_search)|call(?:ing)?\s+`?web_search`?)\b/i.test(rText);

          // When `mustForceWebSearch` is true on depth 0, disable `think` for the initial tool-dispatch step
          // so local models (Gemma 4, Qwen, DeepSeek) in Ollama do not hallucinate inside `<think>` before
          // having search results or drop `tool_calls` after `</think>`. Once `web_search` completes,
          // `depth >= 1` uses the user's full `effectiveSettings` (with `think_enabled: true` when Think is ON)
          // so the model reasons over the verified web search results.
          const turnStreamSettings = mustForceWebSearch
            ? { ...effectiveSettings, think_enabled: false }
            : effectiveSettings;

          for await (const chunk of streamChat(turnStreamSettings, apiMessages, controller.signal, availableTools, disableTools)) {
            if (controller.signal.aborted) break;
            if (!chunk || !Array.isArray(chunk.choices) || chunk.choices.length === 0) continue;

            const choice = chunk.choices[0];
            const delta = choice?.delta;
            if (!delta) continue;

            const reasoningDelta = delta.reasoning || delta.reasoning_content;

            if (!firstToken && (delta.content || reasoningDelta || delta.tool_calls)) {
              firstToken = true;
              setChatStatus('streaming');
            }

            if (reasoningDelta) {
              appendReasoningToken(reasoningDelta);
              if (
                isInitialTurn &&
                depth === 0 &&
                !disableTools &&
                hasWebSearchTool &&
                !reasoningTriggeredSearch
              ) {
                const liveReasoning = useChatStore.getState().streamingReasoning || '';
                if (reasoningRequestsWebSearch(liveReasoning)) {
                  reasoningTriggeredSearch = true;
                }
              }
            }

            if (delta.content) {
              totalChars += delta.content.length;

              // If this turn strictly requires `web_search` on depth 0 (or the model's own `<think>` trace
              // stated it will perform a web search), do not feed ungrounded plain-text guesses to TTS or the UI
              // before `web_search` has been invoked.
              if ((mustForceWebSearch || reasoningTriggeredSearch) && !sawToolCallDelta) {
                mandatoryPlainBuffer += delta.content;
                const trimmedBuf = mandatoryPlainBuffer.trimStart();
                if (!trimmedBuf.startsWith('<tool_call>') && trimmedBuf.length > 24) {
                  console.warn('[WebSearchGate] Model attempted ungrounded plain-text reply on mandatory/reasoning real-time query — forcing web_search tool call');
                  tauriApi.appendSystemLog('info', 'Forcing mandatory web_search tool call for real-time query.');
                  break;
                }
                continue;
              }

              const trimmed = delta.content.trim();
              if (trimmed) {
                recentTokens.push(trimmed);
                if (recentTokens.length > 60) recentTokens.splice(0, recentTokens.length - 50);
                // Only run detection after 200 chars to avoid false positives.
                // Markdown tables / separators are legitimately repetitive (| --- | --- |), so skip them too.
                const liveText = useChatStore.getState().streamingContent || '';
                const lastLine = liveText.slice(liveText.lastIndexOf('\n') + 1).trimStart();
                const inTable = lastLine.startsWith('|') || /^[-=*_]{3,}\s*$/.test(lastLine);
                if (totalChars > 200 && !inTable && !insideCodeFence() && detectRepetition()) {
                  console.warn('[Repetition] Loop detected — aborting stream');
                  tauriApi.appendSystemLog('warn', 'Repetition loop detected. Auto-aborting.');
                  repetitionAborted = true;
                  // Trim output back to remove the looped repetition
                  const current = useChatStore.getState().streamingContent;
                  if (current) {
                    let cleanOutput = current;
                    for (let p = 3; p <= 80; p++) {
                      const pattern = current.slice(-p);
                      if (pattern.length >= 3 && current.endsWith(pattern.repeat(3))) {
                        cleanOutput = current.slice(0, current.length - pattern.length * 2).trimEnd();
                        break;
                      }
                    }
                    if (cleanOutput === current) {
                      cleanOutput = current.slice(0, Math.max(50, current.length - 80)).trimEnd();
                    }

                    useChatStore.setState({
                      streamingContent: cleanOutput,
                    });
                  }
                  controller.abort();
                  break;
                }
              }

              // Real-time sentence speech streaming
              const liveTts = useSettingsStore.getState().settings.tts_enabled;
              if (liveTts) {
                speechQueue.feedToken(delta.content);
              } else {
                speechQueue.stop();
              }

              appendStreamToken(delta.content);
            }

            if (delta.tool_calls) {
              sawToolCallDelta = true;
              speechQueue.stop(); // Don't speak tool call JSON
              appendToolCallDelta(delta.tool_calls);
            }

            if (choice?.finish_reason) finishReason = choice.finish_reason;

            if (choice?.finish_reason === 'stop' || choice?.finish_reason === 'tool_calls' || choice?.finish_reason === 'length') {
              break;
            }
          }

          if (repetitionAborted) {
            const abortedMsg = finalizeStreamMessage(convId!);
            useChatStore.setState((state) => ({
              messages: state.messages.map((m) =>
                m.id === abortedMsg.id && m.content && m.content !== '[empty response]'
                  ? { ...m, content: `${m.content}\n\n> ⚠️ _Response stopped early: the model got stuck repeating itself. Try rephrasing, lowering Temperature, or raising Frequency Penalty in Params._` }
                  : m
              ),
            }));
            return;
          }

          // If `mustForceWebSearch` or `reasoningTriggeredSearch` buffered a text-based `<tool_call>` XML block, flush it so `parseTextToolCalls` can parse it
          if ((mustForceWebSearch || reasoningTriggeredSearch) && mandatoryPlainBuffer.includes('<tool_call>')) {
            appendStreamToken(mandatoryPlainBuffer);
          }

          const hadReasoning = !!useChatStore.getState().streamingReasoning;
          let finalMessage = finalizeStreamMessage(convId!);
          let hasToolCalls = Boolean(finalMessage.tool_calls && finalMessage.tool_calls.length > 0);

          // ── Fallback parser for text-based tool calls (Nemotron, Qwen, Mistral) ──
          if (!disableTools && !hasToolCalls && finalMessage.content && finalMessage.content.includes('<tool_call>')) {
            const { toolCalls: parsedCalls, cleanedContent } = parseTextToolCalls(finalMessage.content);
            if (parsedCalls.length > 0) {
              finalMessage = {
                ...finalMessage,
                tool_calls: parsedCalls,
                content: cleanedContent || undefined,
              };
              hasToolCalls = true;
              // Clean up in store so raw <tool_call> XML is never displayed in the chat bubble
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id
                    ? { ...m, content: cleanedContent || undefined, tool_calls: parsedCalls }
                    : m
                ),
              }));
            } else {
              // Strip orphaned tags so raw XML is not displayed
              const stripped = finalMessage.content.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim();
              finalMessage = { ...finalMessage, content: stripped || undefined };
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id ? { ...m, content: stripped || undefined } : m
                ),
              }));
            }
          }

          // ── Deterministic fallback: synthesize `web_search` if model skipped tool call on mandatory real-time query ──
          if ((mustForceWebSearch || reasoningTriggeredSearch) && !hasToolCalls && !controller.signal.aborted) {
            const cleanedQuery = buildContextualSearchQuery(userDisplayContent, priorWebSearchQueries);
            const syntheticCall: ToolCall = {
              id: `call_${generateId().slice(0, 8)}`,
              type: 'function',
              function: {
                name: 'web_search',
                arguments: JSON.stringify({ query: cleanedQuery }),
              },
            };
            speechQueue.stop();
            finalMessage = {
              ...finalMessage,
              content: undefined,
              reasoning: undefined,
              tool_calls: [syntheticCall],
            };
            hasToolCalls = true;
            useChatStore.setState((state) => ({
              messages: state.messages.map((m) =>
                m.id === finalMessage.id
                  ? { ...m, content: undefined, reasoning: undefined, tool_calls: [syntheticCall] }
                  : m
              ),
            }));
          }

          // ── Autonomous IDE Action Continuation & Multi-File Code Block Fallback (Agent Coder) ──
          if (
            !isFastMode &&
            projectPath &&
            !hasToolCalls &&
            !disableTools &&
            !isMaxDepth &&
            !controller.signal.aborted &&
            finalMessage.content
          ) {
            const rawContent = finalMessage.content;
            const isPlanOnlyRequest = /\b(?:deployment\s+plan(?:e)?|architecture\s+plan)\b/i.test(userDisplayContent) &&
              !/\b(?:start|create|build|launch|luch|run|open)\b/i.test(userDisplayContent);
            const isActionUserRequest =
              !isPlanOnlyRequest &&
              !/^(?:hi|hey|hello|yo|thanks|thank\s+you|what\s+is|who\s+is|explain\s+what)\b/i.test(userDisplayContent.trim()) &&
              /\b(?:create|build|scaffold|make|write|generate|implement|develop|launch|luch|start|run|open|serve|fix|continue|contine|proceed|go\s+ahead)\b/i.test(
                userDisplayContent
              );
            const hasUnfulfilledActionPromise =
              /\b(?:i\s+will\s+(?:now|start|create|generate|build|scaffold|write|run|launch|set\s+up|install|proceed|go\s+ahead|activate)|i'll\s+(?:now|start|create|generate|build|scaffold|write|run|launch|set\s+up|go\s+ahead|activate)|let\s+me\s+(?:now\s+)?(?:start|create|generate|build|scaffold|write|run|launch|set\s+up)|would\s+you\s+like\s+me\s+to\s+(?:build|create|start|scaffold|proceed)|if\s+you're\s+happy\s+with\s+the\s+defaults)\b/i.test(
                rawContent
              );

            const codeBlockRegex = /```([a-zA-Z0-9_-]+)?\s*\n([\s\S]+?)\n```/g;
            const codeBlocks: Array<{ lang: string; code: string }> = [];
            let cbMatch: RegExpExecArray | null;
            while ((cbMatch = codeBlockRegex.exec(rawContent)) !== null) {
              codeBlocks.push({ lang: (cbMatch[1] || '').toLowerCase(), code: cbMatch[2].trim() });
            }

            // 1. If the model stalled (announced a plan, asked permission, or claimed it will run a command)
            // without calling any tools, automatically nudge it to invoke the tools right now.
            if (
              autonomousNudges < 2 &&
              codeBlocks.length === 0 &&
              ((totalToolCalls === 0 && isActionUserRequest) || hasUnfulfilledActionPromise)
            ) {
              autonomousNudges++;
              speechQueue.stop();
              tauriApi.appendSystemLog(
                'info',
                `[AgentCoder] Model stopped without invoking tools (nudge ${autonomousNudges}/2) — auto-continuing to execute tools.`
              );
              // Remove premature stalling/question message so the agent proceeds directly to tool calls
              useChatStore.setState((state) => ({
                messages: state.messages.filter((m) => m.id !== finalMessage.id),
              }));
              clearStreamingContent();
              pendingAutonomousDirective =
                '[IDE AUTONOMOUS EXECUTION DIRECTIVE]: Do NOT stop after announcing a plan, do NOT ask clarifying questions, and do NOT claim a server is running without executing a tool. Immediately invoke the required tools NOW: call `write_to_file` to create the project files in the workspace directory, and call `run_terminal_command` or `spawn_background_process` to install dependencies and launch the local server (e.g. `python3 -m http.server 3000` or `npm start`).';
              await executeChatLoop(false, depth + 1, false);
              return;
            }

            // 2. Deterministic fallback: if the model dumped code blocks in chat instead of calling `write_to_file`,
            // convert the code blocks into `write_to_file` tool calls automatically.
            if ((isActionUserRequest || hasUnfulfilledActionPromise) && codeBlocks.length > 0) {
              const syntheticCalls: ToolCall[] = [];
              const usedPaths = new Set<string>();

              for (const block of codeBlocks) {
                if (['bash', 'sh', 'zsh', 'shell', 'console', 'powershell', 'cmd'].includes(block.lang)) {
                  continue;
                }
                let targetFile = '';
                // Check for a leading filename comment inside the code block (e.g. `// App.js`, `<!-- index.html -->`, `# server.py`)
                const firstLine = block.code.split('\n')[0]?.trim() || '';
                const commentFileMatch = firstLine.match(
                  /^(?:\/\/|#|\/\*+|<!--)\s*([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)\s*(?:\*+\/|-->)?$/
                );
                if (commentFileMatch) {
                  targetFile = commentFileMatch[1];
                }
                if (!targetFile) {
                  const saveAsMatch = rawContent.match(
                    /\b(?:save(?:\s+it|\s+this|\s+the\s+code|\s+the\s+file)?\s+as|call\s+it|name\s+it|file:)\s+[`"']?([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)[`"']?/i
                  );
                  if (saveAsMatch && !usedPaths.has(saveAsMatch[1])) {
                    targetFile = saveAsMatch[1];
                  }
                }
                if (!targetFile) {
                  if (block.lang === 'html' || block.code.includes('<!DOCTYPE html>') || block.code.includes('<html')) {
                    targetFile = 'index.html';
                  } else if (block.lang === 'css') {
                    targetFile = 'style.css';
                  } else if (block.lang === 'python' || block.lang === 'py' || (block.code.includes('import ') && block.code.includes('def '))) {
                    targetFile = 'main.py';
                  } else if (block.lang === 'json' && block.code.trim().startsWith('{') && block.code.includes('"name"')) {
                    targetFile = 'package.json';
                  } else if (block.lang === 'javascript' || block.lang === 'js' || block.lang === 'jsx') {
                    targetFile = block.code.includes('export default') && block.code.includes('React') ? 'src/App.js' : 'app.js';
                  } else if (block.lang === 'typescript' || block.lang === 'ts' || block.lang === 'tsx') {
                    targetFile = 'src/App.tsx';
                  }
                }

                if (targetFile && !usedPaths.has(targetFile)) {
                  usedPaths.add(targetFile);
                  syntheticCalls.push({
                    id: `call_${generateId().slice(0, 8)}`,
                    type: 'function',
                    function: {
                      name: 'write_to_file',
                      arguments: JSON.stringify({
                        path: targetFile,
                        content: block.code,
                      }),
                    },
                  });
                }
              }

              if (syntheticCalls.length > 0) {
                speechQueue.stop();
                finalMessage = {
                  ...finalMessage,
                  content: undefined,
                  reasoning: undefined,
                  tool_calls: syntheticCalls,
                };
                hasToolCalls = true;
                useChatStore.setState((state) => ({
                  messages: state.messages.map((m) =>
                    m.id === finalMessage.id
                      ? { ...m, content: undefined, reasoning: undefined, tool_calls: syntheticCalls }
                      : m
                  ),
                }));
              }
            }
          }

          // ── Empty content or truncated while thinking ──
          const isEmptyContent = !finalMessage.content
            || finalMessage.content === '[empty response]'
            || finalMessage.content.trim() === '';
          const noToolCalls = !finalMessage.tool_calls || finalMessage.tool_calls.length === 0;
          const wasTruncated = !controller.signal.aborted
            && (finishReason === 'length' || (hadReasoning && finishReason !== 'stop'));

          // If the model produced no visible answer and no new tool calls while tools were enabled,
          // retry once with tools disabled so it writes its final response directly in text.
          if (isEmptyContent && noToolCalls && !disableTools && !controller.signal.aborted) {
            const isDeepSingleTurnThinkExhaustion =
              depth === 0 && totalToolCalls === 0 && wasTruncated && (finalMessage.reasoning?.length || 0) > 2500;
            if (!isDeepSingleTurnThinkExhaustion) {
              console.warn('[Chat] Empty visible response with tools enabled — retrying with tools disabled to write final summary.');
              tauriApi.appendSystemLog('warn', 'Empty response from model — retrying with tools disabled to force text response.');
              useChatStore.setState((state) => ({
                messages: state.messages.filter((m) => m.id !== finalMessage.id),
              }));
              clearStreamingContent();
              await executeChatLoop(isInitialTurn, depth, true);
              return;
            }
          }

          if (isEmptyContent && noToolCalls && !controller.signal.aborted) {
            if (totalToolCalls > 0) {
              // Tools already ran in this turn — provide a clean completion summary rather than an error banner
              const fallbackSummary = '✅ Completed the requested actions in your project workspace.';
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id ? { ...m, content: fallbackSummary } : m
                ),
              }));
              return;
            }
            if (hadReasoning && wasTruncated) {
              tauriApi.appendSystemLog('warn', 'Model ran out of tokens while thinking (finish_reason=length). Raise Max Tokens / Context Length or turn off Think.');
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id
                    ? { ...m, content: '⚠️ **The model ran out of tokens while thinking**, so it never wrote a final answer. Raise **Max Tokens** / **Context Length** in the Params panel, turn off **Think**, or try a simpler request.' }
                    : m
                ),
              }));
              return;
            }
          }

          // ── Reply cut off by the token limit (not a thinking-only truncation) ──
          // Seamless multi-pass auto-continuation (up to 2 passes) so large mid-sentence cutoffs complete cleanly.
          if (finishReason === 'length' && !isEmptyContent && noToolCalls && !controller.signal.aborted) {
            let contFinishReason: string | null = 'length';
            let contPass = 0;
            const MAX_AUTO_CONT_PASSES = 2;

            while (contFinishReason === 'length' && contPass < MAX_AUTO_CONT_PASSES && !controller.signal.aborted) {
              contPass++;
              try {
                const contMessages = [
                  ...apiMessages,
                  { role: 'assistant', content: finalMessage.content ?? '' },
                  {
                    role: 'user',
                    content:
                      'Continue directly from the exact word or character where you left off. Do not repeat what you already wrote and do not add any preamble.',
                  },
                ];
                const fittedContMessages = trimHistoryToContext(contMessages, {
                  systemPrompt,
                  contextLength: effectiveSettings.context_length,
                  maxTokens: effectiveSettings.max_tokens || 4096,
                });
                let contText = '';
                for await (const contChunk of streamChat(effectiveSettings, fittedContMessages, controller.signal, [], true)) {
                  if (controller.signal.aborted) break;
                  const contChoice = contChunk?.choices?.[0];
                  const contDelta = contChoice?.delta?.content;
                  if (contDelta) {
                    contText += contDelta;
                    const liveTts = useSettingsStore.getState().settings.tts_enabled;
                    if (liveTts) speechQueue.feedToken(contDelta);
                    useChatStore.setState((state) => ({
                      messages: state.messages.map((m) =>
                        m.id === finalMessage.id ? { ...m, content: `${m.content ?? ''}${contDelta}` } : m
                      ),
                    }));
                  }
                  if (contChoice?.finish_reason) contFinishReason = contChoice.finish_reason;
                }
                if (contText) {
                  finalMessage = { ...finalMessage, content: `${finalMessage.content ?? ''}${contText}` };
                }
              } catch (contErr) {
                console.warn('[Chat] Auto-continue after finish_reason=length failed:', contErr);
                break;
              }
            }

            if (contFinishReason === 'length' && !controller.signal.aborted) {
              tauriApi.appendSystemLog('warn', 'Reply truncated: finish_reason=length after auto-continuation passes.');
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id
                    ? { ...m, content: `${m.content ?? ''}\n\n> ⚠️ _Reply reached maximum continuous token capacity. Ask me to continue to proceed._` }
                    : m
                ),
              }));
            }
          }

          const toolBudgetExhausted = totalToolCalls >= MAX_TOTAL_TOOLS;

          if (hasToolCalls && !isMaxDepth && !toolBudgetExhausted) {
            setChatStatus('calling-tool');

            let executedAnyNewTool = false;
            let encounteredDuplicate = false;

            // Allow up to 10 tool calls per turn in Agent Coder so multi-file project scaffolding executes in one batch
            const maxToolsPerTurn = isFastMode ? 2 : 10;
            const toolsToExecute = finalMessage.tool_calls!.slice(0, maxToolsPerTurn);
            if (finalMessage.tool_calls!.length > maxToolsPerTurn) {
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id ? { ...m, tool_calls: toolsToExecute } : m
                ),
              }));
            }

            for (const tc of toolsToExecute) {
              if (controller.signal.aborted) break;
              if (tc.type !== 'function') continue;

              // Hard cap: if we've already run MAX_TOTAL_TOOLS tool calls this turn, stop
              if (totalToolCalls >= MAX_TOTAL_TOOLS) {
                tauriApi.appendSystemLog('warn', `Tool budget exhausted (${MAX_TOTAL_TOOLS} calls). Forcing final answer.`);
                addMessage({
                  id: generateId(),
                  conversation_id: convId!,
                  role: 'tool',
                  content: '[NOTICE]: Maximum tool calls reached for this turn. Stop calling tools and write your final answer now using whatever information you already have.',
                  tool_call_id: tc.id,
                  created_at: Date.now(),
                });
                encounteredDuplicate = true;
                break;
              }

              const toolName = tc.function?.name ?? '';
              let toolArgs: Record<string, unknown> = {};
              try {
                toolArgs = typeof tc.function?.arguments === 'string'
                  ? JSON.parse(tc.function.arguments)
                  : (tc.function?.arguments || {});
              } catch {
                toolArgs = {};
              }
              const normalizedArgs = JSON.stringify(toolArgs, Object.keys(toolArgs).sort());
              const toolKey = `${toolName}::${normalizedArgs}`;

              // Cross-depth dedup: skip if this exact call already ran this turn
              if (calledToolKeys.has(toolKey)) {
                totalToolCalls++;
                encounteredDuplicate = true;
                console.log(`[Dedup] Blocked repeated tool call: ${toolKey}`);
                tauriApi.appendSystemLog('warn', `Duplicate blocked: ${toolName}. Forcing final response.`);
                addMessage({
                  id: generateId(),
                  conversation_id: convId!,
                  role: 'tool',
                  content: `[NOTICE]: "${toolName}" with these exact arguments was already executed. You already have its result. Stop calling tools and write your final response to the user now.`,
                  tool_call_id: tc.id,
                  created_at: Date.now(),
                });
                continue;
              }
              calledToolKeys.add(toolKey);

              // Per-file read throttling to prevent infinite reading loops
              if (toolName === 'read_file_range' || toolName === 'read_local_file') {
                const rawPath = String(toolArgs?.path || '').trim();
                if (rawPath) {
                  const normPath = rawPath.toLowerCase();
                  const count = fileReadCounts.get(normPath) || 0;
                  if (count >= 2) {
                    const fileName = rawPath.split(/[/\\]/).pop() || rawPath;
                    console.log(`[Throttling] Blocked repeated reads of ${fileName} (${count} prior reads)`);
                    tauriApi.appendSystemLog('warn', `Throttling repeated reads of ${fileName} (${count} prior reads)`);
                    totalToolCalls++;
                    encounteredDuplicate = true;
                    addMessage({
                      id: generateId(),
                      conversation_id: convId!,
                      role: 'tool',
                      content: `[NOTICE]: "${fileName}" has already been read in full (${count} times). You already have its entire contents in your context history above. DO NOT re-read this file. Synthesize what you have learned and write your response to the user now.`,
                      tool_call_id: tc.id,
                      created_at: Date.now(),
                    });
                    continue;
                  }
                  fileReadCounts.set(normPath, count + 1);
                }
              }

              totalToolCalls++;
              executedAnyNewTool = true;

              tauriApi.appendSystemLog('info', `Tool Call: ${toolName}(${tc.function?.arguments})`);

              let result: string;
              try {
                result = await executeTool(toolName, toolArgs, tc.id);
                consecutiveErrors = 0; // reset on success
              } catch (e) {
                result = `Error running ${toolName}: ${String(e)}`;
                tauriApi.appendSystemLog('error', `Tool Error [${toolName}]: ${String(e)}`);
                consecutiveErrors++;
              }

              // If 2 errors in a row (e.g. repeated no-results searches), tell the model to stop
              if (consecutiveErrors >= 2) {
                result += '\n\n[NOTICE]: Multiple searches have failed. Stop searching and answer the user directly based on what you already know, or tell them the information could not be found.';
                consecutiveErrors = 0;
              }

              tauriApi.appendSystemLog('info', `Tool Result [${toolName}]: ${result.length > 200 ? result.slice(0, 200) + '...' : result}`);

              addMessage({
                id: generateId(),
                conversation_id: convId!,
                role: 'tool',
                content: result,
                tool_call_id: tc.id,
                created_at: Date.now(),
              });

              // If the model invoked `end_call`, finalize the farewell message and stop the session immediately
              if (toolName === 'end_call') {
                const farewellText = finalMessage.content?.trim() || result;
                useChatStore.setState((state) => ({
                  messages: state.messages.map((m) =>
                    m.id === finalMessage.id ? { ...m, content: farewellText } : m
                  ),
                }));
                const finalSettings = useSettingsStore.getState().settings;
                if (finalSettings.tts_enabled && !finalMessage.content?.trim()) {
                  speechQueue.feedToken(farewellText);
                  speechQueue.flush();
                } else if (finalSettings.tts_enabled) {
                  speechQueue.flush();
                }
                return;
              }
            }

            if (controller.signal.aborted) return;
            setChatStatus('thinking');
            clearStreamingContent();

            // Loop breaker: if no new tools were executed (all were duplicates/throttled)
            // or if tool budget is exhausted, immediately disable tools on the next iteration so the
            // model is forced to output its final answer rather than looping.
            const forceDisableTools = (!executedAnyNewTool && encounteredDuplicate) || (totalToolCalls >= MAX_TOTAL_TOOLS);

            try {
              await executeChatLoop(false, depth + 1, forceDisableTools);
            } catch (err: unknown) {
              console.error('[Stream error on turn 2]:', err);
              addMessage({
                id: generateId(),
                conversation_id: convId!,
                role: 'assistant',
                content: formatChatErrorMessage(err, activeModel),
                created_at: Date.now(),
              });
            }
            return; // Don't run TTS on intermediate steps
          } else if (hasToolCalls && (isMaxDepth || toolBudgetExhausted)) {
            // Model tried to call tools but budget is exhausted — inject a final-answer notice
            // and add synthetic results for each orphaned tool call so the sequence stays valid
            for (const tc of finalMessage.tool_calls!) {
              if (tc.type !== 'function') continue;
              addMessage({
                id: generateId(),
                conversation_id: convId!,
                role: 'tool',
                content: '[NOTICE]: Tool call limit reached. Write your final answer now based on information already gathered.',
                tool_call_id: tc.id,
                created_at: Date.now(),
              });
            }
            if (controller.signal.aborted) return;
            setChatStatus('thinking');
            await executeChatLoop(false, depth + 1, true); // Force final answer without tools
            return;
          }

          // ── Deterministic post-stream compliance for web_search responses ──
          // Guarantee that every turn utilizing `web_search` includes the exact Current Date & Time
          // ("As of ...") and clickable Markdown source links (`[Source Title](url)`), even if a smaller
          // local LLM omits them during final synthesis.
          if (
            !hasToolCalls &&
            webSearchSourcesThisTurn.length > 0 &&
            finalMessage.content &&
            finalMessage.content !== '[empty response]' &&
            !controller.signal.aborted
          ) {
            let updatedContent = finalMessage.content;
            const hasTimestamp = /\bAs of\b/i.test(updatedContent) || updatedContent.includes(dateStr);
            const hasMarkdownSourceLinks = /\[[^\]]+\]\(https?:\/\/[^\s)]+\)/.test(updatedContent);

            if (!hasTimestamp) {
              updatedContent = `*As of ${dateStr} at ${timeStr}:*\n\n${updatedContent}`;
            }
            if (!hasMarkdownSourceLinks) {
              const sourceLines = webSearchSourcesThisTurn
                .slice(0, 4)
                .map((s) => `- [${s.title.replace(/[\[\]]/g, '')}](${s.url})`)
                .join('\n');
              updatedContent = `${updatedContent.trimEnd()}\n\n### Sources\n${sourceLines}`;
            }

            if (updatedContent !== finalMessage.content) {
              finalMessage = { ...finalMessage, content: updatedContent };
              useChatStore.setState((state) => ({
                messages: state.messages.map((m) =>
                  m.id === finalMessage.id ? { ...m, content: updatedContent } : m
                ),
              }));
            }
          }

          // ── Final response: Flush speechQueue if TTS enabled ──
          const finalSettings = useSettingsStore.getState().settings;
          if (finalSettings.tts_enabled && !hasToolCalls) {
            speechQueue.flush();
          } else if (!hasToolCalls && finalSettings.continuous_voice) {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('speech-playback-complete'));
            }
          }
        };

        // ── Self-heal legacy attachment messages in this conversation that lacked persisted api_content ──
        try {
          const convMsgs = useChatStore.getState().messages.filter((m) => m.conversation_id === convId);
          for (const msg of convMsgs) {
            if (msg.role === 'user' && !msg.api_content && typeof msg.content === 'string' && msg.content.includes('📎 Attached:')) {
              const match = msg.content.match(/📎 Attached:\s*([^\n]+)/);
              if (match && match[1]) {
                const fileNames = match[1].split(',').map((s) => s.trim()).filter(Boolean);
                let recoveredContext = '';
                for (const fileName of fileNames) {
                  const found = await tauriApi.searchFiles(fileName);
                  if (found && found.length > 0) {
                    const parsed = await tauriApi.parseLocalFile(found[0].path);
                    if (parsed) {
                      const clipped = parsed.length > 45000 ? parsed.slice(0, 45000) + '\n[...truncated...]' : parsed;
                      recoveredContext += `\n--- File: ${fileName} ---\n${clipped}\n---\n`;
                    }
                  }
                }
                if (recoveredContext) {
                  const userBody = msg.content.replace(/^📎 Attached:\s*[^\n]+\s*/, '').trim() || 'Please analyze the attached file(s).';
                  const healedApiContent = `I have attached the following files for reference:${recoveredContext}\nUser Question/Message: ${userBody}`;
                  useChatStore.setState((state) => ({
                    messages: state.messages.map((m) =>
                      m.id === msg.id ? { ...m, api_content: healedApiContent } : m
                    ),
                  }));
                }
              }
            }
          }
        } catch (healErr) {
          console.warn('[Chat] Could not self-heal legacy attachment message:', healErr);
        }

        await executeChatLoop(true, 0);
        updateConversation(convId, { updated_at: Date.now() });

      } catch (error: unknown) {
        const isAbort = error instanceof Error &&
          (error.name === 'AbortError' || error.message === 'Aborted');

        if (isAbort) {
          // Finalize any partial streamed content
          const partial = useChatStore.getState().streamingContent;
          if (partial) finalizeStreamMessage(convId!);
          clearStreamingContent();
        } else {
          console.error('Chat error:', error);
          addMessage({
            id: generateId(),
            conversation_id: convId!,
            role: 'assistant',
            content: formatChatErrorMessage(error, activeModel),
            created_at: Date.now(),
          });
          clearStreamingContent();
          const activeSettings = useSettingsStore.getState().settings;
          if (typeof window !== 'undefined' && activeSettings.continuous_voice) {
            window.dispatchEvent(new CustomEvent('speech-playback-complete'));
          }
        }
      } finally {
        setIsStreaming(false);
        setChatStatus('idle');
        setAbortController(null);
      }
    },
    [
      isStreaming,
      settings,
      activeConversationId,
      addMessage,
      appendStreamToken,
      appendReasoningToken,
      appendToolCallDelta,
      finalizeStreamMessage,
      clearStreamingContent,
      setIsStreaming,
      setChatStatus,
      setAbortController,
      updateConversation,
    ]
  );

  /**
   * Public entry point. Serializes sends with a synchronous module-level lock (React state
   * closures are stale between renders, so `isStreaming` alone lets two near-simultaneous voice
   * transcripts start two parallel streams) and drops identical re-sends fired back-to-back.
   */
  const sendMessage = useCallback(
    async (content: string, options?: { forceInterrupt?: boolean }) => {
      const text = (content ?? '').trim();
      if (!text) return;

      const forceInterrupt = Boolean(options?.forceInterrupt);
      if (forceInterrupt) {
        // Hands-Free barge-in: abort any in-flight stream & speech so the interrupting
        // utterance takes over immediately like a real human conversation.
        if (useChatStore.getState().isStreaming || sendInFlight) {
          useChatStore.getState().stopStreaming();
          // Wait briefly for the aborted stream's finally block to clear sendInFlight
          for (let i = 0; i < 20 && sendInFlight; i++) {
            await new Promise((r) => setTimeout(r, 20));
          }
          sendInFlight = false;
        }
      }

      const now = Date.now();
      if (sendInFlight || useChatStore.getState().isStreaming || useChatStore.getState().isCompacting) {
        console.warn('[Chat] Ignored send: a response or compaction is already in progress.');
        return;
      }
      if (!forceInterrupt && text === lastSentText && now - lastSentAt < DUPLICATE_SEND_WINDOW_MS) {
        console.warn('[Chat] Ignored duplicate send of identical text.');
        return;
      }

      sendInFlight = true;
      lastSentText = text;
      lastSentAt = now;
      try {
        await sendMessageUnsafe(content);
      } finally {
        sendInFlight = false;
        lastSentAt = Date.now();
      }
    },
    [sendMessageUnsafe]
  );

  const compactConversation = useCallback(
    async (customConvId?: string): Promise<boolean> => {
      const store = useChatStore.getState();
      if (store.isStreaming || store.isCompacting) {
        console.warn('[Compact] Cannot compact while a stream or compaction is in progress.');
        return false;
      }

      const targetConvId = customConvId || store.activeConversationId;
      if (!targetConvId) return false;

      const allConvMsgs = store.messages.filter((m) => m.conversation_id === targetConvId);
      if (allConvMsgs.length < 2) {
        console.warn('[Compact] Conversation has fewer than 2 messages. Nothing to compact.');
        return false;
      }

      const currentSettings = useSettingsStore.getState().settings;
      const mode = store.chatMode || 'fast';
      const activeModel =
        mode === 'fast'
          ? (currentSettings.fast_chat_model_id || currentSettings.model_id)
          : (currentSettings.agent_coder_model_id || currentSettings.model_id);

      if (!activeModel) {
        console.error('[Compact] No active model selected to perform compaction.');
        return false;
      }

      store.setIsCompacting(true);
      store.setChatStatus('thinking');

      try {
        // 1. Separate pinned attachments so file/image context is never lost
        const pinnedAttachments = allConvMsgs.filter(isAttachmentMessage);
        const cleanedMsgs = sanitizeHistory(allConvMsgs);

        if (cleanedMsgs.length < 2) {
          console.warn('[Compact] Cleaned history has fewer than 2 messages.');
          return false;
        }

        // 2. Format dialogue into concise transcript
        const transcript = cleanedMsgs
          .map((m) => {
            const roleLabel =
              m.role === 'user'
                ? 'User'
                : m.role === 'assistant'
                ? 'Assistant'
                : m.role === 'tool'
                ? 'Tool Result'
                : 'System';

            const rawContent = (m as any).content;
            let text = '';
            if (typeof rawContent === 'string') {
              text = rawContent;
            } else if (Array.isArray(rawContent)) {
              text = rawContent
                .map((c: any) =>
                  c?.type === 'text' ? c.text : c?.type === 'image_url' ? '[Image Attachment]' : ''
                )
                .join(' ');
            } else if (m.api_content) {
              text =
                typeof m.api_content === 'string'
                  ? m.api_content
                  : JSON.stringify(m.api_content);
            }

            if (text.includes('### ⚠️ Provider Error') || text === '[empty response]') {
              return '';
            }

            if (m.tool_calls && m.tool_calls.length > 0) {
              const toolNames = m.tool_calls
                .map((tc) => tc.function?.name)
                .filter(Boolean)
                .join(', ');
              text += `\n[Tools executed: ${toolNames}]`;
            }

            return `${roleLabel}: ${text.trim()}`;
          })
          .filter(Boolean)
          .join('\n\n');

        const systemPrompt = `You are an expert conversation summarizer and state synthesizer.
Your task is to distill the conversation history into a structured, high-density Memory Ledger that preserves all critical context, user directives, facts, decisions, and continuity.

Produce a concise yet comprehensive summary in Markdown using this exact structure:

### 📌 Core Directives & User Preferences
- Explicit user instructions, rules, constraints, formatting preferences, or behavioral directives.

### 🧠 Key Knowledge & Established Facts
- Concrete answers, verified information, code architectures, formulas, or data points discussed.

### 📝 Progress & History
- Completed tasks, decisions made, topics covered, test/quiz results or scores (if applicable).

### 🎯 Current State & Active Focus
- What the user is currently working on, the immediate next step or unresolved question.

Guidelines:
- Be objective, dense, and precise.
- Do NOT invent facts or details not present in the dialogue.
- Keep critical code snippets, file paths, or technical specifications intact if they are reference items.`;

        const compactionMessages = [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: `Here is the conversation history to compact:\n\n${transcript}\n\nSynthesize this into the structured Memory Ledger now.`,
          },
        ];

        const controller = new AbortController();
        const effectiveSettings = {
          ...currentSettings,
          model_id: activeModel,
          think_enabled: false,
          max_tokens: 4096,
        };

        let summary = '';
        for await (const chunk of streamChat(effectiveSettings, compactionMessages, controller.signal, [], true)) {
          const delta = chunk?.choices?.[0]?.delta?.content;
          if (delta) summary += delta;
        }

        const trimmedSummary = summary.trim();
        if (!trimmedSummary) {
          throw new Error('Received empty summary from model');
        }

        // 3. Compute token savings
        const beforeTokens = allConvMsgs.reduce(
          (acc, m) => acc + estimateTokenCount(m.api_content || m.content) + 12,
          0
        );
        const afterTokens = estimateTokenCount(trimmedSummary);
        const tokensSaved = Math.max(0, beforeTokens - afterTokens);

        // 4. Construct compacted milestone message
        const compactedMessage: Message = {
          id: generateId(),
          conversation_id: targetConvId,
          role: 'assistant',
          content: `🗜️ **Conversation Compacted**\n*Memory ledger created • Saved ~${formatCompactTokens(tokensSaved)} tokens*\n\n${trimmedSummary}`,
          created_at: Date.now(),
        };

        // 5. Update messages: pinned attachments + compacted assistant message
        const otherMsgs = useChatStore.getState().messages.filter((m) => m.conversation_id !== targetConvId);
        const newConvMsgs = [...pinnedAttachments, compactedMessage];

        useChatStore.getState().setMessages([...otherMsgs, ...newConvMsgs]);
        useChatStore.getState().updateConversation(targetConvId, { updated_at: Date.now() });

        console.log(
          `[Compact] Successfully compacted ${allConvMsgs.length} messages into memory ledger. Saved ~${tokensSaved} tokens.`
        );
        return true;
      } catch (err) {
        console.error('[Compact] Failed to compact conversation:', err);
        return false;
      } finally {
        useChatStore.getState().setIsCompacting(false);
        useChatStore.getState().setChatStatus('idle');
      }
    },
    []
  );

  const handleStopStreaming = useCallback(() => {
    speechQueue.stop();
    stopStreaming();
  }, [stopStreaming]);

  return {
    messages: messages.filter(m => m.conversation_id === activeConversationId),
    isStreaming,
    isCompacting,
    streamingContent,
    streamingReasoning,
    chatStatus,
    sendMessage,
    compactConversation,
    stopStreaming: handleStopStreaming,
  };
}
