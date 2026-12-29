import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as Y from 'yjs';
import type { Awareness } from 'y-protocols/awareness';
import { useRouter } from '@void/react';
import { Badge, Button, DropdownMenu, Empty, LayerCard, LayerDialog, Text } from '@cloudflare/kumo';
import {
  ArrowClockwiseIcon,
  ClockCounterClockwiseIcon,
  DotsThreeIcon,
  EyeIcon,
  FloppyDiskIcon,
  ListBulletsIcon,
  PaperclipIcon,
  PencilSimpleIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react';
import type { ZeeeProvider, Collaborator, ConnectionStatus, SaveStatus } from '../client/provider';
import type { PageRecord, PageNavigation, RevisionRecord, SessionUser } from '../server/types';
import type { LinkTarget } from '../markdown/wiki';
import { attachmentMarkdown, uploadAttachment } from '../client/attachments';
import { updatePageTitleByPath } from '../client/pagePathApi';
import { formatDate } from '../shared/format';
import { pagePathName, validatePagePath } from '../shared/pagePath';
import type { CodeEditorHandle } from './CodeEditor';
import { MobileSheet } from './MobileSheet';
import { PagePathBreadcrumb } from './PagePathBreadcrumb';
import { PagePathInput } from './PagePathInput';
import { RevisionPreview } from './RevisionPreview';
import type { SidePanelInfo } from './MarkdownView';

const CodeEditor = lazy(() => import('./CodeEditor'));
const MarkdownView = lazy(() =>
  import('./MarkdownView').then((module) => ({ default: module.MarkdownView })),
);

const editorClassName =
  'min-h-[calc(60svh-3.5rem)] w-full flex-1 lg:min-h-[calc(100vh-18rem-4.5rem)]';

const SIDE_PANEL_STORAGE_KEY = 'zeee.read-side-panel.v1';
const DESKTOP_QUERY = '(min-width: 1280px)';

type Props = {
  page: PageRecord;
  user: SessionUser;
  revisions: RevisionRecord[];
  pages: PageNavigation[];
  linkTargets?: LinkTarget[];
};

type Collaboration = {
  text: Y.Text;
  awareness: Awareness;
  undoManager: Y.UndoManager;
};

type Mode = 'read' | 'edit';

export function Editor({ page, user, revisions, pages, linkTargets }: Props) {
  const router = useRouter();
  const renderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const providerRef = useRef<ZeeeProvider | null>(null);
  const composingRef = useRef(false);
  const titleSaveSeqRef = useRef(0);
  const outlineBeforeHistoryRef = useRef(false);
  const previewFromHistoryRef = useRef(false);
  const [mode, setMode] = useState<Mode>('read');
  const [markdown, setMarkdown] = useState(page.markdown);
  const [collaboration, setCollaboration] = useState<Collaboration | null>(null);
  const [title, setTitle] = useState(page.title);
  const [savedTitle, setSavedTitle] = useState(page.title);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ state: 'saved', pending: 0 });
  const [users, setUsers] = useState<Collaborator[]>([]);
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [sidePanelOpen, setSidePanelOpen] = useState(true);
  const [sidePanelInfo, setSidePanelInfo] = useState<SidePanelInfo>({
    available: false,
    hasToc: false,
    hasBacklinks: false,
  });
  const sidePanelRestoredRef = useRef(false);
  const lastSidePanelOpenRef = useRef(sidePanelOpen);
  const [previewRevision, setPreviewRevision] = useState<RevisionRecord | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(0);
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [editorReady, setEditorReady] = useState(false);
  const uploadingRef = useRef(0);
  const codeEditorRef = useRef<CodeEditorHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const targets = useMemo<LinkTarget[]>(
    () => linkTargets ?? pages.map((item) => ({ ...item, aliases: [] as string[] })),
    [linkTargets, pages],
  );
  const titleValidation = useMemo(
    () => (title.trim() ? validatePagePath(title, pages, { excludeId: page.id }) : null),
    [title, pages, page.id],
  );
  const titleName = pagePathName(title);

  useEffect(() => {
    let cancelled = false;
    let provider: ZeeeProvider | undefined;
    let observer: (() => void) | undefined;
    let doc: Y.Doc | undefined;
    let text: Y.Text | undefined;
    let awareness: Awareness | undefined;
    let undoManager: Y.UndoManager | undefined;

    void (async () => {
      try {
        const [yjs, awarenessModule, providerModule] = await Promise.all([
          import('yjs'),
          import('y-protocols/awareness'),
          import('../client/provider'),
        ]);
        if (cancelled) return;

        const yDoc = new yjs.Doc();
        const yText = yDoc.getText('markdown');
        const localAwareness = new awarenessModule.Awareness(yDoc);
        const localUndoManager = new yjs.UndoManager(yText);
        doc = yDoc;
        text = yText;
        awareness = localAwareness;
        undoManager = localUndoManager;

        localAwareness.setLocalStateField('user', {
          name: user.displayName,
          color: colorFor(user.displayName),
        });

        const response = await fetch(`/api/pages/${page.id}/state`).catch(() => null);
        if (response?.ok) {
          yjs.applyUpdate(yDoc, new Uint8Array(await response.arrayBuffer()));
        }
        if (cancelled) return;
        localUndoManager.clear();

        setMarkdown(yText.toJSON());
        observer = () => {
          if (renderTimerRef.current) clearTimeout(renderTimerRef.current);
          renderTimerRef.current = setTimeout(() => setMarkdown(yText.toJSON()), 120);
        };
        yText.observe(observer);

        provider = new providerModule.ZeeeProvider(
          page.id,
          yDoc,
          localAwareness,
          response?.ok ? page.markdown : false,
          setStatus,
          setUsers,
          setSaveStatus,
          user.id,
        );
        providerRef.current = provider;
        await provider.ready;
        if (cancelled) return;
        localUndoManager.clear();
        setMarkdown(yText.toJSON());
        setCollaboration({ text: yText, awareness: localAwareness, undoManager: localUndoManager });
      } catch (loadError) {
        if (cancelled) return;
        setError(loadError instanceof Error ? loadError.message : '本文を読み込めませんでした');
      }
    })();

    return () => {
      cancelled = true;
      if (renderTimerRef.current) {
        clearTimeout(renderTimerRef.current);
        renderTimerRef.current = null;
      }
      if (observer && text) text.unobserve(observer);
      provider?.destroy();
      providerRef.current = null;
      undoManager?.destroy();
      awareness?.destroy();
      doc?.destroy();
      setCollaboration(null);
    };
  }, [page.id, user.id]);

  useEffect(() => {
    const start = () => {
      composingRef.current = true;
    };
    const end = () => {
      composingRef.current = false;
    };
    window.addEventListener('compositionstart', start, true);
    window.addEventListener('compositionend', end, true);
    return () => {
      window.removeEventListener('compositionstart', start, true);
      window.removeEventListener('compositionend', end, true);
    };
  }, []);

  useEffect(() => {
    if (title === savedTitle && saveStatus.pending === 0 && saveStatus.state !== 'failed') return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [title, savedTitle, saveStatus.pending, saveStatus.state]);

  useEffect(() => {
    if (sidePanelRestoredRef.current) return;
    sidePanelRestoredRef.current = true;
    try {
      const stored = window.localStorage.getItem(SIDE_PANEL_STORAGE_KEY);
      if (stored !== 'open' && stored !== 'closed') return;
      setSidePanelOpen(stored === 'open');
    } catch {
      return;
    }
  }, []);

  useEffect(() => {
    if (!sidePanelRestoredRef.current || sidePanelOpen === lastSidePanelOpenRef.current) return;
    lastSidePanelOpenRef.current = sidePanelOpen;
    try {
      window.localStorage.setItem(SIDE_PANEL_STORAGE_KEY, sidePanelOpen ? 'open' : 'closed');
    } catch {
      return;
    }
  }, [sidePanelOpen]);

  const handleSidePanelInfoChange = useCallback((next: SidePanelInfo) => {
    setSidePanelInfo((current) =>
      current.available === next.available &&
      current.hasToc === next.hasToc &&
      current.hasBacklinks === next.hasBacklinks
        ? current
        : next,
    );
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || composingRef.current) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;

      const key = event.key.toLowerCase();
      if (key === 'e') {
        event.preventDefault();
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
          active.blur();
        }
        toggleMode();
        return;
      }
      if (key === 's') {
        event.preventDefault();
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
          active.blur();
        }
        if (!busy) void saveRevision();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mode, collaboration, markdown, busy]);

  function toggleMode() {
    // Do not unmount the editor while uploads are pending; their Markdown
    // would have nowhere to be inserted.
    if (uploadingRef.current > 0) return;
    if (mode === 'read') {
      setOutlineOpen(false);
      setMode('edit');
      return;
    }
    collaboration?.awareness.setLocalStateField('cursor', null);
    setMarkdown(collaboration?.text.toJSON() ?? markdown);
    setMode('read');
  }

  function toggleOutline() {
    if (historyOpen) {
      setHistoryOpen(false);
      if (isDesktop) setSidePanelOpen(true);
      else setOutlineOpen(true);
      return;
    }
    if (isDesktop) setSidePanelOpen((open) => !open);
    else setOutlineOpen((open) => !open);
  }

  function toggleHistory() {
    if (!historyOpen) {
      outlineBeforeHistoryRef.current = outlineOpen;
      setOutlineOpen(false);
      setHistoryOpen(true);
      return;
    }
    setHistoryOpen(false);
    if (!isDesktop && outlineBeforeHistoryRef.current) setOutlineOpen(true);
  }

  async function saveTitle() {
    if (!title.trim()) {
      setTitle(savedTitle);
      return;
    }
    const validation = validatePagePath(title, pages, { excludeId: page.id });
    if (!validation.ok) {
      setError(validation.message);
      return;
    }
    const next = validation.path;
    if (next === savedTitle) {
      setTitle(next);
      setError('');
      return;
    }

    setError('');
    const seq = titleSaveSeqRef.current + 1;
    titleSaveSeqRef.current = seq;
    const result = await updatePageTitleByPath(page.id, next);
    if (seq !== titleSaveSeqRef.current) return;
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setTitle((current) => (current.trim() === next ? next : current));
    setSavedTitle(next);
    window.dispatchEvent(
      new CustomEvent('zeee:page-renamed', { detail: { id: page.id, title: next } }),
    );
  }

  async function saveRevision() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/pages/${page.id}/snapshot`, { method: 'POST' });
      if (!response.ok) {
        setError('版を保存できませんでした');
        setBusy(false);
        return;
      }
      window.location.reload();
    } catch {
      setError('版を保存できませんでした');
      setBusy(false);
    }
  }

  function openRevisionPreview(revision: RevisionRecord) {
    setRestoreError('');
    if (!isDesktop) {
      previewFromHistoryRef.current = historyOpen;
      setHistoryOpen(false);
    }
    setPreviewRevision(revision);
  }

  async function restoreRevision() {
    if (!previewRevision || restoreBusy) return;
    setRestoreBusy(true);
    setRestoreError('');
    try {
      const response = await fetch(`/api/pages/${page.id}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: previewRevision.version }),
      });
      if (!response.ok) {
        setRestoreError('復元できませんでした。接続を確認して再試行してください。');
        setRestoreBusy(false);
        return;
      }
      window.location.reload();
    } catch {
      setRestoreError('復元できませんでした。接続を確認して再試行してください。');
      setRestoreBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    setDeleteError('');
    try {
      const response = await fetch(`/api/pages/${page.id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`delete failed: ${response.status}`);
      setDeleteOpen(false);
      setBusy(false);
      void router.visit('/trash');
    } catch {
      setDeleteError('ページをゴミ箱に移動できませんでした。もう一度お試しください。');
      setBusy(false);
    }
  }

  const others = users.filter((item) => item.name !== user.displayName);
  const handleFiles = useCallback(
    async (files: File[]) => {
      const queue = files.filter((file) => file.size > 0);
      if (queue.length === 0) return;
      if (!codeEditorRef.current) {
        setUploadErrors(['エディタの準備ができていません。少し待ってから再試行してください。']);
        return;
      }
      uploadingRef.current += queue.length;
      setUploading((count) => count + queue.length);
      setUploadErrors([]);
      for (const file of queue) {
        try {
          const attachment = await uploadAttachment(page.id, file);
          if (!codeEditorRef.current?.insertMarkdown(attachmentMarkdown(attachment))) {
            setUploadErrors((errors) => [
              ...errors,
              `${file.name}: 添付は保存されましたがエディタに挿入できませんでした (${attachment.url})`,
            ]);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setUploadErrors((errors) => [...errors, `${file.name}: ${message}`]);
        } finally {
          uploadingRef.current = Math.max(0, uploadingRef.current - 1);
          setUploading((count) => Math.max(0, count - 1));
        }
      }
    },
    [page.id],
  );
  const sidePanelActionLabel = sidePanelInfo.hasToc
    ? sidePanelInfo.hasBacklinks
      ? '目次とバックリンク'
      : '目次'
    : 'バックリンク';
  const showSidePanelToggle = mode === 'read' && sidePanelInfo.available;
  const outlineVisible = isDesktop ? sidePanelOpen && !historyOpen : outlineOpen;

  return (
    <div className="flex w-full flex-col gap-4">
      <header className="flex flex-col gap-2 border-b border-kumo-line pb-3">
        <PagePathBreadcrumb title={savedTitle} />

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
          <div className="min-w-0 sm:flex-1">
            {mode === 'edit' ? (
              <PagePathInput
                value={title}
                onChange={(value) => {
                  setTitle(value);
                  if (error) setError('');
                }}
                pages={pages}
                ariaLabel="タイトル（パス）"
                placeholder="例: プロジェクト/設計"
                required
                maxLength={200}
                size="lg"
                className="w-full"
                invalid={titleValidation !== null && !titleValidation.ok}
                onBlur={() => void saveTitle()}
                onEnter={() => void saveTitle()}
              />
            ) : (
              <div className="flex h-10 items-center">
                <h1
                  className="w-full truncate text-2xl font-semibold text-kumo-strong"
                  title={savedTitle}
                >
                  {titleName || '無題'}
                </h1>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <SaveStatusBadge
              connection={status}
              save={saveStatus}
              onRetry={() => providerRef.current?.retry()}
            />
            {others.map((item) => (
              <Badge variant="neutral" key={`${item.name}-${item.color}`}>
                {item.name}
              </Badge>
            ))}

            <div className="ml-auto flex shrink-0 items-center gap-1 sm:ml-0">
              <Button
                type="button"
                variant={mode === 'read' ? 'primary' : 'secondary'}
                icon={mode === 'read' ? <PencilSimpleIcon size={15} /> : <EyeIcon size={15} />}
                onClick={toggleMode}
                disabled={uploading > 0}
                title={
                  mode === 'read'
                    ? '編集モードに切り替え（⌘E / Ctrl+E）'
                    : uploading > 0
                      ? 'アップロードの完了後に閲覧モードへ切り替えられます'
                      : '閲覧モードに切り替え（⌘E / Ctrl+E）'
                }
                aria-keyshortcuts="Meta+E Control+E"
              >
                {mode === 'read' ? '編集' : '閲覧'}
              </Button>
              {mode === 'edit' ? (
                <Button
                  type="button"
                  variant="secondary"
                  icon={<PaperclipIcon size={15} />}
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading > 0 || !editorReady}
                  title={
                    editorReady
                      ? '画像・PDF・テキストなどを添付'
                      : 'エディタの準備中です。少し待ってから選択してください'
                  }
                >
                  ファイル
                </Button>
              ) : null}
              {showSidePanelToggle ? (
                <Button
                  type="button"
                  variant="secondary"
                  icon={outlineVisible ? <XIcon size={15} /> : <ListBulletsIcon size={15} />}
                  onClick={toggleOutline}
                  aria-pressed={outlineVisible}
                  aria-controls="page-side-panel"
                  title={`${sidePanelActionLabel}を${outlineVisible ? '閉じる' : '開く'}`}
                >
                  {sidePanelActionLabel}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                icon={<ClockCounterClockwiseIcon size={15} />}
                onClick={toggleHistory}
                aria-pressed={historyOpen}
              >
                履歴
              </Button>
              {mode === 'read' ? (
                <DropdownMenu>
                  <DropdownMenu.Trigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        shape="square"
                        aria-label="ページメニュー"
                      >
                        <DotsThreeIcon size={18} />
                      </Button>
                    }
                  />
                  <DropdownMenu.Content>
                    <DropdownMenu.Item
                      variant="danger"
                      icon={<TrashIcon size={16} />}
                      onClick={() => {
                        setDeleteError('');
                        setDeleteOpen(true);
                      }}
                      disabled={busy}
                    >
                      ページを削除
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu>
              ) : null}
            </div>
          </div>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            void handleFiles(files);
          }}
        />
      </header>

      {error ? (
        <div role="alert" aria-live="polite">
          <Text variant="error" size="sm">
            {error}
          </Text>
        </div>
      ) : null}

      {uploading > 0 ? (
        <div role="status" aria-live="polite">
          <Text size="sm">{uploading} 件をアップロード中…</Text>
        </div>
      ) : null}

      {uploadErrors.length > 0 ? (
        <div role="alert" className="flex flex-col items-start gap-1">
          <Text variant="error" size="sm">
            {uploadErrors.join(' / ')}
          </Text>
          <Button type="button" variant="ghost" onClick={() => setUploadErrors([])}>
            閉じる
          </Button>
        </div>
      ) : null}

      <div
        className={
          historyOpen
            ? 'grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_280px]'
            : 'grid grid-cols-1 gap-4'
        }
      >
        {mode === 'read' && !markdown.trim() ? (
          <Empty
            className="min-h-[60svh] justify-center lg:min-h-[calc(100vh-18rem)]"
            icon={<PencilSimpleIcon size={28} />}
            title="本文はまだありません"
            description="編集モードで書き始めましょう。"
            contents={
              <Button
                type="button"
                variant="primary"
                icon={<PencilSimpleIcon size={15} />}
                onClick={() => setMode('edit')}
              >
                本文を書く
              </Button>
            }
          />
        ) : (
          <LayerCard className={mode === 'read' ? 'p-0' : 'overflow-hidden p-0'}>
            {mode === 'read' ? (
              <Suspense
                fallback={
                  <div
                    aria-busy="true"
                    className="min-h-[60svh] px-5 py-7 sm:px-8 sm:py-9 lg:min-h-[calc(100vh-18rem)]"
                  />
                }
              >
                <MarkdownView
                  markdown={markdown}
                  pages={pages}
                  linkTargets={targets}
                  pageId={page.id}
                  pageTitle={savedTitle}
                  sidePanel={!historyOpen}
                  sidePanelOpen={sidePanelOpen}
                  mobilePanelOpen={outlineOpen && !isDesktop}
                  onMobilePanelOpenChange={(open) => {
                    if (!open) setOutlineOpen(false);
                  }}
                  onSidePanelInfoChange={handleSidePanelInfoChange}
                />
              </Suspense>
            ) : (
              <div className="flex min-h-[60svh] flex-col px-5 py-7 sm:px-8 sm:py-9 lg:min-h-[calc(100vh-18rem)]">
                <Suspense fallback={<div aria-busy="true" className={editorClassName} />}>
                  {collaboration ? (
                    <CodeEditor
                      text={collaboration.text}
                      awareness={collaboration.awareness}
                      undoManager={collaboration.undoManager}
                      targets={targets}
                      className={editorClassName}
                      handleRef={codeEditorRef}
                      onReady={setEditorReady}
                      onFiles={(files) => void handleFiles(files)}
                    />
                  ) : (
                    <div aria-busy="true" className={editorClassName} />
                  )}
                </Suspense>
              </div>
            )}
          </LayerCard>
        )}

        {historyOpen ? (
          <div className="hidden self-start xl:sticky xl:top-20 xl:block">
            <LayerCard className="overflow-hidden p-0">
              <div className="xl:max-h-[calc(100vh-6rem)] xl:overflow-y-auto">
                <HistoryPanel
                  revisions={revisions}
                  busy={busy}
                  restoreBusy={restoreBusy}
                  onSave={() => void saveRevision()}
                  onClose={toggleHistory}
                  onPreview={openRevisionPreview}
                />
              </div>
            </LayerCard>
          </div>
        ) : null}
      </div>

      {!isDesktop ? (
        <MobileSheet open={historyOpen} onOpenChange={toggleHistory} title="履歴">
          <HistoryPanel
            revisions={revisions}
            busy={busy}
            restoreBusy={restoreBusy}
            showHeader={false}
            onSave={() => void saveRevision()}
            onClose={toggleHistory}
            onPreview={openRevisionPreview}
          />
        </MobileSheet>
      ) : null}

      <LayerDialog.Root
        open={deleteOpen}
        onOpenChange={(next) => {
          if (busy) return;
          setDeleteOpen(next);
          if (!next) setDeleteError('');
        }}
        dismissDisabled={busy}
      >
        <LayerDialog.Content size="sm" verticalAlign="center" closeLabel="閉じる">
          <LayerDialog.Title>「{savedTitle || '無題'}」を削除しますか？</LayerDialog.Title>
          <LayerDialog.Description>
            ページはゴミ箱に移動します。必要な場合はゴミ箱から復元できます。
          </LayerDialog.Description>
          <LayerDialog.Body>
            {deleteError ? (
              <Text variant="error" size="sm">
                {deleteError}
              </Text>
            ) : (
              <Text variant="secondary" size="sm">
                履歴も保持されます。完全に削除する場合は、ゴミ箱から操作してください。
              </Text>
            )}
          </LayerDialog.Body>
          <LayerDialog.Actions dismissLabel="キャンセル">
            <LayerDialog.Action variant="destructive" onClick={() => void remove()} loading={busy}>
              ゴミ箱に移動
            </LayerDialog.Action>
          </LayerDialog.Actions>
        </LayerDialog.Content>
      </LayerDialog.Root>

      <RevisionPreview
        revision={previewRevision}
        currentMarkdown={previewRevision ? (collaboration?.text.toJSON() ?? markdown) : ''}
        busy={restoreBusy}
        error={restoreError}
        onOpenChange={(open) => {
          if (open || restoreBusy) return;
          setPreviewRevision(null);
          setRestoreError('');
          if (!isDesktop && previewFromHistoryRef.current) {
            previewFromHistoryRef.current = false;
            setHistoryOpen(true);
          }
        }}
        onConfirm={() => void restoreRevision()}
      />
    </div>
  );
}

function HistoryPanel({
  revisions,
  busy,
  restoreBusy,
  showHeader = true,
  onSave,
  onClose,
  onPreview,
}: {
  revisions: RevisionRecord[];
  busy: boolean;
  restoreBusy: boolean;
  showHeader?: boolean;
  onSave: () => void;
  onClose: () => void;
  onPreview: (revision: RevisionRecord) => void;
}) {
  return (
    <div className="flex flex-col">
      {showHeader ? (
        <div className="flex items-center justify-between px-3 pt-2">
          <div className="flex items-center gap-2">
            <Text variant="heading" as="h2">
              履歴
            </Text>
            <Badge variant="outline">{revisions.length}</Badge>
          </div>
          <Button
            type="button"
            variant="ghost"
            shape="square"
            aria-label="履歴を閉じる"
            onClick={onClose}
          >
            <XIcon size={16} />
          </Button>
        </div>
      ) : null}

      <div className="border-b border-kumo-line p-3">
        <Button
          type="button"
          variant="secondary"
          icon={<FloppyDiskIcon size={15} />}
          onClick={onSave}
          disabled={busy || restoreBusy}
          title="現在の版を保存（⌘S / Ctrl+S）"
          aria-keyshortcuts="Meta+S Control+S"
          className="w-full"
        >
          現在の版を保存
        </Button>
      </div>

      {revisions.length === 0 ? (
        <Empty
          size="sm"
          className="border-0 bg-transparent"
          icon={<ClockCounterClockwiseIcon size={28} />}
          title="履歴はまだありません"
          description="編集内容は自動で保存されます。"
        />
      ) : (
        <ul className="divide-y divide-kumo-line">
          {revisions.map((revision) => (
            <li className="flex items-start justify-between gap-2 px-3 py-2" key={revision.id}>
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Text variant="mono">v{revision.version}</Text>
                  <Badge variant={revision.manual ? 'info' : 'outline'}>
                    {revision.manual ? '手動' : '自動'}
                  </Badge>
                </div>
                <Text variant="mono-secondary">{formatDate(revision.createdAt)}</Text>
                <Text variant="secondary" size="sm">
                  作成者: {revision.authorName || '不明なユーザー'}
                </Text>
              </div>
              <Button
                type="button"
                variant="ghost"
                icon={<EyeIcon size={15} />}
                onClick={() => onPreview(revision)}
                disabled={busy || restoreBusy}
                aria-label={`v${revision.version} の差分を見る`}
              >
                差分を見る
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);

  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);

  return matches;
}

type SaveStatusDisplay = {
  label: string;
  variant: 'success' | 'warning' | 'neutral' | 'error';
  title: string;
};

function saveStatusDisplay(connection: ConnectionStatus, save: SaveStatus): SaveStatusDisplay {
  if (save.state === 'failed') {
    return {
      label: '保存失敗',
      variant: 'error',
      title: 'この端末またはサーバーに保存できませんでした。タブを閉じずに再試行してください。',
    };
  }
  if (save.state === 'unsent') {
    if (connection === 'connecting') {
      return { label: '接続中', variant: 'neutral', title: 'サーバーに接続しています。' };
    }
    return connection === 'reconnecting'
      ? {
          label: '未保存（再接続中）',
          variant: 'warning',
          title: 'この端末の変更はまだサーバーに届いていません。再接続後に自動で送信します。',
        }
      : {
          label: '未保存（接続断）',
          variant: 'warning',
          title: 'この端末の変更はまだサーバーに届いていません。接続が戻ると自動で送信します。',
        };
  }
  if (connection === 'connecting') {
    return { label: '接続中', variant: 'neutral', title: 'サーバーに接続しています。' };
  }
  if (connection === 'reconnecting') {
    return { label: '再接続中', variant: 'warning', title: 'サーバーとの接続を復旧しています。' };
  }
  if (save.state === 'saving') {
    return { label: '保存中', variant: 'neutral', title: '変更をサーバーに送信しています。' };
  }
  return {
    label: '保存済み',
    variant: 'success',
    title: '変更はサーバーに保存済みです。検索や履歴への反映（D1）は非同期で少し遅れます。',
  };
}

function SaveStatusBadge({
  connection,
  save,
  onRetry,
}: {
  connection: ConnectionStatus;
  save: SaveStatus;
  onRetry: () => void;
}) {
  const display = saveStatusDisplay(connection, save);
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    let message = '';
    let delay = 0;
    if (save.state === 'failed') {
      message = '保存に失敗しました。再試行できます。';
    } else if (save.state === 'unsent') {
      message =
        connection === 'reconnecting'
          ? '未保存の変更があります。再接続中です。'
          : '未保存の変更があります。接続が切れています。';
    } else if (connection === 'connecting') {
      message = 'サーバーに接続しています。';
    } else if (connection === 'reconnecting') {
      message = 'サーバーに再接続中です。';
    } else if (save.state === 'saving') {
      message = '保存中です。';
      delay = 1000;
    } else {
      message = '保存済みです。';
      delay = 600;
    }
    const timer = setTimeout(() => setAnnouncement(message), delay);
    return () => clearTimeout(timer);
  }, [connection, save.state]);

  return (
    <div className="flex items-center gap-1">
      <span title={display.title} className="inline-flex">
        <Badge appearance="dot" variant={display.variant}>
          {display.label}
        </Badge>
      </span>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
      {save.state === 'failed' ? (
        <Button
          type="button"
          variant="secondary"
          icon={<ArrowClockwiseIcon size={14} />}
          onClick={onRetry}
        >
          再試行
        </Button>
      ) : null}
    </div>
  );
}

function colorFor(name: string): string {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 360;
  return `hsl(${hash} 58% 38%)`;
}
