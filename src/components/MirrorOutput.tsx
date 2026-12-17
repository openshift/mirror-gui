import { useState, useEffect, useCallback, useRef, type MouseEvent } from 'react';
import axios from 'axios';
import {
  Spinner,
  Alert,
  Tabs,
  Tab,
  TabTitleText,
  Button,
  CodeBlock,
  CodeBlockAction,
  CodeBlockCode,
  ClipboardCopyButton,
  EmptyState,
  EmptyStateBody,
  TreeView,
  type TreeViewDataItem,
  Flex,
  FlexItem,
} from '@patternfly/react-core';
import { Table, Thead, Tbody, Tr, Th, Td } from '@patternfly/react-table';
import {
  DownloadIcon,
  CopyIcon,
  FolderIcon,
  FolderOpenIcon,
  FileIcon,
} from '@patternfly/react-icons';
import { useAlerts } from '../AlertContext';

interface ArchiveEntry {
  name: string;
  size: number;
  sequence: number | null;
}

interface TreeEntry {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  children?: TreeEntry[];
}

interface WorkingDirInfo {
  path: string;
  exists: boolean;
  entries: TreeEntry[];
}

interface ArtifactsResponse {
  operationId: string;
  configFile: string;
  mirrorDestination: string;
  archives: ArchiveEntry[];
  workingDir: WorkingDirInfo;
}

const PREVIEWABLE_EXTENSIONS = new Set(['.yaml', '.yml', '.json', '.log', '.txt', '.md']);

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), sizes.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${exponent === 0 ? value : value.toFixed(2)} ${sizes[exponent]}`;
}

function getExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx === -1 ? '' : name.slice(idx).toLowerCase();
}

function getErrorMessage(err: unknown, fallback: string): string {
  const axiosErr = err as { response?: { data?: { error?: string } }; message?: string };
  return axiosErr.response?.data?.error || axiosErr.message || fallback;
}

function buildTreeItems(entries: TreeEntry[], parentPath: string): TreeViewDataItem[] {
  return entries.map((entry) => {
    const itemId = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    if (entry.type === 'directory') {
      return {
        id: itemId,
        name: entry.name,
        icon: <FolderIcon />,
        expandedIcon: <FolderOpenIcon />,
        children: buildTreeItems(entry.children || [], itemId),
      };
    }
    return {
      id: itemId,
      name: entry.name,
      icon: <FileIcon />,
    };
  });
}

async function copyTextToClipboard(
  text: string,
  onSuccess: () => void,
  onFailure: () => void,
): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    onSuccess();
    return;
  } catch { /* fall back to execCommand below */ }

  const textArea = document.createElement('textarea');
  textArea.value = text;
  textArea.style.position = 'fixed';
  textArea.style.opacity = '0';
  document.body.appendChild(textArea);
  textArea.select();
  try {
    if (document.execCommand('copy')) {
      onSuccess();
    } else {
      onFailure();
    }
  } catch {
    onFailure();
  } finally {
    document.body.removeChild(textArea);
  }
}

interface MirrorOutputProps {
  operationId: string;
}

const MirrorOutput: React.FC<MirrorOutputProps> = ({ operationId }) => {
  const { addSuccessAlert, addDangerAlert } = useAlerts();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [artifacts, setArtifacts] = useState<ArtifactsResponse | null>(null);
  const [activeTab, setActiveTab] = useState<string | number>('archives');

  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState('');
  const [filePreviewError, setFilePreviewError] = useState('');
  const [filePreviewLoading, setFilePreviewLoading] = useState(false);
  const previewRequestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    previewRequestIdRef.current += 1;
    setSelectedFilePath(null);
    setFilePreview('');
    setFilePreviewError('');
    setFilePreviewLoading(false);
    axios.get<ArtifactsResponse>(`/api/operations/${operationId}/artifacts`)
      .then((res) => {
        if (!cancelled) setArtifacts(res.data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(getErrorMessage(err, 'Failed to load mirror output'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [operationId]);

  const copyToClipboard = useCallback((text: string, successMessage: string) => {
    void copyTextToClipboard(
      text,
      () => addSuccessAlert(successMessage),
      () => addDangerAlert('Failed to copy to clipboard'),
    );
  }, [addSuccessAlert, addDangerAlert]);

  const loadFilePreview = useCallback(async (relativePath: string) => {
    const requestId = ++previewRequestIdRef.current;
    setSelectedFilePath(relativePath);
    setFilePreview('');
    setFilePreviewError('');
    setFilePreviewLoading(true);
    try {
      const res = await axios.get(`/api/operations/${operationId}/working-dir/file`, {
        params: { path: relativePath },
      });
      if (previewRequestIdRef.current !== requestId) return;
      setFilePreview(res.data.content || '');
    } catch (err: unknown) {
      if (previewRequestIdRef.current !== requestId) return;
      setFilePreviewError(getErrorMessage(err, 'Failed to load file'));
    } finally {
      if (previewRequestIdRef.current === requestId) {
        setFilePreviewLoading(false);
      }
    }
  }, [operationId]);

  const handleTreeSelect = useCallback((_event: MouseEvent, item: TreeViewDataItem) => {
    if (item.children !== undefined) return;
    const relPath = String(item.id);
    if (!PREVIEWABLE_EXTENSIONS.has(getExtension(relPath))) {
      previewRequestIdRef.current += 1;
      setSelectedFilePath(relPath);
      setFilePreview('');
      setFilePreviewError('This file type cannot be previewed.');
      setFilePreviewLoading(false);
      return;
    }
    void loadFilePreview(relPath);
  }, [loadFilePreview]);

  if (loading) {
    return <Spinner size="md" aria-label="Loading mirror output" />;
  }

  if (error) {
    return (
      <Alert variant="danger" isInline title="Failed to load mirror output">
        {error}
      </Alert>
    );
  }

  if (!artifacts) {
    return null;
  }

  const treeItems = buildTreeItems(artifacts.workingDir.entries, '');

  return (
    <div>
      <Tabs
        activeKey={activeTab}
        onSelect={(_e, key) => setActiveTab(key)}
        aria-label="Mirror output tabs"
      >
        <Tab eventKey="archives" title={<TabTitleText>Archives</TabTitleText>}>
          <div className="pf-v6-u-mt-md">
            <p className="pf-v6-u-mb-md">
              <strong>Configuration:</strong> {artifacts.configFile}
            </p>
            {artifacts.archives.length === 0 ? (
              <EmptyState>
                <EmptyStateBody>This run has no archive.</EmptyStateBody>
              </EmptyState>
            ) : (
              <Table aria-label="Mirror archives" variant="compact">
                <Thead>
                  <Tr>
                    <Th>Name</Th>
                    <Th>Size</Th>
                    <Th>Sequence</Th>
                    <Th screenReaderText="Download" />
                  </Tr>
                </Thead>
                <Tbody>
                  {artifacts.archives.map((archive) => (
                    <Tr key={archive.name}>
                      <Td dataLabel="Name">{archive.name}</Td>
                      <Td dataLabel="Size">{formatBytes(archive.size)}</Td>
                      <Td dataLabel="Sequence">{archive.sequence ?? '-'}</Td>
                      <Td isActionCell>
                        <Button
                          variant="link"
                          isInline
                          icon={<DownloadIcon />}
                          component="a"
                          href={`/api/operations/${operationId}/archives/${encodeURIComponent(archive.name)}`}
                          download={archive.name}
                        >
                          Download
                        </Button>
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            )}
          </div>
        </Tab>
        <Tab eventKey="working-dir" title={<TabTitleText>working-dir</TabTitleText>}>
          <div className="pf-v6-u-mt-md">
            {!artifacts.workingDir.exists ? (
              <EmptyState>
                <EmptyStateBody>The working directory is not there.</EmptyStateBody>
              </EmptyState>
            ) : (
              <>
                <Flex
                  alignItems={{ default: 'alignItemsCenter' }}
                  spaceItems={{ default: 'spaceItemsSm' }}
                  className="pf-v6-u-mb-md"
                >
                  <FlexItem>
                    <code>{artifacts.workingDir.path}</code>
                  </FlexItem>
                  <FlexItem>
                    <Button
                      variant="plain"
                      icon={<CopyIcon />}
                      aria-label="Copy working directory path"
                      onClick={() =>
                        copyToClipboard(artifacts.workingDir.path, 'Working directory path copied to clipboard!')
                      }
                    />
                  </FlexItem>
                </Flex>
                {treeItems.length === 0 ? (
                  <EmptyState>
                    <EmptyStateBody>The working directory is empty.</EmptyStateBody>
                  </EmptyState>
                ) : (
                  <Flex spaceItems={{ default: 'spaceItemsLg' }} alignItems={{ default: 'alignItemsFlexStart' }}>
                    <FlexItem style={{ minWidth: '260px' }}>
                      <TreeView
                        data={treeItems}
                        onSelect={handleTreeSelect}
                        activeItems={selectedFilePath ? [{ id: selectedFilePath, name: selectedFilePath }] : []}
                        aria-label="Working directory files"
                      />
                    </FlexItem>
                    <FlexItem grow={{ default: 'grow' }} style={{ minWidth: '280px' }}>
                      {!selectedFilePath && <p>Select a file to preview its contents.</p>}
                      {selectedFilePath && filePreviewLoading && (
                        <Spinner size="md" aria-label="Loading file" />
                      )}
                      {selectedFilePath && !filePreviewLoading && filePreviewError && (
                        <Alert variant="warning" isInline title={selectedFilePath}>
                          {filePreviewError}
                        </Alert>
                      )}
                      {selectedFilePath && !filePreviewLoading && !filePreviewError && (
                        <CodeBlock
                          actions={
                            <CodeBlockAction>
                              <ClipboardCopyButton
                                id={`copy-${selectedFilePath}`}
                                textId={`code-${selectedFilePath}`}
                                aria-label="Copy file contents"
                                onClick={() => copyToClipboard(filePreview, 'File contents copied to clipboard!')}
                                exitDelay={600}
                                variant="plain"
                              >
                                Copy
                              </ClipboardCopyButton>
                            </CodeBlockAction>
                          }
                        >
                          <CodeBlockCode id={`code-${selectedFilePath}`}>{filePreview}</CodeBlockCode>
                        </CodeBlock>
                      )}
                    </FlexItem>
                  </Flex>
                )}
              </>
            )}
          </div>
        </Tab>
      </Tabs>
    </div>
  );
};

export default MirrorOutput;
