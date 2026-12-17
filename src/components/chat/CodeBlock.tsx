import React, { useState } from 'react';
import { Check, Copy, Code2, Save } from 'lucide-react';
import { useCanvasStore } from '@/stores/canvasStore';
import { useChatStore } from '@/stores/chatStore';
import { useProjectStore } from '@/stores/projectStore';
import { tauriApi } from '@/lib/tauri';

interface CodeBlockProps {
  language: string;
  code: string;
  children?: React.ReactNode;
}

export const CodeBlock: React.FC<CodeBlockProps> = ({ language, code, children }) => {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const activeProjectPath = useProjectStore((s) => s.activeProjectPath);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard not available
    }
  };

  const handleOpenInCanvas = () => {
    useCanvasStore.getState().loadCodeSnippet(code, language);
    useChatStore.getState().openRightPanelTab('code');
  };

  const handleSaveToProject = async () => {
    if (!activeProjectPath) return;
    let defaultFilename = 'index.html';
    const lang = (language || '').toLowerCase();
    if (lang === 'python' || lang === 'py' || (code.includes('import ') && code.includes('def '))) {
      defaultFilename = 'main.py';
    } else if (lang === 'javascript' || lang === 'js') {
      defaultFilename = 'app.js';
    } else if (lang === 'typescript' || lang === 'ts' || lang === 'tsx') {
      defaultFilename = 'src/App.tsx';
    } else if (lang === 'css') {
      defaultFilename = 'style.css';
    } else if (lang === 'rust' || lang === 'rs') {
      defaultFilename = 'src/main.rs';
    } else if (lang === 'json') {
      defaultFilename = 'config.json';
    }

    const sep = activeProjectPath.includes('\\') ? '\\' : '/';
    const targetPath = `${activeProjectPath.replace(/[\\/]+$/, '')}${sep}${defaultFilename}`;
    try {
      await tauriApi.writeToFile(targetPath, code);
      useCanvasStore.getState().openFileInCanvas(targetPath, code);
      useProjectStore.getState().refreshProject();
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      console.error('Failed to save code to project:', err);
    }
  };

  return (
    <div className="group relative my-3 rounded-lg overflow-hidden border border-white/10 bg-zinc-900/80">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 bg-white/5 border-b border-white/10">
        <span className="text-xs font-mono text-zinc-400 uppercase tracking-wider">
          {language || 'plaintext'}
        </span>
        <div className="flex items-center gap-2.5 opacity-0 group-hover:opacity-100 transition-opacity">
          {activeProjectPath && (
            <button
              onClick={handleSaveToProject}
              className="flex items-center gap-1 text-xs text-zinc-400 hover:text-emerald-300 transition-colors"
              title={`Save directly to project (${activeProjectPath})`}
            >
              {saved ? (
                <>
                  <Check size={12} className="text-emerald-400" />
                  <span className="text-emerald-400">Saved!</span>
                </>
              ) : (
                <>
                  <Save size={12} className="text-emerald-400" />
                  <span>Save to Project</span>
                </>
              )}
            </button>
          )}
          <button
            onClick={handleOpenInCanvas}
            className="flex items-center gap-1 text-xs text-zinc-400 hover:text-indigo-300 transition-colors"
            title="Inspect & run in Editor (Ctrl+\)"
          >
            <Code2 size={12} className="text-indigo-400" />
            <span>Editor</span>
          </button>
          <button
            onClick={handleCopy}
            className="flex items-center gap-1 text-xs text-zinc-400 hover:text-white transition-colors"
            title="Copy code"
          >
            {copied ? (
              <>
                <Check size={12} className="text-emerald-400" />
                <span className="text-emerald-400">Copied!</span>
              </>
            ) : (
              <>
                <Copy size={12} />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Code */}
      <pre className="overflow-x-auto p-4 text-sm leading-relaxed">
        <code className={language ? `language-${language}` : ''}>{children || code}</code>
      </pre>
    </div>
  );
};
