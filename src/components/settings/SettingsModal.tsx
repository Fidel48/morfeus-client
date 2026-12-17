import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X, Server, Mic, Volume2, Check, AlertCircle,
  Loader2, RefreshCw, ChevronDown, ChevronUp, Zap, Bug, FolderOpen, Terminal, Copy, FileText,
  Plug, Plus, Trash2, PlugZap, ChevronRight, WifiOff, Play, Square, Atom, HelpCircle, Search, Sparkles,
  Layers, Database, Globe, Brain, Box, AudioLines, Download,
} from 'lucide-react';
import { MCP_PRESETS, McpPreset } from '@/lib/mcpPresets';
import { useSettingsStore, PROVIDER_PRESETS, DEFAULT_PROVIDERS, ConfiguredModelOption } from '@/stores/settingsStore';
import { useMcpStore } from '@/stores/mcpStore';
import { useVoiceStore } from '@/stores/voiceStore';
import { testConnection, fetchModels } from '@/lib/api';
import { tauriApi } from '@/lib/tauri';
import { cn } from '@/lib/utils';
import { KOKORO_VOICES, PHONON_VOICES, PHONON_EXTRA_VOICES, DEFAULT_KOKORO_VOICE, kokoroSpeak, kokoroPreview, kokoroStop, getEngineState, speechQueue } from '@/lib/kokoroTts';
import { Model, AppSettings, McpServerConfig, ModelProviderConfig, ModelCatalogItem } from '@/types';

type SettingsTab = 'connection' | 'parameters' | 'voice' | 'developer' | 'mcp';

const isDeepSeekR1Model = (id?: string) => {
  if (!id) return false;
  const s = id.toLowerCase();
  return s.includes('deepseek-r1') || s.includes('deepseek_r1') || (s.includes('deepseek') && s.includes('r1'));
};

export const SettingsModal: React.FC = () => {
  const { settings, isSettingsOpen, updateSettings, saveToBackend, closeSettings } = useSettingsStore();
  const { availableVoices, setAvailableVoices } = useVoiceStore();

  const [tab, setTab] = useState<SettingsTab>('connection');
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'ok' | 'error'>('idle');
  const [testMessage, setTestMessage] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [showLogsModal, setShowLogsModal] = useState(false);

  // Load voices when modal opens
  useEffect(() => {
    if (isSettingsOpen && availableVoices.length === 0) {
      tauriApi.getVoices().then(setAvailableVoices).catch(console.error);
    }
  }, [isSettingsOpen, availableVoices.length, setAvailableVoices]);

  // Auto-load models if we already have a working URL saved
  useEffect(() => {
    if (isSettingsOpen && settings.base_url && models.length === 0) {
      handleConnectAndLoad();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSettingsOpen]);

  const handleConnectAndLoad = useCallback(async () => {
    if (!settings.base_url) return;
    setTestStatus('testing');
    setTestMessage('');
    setLoadingModels(true);

    try {
      // Test connection
      const result = await testConnection(settings.base_url, settings.api_key);
      if (!result.success) {
        setTestStatus('error');
        setTestMessage(result.message);
        return;
      }
      setTestStatus('ok');

      // Immediately load model list
      const m = await fetchModels(settings.base_url, settings.api_key);
      setModels(m);
      setTestMessage(`Connected — ${m.length} model${m.length !== 1 ? 's' : ''} available`);
    } catch (e) {
      setTestStatus('error');
      setTestMessage((e as Error).message || 'Connection failed');
    } finally {
      setLoadingModels(false);
    }
  }, [settings.base_url, settings.api_key]);

  const handleSave = async () => {
    await saveToBackend();
    closeSettings();
  };

  return (
    <AnimatePresence>
      {isSettingsOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={closeSettings}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40"
          />

          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.15 }}
            className="fixed inset-0 flex items-center justify-center z-50 p-4"
          >
            <div className="w-full max-w-lg bg-zinc-950 border border-white/10 rounded-2xl shadow-2xl shadow-black/60 overflow-hidden">
              {/* Header */}
              <div className="flex items-center justify-between px-5 py-4 border-b border-white/8">
                <div>
                  <h2 className="text-sm font-semibold text-white">Settings</h2>
                  <p className="text-xs text-zinc-600 mt-0.5">Configure your LLM connection and voice</p>
                </div>
                <button
                  onClick={closeSettings}
                  className="p-1.5 rounded-lg text-zinc-600 hover:text-white hover:bg-white/8 transition-colors"
                >
                  <X size={15} />
                </button>
              </div>

              {/* Tabs */}
              <div className="flex gap-1 px-5 pt-3 flex-wrap">
                <TabBtn icon={<Server size={13} />} label="Connection" active={tab === 'connection'} onClick={() => setTab('connection')} />
                <TabBtn icon={<Zap size={13} />} label="Parameters" active={tab === 'parameters'} onClick={() => setTab('parameters')} />
                <TabBtn icon={<Mic size={13} />} label="Voice" active={tab === 'voice'} onClick={() => setTab('voice')} />
                <TabBtn icon={<Bug size={13} />} label="Developer" active={tab === 'developer'} onClick={() => setTab('developer')} />
                <TabBtn icon={<Plug size={13} />} label="MCP Servers" active={tab === 'mcp'} onClick={() => setTab('mcp')} />
              </div>

              {/* Content */}
              <div className="px-5 py-4 space-y-4 max-h-[480px] overflow-y-auto">
                {tab === 'connection' && (
                  <ConnectionTab
                    settings={settings}
                    updateSettings={updateSettings}
                    testStatus={testStatus}
                    testMessage={testMessage}
                    onConnectAndLoad={handleConnectAndLoad}
                    loadingModels={loadingModels}
                    models={models}
                  />
                )}
                {tab === 'parameters' && (
                  <ParametersTab
                    settings={settings}
                    updateSettings={updateSettings}
                  />
                )}
                {tab === 'voice' && (
                  <VoiceTab
                    settings={settings}
                    updateSettings={updateSettings}
                    availableVoices={availableVoices}
                  />
                )}
                {tab === 'developer' && (
                  <DeveloperTab
                    settings={settings}
                    updateSettings={updateSettings}
                    onOpenLogsModal={() => setShowLogsModal(true)}
                  />
                )}
                {tab === 'mcp' && <McpTab />}
              </div>

              {/* Footer */}
              <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-white/8">
                <button
                  onClick={closeSettings}
                  className="px-4 py-2 text-xs text-zinc-400 hover:text-white hover:bg-white/8 rounded-lg transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSave}
                  className="px-4 py-2 text-xs bg-violet-600 hover:bg-violet-500 text-white rounded-lg transition-colors font-medium shadow-[0_0_12px_rgba(124,58,237,0.3)]"
                >
                  Save & Close
                </button>
              </div>
            </div>
          </motion.div>

          <LogViewerModal isOpen={showLogsModal} onClose={() => setShowLogsModal(false)} />
        </>
      )}
    </AnimatePresence>
  );
};

// ─── Sub-components ──────────────────────────────────────────────────────────

const TabBtn: React.FC<{ icon: React.ReactNode; label: string; active: boolean; onClick: () => void }> = ({
  icon, label, active, onClick
}) => (
  <button
    onClick={onClick}
    className={cn(
      'flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs transition-all',
      active ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30' : 'text-zinc-500 hover:text-zinc-300'
    )}
  >
    {icon}{label}
  </button>
);

const Field: React.FC<{ label: string; children: React.ReactNode; hint?: string }> = ({ label, children, hint }) => (
  <div>
    <label className="block text-xs text-zinc-400 font-medium mb-1.5">{label}</label>
    {children}
    {hint && <p className="text-[10px] text-zinc-600 mt-1">{hint}</p>}
  </div>
);

const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  (props, ref) => (
    <input
      ref={ref}
      {...props}
      className={cn(
        "w-full px-3 py-2 text-sm bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50 focus:bg-white/8 transition-colors",
        props.className
      )}
    />
  )
);
Input.displayName = 'Input';

// ─── Format Friendly Display Names ──────────────────────────────────────────

function formatFriendlyModelName(id: string): string {
  const parts = id.split('/');
  if (parts.length === 2) {
    const org = parts[0].charAt(0).toUpperCase() + parts[0].slice(1).replace(/[-_]/g, ' ');
    const model = parts[1]
      .replace(/:free$/, ' (Free)')
      .replace(/-it$/, '')
      .replace(/-instruct$/, '')
      .split(/[-_]/)
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(' ');
    return `${org}: ${model}`;
  }
  return id;
}

// ─── Choose Models To Add Modal (Matching User Screenshot) ───────────────────

interface ModelPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  availableModels: Model[];
  existingModels: ModelCatalogItem[];
  onSaveSelected: (selectedModels: ModelCatalogItem[]) => void;
}

const ModelPickerModal: React.FC<ModelPickerModalProps> = ({
  isOpen,
  onClose,
  availableModels,
  existingModels,
  onSaveSelected,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<'all' | 'free' | 'reasoning' | 'selected'>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const existingModelsMap = useMemo(
    () => new Map(existingModels.map((m) => [m.id, m])),
    [existingModels]
  );
  const existingModelIds = useMemo(
    () => new Set(existingModels.map((m) => m.id)),
    [existingModels]
  );

  // Initialize selectedIds with currently existing models when modal opens
  useEffect(() => {
    if (isOpen) {
      setSearchQuery('');
      setActiveFilter('all');
      setSelectedIds(new Set(existingModelIds));
    }
  }, [isOpen, existingModelIds]);

  // Combined models to display: fetched models + any existing custom models not in the fetched list
  const displayModels = useMemo<Model[]>(() => {
    const list = [...availableModels];
    const knownIds = new Set(availableModels.map((m) => m.id));
    for (const [id] of existingModelsMap) {
      if (!knownIds.has(id)) {
        list.push({ id, object: 'model' });
        knownIds.add(id);
      }
    }
    return list;
  }, [availableModels, existingModelsMap]);

  const filtered = useMemo(() => {
    return displayModels.filter((m) => {
      const idLower = m.id.toLowerCase();
      if (activeFilter === 'free' && !idLower.includes('free')) {
        return false;
      }
      if (activeFilter === 'reasoning' && !isDeepSeekR1Model(m.id)) {
        return false;
      }
      if (activeFilter === 'selected' && !selectedIds.has(m.id)) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        return idLower.includes(q);
      }
      return true;
    });
  }, [displayModels, activeFilter, searchQuery, selectedIds]);

  const allVisibleSelected =
    filtered.length > 0 && filtered.every((m) => selectedIds.has(m.id));

  const handleToggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const m of filtered) {
          next.delete(m.id);
        }
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const m of filtered) {
          next.add(m.id);
        }
        return next;
      });
    }
  };

  const handleToggleModel = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleConfirm = () => {
    const selectedModels: ModelCatalogItem[] = [];
    for (const id of selectedIds) {
      const existing = existingModelsMap.get(id);
      if (existing) {
        selectedModels.push(existing);
      } else {
        selectedModels.push({
          id,
          name: formatFriendlyModelName(id),
        });
      }
    }
    onSaveSelected(selectedModels);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 8 }}
        className="w-full max-w-md bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl p-5 flex flex-col gap-3.5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">Choose models to add</h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              These are the models this provider has available. Select only the ones you want.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/5 transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        {/* Search bar & Select all */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search models (e.g. free, gemma, claude)"
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white/5 border border-white/10 rounded-xl text-zinc-200 placeholder-zinc-500 outline-none focus:border-violet-500/50"
              autoFocus
            />
          </div>
          <button
            type="button"
            onClick={handleToggleSelectAll}
            className="text-xs font-medium text-zinc-300 hover:text-white px-2 py-1.5 rounded-lg hover:bg-white/5 whitespace-nowrap transition-colors"
          >
            {allVisibleSelected ? 'Deselect all' : 'Select all'}
          </button>
        </div>

        {/* Filter Chips */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setActiveFilter('all')}
            className={cn(
              'px-2.5 py-1 text-[11px] rounded-lg transition-colors font-medium',
              activeFilter === 'all'
                ? 'bg-violet-600/30 text-violet-300 border border-violet-500/40'
                : 'bg-white/5 text-zinc-400 hover:text-zinc-200'
            )}
          >
            All ({displayModels.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveFilter('free')}
            className={cn(
              'px-2.5 py-1 text-[11px] rounded-lg transition-colors font-medium flex items-center gap-1',
              activeFilter === 'free'
                ? 'bg-emerald-600/30 text-emerald-300 border border-emerald-500/40'
                : 'bg-white/5 text-zinc-400 hover:text-zinc-200'
            )}
          >
            Free (:free)
          </button>
          <button
            type="button"
            onClick={() => setActiveFilter('reasoning')}
            className={cn(
              'px-2.5 py-1 text-[11px] rounded-lg transition-colors font-medium',
              activeFilter === 'reasoning'
                ? 'bg-indigo-600/30 text-indigo-300 border border-indigo-500/40'
                : 'bg-white/5 text-zinc-400 hover:text-zinc-200'
            )}
          >
            Reasoning / R1
          </button>
          <button
            type="button"
            onClick={() => setActiveFilter('selected')}
            className={cn(
              'px-2.5 py-1 text-[11px] rounded-lg transition-colors font-medium',
              activeFilter === 'selected'
                ? 'bg-violet-600/40 text-violet-200 border border-violet-500/50'
                : 'bg-white/5 text-zinc-400 hover:text-zinc-200'
            )}
          >
            Selected ({selectedIds.size})
          </button>
        </div>

        {/* Checkbox List */}
        <div className="max-h-64 overflow-y-auto space-y-1 pr-1 custom-scrollbar border border-white/5 rounded-xl p-1 bg-black/20">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500">
              No matching models found.
            </div>
          ) : (
            filtered.map((m) => {
              const isChecked = selectedIds.has(m.id);
              const isFree = m.id.toLowerCase().includes('free');
              const isR1 = isDeepSeekR1Model(m.id);

              return (
                <label
                  key={m.id}
                  className={cn(
                    'flex items-center gap-2.5 px-3 py-2 rounded-xl cursor-pointer text-xs transition-colors select-none',
                    isChecked
                      ? 'bg-violet-500/15 text-white border border-violet-500/25'
                      : 'hover:bg-white/5 text-zinc-300 border border-transparent'
                  )}
                >
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => handleToggleModel(m.id)}
                    className="w-3.5 h-3.5 rounded border-zinc-600 text-violet-600 focus:ring-0 focus:ring-offset-0 bg-zinc-800 cursor-pointer"
                  />
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span className="font-mono text-[11px] truncate">{m.id}</span>
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    {isFree && (
                      <span className="px-1.5 py-0.2 rounded text-[9px] bg-emerald-500/20 text-emerald-300 font-sans border border-emerald-500/30">
                        FREE
                      </span>
                    )}
                    {isR1 && (
                      <span className="px-1.5 py-0.2 rounded text-[9px] bg-indigo-500/20 text-indigo-300 font-sans border border-indigo-500/30">
                        R1
                      </span>
                    )}
                  </div>
                </label>
              );
            })
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/8">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs text-zinc-400 hover:text-white rounded-lg transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            className="px-4 py-1.5 text-xs bg-white text-zinc-950 font-medium rounded-lg hover:bg-zinc-200 transition-colors shadow-sm"
          >
            {selectedIds.size === 0
              ? 'Clear Catalog (0 selected)'
              : `Apply Selection (${selectedIds.size} model${selectedIds.size !== 1 ? 's' : ''})`}
          </button>
        </div>
      </motion.div>
    </div>
  );
};

// ─── Provider Edit Card (Matching User Screenshot 2) ──────────────────────────

interface ProviderEditorProps {
  provider: ModelProviderConfig;
  onCancel: () => void;
  onApply: (updated: ModelProviderConfig) => void;
}

const ProviderEditor: React.FC<ProviderEditorProps> = ({ provider, onCancel, onApply }) => {
  const [name, setName] = useState(provider.name);
  const [apiKey, setApiKey] = useState(provider.api_key || '');
  const [baseUrl, setBaseUrl] = useState(provider.base_url);
  const [models, setModels] = useState<ModelCatalogItem[]>([...provider.models]);
  const [showCustomSettings, setShowCustomSettings] = useState(true);
  const [isFetching, setIsFetching] = useState(false);
  const [fetchFeedback, setFetchFeedback] = useState<string | null>(null);

  // Model picker modal state
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [fetchedModelsList, setFetchedModelsList] = useState<Model[]>([]);

  const handleAddModel = () => {
    setModels((prev) => [...prev, { id: '', name: '' }]);
  };

  const handleUpdateModel = (index: number, patch: Partial<ModelCatalogItem>) => {
    setModels((prev) => prev.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  };

  const handleDeleteModel = (index: number) => {
    setModels((prev) => prev.filter((_, i) => i !== index));
  };

  const handleRestoreDefaults = () => {
    const preset = PROVIDER_PRESETS.find(
      (p) => p.type === provider.type || p.name.toLowerCase() === provider.name.toLowerCase()
    );
    if (preset) {
      setModels([...preset.defaultModels]);
      setBaseUrl(preset.base_url);
      setFetchFeedback('Restored default model catalog.');
      setTimeout(() => setFetchFeedback(null), 3000);
    }
  };

  const handleFetchModels = async () => {
    setIsFetching(true);
    setFetchFeedback(null);
    try {
      const fetched = await fetchModels(baseUrl, apiKey);
      setFetchedModelsList(fetched);
      setShowModelPicker(true);
    } catch (e) {
      setFetchFeedback(`Fetch failed: ${(e as Error).message}`);
    } finally {
      setIsFetching(false);
    }
  };

  const handleSaveSelectedModels = (selectedList: ModelCatalogItem[]) => {
    setModels(selectedList);
    setFetchFeedback(`Updated catalog: ${selectedList.length} model${selectedList.length !== 1 ? 's' : ''} selected.`);
    setTimeout(() => setFetchFeedback(null), 4000);
  };

  const handleApply = () => {
    const cleanedModels = models.filter((m) => m.id.trim().length > 0);
    onApply({
      ...provider,
      name,
      api_key: apiKey,
      base_url: baseUrl,
      models: cleanedModels,
    });
  };

  return (
    <div className="bg-zinc-950/70 border border-white/10 rounded-2xl p-4 space-y-4">
      {/* Title / Name */}
      <div className="flex items-center justify-between">
        {provider.is_custom ? (
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="text-sm font-semibold bg-white/5 border border-white/10 rounded-lg px-2.5 py-1 text-zinc-100 outline-none focus:border-violet-500/50"
            placeholder="Provider name"
          />
        ) : (
          <h3 className="text-sm font-semibold text-zinc-100">{name}</h3>
        )}
      </div>

      {/* API Key */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 text-xs text-zinc-400">
          <span>API key</span>
          <span title="Optional for local models like Ollama or LM Studio. Required for cloud providers like OpenRouter or DeepSeek.">
            <HelpCircle size={12} className="text-zinc-500 hover:text-zinc-300 cursor-help" />
          </span>
        </div>
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Leave blank to use saved credentials"
          className="w-full px-3 py-2 text-xs bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
        />
      </div>

      {/* Customized settings dropdown */}
      <div className="border border-white/8 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowCustomSettings(!showCustomSettings)}
          className="w-full flex items-center justify-between px-3 py-2 text-xs text-zinc-300 bg-white/[0.02] hover:bg-white/[0.05] transition-colors"
        >
          <div className="flex items-center gap-1.5">
            {showCustomSettings ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>Customized settings</span>
          </div>
        </button>

        {showCustomSettings && (
          <div className="p-3 bg-white/[0.01] border-t border-white/8 space-y-2">
            <label className="block text-[11px] text-zinc-400">Base URL</label>
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://..."
              className="w-full px-3 py-2 text-xs font-mono bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
            />
          </div>
        )}
      </div>

      {/* Models Section */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-xs font-semibold text-zinc-200">Models ({models.length})</div>
            <div className="text-[10px] text-zinc-500">Customized model catalog</div>
          </div>
          <div className="flex items-center gap-2.5 text-xs">
            {models.length > 0 && (
              <button
                type="button"
                onClick={() => setModels([])}
                className="text-zinc-500 hover:text-red-400 text-[11px] transition-colors"
                title="Clear all models from catalog"
              >
                Clear all
              </button>
            )}
            <button
              type="button"
              onClick={handleRestoreDefaults}
              className="text-zinc-400 hover:text-zinc-200 text-[11px] transition-colors"
            >
              Restore defaults
            </button>
            <button
              type="button"
              onClick={handleFetchModels}
              disabled={isFetching}
              className="text-violet-400 hover:text-violet-300 text-[11px] flex items-center gap-1 transition-colors disabled:opacity-50 font-medium"
            >
              {isFetching && <Loader2 size={11} className="animate-spin" />}
              Fetch available models
            </button>
          </div>
        </div>

        {fetchFeedback && (
          <div className="text-[11px] px-2.5 py-1.5 rounded-lg bg-violet-500/10 border border-violet-500/20 text-violet-300">
            {fetchFeedback}
          </div>
        )}

        {/* Model rows or empty state */}
        {models.length === 0 ? (
          <div className="py-5 px-4 text-center border border-dashed border-white/10 rounded-xl bg-white/[0.01]">
            <p className="text-xs text-zinc-400 font-medium">No models selected for this provider yet.</p>
            <p className="text-[11px] text-zinc-500 mt-1">
              Click &quot;Fetch available models&quot; to pick models or &quot;Add model&quot; below.
            </p>
          </div>
        ) : (
          <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1 custom-scrollbar">
            {models.map((m, idx) => (
              <div key={idx} className="flex items-center gap-2 bg-white/[0.02] border border-white/8 rounded-xl p-1.5">
                <input
                  type="text"
                  value={m.id}
                  onChange={(e) => handleUpdateModel(idx, { id: e.target.value })}
                  placeholder="Model ID (e.g. google/gemma-4-31b-it:free)"
                  className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-white/5 border border-white/8 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                />
                <input
                  type="text"
                  value={m.name || ''}
                  onChange={(e) => handleUpdateModel(idx, { name: e.target.value })}
                  placeholder="Display Name (e.g. Google: Gemma 4 31B)"
                  className="flex-1 px-2.5 py-1.5 text-xs bg-white/5 border border-white/8 rounded-lg text-zinc-300 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                />
                <ChevronRight size={13} className="text-zinc-600 flex-shrink-0" />
                <button
                  type="button"
                  onClick={() => handleDeleteModel(idx)}
                  className="p-1.5 text-zinc-500 hover:text-red-400 hover:bg-white/5 rounded-lg transition-colors flex-shrink-0"
                  title="Remove model"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* + Add model */}
        <button
          type="button"
          onClick={handleAddModel}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl transition-colors"
        >
          <Plus size={12} />
          <span>Add model</span>
        </button>
      </div>

      {/* Bottom Actions */}
      <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/8">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 text-xs text-zinc-400 hover:text-white rounded-lg transition-colors"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleApply}
          className="px-4 py-1.5 text-xs bg-white text-zinc-950 font-medium hover:bg-zinc-200 rounded-lg transition-colors shadow-sm"
        >
          Apply
        </button>
      </div>

      {/* Selective Model Picker Modal */}
      <ModelPickerModal
        isOpen={showModelPicker}
        onClose={() => setShowModelPicker(false)}
        availableModels={fetchedModelsList}
        existingModels={models}
        onSaveSelected={handleSaveSelectedModels}
      />
    </div>
  );
};

// ─── ConnectionTab (Matching User Screenshots 1 & 2) ──────────────────────────

const ConnectionTab: React.FC<{
  settings: AppSettings;
  updateSettings: (p: Partial<AppSettings>) => void;
  testStatus: string;
  testMessage: string;
  onConnectAndLoad: () => void;
  loadingModels: boolean;
  models: Model[];
}> = ({ settings, updateSettings, models: availableServerModels }) => {
  const {
    addProvider,
    updateProvider,
    deleteProvider,
    testProviderConnection,
  } = useSettingsStore();

  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [showAddMenu, setShowAddMenu] = useState(false);

  const providers = settings.providers && settings.providers.length > 0 ? settings.providers : DEFAULT_PROVIDERS;

  const editingProvider = providers.find((p) => p.id === editingProviderId);

  const handleSelectPreset = (preset: typeof PROVIDER_PRESETS[0]) => {
    const id = `${preset.type}-${Date.now().toString(36).slice(-4)}`;
    const newProv: ModelProviderConfig = {
      id,
      name: preset.name,
      type: preset.type,
      base_url: preset.base_url,
      api_key: '',
      enabled: true,
      is_custom: preset.is_custom,
      models: [...preset.defaultModels],
      status: 'untested',
    };
    addProvider(newProv);
    setShowAddMenu(false);
    setEditingProviderId(id);
  };

  const handleApplyProvider = (updated: ModelProviderConfig) => {
    updateProvider(updated.id, updated);
    testProviderConnection(updated.id).catch(() => {});
    setEditingProviderId(null);
  };

  return (
    <div className="space-y-5">
      {/* If editing a provider, show ProviderEditor */}
      {editingProvider ? (
        <ProviderEditor
          provider={editingProvider}
          onCancel={() => setEditingProviderId(null)}
          onApply={handleApplyProvider}
        />
      ) : (
        /* Provider List (Matching Screenshot 1) */
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-xs font-semibold text-zinc-200">Model Providers</h3>
              <p className="text-[11px] text-zinc-500">
                Use local servers (Ollama, LM Studio) alongside cloud providers (OpenRouter, DeepSeek).
              </p>
            </div>
          </div>

          {/* Provider Cards */}
          <div className="space-y-2">
            {providers.map((p) => {
              const isOnline = p.status === 'online';
              const isOffline = p.status === 'offline';
              const isTesting = p.status === 'testing';

              return (
                <div
                  key={p.id}
                  className="flex items-center justify-between px-3.5 py-3 rounded-2xl bg-white/[0.03] hover:bg-white/[0.05] border border-white/8 transition-all"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-zinc-200">{p.name}</span>
                    {p.is_custom && (
                      <span className="px-1.5 py-0.2 rounded text-[10px] bg-white/10 text-zinc-400 font-mono">
                        Custom
                      </span>
                    )}
                    {/* Status Dot */}
                    <span
                      title={p.status_message || (isOnline ? 'Online' : isOffline ? 'Offline' : 'Untested')}
                      className={cn(
                        'w-2 h-2 rounded-full transition-all',
                        isOnline && 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]',
                        isOffline && 'bg-red-400 shadow-[0_0_8px_rgba(248,113,113,0.8)]',
                        isTesting && 'bg-amber-400 animate-pulse',
                        !isOnline && !isOffline && !isTesting && 'bg-zinc-600'
                      )}
                    />
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setEditingProviderId(p.id)}
                      className="px-3 py-1 text-xs text-zinc-300 hover:text-white bg-white/5 hover:bg-white/10 border border-white/8 rounded-lg transition-colors font-medium"
                    >
                      Edit
                    </button>
                    {providers.length > 1 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (confirm(`Remove provider "${p.name}"?`)) {
                            deleteProvider(p.id);
                          }
                        }}
                        className="px-2.5 py-1 text-xs text-red-400/80 hover:text-red-300 hover:bg-red-500/10 rounded-lg transition-colors"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* + Add model provider Button */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowAddMenu(!showAddMenu)}
              className="w-full py-2.5 border border-dashed border-white/15 hover:border-violet-500/50 hover:bg-violet-500/5 text-zinc-400 hover:text-zinc-200 rounded-2xl text-xs flex items-center justify-center gap-1.5 transition-all"
            >
              <Plus size={13} />
              <span>Add model provider</span>
            </button>

            {/* Presets selection popover */}
            {showAddMenu && (
              <div className="absolute top-full mt-1.5 left-0 right-0 bg-zinc-950 border border-white/10 rounded-2xl shadow-2xl p-2 z-50 space-y-1">
                <div className="px-2 py-1 text-[10px] uppercase font-semibold text-zinc-500">
                  Select Provider Preset
                </div>
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.type}
                    type="button"
                    onClick={() => handleSelectPreset(preset)}
                    className="w-full flex items-center justify-between px-3 py-2 text-xs text-zinc-300 hover:text-white hover:bg-white/8 rounded-xl text-left transition-colors"
                  >
                    <span className="font-medium">{preset.name}</span>
                    <span className="text-[10px] text-zinc-500 font-mono">{preset.base_url}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}



      {/* Quick reference note */}
      <div className="text-xs text-zinc-500 bg-white/[0.02] border border-white/8 rounded-xl px-3 py-2.5 space-y-1">
        <p className="font-medium text-zinc-400">Multi-Provider Architecture:</p>
        <p>• Local servers like <span className="text-zinc-300">Ollama</span> (<code className="bg-white/8 px-1 rounded">http://localhost:11434/v1</code>) and <span className="text-zinc-300">LM Studio</span> (<code className="bg-white/8 px-1 rounded">http://localhost:1234/v1</code>) run without API keys.</p>
        <p>• Cloud providers (<span className="text-zinc-300">OpenRouter</span>, <span className="text-zinc-300">DeepSeek</span>) use their respective API keys.</p>
        <p>• All providers communicate through standard OpenAI-compatible REST streaming endpoints.</p>
      </div>
    </div>
  );
};

const ParametersTab: React.FC<{
  settings: AppSettings;
  updateSettings: (p: Partial<AppSettings>) => void;
}> = ({ settings, updateSettings }) => (
  <div className="space-y-4">
    <Field label="System Prompt" hint="The core instructions given to the model.">
      <textarea
        value={settings.system_prompt}
        onChange={(e) => updateSettings({ system_prompt: e.target.value })}
        className="w-full px-3 py-2 text-sm bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50 focus:bg-white/8 transition-colors resize-y min-h-[80px]"
      />
    </Field>
    
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <label className="text-xs text-zinc-400 font-medium">Temperature</label>
        <span className="text-xs text-zinc-500 font-mono">{settings.temperature.toFixed(2)}</span>
      </div>
      <input
        type="range"
        min={0}
        max={2}
        step={0.05}
        value={settings.temperature}
        onChange={(e) => updateSettings({ temperature: parseFloat(e.target.value) })}
        className="w-full h-1 bg-zinc-800 rounded-full appearance-none cursor-pointer accent-violet-500"
      />
    </div>

    <Field label="Context Window Length" hint="Max tokens allocated for history + new prompt. Lower values (4K-8K) respond faster and use far less VRAM/RAM.">
      <div className="space-y-2">
        <Input
          type="number"
          value={settings.context_length || ''}
          onChange={(e) => updateSettings({ context_length: parseInt(e.target.value) || 0 })}
          placeholder="8192"
          onBlur={(e) => {
            if (!settings.context_length || settings.context_length < 1024) {
              updateSettings({ context_length: 8192 });
            }
          }}
        />
        {/* Quick Context Presets */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {[
            { label: '8K (Fast)', value: 8192 },
            { label: '16K (Balanced)', value: 16384 },
            { label: '32K (Deep Context)', value: 32768 },
            { label: '64K (Massive Context)', value: 65536 },
          ].map((preset) => (
            <button
              key={preset.value}
              type="button"
              onClick={() => updateSettings({ context_length: preset.value })}
              className={cn(
                'px-2.5 py-1 text-[11px] rounded-md transition-all cursor-pointer border',
                settings.context_length === preset.value
                  ? 'bg-violet-600/25 text-violet-300 border-violet-500/40 font-medium'
                  : 'bg-white/5 text-zinc-400 hover:text-zinc-200 border-white/8 hover:bg-white/8'
              )}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
    </Field>

    <Field label="Max Output Tokens" hint="Maximum tokens the model is allowed to generate per response. Auto dynamically maximizes headroom.">
      <div className="space-y-2">
        <Input
          type="number"
          value={settings.max_tokens === 0 || !settings.max_tokens ? '' : settings.max_tokens}
          onChange={(e) => {
            const val = e.target.value.trim();
            updateSettings({ max_tokens: val === '' ? 0 : Math.max(0, parseInt(val) || 0) });
          }}
          placeholder="Auto (Dynamic Headroom)"
        />
        <div className="flex gap-2">
          {[
            { label: 'Auto (Dynamic)', value: 0 },
            { label: '2048 (Standard)', value: 2048 },
            { label: '4096 (Long Answers)', value: 4096 },
            { label: '8192 (Max Output)', value: 8192 },
          ].map((preset) => (
            <button
              key={preset.value}
              type="button"
              onClick={() => updateSettings({ max_tokens: preset.value })}
              className={cn(
                'px-2.5 py-1 text-[11px] rounded-md transition-all cursor-pointer border',
                (settings.max_tokens === preset.value || (preset.value === 0 && (!settings.max_tokens || settings.max_tokens === 0)))
                  ? 'bg-violet-600/25 text-violet-300 border-violet-500/40 font-medium'
                  : 'bg-white/5 text-zinc-400 hover:text-zinc-200 border-white/8 hover:bg-white/8'
              )}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
    </Field>

    {/* Thinking Mode Toggle */}
    <div className="flex items-center justify-between p-3 bg-white/5 border border-white/8 rounded-xl">
      <div className="space-y-0.5 pr-4">
        <div className="flex items-center gap-2">
          <Atom size={14} className="text-violet-400" />
          <span className="text-xs text-zinc-200 font-medium">Thinking / Reasoning Mode</span>
        </div>
        <p className="text-[10px] text-zinc-500 leading-relaxed">
          Show internal reasoning scratchpad (<code className="text-zinc-400">&lt;think&gt;</code> tokens). Turn OFF to eliminate response delays and reduce token consumption across all models.
        </p>
      </div>
      <button
        type="button"
        onClick={() => updateSettings({ think_enabled: !(settings.think_enabled ?? true) })}
        className={cn(
          'w-11 h-6 rounded-full transition-colors relative flex items-center px-0.5 flex-shrink-0 cursor-pointer',
          (settings.think_enabled ?? true) ? 'bg-violet-600' : 'bg-zinc-800'
        )}
      >
        <span
          className={cn(
            'w-5 h-5 rounded-full bg-white transition-transform shadow-md',
            (settings.think_enabled ?? true) ? 'translate-x-5' : 'translate-x-0'
          )}
        />
      </button>
    </div>
  </div>
);

const VoiceTab: React.FC<{
  settings: AppSettings;
  updateSettings: (p: Partial<AppSettings>) => void;
  availableVoices: string[];
}> = ({ settings, updateSettings }) => {
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [engineStatus, setEngineStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    getEngineState().state
  );
  const [phononStatus, setPhononStatus] = useState<'checking' | 'not_installed' | 'installing' | 'ready' | 'unavailable' | 'error'>('checking');
  const [phononError, setPhononError] = useState<string | null>(null);
  const [phononExpanded, setPhononExpanded] = useState<boolean>(true);
  const [showMorePhonon, setShowMorePhonon] = useState<boolean>(false);
  const [kokoroExpanded, setKokoroExpanded] = useState<boolean>(
    !(settings.tts_voice || '').startsWith('phonon_')
  );

  const syncEngineStatus = useCallback(async () => {
    try {
      const st = await tauriApi.getTtsEnginesStatus();
      if (st.kokoro_ready) {
        setEngineStatus('ready');
        if (!st.phonon_available) {
          setPhononStatus('unavailable');
        } else if (st.phonon_installed || st.phonon_loaded) {
          setPhononStatus('ready');
        } else {
          setPhononStatus('not_installed');
        }
        return;
      }
      setEngineStatus('loading');
      const ok = await tauriApi.startKokoroServer();
      setEngineStatus(ok ? 'ready' : 'error');
      if (ok) {
        const nextSt = await tauriApi.getTtsEnginesStatus();
        if (!nextSt.phonon_available) {
          setPhononStatus('unavailable');
        } else if (nextSt.phonon_installed || nextSt.phonon_loaded) {
          setPhononStatus('ready');
        } else {
          setPhononStatus('not_installed');
        }
      } else {
        setPhononStatus('error');
      }
    } catch {
      setEngineStatus('error');
      setPhononStatus('error');
    }
  }, []);

  useEffect(() => {
    syncEngineStatus();
  }, [syncEngineStatus]);

  const activeVoice = settings.tts_voice || DEFAULT_KOKORO_VOICE;

  const handleInstallPhonon = async (): Promise<boolean> => {
    if (phononStatus === 'installing') return false;
    setPhononError(null);
    setPhononStatus('installing');
    try {
      const st = await tauriApi.installPhononVoices();
      setEngineStatus(st.kokoro_ready ? 'ready' : 'error');
      if (st.phonon_installed || st.phonon_loaded) {
        setPhononStatus('ready');
        setPhononExpanded(true);
        return true;
      }
      setPhononStatus('error');
      setPhononError('Phonon installation did not finish cleanly.');
      return false;
    } catch (err: any) {
      setPhononStatus('error');
      setPhononError(String(err?.message || err || 'Install failed'));
      return false;
    }
  };

  const handleSelectPhononVoice = async (voiceId: string) => {
    updateSettings({ tts_voice: voiceId });
    if (phononStatus !== 'ready') {
      await handleInstallPhonon();
    }
  };

  const handlePreview = async (voiceId: string) => {
    if (previewingId) {
      kokoroStop();
      setPreviewingId(null);
      return;
    }
    if (voiceId.startsWith('phonon_') && phononStatus !== 'ready') {
      const ok = await handleInstallPhonon();
      if (!ok) return;
    }
    setPreviewingId(voiceId);
    try {
      await kokoroPreview(voiceId, settings.tts_rate);
    } finally {
      setPreviewingId(null);
    }
  };

  const visiblePhononVoices = showMorePhonon
    ? [...PHONON_VOICES, ...PHONON_EXTRA_VOICES]
    : PHONON_VOICES;

  return (
    <div className="space-y-4">
      {/* TTS Enable Toggle */}
      <div className="flex items-center justify-between p-3 bg-white/3 rounded-xl border border-white/8">
        <div>
          <p className="text-xs text-zinc-300 font-medium">Text-to-Speech</p>
          <p className="text-[10px] text-zinc-500">AI reads responses aloud using local Phonon or Kokoro neural voices</p>
        </div>
        <button
          onClick={() => {
            const nextTts = !settings.tts_enabled;
            updateSettings({ tts_enabled: nextTts });
            if (!nextTts) {
              speechQueue.stop();
              tauriApi.stopSpeaking().catch(() => {});
            }
          }}
          className={cn(
            'w-10 h-6 rounded-full transition-all relative flex-shrink-0',
            settings.tts_enabled ? 'bg-violet-600' : 'bg-zinc-800 border border-white/10'
          )}
        >
          <div className={cn(
            'absolute top-1 w-4 h-4 rounded-full bg-white transition-all shadow',
            settings.tts_enabled ? 'left-5' : 'left-1'
          )} />
        </button>
      </div>

      {/* Phonon Engine Card (Gradium / Kyutai Mimi — Natural English) */}
      <div className="rounded-xl border border-teal-500/25 bg-teal-950/15 overflow-hidden">
        {/* Header */}
        <div
          onClick={() => setPhononExpanded((prev) => !prev)}
          className="flex items-center gap-3 p-3 border-b border-white/8 cursor-pointer hover:bg-white/[0.02] transition-colors"
        >
          <div className="w-9 h-9 rounded-full bg-teal-500/20 border border-teal-400/40 flex items-center justify-center flex-shrink-0 text-teal-300">
            <AudioLines size={18} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <p className="text-xs font-semibold text-white">Phonon</p>
              {activeVoice.startsWith('phonon_') && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-teal-500/20 text-teal-300 border border-teal-500/30">
                  Active
                </span>
              )}
            </div>
            <p className="text-[10px] font-semibold text-teal-400 uppercase tracking-wide">Natural English</p>
            <p className="text-[10px] text-zinc-400 mt-0.5">8 voices · 164 MB · ~300 MB RAM</p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {phononStatus === 'checking' && (
              <div className="flex items-center gap-1 text-[10px] text-zinc-400">
                <Loader2 size={10} className="animate-spin" />
                Checking…
              </div>
            )}
            {phononStatus === 'installing' && (
              <div className="flex items-center gap-1 text-[10px] text-teal-300">
                <Loader2 size={10} className="animate-spin" />
                Installing…
              </div>
            )}
            {phononStatus === 'ready' && (
              <div className="flex items-center gap-1 text-[10px] text-emerald-400">
                <div className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                Ready
              </div>
            )}
            {phononStatus === 'error' && (
              <span className="flex items-center gap-1 text-[10px] text-red-400">
                <AlertCircle size={10} />
                Error
              </span>
            )}
            {phononExpanded ? (
              <ChevronUp size={14} className="text-zinc-500" />
            ) : (
              <ChevronDown size={14} className="text-zinc-500" />
            )}
          </div>
        </div>

        {phononExpanded && (
          <div>
            <div className="px-3 pt-2.5 pb-2 space-y-1">
              <p className="text-[11px] text-zinc-200">Quick to start and light on RAM. English only.</p>
              <p className="text-[10px] text-zinc-500">
                Model and voices by Gradium (Apache-2.0), built on Kyutai&apos;s Mimi.
              </p>
              {phononError && (
                <p className="text-[10px] text-red-400 pt-1">{phononError}</p>
              )}
              {phononStatus !== 'ready' && (
                <button
                  type="button"
                  disabled={phononStatus === 'installing' || phononStatus === 'checking'}
                  onClick={handleInstallPhonon}
                  className={cn(
                    'mt-2 w-full py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 transition-all',
                    phononStatus === 'installing'
                      ? 'bg-teal-600/30 text-teal-200 border border-teal-500/40 cursor-wait'
                      : 'bg-teal-500 hover:bg-teal-400 text-zinc-950 shadow-md shadow-teal-950/40'
                  )}
                >
                  {phononStatus === 'installing' ? (
                    <>
                      <Loader2 size={13} className="animate-spin" />
                      <span>Installing Phonon (164 MB)…</span>
                    </>
                  ) : (
                    <>
                      <Download size={13} />
                      <span>Install · 164 MB</span>
                    </>
                  )}
                </button>
              )}
            </div>

            {/* Phonon Voice List */}
            <div className="divide-y divide-white/5 border-t border-white/6">
              {visiblePhononVoices.map((voice) => {
                const isActive = activeVoice === voice.id;
                const isPreviewing = previewingId === voice.id;
                return (
                  <div
                    key={voice.id}
                    onClick={() => handleSelectPhononVoice(voice.id)}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5 cursor-pointer transition-colors',
                      isActive ? 'bg-teal-500/12' : 'hover:bg-white/4'
                    )}
                  >
                    {/* Radio */}
                    <div className={cn(
                      'w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors',
                      isActive ? 'border-teal-400 bg-teal-400' : 'border-zinc-600'
                    )}>
                      {isActive && <div className="w-1.5 h-1.5 rounded-full bg-zinc-950" />}
                    </div>

                    {/* Label & subtle style */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className={cn(
                          'text-sm font-medium',
                          isActive ? 'text-white' : 'text-zinc-300'
                        )}>
                          {voice.label}
                        </span>
                        {voice.accent === 'British' && (
                          <span className="text-[9px] text-zinc-500 font-normal">🇬🇧</span>
                        )}
                        {voice.gender === 'male' && (
                          <span className="text-[9px] text-zinc-500 font-normal">♂</span>
                        )}
                      </div>
                      {voice.description && (
                        <p className="text-[10px] text-zinc-500 truncate">{voice.description}</p>
                      )}
                    </div>

                    {/* Preview Play Button */}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); handlePreview(voice.id); }}
                      className={cn(
                        'w-6 h-6 rounded-full flex items-center justify-center transition-all flex-shrink-0',
                        isPreviewing
                          ? 'bg-teal-500 text-zinc-950'
                          : 'text-zinc-500 hover:text-teal-300 hover:bg-teal-500/15'
                      )}
                      title={isPreviewing ? 'Stop preview' : 'Preview voice'}
                    >
                      {isPreviewing
                        ? <Square size={9} fill="currentColor" />
                        : <Play size={9} fill="currentColor" />}
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Expand/Collapse Extra English Phonon Voices */}
            <button
              type="button"
              onClick={() => setShowMorePhonon((prev) => !prev)}
              className="w-full py-2 text-[11px] font-medium text-teal-400/90 hover:text-teal-300 hover:bg-white/[0.03] border-t border-white/6 transition-colors"
            >
              {showMorePhonon
                ? 'Show fewer voices'
                : `Show ${PHONON_EXTRA_VOICES.length} more Phonon voices`}
            </button>
          </div>
        )}
      </div>

      {/* Kokoro Engine Card */}
      <div className="rounded-xl border border-white/10 bg-white/3 overflow-hidden">
        {/* Header */}
        <div
          onClick={() => setKokoroExpanded((prev) => !prev)}
          className="flex items-center gap-3 p-3 border-b border-white/8 cursor-pointer hover:bg-white/[0.02] transition-colors"
        >
          <div className="w-9 h-9 rounded-full bg-violet-600/20 border border-violet-500/30 flex items-center justify-center text-lg flex-shrink-0">
            🔊
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <p className="text-xs font-semibold text-white">Kokoro</p>
              {!activeVoice.startsWith('phonon_') && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-violet-500/20 text-violet-300 border border-violet-500/30">
                  Active
                </span>
              )}
            </div>
            <p className="text-[10px] font-semibold text-violet-400 uppercase tracking-wide">Best Quality</p>
            <p className="text-[10px] text-zinc-500 mt-0.5">22 voices · 330 MB · ~650 MB RAM</p>
          </div>
          <div className="flex items-center gap-2">
            {engineStatus === 'loading' && (
              <div className="flex items-center gap-1.5 text-[10px] text-amber-400">
                <Loader2 size={10} className="animate-spin" />
                Loading…
              </div>
            )}
            {engineStatus === 'ready' && (
              <div className="flex items-center gap-1 text-[10px] text-emerald-400">
                <div className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                Ready
              </div>
            )}
            {engineStatus === 'error' && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  syncEngineStatus();
                }}
                className="flex items-center gap-1 text-[10px] text-red-400 hover:text-red-300 hover:underline cursor-pointer"
                title="Click to retry launching Neural TTS server"
              >
                <AlertCircle size={10} />
                <span>Error (Retry)</span>
              </button>
            )}
            {kokoroExpanded ? (
              <ChevronUp size={14} className="text-zinc-500" />
            ) : (
              <ChevronDown size={14} className="text-zinc-500" />
            )}
          </div>
        </div>

        {kokoroExpanded && (
          <>
            <p className="text-[10px] text-zinc-600 px-3 pt-2 pb-1">Some voices may not work on all devices.</p>

            {/* Voice List */}
            <div className="divide-y divide-white/5">
              {KOKORO_VOICES.map((voice) => {
                const isActive = activeVoice === voice.id;
                const isPreviewing = previewingId === voice.id;
                return (
                  <div
                    key={voice.id}
                    onClick={() => updateSettings({ tts_voice: voice.id })}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5 cursor-pointer transition-colors',
                      isActive ? 'bg-violet-600/10' : 'hover:bg-white/4'
                    )}
                  >
                    {/* Radio */}
                    <div className={cn(
                      'w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors',
                      isActive ? 'border-violet-500 bg-violet-500' : 'border-zinc-600'
                    )}>
                      {isActive && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                    </div>

                    {/* Label */}
                    <span className={cn(
                      'flex-1 text-sm font-medium',
                      isActive ? 'text-white' : 'text-zinc-400'
                    )}>
                      {voice.label}
                      {voice.accent === 'British' && (
                        <span className="ml-1.5 text-[9px] text-zinc-600 font-normal">🇬🇧</span>
                      )}
                      {voice.gender === 'male' && (
                        <span className="ml-1.5 text-[9px] text-zinc-600 font-normal">♂</span>
                      )}
                    </span>

                    {/* Preview Play Button */}
                    <button
                      onClick={(e) => { e.stopPropagation(); handlePreview(voice.id); }}
                      className={cn(
                        'w-6 h-6 rounded-full flex items-center justify-center transition-all flex-shrink-0',
                        isPreviewing
                          ? 'bg-violet-500 text-white'
                          : 'text-zinc-600 hover:text-violet-400 hover:bg-violet-500/10'
                      )}
                      title={isPreviewing ? 'Stop preview' : 'Preview voice'}
                    >
                      {isPreviewing
                        ? <Square size={9} fill="currentColor" />
                        : <Play size={9} fill="currentColor" />}
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Speaking Rate */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-xs text-zinc-400 font-medium flex items-center gap-1.5">
            <Volume2 size={12} />
            Speaking Rate
          </label>
          <span className="text-xs text-zinc-500 font-mono">{settings.tts_rate.toFixed(1)}x</span>
        </div>
        <input
          type="range"
          min={0.5}
          max={2}
          step={0.1}
          value={settings.tts_rate}
          onChange={(e) => updateSettings({ tts_rate: parseFloat(e.target.value) })}
          className="w-full h-1 bg-zinc-800 rounded-full appearance-none cursor-pointer accent-violet-500"
        />
      </div>

      {/* STT Section */}
      <div className="border-t border-white/8 pt-4">
        <p className="text-[10px] font-semibold text-zinc-600 uppercase tracking-wider mb-3">Speech-to-Text (STT)</p>
        <Field
          label="Whisper Model Path"
          hint="Optional: path to a GGML Whisper model file for local, offline transcription."
        >
          <Input
            type="text"
            value={settings.stt_model_path}
            onChange={(e) => updateSettings({ stt_model_path: e.target.value })}
            placeholder="C:\models\ggml-base.bin  (leave empty to disable)"
          />
        </Field>

        {/* Hands-Free Voice (Full-Duplex) */}
        <div className="flex items-center justify-between mt-3 p-3 bg-white/3 rounded-xl border border-white/8">
          <div>
            <p className="text-xs text-zinc-300 font-medium">Hands-Free Voice (Full-Duplex)</p>
            <p className="text-[10px] text-zinc-500">Talk naturally like a human — speak over Morfeus anytime to interrupt and take the floor</p>
          </div>
          <button
            onClick={() => {
              const next = !(settings.continuous_voice ?? false);
              updateSettings({
                continuous_voice: next,
                ...(next ? { tts_enabled: true } : {}),
              });
            }}
            className={cn(
              'w-10 h-6 rounded-full transition-all relative flex-shrink-0',
              settings.continuous_voice ? 'bg-emerald-600' : 'bg-zinc-800 border border-white/10'
            )}
          >
            <div className={cn(
              'absolute top-1 w-4 h-4 rounded-full bg-white transition-all shadow',
              settings.continuous_voice ? 'left-5' : 'left-1'
            )} />
          </button>
        </div>

        {/* Push-to-Talk Mode */}
        <div className="flex items-center justify-between mt-3 p-3 bg-white/3 rounded-xl border border-white/8">
          <div>
            <p className="text-xs text-zinc-300 font-medium">Push-to-Talk Mode</p>
            <p className="text-[10px] text-zinc-500">Hold mic button to record (off = click to toggle on/off)</p>
          </div>
          <button
            onClick={() => updateSettings({ ptt_mode: !settings.ptt_mode })}
            className={cn(
              'w-10 h-6 rounded-full transition-all relative flex-shrink-0',
              settings.ptt_mode ? 'bg-violet-600' : 'bg-zinc-800 border border-white/10'
            )}
          >
            <div className={cn(
              'absolute top-1 w-4 h-4 rounded-full bg-white transition-all shadow',
              settings.ptt_mode ? 'left-5' : 'left-1'
            )} />
          </button>
        </div>
      </div>
    </div>
  );
};


const DeveloperTab: React.FC<{
  settings: AppSettings;
  updateSettings: (partial: Partial<AppSettings>) => void;
  onOpenLogsModal: () => void;
}> = ({ settings, updateSettings, onOpenLogsModal }) => (
  <div className="space-y-4">
    <div className="flex items-center justify-between p-3 bg-white/3 rounded-xl border border-white/8">
      <div>
        <p className="text-xs text-zinc-200 font-medium">Developer Debug Mode</p>
        <p className="text-[10px] text-zinc-500 mt-0.5">
          Show step-by-step tool execution badges in the chat timeline (useful for inspecting tool calls and args).
        </p>
      </div>
      <button
        onClick={() => updateSettings({ debug_mode: !settings.debug_mode })}
        className={cn(
          'w-10 h-6 rounded-full transition-all relative flex-shrink-0 ml-3',
          settings.debug_mode ? 'bg-violet-600' : 'bg-zinc-800 border border-white/10'
        )}
      >
        <div className={cn(
          'absolute top-1 w-4 h-4 rounded-full bg-white transition-all shadow',
          settings.debug_mode ? 'left-5' : 'left-1'
        )} />
      </button>
    </div>

    <div className="flex items-center justify-between p-3 bg-white/3 rounded-xl border border-white/8">
      <div>
        <p className="text-xs text-zinc-200 font-medium">Auto-Approve Agent Coder Commands</p>
        <p className="text-[10px] text-zinc-500 mt-0.5">
          Automatically approve terminal commands, background dev servers, and project file deletions in Agent Coder without pausing for confirmation.
        </p>
      </div>
      <button
        onClick={() => updateSettings({ auto_approve_coder_tools: !settings.auto_approve_coder_tools })}
        className={cn(
          'w-10 h-6 rounded-full transition-all relative flex-shrink-0 ml-3',
          settings.auto_approve_coder_tools ? 'bg-amber-500' : 'bg-zinc-800 border border-white/10'
        )}
      >
        <div className={cn(
          'absolute top-1 w-4 h-4 rounded-full bg-white transition-all shadow',
          settings.auto_approve_coder_tools ? 'left-5' : 'left-1'
        )} />
      </button>
    </div>

    <div className="border-t border-white/8 pt-4">
      <p className="text-[10px] font-semibold text-zinc-600 uppercase tracking-wider mb-2">Native Diagnostics & Logging</p>
      <p className="text-xs text-zinc-400 leading-relaxed mb-3">
        Morfeus logs tool executions, system events, and errors to a lightweight local file (<code className="text-violet-300 font-mono text-[11px]">morfeus.log</code>) capped at 5MB.
      </p>

      <div className="flex gap-2">
        <button
          onClick={onOpenLogsModal}
          className="flex items-center gap-1.5 px-3 py-2 text-xs bg-zinc-900 hover:bg-zinc-800 border border-white/10 rounded-lg text-zinc-200 transition-colors"
        >
          <FileText size={13} className="text-violet-400" />
          View System Logs
        </button>
        <button
          onClick={() => tauriApi.openLogFolder()}
          className="flex items-center gap-1.5 px-3 py-2 text-xs bg-zinc-900 hover:bg-zinc-800 border border-white/10 rounded-lg text-zinc-200 transition-colors"
        >
          <FolderOpen size={13} className="text-violet-400" />
          Open Logs Folder
        </button>
      </div>
    </div>
  </div>
);

const LogViewerModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({ isOpen, onClose }) => {
  const [logs, setLogs] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setLoading(true);
      tauriApi.getSystemLogs()
        .then(setLogs)
        .catch((e) => setLogs([`Error reading logs: ${e}`]))
        .finally(() => setLoading(false));
    }
  }, [isOpen]);

  const handleCopy = () => {
    navigator.clipboard.writeText(logs.join('\n'));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-md z-[60] flex items-center justify-center p-4">
      <div className="bg-zinc-950 border border-white/10 rounded-2xl w-full max-w-2xl overflow-hidden shadow-2xl flex flex-col max-h-[80vh]">
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/8">
          <div className="flex items-center gap-2">
            <Terminal size={15} className="text-violet-400" />
            <h3 className="text-sm font-semibold text-white">System Logs</h3>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleCopy}
              className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 transition-colors"
            >
              <Copy size={12} />
              {copied ? 'Copied!' : 'Copy'}
            </button>
            <button onClick={onClose} className="p-1 text-zinc-500 hover:text-white">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="p-4 flex-1 overflow-y-auto font-mono text-xs text-zinc-300 bg-black/60 leading-relaxed space-y-1">
          {loading ? (
            <div className="flex items-center justify-center py-12 text-zinc-500">Loading logs...</div>
          ) : logs.length === 0 ? (
            <div className="text-zinc-600 italic">No logs recorded yet.</div>
          ) : (
            logs.map((line, i) => (
              <div key={i} className={cn(
                'whitespace-pre-wrap break-all',
                line.includes('[ERROR]') ? 'text-red-400' : line.includes('[WARN]') ? 'text-amber-400' : 'text-zinc-300'
              )}>
                {line}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

// ─── MCP Server Manager Tab ──────────────────────────────────────────────────

const STATUS_STYLES: Record<string, string> = {
  connected: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/25',
  connecting: 'bg-amber-500/15 text-amber-400 border-amber-500/25',
  error: 'bg-red-500/15 text-red-400 border-red-500/25',
  disabled: 'bg-zinc-800/60 text-zinc-500 border-zinc-700/40',
};

const StatusDot: React.FC<{ status?: string }> = ({ status = 'disabled' }) => (
  <span className={cn(
    'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium border capitalize',
    STATUS_STYLES[status] ?? STATUS_STYLES.disabled
  )}>
    {status === 'connecting' && <Loader2 size={9} className="animate-spin" />}
    {status === 'connected' && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
    {status === 'error' && <span className="w-1.5 h-1.5 rounded-full bg-red-400" />}
    {status === 'disabled' && <WifiOff size={9} />}
    {status}
  </span>
);

const McpTab: React.FC = () => {
  const { servers, addServer, updateServer, removeServer, setEnabled, connectServer, disconnectServer, refreshServerTools, importFromClaudeDesktop } = useMcpStore();

  const [showAdd, setShowAdd] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [showJsonModal, setShowJsonModal] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // ── Add-server form state ──
  const [form, setForm] = useState({
    name: '',
    id: '',
    command: '',
    args: '',     // space-separated
    envRaw: '',   // KEY=VALUE,KEY2=VALUE2
  });
  const [addError, setAddError] = useState('');

  const handleOpenJson = () => {
    const mcpServers: Record<string, any> = {};
    for (const s of servers) {
      mcpServers[s.id] = {
        command: s.command,
        args: s.args,
        ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
      };
    }
    // If empty, offer a standard starter template
    if (Object.keys(mcpServers).length === 0) {
      mcpServers['memory'] = {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
      };
    }
    setJsonText(JSON.stringify({ mcpServers }, null, 2));
    setJsonError('');
    setShowJsonModal(true);
    setShowAdd(false);
    setShowPresets(false);
  };

  const handleApplyJson = async () => {
    setJsonError('');
    try {
      const parsed = JSON.parse(jsonText);
      const mcpServers = parsed.mcpServers || parsed;
      if (typeof mcpServers !== 'object' || mcpServers === null) {
        throw new Error('Expected a JSON object with server definitions or {"mcpServers": { ... }}.');
      }
      const entries = Object.entries(mcpServers);
      if (entries.length === 0) {
        throw new Error('No server configurations found in JSON.');
      }

      let count = 0;
      for (const [id, val] of entries) {
        if (typeof val !== 'object' || !val) continue;
        const s = val as any;
        const command = s.command;
        if (!command) continue;
        const args = Array.isArray(s.args) ? s.args.map(String) : [];
        const env = s.env && typeof s.env === 'object' ? s.env : {};

        const existing = servers.find((srv) => srv.id === id);
        if (existing) {
          updateServer(id, { command, args, env, enabled: true });
          await connectServer(id);
        } else {
          addServer({
            id,
            name: id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, ' '),
            command,
            args,
            env,
            enabled: true,
          });
        }
        count++;
      }
      setShowJsonModal(false);
      setImportMessage({ type: 'ok', text: `Saved and applied ${count} MCP server(s) from JSON.` });
    } catch (err: any) {
      setJsonError(err.message || 'Invalid JSON syntax');
    }
  };

  const handleImportClaude = async () => {
    setImporting(true);
    setImportMessage(null);
    try {
      const res = await importFromClaudeDesktop();
      if (res.imported === 0 && res.skipped === 0) {
        setImportMessage({ type: 'err', text: 'No MCP servers found in Claude Desktop configuration.' });
      } else if (res.imported === 0 && res.skipped > 0) {
        setImportMessage({ type: 'ok', text: `All ${res.skipped} server(s) from Claude Desktop are already configured.` });
      } else {
        setImportMessage({ type: 'ok', text: `Imported ${res.imported} server(s) (${res.names.join(', ')}). Connecting...` });
      }
    } catch (err: any) {
      setImportMessage({ type: 'err', text: `Could not read Claude config: ${err?.message || err}` });
    } finally {
      setImporting(false);
    }
  };

  const handleAdd = () => {
    setAddError('');
    const id = form.id.trim() || form.name.trim().toLowerCase().replace(/\s+/g, '-');
    if (!id || !form.command.trim()) {
      setAddError('Name and Command are required.');
      return;
    }
    if (servers.find((s) => s.id === id)) {
      setAddError(`A server with ID "${id}" already exists.`);
      return;
    }

    const args = form.args.trim() ? form.args.trim().split(/\s+/) : [];
    const env: Record<string, string> = {};
    for (const pair of form.envRaw.split(',')) {
      const [k, ...vs] = pair.split('=');
      if (k?.trim()) env[k.trim()] = vs.join('=').trim();
    }

    addServer({ id, name: form.name.trim() || id, command: form.command.trim(), args, env, enabled: true });
    setForm({ name: '', id: '', command: '', args: '', envRaw: '' });
    setShowAdd(false);
  };

  const applyPresetToForm = (p: McpPreset) => {
    setForm({
      name: p.name,
      id: p.id,
      command: p.command,
      args: p.args.join(' '),
      envRaw: p.env ? Object.entries(p.env).map(([k, v]) => `${k}=${v}`).join(', ') : '',
    });
    setAddError('');
  };

  return (
    <div className="space-y-3">
      {/* Header row */}
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold text-zinc-200">MCP Server Manager</p>
          <p className="text-[10px] text-zinc-500 mt-0.5">
            {servers.filter((s) => s.status === 'connected').length} of {servers.length} servers connected
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => { setShowPresets(!showPresets); setShowAdd(false); setShowJsonModal(false); }}
            className={cn(
              'flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border transition-colors',
              showPresets
                ? 'bg-violet-600/30 text-violet-200 border-violet-500/50'
                : 'bg-white/5 text-zinc-300 border-white/10 hover:bg-white/10 hover:text-white'
            )}
            title="Browse standard MCP server catalog"
          >
            <Layers size={12} className="text-violet-400" />
            <span>Presets</span>
          </button>
          <button
            onClick={handleOpenJson}
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg bg-white/5 text-zinc-300 border border-white/10 hover:bg-white/10 hover:text-white transition-colors"
            title="Edit raw MCP JSON configuration"
          >
            <FileText size={12} className="text-zinc-400" />
            <span className="hidden sm:inline">Direct JSON</span>
            <span className="sm:hidden">JSON</span>
          </button>
          <button
            onClick={() => { setShowAdd(!showAdd); setShowPresets(false); setShowJsonModal(false); }}
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg bg-violet-600/20 text-violet-300 border border-violet-500/30 hover:bg-violet-600/30 transition-colors"
          >
            <Plus size={12} />
            <span>Add Server</span>
          </button>
        </div>
      </div>

      {/* Import Feedback */}
      {importMessage && (
        <div className={cn(
          'px-3 py-2 rounded-lg text-xs flex items-center justify-between border',
          importMessage.type === 'ok'
            ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
            : 'bg-amber-500/10 text-amber-300 border-amber-500/25'
        )}>
          <span>{importMessage.text}</span>
          <button onClick={() => setImportMessage(null)} className="text-zinc-500 hover:text-zinc-300 ml-2">
            <X size={12} />
          </button>
        </div>
      )}

      {/* Built-in Presets Catalog Drawer */}
      <AnimatePresence>
        {showPresets && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="p-3 bg-zinc-950/90 rounded-xl border border-violet-500/30 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <Layers size={13} className="text-violet-400" />
                  <span className="text-xs font-semibold text-zinc-200">Built-in MCP Server Catalog</span>
                </div>
                <span className="text-[10px] text-zinc-500">1-click install standard Model Context Protocol servers</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-64 overflow-y-auto pr-1">
                {MCP_PRESETS.map((preset) => {
                  const isInstalled = servers.some((s) => s.id === preset.id);
                  return (
                    <div
                      key={preset.id}
                      className="p-2.5 rounded-lg bg-white/3 border border-white/8 hover:border-violet-500/30 transition-colors flex flex-col justify-between gap-2"
                    >
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-xs font-medium text-zinc-200">{preset.name}</span>
                          <span className="text-[9px] px-1.5 py-0.2 rounded bg-white/5 text-zinc-400 border border-white/10 uppercase">
                            {preset.category}
                          </span>
                        </div>
                        <p className="text-[10px] text-zinc-400 leading-snug line-clamp-2">
                          {preset.description}
                        </p>
                        <p className="text-[9px] font-mono text-zinc-600 mt-1 truncate">
                          {preset.command} {preset.args.join(' ')}
                        </p>
                      </div>
                      <button
                        disabled={isInstalled}
                        onClick={() => {
                          addServer({
                            id: preset.id,
                            name: preset.name,
                            command: preset.command,
                            args: [...preset.args],
                            env: preset.env ? { ...preset.env } : {},
                            enabled: true,
                          });
                          setImportMessage({ type: 'ok', text: `Added and started "${preset.name}".` });
                        }}
                        className={cn(
                          'w-full py-1 text-[11px] font-medium rounded transition-colors flex items-center justify-center gap-1',
                          isInstalled
                            ? 'bg-zinc-800 text-zinc-500 cursor-default'
                            : 'bg-violet-600/30 text-violet-200 hover:bg-violet-600 hover:text-white border border-violet-500/30'
                        )}
                      >
                        {isInstalled ? <Check size={11} /> : <Plus size={11} />}
                        <span>{isInstalled ? 'Installed' : 'Install Server'}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Raw JSON Config Editor Modal/Drawer */}
      <AnimatePresence>
        {showJsonModal && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="space-y-2 p-3 bg-zinc-950/90 rounded-xl border border-violet-500/30">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <FileText size={13} className="text-violet-400" />
                  <span className="text-xs font-semibold text-zinc-200">Direct MCP JSON Configuration</span>
                </div>
                <span className="text-[10px] text-zinc-500">Edit or paste <code>mcpServers</code> object</span>
              </div>

              <textarea
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                rows={9}
                className="w-full px-3 py-2 text-xs font-mono bg-black/60 border border-white/10 rounded-lg text-emerald-300 placeholder-zinc-600 outline-none focus:border-violet-500/50 leading-relaxed resize-y"
                placeholder={`{\n  "mcpServers": {\n    "memory": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}`}
              />

              {jsonError && (
                <p className="text-[10px] text-red-400 flex items-center gap-1">
                  <AlertCircle size={10} /> {jsonError}
                </p>
              )}

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={handleImportClaude}
                  disabled={importing}
                  className="text-[10px] text-zinc-500 hover:text-amber-400 underline underline-offset-2 transition-colors disabled:opacity-50"
                  title="Optionally read existing servers from local Claude Desktop configuration if installed"
                >
                  {importing ? 'Importing from Claude...' : 'Import from Claude Desktop config (optional)'}
                </button>
                <div className="flex gap-2">
                  <button
                    onClick={() => { setShowJsonModal(false); setJsonError(''); }}
                    className="px-3 py-1.5 text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleApplyJson}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-violet-600 hover:bg-violet-500 text-white rounded-lg transition-colors font-medium shadow-sm"
                  >
                    <Check size={12} />
                    Save & Apply
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Add-server form */}
      <AnimatePresence>
        {showAdd && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="space-y-2.5 p-3.5 bg-white/3 rounded-xl border border-white/8">
              <div className="flex items-center justify-between">
                <p className="text-[10px] font-semibold text-zinc-400 uppercase tracking-wider">New MCP Server</p>
                <span className="text-[10px] text-zinc-500">Custom command or stdio process</span>
              </div>

              {/* Preset quick-chips */}
              <div className="flex items-center gap-1.5 flex-wrap pb-1">
                <span className="text-[10px] text-zinc-500 mr-0.5">Quick templates:</span>
                {MCP_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPresetToForm(p)}
                    className="px-2 py-0.5 text-[10px] bg-white/5 hover:bg-violet-600/20 hover:text-violet-300 text-zinc-400 border border-white/8 rounded transition-colors"
                  >
                    {p.name.split(' ')[0]}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] text-zinc-500 mb-1">Display Name *</label>
                  <input
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="e.g. Memory, Filesystem, GitHub"
                    className="w-full px-2.5 py-1.5 text-xs bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-zinc-500 mb-1">ID (auto from name)</label>
                  <input
                    value={form.id}
                    onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))}
                    placeholder="e.g. memory, filesystem"
                    className="w-full px-2.5 py-1.5 text-xs bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[10px] text-zinc-500 mb-1">Command *</label>
                <input
                  value={form.command}
                  onChange={(e) => setForm((f) => ({ ...f, command: e.target.value }))}
                  placeholder="npx  or  uvx  or  python  or  node"
                  className="w-full px-2.5 py-1.5 text-xs bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                />
              </div>

              <div>
                <label className="block text-[10px] text-zinc-500 mb-1">Arguments (space-separated)</label>
                <input
                  value={form.args}
                  onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))}
                  placeholder="-y @modelcontextprotocol/server-...  or  path/to/script.py"
                  className="w-full px-2.5 py-1.5 text-xs bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                />
              </div>

              <div>
                <label className="block text-[10px] text-zinc-500 mb-1">Env Variables (KEY=VALUE, comma-separated)</label>
                <input
                  value={form.envRaw}
                  onChange={(e) => setForm((f) => ({ ...f, envRaw: e.target.value }))}
                  placeholder="API_KEY=..., GITHUB_TOKEN=ghp_..."
                  className="w-full px-2.5 py-1.5 text-xs bg-white/5 border border-white/10 rounded-lg text-zinc-200 placeholder-zinc-600 outline-none focus:border-violet-500/50"
                />
              </div>

              {addError && (
                <p className="text-[10px] text-red-400 flex items-center gap-1">
                  <AlertCircle size={10} /> {addError}
                </p>
              )}

              <div className="flex gap-2 pt-1">
                <button
                  onClick={handleAdd}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-violet-600 hover:bg-violet-500 text-white rounded-lg transition-colors font-medium"
                >
                  <PlugZap size={12} />
                  Connect & Save
                </button>
                <button
                  onClick={() => { setShowAdd(false); setAddError(''); }}
                  className="px-3 py-1.5 text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Server list */}
      {servers.length === 0 ? (
        <div className="text-center py-8 text-zinc-600">
          <Plug size={28} className="mx-auto mb-2 opacity-40" />
          <p className="text-xs">No MCP servers configured.</p>
          <p className="text-[10px] mt-1">Click "Presets" or "Add Server" to connect your first MCP server.</p>
        </div>
      ) : (
        <div className="space-y-1.5">
          {servers.map((srv) => (
            <div key={srv.id} className="bg-white/3 border border-white/8 rounded-xl overflow-hidden">
              {/* Server row */}
              <div className="flex items-center gap-3 px-3 py-2.5">
                {/* Expand toggle */}
                <button
                  onClick={() => setExpandedId(expandedId === srv.id ? null : srv.id)}
                  className="text-zinc-600 hover:text-zinc-300 transition-colors flex-shrink-0"
                >
                  <ChevronRight size={13} className={cn('transition-transform', expandedId === srv.id && 'rotate-90')} />
                </button>

                {/* Name + status */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-zinc-200 font-medium truncate">{srv.name}</span>
                    <StatusDot status={srv.status} />
                  </div>
                  <p className="text-[10px] text-zinc-600 font-mono truncate mt-0.5">
                    {srv.command} {srv.args.join(' ')}
                  </p>
                  {srv.status === 'error' && srv.errorMessage && (
                    <p className="text-[10px] text-red-400/90 truncate mt-0.5 flex items-center gap-1">
                      <AlertCircle size={10} className="flex-shrink-0" />
                      <span className="truncate">{srv.errorMessage}</span>
                    </p>
                  )}
                </div>

                {/* Actions */}
                <div className="flex items-center gap-1.5 flex-shrink-0">
                  {/* Inline Retry if in error */}
                  {srv.status === 'error' && (
                    <button
                      onClick={() => connectServer(srv.id)}
                      className="px-2 py-0.5 text-[10px] bg-red-500/20 text-red-300 border border-red-500/30 hover:bg-red-500/30 rounded flex items-center gap-1 transition-colors"
                      title="Retry connecting to server"
                    >
                      <RefreshCw size={9} />
                      <span>Retry</span>
                    </button>
                  )}

                  {/* Enable/disable toggle */}
                  <button
                    onClick={() => setEnabled(srv.id, !srv.enabled)}
                    title={srv.enabled ? 'Disable' : 'Enable'}
                    className={cn(
                      'w-8 h-4.5 rounded-full transition-all relative flex-shrink-0',
                      srv.enabled ? 'bg-violet-600' : 'bg-zinc-800 border border-white/10'
                    )}
                    style={{ height: '18px', width: '30px' }}
                  >
                    <div className={cn(
                      'absolute top-0.5 w-3.5 h-3.5 rounded-full bg-white transition-all shadow',
                      srv.enabled ? 'left-3.5' : 'left-0.5'
                    )} />
                  </button>

                  {/* Reconnect */}
                  {srv.enabled && srv.status !== 'error' && (
                    <button
                      onClick={() => connectServer(srv.id)}
                      title="Reconnect"
                      className="p-1 rounded text-zinc-600 hover:text-violet-300 transition-colors"
                    >
                      <RefreshCw size={11} className={cn(srv.status === 'connecting' && 'animate-spin')} />
                    </button>
                  )}

                  {/* Remove */}
                  <button
                    onClick={() => removeServer(srv.id)}
                    title="Remove"
                    className="p-1 rounded text-zinc-700 hover:text-red-400 transition-colors"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>

              {/* Expanded tool inspector */}
              <AnimatePresence>
                {expandedId === srv.id && (
                  <motion.div
                    initial={{ height: 0 }}
                    animate={{ height: 'auto' }}
                    exit={{ height: 0 }}
                    className="overflow-hidden border-t border-white/6"
                  >
                    <div className="px-3 py-2.5 space-y-2">
                      {/* Error */}
                      {srv.errorMessage && (
                        <div className="flex items-start gap-1.5 text-[10px] text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-2 py-1.5">
                          <AlertCircle size={11} className="mt-0.5 flex-shrink-0" />
                          <span className="break-all">{srv.errorMessage}</span>
                        </div>
                      )}

                      {/* Tool list */}
                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <p className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">
                            {srv.tools?.length ?? 0} tool{(srv.tools?.length ?? 0) !== 1 ? 's' : ''} available
                          </p>
                          {srv.status === 'connected' && (
                            <button
                              onClick={() => refreshServerTools(srv.id)}
                              className="text-[10px] text-zinc-600 hover:text-violet-300 flex items-center gap-1"
                            >
                              <RefreshCw size={9} /> Refresh
                            </button>
                          )}
                        </div>
                        {srv.tools && srv.tools.length > 0 ? (
                          <div className="space-y-1">
                            {srv.tools.map((tool) => (
                              <div key={tool.name} className="flex items-start gap-2 px-2 py-1.5 bg-black/30 rounded-lg">
                                <Zap size={10} className="text-violet-400 mt-0.5 flex-shrink-0" />
                                <div className="min-w-0">
                                  <p className="text-[10px] font-mono text-violet-300 truncate">{tool.name}</p>
                                  {tool.description && (
                                    <p className="text-[10px] text-zinc-600 leading-relaxed line-clamp-2">{tool.description}</p>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[10px] text-zinc-700 italic">
                            {srv.status === 'connected' ? 'No tools reported.' : 'Connect server to inspect tools.'}
                          </p>
                        )}
                      </div>

                      {/* Config summary */}
                      <div className="pt-1 border-t border-white/6">
                        <p className="text-[10px] font-mono text-zinc-700 break-all">
                          {srv.command} {srv.args.join(' ')}
                        </p>
                        {Object.keys(srv.env ?? {}).length > 0 && (
                          <p className="text-[10px] text-zinc-700 mt-0.5">
                            ENV: {Object.keys(srv.env).join(', ')}
                          </p>
                        )}
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
