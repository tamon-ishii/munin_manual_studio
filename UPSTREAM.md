# Upstream source

This project contains Manual Studio and a MarkIts Git submodule.

MarkIts upstream repository: https://github.com/tamon-ishii/markits

`crates/markits` tracks upstream `main` (latest merged upstream commit `606afcb`, v0.9.0 / desktop 0.9.0; submodule merge commit `3b12ff8`). The integration supports direct capture with `--capture`, direct image editing, capture cancellation and return to Munin, a simplified editing toolbar, themes and mark skins, manual-writing marks (`step-callout`, `magnifier`, `keycap`, `action-icon`, `status`, `dimension`, unified `text`), mouse resize handles, and metadata sanitization/verification (`sanitize`, `check-clean`). Integration PNGs retain UIMap, annotations, crop backgrounds and recording metadata for subsequent edits. Munin reuses MarkIts's capture, rendering and metadata APIs; ordinary MarkIts exports and Munin's published HTML assets omit editing metadata. MarkIts copyright and license notices remain in `crates/markits/LICENSE` and the relevant source files.
