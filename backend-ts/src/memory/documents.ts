import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export class DocumentParseError extends Error {}

export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const DOCX_XML_MAX_BYTES = 50 * 1024 * 1024;
const SUPPORTED: Record<string, string> = {
  '.md': 'markdown', '.markdown': 'markdown', '.txt': 'text', '.docx': 'docx',
};

export function normalizeFilename(filename: string): string {
  const normalized = filename.replace(/\\/g, '/');
  const name = basename(normalized).trim();
  if (!name || name === '.' || name === '..') throw new DocumentParseError('filename 必须是有效文件名');
  return name;
}

export function detectFormat(filename: string): string {
  const match = /\.([^.]+)$/.exec(filename);
  const suffix = match ? `.${match[1]!.toLowerCase()}` : '';
  const fmt = SUPPORTED[suffix];
  if (!fmt) throw new DocumentParseError('只支持 .md/.markdown/.txt/.docx；PDF 尚未接入');
  return fmt;
}

export function documentDigest(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function decodeBase64Document(contentBase64: string, filename: string): { raw: Buffer; name: string; fmt: string } {
  const name = normalizeFilename(filename);
  const fmt = detectFormat(name);
  const text = contentBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new DocumentParseError('content_base64 不是合法 base64');
  }
  const raw = Buffer.from(text, 'base64');
  if (raw.length === 0) throw new DocumentParseError('文档内容为空');
  if (raw.length > DOCUMENT_MAX_BYTES) throw new DocumentParseError('文档超过 10MB 上限');
  return { raw, name, fmt };
}

function decodeUtf8(raw: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new DocumentParseError('文本文件必须是 UTF-8 编码');
  }
}

function extractMarkdown(raw: Buffer): string {
  let text = decodeUtf8(raw);
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4);
    if (end !== -1) text = text.slice(end + 4);
  }
  text = text.replace(/```[^\n]*\n/g, '').replace(/```/g, '');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  text = text.replace(/^\s*[-*+]\s+/gm, '\n\n');
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/\*\*/g, '').replace(/__/g, '').replace(/`/g, '');
  text = text.replace(/(?<!\*)\*(?!\*)/g, '');
  return text;
}

function readZipEntry(raw: Buffer, target: string): Buffer {
  let eocd = -1;
  for (let i = raw.length - 22; i >= Math.max(0, raw.length - 65557); i -= 1) {
    if (raw.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocumentParseError('DOCX 不是合法 zip 包');
  const entries = raw.readUInt16LE(eocd + 10);
  let offset = raw.readUInt32LE(eocd + 16);
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > raw.length || raw.readUInt32LE(offset) !== 0x02014b50) {
      throw new DocumentParseError('DOCX 不是合法 zip 包');
    }
    const method = raw.readUInt16LE(offset + 10);
    const compressedSize = raw.readUInt32LE(offset + 20);
    const uncompressedSize = raw.readUInt32LE(offset + 24);
    const nameLen = raw.readUInt16LE(offset + 28);
    const extraLen = raw.readUInt16LE(offset + 30);
    const commentLen = raw.readUInt16LE(offset + 32);
    const localOffset = raw.readUInt32LE(offset + 42);
    const name = raw.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (name === target) {
      if (uncompressedSize > DOCX_XML_MAX_BYTES) throw new DocumentParseError('DOCX document.xml 超过解压上限');
      if (localOffset + 30 > raw.length || raw.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new DocumentParseError('DOCX 不是合法 zip 包');
      }
      const localNameLen = raw.readUInt16LE(localOffset + 26);
      const localExtraLen = raw.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = raw.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(compressed);
      if (method === 8) {
        try { return inflateRawSync(compressed); } catch { throw new DocumentParseError('DOCX 解压失败'); }
      }
      throw new DocumentParseError('DOCX 解压失败');
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  throw new DocumentParseError('DOCX 缺少 word/document.xml');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function extractDocx(raw: Buffer): string {
  const xml = readZipEntry(raw, 'word/document.xml').toString('utf8');
  if (!/<w:document[\s>]/.test(xml)) throw new DocumentParseError('DOCX document.xml XML 不合法');
  const paragraphs: string[] = [];
  const paragraphRe = /<w:p[\s>][\s\S]*?<\/w:p>|<w:p\/>/g;
  for (const match of xml.match(paragraphRe) ?? []) {
    const parts: string[] = [];
    const nodeRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>|<w:cr\/>/g;
    for (const node of match.matchAll(nodeRe)) {
      if (node[0].startsWith('<w:t')) parts.push(decodeXmlEntities(node[1] ?? ''));
      else if (node[0].startsWith('<w:tab')) parts.push('\t');
      else parts.push('\n');
    }
    const line = parts.join('').trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join('\n\n');
}

export function extractText(raw: Buffer, fmt: string): string {
  let text: string;
  if (fmt === 'docx') text = extractDocx(raw);
  else if (fmt === 'markdown') text = extractMarkdown(raw);
  else text = decodeUtf8(raw);
  text = text.replace(/\x00/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) throw new DocumentParseError('文档解析后没有可导入的文本');
  return text;
}
