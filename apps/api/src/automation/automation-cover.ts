import sharp from 'sharp';

function xml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);
}

export async function renderAutomationCover(title: string) {
  const chars = Array.from(title.trim()).slice(0, 80);
  const lines = Array.from({ length: Math.ceil(chars.length / 16) }, (_, i) => chars.slice(i * 16, (i + 1) * 16).join(''));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">
    <rect width="1200" height="800" fill="#142333"/><rect x="72" y="90" width="72" height="10" fill="#71d7bd"/>
    <g fill="#ffffff" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" font-size="56" font-weight="bold">
      ${lines.map((line, i) => `<text x="72" y="${220 + i * 94}">${xml(line)}</text>`).join('')}
    </g></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
