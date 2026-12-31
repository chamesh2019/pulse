import { useCallback, useEffect, useState } from 'react';

export interface AudioDeviceOption {
    deviceId: string;
    label: string;
}

const INPUT_STORAGE_KEY = 'pulse:audioInputId';
const OUTPUT_STORAGE_KEY = 'pulse:audioOutputId';

function readStoredDeviceId(key: string): string {
    if (typeof window === 'undefined') return '';
    try {
        return localStorage.getItem(key) ?? '';
    } catch {
        return '';
    }
}

function detectOutputSelectionSupport(): boolean {
    if (typeof window === 'undefined') return false;
    const AudioContextCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextCtor) return false;
    return typeof (AudioContextCtor.prototype as { setSinkId?: unknown }).setSinkId === 'function';
}

export function useAudioDevices() {
    const [inputs, setInputs] = useState<AudioDeviceOption[]>([]);
    const [outputs, setOutputs] = useState<AudioDeviceOption[]>([]);
    const [selectedInputId, setSelectedInputIdState] = useState<string>(() =>
        readStoredDeviceId(INPUT_STORAGE_KEY)
    );
    const [selectedOutputId, setSelectedOutputIdState] = useState<string>(() =>
        readStoredDeviceId(OUTPUT_STORAGE_KEY)
    );
    const [supportsOutputSelection] = useState<boolean>(() => detectOutputSelectionSupport());

    const refreshDevices = useCallback(async () => {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
            return;
        }
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            const nextInputs: AudioDeviceOption[] = [];
            const nextOutputs: AudioDeviceOption[] = [];
            let inCount = 0;
            let outCount = 0;

            for (const d of devices) {
                if (!d.deviceId) continue;
                if (d.kind === 'audioinput') {
                    inCount += 1;
                    nextInputs.push({
                        deviceId: d.deviceId,
                        label: d.label || `Microphone ${inCount}`,
                    });
                } else if (d.kind === 'audiooutput') {
                    outCount += 1;
                    nextOutputs.push({
                        deviceId: d.deviceId,
                        label: d.label || `Speaker ${outCount}`,
                    });
                }
            }

            setInputs(nextInputs);
            setOutputs(nextOutputs);
        } catch {
            // Ignore enumeration errors (e.g., restricted environments)
        }
    }, []);

    useEffect(() => {
        const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
        if (!mediaDevices) return;

        let cancelled = false;
        const load = () => {
            if (!cancelled) {
                void refreshDevices();
            }
        };

        // Defer initial call into a microtask so state updates never run synchronously in effect body
        queueMicrotask(load);

        if (typeof mediaDevices.addEventListener === 'function') {
            mediaDevices.addEventListener('devicechange', load);
            return () => {
                cancelled = true;
                mediaDevices.removeEventListener('devicechange', load);
            };
        }

        return () => {
            cancelled = true;
        };
    }, [refreshDevices]);

    const selectInputDevice = useCallback((deviceId: string) => {
        setSelectedInputIdState(deviceId);
        try {
            if (deviceId) {
                localStorage.setItem(INPUT_STORAGE_KEY, deviceId);
            } else {
                localStorage.removeItem(INPUT_STORAGE_KEY);
            }
        } catch {
            // Ignore storage errors
        }
    }, []);

    const selectOutputDevice = useCallback((deviceId: string) => {
        setSelectedOutputIdState(deviceId);
        try {
            if (deviceId) {
                localStorage.setItem(OUTPUT_STORAGE_KEY, deviceId);
            } else {
                localStorage.removeItem(OUTPUT_STORAGE_KEY);
            }
        } catch {
            // Ignore storage errors
        }
    }, []);

    return {
        inputs,
        outputs,
        selectedInputId,
        selectedOutputId,
        supportsOutputSelection,
        selectInputDevice,
        selectOutputDevice,
        refreshDevices,
    };
}
