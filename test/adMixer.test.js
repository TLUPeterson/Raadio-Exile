const test = require('node:test');
const assert = require('node:assert/strict');
const { AdMixer } = require('../adMixer');

const RATE = 48_000;
const tone = (seconds, value) => {
  const audio = Buffer.alloc(Math.round(seconds * RATE) * 4);
  for (let i = 0; i < audio.length; i += 2) audio.writeInt16LE(value, i);
  return audio;
};

function start(quietVolume = 0.08) {
  const mixer = new AdMixer(quietVolume);
  const chunks = [];
  mixer.on('data', (chunk) => chunks.push(chunk));
  const finish = () => new Promise((resolve) => {
    mixer.on('end', () => resolve(Buffer.concat(chunks)));
    mixer.end();
  });
  return { mixer, finish };
}
const at = (audio, seconds) => audio.readInt16LE(Math.round(seconds * RATE) * 4);

test('leaves the radio untouched without an ad, whatever the chunk size', async () => {
  const audio = Buffer.from(Array.from({ length: 400 }, (_, i) => i % 251));
  for (const size of [1, 3, 7, 400]) {
    const { mixer, finish } = start();
    for (let i = 0; i < audio.length; i += size) mixer.write(audio.subarray(i, i + size));
    assert.deepEqual(await finish(), audio);
  }
});

test('lowers the radio to 8%, plays the ad over it and raises it again', async () => {
  for (const size of [4801, 65_536]) {
    const { mixer, finish } = start();
    let ended = 0;
    assert.equal(mixer.playAd(tone(2, 5000), () => { ended += 1; }), true);
    const radio = tone(6, 10_000);
    for (let i = 0; i < radio.length; i += size) mixer.write(radio.subarray(i, i + size));
    const out = await finish();
    assert.equal(out.length, radio.length);
    assert.ok(Math.abs(at(out, 0.5) - 5400) < 5, 'halfway down');
    assert.equal(at(out, 2), 5800); // 8% of 10000 + the ad
    assert.ok(Math.abs(at(out, 3.75) - 5400) < 5, 'halfway up');
    assert.equal(at(out, 5), 10_000);
    assert.equal(ended, 1);
  }
});

test('limits loud moments instead of wrapping them into noise', async () => {
  const { mixer, finish } = start(0.5);
  mixer.playAd(tone(1, 30_000));
  mixer.write(tone(2, 30_000));
  assert.equal(at(await finish(), 1.5), 32_767);
});

test('plays one ad at a time and none on a closed station', async () => {
  const { mixer, finish } = start();
  assert.equal(mixer.playAd(Buffer.alloc(0)), false);
  assert.equal(mixer.playAd(tone(0.1, 1)), true);
  assert.equal(mixer.playAd(tone(0.1, 1)), false);
  mixer.write(tone(2, 1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mixer.playAd(tone(0.1, 1)), true);
  await finish();
  mixer.destroy();
  mixer.ad = null;
  assert.equal(mixer.playAd(tone(0.1, 1)), false);
});
