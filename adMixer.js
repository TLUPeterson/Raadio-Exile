// Lowers the radio, plays an ad on top of it and raises the radio again.
// Audio is raw 16-bit stereo at 48 kHz, so one frame is 4 bytes.
const { Transform } = require('stream');

const SAMPLE_RATE = 48_000;
const FRAME_BYTES = 4;
const FADE_DOWN_SECONDS = 1;
const FADE_UP_SECONDS = 1.5;

const limit = (sample) => Math.max(-32_768, Math.min(32_767, Math.round(sample)));

class AdMixer extends Transform {
  constructor(quietVolume) {
    super();
    this.quietVolume = quietVolume;
    this.volume = 1;
    this.ad = null;
    this.adOffset = 0;
    this.onAdEnd = null;
    this.rest = Buffer.alloc(0);
  }

  // Returns false when an ad is already playing or the station has ended.
  playAd(ad, onEnd = () => {}) {
    if (this.ad || this.destroyed || this.writableEnded || ad.length < FRAME_BYTES) return false;
    this.ad = ad;
    this.adOffset = 0;
    this.onAdEnd = onEnd;
    return true;
  }

  _transform(chunk, _encoding, callback) {
    const input = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const usable = input.length - (input.length % FRAME_BYTES);
    this.rest = Buffer.from(input.subarray(usable));
    if (!usable) return callback();

    const audio = input.subarray(0, usable);
    return callback(null, this.ad || this.volume < 1 ? this._mix(audio) : audio);
  }

  _mix(audio) {
    const output = Buffer.allocUnsafe(audio.length);
    const range = 1 - this.quietVolume;
    const down = range / (FADE_DOWN_SECONDS * SAMPLE_RATE);
    const up = range / (FADE_UP_SECONDS * SAMPLE_RATE);

    for (let i = 0; i < audio.length; i += FRAME_BYTES) {
      this.volume = this.ad
        ? Math.max(this.quietVolume, this.volume - down)
        : Math.min(1, this.volume + up);
      let left = audio.readInt16LE(i) * this.volume;
      let right = audio.readInt16LE(i + 2) * this.volume;

      // The ad starts once the radio is quiet.
      if (this.ad && this.volume === this.quietVolume) {
        left += this.ad.readInt16LE(this.adOffset);
        right += this.ad.readInt16LE(this.adOffset + 2);
        this.adOffset += FRAME_BYTES;
        if (this.adOffset + FRAME_BYTES > this.ad.length) {
          this.ad = null;
          this.onAdEnd();
        }
      }
      output.writeInt16LE(limit(left), i);
      output.writeInt16LE(limit(right), i + 2);
    }
    return output;
  }
}

module.exports = { AdMixer };
