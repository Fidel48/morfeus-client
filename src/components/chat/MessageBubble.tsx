import React from 'react';
import { motion } from 'framer-motion';
import { Message } from '@/types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { cn } from '@/lib/utils';
import { Bot, User, Wrench, Globe, FileText, Search, Folder, Video, Terminal, Copy, Volume2, VolumeX, Sparkles, ChevronDown, X, ZoomIn, PhoneOff, FileCode } from 'lucide-react';
import { useSettingsStore } from '@/stores/settingsStore';
import { useVoiceStore } from '@/stores/voiceStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { tauriApi } from '@/lib/tauri';
import { interruptAiSpeech, speechQueue } from '@/lib/kokoroTts';

interface ParsedUserContent {
  images: { alt: string; url: string }[];
  text: string;
}

export function parseUserMessageContent(content?: string): ParsedUserContent {
  if (!content) return { images: [], text: '' };

  const images: { alt: string; url: string }[] = [];

  // Match markdown images: ![alt](url)
  // url can be data:image/..., blob:..., http://, https://
  const imgRegex = /!\[([^\]]*)\]\((data:image\/[^;]+;base64,[A-Za-z0-9+/=]+|blob:[^)]+|https?:\/\/[^)]+)\)/g;

  let text = content;
  let match: RegExpExecArray | null;

  while ((match = imgRegex.exec(content)) !== null) {
    images.push({
      alt: match[1] || 'Attached image',
      url: match[2],
    });
  }

  // Remove the image markdown tags from text
  text = text.replace(imgRegex, '').trim();

  // Also check for raw data:image/... that may not have markdown formatting
  if (images.length === 0 && text.includes('data:image/')) {
    const rawDataRegex = /(data:image\/[^;]+;base64,[A-Za-z0-9+/=]+)/g;
    let rawMatch: RegExpExecArray | null;
    while ((rawMatch = rawDataRegex.exec(content)) !== null) {
      images.push({ alt: 'Attached image', url: rawMatch[1] });
    }
    text = text.replace(rawDataRegex, '').trim();
  }

  // Clean up any empty attachment header left behind
  text = text.replace(/^📎 Attached:\s*(\n+|$)/i, '').trim();

  return { images, text };
}

const ReasoningBlock: React.FC<{ reasoning: string; isLive?: boolean }> = ({ reasoning, isLive }) => {
  const [isOpen, setIsOpen] = React.useState(Boolean(isLive));

  React.useEffect(() => {
    if (isLive) {
      setIsOpen(true);
    }
  }, [isLive]);

  return (
    <div className="mb-2.5 rounded-xl bg-violet-950/20 border border-violet-500/20 overflow-hidden text-xs">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-violet-300/90 hover:text-violet-200 hover:bg-violet-500/10 transition-colors select-none text-left"
      >
        <Sparkles size={12} className={cn("text-violet-400 flex-shrink-0", isLive && "animate-spin")} style={{ animationDuration: '3s' }} />
        <span className="font-medium font-sans text-xs">{isLive ? "Thinking…" : "Thought process"}</span>
        <ChevronDown size={12} className={cn("ml-auto transition-transform duration-200 text-zinc-400", isOpen && "rotate-180")} />
      </button>

      {isOpen && (
        <div className="px-3 pb-2.5 pt-1 border-t border-violet-500/10 font-mono text-[11px] text-zinc-400 whitespace-pre-wrap leading-relaxed max-h-52 overflow-y-auto select-text">
          {reasoning}
        </div>
      )}
    </div>
  );
};

interface MessageBubbleProps {
  message: Message;
  index: number;
}

export const MessageBubble: React.FC<MessageBubbleProps> = ({ message, index }) => {
  const { settings } = useSettingsStore();
  const [lightboxImage, setLightboxImage] = React.useState<string | null>(null);
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';

  const parsedUser = React.useMemo(() => {
    if (!isUser) return { images: [], text: message.content || '' };
    return parseUserMessageContent(message.content);
  }, [isUser, message.content]);

  const isSpeaking = useVoiceStore((s) => s.isSpeaking);

  const handleToggleSpeech = () => {
    if (isSpeaking) {
      interruptAiSpeech(false);
    } else {
      const clean = (message.content || '')
        .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
        .trim();
      if (!clean) return;
      speechQueue.reset();
      const currentSettings = useSettingsStore.getState().settings;
      speechQueue.setVoice(currentSettings.tts_voice || 'af_heart');
      speechQueue.setRate(currentSettings.tts_rate || 1.0);
      speechQueue.push(clean);
      speechQueue.flush();
    }
  };

  // Hide non-visual tool result messages from the chat timeline, but render visual image outputs (e.g. FreeCAD 3D rendering)
  if (message.role === 'tool') {
    if (typeof message.content === 'string' && message.content.includes('data:image/')) {
      return (
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          className="flex gap-3 w-full max-w-3xl ml-11 my-1"
        >
          <div className="flex flex-col gap-2 p-3.5 rounded-2xl bg-zinc-900/90 border border-violet-500/30 max-w-xl shadow-lg">
            <div className="flex items-center gap-2 text-xs text-violet-300 font-mono font-medium">
              <Wrench size={13} className="text-violet-400" />
              <span>Tool Visual Output</span>
            </div>
            <MarkdownRenderer content={message.content} />
          </div>
        </motion.div>
      );
    }
    return null;
  }

  // Always display user-facing tool calls (like web_search or file edits) so clients see live IDE progress
  const hasAlwaysVisibleTool = message.tool_calls?.some(tc => 
    tc.function?.name === 'web_search' || 
    tc.function?.name === 'read_webpage' || 
    tc.function?.name === 'read_youtube_video' ||
    tc.function?.name === 'read_local_file' ||
    tc.function?.name === 'read_file' ||
    tc.function?.name === 'write_to_file' ||
    tc.function?.name === 'replace_in_file' ||
    tc.function?.name === 'run_terminal_command' ||
    tc.function?.name === 'spawn_background_process' ||
    tc.function?.name === 'end_call'
  );

  // If debug mode is OFF and this is a tool-call-only message, hide internal tools but ALWAYS show web_search
  const isToolCallOnly = message.tool_calls && message.tool_calls.length > 0 && !message.content?.trim();
  if (!settings.debug_mode && isToolCallOnly && !hasAlwaysVisibleTool) {
    return null;
  }

  const isCompactedLedger = !isUser && typeof message.content === 'string' && message.content.startsWith('🗜️ **Conversation Compacted**');

  return (
    <>
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, delay: Math.min(index * 0.02, 0.1) }}
        className={cn(
          'flex gap-3 w-full max-w-3xl group',
          isUser ? 'flex-row-reverse ml-auto' : 'flex-row'
        )}
      >
        {/* Avatar */}
        <div
          className={cn(
            'flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center mt-1',
            isUser
              ? 'bg-violet-600 text-white'
              : isCompactedLedger
              ? 'bg-violet-950/80 border border-violet-500/40 text-violet-300'
              : 'bg-zinc-800 border border-white/10 text-zinc-400'
          )}
        >
          {isUser ? <User size={14} /> : isCompactedLedger ? <Sparkles size={14} className="text-violet-300" /> : <Bot size={14} />}
        </div>

        {/* Content */}
        <div
          className={cn(
            'flex-1 min-w-0',
            isUser ? 'items-end' : 'items-start',
            'flex flex-col'
          )}
        >
          <div
            className={cn(
              'px-4 py-3 rounded-2xl text-sm leading-relaxed break-words min-w-0 overflow-hidden',
              isUser
                ? 'bg-violet-600 text-white rounded-tr-sm max-w-[85%] self-end'
                : isCompactedLedger
                ? 'bg-zinc-900/90 border border-violet-500/30 shadow-lg shadow-violet-950/20 text-zinc-100 rounded-tl-sm w-full'
                : 'bg-zinc-900/60 border border-white/8 text-zinc-100 rounded-tl-sm w-full'
            )}
          >
            {isUser ? (
              <div className="flex flex-col gap-2.5">
                {parsedUser.images.length > 0 && (
                  <div className={cn("flex flex-wrap gap-2", parsedUser.images.length === 1 ? "max-w-md" : "max-w-lg")}>
                    {parsedUser.images.map((img, idx) => (
                      <div
                        key={idx}
                        onClick={() => setLightboxImage(img.url)}
                        className="relative group rounded-xl overflow-hidden bg-black/40 border border-white/15 cursor-pointer hover:border-violet-300/80 transition-all shadow-md"
                        title="Click to enlarge"
                      >
                        <img
                          src={img.url}
                          alt={img.alt}
                          className="max-h-60 max-w-full rounded-xl object-contain hover:scale-[1.01] transition-transform"
                          loading="lazy"
                        />
                        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100">
                          <span className="text-[11px] font-medium bg-black/60 text-white px-2 py-1 rounded-md backdrop-blur-sm flex items-center gap-1">
                            <ZoomIn size={12} />
                            Enlarge
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {parsedUser.text && (
                  <p className="whitespace-pre-wrap break-words">{parsedUser.text}</p>
                )}
              </div>
            ) : (
            <div className="flex flex-col gap-2">
              {message.reasoning && (
                <ReasoningBlock reasoning={message.reasoning} isLive={false} />
              )}
              {message.tool_calls && message.tool_calls.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {message.content && <MarkdownRenderer content={message.content} />}
                  {message.tool_calls.map((tc, idx) => {
                    const toolName = tc.function?.name;
                    const rawArgs: unknown = tc.function?.arguments;
                    const argsText =
                      typeof rawArgs === 'string' ? rawArgs : rawArgs == null ? '' : (() => { try { return JSON.stringify(rawArgs); } catch { return ''; } })();
                    let text = `Tool: ${toolName || 'unknown'}`;
                    let Icon = Wrench;
                    
                    if (toolName === 'web_search' || toolName === 'read_webpage') {
                      let queryDisplay = '';
                      try {
                        const parsed = JSON.parse(argsText || '{}');
                        const q = parsed?.query || parsed?.url || '';
                        queryDisplay = typeof q === 'string' ? q : JSON.stringify(q);
                      } catch {
                        queryDisplay = argsText;
                      }

                      return (
                        <div key={idx} className="flex items-center gap-2.5 text-xs text-violet-300 bg-violet-950/50 border border-violet-500/30 px-3.5 py-1.5 rounded-full w-fit shadow-md shadow-violet-950/30 animate-pulse">
                          <Globe size={13} className="text-violet-400 animate-spin" style={{ animationDuration: '3s' }} />
                          <span className="font-mono text-[11px] font-semibold text-violet-200">Web Search</span>
                          {queryDisplay && (
                            <span className="text-[10px] text-zinc-400 max-w-xs truncate border-l border-violet-500/30 pl-2 font-mono">
                              {queryDisplay}
                            </span>
                          )}
                        </div>
                      );
                    }

                    if (toolName === 'end_call') {
                      return (
                        <div key={idx} className="flex items-center gap-2 text-xs text-rose-300 bg-rose-950/40 border border-rose-500/30 px-3.5 py-1.5 rounded-full w-fit shadow-sm">
                          <PhoneOff size={12} className="text-rose-400" />
                          <span className="font-mono text-[11px] font-semibold text-rose-200">Session Ended</span>
                        </div>
                      );
                    }

                    // Antigravity-style Interactive File Action Pill for write_to_file / replace_in_file
                    if (toolName === 'write_to_file' || toolName === 'replace_in_file') {
                      let rawPath = '';
                      try {
                        const parsed = JSON.parse(argsText || '{}');
                        rawPath = parsed?.path || parsed?.file_path || '';
                      } catch {}
                      const fileName = rawPath ? rawPath.split(/[/\\]/).pop() || rawPath : 'file';
                      const isEdit = toolName === 'replace_in_file';
                      const handleOpenInEditor = () => {
                        if (!rawPath) return;
                        const proj = useProjectStore.getState().activeProjectPath;
                        const fullPath =
                          proj && !/^([a-zA-Z]:[\\/]|[\\/]|~)/.test(rawPath)
                            ? `${proj.replace(/[\\/]+$/, '')}/${rawPath.replace(/^\.[\\/]/, '')}`
                            : rawPath;
                        useCanvasStore.getState().openFileFromDisk(fullPath);
                      };
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={handleOpenInEditor}
                          className="flex items-center gap-2 text-xs text-emerald-300 bg-emerald-950/40 hover:bg-emerald-900/50 border border-emerald-500/30 px-3 py-1.5 rounded-xl w-fit shadow-sm transition-colors cursor-pointer group/file"
                          title={`Click to open ${rawPath || fileName} in Center Editor`}
                        >
                          <FileCode size={13} className="text-emerald-400 flex-shrink-0" />
                          <span className="font-mono text-[11px] font-semibold text-emerald-200">
                            {isEdit ? 'Edited' : 'Wrote'} {fileName}
                          </span>
                          <span className="text-[10px] text-emerald-400/80 group-hover/file:text-emerald-200 border-l border-emerald-500/30 pl-2 font-sans">
                            Open in Editor →
                          </span>
                        </button>
                      );
                    }

                    // Antigravity-style Clean Terminal Action Pill
                    if (toolName === 'run_terminal_command' || toolName === 'spawn_background_process') {
                      let cmdText = '';
                      try {
                        const parsed = JSON.parse(argsText || '{}');
                        cmdText = String(parsed?.command || '').trim();
                      } catch {
                        cmdText = argsText;
                      }
                      const portMatch = cmdText.match(/\b(\d{4})\b/);
                      return (
                        <div key={idx} className="flex items-center gap-2 text-xs text-amber-200 bg-zinc-900/90 border border-white/10 px-3 py-1.5 rounded-xl w-fit shadow-sm">
                          <Terminal size={12} className="text-amber-400 flex-shrink-0" />
                          <span className="font-mono text-[11px] text-zinc-200 max-w-xs truncate" title={cmdText}>
                            $ {cmdText || toolName}
                          </span>
                          {portMatch && (
                            <button
                              type="button"
                              onClick={() =>
                                useCanvasStore.getState().setShowPreview(true, `http://localhost:${portMatch[1]}`)
                              }
                              className="text-[10px] text-sky-300 hover:text-sky-200 border-l border-white/10 pl-2 font-sans flex items-center gap-1"
                            >
                              <Globe size={10} />
                              <span>Preview :{portMatch[1]}</span>
                            </button>
                          )}
                        </div>
                      );
                    }

                    if (toolName === 'read_youtube_video') {
                      text = 'Read YouTube Video';
                      Icon = Video;
                    } else if (toolName === 'search_files') {
                      text = 'Search Files';
                      Icon = Search;
                    } else if (toolName === 'list_directory' || toolName === 'get_special_dirs') {
                      text = 'Browse Directory';
                      Icon = Folder;
                    } else if (toolName === 'read_local_file' || toolName === 'read_file') {
                      text = 'Read Local File';
                      Icon = FileText;
                    } else if (toolName?.startsWith('lsp_')) {
                      text = `LSP: ${toolName.replace('lsp_', '')}`;
                      Icon = Terminal;
                    } else if (toolName?.startsWith('mcp')) {
                      text = `MCP: ${toolName}`;
                      Icon = Wrench;
                    }

                    return (
                      <div key={idx} className="flex items-center gap-2 text-xs text-violet-300 bg-violet-950/40 px-3 py-1.5 rounded-full border border-violet-500/20 w-fit shadow-sm">
                        <Icon size={12} className="text-violet-400" />
                        <span className="font-mono text-[11px] font-semibold">{text}</span>
                        {argsText && (
                          <span className="text-[10px] text-zinc-400 max-w-xs truncate border-l border-white/10 pl-2">
                            {argsText}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : message.content && message.content.trim() !== '[empty response]' ? (
                <MarkdownRenderer content={message.content} />
              ) : (
                <div className="flex flex-col items-center gap-2 text-zinc-400 py-2">
                  <span className="text-xs">⚠️ The model returned an empty response.</span>
                  <span className="text-[10px] text-zinc-500 text-center max-w-[200px]">
                    This usually happens if the model hit its Max Tokens or context length limit, or doesn't support tools. Try raising Max Tokens / Context Length or turning off Think.
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer: Timestamp and Actions */}
        <div className={cn(
          "flex items-center mt-1.5 px-1",
          isUser ? "justify-end" : "justify-between w-full"
        )}>
          {isAssistant && message.content && (
            <div className="flex items-center gap-1.5 opacity-0 group-hover:opacity-100 transition-opacity">
              <button
                onClick={() => navigator.clipboard.writeText(message.content || '')}
                className="p-1 text-zinc-500 hover:text-zinc-300 hover:bg-white/5 rounded transition-colors"
                title="Copy text"
              >
                <Copy size={12} />
              </button>
              <button
                onClick={handleToggleSpeech}
                className={cn(
                  "p-1 rounded transition-colors",
                  isSpeaking
                    ? "text-violet-400 bg-violet-500/15 hover:bg-violet-500/25"
                    : "text-zinc-500 hover:text-zinc-300 hover:bg-white/5"
                )}
                title={isSpeaking ? "Stop speaking (silence AI)" : "Read message aloud"}
              >
                {isSpeaking ? <VolumeX size={12} /> : <Volume2 size={12} />}
              </button>
            </div>
          )}
          <span className="text-[10px] text-zinc-600">
            {new Date(message.created_at).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
        </div>
      </div>
    </motion.div>

    {/* Lightbox Modal */}
    {lightboxImage && (
      <div
        className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 select-none"
        onClick={() => setLightboxImage(null)}
      >
        <div className="relative max-w-4xl max-h-[90vh] flex flex-col items-center">
          <img
            src={lightboxImage}
            alt="Full size view"
            className="max-w-full max-h-[85vh] object-contain rounded-2xl shadow-2xl border border-white/10"
            onClick={(e) => e.stopPropagation()}
          />
          <button
            type="button"
            onClick={() => setLightboxImage(null)}
            className="absolute -top-3 -right-3 p-2 rounded-full bg-zinc-900 border border-white/20 text-white hover:bg-zinc-800 transition-colors shadow-lg"
            title="Close image preview"
          >
            <X size={16} />
          </button>
        </div>
      </div>
    )}
    </>
  );
};

interface StreamingMessageProps {
  content: string;
  reasoning?: string;
}

export const StreamingMessage: React.FC<StreamingMessageProps> = ({ content, reasoning }) => {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className="flex gap-3 w-full max-w-3xl flex-row"
    >
      <div className="flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center mt-1 bg-zinc-800 border border-white/10">
        <Bot size={14} className="text-violet-400 animate-pulse-slow" />
      </div>

      <div className="flex-1 min-w-0 flex flex-col items-start">
        <div className="px-4 py-3 rounded-2xl rounded-tl-sm text-sm leading-relaxed bg-zinc-900/60 border border-white/8 text-zinc-100 w-full break-words min-w-0 overflow-hidden">
          {reasoning && (
            <ReasoningBlock reasoning={reasoning} isLive={!content} />
          )}

          {content ? (
            <MarkdownRenderer content={content} />
          ) : !reasoning ? (
            <div className="flex gap-1 py-1">
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-500 animate-bounce" style={{ animationDelay: '0ms' }} />
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-500 animate-bounce" style={{ animationDelay: '150ms' }} />
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-500 animate-bounce" style={{ animationDelay: '300ms' }} />
            </div>
          ) : null}
          {content && (
            <span className="inline-block w-0.5 h-4 bg-violet-400 ml-0.5 animate-blink align-middle" />
          )}
        </div>
      </div>
    </motion.div>
  );
};
