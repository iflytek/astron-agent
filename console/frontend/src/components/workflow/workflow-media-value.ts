import type { AgentFile } from '@/services/agents';

type DisplayValue =
  | { file: AgentFile }
  | { entries: Array<[string, DisplayValue]> }
  | { text: string };

const artifactPath =
  /^\/console-api\/(?:workflow\/artifacts\/([1-9]\d*)\/content(?:\?spaceId=[1-9]\d*)?|published\/workflow-artifacts\/([1-9]\d*))$/;
const inputPath =
  /^\/console-api\/workflow\/runs\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/input-files\/([0-9a-f]{32})$/;

export function workflowFile(value: unknown): AgentFile | undefined {
  if (!value || typeof value !== 'object') return;
  const data = value as Record<string, unknown>;
  if (
    typeof data.downloadUrl !== 'string' ||
    typeof data.name !== 'string' ||
    typeof data.contentType !== 'string'
  )
    return;
  const artifact = artifactPath.exec(data.downloadUrl);
  const input = inputPath.exec(data.downloadUrl);
  const artifactId = artifact?.[1] || artifact?.[2];
  const inputId = input?.[1];
  const id =
    artifactId === String(data.artifactId)
      ? artifactId
      : inputId === data.inputFileId
        ? inputId
        : undefined;
  if (!id) return;
  return {
    id,
    name: data.name,
    contentType: data.contentType,
    downloadUrl: data.downloadUrl,
    direction: inputId ? 'input' : 'output',
  };
}

// Preserve the existing JSON/text presentation unless a subtree contains a real file.
export function workflowMediaValue(
  value: unknown,
  depth = 0
): DisplayValue | undefined {
  if (depth > 32) return;
  if (
    typeof value === 'string' &&
    (value.trimStart().startsWith('{') || value.trimStart().startsWith('[')) &&
    value.includes('downloadUrl')
  ) {
    try {
      return workflowMediaValue(JSON.parse(value), depth + 1);
    } catch {
      return;
    }
  }
  if (!value || typeof value !== 'object') return;
  const file = workflowFile(value);
  if (file) return { file };
  const entries = Object.entries(value).map(
    ([key, item]) => [key, item, workflowMediaValue(item, depth + 1)] as const
  );
  if (!entries.some(([, , media]) => media)) return;
  return {
    entries: entries.map(([key, item, media]) => [
      key,
      media ?? {
        text:
          typeof item === 'string'
            ? item
            : (JSON.stringify(item, null, 2) ?? ''),
      },
    ]),
  };
}
