import { Marked, type Token, type Tokens } from 'marked';

export interface RenderedEmail {
  html: string;
  text: string;
}

const ALLOWED_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function isAllowedEmailUrl(href: string): boolean {
  if (!href || /\s/.test(href)) return false;
  let url: URL;
  try { url = new URL(href); }
  catch { return false; }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return false;
  if (url.protocol === 'mailto:') return url.pathname.trim().length > 0;
  return url.hostname.length > 0;
}

function createEmailMarked(): Marked {
  const instance = new Marked({ async: false, gfm: true, breaks: true });
  instance.use({
    renderer: {
      html(token) {
        const escaped = escapeHtml(token.text);
        return 'block' in token && token.block ? `<p>${escaped}</p>\n` : escaped;
      },
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        if (!isAllowedEmailUrl(href)) return label;
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<a href="${escapeHtml(href)}"${titleAttr} rel="noreferrer noopener">${label}</a>`;
      },
      image({ href, text }) {
        if (!isAllowedEmailUrl(href) || href.startsWith('mailto:')) return escapeHtml(text);
        return false;
      },
    },
  });
  return instance;
}

const emailMarked = createEmailMarked();

function renderInlinePlainText(tokens: Token[]): string {
  let out = '';
  for (const token of tokens) {
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        out += t.tokens ? renderInlinePlainText(t.tokens) : t.text;
        break;
      }
      case 'escape':
      case 'codespan':
      case 'html':
      case 'tag':
        out += (token as Tokens.Text).text;
        break;
      case 'br':
        out += '\n';
        break;
      case 'strong':
      case 'em':
      case 'del':
        out += renderInlinePlainText((token as Tokens.Strong).tokens);
        break;
      case 'link': {
        const link = token as Tokens.Link;
        const label = renderInlinePlainText(link.tokens);
        const mailtoTarget = link.href.startsWith('mailto:') ? link.href.slice('mailto:'.length) : null;
        if (!isAllowedEmailUrl(link.href) || label === link.href || (mailtoTarget !== null && label === mailtoTarget)) {
          out += label;
        } else {
          out += `${label} (${link.href})`;
        }
        break;
      }
      case 'image': {
        const img = token as Tokens.Image;
        if (!isAllowedEmailUrl(img.href) || img.href.startsWith('mailto:')) {
          out += img.text;
        } else {
          out += img.text ? `${img.text} (${img.href})` : img.href;
        }
        break;
      }
      default:
        out += token.raw;
        break;
    }
  }
  return out;
}

function renderListItemPlainText(item: Tokens.ListItem, prefix: string): string {
  const indent = ' '.repeat(prefix.length);
  const body = renderBlocksPlainText(item.tokens);
  const lines = body.split('\n');
  return lines.map((line, index) => (index === 0 ? `${prefix}${line}` : line ? `${indent}${line}` : '')).join('\n');
}

function renderBlocksPlainText(tokens: Token[]): string {
  const blocks: string[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'space':
      case 'def':
        break;
      case 'paragraph':
      case 'heading':
        blocks.push(renderInlinePlainText((token as Tokens.Paragraph | Tokens.Heading).tokens));
        break;
      case 'text': {
        const t = token as Tokens.Text;
        blocks.push(t.tokens ? renderInlinePlainText(t.tokens) : t.text);
        break;
      }
      case 'blockquote': {
        const inner = renderBlocksPlainText((token as Tokens.Blockquote).tokens);
        blocks.push(inner.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n'));
        break;
      }
      case 'list': {
        const list = token as Tokens.List;
        const start = typeof list.start === 'number' ? list.start : 1;
        const items = list.items.map((item, index) => {
          const prefix = list.ordered ? `${start + index}. ` : '- ';
          return renderListItemPlainText(item, prefix);
        });
        blocks.push(items.join('\n'));
        break;
      }
      case 'code':
        blocks.push((token as Tokens.Code).text);
        break;
      case 'hr':
        blocks.push('---');
        break;
      case 'html':
        blocks.push((token as Tokens.HTML).text.trimEnd());
        break;
      case 'table': {
        const table = token as Tokens.Table;
        const header = table.header.map(cell => renderInlinePlainText(cell.tokens)).join(' | ');
        const rows = table.rows.map(row => row.map(cell => renderInlinePlainText(cell.tokens)).join(' | '));
        blocks.push([header, ...rows].join('\n'));
        break;
      }
      default:
        blocks.push(token.raw.trimEnd());
        break;
    }
  }
  return blocks.filter(Boolean).join('\n\n');
}

/** Validates that every Markdown link and image URL in an email body uses an allowed scheme. */
export function validateEmailMarkdown(markdown: string, setting: string): void {
  const tokens = emailMarked.lexer(markdown);
  emailMarked.walkTokens(tokens, token => {
    if (token.type === 'link') {
      const link = token as Tokens.Link;
      if (!isAllowedEmailUrl(link.href)) {
        throw new Error(`${setting} contains an unsupported link URL: ${link.href}`);
      }
    } else if (token.type === 'image') {
      const img = token as Tokens.Image;
      if (!isAllowedEmailUrl(img.href) || img.href.startsWith('mailto:')) {
        throw new Error(`${setting} contains an unsupported image URL: ${img.href}`);
      }
    }
  });
}

/** Renders a Markdown email body into sanitized HTML and a plain-text fallback. */
export function renderEmailMarkdown(markdown: string): RenderedEmail {
  const tokens = emailMarked.lexer(markdown);
  const bodyHtml = emailMarked.parser(tokens).trim();
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><body style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111;max-width:40rem">${bodyHtml}</body></html>`;
  const text = renderBlocksPlainText(tokens);
  return { html, text };
}
