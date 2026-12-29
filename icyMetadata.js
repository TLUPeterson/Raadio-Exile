// Radio servers can mix the current title into the audio: after every `interval`
// audio bytes comes one length byte (in units of 16) and that much text.
const { Transform } = require('stream');

const MAX_TITLE_LENGTH = 200;

function decodeText(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (_) {
    return buffer.toString('latin1');
  }
}

// Passes the audio through without the titles and reports each title text.
class IcyMetadataStream extends Transform {
  constructor(interval, onMetadata) {
    super();
    this.interval = interval;
    this.onMetadata = onMetadata;
    this.audioLeft = interval;
    this.metadataLeft = 0;
    this.chunks = [];
  }

  _transform(chunk, _encoding, callback) {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.audioLeft > 0) {
        const audio = chunk.subarray(offset, offset + this.audioLeft);
        this.push(audio);
        this.audioLeft -= audio.length;
        offset += audio.length;
      } else if (this.metadataLeft === 0) {
        this.metadataLeft = chunk[offset] * 16;
        offset += 1;
        if (this.metadataLeft === 0) this.audioLeft = this.interval;
      } else {
        const part = chunk.subarray(offset, offset + this.metadataLeft);
        this.chunks.push(part);
        this.metadataLeft -= part.length;
        offset += part.length;
        if (this.metadataLeft === 0) {
          const text = decodeText(Buffer.concat(this.chunks)).replace(/\0+$/, '');
          this.chunks = [];
          this.audioLeft = this.interval;
          this.onMetadata(text);
        }
      }
    }
    callback();
  }
}

// Returns a readable title, or null when the station sends nothing useful.
function parseTitle(metadata, stationName = '') {
  let title = String(metadata).match(/StreamTitle='([\s\S]*?)'(?:;|$)/)?.[1] || '';

  // iHeart stations: Artist - text="Song" song_spot="M" ... (M = music)
  const iheart = title.match(/^(.*?)\s*-?\s*text="(.*?)"\s+song_spot="(.)"/);
  if (iheart) {
    if (iheart[3] !== 'M') return null;
    title = [iheart[1], iheart[2]].filter(Boolean).join(' - ');
  }

  title = title.replace(/\s+/g, ' ').replace(/^[\s-]+|[\s-]+$/g, '');
  if (!/[\p{L}\p{N}]/u.test(title) || /^https?:\/\//i.test(title)) return null;
  if (title.toLowerCase() === stationName.trim().toLowerCase()) return null;
  return title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1)}…` : title;
}

module.exports = { IcyMetadataStream, parseTitle };
