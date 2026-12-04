import { BadRequestException } from '@nestjs/common';
import { inflateRawSync } from 'zlib';

/**
 * What an uploaded CSV / Excel file may look like, decided before any row is read — nothing about the export format is assumed, and nothing about the file is trusted.
 *
 *   - CSV: providers do not all export comma-separated UTF-8. The encoding (UTF-8, UTF-16 with a byte-order mark as Excel's "Unicode Text" writes it, else Windows-1252) and the delimiter (comma,
 *     semicolon, tab or pipe — the one the header line uses most, outside quotes) are detected, so a European semicolon file or a tab-separated export reads as it was meant instead of as one long column.
 *   - Excel: a workbook is a zip archive that the spreadsheet reader inflates in memory, so a small file can claim gigabytes ("zip bomb"). The guard reads the archive's directory and INFLATES every part
 *     under a cumulative cap — the sizes a malicious archive declares are not believed, only the bytes that really come out — and refuses an archive that is damaged, encrypted, zip64 or too large, before the
 *     reader sees it. A real workbook of the import's size limit inflates to a few megabytes.
 */

export type CsvEncoding = 'utf-8' | 'utf-16le' | 'latin1';

const CANDIDATE_DELIMITERS = [',', ';', '\t', '|'] as const;
const HEAD_BYTES = 64 * 1024;

export function sniffEncoding(content: Buffer): CsvEncoding {
  if (content.length >= 2 && content[0] === 0xff && content[1] === 0xfe) return 'utf-16le';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(content);
    return 'utf-8';
  } catch {
    // not valid UTF-8: a file saved by a Windows program in the machine's code page
    return 'latin1';
  }
}

const BYTE_ORDER_MARK = 0xfeff;
const stripByteOrderMark = (text: string): string => (text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text);

/** The first line of the file as text, in the detected encoding (a byte-order mark is dropped). */
function headerLine(content: Buffer, encoding: CsvEncoding): string {
  const head = content.subarray(0, encoding === 'utf-16le' ? HEAD_BYTES - (HEAD_BYTES % 2) : HEAD_BYTES);
  const label = encoding === 'latin1' ? 'windows-1252' : encoding;
  const text = stripByteOrderMark(new TextDecoder(label).decode(head));
  const end = text.search(/[\r\n]/);
  return end < 0 ? text : text.slice(0, end);
}

/** The delimiter the header line uses: the candidate that occurs most OUTSIDE double quotes; a comma when none occurs (a one-column file). */
export function sniffDelimiter(line: string): string {
  const counts = new Map<string, number>(CANDIDATE_DELIMITERS.map((d) => [d, 0]));
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && counts.has(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let best: string = ',';
  let bestCount = 0;
  for (const delimiter of CANDIDATE_DELIMITERS) {
    const count = counts.get(delimiter) ?? 0;
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
}

export function sniffCsv(content: Buffer): { encoding: CsvEncoding; delimiter: string } {
  const encoding = sniffEncoding(content);
  return { encoding, delimiter: sniffDelimiter(headerLine(content, encoding)) };
}

// ── Excel workbooks ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The most a workbook may inflate to, in total. A workbook at the import's row limit is a few megabytes. */
export const MAX_WORKBOOK_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
/** The most parts a workbook may have (a real one has a few dozen). */
export const MAX_WORKBOOK_PARTS = 500;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_LENGTH = 22;
const CENTRAL_HEADER_LENGTH = 46;
const LOCAL_HEADER_LENGTH = 30;
const MAX_ZIP_COMMENT = 0xffff;
const ZIP64_16 = 0xffff;
const ZIP64_32 = 0xffffffff;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const damaged = () => new BadRequestException('The Excel workbook is damaged: its zip directory cannot be read.');
const tooLarge = () => new BadRequestException(`The Excel workbook expands to more than ${MAX_WORKBOOK_UNCOMPRESSED_BYTES / 1024 / 1024} MB, which an import file never needs. Export it again, or send it as CSV.`);
const unsupported = (why: string) => new BadRequestException(`The Excel workbook cannot be read: ${why}. Save it again as a plain .xlsx, or send it as CSV.`);

/** Locates the end-of-central-directory record: scanning back from the end, and accepting only a record whose comment runs exactly to the end of the file. */
function findEndRecord(content: Buffer): number {
  if (content.length < EOCD_LENGTH) throw damaged();
  const last = content.length - EOCD_LENGTH;
  for (let position = last; position >= Math.max(0, last - MAX_ZIP_COMMENT); position--) {
    if (content.readUInt32LE(position) === EOCD_SIGNATURE && position + EOCD_LENGTH + content.readUInt16LE(position + 20) === content.length) return position;
  }
  throw damaged();
}

/**
 * Refuses a workbook that is damaged, encrypted, zip64, has too many parts or inflates to more than MAX_WORKBOOK_UNCOMPRESSED_BYTES. Every part is really inflated (into memory, never more than the cap in total)
 * and the cumulative size is what counts — so an archive that declares small sizes, or whose parts all point at the same bytes, is stopped as surely as an honest one.
 */
export function assertSafeWorkbook(content: Buffer): void {
  const end = findEndRecord(content);
  const parts = content.readUInt16LE(end + 10);
  const directorySize = content.readUInt32LE(end + 12);
  const directoryOffset = content.readUInt32LE(end + 16);
  if (parts === ZIP64_16 || directorySize === ZIP64_32 || directoryOffset === ZIP64_32) throw unsupported('it uses the zip64 format');
  if (parts === 0) throw damaged();
  if (parts > MAX_WORKBOOK_PARTS) throw unsupported(`it has ${parts} parts, which is more than a workbook has`);
  if (directoryOffset + directorySize > end) throw damaged();

  let position = directoryOffset;
  let declared = 0;
  let inflated = 0;
  for (let part = 0; part < parts; part++) {
    if (position + CENTRAL_HEADER_LENGTH > content.length || content.readUInt32LE(position) !== CENTRAL_SIGNATURE) throw damaged();
    const flags = content.readUInt16LE(position + 8);
    const method = content.readUInt16LE(position + 10);
    const compressedSize = content.readUInt32LE(position + 20);
    const declaredSize = content.readUInt32LE(position + 24);
    const localOffset = content.readUInt32LE(position + 42);
    position += CENTRAL_HEADER_LENGTH + content.readUInt16LE(position + 28) + content.readUInt16LE(position + 30) + content.readUInt16LE(position + 32);

    if (flags & 0x1) throw unsupported('it is password protected');
    if (compressedSize === ZIP64_32 || declaredSize === ZIP64_32 || localOffset === ZIP64_32) throw unsupported('it uses the zip64 format');
    declared += declaredSize;
    if (declared > MAX_WORKBOOK_UNCOMPRESSED_BYTES) throw tooLarge(); // the cheap early answer for an honest archive

    if (localOffset + LOCAL_HEADER_LENGTH > content.length || content.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) throw damaged();
    const start = localOffset + LOCAL_HEADER_LENGTH + content.readUInt16LE(localOffset + 26) + content.readUInt16LE(localOffset + 28);
    if (start + compressedSize > content.length) throw damaged();
    const data = content.subarray(start, start + compressedSize);

    if (method === METHOD_STORED) {
      inflated += compressedSize;
    } else if (method === METHOD_DEFLATE) {
      try {
        // never produces more than what is left of the budget (+1, to tell "exactly the budget" from "over it")
        inflated += inflateRawSync(data, { maxOutputLength: MAX_WORKBOOK_UNCOMPRESSED_BYTES - inflated + 1 }).length;
      } catch (error) {
        throw (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : damaged();
      }
    } else {
      throw unsupported(`part ${part + 1} uses a compression method it does not know`);
    }
    if (inflated > MAX_WORKBOOK_UNCOMPRESSED_BYTES) throw tooLarge();
  }
}
