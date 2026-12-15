// @ts-check

(() => {
  const defaultTint = { header: '#101721', body: '#080d14', itemA: '#0b1119', itemB: '#0d141d' };
  /** @type {Record<string, typeof defaultTint>} */
  const tints = {
    project: { header: '#101b28', body: '#080d14', itemA: '#0b121b', itemB: '#0d1621' },
    hints: { header: '#1c1810', body: '#0a0e14', itemA: '#12130f', itemB: '#17150e' },
    facts: { header: '#151525', body: '#090d15', itemA: '#10101c', itemB: '#141321' },
    intents: { header: '#0e1c19', body: '#080e13', itemA: '#0d1616', itemB: '#101b18' },
  };

  /** @param {string} text */
  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** @param {string} value */
  function highlightYamlScalar(value) {
    const escaped = escapeHtml(value);
    if (!value.trim()) return escaped;
    if (/^\s*#.*$/.test(value)) return `<span style="color:#6f7e93">${escaped}</span>`;
    if (/^\s*['"].*['"]\s*$/.test(value)) return `<span style="color:#42df86">${escaped}</span>`;
    if (/^\s*\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2})\s*$/.test(value)) return `<span style="color:#ffb82e">${escaped}</span>`;
    if (/^\s*(true|false|null|~)\s*$/i.test(value)) return `<span style="color:#ff6469">${escaped}</span>`;
    if (/^\s*-?\d+(\.\d+)?\s*$/.test(value)) return `<span style="color:#52d6ff">${escaped}</span>`;
    if (/^\s*(origin|goal|f\d+|i\d+)\s*$/i.test(value)) return `<span style="color:#a783ff">${escaped}</span>`;
    return `<span style="color:#d7e0ec">${escaped}</span>`;
  }

  /** @param {string} line */
  function highlightYamlLine(line) {
    if (/^\s*#/.test(line)) return `<span style="color:#64748b">${escapeHtml(line)}</span>`;

    const keyMatch = line.match(/^(\s*-\s+|\s*)([^:#\n][^:]*):(.*)$/);
    if (keyMatch) {
      const [, prefix, key, rest] = keyMatch;
      return `${escapeHtml(prefix)}<span style="color:#7dd3fc">${escapeHtml(key)}</span>:${highlightYamlScalar(rest)}`;
    }

    const listValueMatch = line.match(/^(\s*-\s+)(.*)$/);
    if (listValueMatch) {
      const [, prefix, rest] = listValueMatch;
      return `${escapeHtml(prefix)}${highlightYamlScalar(rest)}`;
    }

    return highlightYamlScalar(line);
  }

  /** @param {string} text */
  function highlightYaml(text) {
    let section = { ...defaultTint, body: 'transparent' };
    /** @type {string|undefined} */
    let itemColor;
    let alternate = false;

    return String(text ?? '').split('\n').map(line => {
      const header = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*$/);
      if (header) {
        section = tints[header[1]] || defaultTint;
        alternate = false;
      }

      // Indented lines and blank lines inherit the current top-level item's stripe.
      if (/^-\s+/.test(line)) {
        itemColor = alternate ? section.itemB : section.itemA;
        alternate = !alternate;
      } else if (/^\S/.test(line)) {
        itemColor = undefined;
      }

      const lineHtml = /^\s*$/.test(line) ? '&nbsp;' : highlightYamlLine(line);
      const background = header ? section.header : itemColor || section.body;
      const fontWeight = header ? '700' : '400';
      return `<div style="white-space:pre;padding:0 16px;background:${background};font-weight:${fontWeight};color:#d7e0ec">${lineHtml}</div>`;
    }).join('');
  }

  /** @param {string} text */
  function highlightTimeline(text) {
    const lines = String(text ?? '').split('\n');
    const stripes = ['#080d14', '#0d121a'];
    let blockIndex = -1;
    return lines.map((line) => {
      if (/^\[/.test(line)) blockIndex++;
      const bg = blockIndex < 0 ? stripes[0] : stripes[blockIndex % 2];
      const isBlank = /^\s*$/.test(line);
      return `<div style="white-space:pre;padding:0 16px;background:${bg};color:#d7e0ec">${isBlank ? '&nbsp;' : escapeHtml(line)}</div>`;
    }).join('');
  }

  Object.assign(window, { redtraceTextPreview: { highlightYaml, highlightTimeline } });
})();
