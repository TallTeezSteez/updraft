// Renders the simple Markdown that Updraft writes (headings, paragraphs, lists, rules) as DOM nodes.
// Built from text nodes only, so nothing in a file can become HTML.
// Explicit .js imports elsewhere: this runs as a browser ES module.

/** Adds text with **bold** and _italic_ spans. */
function appendInline(parent: HTMLElement, text: string): void {
  for (const part of text.split(/(\*\*[^*]+\*\*|_[^_]+_)/)) {
    if (!part) continue;
    const bold = /^\*\*(.+)\*\*$/.exec(part);
    const italic = /^_(.+)_$/.exec(part);
    const el = bold ? document.createElement('strong') : italic ? document.createElement('em') : null;
    if (el) {
      el.textContent = (bold ?? italic)![1];
      parent.append(el);
    } else parent.append(part);
  }
}

export function renderMarkdown(markdown: string): DocumentFragment {
  const doc = document.createDocumentFragment();
  let list: HTMLUListElement | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^(#{1,3}) (.*)$/.exec(line);
    const item = /^- (\[ \] )?(.*)$/.exec(line);
    if (!item) list = null;
    if (heading) {
      const h = document.createElement(heading[1].length === 1 ? 'h2' : 'h3');
      appendInline(h, heading[2]);
      doc.append(h);
    } else if (item) {
      if (!list) doc.append((list = document.createElement('ul')));
      const li = document.createElement('li');
      if (item[1]) {
        li.className = 'task';
        li.append('☐ ');
      }
      appendInline(li, item[2]);
      list.append(li);
    } else if (/^---+$/.test(line)) {
      doc.append(document.createElement('hr'));
    } else if (line.trim()) {
      const p = document.createElement('p');
      appendInline(p, line);
      doc.append(p);
    }
  }
  return doc;
}

/** A centred "nothing here" card. */
export function emptyCard(title: string, text: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'card empty';
  const strong = document.createElement('strong');
  strong.textContent = title;
  box.append(strong, text);
  return box;
}
