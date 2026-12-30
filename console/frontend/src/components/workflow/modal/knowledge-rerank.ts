export const RAGFLOW_RAG_TYPE = 'Ragflow-RAG';

export const clearRerankIdForNonRagflow = (
  nodeParam: { rerankId?: string },
  ragType: unknown
): void => {
  if (ragType !== RAGFLOW_RAG_TYPE) {
    delete nodeParam.rerankId;
  }
};

export const applyRerankId = (
  nodeParam: { rerankId?: string },
  ragType: unknown,
  rerankId?: string
): void => {
  clearRerankIdForNonRagflow(nodeParam, ragType);
  if (ragType !== RAGFLOW_RAG_TYPE) return;

  const normalizedRerankId = rerankId?.trim();
  if (normalizedRerankId) {
    nodeParam.rerankId = normalizedRerankId;
    return;
  }
  delete nodeParam.rerankId;
};
