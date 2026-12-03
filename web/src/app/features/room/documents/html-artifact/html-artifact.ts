/**
 * Public entry point for the Sandboxed Live HTML Artifacts & Read-Only VFS Data Bridge feature
 * (`docs/flows/html-artifacts.md`).
 */

export {
  ARTIFACT_THEME_VAR_NAMES,
  DEFAULT_ARTIFACT_THEME_VARS,
  HTML_ARTIFACT_BRIDGE_CHANNEL,
  HTML_ARTIFACT_CSP,
  HTML_ARTIFACT_FIXED_HEAD_PREFIX,
  HTML_ARTIFACT_SANDBOX,
  buildArtifactBootstrapScript,
  buildArtifactSrcdoc,
  readHostArtifactThemeVars,
  resolveArtifactThemeVars,
  safeInlineJson,
  type ArtifactTheme,
  type ArtifactThemeVarName,
  type ArtifactThemeVars,
  type BuildArtifactSrcdocOptions,
} from './html-artifact-csp';

export {
  DEFAULT_BRIDGE_LOAD_CONFIRM_MS,
  DEFAULT_BRIDGE_MAX_BYTES_PER_SECOND,
  DEFAULT_BRIDGE_MAX_ERRORS_PER_SECOND,
  DEFAULT_BRIDGE_MAX_IN_FLIGHT,
  DEFAULT_BRIDGE_MAX_LIST_ENTRIES,
  DEFAULT_BRIDGE_MAX_OVERSIZED_PATHS_PER_SECOND,
  DEFAULT_BRIDGE_MAX_PORT_MESSAGES_PER_SECOND,
  DEFAULT_BRIDGE_MAX_REQUESTS_PER_SECOND,
  DEFAULT_BRIDGE_MAX_RESPONSE_BYTES,
  DEFAULT_BRIDGE_MAX_UNKNOWN_MESSAGES_PER_SECOND,
  HtmlArtifactBridge,
  MAX_ARTIFACT_RAW_PATH_CHARS,
  canAutoContinueArtifact,
  createRoomVfsArtifactProvider,
  extractSignedArtifactAuthors,
  generateBridgeNonce,
  isListPrefixInArtifactScope,
  isPathInArtifactScope,
  resolveArtifactScope,
  validateArtifactPrefix,
  type ArtifactRevisionApprovalCheck,
  type ArtifactRuntimeError,
  type ArtifactVfsScope,
  type HtmlArtifactBridgeOptions,
  type HtmlArtifactVfsEntry,
  type HtmlArtifactVfsProvider,
  type HtmlArtifactVfsReadResult,
  type VfsRevisionAttribution,
} from './html-artifact-bridge';

export {
  HtmlArtifactFrame,
  type HtmlArtifactLabels,
} from './html-artifact-frame';
