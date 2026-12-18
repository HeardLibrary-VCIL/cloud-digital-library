import { DOMParser, type Document, type Element } from '@xmldom/xmldom';

/**
 * Minimal XML helpers: a deterministic writer and an XXE-safe reader.
 *
 * Reading rejects any document type declaration before parsing. That closes external
 * entities (XXE), parameter entities and entity-expansion bombs at once; MODS never needs a
 * DTD. xmldom itself performs no network or file access.
 */

export interface XmlNode {
  readonly name: string;
  /** Attributes in output order; `undefined` values are omitted. */
  readonly attrs?: readonly (readonly [string, string | undefined])[];
  readonly children?: readonly XmlNode[];
  readonly text?: string;
}

/**
 * Whether XML 1.0 can carry the string at all: no C0 controls other than tab, LF and CR, no
 * U+FFFE/U+FFFF and no lone surrogates.
 */
export function isXmlSafe(value: string): boolean {
  if (!value.isWellFormed()) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
    if (code === 0xfffe || code === 0xffff) return false;
  }
  return true;
}

/** Default cap on the size of a document the reader accepts (characters). */
export const MAX_XML_LENGTH = 10 * 1024 * 1024;

export function escapeText(value: string): string {
  // `\r` would be normalized to `\n` by any reader, so it travels as a character reference.
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;');
}

export function escapeAttr(value: string): string {
  // Readers normalize tab and line breaks in attribute values to spaces; references survive.
  return escapeText(value).replace(/"/g, '&quot;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;');
}

function renderAttrs(node: XmlNode): string {
  return (node.attrs ?? [])
    .filter((attr): attr is readonly [string, string] => attr[1] !== undefined)
    .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
    .join('');
}

/** Renders a node tree with two-space indentation. Text-only elements stay on one line. */
export function renderXml(node: XmlNode, depth = 0): string {
  const indent = '  '.repeat(depth);
  const open = `${indent}<${node.name}${renderAttrs(node)}`;
  const children = node.children ?? [];
  if (children.length > 0) {
    const inner = children.map((child) => renderXml(child, depth + 1)).join('');
    return `${open}>\n${inner}${indent}</${node.name}>\n`;
  }
  if (node.text !== undefined && node.text !== '') {
    return `${open}>${escapeText(node.text)}</${node.name}>\n`;
  }
  return `${open}/>\n`;
}

export class XmlSecurityError extends Error {
  override readonly name = 'XmlSecurityError';
}

export class XmlSyntaxError extends Error {
  override readonly name = 'XmlSyntaxError';
}

export interface ReadXmlOptions {
  readonly maxLength?: number;
}

/**
 * Parses an XML string into a DOM document.
 * @throws {XmlSecurityError} for a DOCTYPE/ENTITY declaration or an oversized document
 * @throws {XmlSyntaxError} for anything that is not well-formed XML
 */
export function readXml(source: string, options: ReadXmlOptions = {}): Document {
  const maxLength = options.maxLength ?? MAX_XML_LENGTH;
  if (source.length > maxLength) {
    throw new XmlSecurityError(`document is larger than ${maxLength} characters`);
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) {
    throw new XmlSecurityError('document type declarations are not allowed');
  }
  const problems: string[] = [];
  const parser = new DOMParser({
    // XML 1.0 §2.11 only; xmldom's default also rewrites U+0085 and U+2028 (XML 1.1).
    normalizeLineEndings: (text) => text.replace(/\r\n?/g, '\n'),
    onError: (level, message) => {
      if (level !== 'warning') problems.push(message);
    },
  });
  let document: Document;
  try {
    document = parser.parseFromString(source, 'text/xml');
  } catch (error) {
    throw new XmlSyntaxError(error instanceof Error ? error.message : String(error));
  }
  if (problems.length > 0) throw new XmlSyntaxError(problems.join('; '));
  if (document.documentElement === null) throw new XmlSyntaxError('document has no root element');
  return document;
}

/** Element children of a node, in document order. */
export function childElements(element: Element): Element[] {
  const result: Element[] = [];
  for (let node = element.firstChild; node !== null; node = node.nextSibling) {
    if (node.nodeType === node.ELEMENT_NODE) result.push(node as Element);
  }
  return result;
}
