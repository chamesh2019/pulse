class AudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const opts = (options && options.processorOptions) || {};
        this._frameSize = Math.max(128, Math.round(opts.frameSize || opts.bufferSize || 960));
        this._buffer = new Float32Array(this._frameSize);
        this._samplesWritten = 0;
    }

    process(inputs, _outputs, _parameters) {
        const input = inputs[0];
        if (input && input.length > 0) {
            const inputChannel = input[0];
            if (inputChannel) {
                for (let i = 0; i < inputChannel.length; i++) {
                    this._buffer[this._samplesWritten++] = inputChannel[i];

                    if (this._samplesWritten >= this._frameSize) {
                        const out = new Float32Array(this._frameSize);
                        out.set(this._buffer);
                        this.port.postMessage(out.buffer, [out.buffer]);
                        this._samplesWritten = 0;
                    }
                }
            }
        }

        return true;
    }
}

registerProcessor('audio-processor', AudioProcessor);
