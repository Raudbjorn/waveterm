// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import type { BlockNodeModel } from "@/app/block/blocktypes";
import { setBadge } from "@/app/store/badge";
import { getFileSubject } from "@/app/store/wps";
import { RpcApi } from "@/app/store/wshclientapi";
import { TabRpcClient } from "@/app/store/wshrpcutil";
import {
    fetchWaveFile,
    getApi,
    getOverrideConfigAtom,
    getSettingsKeyAtom,
    globalStore,
    isDev,
    openLink,
    WOS,
} from "@/store/global";
import * as services from "@/store/services";
import { PLATFORM, PlatformMacOS } from "@/util/platformutil";
import { base64ToArray, fireAndForget } from "@/util/util";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import * as TermTypes from "@xterm/xterm";
import { Terminal } from "@xterm/xterm";
import debug from "debug";
import * as jotai from "jotai";
import { debounce } from "throttle-debounce";
import {
    handleOsc16162Command,
    handleOsc52Command,
    handleOsc7Command,
    isClaudeCodeCommand,
    type ShellIntegrationStatus,
} from "./osc-handlers";
import {
    bufferLinesToText,
    createTempFileFromBlob,
    extractAllClipboardData,
    normalizeCursorStyle,
    quoteForPosixShell,
    trimTerminalSelection,
} from "./termutil";

const dlog = debug("wave:termwrap");

const TermFileName = "term";
const TermCacheFileName = "cache:term:full";
const MinDataProcessedForCache = 100 * 1024;
export const SupportsImageInput = true;
const MaxRepaintTransactionMs = 2000;
const CtrlClickCursorMoveChunkSize = 64;
const CtrlClickCursorMoveThrottleMs = 1;

// detect webgl support
function detectWebGLSupport(): boolean {
    try {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("webgl2");
        return !!ctx;
    } catch (e) {
        return false;
    }
}

export const WebGLSupported = detectWebGLSupport();
let loggedWebGL = false;

type TermWrapOptions = {
    keydownHandler?: (e: KeyboardEvent) => boolean;
    useWebGl?: boolean;
    sendDataHandler?: (data: string) => void;
    nodeModel?: BlockNodeModel;
};

type XTermMouseCoords = {
    col: number;
    row: number;
};

type XTermMouseService = {
    getMouseReportCoords?: (event: MouseEvent, element: HTMLElement) => XTermMouseCoords | undefined;
};

type XTermCore = {
    screenElement?: HTMLElement;
    _mouseService?: XTermMouseService;
};

// Type-safe escape hatch for xterm.js internals. xterm.js doesn't
// expose _core, _mouseService, or getMouseReportCoords publicly; the
// optional chaining in getXTermScreenElement and getClickedTerminalCell
// makes the access a no-op if the underlying shape changes between
// minor xterm.js versions. The bounding-rect fallback in
// getClickedTerminalCell covers the case where _mouseService is missing.
type XTermWithCore = Terminal & {
    _core?: XTermCore;
};

export class TermWrap {
    tabId: string;
    blockId: string;
    ptyOffset: number;
    dataBytesProcessed: number;
    terminal: Terminal;
    connectElem: HTMLDivElement;
    fitAddon: FitAddon;
    searchAddon: SearchAddon;
    serializeAddon: SerializeAddon;
    mainFileSubject: SubjectWithRef<WSFileEventData>;
    loaded: boolean;
    heldData: Uint8Array[];
    handleResize_debounced: () => void;
    hasResized: boolean;
    multiInputCallback: (data: string) => void;
    sendDataHandler: (data: string) => void;
    onSearchResultsDidChange?: (result: { resultIndex: number; resultCount: number }) => void;
    toDispose: TermTypes.IDisposable[] = [];
    webglAddon: WebglAddon | null = null;
    webglContextLossDisposable: TermTypes.IDisposable | null = null;
    webglEnabledAtom: jotai.PrimitiveAtom<boolean>;
    pasteActive: boolean = false;
    lastUpdated: number;
    promptMarkers: TermTypes.IMarker[] = [];
    promptInputStartCols: Map<TermTypes.IMarker, number> = new Map();
    shellIntegrationStatusAtom: jotai.PrimitiveAtom<ShellIntegrationStatus | null>;
    lastCommandAtom: jotai.PrimitiveAtom<string | null>;
    claudeCodeActiveAtom: jotai.PrimitiveAtom<boolean>;
    nodeModel: BlockNodeModel; // this can be null
    hoveredLinkUri: string | null = null;
    onLinkHover?: (uri: string | null, mouseX: number, mouseY: number) => void;
    // Module-level Control-state tracker shared across all TermWrap
    // instances. The previous per-block window-level keydown/keyup
    // capture listeners were O(N) for N split-pane terminals; with
    // this hoist, every keystroke traverses a single handler pair
    // regardless of how many term blocks are mounted.
    static controlKeyDown: boolean = false;
    static controlKeyListenersInstalled: boolean = false;
    ctrlClickMouseDownTs: number = 0;
    lastCtrlClickMoveTs: number = 0;
    ctrlClickMoveTimeouts: ReturnType<typeof setTimeout>[] = [];

    // Paste deduplication
    // xterm.js paste() method triggers onData event, which can cause duplicate sends
    lastPasteData: string = "";
    lastPasteTime: number = 0;

    // dev only (for debugging)
    recentWrites: { idx: number; data: string; ts: number }[] = [];
    recentWritesCounter: number = 0;

    // for repaint transaction scrolling behavior
    lastClearScrollbackTs: number = 0;
    lastMode2026SetTs: number = 0;
    lastMode2026ResetTs: number = 0;
    inSyncTransaction: boolean = false;
    inRepaintTransaction: boolean = false;

    constructor(
        tabId: string,
        blockId: string,
        connectElem: HTMLDivElement,
        options: TermTypes.ITerminalOptions & TermTypes.ITerminalInitOnlyOptions,
        waveOptions: TermWrapOptions
    ) {
        this.loaded = false;
        this.tabId = tabId;
        this.sendDataHandler = waveOptions.sendDataHandler;
        this.nodeModel = waveOptions.nodeModel;
        this.ptyOffset = 0;
        this.dataBytesProcessed = 0;
        this.hasResized = false;
        this.lastUpdated = Date.now();
        this.promptMarkers = [];
        this.promptInputStartCols = new Map();
        this.shellIntegrationStatusAtom = jotai.atom(null) as jotai.PrimitiveAtom<ShellIntegrationStatus | null>;
        this.lastCommandAtom = jotai.atom(null) as jotai.PrimitiveAtom<string | null>;
        this.claudeCodeActiveAtom = jotai.atom(false);
        this.webglEnabledAtom = jotai.atom(false) as jotai.PrimitiveAtom<boolean>;
        this.terminal = new Terminal(options);
        this.fitAddon = new FitAddon();
        this.serializeAddon = new SerializeAddon();
        this.searchAddon = new SearchAddon();
        this.terminal.loadAddon(this.searchAddon);
        this.terminal.loadAddon(this.fitAddon);
        this.terminal.loadAddon(this.serializeAddon);
        this.terminal.loadAddon(
            new WebLinksAddon(
                (e, uri) => {
                    e.preventDefault();
                    switch (PLATFORM) {
                        case PlatformMacOS:
                            if (e.metaKey) {
                                fireAndForget(() => openLink(uri));
                            }
                            break;
                        default:
                            if (e.ctrlKey) {
                                fireAndForget(() => openLink(uri));
                            }
                            break;
                    }
                },
                {
                    hover: (e, uri) => {
                        this.hoveredLinkUri = uri;
                        this.onLinkHover?.(uri, e.clientX, e.clientY);
                    },
                    leave: () => {
                        this.hoveredLinkUri = null;
                        this.onLinkHover?.(null, 0, 0);
                    },
                }
            )
        );
        this.setTermRenderer(WebGLSupported && waveOptions.useWebGl ? "webgl" : "dom");
        // Register OSC handlers
        this.terminal.parser.registerOscHandler(7, (data: string) => {
            try {
                return handleOsc7Command(data, this.blockId, this.loaded);
            } catch (e) {
                console.error("[termwrap] osc 7 handler error", this.blockId, e);
                return false;
            }
        });
        this.terminal.parser.registerOscHandler(52, (data: string) => {
            try {
                return handleOsc52Command(data, this.blockId, this.loaded, this);
            } catch (e) {
                console.error("[termwrap] osc 52 handler error", this.blockId, e);
                return false;
            }
        });
        this.terminal.parser.registerOscHandler(16162, (data: string) => {
            try {
                return handleOsc16162Command(data, this.blockId, this.loaded, this);
            } catch (e) {
                console.error("[termwrap] osc 16162 handler error", this.blockId, e);
                return false;
            }
        });
        this.toDispose.push(
            this.terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
                if (params == null || params.length < 1) {
                    return false;
                }
                if (params[0] === 3) {
                    this.lastClearScrollbackTs = Date.now();
                    if (this.inSyncTransaction) {
                        console.log("[termwrap] repaint transaction starting");
                        this.inRepaintTransaction = true;
                    }
                }
                return false;
            })
        );
        this.toDispose.push(
            this.terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
                if (params == null || params.length < 1) {
                    return false;
                }
                if (params[0] === 2026) {
                    this.lastMode2026SetTs = Date.now();
                    this.inSyncTransaction = true;
                }
                return false;
            })
        );
        this.toDispose.push(
            this.terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
                if (params == null || params.length < 1) {
                    return false;
                }
                if (params[0] === 2026) {
                    this.lastMode2026ResetTs = Date.now();
                    this.inSyncTransaction = false;
                    const wasRepaint = this.inRepaintTransaction;
                    this.inRepaintTransaction = false;
                    if (wasRepaint && Date.now() - this.lastClearScrollbackTs <= MaxRepaintTransactionMs) {
                        setTimeout(() => {
                            console.log("[termwrap] repaint transaction complete, scrolling to bottom");
                            this.terminal.scrollToBottom();
                        }, 20);
                    }
                }
                return false;
            })
        );
        this.toDispose.push(
            this.terminal.onBell(() => {
                if (!this.loaded) {
                    return true;
                }
                console.log("BEL received in terminal", this.blockId);
                const bellSoundEnabled =
                    globalStore.get(getOverrideConfigAtom(this.blockId, "term:bellsound")) ?? false;
                if (bellSoundEnabled) {
                    fireAndForget(() => RpcApi.ElectronSystemBellCommand(TabRpcClient, { route: "electron" }));
                }
                const bellIndicatorEnabled =
                    globalStore.get(getOverrideConfigAtom(this.blockId, "term:bellindicator")) ?? false;
                if (bellIndicatorEnabled) {
                    setBadge(this.blockId, { icon: "bell", color: "#fbbf24", priority: 1 });
                }
                return true;
            })
        );
        this.terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
            if (!waveOptions.keydownHandler) {
                return true;
            }
            return waveOptions.keydownHandler(e);
        });
        this.connectElem = connectElem;
        this.mainFileSubject = null;
        this.heldData = [];
        this.handleResize_debounced = debounce(50, this.handleResize.bind(this));
        this.terminal.open(this.connectElem);

        const dragoverHandler = (e: DragEvent) => {
            e.preventDefault();
            if (e.dataTransfer) {
                e.dataTransfer.dropEffect = "copy";
            }
        };
        const dropHandler = (e: DragEvent) => {
            e.preventDefault();
            if (!e.dataTransfer || e.dataTransfer.files.length === 0) {
                return;
            }
            const paths: string[] = [];
            for (let i = 0; i < e.dataTransfer.files.length; i++) {
                const file = e.dataTransfer.files[i];
                const filePath = getApi().getPathForFile(file);
                if (filePath) {
                    paths.push(quoteForPosixShell(filePath));
                }
            }
            if (paths.length > 0) {
                this.terminal.paste(paths.join(" ") + " ");
            }
        };
        this.connectElem.addEventListener("dragover", dragoverHandler);
        this.connectElem.addEventListener("drop", dropHandler);
        this.toDispose.push({
            dispose: () => {
                this.connectElem.removeEventListener("dragover", dragoverHandler);
                this.connectElem.removeEventListener("drop", dropHandler);
            },
        });
        const mouseDownHandler = this.handleMouseDown.bind(this);
        const mouseUpHandler = this.handleMouseUp.bind(this);
        const clickHandler = this.handleClick.bind(this);
        const blurHandler = this.handleModifierBlur.bind(this);
        this.connectElem.addEventListener("mousedown", mouseDownHandler, true);
        this.connectElem.addEventListener("mouseup", mouseUpHandler, true);
        this.connectElem.addEventListener("click", clickHandler, true);
        // Module-level Control-state listeners are registered once per
        // module lifetime, not per TermWrap instance. The previous
        // per-block registration was O(N) for N split-pane terminals.
        TermWrap.ensureControlKeyListeners();
        window.addEventListener("blur", blurHandler);
        this.toDispose.push({
            dispose: () => {
                this.connectElem.removeEventListener("mousedown", mouseDownHandler, true);
                this.connectElem.removeEventListener("mouseup", mouseUpHandler, true);
                this.connectElem.removeEventListener("click", clickHandler, true);
                window.removeEventListener("blur", blurHandler);
            },
        });
        this.handleResize();
        const pasteHandler = this.pasteHandler.bind(this);
        this.connectElem.addEventListener("paste", pasteHandler, true);
        this.toDispose.push({
            dispose: () => {
                this.connectElem.removeEventListener("paste", pasteHandler, true);
            },
        });
    }

    getZoneId(): string {
        return this.blockId;
    }

    setCursorStyle(cursorStyle: string) {
        this.terminal.options.cursorStyle = normalizeCursorStyle(cursorStyle);
    }

    setCursorBlink(cursorBlink: boolean) {
        this.terminal.options.cursorBlink = cursorBlink ?? false;
    }

    setTermRenderer(renderer: "webgl" | "dom") {
        if (renderer === "webgl") {
            if (this.webglAddon != null) {
                return;
            }
            if (!WebGLSupported) {
                renderer = "dom";
            }
        } else {
            if (this.webglAddon == null) {
                return;
            }
        }
        if (this.webglAddon != null) {
            this.webglContextLossDisposable?.dispose();
            this.webglContextLossDisposable = null;
            this.webglAddon.dispose();
            this.webglAddon = null;
            globalStore.set(this.webglEnabledAtom, false);
        }
        if (renderer === "webgl") {
            const addon = new WebglAddon();
            this.webglContextLossDisposable = addon.onContextLoss(() => {
                this.setTermRenderer("dom");
            });
            this.terminal.loadAddon(addon);
            this.webglAddon = addon;
            globalStore.set(this.webglEnabledAtom, true);
            if (!loggedWebGL) {
                console.log("loaded webgl!");
                loggedWebGL = true;
            }
        }
    }

    getTermRenderer(): "webgl" | "dom" {
        return this.webglAddon != null ? "webgl" : "dom";
    }

    isWebGlEnabled(): boolean {
        return this.webglAddon != null;
    }

    async initTerminal() {
        const copyOnSelectAtom = getSettingsKeyAtom("term:copyonselect");
        const trimTrailingWhitespaceAtom = getSettingsKeyAtom("term:trimtrailingwhitespace");
        this.toDispose.push(this.terminal.onData(this.handleTermData.bind(this)));
        this.toDispose.push(
            this.terminal.onSelectionChange(
                debounce(50, () => {
                    if (!globalStore.get(copyOnSelectAtom)) {
                        return;
                    }
                    // Don't copy-on-select when the search bar has focus — navigating
                    // search results changes the terminal selection programmatically.
                    const active = document.activeElement;
                    if (active != null && active.closest(".search-container") != null) {
                        return;
                    }
                    let selectedText = this.terminal.getSelection();
                    if (selectedText.length > 0) {
                        if (globalStore.get(trimTrailingWhitespaceAtom) !== false) {
                            selectedText = trimTerminalSelection(selectedText);
                        }
                        navigator.clipboard.writeText(selectedText);
                    }
                })
            )
        );
        if (this.onSearchResultsDidChange != null) {
            this.toDispose.push(this.searchAddon.onDidChangeResults(this.onSearchResultsDidChange.bind(this)));
        }

        this.mainFileSubject = getFileSubject(this.getZoneId(), TermFileName);
        this.mainFileSubject.subscribe(this.handleNewFileSubjectData.bind(this));

        try {
            const rtInfo = await RpcApi.GetRTInfoCommand(TabRpcClient, {
                oref: WOS.makeORef("block", this.blockId),
            });
            let shellState: ShellIntegrationStatus = null;

            if (rtInfo && rtInfo["shell:integration"]) {
                shellState = rtInfo["shell:state"] as ShellIntegrationStatus;
                globalStore.set(this.shellIntegrationStatusAtom, shellState || null);
            } else {
                globalStore.set(this.shellIntegrationStatusAtom, null);
            }

            const lastCmd = rtInfo ? rtInfo["shell:lastcmd"] : null;
            const isCC = shellState === "running-command" && isClaudeCodeCommand(lastCmd);
            globalStore.set(this.lastCommandAtom, lastCmd || null);
            globalStore.set(this.claudeCodeActiveAtom, isCC);
        } catch (e) {
            console.log("Error loading runtime info:", e);
        }

        try {
            await this.loadInitialTerminalData();
        } finally {
            this.loaded = true;
        }
        this.runProcessIdleTimeout();
    }

    dispose() {
        this.promptMarkers.forEach((marker) => {
            try {
                marker.dispose();
            } catch (_) {
                /* nothing */
            }
        });
        this.promptMarkers = [];
        this.promptInputStartCols.clear();
        this.clearPendingCtrlClickCursorMove();
        this.webglContextLossDisposable?.dispose();
        this.webglContextLossDisposable = null;
        this.terminal.dispose();
        this.toDispose.forEach((d) => {
            try {
                d.dispose();
            } catch (_) {
                /* nothing */
            }
        });
        this.mainFileSubject.release();
    }

    handleTermData(data: string) {
        if (!this.loaded) {
            return;
        }

        this.sendDataHandler?.(data);
        this.multiInputCallback?.(data);
    }

    handleMouseDown(e: MouseEvent) {
        if (!this.isCtrlClickMovesCursorEnabled() || !this.shouldHandleCtrlClickCursorMove(e)) {
            // Don't intercept Ctrl+drag-select for users who haven't
            // enabled the feature. xterm.js users rely on Ctrl+drag for
            // selection, and the previous version always called
            // clearSelection() + stopImmediatePropagation() on every
            // Ctrl+mousedown — silently breaking the native copy idiom
            // the moment the user toggled the feature.
            return;
        }
        this.ctrlClickMouseDownTs = e.timeStamp;
        this.terminal.focus();
        // Defer clearSelection + cancel to handleMouseUp's success
        // path so a Ctrl+drag-select that doesn't end on a click (or
        // that times out >500 ms) preserves the user's selection.
    }

    handleMouseUp(e: MouseEvent) {
        if (this.ctrlClickMouseDownTs == 0) {
            return;
        }
        const timeElapsed = e.timeStamp - this.ctrlClickMouseDownTs;
        this.ctrlClickMouseDownTs = 0;
        if (timeElapsed > 500 || !this.shouldHandleCtrlClickCursorMove(e)) {
            return;
        }
        const moved = this.handleCtrlClickCursorMove(e);
        if (moved) {
            this.terminal.clearSelection();
            this.cancelCtrlClickMouseEvent(e);
        }
        this.ctrlClickMouseDownTs = 0;
    }

    handleClick(e: MouseEvent) {
        this.handleCtrlClickCursorMove(e);
    }

    handleModifierKeyDown(e: KeyboardEvent) {
        if (e.key == "Control") {
            TermWrap.controlKeyDown = true;
        }
    }

    handleModifierKeyUp(e: KeyboardEvent) {
        if (e.key == "Control") {
            TermWrap.controlKeyDown = false;
        }
    }

    handleModifierBlur() {
        TermWrap.controlKeyDown = false;
    }

    static ensureControlKeyListeners(): void {
        if (TermWrap.controlKeyListenersInstalled) {
            return;
        }
        TermWrap.controlKeyListenersInstalled = true;
        window.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key == "Control") {
                TermWrap.controlKeyDown = true;
            }
        }, true);
        window.addEventListener("keyup", (e: KeyboardEvent) => {
            if (e.key == "Control") {
                TermWrap.controlKeyDown = false;
            }
        }, true);
        window.addEventListener("blur", () => {
            TermWrap.controlKeyDown = false;
        });
    }

    handleCtrlClickCursorMove(e: MouseEvent): boolean {
        // Debounce duplicate invocations from handleMouseUp + handleClick
        // (which fire on a single user click with sub-millisecond
        // timeStamp difference). The previous 250 ms check lived in
        // handleClick only, which assumed handleMouseUp always
        // advanced lastCtrlClickMoveTs; a future refactor that skipped
        // that path would break the dedup. Centralize the check here.
        if (e.timeStamp - this.lastCtrlClickMoveTs < 250) {
            return false;
        }
        if (!this.shouldHandleCtrlClickCursorMove(e)) {
            return false;
        }
        const target = this.getClickedTerminalCell(e);
        if (target == null) {
            return false;
        }
        const buffer = this.terminal.buffer.active;
        const delta = this.getCtrlClickCursorDelta(target);
        if (delta == null) {
            return false;
        }
        this.cancelCtrlClickMouseEvent(e);
        this.lastCtrlClickMoveTs = e.timeStamp;
        if (delta == 0) {
            return true;
        }
        this.sendCursorMove(delta);
        return true;
    }

    shouldHandleCtrlClickCursorMove(e: MouseEvent): boolean {
        if (!this.isCtrlClickMovesCursorEnabled()) {
            return false;
        }
        const isControlDown = e.ctrlKey || e.getModifierState?.("Control") || TermWrap.controlKeyDown;
        if (e.button != 0 || !isControlDown || e.altKey || e.shiftKey || e.metaKey) {
            return false;
        }
        return this.terminal.buffer.active.type != "alternate";
    }

    cancelCtrlClickMouseEvent(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
    }

    isCtrlClickMovesCursorEnabled(): boolean {
        // The override-config atom is the single source of truth; a `null`
        // return means no override is set anywhere (per-block, per-conn,
        // or global), and the schema default is `false`. The previous
        // implementation kept a `this.ctrlClickMovesCursor` field as a
        // frozen construction-time seed, but the field was a dead store:
        // the atom always wins via the `??` fallback, and on first mount
        // the atom is hydrated synchronously by the global store, so
        // the field never informed a real read.
        return globalStore.get(getOverrideConfigAtom(this.blockId, "term:ctrlclickmovescursor")) ?? false;
    }

    sendCursorMove(delta: number) {
        this.clearPendingCtrlClickCursorMove();
        const isRight = delta > 0;
        const seq = this.terminal.modes.applicationCursorKeysMode
            ? isRight
                ? "\x1bOC"
                : "\x1bOD"
            : isRight
              ? "\x1b[C"
              : "\x1b[D";
        const moveCount = Math.abs(delta);
        // Constant ~1ms throttle between chunks. The previous loop used
        // `sentCount / CtrlClickCursorMoveChunkSize` as the delay, which
        // produced a linear ramp (1ms, 2ms, 3ms, ...) — the divisor was
        // coupled to delay timing instead of a throttle constant. The
        // first chunk is still sent synchronously to minimize perceived
        // latency; subsequent chunks pace at the throttle interval.
        for (let sentCount = 0; sentCount < moveCount; sentCount += CtrlClickCursorMoveChunkSize) {
            const chunkCount = Math.min(CtrlClickCursorMoveChunkSize, moveCount - sentCount);
            const chunkData = seq.repeat(chunkCount);
            if (sentCount == 0) {
                this.handleTermData(chunkData);
                continue;
            }
            const timeout = setTimeout(() => {
                this.ctrlClickMoveTimeouts = this.ctrlClickMoveTimeouts.filter((pendingTimeout) => pendingTimeout !== timeout);
                this.handleTermData(chunkData);
            }, CtrlClickCursorMoveThrottleMs);
            this.ctrlClickMoveTimeouts.push(timeout);
        }
    }

    clearPendingCtrlClickCursorMove() {
        this.ctrlClickMoveTimeouts.forEach((timeout) => clearTimeout(timeout));
        this.ctrlClickMoveTimeouts = [];
    }

    getCtrlClickCursorDelta(target: { col: number; row: number }): number | null {
        const buffer = this.terminal.buffer.active;
        // The cursor's absolute buffer row is baseY + cursorY regardless of
        // where the viewport is scrolled. Computing the delta from the
        // absolute row (not the viewport-relative position) means the
        // result is correct even when the user has scrolled back through
        // long output and the cursor is currently offscreen. The previous
        // version early-returned null whenever the cursor was outside the
        // viewport, which left the user with no feedback that the click
        // had been registered; the cursor would jump when scrolled back
        // to the live region, which is a confusing and unsafe interaction.
        const cursorBufferRow = buffer.baseY + buffer.cursorY;
        // target.row is viewport-relative (0..rows-1); convert to absolute
        // by adding viewportY. The previous `viewportY + target.row` form
        // is correct, but only when ybase=0 was the assumed identity; in
        // fact viewportY is the absolute buffer row at the top of the
        // viewport even when scrolled, so the addition stays correct.
        const targetBufferRow = buffer.viewportY + target.row;
        const currentPromptMarker = this.promptMarkers[this.promptMarkers.length - 1];
        // the prompt marker can be pruned from scrollback; its line then
        // becomes -1. Fall back to the non-marker offset in that case.
        if (currentPromptMarker == null || currentPromptMarker.line === -1) {
            return (target.row - (cursorBufferRow - buffer.viewportY)) * this.terminal.cols + target.col - buffer.cursorX;
        }
        const inputStartCol = this.promptInputStartCols.get(currentPromptMarker) ?? 0;
        const targetOffset = this.getCtrlClickInputOffset(targetBufferRow, target.col, currentPromptMarker.line, inputStartCol);
        const cursorOffset = this.getCtrlClickInputOffset(cursorBufferRow, buffer.cursorX, currentPromptMarker.line, inputStartCol);
        if (targetOffset == null || cursorOffset == null) {
            return null;
        }
        return targetOffset - cursorOffset;
    }

    getCtrlClickInputOffset(
        bufferRow: number,
        col: number,
        inputStartBufferRow: number,
        inputStartCol: number
    ): number | null {
        const rowDelta = bufferRow - inputStartBufferRow;
        if (rowDelta < 0 || (rowDelta == 0 && col < inputStartCol)) {
            return null;
        }
        return rowDelta * this.terminal.cols + col - inputStartCol;
    }

    getClickedTerminalCell(e: MouseEvent): { col: number; row: number } | null {
        const screenElem = this.getXTermScreenElement();
        if (screenElem == null || !this.isMouseEventInsideElement(e, screenElem)) {
            return null;
        }

        const core = (this.terminal as XTermWithCore)._core;
        const reportCoords = core?._mouseService?.getMouseReportCoords?.(e, screenElem);
        if (reportCoords != null) {
            return this.clampTerminalCell(reportCoords);
        }

        const rect = screenElem.getBoundingClientRect();
        const col = Math.floor(((e.clientX - rect.left) / rect.width) * this.terminal.cols);
        const row = Math.floor(((e.clientY - rect.top) / rect.height) * this.terminal.rows);
        return this.clampTerminalCell({ col, row });
    }

    getXTermScreenElement(): HTMLElement | null {
        const core = (this.terminal as XTermWithCore)._core;
        if (core?.screenElement instanceof HTMLElement) {
            return core.screenElement;
        }
        const screenElem = this.terminal.element?.querySelector(".xterm-screen");
        return screenElem instanceof HTMLElement ? screenElem : null;
    }

    isMouseEventInsideElement(e: MouseEvent, elem: HTMLElement): boolean {
        const rect = elem.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
            return false;
        }
        return e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
    }

    clampTerminalCell(cell: XTermMouseCoords): { col: number; row: number } {
        return {
            col: Math.max(0, Math.min(this.terminal.cols - 1, Math.floor(cell.col))),
            row: Math.max(0, Math.min(this.terminal.rows - 1, Math.floor(cell.row))),
        };
    }

    addFocusListener(focusFn: () => void) {
        this.terminal.textarea.addEventListener("focus", focusFn);
    }

    handleNewFileSubjectData(msg: WSFileEventData) {
        if (msg.fileop == "truncate") {
            this.terminal.clear();
            this.heldData = [];
        } else if (msg.fileop == "append") {
            const decodedData = base64ToArray(msg.data64);
            if (this.loaded) {
                this.doTerminalWrite(decodedData, null);
            } else {
                this.heldData.push(decodedData);
            }
        } else {
            console.log("bad fileop for terminal", msg);
            return;
        }
    }

    doTerminalWrite(data: string | Uint8Array, setPtyOffset?: number): Promise<void> {
        if (isDev() && this.loaded) {
            const dataStr = data instanceof Uint8Array ? new TextDecoder().decode(data) : data;
            this.recentWrites.push({ idx: this.recentWritesCounter++, ts: Date.now(), data: dataStr });
            if (this.recentWrites.length > 50) {
                this.recentWrites.shift();
            }
        }
        let resolve: () => void = null;
        const prtn = new Promise<void>((presolve, _) => {
            resolve = presolve;
        });
        this.terminal.write(data, () => {
            if (setPtyOffset != null) {
                this.ptyOffset = setPtyOffset;
            } else {
                this.ptyOffset += data.length;
                this.dataBytesProcessed += data.length;
            }
            this.lastUpdated = Date.now();
            resolve();
        });
        return prtn;
    }

    async loadInitialTerminalData(): Promise<void> {
        const startTs = Date.now();
        const zoneId = this.getZoneId();
        const { data: cacheData, fileInfo: cacheFile } = await fetchWaveFile(zoneId, TermCacheFileName);
        let ptyOffset = 0;
        if (cacheFile != null) {
            ptyOffset = cacheFile.meta["ptyoffset"] ?? 0;
            if (cacheData.byteLength > 0) {
                const curTermSize: TermSize = { rows: this.terminal.rows, cols: this.terminal.cols };
                const fileTermSize: TermSize = cacheFile.meta["termsize"];
                let didResize = false;
                if (
                    fileTermSize != null &&
                    (fileTermSize.rows != curTermSize.rows || fileTermSize.cols != curTermSize.cols)
                ) {
                    console.log("terminal restore size mismatch, temp resize", fileTermSize, curTermSize);
                    this.terminal.resize(fileTermSize.cols, fileTermSize.rows);
                    didResize = true;
                }
                this.doTerminalWrite(cacheData, ptyOffset);
                if (didResize) {
                    this.terminal.resize(curTermSize.cols, curTermSize.rows);
                }
            }
        }
        const { data: mainData, fileInfo: mainFile } = await fetchWaveFile(zoneId, TermFileName, ptyOffset);
        console.log(
            `terminal loaded cachefile:${cacheData?.byteLength ?? 0} main:${mainData?.byteLength ?? 0} bytes, ${Date.now() - startTs}ms`
        );
        if (mainFile != null) {
            await this.doTerminalWrite(mainData, null);
        }
    }

    async resyncController(reason: string) {
        dlog("resync controller", this.blockId, reason);
        const rtOpts: RuntimeOpts = { termsize: { rows: this.terminal.rows, cols: this.terminal.cols } };
        try {
            await RpcApi.ControllerResyncCommand(TabRpcClient, {
                tabid: this.tabId,
                blockid: this.blockId,
                rtopts: rtOpts,
            });
        } catch (e) {
            console.log(`error controller resync (${reason})`, this.blockId, e);
        }
    }

    handleResize() {
        const oldRows = this.terminal.rows;
        const oldCols = this.terminal.cols;
        this.fitAddon.fit();
        if (oldRows !== this.terminal.rows || oldCols !== this.terminal.cols) {
            const termSize: TermSize = { rows: this.terminal.rows, cols: this.terminal.cols };
            console.log(
                "[termwrap] resize",
                `${oldRows}x${oldCols}`,
                "->",
                `${this.terminal.rows}x${this.terminal.cols}`
            );
            RpcApi.ControllerInputCommand(TabRpcClient, { blockid: this.blockId, termsize: termSize });
        }
        dlog("resize", `${this.terminal.rows}x${this.terminal.cols}`, `${oldRows}x${oldCols}`, this.hasResized);
        if (!this.hasResized) {
            this.hasResized = true;
            this.resyncController("initial resize");
        }
    }

    processAndCacheData() {
        if (this.dataBytesProcessed < MinDataProcessedForCache) {
            return;
        }
        const serializedOutput = this.serializeAddon.serialize();
        const termSize: TermSize = { rows: this.terminal.rows, cols: this.terminal.cols };
        console.log("idle timeout term", this.dataBytesProcessed, serializedOutput.length, termSize);
        fireAndForget(() =>
            services.BlockService.SaveTerminalState(this.blockId, serializedOutput, "full", this.ptyOffset, termSize)
        );
        this.dataBytesProcessed = 0;
    }

    runProcessIdleTimeout() {
        setTimeout(() => {
            window.requestIdleCallback(() => {
                this.processAndCacheData();
                this.runProcessIdleTimeout();
            });
        }, 5000);
    }

    async pasteHandler(e?: ClipboardEvent): Promise<void> {
        this.pasteActive = true;
        e?.preventDefault();
        e?.stopPropagation();

        try {
            const clipboardData = await extractAllClipboardData(e);
            let firstImage = true;
            for (const data of clipboardData) {
                if (data.image && SupportsImageInput) {
                    if (!firstImage) {
                        await new Promise((r) => setTimeout(r, 150));
                    }
                    const tempPath = await createTempFileFromBlob(data.image);
                    this.terminal.paste(tempPath + " ");
                    firstImage = false;
                }
                if (data.text) {
                    this.terminal.paste(data.text);
                }
            }
        } catch (err) {
            console.error("Paste error:", err);
        } finally {
            setTimeout(() => {
                this.pasteActive = false;
            }, 30);
        }
    }

    getScrollbackContent(): string {
        if (!this.terminal) {
            return "";
        }
        const buffer = this.terminal.buffer.active;
        const lines = bufferLinesToText(buffer, 0, buffer.length);
        return lines.join("\n");
    }
}
