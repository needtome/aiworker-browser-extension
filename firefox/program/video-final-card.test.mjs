import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFinalCardWebsiteOverlay } from './video-final-card.mjs';

test('final-card website overlay uses the Cyrillic-capable display font and preserves RU, EN and UK text', () => {
  for (const text of ['Магазин для ведмедиків', 'BigMishki.com.ua', 'Крамниця великих ведмедиків']) {
    const html = buildFinalCardWebsiteOverlay({ text, width: 1080, height: 1920 });
    for (const word of text.split(' ')) assert.ok(html.includes(word));
    assert.match(html, /font-family:'Noto Sans'/);
    assert.match(html, /linear-gradient\(transparent,rgba\(4,12,20,.82\)\)/);
    assert.match(html, /id="pdx-title"/);
  }
});

test('final-card website overlay escapes markup and accepts explicit font, size, color and bottom offset', () => {
  const html = buildFinalCardWebsiteOverlay({ text: '<script>alert(1)</script>', width: 1920, height: 1080, fontFamily: 'Manrope', size: 52, color: '#ffcc00', bottomOffset: 12 });
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /font-family:'Manrope'/);
  assert.match(html, /color:#ffcc00/);
  assert.equal(buildFinalCardWebsiteOverlay({ text: '  ', width: 1080, height: 1920 }), '');
});
