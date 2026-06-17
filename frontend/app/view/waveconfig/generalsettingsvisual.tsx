// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0
import { TabRpcClient } from "@/app/store/wshrpcutil";
import { globalStore } from "@/app/store/global";
import type { WaveConfigViewModel } from "@/app/view/waveconfig/waveconfig-model";
import { useWaveEnv } from "@/app/waveenv/waveenv";
import { isWindows } from "@/util/platformutil";
import { fireAndForget } from "@/util/util";
import { useAtomValue } from "jotai";
import type { WaveConfigEnv } from "./waveconfigenv";

function SettingsToggle({
    checked,
    label,
    description,
    onChange,
}: {
    checked: boolean;
    label: string;
    description: string;
    onChange: (checked: boolean) => void;
}) {
    return (
        <label className="flex items-start gap-3 p-4 border-b border-border cursor-pointer hover:bg-hoverbg transition-colors">
            <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange(e.target.checked)}
                className="mt-1 cursor-pointer"
            />
            <div className="min-w-0">
                <div className="text-sm font-medium text-primary">{label}</div>
                <div className="text-xs text-secondary mt-1 leading-relaxed">{description}</div>
            </div>
        </label>
    );
}

function GeneralSettingsVisual({ model }: { model: WaveConfigViewModel }) {
    const env = useWaveEnv<WaveConfigEnv>();
    const fullConfig = useAtomValue(env.atoms.fullConfigAtom);
    const isWin = isWindows();
    const sendAltShortcutsToTerminal = fullConfig?.settings?.["app:altnumbertoterminal"] ?? false;
    const ctrlClickMovesCursor = fullConfig?.settings?.["term:ctrlclickmovescursor"] ?? false;

    // Issue 12: surface RPC failures to the user instead of silently
    // reloading the file. Issue 13: reload the active file via the
    // model rather than positional model.getConfigFiles()[0]. Issue 10:
    // hide the Windows-only toggle on macOS/Linux so users don't
    // persist a no-op setting.
    const setSetting = async (key: string, enabled: boolean) => {
        try {
            await env.rpc.SetConfigCommand(TabRpcClient, { [key]: enabled });
            model.reloadCurrent();
        } catch (err) {
            // Show the error in the model's error surface; the toggle's
            // onChange will not visually commit and the user sees the
            // reason instead of a silent revert.
            const message = err instanceof Error ? err.message : String(err);
            globalStore.set(model.errorMessageAtom, `Failed to set ${key}: ${message}`);
        }
    };

    return (
        <div className="h-full overflow-auto">
            {isWin && (
                <SettingsToggle
                    checked={sendAltShortcutsToTerminal}
                    label="Send Alt shortcuts to terminal"
                    description="Send Alt+0 through Alt+9 and Alt+Q through Alt+P to the focused terminal instead of Wave app shortcuts. Windows only — the keymodel short-circuits this on macOS/Linux regardless of the stored value."
                    onChange={(enabled) => setSetting("app:altnumbertoterminal", enabled)}
                />
            )}
            <SettingsToggle
                checked={ctrlClickMovesCursor}
                label="Ctrl-click moves terminal cursor"
                description="Send left and right arrow keys when Ctrl-clicking within the current terminal input row."
                onChange={(enabled) => setSetting("term:ctrlclickmovescursor", enabled)}
            />
        </div>
    );
}

export { GeneralSettingsVisual };
