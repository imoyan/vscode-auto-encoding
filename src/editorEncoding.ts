export {
  type FileEncodingInspection,
  UNCONFIRMED_RULE_MESSAGE,
  clearAutoReopenFailure,
  clearCleanFileEncodingInspections,
  clearEncodingDetectionCache,
  clearFileEncodingInspection,
  countReplacementCharacters,
  disposeClosedDocumentState,
  forgetManualEncoding,
  hasAutoReopenFailed,
  isDocumentEncodingMatch,
  isManualEncodingOverride,
  isOpeningDocument,
  isUriLike,
  markAutoReopenFailed,
  waitForOpeningDocument,
} from "./editorEncodingState.js";
export {
  activeComparisonDocument,
  activeComparisonDocuments,
  isInActiveComparison,
} from "./editorEncodingComparisonViews.js";

export {
  canReopenWithDetectedEncoding,
  canReopenWithRule,
  currentFileInspection,
  inspectFileDocument,
} from "./editorEncodingDetection.js";

export {
  alignActiveComparison,
  autoReopenWithDetectedEncoding,
  isInAutoAlignedComparison,
  reopenDocumentWithDetectedEncoding,
  reopenWithExpectedEncoding,
} from "./editorEncodingReopen.js";

export { diagnosticFor, updateStatus } from "./editorEncodingStatus.js";

export { inspectActiveFile } from "./editorEncodingInspect.js";
