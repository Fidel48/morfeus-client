import React, { useEffect, useRef, useState, useCallback, useMemo, KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Send, Square, PanelRight, Loader2, Wrench, Paperclip, X, FileText, Image as ImageIcon, Sparkles, AlertTriangle, Check, Code2, Volume2, VolumeX, Atom, ChevronUp, RefreshCw, Settings, Search, UploadCloud, MessageSquare, ShieldCheck, AudioLines } from 'lucide-react';
import { MessageBubble, StreamingMessage } from './MessageBubble';
import { MessageErrorBoundary } from './MessageErrorBoundary';
import { VoiceButton } from '@/components/voice/VoiceButton';
import { useChat } from '@/hooks/useChat';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore, ConfiguredModelOption, DEFAULT_PROVIDERS } from '@/stores/settingsStore';
import { useProjectStore, projectNameFromPath } from '@/stores/projectStore';
import { tauriApi } from '@/lib/tauri';
import { speechQueue, interruptAiSpeech } from '@/lib/kokoroTts';
import { useVoiceStore } from '@/stores/voiceStore';
import { ContentPart, Message } from '@/types';
import { cn, bytesToBase64, isVisionModel, resizeImage } from '@/lib/utils';
import { estimateTokenCount, trimHistoryToContext, formatCompactTokens } from '@/lib/chatHistory';
import { FAST_CHAT_TOOLS, WEB_TOOLS, resolveEffectiveContextLength } from '@/lib/api';

interface Attachment {
  name: string;
  path?: string;
  file?: File;
  previewUrl?: string;
  base64?: string;
}

interface StatusBadgeProps {
  status: string;
}

const StatusBadge: React.FC<StatusBadgeProps> = ({ status }) => {
  const config = {
    thinking: { label: 'Thinking…', icon: <Loader2 size={12} className="animate-spin" />, color: 'text-blue-400' },
    streaming: { label: 'Generating…', icon: <Loader2 size={12} className="animate-spin" />, color: 'text-violet-400' },
    'calling-tool': { label: 'Calling tool…', icon: <Wrench size={12} />, color: 'text-amber-400' },
    'tool-result': { label: 'Tool result received', icon: <Wrench size={12} />, color: 'text-emerald-400' },
  };

  const cfg = config[status as keyof typeof config];
  if (!cfg) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      className={cn('flex items-center gap-1.5 text-xs px-2 py-1', cfg.color)}
    >
      {cfg.icon}
      <span>{cfg.label}</span>
    </motion.div>
  );
};

export const ChatWindow: React.FC = () => {
  const { messages, isStreaming, isCompacting, streamingContent, streamingReasoning, chatStatus, sendMessage, compactConversation, stopStreaming } = useChat();
  const { rightPanelOpen, toggleRightPanel, chatMode, setChatMode, pendingApproval, activeConversationId, autoApprove, setAutoApprove } = useChatStore();
  const isSpeaking = useVoiceStore((s) => s.isSpeaking);
  const handsFreePhase = useVoiceStore((s) => s.handsFreePhase);
  const handsFreeNotice = useVoiceStore((s) => s.handsFreeNotice);
  const waveformData = useVoiceStore((s) => s.waveformData);
  const [handsFreeSensitivity, setHandsFreeSensitivity] = useState<'normal' | 'high' | 'low'>('normal');
  const {
    settings,
    updateSettings,
    saveToBackend,
    openSettings,
  } = useSettingsStore();
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [isParsing, setIsParsing] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isModelMenuOpen, setIsModelMenuOpen] = useState(false);
  const [isContextPopoverOpen, setIsContextPopoverOpen] = useState(false);
  const [modelSearchQuery, setModelSearchQuery] = useState('');
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const activeProjectPath = useProjectStore((s) => s.activeProjectPath);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const contextPopoverRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const handleSendRef = useRef<(overrideText?: string | React.MouseEvent, options?: { forceInterrupt?: boolean }) => Promise<void> | void>(() => {});
  const lastDropTimestampRef = useRef<number>(0);

  const isDeepSeekR1 = useCallback((id?: string) => {
    if (!id) return false;
    const s = id.toLowerCase();
    return s.includes('deepseek-r1') || s.includes('deepseek_r1') || (s.includes('deepseek') && s.includes('r1'));
  }, []);

  const isFastMode = chatMode === 'fast';
  const activeModelName = isFastMode
    ? (settings.fast_chat_model_id || settings.model_id)
    : (settings.agent_coder_model_id || settings.model_id);

  const activeProvider = useMemo(() => {
    const provId = isFastMode ? settings.fast_chat_provider_id : settings.agent_coder_provider_id;
    return (
      (settings.providers || []).find((p) => p.id === provId) ||
      (settings.providers || []).find((p) => p.models?.some((m) => m.id === activeModelName))
    );
  }, [settings.providers, settings.fast_chat_provider_id, settings.agent_coder_provider_id, isFastMode, activeModelName]);

  const activeModelShortName = useMemo(() => {
    const base = activeModelName ? activeModelName.split('/').pop() || activeModelName : 'Select Model';
    if (activeProvider && activeModelName) {
      return `${activeProvider.name}: ${base}`;
    }
    return base;
  }, [activeModelName, activeProvider]);

  const configuredModels = useMemo<ConfiguredModelOption[]>(() => {
    const providers = settings.providers && settings.providers.length > 0 ? settings.providers : DEFAULT_PROVIDERS;
    const result: ConfiguredModelOption[] = [];
    for (const prov of providers) {
      if (prov.enabled === false) continue;
      // Cloud providers must have an API key configured to show models in the chat selector
      const isLocal = prov.type === 'ollama' || prov.type === 'lmstudio' || prov.is_custom;
      if (!isLocal && (!prov.api_key || prov.api_key.trim() === '')) {
        continue;
      }
      for (const m of prov.models || []) {
        if (!m.id || !m.id.trim()) continue;
        result.push({
          id: m.id,
          name: m.name || m.id,
          providerId: prov.id,
          providerName: prov.name,
          isOnline: prov.status === 'online',
        });
      }
    }
    return result;
  }, [settings.providers]);

  // Available models in chat are strictly the models explicitly configured in Settings
  const allAvailableModels = useMemo<ConfiguredModelOption[]>(() => {
    return configuredModels;
  }, [configuredModels]);

  const filteredModels = useMemo<ConfiguredModelOption[]>(() => {
    const q = modelSearchQuery.toLowerCase().trim();
    if (!q) return allAvailableModels;
    return allAvailableModels.filter(
      (m: ConfiguredModelOption) =>
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.providerName.toLowerCase().includes(q)
    );
  }, [allAvailableModels, modelSearchQuery]);

  // Stop speaking and clear speech queue on ChatWindow unmount
  useEffect(() => {
    return () => {
      interruptAiSpeech(false);
    };
  }, []);

  // Global Escape key listener & morfeus-interrupt-chat event
  useEffect(() => {
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        const speaking = useVoiceStore.getState().isSpeaking;
        if (isStreaming || speaking) {
          e.preventDefault();
          interruptAiSpeech(true);
        }
      }
    };
    const handleInterruptEvent = () => {
      stopStreaming();
      interruptAiSpeech(false);
    };
    const handleInsertContext = (ev: Event) => {
      const customEv = ev as CustomEvent<{ text?: string }>;
      const snippet = customEv.detail?.text;
      if (snippet) {
        setInput((prev) => (prev.trim() ? `${snippet}${prev}` : snippet));
        setTimeout(() => textareaRef.current?.focus(), 20);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('morfeus-interrupt-chat', handleInterruptEvent);
    window.addEventListener('morfeus-insert-chat-context', handleInsertContext);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('morfeus-interrupt-chat', handleInterruptEvent);
      window.removeEventListener('morfeus-insert-chat-context', handleInsertContext);
    };
  }, [isStreaming, stopStreaming]);

  // Load workspace file names for @file autocomplete in Agent Coder
  useEffect(() => {
    if (!activeProjectPath || chatMode !== 'agent') {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    tauriApi
      .listDirectory(activeProjectPath, false)
      .then((items) => {
        if (cancelled) return;
        const names = items
          .filter((it) => !it.name.startsWith('.') && it.name !== 'node_modules' && it.name !== 'target' && it.name !== 'dist')
          .map((it) => (it.is_dir ? `${it.name}/` : it.name));
        setProjectFiles(names);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProjectPath, chatMode, messages.length]);

  // Close model menu when clicking outside
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setIsModelMenuOpen(false);
      }
    };
    if (isModelMenuOpen) {
      document.addEventListener('mousedown', handleOutsideClick);
    }
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
    };
  }, [isModelMenuOpen]);

  const handleToggleModelMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsModelMenuOpen((prev) => !prev);
  };

  const handleSelectModel = (modelId: string, providerId?: string) => {
    const prov =
      (settings.providers || []).find((p) => p.id === providerId) ||
      (settings.providers || []).find((p) => p.models?.some((m) => m.id === modelId)) ||
      (providerId === 'server'
        ? (settings.providers || []).find((p) => p.base_url === settings.base_url || p.type === 'ollama')
        : undefined);

    if (isFastMode) {
      updateSettings({
        fast_chat_model_id: modelId,
        fast_chat_provider_id: prov?.id,
        model_id: modelId,
        ...(prov ? { base_url: prov.base_url, api_key: prov.api_key || '' } : {}),
      });
    } else {
      updateSettings({
        agent_coder_model_id: modelId,
        agent_coder_provider_id: prov?.id,
        model_id: modelId,
        ...(prov ? { base_url: prov.base_url, api_key: prov.api_key || '' } : {}),
      });
    }
    saveToBackend();
    setIsModelMenuOpen(false);
  };

  // Robust container auto-scroll to bottom
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const scrollToBottom = useCallback((instant = false) => {
    if (messagesContainerRef.current) {
      if (instant) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      } else {
        messagesContainerRef.current.scrollTo({
          top: messagesContainerRef.current.scrollHeight,
          behavior: 'smooth',
        });
      }
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior: instant ? 'auto' : 'smooth' });
    }
  }, []);

  useEffect(() => {
    scrollToBottom(false);
  }, [messages.length, streamingContent, scrollToBottom]);
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`;
    }
  }, [input]);

  // Tab/Enter to Act, Escape to Deny
  useEffect(() => {
    if (!pendingApproval) return;

    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        pendingApproval.resolve(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        pendingApproval.resolve(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [pendingApproval]);



  const handleSend = useCallback(async (overrideText?: string | React.MouseEvent, options?: { forceInterrupt?: boolean }) => {
    const textParam = typeof overrideText === 'string' ? overrideText : undefined;
    const rawText = textParam !== undefined ? textParam : input;
    const userText = rawText.trim();
    const forceInterrupt = Boolean(options?.forceInterrupt);
    if (!userText && attachments.length === 0) return;
    if ((!forceInterrupt && isStreaming) || isParsing || isCompacting) return;

    if (userText.toLowerCase() === '/compact') {
      setInput('');
      setAttachments([]);
      await compactConversation();
      return;
    }

    // Expand slash command shortcuts into structured Antigravity agent prompts
    let expandedUserText = userText;
    if (/^\/plan\b/i.test(userText)) {
      const rest = userText.replace(/^\/plan\b/i, '').trim();
      expandedUserText = `Create a clear, step-by-step architecture and implementation plan for: ${rest || 'the current project task'}. Inspect the workspace files first, outline the exact files and changes needed, and then implement them.`;
    } else if (/^\/fix\b/i.test(userText)) {
      const rest = userText.replace(/^\/fix\b/i, '').trim();
      expandedUserText = `Inspect the active file and project workspace, diagnose any bugs or errors${rest ? ` (${rest})` : ''}, and apply the fix directly using replace_in_file or write_to_file.`;
    } else if (/^\/run\b/i.test(userText)) {
      const rest = userText.replace(/^\/run\b/i, '').trim();
      expandedUserText = `Start and verify the local development server for this project${rest ? ` (${rest})` : ' on http://localhost:3000'} so I can preview and use the application.`;
    } else if (/^\/review\b/i.test(userText)) {
      const rest = userText.replace(/^\/review\b/i, '').trim();
      expandedUserText = `Review the code in this workspace${rest ? ` (${rest})` : ''} for bugs, edge cases, security issues, and UI/UX improvements, and summarize your findings.`;
    }

    if (!activeModelName) {
      setIsModelMenuOpen(true);
      return;
    }

    setInput('');
    const currentAttachments = [...attachments];
    setAttachments([]);

    if (currentAttachments.length > 0) {
      setIsParsing(true);

      // Multimodal content array — we'll build this if any PDF needs vision
      const contentParts: ContentPart[] = [];
      let hasImages = false;
      let textContext = '';

      for (const att of currentAttachments) {
        const isPdf = att.name.toLowerCase().endsWith('.pdf');
        const isImage = /\.(png|jpe?g|gif|webp)$/i.test(att.name);

        if (isImage) {
          try {
            let b64 = att.base64;
            if (!b64) {
              let bytes: Uint8Array;
              if (att.file) {
                const arrayBuffer = await att.file.arrayBuffer();
                bytes = new Uint8Array(arrayBuffer);
              } else if (att.path) {
                bytes = await tauriApi.readFileBytes(att.path);
              } else {
                throw new Error("No file or path provided");
              }
              b64 = bytesToBase64(bytes);
            }
            
            const ext = att.name.split('.').pop()?.toLowerCase();
            let mimeType = 'image/jpeg';
            if (ext === 'png') mimeType = 'image/png';
            if (ext === 'gif') mimeType = 'image/gif';
            if (ext === 'webp') mimeType = 'image/webp';

            hasImages = true;
            contentParts.push({
              type: 'image_url',
              image_url: { url: `data:${mimeType};base64,${b64}` },
            });
            textContext += `\n--- File: ${att.name} (Attached Image) ---\n`;
          } catch (e) {
            console.error(`[attachment] Image error for "${att.name}":`, e);
            textContext += `\n--- File: ${att.name} ---\n[Error reading image: ${e}]\n---\n`;
          }
        } else if (isPdf) {
          try {
            const { extractPdfText, renderPdfToImages } = await import('@/lib/pdfParser');
            let bytes: Uint8Array | null = null;
            if (att.file) {
              const arrayBuffer = await att.file.arrayBuffer();
              bytes = new Uint8Array(arrayBuffer);
            } else if (att.path) {
              try {
                bytes = await tauriApi.readFileBytes(att.path);
              } catch (readErr) {
                console.warn(`[attachment] readFileBytes failed for "${att.name}", will try Rust parseLocalFile:`, readErr);
              }
            } else {
              throw new Error("No file or path provided");
            }

            // First, try JS text extraction (if bytes available), then fallback to native Rust pdf_extract
            let text: string | null = null;
            if (bytes) {
              try {
                text = await extractPdfText(bytes);
              } catch (pdfErr) {
                console.warn(`[attachment] JS extractPdfText failed for "${att.name}":`, pdfErr);
              }
            }
            if (!text && att.path) {
              try {
                const rustText = await tauriApi.parseLocalFile(att.path);
                if (rustText && rustText.trim().length > 20) {
                  text = rustText;
                }
              } catch (rustErr) {
                console.warn(`[attachment] Rust parseLocalFile failed for "${att.name}":`, rustErr);
              }
            }

            if (text) {
              // Text layer exists — inject as text context (up to 45,000 chars so full exams/documents fit)
              const clipped = text.length > 45000
                ? text.slice(0, 45000) + '\n[...truncated...]'
                : text;
              textContext += `\n--- File: ${att.name} ---\n${clipped}\n---\n`;
              console.log(`[attachment] "${att.name}" text: ${clipped.length} chars`);
            } else if (bytes) {
              // No text layer — render pages to images and send via vision API
              console.log(`[attachment] "${att.name}" has no text layer, rendering to images...`);
              const images = await renderPdfToImages(bytes, 4);
              if (images.length > 0) {
                hasImages = true;
                textContext += `\n--- File: ${att.name} (${images.length} page image(s) attached below) ---\n`;
                for (const b64 of images) {
                  contentParts.push({
                    type: 'image_url',
                    image_url: { url: `data:image/jpeg;base64,${b64}` },
                  });
                }
              } else {
                textContext += `\n--- File: ${att.name} ---\n[Could not render PDF pages. Try a different PDF file.]\n---\n`;
              }
            } else {
              textContext += `\n--- File: ${att.name} ---\n[Could not read PDF file.]\n---\n`;
            }
          } catch (e) {
            console.error(`[attachment] PDF error for "${att.name}":`, e);
            textContext += `\n--- File: ${att.name} ---\n[Error reading PDF: ${e}]\n---\n`;
          }
        } else {
          // Plain text, code, or .docx file — prefer Rust backend for .docx or path-backed files
          try {
            let content = '';
            const isDocx = att.name.toLowerCase().endsWith('.docx');
            if (att.path && (isDocx || !att.file)) {
              content = await tauriApi.parseLocalFile(att.path);
            } else if (att.file && !isDocx) {
              content = await att.file.text();
            } else if (att.path) {
              content = await tauriApi.parseLocalFile(att.path);
            }
            if (content.length > 45000) {
              content = content.slice(0, 45000) + '\n[...truncated...]';
            }
            textContext += `\n--- File: ${att.name} ---\n${content}\n---\n`;
          } catch (e) {
            textContext += `\n--- File: ${att.name} ---\n[Failed to read: ${e}]\n---\n`;
          }
        }
      }

      let rulesContext = '';
      if (currentAttachments.length > 0) {
        try {
          const firstPathAtt = currentAttachments.find(a => a.path);
          if (firstPathAtt && firstPathAtt.path) {
            const rules = await tauriApi.findProjectRules(firstPathAtt.path);
            for (const rule of rules) {
               rulesContext += `\n--- Project Rule (${rule.file_name}) ---\n${rule.content}\n---\n`;
            }
            if (rules.length > 0) {
              console.log(`[context] Injected ${rules.length} project rule file(s).`);
            }
          }
        } catch (e) {
          console.error('Failed to load project rules', e);
        }
      }

      setIsParsing(false);

      const questionText = expandedUserText || 'Please analyze the attached file(s).';
      
      // Clean display text for the UI chat bubble
      const imageDisplays = currentAttachments
        .filter(a => /\.(png|jpe?g|gif|webp)$/i.test(a.name) && (a.previewUrl || a.base64))
        .map(a => `![${a.name}](${a.previewUrl || `data:image/jpeg;base64,${a.base64}`})`)
        .join('\n\n');
      
      const fileNames = currentAttachments
        .filter(a => !/\.(png|jpe?g|gif|webp)$/i.test(a.name))
        .map(a => a.name)
        .join(', ');

      const attachText = fileNames ? `📎 Attached: ${fileNames}\n\n` : '';
      const displayContent = `${attachText}${imageDisplays}\n\n${userText}`.trim();

      if (hasImages) {
        // Build a multimodal content array for vision-capable models
        const fullText = textContext
          ? `I have attached the following files for reference:${textContext}\n${rulesContext ? "\n--- Context Rules ---\n" + rulesContext : ""}\nUser Question/Message: ${questionText}`
          : questionText;

        const multimodalContent: ContentPart[] = [
          { type: 'text', text: fullText },
          ...contentParts,
        ];
        
        // Pass system payload so UI and API get different content
        await sendMessage(JSON.stringify({
          __system_payload: true,
          displayContent,
          apiContent: multimodalContent
        }));
      } else {
        // Pure text — normal flow, but still hide the raw text from UI!
        const finalPrompt = `I have attached the following files for reference:${textContext}\n${rulesContext ? "\n--- Context Rules ---\n" + rulesContext : ""}\nUser Question/Message: ${questionText}`;
        
        await sendMessage(JSON.stringify({
          __system_payload: true,
          displayContent,
          apiContent: finalPrompt
        }));
      }
    } else if (expandedUserText !== userText) {
      await sendMessage(
        JSON.stringify({
          __system_payload: true,
          displayContent: userText,
          apiContent: expandedUserText,
        }),
        forceInterrupt ? { forceInterrupt: true } : undefined
      );
    } else {
      await sendMessage(userText, forceInterrupt ? { forceInterrupt: true } : undefined);
    }
  }, [input, isStreaming, isParsing, isCompacting, sendMessage, compactConversation, attachments, activeModelName]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleVoiceTranscript = useCallback((text: string) => {
    setInput(text);
  }, []);

  // Always keep handleSendRef current so triggerAutoSend can call it without stale closures
  useEffect(() => {
    handleSendRef.current = handleSend;
  }, [handleSend]);

  const triggerAutoSend = useCallback((overrideText?: string, options?: { forceInterrupt?: boolean }) => {
    handleSendRef.current(overrideText, options);
  }, []);

  const processFiles = useCallback(async (files: File[]) => {
    const newAttachments: Attachment[] = [];
    for (const file of files) {
      const ext = file.name.split('.').pop() || file.type.split('/')[1] || 'bin';
      const fileName = file.name || `file_${Date.now()}.${ext}`;

      if (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(fileName)) {
        try {
          const { base64 } = await resizeImage(file, 1024);
          newAttachments.push({
            name: fileName,
            file: file,
            previewUrl: `data:${file.type || 'image/jpeg'};base64,${base64}`,
            base64,
          });
        } catch (e) {
          newAttachments.push({ name: fileName, file: file });
        }
      } else {
        newAttachments.push({ name: fileName, file: file });
      }
    }

    if (newAttachments.length > 0) {
      setAttachments(prev => {
        const existingNames = new Set(prev.map(a => a.name.toLowerCase()));
        const unique = newAttachments.filter(a => !existingNames.has(a.name.toLowerCase()));
        return [...prev, ...unique];
      });
    }
  }, []);

  const processFilePaths = useCallback(async (paths: string[]) => {
    const newAttachments: Attachment[] = [];
    for (const p of paths) {
      const name = p.split(/[/\\]/).pop() || 'Unknown file';
      const isImg = /\.(png|jpe?g|gif|webp)$/i.test(name);
      if (isImg) {
        try {
          const bytes = await tauriApi.readFileBytes(p);
          const blob = new Blob([bytes], { type: 'image/jpeg' });
          const { base64 } = await resizeImage(blob, 1024);
          newAttachments.push({ name, path: p, previewUrl: `data:image/jpeg;base64,${base64}`, base64 });
        } catch (e) {
          newAttachments.push({ name, path: p });
        }
      } else {
        newAttachments.push({ name, path: p });
      }
    }
    if (newAttachments.length > 0) {
      setAttachments(prev => {
        const existingNames = new Set(prev.map(a => a.name.toLowerCase()));
        const unique = newAttachments.filter(a => !existingNames.has(a.name.toLowerCase()));
        return [...prev, ...unique];
      });
    }
  }, []);

  // Listen for native OS file drag-drop from Finder / Explorer in Tauri
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => {
        return getCurrentWindow().onDragDropEvent((event) => {
          if (event.payload.type === 'enter' || event.payload.type === 'over') {
            setIsDraggingFiles(true);
          } else if (event.payload.type === 'drop') {
            setIsDraggingFiles(false);
            lastDropTimestampRef.current = Date.now();
            const paths = event.payload.paths;
            if (Array.isArray(paths) && paths.length > 0) {
              processFilePaths(paths);
            }
          } else {
            setIsDraggingFiles(false);
          }
        });
      })
      .then((u) => {
        if (cancelled) {
          u();
        } else {
          unlisten = u;
        }
      })
      .catch((err) => {
        console.warn('[DragDrop] Tauri onDragDropEvent registration failed:', err);
      });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [processFilePaths]);

  // HTML5 drag and drop handlers for webview
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDraggingFiles) setIsDraggingFiles(true);
  }, [isDraggingFiles]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDraggingFiles(false);
    }
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingFiles(false);

    // If native Tauri OS drop event already handled this within 600ms, ignore duplicate DOM drop
    if (Date.now() - lastDropTimestampRef.current < 600) {
      return;
    }
    lastDropTimestampRef.current = Date.now();

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      await processFiles(Array.from(e.dataTransfer.files));
    }
  }, [processFiles]);

  const handleAttachFiles = async () => {
    try {
      const paths = await tauriApi.openFileDialog();
      if (paths && paths.length > 0) {
        await processFilePaths(paths);
      }
    } catch (e) {
      console.error('Failed to open file dialog:', e);
    }
  };

  const handleAttachImages = async () => {
    try {
      const paths = await tauriApi.openImageDialog();
      if (paths && paths.length > 0) {
        await processFilePaths(paths);
      }
    } catch (e) {
      console.error('Failed to open image dialog:', e);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }

    if (files.length > 0) {
      await processFiles(files);
    }
  };

  const removeAttachment = (index: number) => {
    setAttachments(prev => prev.filter((_, i) => i !== index));
  };

  // Consolidate duplicate web_search badges so only ONE Web Search indicator is shown per user turn
  const displayMessages = React.useMemo(() => {
    const filtered = messages.filter(
      m => (m.role !== 'tool' || (typeof m.content === 'string' && m.content.includes('data:image/'))) && m.role !== 'system'
    );
    const result: Message[] = [];
    let seenWebSearchInTurn = false;

    for (const msg of filtered) {
      if (msg.role === 'user') {
        seenWebSearchInTurn = false;
        result.push(msg);
        continue;
      }

      const hasWebSearch = msg.tool_calls?.some(tc => tc.function?.name === 'web_search' || tc.function?.name === 'read_webpage');
      const isToolCallOnly = msg.tool_calls && msg.tool_calls.length > 0 && !msg.content?.trim();

      if (hasWebSearch && isToolCallOnly) {
        if (seenWebSearchInTurn) {
          // Skip duplicate web_search / read_webpage badges in the same user turn
          continue;
        }
        seenWebSearchInTurn = true;
      }

      result.push(msg);
    }

    return result;
  }, [messages]);

  const isEmpty = messages.length === 0 && !isStreaming;

  const contextStats = useMemo(() => {
    const activeModelId = isFastMode
      ? (settings.fast_chat_model_id || settings.model_id)
      : (settings.agent_coder_model_id || settings.model_id);
    const maxContext = Math.max(resolveEffectiveContextLength(activeModelId, settings.context_length), 4096);
    const sysBase = isFastMode
      ? 680
      : 1050 + estimateTokenCount(settings.system_prompt || '');
    const systemTokens = sysBase + (settings.tts_enabled ? 95 : 0);
    const activeToolDefs = isFastMode
      ? FAST_CHAT_TOOLS.filter((t) => !['search_files', 'list_directory', 'get_special_dirs', 'read_local_file'].includes(t.function.name))
      : WEB_TOOLS;
    const toolTokens = estimateTokenCount(activeToolDefs);

    const fitted = trimHistoryToContext(messages, {
      systemPrompt: 'x'.repeat(systemTokens * 4),
      contextLength: maxContext,
      maxTokens: settings.max_tokens && settings.max_tokens > 0 ? settings.max_tokens : 4096,
    });

    let msgTokens = 0;
    for (const m of fitted) {
      msgTokens += 12 + estimateTokenCount(m.api_content || m.content) + (m.tool_calls ? 45 : 0);
    }
    if (isStreaming && streamingContent) {
      msgTokens += estimateTokenCount(streamingContent);
    }
    if (input.trim()) {
      msgTokens += estimateTokenCount(input);
    }

    const hasActivity = messages.length > 0 || Boolean(input.trim()) || isStreaming;
    const totalUsed = hasActivity ? systemTokens + toolTokens + msgTokens : 0;
    const rawPct = (totalUsed / maxContext) * 100;
    const percent = totalUsed === 0 ? 0 : Math.min(100, Math.max(1, Math.round(rawPct)));

    return {
      maxContext,
      systemTokens,
      toolTokens,
      msgTokens,
      totalUsed,
      percent,
      systemPct: Math.min(100, (systemTokens / maxContext) * 100),
      toolPct: Math.min(100, (toolTokens / maxContext) * 100),
      msgPct: Math.min(100, (msgTokens / maxContext) * 100),
      maxLabel: formatCompactTokens(maxContext),
      totalLabel: formatCompactTokens(totalUsed),
      systemLabel: formatCompactTokens(systemTokens),
      toolLabel: formatCompactTokens(toolTokens),
      msgLabel: formatCompactTokens(msgTokens),
    };
  }, [
    settings.context_length,
    settings.max_tokens,
    settings.system_prompt,
    settings.tts_enabled,
    settings.fast_chat_model_id,
    settings.agent_coder_model_id,
    settings.model_id,
    isFastMode,
    messages,
    isStreaming,
    streamingContent,
    input,
  ]);

  return (
    <div
      className="flex flex-col h-full relative"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag & Drop Visual Overlay */}
      <AnimatePresence>
        {isDraggingFiles && (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            transition={{ duration: 0.15 }}
            className="absolute inset-2 z-50 rounded-3xl bg-zinc-950/85 backdrop-blur-md border-2 border-dashed border-violet-500/80 flex flex-col items-center justify-center gap-3 pointer-events-none shadow-2xl"
          >
            <div className="w-16 h-16 rounded-2xl bg-violet-600/20 border border-violet-500/40 flex items-center justify-center text-violet-400 shadow-lg shadow-violet-500/10">
              <UploadCloud size={32} className="animate-bounce" />
            </div>
            <div className="text-center">
              <h3 className="text-base font-semibold text-white">Drop files or images here</h3>
              <p className="text-xs text-zinc-400 mt-1">Attachments will be added to your prompt</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Top bar */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/8 flex-shrink-0">
        <div className="flex items-center gap-2">
          <AnimatePresence mode="wait">
            {chatStatus !== 'idle' && <StatusBadge status={chatStatus} />}
          </AnimatePresence>
        </div>

        {/* Chat Mode Selector (Center) */}
        <div className="absolute left-1/2 -translate-x-1/2 flex items-center bg-zinc-950/80 p-0.5 rounded-full border border-white/10 backdrop-blur-md shadow-lg">
          <button
            onClick={() => setChatMode('fast')}
            className={cn(
              'flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium transition-all duration-200 cursor-pointer',
              chatMode === 'fast'
                ? 'bg-zinc-800 text-zinc-100 border border-zinc-700/80 shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
            )}
            title="Chat: Ask questions, search web, or summarize PC files"
          >
            <span>Chat</span>
          </button>

          <button
            onClick={() => setChatMode('agent')}
            className={cn(
              'flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium transition-all duration-200 cursor-pointer',
              chatMode === 'agent'
                ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40 shadow-sm shadow-indigo-500/10'
                : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
            )}
            title="Agent Coder: Full IDE developer harness with code execution, file editing, terminal & MCP servers"
          >
            <Code2 size={13} className={cn(chatMode === 'agent' ? 'text-indigo-400' : 'text-zinc-500')} />
            <span>Agent Coder</span>
          </button>

          {chatMode === 'agent' && (
            <button
              onClick={() => setAutoApprove(!autoApprove)}
              className={cn(
                'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-all duration-200 cursor-pointer border',
                autoApprove
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 shadow-sm shadow-amber-500/10'
                  : 'bg-zinc-800/80 text-zinc-400 hover:text-zinc-200 border-zinc-700/60'
              )}
              title={
                autoApprove
                  ? 'Auto-approve is ON: terminal and dev server commands execute automatically without asking. Click to turn off.'
                  : 'Auto-approve is OFF: click to automatically approve commands for this session.'
              }
            >
              <ShieldCheck size={13} className={autoApprove ? 'text-amber-400' : 'text-zinc-500'} />
              <span>Auto-approve</span>
              <span className={cn('w-1.5 h-1.5 rounded-full', autoApprove ? 'bg-amber-400 animate-pulse' : 'bg-zinc-600')} />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            onClick={toggleRightPanel}
            className={cn(
              'p-2 rounded-lg transition-colors',
              rightPanelOpen
                ? 'bg-violet-600/20 text-violet-400 border border-violet-500/30'
                : 'text-zinc-500 hover:text-white hover:bg-white/8'
            )}
            title="Toggle right panel (Ctrl+\)"
          >
            <PanelRight size={16} />
          </button>
        </div>
      </div>

      {/* Messages */}
      <div
        ref={messagesContainerRef}
        className="flex-1 overflow-y-auto px-4 pt-6 pb-24 space-y-6 scroll-smooth"
      >
        {isEmpty ? (
          <EmptyState />
        ) : (
          <>
            {displayMessages.map((message, index) => (
              <div key={message.id} className="flex justify-center">
                <MessageErrorBoundary messageId={message.id}>
                  <MessageBubble message={message} index={index} />
                </MessageErrorBoundary>
              </div>
            ))}
            {isStreaming && (
              <div className="flex justify-center">
                <MessageErrorBoundary messageId="streaming">
                  <StreamingMessage content={streamingContent} reasoning={streamingReasoning} />
                </MessageErrorBoundary>
              </div>
            )}
            {isCompacting && (
              <div className="flex justify-center">
                <div className="max-w-2xl w-full px-4 py-3 rounded-2xl bg-zinc-900/90 border border-violet-500/30 flex items-center gap-3 text-xs text-zinc-300 shadow-xl backdrop-blur-md animate-pulse">
                  <Loader2 size={16} className="animate-spin text-violet-400 flex-shrink-0" />
                  <div className="flex-1">
                    <div className="font-semibold text-zinc-200">Compacting conversation memory…</div>
                    <div className="text-[11px] text-zinc-400">Synthesizing directives, decisions, and key knowledge into high-density memory ledger.</div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input area */}
      <div className="flex-shrink-0 px-4 pb-4">
        <div className="max-w-3xl mx-auto flex flex-col gap-2">
          
          {/* Attachments Pills & Previews */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1">
              {attachments.map((att, idx) => (
                <div key={idx} className="flex items-center gap-1.5 bg-zinc-800 border border-zinc-700 rounded-md shadow-sm relative group p-1">
                  {att.previewUrl ? (
                    <img src={att.previewUrl} alt={att.name} className="w-12 h-12 object-cover rounded" />
                  ) : (
                    <div className="flex items-center gap-1.5 px-2 py-1">
                      <FileText size={12} className="text-violet-400" />
                      <span className="text-xs text-zinc-300 truncate max-w-[150px]" title={att.name}>{att.name}</span>
                    </div>
                  )}
                  <button 
                    onClick={() => removeAttachment(idx)}
                    className="absolute -top-2 -right-2 bg-zinc-800 hover:bg-red-500 border border-zinc-700 text-zinc-400 hover:text-white rounded-full p-0.5 opacity-0 group-hover:opacity-100 transition-all shadow-md z-10"
                    title="Remove attachment"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Hands-Free Full-Duplex Live Voice Bar OR Active Speech Readout Banner */}
          <AnimatePresence>
            {settings.continuous_voice ? (
              <motion.div
                key="handsfree-bar"
                initial={{ opacity: 0, y: 4, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 4, scale: 0.98 }}
                className={cn(
                  'flex items-center justify-between gap-2 px-3 py-2 mb-1.5 rounded-xl border text-xs shadow-md backdrop-blur-md transition-colors',
                  handsFreePhase === 'barge_in'
                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                    : handsFreePhase === 'user_speaking'
                    ? 'bg-violet-500/15 border-violet-500/40 text-violet-200'
                    : handsFreePhase === 'transcribing'
                    ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200'
                    : isSpeaking || handsFreePhase === 'ai_speaking'
                    ? 'bg-sky-500/15 border-sky-500/35 text-sky-200'
                    : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                )}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <AudioLines
                    size={14}
                    className={cn(
                      'flex-shrink-0',
                      handsFreePhase === 'barge_in'
                        ? 'text-amber-400 animate-pulse'
                        : handsFreePhase === 'user_speaking'
                        ? 'text-violet-400 animate-pulse'
                        : isSpeaking || handsFreePhase === 'ai_speaking'
                        ? 'text-sky-400 animate-pulse'
                        : 'text-emerald-400'
                    )}
                  />
                  {/* Live hardware mic waveform */}
                  <div className="flex items-center gap-0.5 h-4 flex-shrink-0">
                    {waveformData.slice(-10).map((val, i) => (
                      <div
                        key={i}
                        className={cn(
                          'w-0.5 rounded-full transition-all duration-75',
                          handsFreePhase === 'barge_in'
                            ? 'bg-amber-400'
                            : handsFreePhase === 'user_speaking'
                            ? 'bg-violet-400'
                            : isSpeaking || handsFreePhase === 'ai_speaking'
                            ? 'bg-sky-400'
                            : 'bg-emerald-400/80'
                        )}
                        style={{ height: `${Math.max(3, Math.round(val * 16))}px` }}
                      />
                    ))}
                  </div>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold truncate">
                      {handsFreeNotice
                        ? handsFreeNotice
                        : handsFreePhase === 'barge_in'
                        ? 'Interrupted — Listening to you…'
                        : handsFreePhase === 'user_speaking'
                        ? 'Hearing you…'
                        : handsFreePhase === 'transcribing'
                        ? 'Understanding…'
                        : isSpeaking || handsFreePhase === 'ai_speaking'
                        ? 'Morfeus speaking'
                        : 'Hands-Free Listening'}
                    </span>
                    {!handsFreeNotice && (isSpeaking || handsFreePhase === 'ai_speaking') && (
                      <span className="text-[10px] text-sky-300/75 hidden sm:inline truncate">
                        Speak anytime to interrupt
                      </span>
                    )}
                    {!handsFreeNotice && !isSpeaking && handsFreePhase === 'listening' && (
                      <span className="text-[10px] text-emerald-300/70 hidden sm:inline truncate">
                        Talk naturally — pause to send
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 flex-shrink-0">
                  {/* Barge-in Sensitivity Cycle Button (Headphones vs Speakers) */}
                  <button
                    type="button"
                    onClick={() => {
                      const next: 'normal' | 'high' | 'low' =
                        handsFreeSensitivity === 'normal'
                          ? 'high'
                          : handsFreeSensitivity === 'high'
                          ? 'low'
                          : 'normal';
                      setHandsFreeSensitivity(next);
                      tauriApi.setHandsfreeSensitivity(next).catch(() => {});
                    }}
                    className="px-2 py-0.5 rounded-md bg-white/8 hover:bg-white/15 border border-white/10 text-[10px] text-zinc-200 font-medium transition-colors"
                    title="Adjust voice & barge-in sensitivity (High = headphones/quiet voice, Normal = balanced, Low = noisy room/loud speakers)"
                  >
                    Mic: {handsFreeSensitivity === 'high' ? 'High' : handsFreeSensitivity === 'low' ? 'Low' : 'Normal'}
                  </button>

                  {isSpeaking && (
                    <button
                      type="button"
                      onClick={() => interruptAiSpeech(true)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 text-[10px] font-semibold transition-all"
                      title="Stop Morfeus speaking (or just talk over him)"
                    >
                      <Square size={9} className="fill-amber-200" />
                      <span>Mute</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      interruptAiSpeech(true);
                      updateSettings({ continuous_voice: false });
                    }}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/35 text-[10px] font-semibold transition-all"
                    title="End Hands-Free Voice session"
                  >
                    <X size={10} />
                    <span>End</span>
                  </button>
                </div>
              </motion.div>
            ) : isSpeaking ? (
              <motion.div
                key="speaking-banner"
                initial={{ opacity: 0, y: 4, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 4, scale: 0.98 }}
                className="flex items-center justify-between px-3 py-1.5 mb-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-xs text-indigo-300 shadow-md backdrop-blur-md"
              >
                <div className="flex items-center gap-2">
                  <Volume2 size={14} className="text-indigo-400 animate-pulse" />
                  <span className="font-medium">AI is speaking…</span>
                  <span className="text-[10px] text-indigo-400/60 hidden sm:inline">(Press Esc to silence)</span>
                </div>
                <button
                  type="button"
                  onClick={() => interruptAiSpeech(false)}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/40 text-[11px] font-semibold transition-all shadow-sm"
                  title="Stop AI speech (Escape)"
                >
                  <Square size={10} className="fill-red-300" />
                  <span>Interrupt</span>
                </button>
              </motion.div>
            ) : null}
          </AnimatePresence>

          <div className="relative flex flex-col bg-zinc-900/90 border border-white/10 focus-within:border-violet-500/50 rounded-2xl p-2.5 shadow-lg shadow-black/20 backdrop-blur-sm transition-all duration-300 gap-2">
            
            {/* Antigravity Slash Command Palette (/plan, /fix, /run, /review, /compact) */}
            {input.startsWith('/') && !input.includes(' ') && (
              <div className="absolute bottom-full mb-2 left-2 w-80 rounded-xl bg-zinc-950/95 border border-violet-500/30 p-1.5 shadow-2xl backdrop-blur-xl z-30 space-y-0.5">
                {[
                  { cmd: '/plan', desc: 'Design & execute a step-by-step implementation plan' },
                  { cmd: '/fix', desc: 'Diagnose and fix bugs in the active file or workspace' },
                  { cmd: '/run', desc: 'Launch the project dev server on localhost' },
                  { cmd: '/review', desc: 'Audit workspace code for bugs & improvements' },
                  { cmd: '/compact', desc: 'Condense chat history into memory ledger to free tokens' },
                ]
                  .filter((item) => item.cmd.startsWith(input.toLowerCase().trim()))
                  .map((item) => (
                    <button
                      key={item.cmd}
                      type="button"
                      onClick={() => {
                        if (item.cmd === '/compact') {
                          setInput('');
                          compactConversation();
                        } else {
                          setInput(`${item.cmd} `);
                          textareaRef.current?.focus();
                        }
                      }}
                      className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-violet-500/15 transition-colors text-left group"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono font-semibold text-violet-400 group-hover:text-violet-300">
                          {item.cmd}
                        </span>
                        <span className="text-zinc-400 text-[11px] truncate">{item.desc}</span>
                      </div>
                    </button>
                  ))}
              </div>
            )}

            {/* Antigravity @file Workspace Context Mention Picker */}
            {chatMode === 'agent' && /(?:^|\s)@([a-zA-Z0-9_./-]*)$/.test(input) && projectFiles.length > 0 && (
              <div className="absolute bottom-full mb-2 left-2 w-72 max-h-48 overflow-y-auto rounded-xl bg-zinc-950/95 border border-indigo-500/30 p-1.5 shadow-2xl backdrop-blur-xl z-30 space-y-0.5">
                <div className="px-2 py-0.5 text-[10px] font-mono text-zinc-500 uppercase">
                  Workspace Files (@mention)
                </div>
                {projectFiles
                  .filter((f) => {
                    const m = input.match(/(?:^|\s)@([a-zA-Z0-9_./-]*)$/);
                    const q = (m?.[1] || '').toLowerCase();
                    return !q || f.toLowerCase().includes(q);
                  })
                  .slice(0, 8)
                  .map((file) => (
                    <button
                      key={file}
                      type="button"
                      onClick={() => {
                        setInput((prev) => prev.replace(/(?:^|\s)@[a-zA-Z0-9_./-]*$/, (match) => `${match.startsWith(' ') ? ' ' : ''}@${file} `));
                        textareaRef.current?.focus();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-indigo-500/20 transition-colors text-left font-mono"
                    >
                      <FileText size={12} className="text-indigo-400 flex-shrink-0" />
                      <span className="truncate">{file}</span>
                    </button>
                  ))}
              </div>
            )}

            {/* Textarea */}
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={
                !activeModelName
                  ? "Select a model below to begin chatting…"
                  : chatMode === 'fast'
                  ? "Chat: Ask questions, search web, or summarize PC files… (Enter to send)"
                  : "Agent Coder: Build, refactor, run commands, or code tasks… (Enter to send)"
              }
              rows={1}
              className="w-full bg-transparent text-sm text-zinc-100 placeholder-zinc-500 resize-none outline-none py-1 px-1.5 max-h-48 leading-relaxed"
              disabled={isStreaming || isCompacting}
            />

            {/* Bottom action bar */}
            <div className="flex items-center justify-between pt-1 border-t border-white/5 gap-2">
              
              {/* Left action tools */}
              <div className="flex items-center gap-1.5 flex-wrap">
                {/* [ ⚛️ Think ] Toggle Pill */}
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.94 }}
                  onClick={() => updateSettings({ think_enabled: !(settings.think_enabled ?? true) })}
                  className={cn(
                    'px-3 py-1 rounded-full flex items-center gap-1.5 text-xs font-medium transition-all duration-200 select-none cursor-pointer',
                    (settings.think_enabled ?? true)
                      ? 'bg-white text-zinc-950 shadow-sm hover:bg-zinc-100'
                      : 'bg-zinc-800/80 text-zinc-400 hover:text-zinc-200 border border-white/10'
                  )}
                  title={
                    (settings.think_enabled ?? true)
                      ? 'Thinking Mode is ON (Click to disable reasoning and save tokens/time)'
                      : 'Thinking Mode is OFF (Immediate fast response, no reasoning tokens)'
                  }
                >
                  <Atom
                    size={14}
                    className={cn(
                      'transition-colors',
                      (settings.think_enabled ?? true) ? 'text-zinc-950' : 'text-zinc-400'
                    )}
                  />
                  <span>Think</span>
                </motion.button>

                {/* Attach Images */}
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.92 }}
                  onClick={handleAttachImages}
                  disabled={isStreaming}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition-colors"
                  title="Attach images"
                >
                  <ImageIcon size={16} />
                </motion.button>

                {/* Attach Files */}
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.92 }}
                  onClick={handleAttachFiles}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition-colors"
                  title="Attach a file (PDF, TXT, MD, Code...)"
                  disabled={isStreaming}
                >
                  <Paperclip size={16} />
                </motion.button>

                {/* Voice button */}
                <VoiceButton 
                  currentInput={input}
                  onTranscript={handleVoiceTranscript} 
                  onAutoSend={triggerAutoSend}
                />

                {/* Voice Readout Toggle Pill */}
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.94 }}
                  onClick={() => {
                    const nextTts = !settings.tts_enabled;
                    updateSettings({
                      tts_enabled: nextTts,
                      ...(!nextTts ? { continuous_voice: false } : {}),
                    });
                    if (!nextTts) {
                      speechQueue.stop();
                      tauriApi.stopSpeaking().catch(() => {});
                    }
                  }}
                  className={cn(
                    'hidden sm:flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium transition-all select-none border',
                    settings.tts_enabled
                      ? 'bg-violet-600/15 text-violet-300 border-violet-500/35 shadow-[0_0_8px_rgba(139,92,246,0.2)] hover:bg-violet-600/25'
                      : 'text-zinc-500 hover:text-zinc-300 hover:bg-white/5 border-white/5'
                  )}
                  title={settings.tts_enabled ? 'Voice readout is ON: Morfeus speaks responses using Kokoro TTS. Click to mute.' : 'Voice readout is OFF: Silent text-only responses. Click to unmute.'}
                >
                  {settings.tts_enabled ? <Volume2 size={13} className="text-violet-400" /> : <VolumeX size={13} />}
                  <span>{settings.tts_enabled ? 'Voice On' : 'Voice Off'}</span>
                </motion.button>

                {/* Active Model Indicator Pill with in-place Dropdown */}
                <div className="relative" ref={modelMenuRef}>
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.94 }}
                    onClick={handleToggleModelMenu}
                    className={cn(
                      'hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all max-w-[200px] select-none',
                      !activeModelName
                        ? 'bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20'
                        : isModelMenuOpen
                        ? 'bg-white/15 text-white border-white/20 shadow-md'
                        : 'bg-white/5 hover:bg-white/10 border-white/8 text-zinc-400 hover:text-zinc-200'
                    )}
                    title={`Click to switch model for ${isFastMode ? 'Chat' : 'Agent Coder'}. Active: ${activeModelName || 'None'}`}
                  >
                    <span
                      className={cn(
                        'w-1.5 h-1.5 rounded-full flex-shrink-0',
                        !activeModelName
                          ? 'bg-amber-400 animate-pulse'
                          : isFastMode
                          ? 'bg-zinc-300'
                          : 'bg-indigo-400'
                      )}
                    />
                    <span className="truncate">{activeModelShortName}</span>
                    <ChevronUp size={12} className={cn('transition-transform duration-200 text-zinc-500', isModelMenuOpen ? 'rotate-180' : '')} />
                  </motion.button>

                  {/* Floating Model Selection Popover */}
                  <AnimatePresence>
                    {isModelMenuOpen && (
                      <motion.div
                        initial={{ opacity: 0, y: 8, scale: 0.96 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 8, scale: 0.96 }}
                        transition={{ duration: 0.15 }}
                        className="absolute bottom-full mb-2 left-0 w-72 sm:w-80 bg-zinc-950/95 backdrop-blur-xl border border-white/10 rounded-2xl shadow-2xl p-2.5 z-50 overflow-hidden flex flex-col gap-2"
                      >
                        {/* Header */}
                        <div className="flex items-center justify-between px-2 pt-1 pb-1 border-b border-white/5">
                          <div className="flex items-center gap-1.5">
                            {isFastMode ? (
                              <MessageSquare size={13} className="text-zinc-400" />
                            ) : (
                              <Code2 size={13} className="text-indigo-400" />
                            )}
                            <span className="text-xs font-semibold text-zinc-200">
                              {isFastMode ? 'Chat Model' : 'Agent Coder Model'}
                            </span>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                setIsModelMenuOpen(false);
                                openSettings();
                              }}
                              className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-white/10 transition-colors"
                              title="Manage models in Settings"
                            >
                              <Settings size={12} />
                            </button>
                          </div>
                        </div>

                        {/* Search bar if > 4 models */}
                        {allAvailableModels.length > 4 && (
                          <div className="relative px-1">
                            <Search size={12} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
                            <input
                              type="text"
                              value={modelSearchQuery}
                              onChange={(e) => setModelSearchQuery(e.target.value)}
                              placeholder="Search models..."
                              className="w-full pl-7 pr-2 py-1 text-xs bg-white/5 border border-white/8 rounded-lg text-zinc-200 placeholder-zinc-500 outline-none focus:border-violet-500/50"
                              autoFocus
                            />
                          </div>
                        )}

                        {/* Model list */}
                        <div className="max-h-60 overflow-y-auto space-y-1 pr-0.5 custom-scrollbar">
                          {filteredModels.length === 0 ? (
                            <div className="py-6 px-3 text-center text-xs text-zinc-500 flex flex-col items-center gap-2">
                              <span>No models configured in Settings yet.</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setIsModelMenuOpen(false);
                                  openSettings();
                                }}
                                className="px-2.5 py-1 rounded-md bg-white/5 hover:bg-white/10 text-[11px] text-zinc-300 transition-colors border border-white/10"
                              >
                                Configure Models in Settings
                              </button>
                            </div>
                          ) : (
                              filteredModels.map((m) => {
                                const isSelected = m.id === activeModelName;
                                const isR1 = isDeepSeekR1(m.id);
                                return (
                                  <button
                                    key={`${m.providerId}-${m.id}`}
                                    type="button"
                                    onClick={() => handleSelectModel(m.id, m.providerId)}
                                    className={cn(
                                      'w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-left text-xs transition-all group select-none',
                                      isSelected
                                        ? isFastMode
                                          ? 'bg-white/10 text-white border border-white/20 shadow-sm'
                                          : 'bg-indigo-500/15 text-indigo-200 border border-indigo-500/30 shadow-sm'
                                        : 'text-zinc-300 hover:text-white hover:bg-white/8 border border-transparent'
                                    )}
                                  >
                                    <div className="flex items-center gap-2 min-w-0 pr-2">
                                      <span
                                        className={cn(
                                          'w-1.5 h-1.5 rounded-full flex-shrink-0',
                                          isSelected
                                            ? isFastMode
                                              ? 'bg-zinc-200'
                                              : 'bg-indigo-400'
                                            : m.isOnline
                                            ? 'bg-emerald-500/70'
                                            : 'bg-zinc-600'
                                        )}
                                      />
                                      <div className="flex flex-col min-w-0">
                                        <span className="font-medium truncate text-zinc-200 text-xs">
                                          {m.name !== m.id ? m.name : m.id}
                                        </span>
                                        {m.name !== m.id && (
                                          <span className="font-mono text-[10px] text-zinc-500 truncate">{m.id}</span>
                                        )}
                                      </div>
                                    </div>

                                    <div className="flex items-center gap-1.5 flex-shrink-0">
                                      <span className="px-1.5 py-0.5 rounded text-[9px] bg-white/5 text-zinc-400 font-sans border border-white/8">
                                        {m.providerName}
                                      </span>
                                      {isR1 && (
                                        <span className="px-1.5 py-0.5 rounded text-[9px] bg-violet-500/20 text-violet-300 font-sans border border-violet-500/30">
                                          Reasoning
                                        </span>
                                      )}
                                      {isSelected && (
                                        <Check
                                          size={13}
                                          className={cn('flex-shrink-0', isFastMode ? 'text-zinc-200' : 'text-indigo-400')}
                                        />
                                      )}
                                    </div>
                                  </button>
                                );
                              })
                          )}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                {/* Context Window Usage Pill & Breakdown Popover */}
                <div
                  className="relative"
                  ref={contextPopoverRef}
                  onMouseEnter={() => setIsContextPopoverOpen(true)}
                  onMouseLeave={() => setIsContextPopoverOpen(false)}
                >
                  <button
                    type="button"
                    onClick={() => setIsContextPopoverOpen((prev) => !prev)}
                    className={cn(
                      'hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all select-none cursor-pointer',
                      isCompacting
                        ? 'bg-violet-500/10 border-violet-500/30 text-violet-300 animate-pulse'
                        : contextStats.percent >= 85
                        ? 'bg-red-500/10 border-red-500/30 text-red-300 hover:bg-red-500/20'
                        : contextStats.percent >= 65
                        ? 'bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20'
                        : 'bg-white/5 hover:bg-white/10 border-white/8 text-zinc-400 hover:text-zinc-200'
                    )}
                    title={`Context used: ~${contextStats.totalLabel} / ${contextStats.maxLabel} tokens (${contextStats.percent}%)`}
                  >
                    {isCompacting ? (
                      <Loader2 size={12} className="animate-spin text-violet-400" />
                    ) : (
                      <svg width="13" height="13" viewBox="0 0 16 16" className="flex-shrink-0 -rotate-90">
                        <circle
                          cx="8"
                          cy="8"
                          r="5.5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          className="opacity-25"
                        />
                        <circle
                          cx="8"
                          cy="8"
                          r="5.5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeDasharray={2 * Math.PI * 5.5}
                          strokeDashoffset={
                            2 * Math.PI * 5.5 * (1 - Math.min(100, Math.max(contextStats.percent, 4)) / 100)
                          }
                          strokeLinecap="round"
                          className={cn(
                            'transition-all duration-300',
                            contextStats.percent >= 85
                              ? 'text-red-400'
                              : contextStats.percent >= 65
                              ? 'text-amber-400'
                              : 'text-zinc-300'
                          )}
                        />
                      </svg>
                    )}
                    <span>{isCompacting ? 'Compacting…' : `${contextStats.percent}%`}</span>
                  </button>

                  <AnimatePresence>
                    {isContextPopoverOpen && (
                      <motion.div
                        initial={{ opacity: 0, y: 6, scale: 0.96 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 6, scale: 0.96 }}
                        transition={{ duration: 0.14 }}
                        className="absolute bottom-full mb-2 left-0 w-72 bg-zinc-900/95 backdrop-blur-xl border border-white/10 rounded-2xl shadow-2xl p-3.5 z-50 select-none pointer-events-auto"
                      >
                        <div className="flex items-center justify-between text-xs">
                          <div>
                            <span className="font-semibold text-zinc-100">{contextStats.percent}%</span>{' '}
                            <span className="text-zinc-400">of context used</span>
                          </div>
                          <span className="font-mono text-zinc-200">
                            ~{contextStats.totalLabel} / {contextStats.maxLabel}
                          </span>
                        </div>

                        {/* Segmented Progress Bar */}
                        <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden flex my-3 gap-[1px]">
                          <div
                            className="h-full bg-zinc-400 transition-all duration-300"
                            style={{ width: `${Math.max(contextStats.systemPct, 2)}%` }}
                          />
                          <div
                            className="h-full bg-violet-400 transition-all duration-300"
                            style={{ width: `${Math.max(contextStats.toolPct, 2)}%` }}
                          />
                          {contextStats.msgTokens > 0 && (
                            <div
                              className="h-full bg-blue-400 transition-all duration-300"
                              style={{ width: `${Math.max(contextStats.msgPct, 2)}%` }}
                            />
                          )}
                        </div>

                        {/* Breakdown Rows */}
                        <div className="space-y-2 text-xs">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2 text-zinc-400">
                              <span className="w-2.5 h-2.5 rounded-[3px] bg-zinc-400 inline-block flex-shrink-0" />
                              <span>System prompt</span>
                            </div>
                            <span className="font-mono text-zinc-300">~{contextStats.systemLabel}</span>
                          </div>

                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2 text-zinc-400">
                              <span className="w-2.5 h-2.5 rounded-[3px] bg-violet-400 inline-block flex-shrink-0" />
                              <span>Tool definitions</span>
                            </div>
                            <span className="font-mono text-zinc-300">~{contextStats.toolLabel}</span>
                          </div>

                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2 text-zinc-400">
                              <span className="w-2.5 h-2.5 rounded-[3px] bg-blue-400 inline-block flex-shrink-0" />
                              <span>Messages</span>
                            </div>
                            <span className="font-mono text-zinc-300">~{contextStats.msgLabel}</span>
                          </div>
                        </div>

                        {/* Warning when context is high (>= 65%) */}
                        {contextStats.percent >= 65 && (
                          <div className="mt-3 pt-2.5 border-t border-white/5 flex items-center gap-2 text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded-xl px-2.5 py-1.5">
                            <span className="text-amber-400 flex-shrink-0">⚠️</span>
                            <span>Quality may decline as limit nears</span>
                          </div>
                        )}

                        {/* Compact Conversation Action */}
                        <div className="mt-3 pt-2.5 border-t border-white/10 space-y-1.5">
                          <button
                            type="button"
                            onClick={async () => {
                              setIsContextPopoverOpen(false);
                              await compactConversation();
                            }}
                            disabled={isCompacting || isStreaming || messages.length < 2}
                            className={cn(
                              'w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-all select-none cursor-pointer',
                              isCompacting
                                ? 'bg-violet-600/30 text-violet-300 border border-violet-500/40 cursor-wait'
                                : messages.length < 2
                                ? 'bg-white/5 text-zinc-500 border border-white/5 cursor-not-allowed opacity-60'
                                : contextStats.percent >= 65
                                ? 'bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white shadow-lg shadow-violet-600/25 active:scale-[0.98]'
                                : 'bg-white/10 hover:bg-white/15 text-zinc-200 border border-white/10 active:scale-[0.98]'
                            )}
                          >
                            {isCompacting ? (
                              <>
                                <Loader2 size={13} className="animate-spin text-violet-300" />
                                <span>Compacting conversation…</span>
                              </>
                            ) : (
                              <>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-current opacity-80">
                                  <path d="M4 14h6" />
                                  <path d="M4 10h6" />
                                  <path d="M14 4v6" />
                                  <path d="M10 4v6" />
                                  <path d="M14 20v-6" />
                                  <path d="M10 20v-6" />
                                  <path d="M20 10h-6" />
                                  <path d="M20 14h-6" />
                                </svg>
                                <span>Compact Conversation</span>
                              </>
                            )}
                          </button>
                          <div className="text-[10px] text-zinc-400 text-center font-mono">
                            or type <span className="text-zinc-300 font-semibold">/compact</span> in chat
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>

              {/* Right: Send / Stop button */}
              <div className="flex items-center gap-2">
                {isParsing ? (
                  <div className="p-2 rounded-xl bg-violet-600/20 text-violet-400 border border-violet-500/40 flex items-center gap-1.5 text-xs font-medium px-3">
                    <Loader2 size={14} className="animate-spin" />
                    <span>Reading…</span>
                  </div>
                ) : isCompacting ? (
                  <div className="p-2 rounded-xl bg-violet-600/20 text-violet-300 border border-violet-500/40 flex items-center gap-1.5 text-xs font-medium px-3">
                    <Loader2 size={14} className="animate-spin text-violet-300" />
                    <span>Compacting…</span>
                  </div>
                ) : (isStreaming && !isSpeaking) ? (
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.92 }}
                    onClick={() => interruptAiSpeech(true)}
                    className="p-2 rounded-xl bg-red-500/20 text-red-400 border border-red-500/40 hover:bg-red-500/30 transition-colors flex items-center gap-1.5 px-3 shadow-[0_0_12px_rgba(239,68,68,0.25)] animate-pulse"
                    title="Stop generation (Esc)"
                  >
                    <Square size={13} className="fill-red-400" />
                    <span className="text-xs font-semibold">Stop</span>
                  </motion.button>
                ) : (
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.92 }}
                    onClick={() => handleSend()}
                    disabled={!input.trim() && attachments.length === 0}
                    className={cn(
                      'p-2 rounded-xl transition-all duration-300',
                      !input.trim() && attachments.length === 0
                        ? 'text-zinc-600 cursor-not-allowed bg-transparent'
                        : 'bg-violet-600 text-white hover:bg-violet-500 shadow-[0_0_16px_rgba(124,58,237,0.4)]'
                    )}
                    title="Send message (Enter)"
                  >
                    <Send size={15} />
                  </motion.button>
                )}
              </div>
            </div>
          </div>
          <p className="text-center text-[10px] text-zinc-700 mt-1">
            Morfeus may make mistakes. Verify important information.
          </p>
        </div>
      </div>

      {/* Tool Approval Modal */}
      <AnimatePresence>
        {pendingApproval && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 max-w-md w-full shadow-2xl flex flex-col gap-4"
            >
              <div className="flex items-center gap-3 text-amber-400">
                <AlertTriangle size={24} />
                <h3 className="text-lg font-medium text-white">Action Requires Approval</h3>
              </div>
              
              <p className="text-sm text-zinc-300">
                Morfeus is attempting to execute a potentially destructive action. Do you approve?
              </p>

              <div className="bg-black/50 border border-white/5 rounded-lg p-3 overflow-x-auto text-xs font-mono text-zinc-300">
                <div className="text-violet-400 mb-1">{pendingApproval.toolName}</div>
                <pre>{JSON.stringify(pendingApproval.args, null, 2)}</pre>
              </div>

              <div className="flex items-center justify-between gap-2 mt-2">
                <button
                  onClick={() => pendingApproval.resolve(false)}
                  className="px-3.5 py-2 rounded-lg text-xs font-medium text-zinc-400 hover:text-white hover:bg-white/5 transition-colors"
                >
                  Deny
                </button>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      setAutoApprove(true);
                      pendingApproval.resolve(true);
                    }}
                    className="px-3 py-2 rounded-lg text-xs font-medium bg-amber-500/15 text-amber-300 border border-amber-500/40 hover:bg-amber-500/25 transition-colors flex items-center gap-1.5 shadow-sm shadow-amber-500/10"
                    title="Approve this command and automatically approve subsequent commands for this session"
                  >
                    <ShieldCheck size={14} className="text-amber-400" />
                    Always Approve (Session)
                  </button>
                  <button
                    onClick={() => pendingApproval.resolve(true)}
                    className="px-3.5 py-2 rounded-lg text-xs font-medium bg-zinc-800 text-zinc-200 border border-zinc-700 hover:bg-zinc-700 transition-colors flex items-center gap-1.5"
                  >
                    <Check size={14} />
                    Approve Once
                  </button>
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

const EmptyState: React.FC = () => {
  const chatMode = useChatStore((s) => s.chatMode);
  const projectPath = useProjectStore((s) => s.activeProjectPath);
  const isCoder = chatMode === 'agent' && !!projectPath;

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      className="flex flex-col items-center justify-center h-full text-center py-20"
    >
      <div
        className={cn(
          'w-16 h-16 rounded-2xl border flex items-center justify-center mb-4',
          isCoder ? 'bg-indigo-500/15 border-indigo-500/30' : 'bg-violet-600/20 border-violet-500/30'
        )}
      >
        {isCoder ? (
          <Code2 size={30} className="text-indigo-400" />
        ) : (
          <svg
            width="32"
            height="32"
            viewBox="0 0 32 32"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            className="text-violet-400"
          >
            <path
              d="M16 4C9.373 4 4 9.373 4 16s5.373 12 12 12 12-5.373 12-12S22.627 4 16 4z"
              fill="currentColor"
              fillOpacity="0.2"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <path d="M11 16h10M16 11v10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        )}
      </div>
      <h2 className="text-lg font-semibold text-zinc-300 mb-2">
        {isCoder ? `Working in ${projectNameFromPath(projectPath!)}` : 'Start a conversation'}
      </h2>
      <p className="text-sm text-zinc-600 max-w-sm">
        {isCoder
          ? 'Describe a task — the agent can search, read and edit files, and run commands inside this project.'
          : 'Type a message below or hold the microphone button to speak. Connect to your LLM server in Settings.'}
      </p>
    </motion.div>
  );
};
