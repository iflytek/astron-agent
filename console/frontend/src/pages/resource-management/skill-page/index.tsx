import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  Button,
  Empty,
  Skeleton,
  Form,
  Input,
  Modal,
  Segmented,
  Tooltip,
  Tree,
  Typography,
  message as antdMessage,
} from 'antd';
import type { DataNode, TreeProps } from 'antd/es/tree';
import {
  BulbOutlined,
  CodeOutlined,
  DeleteOutlined,
  EditOutlined,
  FileAddOutlined,
  FileMarkdownOutlined,
  FileOutlined,
  FolderAddOutlined,
  FolderOutlined,
  HomeOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SaveOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import MonacoEditor from '@/components/monaco-editor';
import MarkdownRender from '@/components/markdown-render';
import {
  createSkillFile,
  createSkillFolder,
  deleteSkillEntry,
  getSkillFileContent,
  listSkillTree,
  moveSkillEntry,
  renameSkillEntry,
  updateSkillFileContent,
  uploadSkillDirectory,
  uploadSkillFiles,
} from '@/services/skill';
import { SkillFileContent, SkillTreeNode } from '@/types/skill';
import styles from './index.module.scss';

const FILE_ACCEPT = '.md,.txt,.yaml,.yml,.json,.py,.js,.ts,.csv,.xml';

type DialogMode = 'folder' | 'file' | 'rename' | null;
type MessageType = 'success' | 'error' | 'warning';

function SkillPage(): React.ReactElement {
  const [form] = Form.useForm();
  const fileUploadRef = useRef<HTMLInputElement | null>(null);
  const directoryUploadRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<{
    scrollToTop: () => void;
    scrollToBottom: () => void;
  } | null>(null);
  const [treeData, setTreeData] = useState<SkillTreeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [treeError, setTreeError] = useState('');
  const [actionError, setActionError] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const treeRequest = useRef(0);
  const fileRequest = useRef(0);
  const [keyword, setKeyword] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<SkillTreeNode | null>(null);
  const [renameTarget, setRenameTarget] = useState<SkillTreeNode | null>(null);
  const [dialogParentId, setDialogParentId] = useState<number | null>(null);
  const [currentFile, setCurrentFile] = useState<SkillFileContent | null>(null);
  const [editorValue, setEditorValue] = useState('');
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const [dialogMode, setDialogMode] = useState<DialogMode>(null);
  const [submitting, setSubmitting] = useState(false);
  const [directoryUploading, setDirectoryUploading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const keywordRef = useRef('');
  const selectedIdRef = useRef<number | null>(null);
  const submittingRef = useRef(false);
  const revalidateTimerRef = useRef<number | null>(null);

  useEffect(() => {
    keywordRef.current = keyword;
  }, [keyword]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    submittingRef.current = submitting;
  }, [submitting]);

  useEffect(() => {
    return (): void => {
      if (revalidateTimerRef.current !== null) {
        window.clearTimeout(revalidateTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const input = directoryUploadRef.current;
    if (!input) {
      return;
    }
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
  }, []);

  const nodeMap = useMemo(() => {
    const map = new Map<number, SkillTreeNode>();
    const walk = (nodes: SkillTreeNode[]): void => {
      nodes.forEach(node => {
        map.set(node.id, node);
        if (node.children?.length) {
          walk(node.children);
        }
      });
    };
    walk(treeData);
    return map;
  }, [treeData]);

  const selectedNode = selectedId
    ? nodeMap.get(selectedId) ||
      (currentFile?.id === selectedId ? toTreeNode(currentFile) : null)
    : null;

  const loadTree = useCallback(async (nextKeyword?: string): Promise<void> => {
    const resolvedKeyword = nextKeyword ?? keywordRef.current;
    const request = ++treeRequest.current;
    setLoading(true);
    setTreeError('');
    try {
      const data = await listSkillTree(resolvedKeyword || undefined);
      if (request !== treeRequest.current) return;
      const nextTreeData = data || [];
      setTreeData(nextTreeData);
      const existingIds = new Set(
        flattenNodes(nextTreeData).map(node => node.id)
      );
      setExpandedKeys(prev => prev.filter(key => existingIds.has(Number(key))));
    } catch {
      if (request === treeRequest.current)
        setTreeError('无法加载 Skill 文件，请重试。');
    } finally {
      if (request === treeRequest.current) setLoading(false);
    }
  }, []);

  const refreshTree = useCallback(
    async (
      nextKeyword?: string,
      _nextSelectedId?: number | null
    ): Promise<void> => {
      await loadTree(nextKeyword);
    },
    [loadTree]
  );

  const syncTreeAfterMutation = useCallback(
    async ({
      targetIds,
      expandIds = [],
      selectedId: nextSelectedId,
      keyword: syncKeyword,
      settleMs = 0,
      alwaysRefresh = false,
      successText,
    }: {
      targetIds: number[];
      expandIds?: Array<number | null | undefined>;
      selectedId?: number | null;
      keyword?: string;
      settleMs?: number;
      alwaysRefresh?: boolean;
      successText: string;
    }): Promise<void> => {
      treeRequest.current += 1;
      const normalizedTargetIds = targetIds.filter(Boolean);
      const keywordForSync =
        typeof syncKeyword === 'undefined' ? keywordRef.current : syncKeyword;
      setLoading(true);
      try {
        let synced = false;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          const nextTreeData = await listSkillTree(keywordForSync || undefined);
          const flattened = flattenNodes(nextTreeData);
          const existingIds = new Set(flattened.map(node => node.id));
          setTreeData(nextTreeData);
          setExpandedKeys(prev =>
            mergeExpandedKeys(
              prev.filter(key => existingIds.has(Number(key))),
              expandIds
            )
          );
          if (
            normalizedTargetIds.length === 0 ||
            normalizedTargetIds.every(id => existingIds.has(id))
          ) {
            synced = true;
            break;
          }
          await wait(300);
        }
        if (settleMs > 0) {
          await wait(settleMs);
        }
        if (!synced || alwaysRefresh) {
          await refreshTree(keywordForSync, nextSelectedId);
        }
        safeMessage('success', successText);
      } finally {
        setLoading(false);
      }
    },
    [refreshTree]
  );

  const scheduleRevalidate = useCallback(
    (nextKeyword?: string, nextSelectedId?: number | null): void => {
      if (revalidateTimerRef.current !== null) {
        window.clearTimeout(revalidateTimerRef.current);
      }
      revalidateTimerRef.current = window.setTimeout(() => {
        void refreshTree(nextKeyword, nextSelectedId);
        revalidateTimerRef.current = null;
      }, 400);
    },
    [refreshTree]
  );

  useEffect(() => {
    void loadTree('');
  }, [loadTree]);

  useEffect(() => {
    const handleSearch = (event: Event): void => {
      const detail = (event as CustomEvent<{ value: string; type: string }>)
        .detail;
      if (detail?.type !== 'skill') {
        return;
      }
      setKeyword(detail.value || '');
      void loadTree(detail.value || '');
    };
    const handleCreate = (): void => {
      if (submittingRef.current) return;
      form.resetFields();
      setDialogParentId(0);
      setDialogMode('folder');
    };
    window.addEventListener('headerSearch', handleSearch);
    window.addEventListener('headerCreateSkill', handleCreate);
    return (): void => {
      window.removeEventListener('headerSearch', handleSearch);
      window.removeEventListener('headerCreateSkill', handleCreate);
    };
  }, [form, loadTree]);

  const toTreeData = (nodes: SkillTreeNode[]): DataNode[] =>
    nodes.map(node => ({
      key: node.id,
      title: (
        <div className={styles.treeNode}>
          <span
            className={
              node.entryType === 'folder'
                ? styles.treeIconFolder
                : node.skillEntry
                  ? styles.treeIconSkill
                  : styles.treeIconFile
            }
          >
            {node.entryType === 'folder' ? (
              <FolderOutlined />
            ) : node.skillEntry ? (
              <FileMarkdownOutlined />
            ) : (
              <FileOutlined />
            )}
          </span>
          <div className={styles.treeLabel}>
            <span className={styles.treeName}>{node.name}</span>
            {node.skillEntry ? (
              <span className={styles.treeBadge}>SKILL</span>
            ) : null}
          </div>
          <div
            className={styles.treeRowActions}
            onClick={event => event.stopPropagation()}
          >
            {node.entryType === 'folder' && (
              <Tooltip title="新建文件">
                <button
                  type="button"
                  className={styles.treeActionBtn}
                  aria-label={`在 ${node.name} 中新建文件`}
                  disabled={submitting || fileLoading}
                  onClick={() => {
                    form.setFieldsValue({ name: 'SKILL.md', content: '' });
                    setDialogParentId(node.id);
                    setDialogMode('file');
                  }}
                >
                  <FileAddOutlined />
                </button>
              </Tooltip>
            )}
            <Tooltip title="重命名">
              <button
                type="button"
                className={styles.treeActionBtn}
                aria-label={`重命名 ${node.name}`}
                disabled={submitting || fileLoading}
                onClick={() => openRenameDialog(node)}
              >
                <EditOutlined />
              </button>
            </Tooltip>
            <Tooltip title="删除">
              <button
                type="button"
                className={`${styles.treeActionBtn} ${styles.treeActionDanger}`}
                aria-label={`删除 ${node.name}`}
                disabled={submitting || fileLoading}
                onClick={() => {
                  setActionError('');
                  setDeleteTarget(node);
                }}
              >
                <DeleteOutlined />
              </button>
            </Tooltip>
          </div>
        </div>
      ),
      children: toTreeData(node.children || []),
      isLeaf: node.entryType === 'file',
    }));

  const ensureDiscardChanges = async (): Promise<boolean> => {
    if (!dirty) {
      return true;
    }
    return await new Promise(resolve => {
      Modal.confirm({
        title: '放弃未保存的修改？',
        content: '当前文件还有未保存内容，继续切换会丢失本次修改。',
        okText: '放弃',
        cancelText: '继续编辑',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
  };

  const openFile = async (id: number): Promise<void> => {
    const request = ++fileRequest.current;
    setFileLoading(true);
    setFileError('');
    try {
      const detail = await getSkillFileContent(id);
      if (request !== fileRequest.current) return;
      setCurrentFile(detail);
      setEditorValue(detail.content || '');
      setDirty(false);
      setMode(detail.fileExt === 'md' ? 'preview' : 'edit');
      setTimeout(() => editorRef.current?.scrollToTop?.(), 0);
    } catch {
      if (request === fileRequest.current)
        setFileError('无法加载文件内容，请重试。');
    } finally {
      if (request === fileRequest.current) setFileLoading(false);
    }
  };

  const handleSelect = async (keys: React.Key[]): Promise<void> => {
    const targetId = Number(keys?.[0]);
    if (submittingRef.current || !targetId || !(await ensureDiscardChanges())) {
      return;
    }
    setSelectedId(targetId);
    const node = nodeMap.get(targetId);
    if (node?.entryType === 'file') {
      if (node.parentId) {
        setExpandedKeys(prev => mergeExpandedKeys(prev, [node.parentId]));
      }
      await openFile(targetId);
    } else {
      fileRequest.current += 1;
      setFileLoading(false);
      setFileError('');
      setExpandedKeys(prev => mergeExpandedKeys(prev, [targetId]));
      setCurrentFile(null);
      setEditorValue('');
      setDirty(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (
      submittingRef.current ||
      fileLoading ||
      !selectedNode ||
      selectedNode.entryType !== 'file' ||
      !selectedId
    ) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    try {
      const saved = await updateSkillFileContent({
        id: selectedId,
        content: editorValue,
      });
      setCurrentFile(saved);
      setEditorValue(saved.content || '');
      setDirty(false);
      setTreeData(prev =>
        patchTreeNode(prev, toTreeNode(saved, selectedNode.parentId))
      );
      safeMessage('success', 'Skill 文件已保存');
      scheduleRevalidate(keywordRef.current, selectedId);
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) {
        setActionError('操作失败，当前内容已保留，请重试。');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleDialogSubmit = async (): Promise<void> => {
    if (submittingRef.current) {
      return;
    }
    if (dialogMode === 'file' && !(await ensureDiscardChanges())) return;
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    try {
      const values = await form.validateFields();
      const resolvedParentId =
        dialogParentId ??
        (selectedNode?.entryType === 'folder'
          ? selectedNode.id
          : selectedNode?.parentId || 0);

      if (dialogMode === 'folder') {
        const createdFolder = await createSkillFolder({
          parentId: resolvedParentId,
          name: values.name,
        });
        setDialogMode(null);
        setDialogParentId(null);
        form.resetFields();
        setTreeData(prev => insertTreeNode(prev, createdFolder));
        setExpandedKeys(prev =>
          mergeExpandedKeys(prev, [resolvedParentId, createdFolder.id])
        );
        await syncTreeAfterMutation({
          targetIds: [createdFolder.id],
          expandIds: [resolvedParentId, createdFolder.id],
          selectedId: createdFolder.id,
          successText: '文件夹已创建',
        });
      } else if (dialogMode === 'file') {
        const created = await createSkillFile({
          parentId: resolvedParentId,
          name: values.name,
          content: values.content || '',
        });
        setDialogMode(null);
        setDialogParentId(null);
        form.resetFields();
        setSelectedId(created.id);
        setCurrentFile(created);
        setEditorValue(created.content || '');
        setMode(created.fileExt === 'md' ? 'preview' : 'edit');
        setDirty(false);
        setTreeData(prev =>
          insertTreeNode(prev, toTreeNode(created, resolvedParentId, true))
        );
        setExpandedKeys(prev => mergeExpandedKeys(prev, [resolvedParentId]));
        await syncTreeAfterMutation({
          targetIds: [created.id],
          expandIds: [resolvedParentId],
          selectedId: created.id,
          successText: '文件已创建',
        });
      } else if (dialogMode === 'rename' && (renameTarget || selectedNode)) {
        const target = renameTarget || selectedNode;
        if (!target) return;
        const renamed = await renameSkillEntry({
          id: target.id,
          name: values.name,
        });
        setDialogMode(null);
        setRenameTarget(null);
        form.resetFields();
        setTreeData(prev => patchTreeNode(prev, renamed));
        setCurrentFile(prev =>
          prev && prev.id === renamed.id
            ? {
                ...prev,
                name: renamed.name,
                fileExt: renamed.fileExt,
                skillEntry: renamed.skillEntry,
                skillName: renamed.skillName,
                skillDescription: renamed.skillDescription,
                updateTime: renamed.updateTime,
              }
            : prev
        );
        safeMessage('success', '名称已更新');
        await refreshTree(keywordRef.current, selectedIdRef.current);
      }
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) {
        setActionError('操作失败，当前内容已保留，请重试。');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!selectedNode || submittingRef.current) {
      return;
    }
    setActionError('');
    setDeleteTarget(selectedNode);
  };

  const handleDeleteConfirm = async (): Promise<void> => {
    if (!deleteTarget || submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    try {
      const target = deleteTarget;
      const deletesSelected =
        selectedIdRef.current !== null &&
        flattenNodes([target]).some(item => item.id === selectedIdRef.current);
      await deleteSkillEntry(target.id);
      setTreeData(prev => removeTreeNode(prev, target.id));
      setExpandedKeys(prev => prev.filter(key => Number(key) !== target.id));
      setDeleteTarget(null);
      if (deletesSelected) {
        setSelectedId(null);
        setCurrentFile(null);
        setEditorValue('');
        setDirty(false);
      }
      safeMessage('success', '已删除');
      await refreshTree(
        keywordRef.current,
        deletesSelected ? null : selectedIdRef.current
      );
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) {
        setActionError('操作失败，当前内容已保留，请重试。');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const openRenameDialog = (node: SkillTreeNode): void => {
    setActionError('');
    setRenameTarget(node);
    form.setFieldsValue({ name: node.name });
    setDialogParentId(null);
    setDialogMode('rename');
  };

  const handleRename = (): void => {
    if (!selectedNode) {
      return;
    }
    openRenameDialog(selectedNode);
  };

  const handleUpload = async (files: FileList | null): Promise<void> => {
    if (submittingRef.current || !files?.length) {
      return;
    }
    const parentId =
      selectedNode?.entryType === 'folder'
        ? selectedNode.id
        : selectedNode?.parentId || 0;
    if (!parentId) {
      safeMessage('warning', '请先选中一个目录，再上传文件');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    try {
      const uploaded = await uploadSkillFiles(parentId, Array.from(files));

      setTreeData(prev =>
        uploaded.reduce(
          (nextTree, file) =>
            insertTreeNode(nextTree, toTreeNode(file, parentId, true)),
          prev
        )
      );
      setExpandedKeys(prev => mergeExpandedKeys(prev, [parentId]));
      await syncTreeAfterMutation({
        targetIds: uploaded.map(file => file.id),
        expandIds: [parentId],
        selectedId: parentId,
        successText: `已上传 ${uploaded.length} 个文件`,
      });
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) {
        setActionError('操作失败，当前内容已保留，请重试。');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      if (fileUploadRef.current) {
        fileUploadRef.current.value = '';
      }
    }
  };

  const handleDirectoryUpload = async (
    files: FileList | null
  ): Promise<void> => {
    if (submittingRef.current || !files?.length) {
      return;
    }
    if (!(await ensureDiscardChanges())) return;
    submittingRef.current = true;
    setSubmitting(true);
    treeRequest.current += 1;
    setDirectoryUploading(true);
    setLoading(true);
    try {
      const uploadResult = await uploadSkillDirectory(Array.from(files));
      const uploadedNodes = uploadResult.uploadedNodes || [];
      const skippedCount = uploadResult.skippedFiles?.length || 0;
      const importedFileCount = uploadedNodes.filter(
        node => node.entryType === 'file'
      ).length;
      const nextTreeData = uploadResult.tree || [];
      const existingIds = new Set(
        flattenNodes(nextTreeData).map(node => node.id)
      );
      const uploadedFolderIds = uploadedNodes
        .filter(node => node.entryType === 'folder')
        .map(node => node.id);
      setKeyword('');
      setTreeData(nextTreeData);
      setExpandedKeys(prev =>
        mergeExpandedKeys(
          prev.filter(key => existingIds.has(Number(key))),
          uploadedFolderIds
        )
      );
      if (selectedIdRef.current && !existingIds.has(selectedIdRef.current)) {
        setSelectedId(null);
        setCurrentFile(null);
        setEditorValue('');
        setDirty(false);
      }
      const resultText =
        skippedCount > 0
          ? `目录上传完成，导入 ${importedFileCount} 个文件，跳过 ${skippedCount} 个不支持文件`
          : `目录上传完成，共导入 ${importedFileCount} 个文件`;
      safeMessage(importedFileCount > 0 ? 'success' : 'warning', resultText);
    } catch {
      setActionError('目录上传失败，请重试上传。');
    } finally {
      setLoading(false);
      setDirectoryUploading(false);
      submittingRef.current = false;
      setSubmitting(false);
      if (directoryUploadRef.current) {
        directoryUploadRef.current.value = '';
      }
    }
  };

  const onDrop: TreeProps['onDrop'] = async info => {
    if (submittingRef.current) {
      return;
    }
    const dragId = Number(info.dragNode.key);
    const dropId = Number(info.node.key);
    const targetNode = nodeMap.get(dropId);
    if (!targetNode) {
      return;
    }
    submittingRef.current = true;
    let targetParentId = 0;
    let sortOrder = 0;
    if (!info.dropToGap && targetNode.entryType === 'folder') {
      targetParentId = targetNode.id;
      sortOrder = (targetNode.children?.length || 0) + 1;
    } else {
      targetParentId = targetNode.parentId || 0;
      const siblings = flattenNodes(treeData).filter(
        node => node.parentId === targetParentId
      );
      sortOrder = Math.max(
        siblings.findIndex(node => node.id === dropId) + 1,
        0
      );
    }
    setSubmitting(true);
    setActionError('');
    try {
      const movedNode = await moveSkillEntry({
        id: dragId,
        targetParentId,
        sortOrder,
      });
      setTreeData(prev => moveTreeNode(prev, movedNode));
      setExpandedKeys(prev => mergeExpandedKeys(prev, [targetParentId]));
      await refreshTree(keywordRef.current, dragId);
    } catch (error) {
      if (!(error && typeof error === 'object' && 'errorFields' in error)) {
        setActionError('操作失败，当前内容已保留，请重试。');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const clearSelection = async (): Promise<void> => {
    if (!(await ensureDiscardChanges())) {
      return;
    }
    fileRequest.current += 1;
    setFileLoading(false);
    setFileError('');
    setSelectedId(null);
    setCurrentFile(null);
    setEditorValue('');
    setDirty(false);
  };

  const breadcrumbTrail = useMemo(() => {
    const trail: SkillTreeNode[] = [];
    let cursor = selectedNode;
    const seen = new Set<number>();
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      trail.unshift(cursor);
      cursor = cursor.parentId ? nodeMap.get(cursor.parentId) || null : null;
    }
    return trail;
  }, [selectedNode, nodeMap]);

  const saveRef = useRef(handleSave);
  saveRef.current = handleSave;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        if (selectedNode?.entryType === 'file') {
          event.preventDefault();
          void saveRef.current();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedNode]);

  const renderBreadcrumb = (): React.ReactElement => (
    <nav className={styles.breadcrumb} aria-label="当前路径">
      <button
        type="button"
        className={styles.breadcrumbRoot}
        onClick={() => void clearSelection()}
      >
        <HomeOutlined />
        <span>根目录</span>
      </button>
      {breadcrumbTrail.map((item, idx) => {
        const isLast = idx === breadcrumbTrail.length - 1;
        return (
          <React.Fragment key={item.id}>
            <RightOutlined className={styles.breadcrumbSep} />
            <button
              type="button"
              className={
                isLast ? styles.breadcrumbCurrent : styles.breadcrumbItem
              }
              disabled={isLast}
              onClick={() => void handleSelect([item.id])}
            >
              {item.name}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );

  const renderEmpty = (): React.ReactElement => (
    <div className={styles.emptyCentered}>
      <div className={styles.emptyHero}>
        <div className={styles.emptyHeroIcon}>
          <FolderOutlined />
        </div>
        <div className={styles.emptyTitle}>用文件组织你的 Agent 技能</div>
        <div className={styles.emptyDesc}>
          推荐使用标准目录结构组织技能定义、脚本与参考资料，Agent
          运行时仅注入必要摘要并按需读取详细内容。
        </div>
        <div className={styles.structureFlow}>
          <span className={styles.structurePill}>技能目录</span>
          <span className={styles.structurePlus}>+</span>
          <span className={styles.structurePillAccent}>SKILL.md</span>
          <span className={styles.structurePlus}>+</span>
          <span className={styles.structurePill}>脚本 / 参考文件</span>
        </div>
        <div className={styles.folderActions}>
          <Button
            type="primary"
            icon={<FolderAddOutlined />}
            onClick={() => {
              form.resetFields();
              setDialogParentId(0);
              setDialogMode('folder');
            }}
          >
            新建文件夹
          </Button>
          <Button
            icon={<UploadOutlined />}
            loading={directoryUploading}
            onClick={() => directoryUploadRef.current?.click()}
          >
            上传目录
          </Button>
        </div>
      </div>
    </div>
  );

  const renderFolderView = (): React.ReactElement => {
    const children = selectedNode?.children || [];
    const subFolderCount = children.filter(
      item => item.entryType === 'folder'
    ).length;
    const hasSkillMd = children.some(item => item.skillEntry);

    return (
      <div className={styles.folderWorkspace}>
        <div className={styles.folderHeader}>
          {renderBreadcrumb()}
          <div className={styles.folderToolbar}>
            <Button
              type="primary"
              size="small"
              icon={<FileAddOutlined />}
              onClick={() => {
                form.setFieldsValue({ name: 'SKILL.md', content: '' });
                setDialogParentId(selectedNode?.id ?? null);
                setDialogMode('file');
              }}
            >
              新建文件
            </Button>
            <Button
              size="small"
              icon={<FolderAddOutlined />}
              onClick={() => {
                form.resetFields();
                setDialogParentId(selectedNode?.id ?? null);
                setDialogMode('folder');
              }}
            >
              新建文件夹
            </Button>
            <Button
              size="small"
              icon={<UploadOutlined />}
              onClick={() => fileUploadRef.current?.click()}
            >
              上传文件
            </Button>
            <Button
              size="small"
              disabled={submitting || fileLoading}
              icon={<EditOutlined />}
              onClick={handleRename}
            >
              重命名
            </Button>
            <Button
              size="small"
              disabled={submitting || fileLoading}
              danger
              icon={<DeleteOutlined />}
              onClick={handleDelete}
            >
              删除
            </Button>
          </div>
        </div>

        <div className={styles.folderBody}>
          <div className={styles.folderSummaryBar}>
            <InfoCircleOutlined className={styles.folderSummaryIcon} />
            <span>
              共 {children.length} 个项目
              {hasSkillMd ? ' · 已包含 SKILL.md 入口' : ' · 尚未创建 SKILL.md'}
              {subFolderCount > 0 ? ` · ${subFolderCount} 个子目录` : ''}
            </span>
          </div>

          {children.length === 0 ? (
            <div className={styles.folderEmptyBox}>
              <p>当前目录为空，推荐先创建一个 SKILL.md 作为技能入口。</p>
              <div className={styles.folderEmptyActions}>
                <Button
                  type="primary"
                  size="small"
                  icon={<CodeOutlined />}
                  onClick={() => {
                    form.setFieldsValue({ name: 'SKILL.md', content: '' });
                    setDialogParentId(selectedNode?.id ?? null);
                    setDialogMode('file');
                  }}
                >
                  创建 SKILL.md
                </Button>
                <Button
                  size="small"
                  icon={<UploadOutlined />}
                  onClick={() => fileUploadRef.current?.click()}
                >
                  上传文件
                </Button>
              </div>
            </div>
          ) : (
            <div className={styles.childGrid}>
              {children.map(child => (
                <button
                  key={child.id}
                  type="button"
                  className={styles.childCard}
                  onClick={() => void handleSelect([child.id])}
                >
                  <div className={styles.childCardTop}>
                    <span
                      className={
                        child.entryType === 'folder'
                          ? styles.childIconFolder
                          : child.skillEntry
                            ? styles.childIconSkill
                            : styles.childIconFile
                      }
                    >
                      {child.entryType === 'folder' ? (
                        <FolderOutlined />
                      ) : child.skillEntry ? (
                        <FileMarkdownOutlined />
                      ) : (
                        <FileOutlined />
                      )}
                    </span>
                    {child.skillEntry ? (
                      <span className={styles.treeBadge}>SKILL</span>
                    ) : child.entryType === 'folder' ? (
                      <span className={styles.monoTag}>目录</span>
                    ) : (
                      <span className={styles.monoTag}>
                        .{child.fileExt || 'txt'}
                      </span>
                    )}
                  </div>
                  <div className={styles.childCardName} title={child.name}>
                    {child.name}
                    {child.entryType === 'folder' ? '/' : ''}
                  </div>
                  <div className={styles.childCardMeta}>
                    {child.entryType === 'folder'
                      ? `${child.children?.length || 0} 个子项`
                      : child.skillDescription ||
                        (child.fileSize
                          ? `${Math.max(1, Math.round(child.fileSize / 1024))} KB`
                          : '点击查看或编辑')}
                  </div>
                </button>
              ))}
            </div>
          )}

          <div className={styles.structureHintBox}>
            <div className={styles.structureHintTitle}>
              <BulbOutlined className={styles.folderSummaryIcon} />
              <span>
                推荐技能结构：按标准目录组织文件，当目录包含 SKILL.md
                时会自动出现在 Agent 的技能导入列表中
              </span>
            </div>
            <div className={styles.structureFlow}>
              <span className={styles.structurePill}>技能目录</span>
              <span className={styles.structurePlus}>+</span>
              <span className={styles.structurePillAccent}>SKILL.md</span>
              <span className={styles.structurePlus}>+</span>
              <span className={styles.structurePill}>脚本 / 参考文件</span>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderFileView = (): React.ReactElement => (
    <>
      <div className={styles.fileBreadcrumbBar}>{renderBreadcrumb()}</div>
      <div className={styles.editorHeader}>
        <div className={styles.editorMeta}>
          <div className={styles.editorTitleRow}>
            <span
              className={
                selectedNode?.skillEntry
                  ? styles.treeIconSkill
                  : styles.treeIconFile
              }
            >
              {selectedNode?.skillEntry ? (
                <FileMarkdownOutlined />
              ) : (
                <FileOutlined />
              )}
            </span>
            <div className={styles.editorTitle}>{selectedNode?.name}</div>
            {selectedNode?.skillEntry ? (
              <span className={styles.treeBadge}>SKILL</span>
            ) : null}
            {dirty ? <span className={styles.dirtyTag}>未保存</span> : null}
          </div>
          <div className={styles.editorSub}>
            {currentFile?.skillName ? (
              <span>技能名: {currentFile.skillName}</span>
            ) : null}
            <span className={styles.monoTag}>
              .{currentFile?.fileExt || 'txt'}
            </span>
            <span className={styles.shortcutHint}>⌘/Ctrl + S 快捷保存</span>
          </div>
          {currentFile?.skillDescription ? (
            <div
              className={styles.editorDescription}
              title={currentFile.skillDescription}
            >
              {currentFile.skillDescription}
            </div>
          ) : null}
        </div>
        <div className={styles.editorActions}>
          <Segmented
            disabled={submitting || fileLoading}
            value={mode}
            onChange={value => setMode(value as 'edit' | 'preview')}
            options={[
              { label: '编辑', value: 'edit' },
              { label: '预览', value: 'preview' },
            ]}
          />
          <Button
            disabled={submitting || fileLoading}
            icon={<EditOutlined />}
            onClick={handleRename}
          >
            重命名
          </Button>
          <Button
            disabled={submitting || fileLoading}
            danger
            icon={<DeleteOutlined />}
            onClick={handleDelete}
          >
            删除
          </Button>
          <Button
            type="primary"
            icon={<SaveOutlined />}
            loading={submitting}
            onClick={() => void handleSave()}
          >
            {dirty ? '保存更改' : '保存'}
          </Button>
        </div>
      </div>
      <div className={styles.editorBody}>
        <div className={styles.editorCanvas}>
          {mode === 'edit' ? (
            <MonacoEditor
              ref={editorRef}
              language={resolveLanguage(currentFile?.fileExt)}
              value={editorValue}
              onChange={value => {
                setEditorValue(value || '');
                setDirty(true);
              }}
              options={{
                readOnly: submitting,
                fontSize: 13,
                wordWrap: 'on',
              }}
            />
          ) : currentFile?.fileExt === 'md' ? (
            <div className={styles.preview}>
              <MarkdownRender content={editorValue} isSending={false} />
            </div>
          ) : (
            <pre className={styles.codePreview}>{editorValue}</pre>
          )}
        </div>
      </div>
    </>
  );

  return (
    <div className={styles.page}>
      <input
        ref={fileUploadRef}
        type="file"
        accept={FILE_ACCEPT}
        multiple
        hidden
        onChange={event => void handleUpload(event.target.files)}
      />
      <input
        ref={directoryUploadRef}
        type="file"
        hidden
        onChange={event => void handleDirectoryUpload(event.target.files)}
      />
      <header className={styles.pageHeader}>
        <div>
          <h1>Skill 文件</h1>
          <p>用目录组织 SKILL.md、脚本和参考文件，供 Agent 按需加载。</p>
        </div>
        <div className={styles.headerActions}>
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            disabled={submitting || fileLoading}
            onClick={() => void loadTree()}
          >
            刷新
          </Button>
          <Button
            icon={<UploadOutlined />}
            loading={directoryUploading}
            disabled={fileLoading || (submitting && !directoryUploading)}
            onClick={() => directoryUploadRef.current?.click()}
          >
            上传目录
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            disabled={submitting || fileLoading}
            onClick={() => {
              form.resetFields();
              setDialogParentId(0);
              setDialogMode('folder');
            }}
          >
            新建文件夹
          </Button>
        </div>
      </header>
      {actionError && (
        <Alert
          type="error"
          showIcon
          message={actionError}
          closable
          onClose={() => setActionError('')}
          className={styles.feedback}
        />
      )}
      <div className={styles.shell}>
        <div className={`${styles.panel} ${styles.sidebar}`}>
          <div className={styles.sidebarHeader}>
            <div className={styles.sidebarHeaderTop}>
              <h2 className={styles.sidebarTitle}>目录与文件</h2>
              <span className={styles.rootCountBadge}>
                {treeData.length} 个根目录
              </span>
            </div>
            <Input.Search
              aria-label="搜索 Skill 文件"
              placeholder="搜索文件或目录"
              allowClear
              value={keyword}
              onChange={event => {
                setKeyword(event.target.value);
                if (!event.target.value) void loadTree('');
              }}
              onSearch={value => void loadTree(value)}
            />
          </div>
          {treeError && (
            <Alert
              type="error"
              showIcon
              message={treeError}
              action={
                <Button loading={loading} onClick={() => void loadTree()}>
                  重试
                </Button>
              }
            />
          )}
          <div
            className={styles.treeWrap}
            onClick={event => {
              if (event.target === event.currentTarget) {
                void clearSelection();
              }
            }}
          >
            {loading ? (
              <Skeleton active paragraph={{ rows: 6 }} />
            ) : treeData.length === 0 && !treeError ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  keyword
                    ? '未找到匹配的文件或目录，请调整搜索词。'
                    : '暂无 Skill 文件，先创建文件夹或上传目录。'
                }
              />
            ) : (
              <Tree
                aria-label="Skill 目录与文件"
                disabled={submitting || fileLoading}
                blockNode
                draggable={!submitting && !fileLoading}
                expandedKeys={expandedKeys}
                selectedKeys={selectedId ? [selectedId] : []}
                treeData={toTreeData(treeData)}
                onExpand={keys => setExpandedKeys(keys)}
                onSelect={keys => void handleSelect(keys)}
                onDrop={info => void onDrop(info)}
              />
            )}
          </div>
        </div>

        <div className={`${styles.panel} ${styles.editorPanel}`}>
          {fileLoading ? (
            <div className={styles.empty}>
              <Skeleton active />
            </div>
          ) : fileError && selectedId ? (
            <div className={styles.fileErrorWrap}>
              <Alert
                type="error"
                showIcon
                message={fileError}
                action={
                  <Button onClick={() => void openFile(selectedId)}>
                    重试
                  </Button>
                }
              />
            </div>
          ) : !selectedNode ? (
            renderEmpty()
          ) : selectedNode.entryType === 'folder' ? (
            renderFolderView()
          ) : (
            renderFileView()
          )}
        </div>
      </div>

      <Modal
        open={deleteTarget !== null}
        title={
          deleteTarget
            ? `删除${deleteTarget.entryType === 'folder' ? '文件夹' : '文件'}`
            : '删除'
        }
        okText="删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={submitting}
        onCancel={() => {
          if (submittingRef.current) {
            return;
          }
          setDeleteTarget(null);
        }}
        onOk={() => void handleDeleteConfirm()}
      >
        <Typography.Text>
          {deleteTarget?.entryType === 'folder'
            ? '删除后会同时移除该目录下的全部文件和子目录。'
            : '删除后不可恢复。'}
          {dirty &&
          deleteTarget &&
          selectedId !== null &&
          flattenNodes([deleteTarget]).some(item => item.id === selectedId)
            ? ' 当前打开的文件有未保存修改，删除后也会一并丢失。'
            : ''}
        </Typography.Text>
      </Modal>

      <Modal
        open={dialogMode !== null}
        title={
          dialogMode === 'folder'
            ? '新建文件夹'
            : dialogMode === 'file'
              ? '新建文件'
              : '重命名'
        }
        okText="确定"
        cancelText="取消"
        confirmLoading={submitting}
        maskClosable={!submitting}
        closable={!submitting}
        onCancel={() => {
          if (submittingRef.current) return;
          setDialogParentId(null);
          setRenameTarget(null);
          setDialogMode(null);
          form.resetFields();
        }}
        onOk={handleDialogSubmit}
      >
        {actionError && (
          <Alert
            type="error"
            showIcon
            message={actionError}
            className={styles.feedback}
          />
        )}
        <Form
          form={form}
          layout="vertical"
          disabled={submitting || fileLoading}
        >
          <Form.Item
            label="名称"
            name="name"
            rules={[{ required: true, message: '请输入名称' }]}
          >
            <Input
              placeholder={
                dialogMode === 'folder' ? '例如：xiaohongshu' : '例如：SKILL.md'
              }
            />
          </Form.Item>
          {dialogMode === 'file' ? (
            <Form.Item label="初始内容" name="content">
              <Input.TextArea
                rows={8}
                placeholder="支持 Markdown / YAML / 代码文本"
              />
            </Form.Item>
          ) : null}
        </Form>
      </Modal>
    </div>
  );
}

function flattenNodes(nodes: SkillTreeNode[]): SkillTreeNode[] {
  return nodes.flatMap(node => [node, ...flattenNodes(node.children || [])]);
}

function mergeExpandedKeys(
  currentKeys: React.Key[],
  nextIds: Array<number | null | undefined>
): React.Key[] {
  const keySet = new Set(currentKeys.map(key => Number(key)));
  nextIds.forEach(id => {
    if (id) {
      keySet.add(id);
    }
  });
  return Array.from(keySet);
}

function safeMessage(type: MessageType, content: string): void {
  const handler = antdMessage[type];
  if (typeof handler === 'function') {
    handler(content);
  }
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => {
    window.setTimeout(resolve, ms);
  });
}

function toTreeNode(
  file: SkillFileContent,
  fallbackParentId?: number,
  fallbackSkillEntry?: boolean
): SkillTreeNode {
  return {
    id: file.id,
    parentId: file.parentId ?? fallbackParentId ?? 0,
    name: file.name,
    entryType: file.entryType,
    sortOrder: file.sortOrder,
    fileExt: file.fileExt,
    fileSize: file.fileSize,
    skillEntry: file.skillEntry ?? fallbackSkillEntry,
    skillName: file.skillName,
    skillDescription: file.skillDescription,
    updateTime: file.updateTime,
    children: [],
  };
}

function compareTreeNode(a: SkillTreeNode, b: SkillTreeNode): number {
  if (a.entryType !== b.entryType) {
    return a.entryType === 'folder' ? -1 : 1;
  }
  const sortDiff = (a.sortOrder || 0) - (b.sortOrder || 0);
  if (sortDiff !== 0) {
    return sortDiff;
  }
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

function sortTreeNodes(nodes: SkillTreeNode[]): SkillTreeNode[] {
  return [...nodes]
    .map(node => ({
      ...node,
      children: sortTreeNodes(node.children || []),
    }))
    .sort(compareTreeNode);
}

function insertTreeNode(
  nodes: SkillTreeNode[],
  targetNode: SkillTreeNode
): SkillTreeNode[] {
  const normalizedNode: SkillTreeNode = {
    ...targetNode,
    children: targetNode.children || [],
  };
  if (!normalizedNode.parentId) {
    return sortTreeNodes([...nodes, normalizedNode]);
  }
  let inserted = false;
  const nextNodes = nodes.map(node => {
    if (node.id === normalizedNode.parentId && node.entryType === 'folder') {
      inserted = true;
      return {
        ...node,
        children: sortTreeNodes([...(node.children || []), normalizedNode]),
      };
    }
    const currentChildren = node.children || [];
    const nextChildren = insertTreeNode(currentChildren, normalizedNode);
    if (nextChildren !== currentChildren) {
      inserted = true;
      return {
        ...node,
        children: nextChildren,
      };
    }
    return node;
  });
  return inserted ? sortTreeNodes(nextNodes) : nodes;
}

function patchTreeNode(
  nodes: SkillTreeNode[],
  targetNode: SkillTreeNode
): SkillTreeNode[] {
  let patched = false;
  const nextNodes = nodes.map(node => {
    if (node.id === targetNode.id) {
      patched = true;
      return {
        ...node,
        ...targetNode,
        children: node.children || [],
      };
    }
    const currentChildren = node.children || [];
    const nextChildren = patchTreeNode(currentChildren, targetNode);
    if (nextChildren !== currentChildren) {
      patched = true;
      return {
        ...node,
        children: nextChildren,
      };
    }
    return node;
  });
  return patched ? sortTreeNodes(nextNodes) : nodes;
}

function removeTreeNode(
  nodes: SkillTreeNode[],
  targetId: number
): SkillTreeNode[] {
  let removed = false;
  const nextNodes: SkillTreeNode[] = [];
  nodes.forEach(node => {
    if (node.id === targetId) {
      removed = true;
      return;
    }
    const currentChildren = node.children || [];
    const nextChildren = removeTreeNode(currentChildren, targetId);
    if (nextChildren !== currentChildren) {
      removed = true;
      nextNodes.push({
        ...node,
        children: nextChildren,
      });
      return;
    }
    nextNodes.push(node);
  });
  return removed ? sortTreeNodes(nextNodes) : nodes;
}

function moveTreeNode(
  nodes: SkillTreeNode[],
  targetNode: SkillTreeNode
): SkillTreeNode[] {
  const detached = detachTreeNode(nodes, targetNode.id);
  const movedNode: SkillTreeNode = {
    ...(detached.removed || { children: [] }),
    ...targetNode,
    children: detached.removed?.children || targetNode.children || [],
  };
  return insertTreeNode(detached.nodes, movedNode);
}

function detachTreeNode(
  nodes: SkillTreeNode[],
  targetId: number
): { nodes: SkillTreeNode[]; removed: SkillTreeNode | null } {
  let removedNode: SkillTreeNode | null = null;
  const nextNodes: SkillTreeNode[] = [];
  nodes.forEach(node => {
    if (node.id === targetId) {
      removedNode = node;
      return;
    }
    const currentChildren = node.children || [];
    const detached = detachTreeNode(currentChildren, targetId);
    if (detached.removed) {
      removedNode = detached.removed;
      nextNodes.push({
        ...node,
        children: detached.nodes,
      });
      return;
    }
    nextNodes.push(node);
  });
  return {
    nodes: removedNode ? sortTreeNodes(nextNodes) : nodes,
    removed: removedNode,
  };
}

function resolveLanguage(fileExt?: string): string {
  switch (fileExt) {
    case 'md':
      return 'markdown';
    case 'json':
      return 'json';
    case 'py':
      return 'python';
    case 'js':
      return 'javascript';
    case 'ts':
      return 'typescript';
    case 'xml':
      return 'xml';
    case 'yaml':
    case 'yml':
      return 'yaml';
    default:
      return 'plaintext';
  }
}

export default SkillPage;
