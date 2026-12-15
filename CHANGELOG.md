# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.5] - 2026-12-15

### Fixed
- Preview garbled agent snapshots without Git using a local backup or an open Local History entry in a trusted workspace. Confirm the encoding and text before opening a separate view. Different originals can produce the same garbled text.
- Enable `autoEncoding.rememberSnapshotBytes` before inspecting files to keep eligible pre-edit versions in memory for up to 30 minutes (32 versions, 16 MiB total). This setting is off by default.

## [0.3.4] - 2026-12-15

### Fixed
- Reopen garbled agent snapshots in a separate editor or diff using the recorded Git revisions, folder rules and encoding detection. This requires a trusted local workspace, full commit IDs and matching repository paths.
- Offer a separate comparison with Git HEAD when a snapshot lacks revision metadata and a working file is available. HEAD may differ from the agent's original snapshot.

## [0.3.3] - 2026-12-15

### Fixed
- Set a folder encoding from the virtual side of an Agents Window comparison using the paired working file or Git version. Virtual snapshots themselves remain unchanged.
- Refresh loaded, unedited files covered by the folder rule in the current diff view without rewriting files or switching tabs.
- Keep child folder settings ahead of parent defaults when registering folder rules.

## [0.3.2] - 2026-12-15

### Fixed
- Preserve incomplete conversion backups and restore files whose backup data and metadata are both available.
- Skip files already restored during a previous Undo attempt so that retrying does not overwrite later edits.
- Distinguish metadata errors after a successful write from failures to write the file.
- Keep automatic Git comparison alignment available when a manual encoding change fails or is skipped.
- Warn when an earlier rule overrides a newly registered file rule and show which encoding applies.

## [0.3.1] - 2026-12-02

### Added
- Added the encoding inspection action (`autoEncoding.inspectActiveFile`) to editor titles in Multi-Diff and Agents Window views, modal editor titles, and the editor context menu.
- Added a multi-file encoding summary and file switcher to the status bar and QuickPick for Multi-Diff views.

### Changed
- Updated `SECURITY.md` to list `0.3.x` as the supported minor release.
- Updated `autoEncoding.autoReopen` and `autoEncoding.autoReopenGitComparison` descriptions in the README and localized setting strings to document likely-candidate automatic reopening.

### Fixed
- Reopened Git comparisons and single Git views in place so background alignment does not steal focus from another diff tab.
- Refreshed the comparison status bar and cleared stale diagnostics on both sides after aligning an inactive comparison side in place.
- Normalized JSON query paths for `.git`-suffixed Git URIs, including Windows drive letters, so encoding rules, diagnostics, and display names resolve in Git diffs.
- Recovered comparison pairs from visible editors in Agents Window session changes and modal Multi-Diff views.
- Emitted `Auto Encoding` diagnostics for ambiguous and ISO-2022-JP files inside Multi-Diff views.

## [0.3.0] - 2026-11-30

### Added
- Added encoding detection for ISO-2022-JP and BOM-less UTF-16, fallback detection for Windows-1252 and ISO-8859-1, and opt-in detection for GB18030, Big5, and EUC-KR.
- Added an encoding action to the editor title bar and expanded decoded previews in the single-file conversion picker.
- Enabled single-file conversion and Undo for saved local files outside the workspace.

### Changed
- Simplified the status bar and limited Explorer encoding badges to rule boundaries by default while preserving Git decoration colors.
- Improved automatic reopening decisions and file read performance, and discarded pending reads when editors close.
- Replaced `autoEncoding.showExplorerBadges` with `autoEncoding.explorerBadges`. Use `none` to keep badges disabled or `all` to show badges on all matching files.

### Fixed
- Reported non-empty ASCII files without a BOM as mismatches under UTF-8 BOM rules.
- Validated local files on the same open handles used to read or write them.

## [0.2.2] - 2026-11-26

### Fixed
- Queued and drained all concurrent embedded `git:` document hints in `alignActiveComparison()` (deduplicated, bounded) so rapid multi-file openings in Agents Window inline views never drop intermediate files.

## [0.2.1] - 2026-11-26

### Fixed
- Declared `"capabilities": { "agentsWindow": { "supported": true } }` in `package.json` so VS Code automatically loads Auto Encoding inside the Agents Window without requiring manual `extensions.supportAgentsWindow` configuration.
- Added embedded diff fallback alignment for `git:` documents rendered outside standard `tabGroups` (such as inline Changes views in the Agents Window).

## [0.2.0] - 2026-11-26

### Added
- Support for multi-file diff tabs (`TabInputTextMultiDiff`, such as the VS Code Agents Window Changes view), aligning loaded local/Git sides with focus priority without breaking the unified multi-diff layout.
- Safe handling of virtual snapshot schemes (e.g. `chat-editing-snapshot-text-model:`) with a one-click **Open Working File in Standard Editor** action in the status bar QuickPick.
- Support for outside-workspace local files (e.g. agent worktrees) for automatic encoding detection, auto-reopening, status bar inspection, and save warnings (workspace diagnostics remain scoped to workspace folders).

### Changed
- Redesigned extension icon (`media/icon.png`) with a full-bleed transparent rounded-square CJK encoding motif (`◆?` ⇄ `あ・한・漢`) for clear visibility at 42px in the Extensions view.
- Folder batch conversion now includes files inheriting the selected folder's own rule when converting to a different target encoding, while still protecting files with conflicting child rules.

## [0.1.0] - 2026-11-26

### Added
- Initial public release of **Auto Encoding** (`imoyan.auto-encoding`).
- Automatic encoding reopening for clean workspace files (`autoEncoding.autoReopen`) using configured rules or unique byte detection.
- Automatic encoding alignment for Git comparisons and single Git views (`autoEncoding.autoReopenGitComparison`).
- Ranked decoded previews for ambiguous encoding candidates in the status bar QuickPick.
- Per-folder and per-file encoding rules (`autoEncoding.rules`) with Explorer badges (`autoEncoding.showExplorerBadges`).
- One-screen encoding and line-ending (`LF` / `CRLF`) conversion for single files and folders, with local backup and Undo (`autoEncoding.undoLastConversion`).
- Save warnings for encoding mismatch, decode loss, and `U+FFFD` replacement characters (`autoEncoding.warnOnSave`).
- Official VS Code internationalization (`package.nls` + `vscode.l10n`) with English (default) and Japanese (`ja`) support.
