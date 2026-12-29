const test = require('node:test');
const assert = require('node:assert/strict');
const { IcyMetadataStream, parseTitle } = require('../icyMetadata');

function metadataBlock(text, encoding = 'utf8') {
  const body = Buffer.from(text, encoding);
  const blocks = Math.ceil(body.length / 16);
  return Buffer.concat([Buffer.from([blocks]), body, Buffer.alloc(blocks * 16 - body.length)]);
}

async function run(input, interval, chunkSize) {
  const titles = [];
  const audio = [];
  const stream = new IcyMetadataStream(interval, (text) => titles.push(text));
  stream.on('data', (chunk) => audio.push(chunk));
  for (let i = 0; i < input.length; i += chunkSize) stream.write(input.subarray(i, i + chunkSize));
  stream.end();
  await new Promise((resolve) => stream.on('end', resolve));
  return { titles, audio: Buffer.concat(audio) };
}

test('removes titles from the audio whatever the chunk size', async () => {
  const audio = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 251));
  const input = Buffer.concat([
    audio.subarray(0, 100), metadataBlock("StreamTitle='Ivi Rausi - Öölaul';"),
    audio.subarray(100, 200), Buffer.from([0]),
    audio.subarray(200, 300), metadataBlock("StreamTitle='B';"),
  ]);
  for (const chunkSize of [1, 7, 100, 101, input.length]) {
    const result = await run(input, 100, chunkSize);
    assert.deepEqual(result.audio, audio);
    assert.deepEqual(result.titles, ["StreamTitle='Ivi Rausi - Öölaul';", "StreamTitle='B';"]);
  }
});

test('reads titles that are not UTF-8', async () => {
  const input = Buffer.concat([Buffer.alloc(10), metadataBlock("StreamTitle='Tõnis Mägi';", 'latin1')]);
  assert.deepEqual((await run(input, 10, 5)).titles, ["StreamTitle='Tõnis Mägi';"]);
});

test('parses the title formats stations use', () => {
  assert.equal(parseTitle("StreamTitle='MILEY - Bass Persuades';"), 'MILEY - Bass Persuades');
  assert.equal(parseTitle("StreamTitle='R.E.M. - It's The End';StreamUrl='http://x';"), "R.E.M. - It's The End");
  assert.equal(parseTitle('StreamTitle=\'Live - text="Lightning Crashes" song_spot="M" length="00:05:22"\';'), 'Live - Lightning Crashes');
  assert.equal(parseTitle("StreamTitle='Temptations - Someday ';StreamUrl='';"), 'Temptations - Someday');
});

test('ignores empty, advert and useless titles', () => {
  assert.equal(parseTitle("StreamTitle='';"), null);
  assert.equal(parseTitle("StreamTitle=' - ';"), null);
  assert.equal(parseTitle("StreamTitle='Rock FM';", 'Rock FM'), null);
  assert.equal(parseTitle("StreamTitle='https://example.com';"), null);
  assert.equal(parseTitle('StreamTitle=\'Ad - text="Spot" song_spot="T" length="00:00:30"\';'), null);
  assert.equal(parseTitle(`StreamTitle='${'a'.repeat(500)}';`).length, 200);
});
