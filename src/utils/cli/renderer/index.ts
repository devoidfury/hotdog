// Self-contained CLI renderer core. Wired into the interactive CLI by the
// split-mode bridge (src/extensions/ui-interactive-cli/split-bridge.ts).

export type { Clock, KeyChunk, KeySource, SignalHost, TeardownSignal, Terminal } from "./seams.ts";
export { ProcessTerminal, StdinKeySource } from "./terminal.ts";
export { SystemClock } from "./clock.ts";
export { FakeClock } from "./fake-clock.ts";
export { MemoryKeySource } from "./memory-keysource.ts";
export { Grid, GridTerminal, type GridSnapshot } from "./grid.ts";
export { charWidth, visibleWidth, wrapToWidth } from "./width.ts";
export { BoundedWriter, MAX_WRITE_BYTES } from "./writer.ts";
export { FrameScheduler, MIN_RENDER_INTERVAL_MS } from "./scheduler.ts";
export { RendererCore, type RendererCoreOptions } from "./commit.ts";
export { TeardownGuard, TerminalModes, type TeardownDeps } from "./teardown.ts";
export type { KeyEvent, KeyName } from "./keyevents.ts";
export { StdinBuffer, controlName, ESC_KEY_MS, SEQ_HOLD_MS } from "./stdin-buffer.ts";
export { clusterWidth, clusterStarts, snapBackward, snapForward, segments } from "./clusters.ts";
export { LineEditor, type EditorBlockView, type EditorLayout } from "./line-editor.ts";
export { History, HISTORY_MAX, HISTORY_LINE_MAX } from "./history.ts";
export { Popup, POPUP_MAX_ROWS, type Completion, type PopupCloseReason } from "./popup.ts";
export {
  ListPicker,
  LIST_PICKER_MAX_ROWS,
  LIST_PICKER_DEBOUNCE_MS,
  type PickerRow,
  type ListPickerCopy,
  type ListPickerEvents,
  type ListPickerOptions,
} from "./list-picker.ts";
export { EditorView, sanitizePaste, type EditorEvent, type EditorViewOptions } from "./editor-view.ts";
