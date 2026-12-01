/**
 * Manifest Studio - Professional VS Code Dark Modern Sidebar
 * Features:
 * - Activity Bar on the far left (#181818 with #2d2d2d border)
 * - Panels:
 *   - Explorer: Open Editors, File Tree, Inline File/Folder Creator, Rename, Delete, Project Actions
 *   - Solana: Live Wallet, Devnet Airdrop, Anchor Smart Contract Builder, Devnet/Mainnet Deployment
 *   - Git: GitHub Public Import, Commit & Push, GitHub Actions CI Workflow Status
 *   - Search: Global keyword & file search
 *   - Packages: Manifest Libraries (Framer Motion, Lucide, Solana Web3, etc.)
 *   - Settings: Quick Editor & Runtime preferences
 */

import React, { useState, useEffect, useMemo } from 'react';
import {
  Folder,
  FolderOpen,
  FileCode,
  FileText,
  FileJson,
  Search,
  GitBranch,
  Boxes,
  Cpu,
  Settings,
  Plus,
  Trash2,
  Edit2,
  ChevronRight,
  ChevronDown,
  Layers,
  CheckCircle2,
  Sliders,
  Wifi,
  File,
  Coins,
  Github,
  Play,
  Download,
  Upload,
  ExternalLink,
  ShieldAlert,
  Loader2,
  Flame,
  FolderPlus,
  FilePlus,
  Package,
  ShieldCheck,
  Check,
  AlertCircle,
  RefreshCw,
  BookOpen,
  Copy,
  Image as ImageIcon,
  Compass,
} from 'lucide-react';
import { ManifestProject, ProjectFile } from '../types.ts';
import { TEMPLATES, StudioSettings } from '../project-store.ts';
import { SolanaWalletService, WalletState, SolanaNetwork } from '../services/solana-wallet.ts';
import { HeliusPriorityFeeProvider, PriorityFeeEstimate, PriorityFeeLevel } from '../services/priority-fees.ts';
import { LibraryRegistry } from '../../../manifest-core/src/libraries/library-registry.ts';
import { PackageManager, OFFICIAL_PACKAGE_REGISTRY } from '../../../manifest-core/src/package/package-manager.ts';
import { createDefaultPackageCache, CachedPackageSummary } from '../../../manifest-core/src/package/package-cache.ts';
import { StdLibraryRegistry, StdModuleDef } from '../../../manifest-core/src/stdlib/std-modules.ts';
import { ProjectTree } from '../explorer/ProjectTree.tsx';
import { AssetManagerPanel } from '../assets/AssetManagerPanel.tsx';
import { EcosystemPanel } from '../ecosystem/EcosystemPanel.tsx';
import { StudioDocsPanel } from '../docs/StudioDocsPanel.tsx';

export type ActivityTab = 'explorer' | 'search' | 'assets' | 'ecosystem' | 'solana' | 'git' | 'packages' | 'docs' | 'devtools' | 'settings';

interface SidebarProps {
  project: ManifestProject;
  activeFilePath: string;
  openFilePaths: string[];
  activeActivity: ActivityTab;
  onSelectActivity: (tab: ActivityTab) => void;
  onSelectFile: (path: string) => void;
  onCreateFile: (path: string) => void;
  onDeleteFile: (path: string) => void;
  onRenameFile?: (oldPath: string, newPath: string) => void;
  onDuplicateFile?: (path: string) => void;
  onWriteFile?: (path: string, content: string) => void;
  onSelectTemplate: (templateId: string) => void;
  onOpenDevTools: () => void;
  onOpenProjectMenu?: () => void;
  onOpenGitHubImport?: () => void;
  onOpenSolanaDeploy?: () => void;
  onOpenMainnetWarning?: () => void;
  onOpenSettings?: () => void;
  onShowToast?: (msg: string) => void;
  onLoadExample?: (code: string, targetPath?: string) => void;
  settings: StudioSettings;
  onUpdateSettings: (settings: StudioSettings) => void;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  project,
  activeFilePath,
  openFilePaths,
  activeActivity,
  onSelectActivity,
  onSelectFile,
  onCreateFile,
  onDeleteFile,
  onRenameFile,
  onDuplicateFile,
  onWriteFile,
  onSelectTemplate,
  onOpenDevTools,
  onOpenProjectMenu,
  onOpenGitHubImport,
  onOpenSolanaDeploy,
  onOpenMainnetWarning,
  onOpenSettings,
  onShowToast,
  onLoadExample,
  settings,
  onUpdateSettings,
  isCollapsed,
  onToggleCollapse,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [globalSearchQuery, setGlobalSearchQuery] = useState('');
  const [createTrigger, setCreateTrigger] = useState<{ type: 'file' | 'folder'; nonce: number } | null>(null);

  // Packages & Standard Library state
  const [packageSubTab, setPackageSubTab] = useState<'dependencies' | 'stdlib'>('dependencies');
  const [selectedCatalogPkg, setSelectedCatalogPkg] = useState('std-core');
  const [customConstraint, setCustomConstraint] = useState('^1.0.0');
  const [verifyStatus, setVerifyStatus] = useState<{ checked: boolean; ok: boolean; errors: string[] } | null>(null);
  const [stdlibFilter, setStdlibFilter] = useState('');
  const [copiedModule, setCopiedModule] = useState<string | null>(null);
  const [cachedArtifacts, setCachedArtifacts] = useState<CachedPackageSummary[]>([]);
  const [showDepTree, setShowDepTree] = useState(false);
  const [pkgBusy, setPkgBusy] = useState(false);

  const packageCache = useMemo(() => createDefaultPackageCache(), []);

  const refreshPackageCacheList = async () => {
    try {
      const entries = await packageCache.list();
      setCachedArtifacts(entries);
    } catch {
      setCachedArtifacts([]);
    }
  };

  useEffect(() => {
    if (activeActivity === 'packages') {
      void refreshPackageCacheList();
    }
  }, [activeActivity]);

  // Solana live state
  const walletService = SolanaWalletService.getInstance();
  const feeProvider = HeliusPriorityFeeProvider.getInstance();
  const [walletState, setWalletState] = useState<WalletState>(walletService.getState());
  const [isAirdropping, setIsAirdropping] = useState(false);
  const [priorityFeeLevel, setPriorityFeeLevel] = useState<PriorityFeeLevel>('medium');
  const [feeEstimate, setFeeEstimate] = useState<PriorityFeeEstimate | null>(null);

  useEffect(() => {
    return walletService.subscribe(setWalletState);
  }, [walletService]);

  useEffect(() => {
    feeProvider.getEstimate(priorityFeeLevel).then(setFeeEstimate);
  }, [priorityFeeLevel, feeProvider]);

  const searchResults = project.files.filter(
    (f) =>
      !f.path.endsWith('/.gitkeep') &&
      (f.path.toLowerCase().includes(globalSearchQuery.toLowerCase()) ||
        (!f.isBinary && f.content.toLowerCase().includes(globalSearchQuery.toLowerCase())))
  );

  return (
    <div className="flex h-full border-r border-[#2d2d2d] bg-[#181818] select-none text-xs">
      {/* 1. Leftmost Activity Rail (VS Code #181818 Style) */}
      <div className="w-12 bg-[#181818] border-r border-[#2d2d2d] flex flex-col items-center py-2 justify-between z-20">
        <div className="flex flex-col items-center gap-1 w-full">
          {/* Explorer */}
          <button
            onClick={() => {
              if (activeActivity === 'explorer' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('explorer');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Explorer"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'explorer' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'explorer' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <Folder className="w-4 h-4" />
          </button>

          {/* Search */}
          <button
            onClick={() => {
              if (activeActivity === 'search' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('search');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Search"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'search' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'search' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <Search className="w-4 h-4" />
          </button>

          {/* Asset Manager */}
          <button
            onClick={() => {
              if (activeActivity === 'assets' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('assets');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Asset Manager"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'assets' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'assets' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <ImageIcon className="w-4 h-4" />
          </button>

          {/* Language Ecosystem & Target Matrix */}
          <button
            onClick={() => {
              if (activeActivity === 'ecosystem' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('ecosystem');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Ecosystem & Compilation Targets"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'ecosystem' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'ecosystem' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <Compass className="w-4 h-4" />
          </button>

          {/* Solana Program Manager */}
          <button
            onClick={() => {
              if (activeActivity === 'solana' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('solana');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Solana Development Foundation"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'solana' && !isCollapsed ? 'text-[#a78bfa]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'solana' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#8b5cf6] rounded-r" />
            )}
            <Coins className="w-4 h-4" />
          </button>

          {/* Source Control / Git */}
          <button
            onClick={() => {
              if (activeActivity === 'git' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('git');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="GitHub & Source Control"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'git' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'git' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <GitBranch className="w-4 h-4" />
          </button>

          {/* Packages & Capabilities */}
          <button
            onClick={() => {
              if (activeActivity === 'packages' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('packages');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Manifest Capabilities & Libraries"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'packages' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'packages' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <Boxes className="w-4 h-4" />
          </button>

          {/* Documentation */}
          <button
            onClick={() => {
              if (activeActivity === 'docs' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('docs');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Manifest Language Documentation"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer relative ${
              activeActivity === 'docs' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            {activeActivity === 'docs' && !isCollapsed && (
              <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 bg-[#ffffff] rounded-r" />
            )}
            <BookOpen className="w-4 h-4" />
          </button>
        </div>

        {/* Bottom Rail Controls */}
        <div className="flex flex-col items-center gap-1 w-full">
          <button
            onClick={onOpenDevTools}
            title="Compiler Testbench & Unit Tests"
            className="w-9 h-9 rounded flex items-center justify-center transition cursor-pointer text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]"
          >
            <Cpu className="w-4 h-4" />
          </button>

          <button
            onClick={() => {
              if (activeActivity === 'settings' && !isCollapsed) onToggleCollapse();
              else {
                onSelectActivity('settings');
                if (isCollapsed) onToggleCollapse();
              }
            }}
            title="Project Settings"
            className={`w-9 h-9 rounded flex items-center justify-center transition cursor-pointer ${
              activeActivity === 'settings' && !isCollapsed ? 'text-[#ffffff]' : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#242424]'
            }`}
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* 2. Secondary Sidebar Surface */}
      {!isCollapsed && (
        <div className={`${['assets', 'ecosystem', 'docs'].includes(activeActivity) ? 'w-80' : 'w-64'} bg-[#181818] flex flex-col h-full border-r border-[#2d2d2d] overflow-hidden transition-all duration-150`}>
          {/* Header */}
          <div className="h-9 px-3 border-b border-[#2d2d2d] flex items-center justify-between text-[11px] font-semibold tracking-wider text-[#858585] uppercase">
            <span>
              {activeActivity === 'explorer' && 'Explorer'}
              {activeActivity === 'search' && 'Search'}
              {activeActivity === 'assets' && 'Asset Manager'}
              {activeActivity === 'ecosystem' && 'Language Ecosystem'}
              {activeActivity === 'solana' && 'Solana Development'}
              {activeActivity === 'git' && 'Source Control'}
              {activeActivity === 'packages' && 'Manifest Libraries'}
              {activeActivity === 'docs' && 'Documentation'}
              {activeActivity === 'settings' && 'Settings'}
            </span>

            {activeActivity === 'explorer' && (
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setCreateTrigger((prev) => ({ type: 'file', nonce: (prev?.nonce || 0) + 1 }))}
                  title="New File"
                  className="p-1 rounded text-[#858585] hover:text-[#ffffff] hover:bg-[#242424] transition cursor-pointer"
                >
                  <FilePlus className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => setCreateTrigger((prev) => ({ type: 'folder', nonce: (prev?.nonce || 0) + 1 }))}
                  title="New Folder"
                  className="p-1 rounded text-[#858585] hover:text-[#ffffff] hover:bg-[#242424] transition cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={onOpenProjectMenu}
                  title="Project Management"
                  className="p-1 rounded text-[#858585] hover:text-[#ffffff] hover:bg-[#242424] transition cursor-pointer"
                >
                  <Boxes className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Activity Panel Views */}
          {activeActivity === 'explorer' && (
            <div className="flex-1 flex flex-col overflow-hidden">
              {/* Quick Filter */}
              <div className="p-2 border-b border-[#2d2d2d]">
                <div className="relative flex items-center">
                  <Search className="w-3.5 h-3.5 absolute left-2 text-[#858585] pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter files & folders..."
                    className="w-full bg-[#1f1f1f] border border-[#2d2d2d] rounded pl-7 pr-2 py-0.5 text-xs text-[#cccccc] placeholder:text-[#767676] outline-none focus:border-[#569cd6]"
                  />
                </div>
              </div>

              {/* Recursive File & Folder Tree */}
              <ProjectTree
                project={project}
                activeFilePath={activeFilePath}
                filterQuery={searchQuery}
                createTrigger={createTrigger}
                onSelectFile={onSelectFile}
                onCreateFile={onCreateFile}
                onRenameFile={onRenameFile}
                onDuplicateFile={onDuplicateFile}
                onDeleteFile={onDeleteFile}
              />

              {/* Bottom Quick Import Actions */}
              <div className="p-2 border-t border-[#2d2d2d] bg-[#181818] grid grid-cols-2 gap-1.5">
                <button
                  onClick={onOpenGitHubImport}
                  className="py-1 px-2 rounded bg-[#1f1f1f] border border-[#2d2d2d] hover:border-[#89d185] text-[11px] text-[#cccccc] flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  <Github className="w-3 h-3" />
                  <span>GitHub</span>
                </button>
                <button
                  onClick={onOpenProjectMenu}
                  className="py-1 px-2 rounded bg-[#1f1f1f] border border-[#2d2d2d] hover:border-[#569cd6] text-[11px] text-[#cccccc] flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  <Boxes className="w-3 h-3" />
                  <span>Project</span>
                </button>
              </div>
            </div>
          )}

          {/* Search Activity View */}
          {activeActivity === 'search' && (
            <div className="flex-1 flex flex-col overflow-hidden p-2.5 space-y-2">
              <div className="relative flex items-center">
                <Search className="w-3.5 h-3.5 absolute left-2 text-[#858585] pointer-events-none" />
                <input
                  type="text"
                  value={globalSearchQuery}
                  onChange={(e) => setGlobalSearchQuery(e.target.value)}
                  placeholder="Search across workspace..."
                  autoFocus
                  className="w-full bg-[#1f1f1f] border border-[#2d2d2d] rounded pl-7 pr-2 py-1 text-xs text-[#cccccc] placeholder:text-[#767676] outline-none focus:border-[#569cd6]"
                />
              </div>
              <div className="flex-1 overflow-y-auto space-y-1 custom-scrollbar">
                {searchResults.map((file) => (
                  <button
                    key={file.path}
                    onClick={() => onSelectFile(file.path)}
                    className="w-full text-left p-2 rounded bg-[#1f1f1f] hover:bg-[#252526] border border-[#2d2d2d] transition cursor-pointer"
                  >
                    <div className="font-mono text-[11px] text-[#9cdcfe] truncate">{file.path}</div>
                    {!file.isBinary && globalSearchQuery.trim() && (
                      <div className="text-[10px] text-[#858585] truncate mt-0.5">
                        {file.content
                          .split('\n')
                          .find((line) => line.toLowerCase().includes(globalSearchQuery.toLowerCase())) || ''}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Asset Manager View */}
          {activeActivity === 'assets' && (
            <AssetManagerPanel
              project={project}
              activeFilePath={activeFilePath}
              onSelectFile={onSelectFile}
              onCreateFile={onCreateFile}
              onDeleteFile={onDeleteFile}
              onRenameFile={onRenameFile}
              onWriteFile={onWriteFile}
              onShowToast={onShowToast}
            />
          )}

          {/* Ecosystem View */}
          {activeActivity === 'ecosystem' && (
            <EcosystemPanel
              project={project}
              onLoadExample={onLoadExample}
              onShowToast={onShowToast}
            />
          )}

          {/* Documentation View */}
          {activeActivity === 'docs' && (
            <StudioDocsPanel
              onLoadExample={onLoadExample}
              onShowToast={onShowToast}
            />
          )}

          {/* Solana Development View */}
          {activeActivity === 'solana' && (
            <div className="flex-1 overflow-y-auto p-3 space-y-3 custom-scrollbar">
              {/* Wallet Status Card */}
              <div className="p-3 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-[#858585] uppercase">Solana Wallet</span>
                  <span
                    className={`px-1.5 py-0.2 rounded text-[9px] font-mono uppercase font-semibold ${
                      walletState.network === 'mainnet'
                        ? 'bg-[#2d1818] text-[#f85149] border border-[#f14c4c]/40'
                        : 'bg-[#252526] text-[#89d185] border border-[#89d185]/30'
                    }`}
                  >
                    {walletState.network}
                  </span>
                </div>

                {walletState.connected ? (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-mono text-[#ffffff] truncate">
                      {walletState.publicKey}
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#858585]">Balance:</span>
                      <span className="font-mono text-[#89d185] font-semibold">
                        {walletState.balanceSol.toFixed(4)} SOL
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 pt-1">
                      {walletState.network === 'devnet' && (
                        <button
                          onClick={async () => {
                            setIsAirdropping(true);
                            try {
                              const res = await walletService.requestAirdrop();
                              onShowToast?.(res.message);
                            } catch (err: any) {
                              onShowToast?.(err.message || 'Airdrop failed');
                            } finally {
                              setIsAirdropping(false);
                            }
                          }}
                          disabled={isAirdropping}
                          className="py-1 px-2 rounded bg-[#252526] hover:bg-[#2d2d2d] border border-[#2d2d2d] text-[10px] text-[#a78bfa] font-medium flex items-center justify-center gap-1 cursor-pointer"
                        >
                          {isAirdropping ? <Loader2 className="w-3 h-3 animate-spin" /> : <Coins className="w-3 h-3" />}
                          <span>Airdrop SOL</span>
                        </button>
                      )}
                      <button
                        onClick={() => walletService.disconnect()}
                        className="py-1 px-2 rounded bg-[#252526] hover:bg-[#2d2d2d] border border-[#2d2d2d] text-[10px] text-[#f85149] font-medium cursor-pointer"
                      >
                        Disconnect
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    onClick={() => walletService.connect()}
                    className="w-full py-1.5 px-3 rounded bg-[#8b5cf6] hover:bg-[#7c3aed] text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer shadow-xs"
                  >
                    <Coins className="w-3.5 h-3.5" />
                    <span>Connect Wallet</span>
                  </button>
                )}
              </div>

              {/* Solana Verification & Controls */}
              <div className="space-y-1.5">
                <div className="text-[10px] uppercase font-semibold text-[#858585]">Solana Verification &amp; Tx</div>
                <button
                  onClick={onOpenSolanaDeploy}
                  className="w-full py-2 px-3 rounded-lg bg-[#252526] hover:bg-[#2d2d2d] border border-[#8b5cf6]/40 text-[#ffffff] text-xs font-semibold flex items-center justify-between cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <Coins className="w-3.5 h-3.5 text-[#8b5cf6]" />
                    <span>Solana Verification Panel</span>
                  </div>
                  <ChevronRight className="w-3.5 h-3.5 text-[#858585]" />
                </button>

                <div className="p-2.5 rounded-lg bg-[#252526]/50 border border-[#2d2d2d] text-[11px] text-[#858585] space-y-1">
                  <div className="flex items-center justify-between">
                    <span>Program Build:</span>
                    <span className="text-[#89d185] font-mono">Phase 3 Ready</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Native LiteSVM:</span>
                    <span className="text-[#89d185] font-mono">In-Process Active</span>
                  </div>
                  <div className="flex items-center justify-between pt-1 border-t border-[#2d2d2d]">
                    <span>Deployment:</span>
                    <span className="text-[#f85149] font-mono font-semibold">Phase 4 (Not Implemented)</span>
                  </div>
                </div>
              </div>

              {/* Priority Fees */}
              <div className="p-3 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-[#ffffff] flex items-center gap-1">
                    <Flame className="w-3 h-3 text-[#cca700]" />
                    <span>Priority Fee</span>
                  </span>
                  <span className="text-[10px] text-[#89d185] font-mono">
                    {feeEstimate?.microLamports.toLocaleString() || '50,000'} µL
                  </span>
                </div>
                <select
                  value={priorityFeeLevel}
                  onChange={(e) => setPriorityFeeLevel(e.target.value as PriorityFeeLevel)}
                  className="w-full bg-[#181818] border border-[#2d2d2d] rounded px-2 py-1 text-xs text-[#cccccc] outline-none"
                >
                  <option value="auto">Auto (Dynamic congestion)</option>
                  <option value="low">Low (1,000 µL)</option>
                  <option value="medium">Medium (50,000 µL)</option>
                  <option value="high">High (250,000 µL)</option>
                </select>
                <div className="text-[10px] text-[#858585]">
                  Est: ~{feeEstimate?.estimatedSolCost || 0.00001} SOL per 200k CU
                </div>
              </div>
            </div>
          )}

          {/* Git Source Control View */}
          {activeActivity === 'git' && (
            <div className="flex-1 overflow-y-auto p-3 space-y-3 custom-scrollbar">
              <div className="p-3 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#ffffff]">
                  <Github className="w-4 h-4" />
                  <span>GitHub Repository</span>
                </div>
                <p className="text-[11px] text-[#858585]">
                  Directly clone, inspect, and export repositories.
                </p>
                <button
                  onClick={onOpenGitHubImport}
                  className="w-full py-1.5 px-3 rounded bg-[#238636] hover:bg-[#2ea043] text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Import from GitHub</span>
                </button>
              </div>

              <div className="p-3 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-1.5">
                <div className="text-[11px] font-semibold text-[#858585] uppercase">GitHub Actions CI/CD</div>
                <p className="text-[11px] text-[#858585]">
                  Anchor build workflow template ready at:
                </p>
                <div className="text-[10px] font-mono text-[#9cdcfe]">
                  .github/workflows/anchor-build.yml
                </div>
                <div className="text-[10px] text-[#89d185]">
                  Pinned toolchain: Rust 1.83.0 / Solana 1.18.26 / Anchor 0.30.1
                </div>
              </div>
            </div>
          )}

          {/* Packages & Capabilities View */}
          {activeActivity === 'packages' && (() => {
            const manifestFile = project.files.find((f) => f.path === 'manifest.toml');
            const lockFile = project.files.find((f) => f.path === 'manifest.lock');

            let parsedConfig: ReturnType<typeof PackageManager.parsePackageToml> | null = null;
            if (manifestFile) {
              try {
                parsedConfig = PackageManager.parsePackageToml(manifestFile.content);
              } catch {
                parsedConfig = null;
              }
            }

            let parsedLock: ReturnType<typeof PackageManager.parseLockfile> | null = null;
            if (lockFile) {
              try {
                parsedLock = PackageManager.parseLockfile(lockFile.content);
              } catch {
                parsedLock = null;
              }
            }

            const handleInitManifest = () => {
              const defaultToml = PackageManager.initPackage(project.name || 'manifest-project');
              if (onWriteFile) {
                onWriteFile('manifest.toml', defaultToml);
              } else {
                onCreateFile('manifest.toml');
              }
              onSelectFile('manifest.toml');
              onShowToast?.('Created manifest.toml');
            };

            const handleAddDep = async (pkgName: string, constraint: string) => {
              if (!manifestFile) {
                onShowToast?.('Initialize manifest.toml first');
                return;
              }
              setPkgBusy(true);
              try {
                const res = await PackageManager.addDependencyAsync(
                  manifestFile.content,
                  pkgName.trim(),
                  constraint.trim() || '^1.0.0',
                  { cache: packageCache }
                );
                if (!res.ok) {
                  const errors = res.diagnostics.map((d) => `[${d.code}] ${d.message}`);
                  setVerifyStatus({ checked: true, ok: false, errors });
                  onShowToast?.(`Error adding ${pkgName}: ${errors[0] || 'Resolution failed'}`);
                  return;
                }
                if (onWriteFile) {
                  onWriteFile('manifest.toml', res.toml);
                  if (res.lock) onWriteFile('manifest.lock', res.lock);
                }
                setVerifyStatus(null);
                await refreshPackageCacheList();
                onShowToast?.(`Pinned ${pkgName} (${res.installed.length} pkg(s) cached)`);
              } finally {
                setPkgBusy(false);
              }
            };

            const handleRemoveDep = (pkgName: string) => {
              if (!manifestFile) return;
              const res = PackageManager.removeDependency(manifestFile.content, pkgName);
              if (!res.ok) {
                const errMsg = res.result.diagnostics.map((d) => d.message).join('; ') || 'Removal failed';
                onShowToast?.(`Error removing ${pkgName}: ${errMsg}`);
                return;
              }
              if (onWriteFile) {
                onWriteFile('manifest.toml', res.toml);
                if (res.lock) onWriteFile('manifest.lock', res.lock);
              }
              setVerifyStatus(null);
              onShowToast?.(`Removed dependency ${pkgName}`);
            };

            const handleInstallToCache = async (offline = false) => {
              if (!manifestFile) return;
              setPkgBusy(true);
              try {
                const res = await PackageManager.installDependencies(
                  manifestFile.content,
                  lockFile?.content,
                  { cache: packageCache, offline }
                );
                if (!res.ok) {
                  const errors = res.diagnostics.map((d) => `[${d.code}] ${d.message}`);
                  setVerifyStatus({ checked: true, ok: false, errors });
                  onShowToast?.(errors[0] || 'Install failed');
                  return;
                }
                if (onWriteFile && res.lock) {
                  onWriteFile('manifest.lock', res.lock);
                }
                await refreshPackageCacheList();
                setVerifyStatus({ checked: true, ok: true, errors: [] });
                onShowToast?.(`Synced ${res.installed.length} package(s) to ${packageCache.backendName}`);
              } finally {
                setPkgBusy(false);
              }
            };

            const handleVerify = async () => {
              if (!manifestFile) return;
              setPkgBusy(true);
              try {
                const res = await PackageManager.verifyPackageDetailed(manifestFile.content, lockFile?.content, {
                  cache: packageCache,
                });
                setVerifyStatus({ checked: true, ok: res.ok, errors: res.errors });
                if (res.ok) {
                  onShowToast?.(`Verified lockfile v${res.lockfileVersion || 1} & SHA-256 checksums`);
                } else {
                  onShowToast?.(`Verification issue: ${res.errors[0] || 'Unknown'}`);
                }
              } finally {
                setPkgBusy(false);
              }
            };

            const handleCleanCache = async () => {
              const removed = await packageCache.clean();
              await refreshPackageCacheList();
              onShowToast?.(`Cleared ${removed} cached package(s)`);
            };

            const allStdModules = StdLibraryRegistry.getInstance().listModules();
            const filteredStdModules = allStdModules.filter((m) =>
              m.name.toLowerCase().includes(stdlibFilter.toLowerCase()) ||
              m.description.toLowerCase().includes(stdlibFilter.toLowerCase())
            );

            const officialPackages = Object.keys(OFFICIAL_PACKAGE_REGISTRY);
            const totalCachedBytes = cachedArtifacts.reduce((acc, a) => acc + a.byteLength, 0);
            const dependencyTreeText = manifestFile
              ? PackageManager.formatDependencyTree(manifestFile.content, lockFile?.content)
              : '';

            return (
              <div className="flex-1 flex flex-col min-h-0 bg-[#181818]">
                {/* Sub-tab Navigation */}
                <div className="flex items-center border-b border-[#2d2d2d] bg-[#1a1a1a] px-2 py-1.5 gap-1 shrink-0">
                  <button
                    onClick={() => setPackageSubTab('dependencies')}
                    className={`flex-1 py-1 px-2 text-[11px] font-medium rounded transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      packageSubTab === 'dependencies'
                        ? 'bg-[#252526] text-[#ffffff] border border-[#3c3c3c]'
                        : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#202020]'
                    }`}
                  >
                    <Package className="w-3.5 h-3.5 text-[#569cd6]" />
                    <span>Packages</span>
                  </button>
                  <button
                    onClick={() => setPackageSubTab('stdlib')}
                    className={`flex-1 py-1 px-2 text-[11px] font-medium rounded transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      packageSubTab === 'stdlib'
                        ? 'bg-[#252526] text-[#ffffff] border border-[#3c3c3c]'
                        : 'text-[#858585] hover:text-[#cccccc] hover:bg-[#202020]'
                    }`}
                  >
                    <BookOpen className="w-3.5 h-3.5 text-[#4ec9b0]" />
                    <span>Stdlib (std::*)</span>
                  </button>
                </div>

                {/* Sub-tab 1: Project Dependencies */}
                {packageSubTab === 'dependencies' && (
                  <div className="flex-1 overflow-y-auto p-3 space-y-3 custom-scrollbar">
                    {!manifestFile ? (
                      <div className="p-3.5 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-2.5 text-center">
                        <Package className="w-8 h-8 text-[#569cd6] mx-auto opacity-75" />
                        <div>
                          <div className="text-xs font-semibold text-[#ffffff]">No manifest.toml Found</div>
                          <p className="text-[10px] text-[#858585] mt-1 leading-relaxed">
                            Initialize a package configuration to manage versioned dependencies, GitHub commit pins, capability limits, and offline archives.
                          </p>
                        </div>
                        <button
                          onClick={handleInitManifest}
                          className="w-full py-1.5 px-3 rounded bg-[#569cd6] hover:bg-[#4a89bd] text-[#ffffff] font-medium text-xs transition cursor-pointer flex items-center justify-center gap-1.5 shadow-sm"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Initialize manifest.toml</span>
                        </button>
                      </div>
                    ) : (
                      <>
                        {/* Package Meta Header */}
                        <div className="p-2.5 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-2">
                          <div className="flex items-center justify-between gap-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Package className="w-4 h-4 text-[#569cd6] shrink-0" />
                              <span className="font-semibold text-xs text-[#ffffff] truncate">
                                {parsedConfig?.name || 'package'}
                              </span>
                              <span className="text-[9px] px-1.5 py-0.2 rounded bg-[#252526] text-[#89d185] font-mono border border-[#2d2d2d]">
                                v{parsedConfig?.version || '0.1.0'}
                              </span>
                            </div>
                            <div className="flex items-center gap-1">
                              <button
                                disabled={pkgBusy}
                                onClick={() => void handleInstallToCache(false)}
                                title="Install dependencies to persistent offline cache & update lockfile v2"
                                className="p-1 rounded hover:bg-[#2a2a2a] text-[#858585] hover:text-[#569cd6] transition cursor-pointer disabled:opacity-50"
                              >
                                <Download className="w-3.5 h-3.5" />
                              </button>
                              <button
                                disabled={pkgBusy}
                                onClick={() => void handleVerify()}
                                title="Verify capability policy & lockfile SHA-256 integrity"
                                className="p-1 rounded hover:bg-[#2a2a2a] text-[#858585] hover:text-[#4ec9b0] transition cursor-pointer disabled:opacity-50"
                              >
                                <ShieldCheck className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => onSelectFile('manifest.toml')}
                                title="Open manifest.toml"
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#252526] hover:bg-[#2d2d2d] text-[#9cdcfe] border border-[#2d2d2d] transition cursor-pointer"
                              >
                                toml
                              </button>
                              {lockFile && (
                                <button
                                  onClick={() => onSelectFile('manifest.lock')}
                                  title="Open manifest.lock"
                                  className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#252526] hover:bg-[#2d2d2d] text-[#ce9178] border border-[#2d2d2d] transition cursor-pointer"
                                >
                                  v{parsedLock?.lockfileVersion || 1}
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Root Capabilities Summary */}
                          {parsedConfig && (
                            <div className="flex flex-wrap items-center gap-1 text-[9px] font-mono text-[#858585]">
                              <span>caps:</span>
                              {(parsedConfig.capabilities || []).map((c) => (
                                <span key={c} className="px-1 rounded bg-[#1e2a22] text-[#89d185] border border-[#2b4c33]">
                                  +{c}
                                </span>
                              ))}
                              {(parsedConfig.deniedCapabilities || []).map((c) => (
                                <span key={c} className="px-1 rounded bg-[#2a1e1e] text-[#f48771] border border-[#4c2b2b]">
                                  -{c}
                                </span>
                              ))}
                            </div>
                          )}

                          {/* Verification Banner */}
                          {verifyStatus && (
                            <div
                              className={`p-2 rounded text-[10px] flex items-start gap-1.5 ${
                                verifyStatus.ok
                                  ? 'bg-[#1e2a22] text-[#89d185] border border-[#2b4c33]'
                                  : 'bg-[#2a1e1e] text-[#f48771] border border-[#4c2b2b]'
                              }`}
                            >
                              {verifyStatus.ok ? (
                                <>
                                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                  <span>Verified: lockfile &amp; archive SHA-256 digests match capability policy.</span>
                                </>
                              ) : (
                                <>
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                  <div>
                                    <div className="font-semibold">Package Verification Error:</div>
                                    <ul className="list-disc list-inside space-y-0.5 mt-0.5">
                                      {verifyStatus.errors.map((err, i) => (
                                        <li key={i} className="break-words">{err}</li>
                                      ))}
                                    </ul>
                                  </div>
                                </>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Declared Dependencies & Tree View */}
                        <div className="space-y-1.5">
                          <div className="text-[10px] font-semibold text-[#858585] uppercase flex items-center justify-between">
                            <span>Dependencies ({Object.keys(parsedConfig?.dependencies || {}).length})</span>
                            <button
                              onClick={() => setShowDepTree((prev) => !prev)}
                              className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[#1f1f1f] hover:bg-[#252526] text-[#9cdcfe] border border-[#2d2d2d] cursor-pointer"
                            >
                              {showDepTree ? 'list view' : 'tree view'}
                            </button>
                          </div>

                          {showDepTree ? (
                            <pre className="p-2 rounded bg-[#141414] border border-[#2d2d2d] text-[10px] font-mono text-[#cccccc] overflow-x-auto leading-relaxed">
                              {dependencyTreeText}
                            </pre>
                          ) : Object.keys(parsedConfig?.dependencies || {}).length === 0 ? (
                            <div className="p-2.5 rounded bg-[#1f1f1f] border border-[#2d2d2d] text-[10px] text-[#858585] text-center">
                              No dependencies declared. Add official or GitHub packages below.
                            </div>
                          ) : (
                            Object.entries(parsedConfig?.dependencies || {}).map(([pkg, req]) => {
                              const locked = parsedLock?.packages?.[pkg];
                              const reqCaps = locked?.requiredCapabilities || [];
                              return (
                                <div
                                  key={pkg}
                                  className="p-2 rounded bg-[#1f1f1f] border border-[#2d2d2d] flex items-center justify-between gap-2"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="font-semibold text-xs text-[#ffffff] truncate">{pkg}</span>
                                      <span className="text-[9px] font-mono px-1 rounded bg-[#252526] text-[#9cdcfe] border border-[#2d2d2d]">
                                        {String(req)}
                                      </span>
                                      {reqCaps.length > 0 ? (
                                        <span className="text-[9px] font-mono px-1 rounded bg-[#2a241e] text-[#dcdcaa] border border-[#4c3d2b]">
                                          {reqCaps.join(', ')}
                                        </span>
                                      ) : (
                                        <span className="text-[9px] font-mono px-1 rounded bg-[#1e2a22] text-[#89d185] border border-[#2b4c33]">
                                          pure
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[9px] text-[#858585] flex items-center gap-1 mt-0.5 font-mono">
                                      {locked ? (
                                        <>
                                          <span className="text-[#89d185]">v{locked.version}</span>
                                          {locked.resolvedCommit && (
                                            <span className="text-[#ce9178]" title={`Commit ${locked.resolvedCommit}`}>
                                              @{locked.resolvedCommit.slice(0, 8)}
                                            </span>
                                          )}
                                          <span>•</span>
                                          <span className="truncate max-w-[115px]" title={locked.integrity}>
                                            {locked.integrity.slice(0, 15)}...
                                          </span>
                                        </>
                                      ) : (
                                        <span className="text-[#dcdcaa]">unlocked</span>
                                      )}
                                    </div>
                                  </div>
                                  <button
                                    onClick={() => handleRemoveDep(pkg)}
                                    title={`Remove ${pkg}`}
                                    className="p-1 rounded hover:bg-[#2a2a2a] text-[#858585] hover:text-[#f48771] transition cursor-pointer shrink-0"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              );
                            })
                          )}
                        </div>

                        {/* Quick-add Official Catalog */}
                        <div className="space-y-1.5">
                          <div className="text-[10px] font-semibold text-[#858585] uppercase">
                            Official Registry Catalog
                          </div>
                          <div className="grid grid-cols-2 gap-1.5">
                            {officialPackages.map((pkg) => {
                              const isAdded = Boolean(parsedConfig?.dependencies?.[pkg]);
                              const latest = OFFICIAL_PACKAGE_REGISTRY[pkg]?.[0];
                              const pkgCaps = latest?.requiredCapabilities || [];
                              return (
                                <button
                                  key={pkg}
                                  disabled={isAdded || pkgBusy}
                                  onClick={() => void handleAddDep(pkg, `^${latest?.version || '1.0.0'}`)}
                                  title={
                                    pkgCaps.length > 0
                                      ? `${pkg} requires capability: ${pkgCaps.join(', ')}`
                                      : `${pkg} (pure)`
                                  }
                                  className={`p-1.5 rounded text-left border transition text-[10px] flex items-center justify-between cursor-pointer ${
                                    isAdded
                                      ? 'bg-[#1a1a1a] border-[#252526] text-[#606060] cursor-not-allowed'
                                      : 'bg-[#1f1f1f] hover:bg-[#252526] border-[#2d2d2d] text-[#cccccc] hover:text-[#ffffff]'
                                  }`}
                                >
                                  <div className="min-w-0">
                                    <div className="font-mono truncate">{pkg}</div>
                                    <div className="text-[8px] text-[#858585] font-mono">
                                      {pkgCaps.length > 0 ? pkgCaps.join(',') : 'pure'}
                                    </div>
                                  </div>
                                  {isAdded ? (
                                    <Check className="w-3 h-3 text-[#89d185] shrink-0" />
                                  ) : (
                                    <Plus className="w-3 h-3 text-[#569cd6] shrink-0" />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* Add Registry or GitHub Commit-Pinned Dependency */}
                        <div className="p-2.5 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-2">
                          <div className="text-[10px] font-semibold text-[#858585] uppercase flex items-center justify-between">
                            <span>Add Registry or GitHub Spec</span>
                            <span className="text-[9px] font-mono text-[#6e7681]">pinned only</span>
                          </div>
                          <div className="grid grid-cols-2 gap-1.5">
                            <input
                              type="text"
                              placeholder="pkg or github:org/repo@v1.0.0"
                              value={selectedCatalogPkg}
                              onChange={(e) => setSelectedCatalogPkg(e.target.value)}
                              className="w-full bg-[#181818] border border-[#2d2d2d] rounded px-2 py-1 text-[11px] text-[#cccccc] focus:border-[#569cd6] focus:outline-none font-mono"
                            />
                            <input
                              type="text"
                              placeholder="^1.0.0 or tag/sha"
                              value={customConstraint}
                              onChange={(e) => setCustomConstraint(e.target.value)}
                              className="w-full bg-[#181818] border border-[#2d2d2d] rounded px-2 py-1 text-[11px] text-[#cccccc] focus:border-[#569cd6] focus:outline-none font-mono"
                            />
                          </div>
                          <button
                            disabled={pkgBusy}
                            onClick={() => void handleAddDep(selectedCatalogPkg, customConstraint)}
                            className="w-full py-1 px-2.5 rounded bg-[#2d2d2d] hover:bg-[#383838] text-[#cccccc] hover:text-[#ffffff] font-medium text-xs transition cursor-pointer flex items-center justify-center gap-1.5 border border-[#3c3c3c] disabled:opacity-50"
                          >
                            <Plus className="w-3.5 h-3.5 text-[#569cd6]" />
                            <span>Resolve &amp; Pin Dependency</span>
                          </button>
                        </div>

                        {/* Persistent Offline Package Cache */}
                        <div className="p-2.5 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-1.5">
                          <div className="flex items-center justify-between text-[10px]">
                            <span className="font-semibold text-[#858585] uppercase">
                              Offline Cache ({packageCache.backendName})
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                onClick={() => void handleInstallToCache(true)}
                                title="Verify strictly using offline cached archives"
                                className="px-1.5 py-0.5 rounded bg-[#252526] hover:bg-[#2d2d2d] text-[#9cdcfe] border border-[#2d2d2d] font-mono text-[9px] cursor-pointer"
                              >
                                offline check
                              </button>
                              <button
                                onClick={() => void handleCleanCache()}
                                title="Clear cached package archives"
                                className="px-1.5 py-0.5 rounded bg-[#252526] hover:bg-[#2d2d2d] text-[#f48771] border border-[#2d2d2d] font-mono text-[9px] cursor-pointer"
                              >
                                clean
                              </button>
                            </div>
                          </div>
                          <div className="text-[10px] font-mono text-[#858585]">
                            {cachedArtifacts.length} archive(s) • {(totalCachedBytes / 1024).toFixed(1)} KB verified SHA-256
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* Sub-tab 2: Standard Library Explorer */}
                {packageSubTab === 'stdlib' && (
                  <div className="flex-1 overflow-y-auto p-3 space-y-2.5 custom-scrollbar">
                    {/* Search / Filter input */}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#858585] absolute left-2.5 top-2" />
                      <input
                        type="text"
                        placeholder="Filter std::* modules..."
                        value={stdlibFilter}
                        onChange={(e) => setStdlibFilter(e.target.value)}
                        className="w-full bg-[#1f1f1f] border border-[#2d2d2d] rounded pl-8 pr-2 py-1.5 text-xs text-[#cccccc] focus:border-[#4ec9b0] focus:outline-none font-sans"
                      />
                    </div>

                    <div className="space-y-1.5">
                      {filteredStdModules.map((mod) => {
                        const isPure = mod.capabilities.length === 0;
                        const isCopied = copiedModule === mod.name;
                        return (
                          <div
                            key={mod.name}
                            className="p-2.5 rounded-lg bg-[#1f1f1f] border border-[#2d2d2d] space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="font-semibold text-xs text-[#ffffff] font-mono">
                                {mod.name}
                              </span>
                              <div className="flex items-center gap-1">
                                {isPure ? (
                                  <span className="text-[9px] px-1.5 py-0.2 rounded bg-[#1e2a22] text-[#89d185] border border-[#2b4c33]">
                                    pure
                                  </span>
                                ) : (
                                  <span className="text-[9px] px-1.5 py-0.2 rounded bg-[#2a241e] text-[#dcdcaa] border border-[#4c3d2b]">
                                    {mod.capabilities.join(', ')}
                                  </span>
                                )}
                                <button
                                  onClick={() => {
                                    const importStmt = `import { } from "${mod.name}";\n`;
                                    navigator.clipboard?.writeText(importStmt);
                                    setCopiedModule(mod.name);
                                    setTimeout(() => setCopiedModule(null), 1500);
                                    onShowToast?.(`Copied import for ${mod.name}`);
                                  }}
                                  title="Copy import statement"
                                  className="p-1 rounded hover:bg-[#2a2a2a] text-[#858585] hover:text-[#4ec9b0] transition cursor-pointer"
                                >
                                  {isCopied ? <Check className="w-3 h-3 text-[#89d185]" /> : <Copy className="w-3 h-3" />}
                                </button>
                              </div>
                            </div>
                            <p className="text-[10px] text-[#858585] leading-relaxed">{mod.description}</p>
                            <div className="flex items-center gap-2 pt-1 border-t border-[#252526] text-[9px] text-[#666666] font-mono">
                              <span>Lang: Manifest</span>
                              <span>•</span>
                              <span>Status: Implemented</span>
                              <span>•</span>
                              <span>Targets: MVM, Web-JS, WASM</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Settings View */}
          {activeActivity === 'settings' && (
            <div className="flex-1 overflow-y-auto p-3 space-y-3 custom-scrollbar">
              <div className="space-y-1">
                <label className="text-[#cccccc] text-xs">Editor Font Size ({settings.fontSize}px)</label>
                <input
                  type="range"
                  min="11"
                  max="18"
                  value={settings.fontSize}
                  onChange={(e) => onUpdateSettings({ ...settings, fontSize: Number(e.target.value) })}
                  className="w-full accent-[#569cd6]"
                />
              </div>

              <label className="flex items-center justify-between p-2 rounded bg-[#1f1f1f] border border-[#2d2d2d] cursor-pointer">
                <span className="text-xs text-[#cccccc]">Word Wrap</span>
                <input
                  type="checkbox"
                  checked={settings.wordWrap}
                  onChange={(e) => onUpdateSettings({ ...settings, wordWrap: e.target.checked })}
                  className="accent-[#569cd6] cursor-pointer"
                />
              </label>

              <div className="pt-2 border-t border-[#2d2d2d] space-y-2">
                {onOpenSettings && (
                  <button
                    onClick={onOpenSettings}
                    className="w-full py-1.5 px-2.5 rounded bg-[#242424] hover:bg-[#2d2d2d] text-[#cccccc] font-medium text-xs transition cursor-pointer flex items-center justify-center gap-1.5 border border-[#2d2d2d]"
                  >
                    <Settings className="w-3.5 h-3.5 text-[#9cdcfe]" />
                    <span>Project & Studio Settings</span>
                  </button>
                )}
                <button
                  onClick={onOpenDevTools}
                  className="w-full py-1.5 px-2.5 rounded bg-[#242424] hover:bg-[#2d2d2d] text-[#cccccc] font-medium text-xs transition cursor-pointer flex items-center justify-center gap-1.5 border border-[#2d2d2d]"
                >
                  <Cpu className="w-3.5 h-3.5 text-[#9cdcfe]" />
                  <span>Compiler Testbench</span>
                </button>
              </div>
            </div>
          )}

          {/* Project Switcher Footer */}
          <div className="p-2 border-t border-[#2d2d2d] bg-[#181818]">
            <select
              value={TEMPLATES.some((t) => t.name === project.name) ? TEMPLATES.find((t) => t.name === project.name)?.id : 'custom'}
              onChange={(e) => onSelectTemplate(e.target.value)}
              className="w-full bg-[#1f1f1f] border border-[#2d2d2d] rounded px-2 py-1 text-xs text-[#cccccc] outline-none cursor-pointer hover:border-[#454545]"
            >
              {TEMPLATES.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
    </div>
  );
};
