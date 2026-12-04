import { BadRequestException } from '@nestjs/common';
import { assertSafeWorkbook, sniffCsv } from '../../../common/files/tabular-file.guard';
import { parseCsv, parseXlsx, PayloadParseError } from '../../reading-ingestion/mapping/payload-parser';
import { FILE_IMPORT_LIMITS, FileRow } from './file-import.layout';

/**
 * Reads an uploaded CSV / Excel file into rows — nothing about the file is trusted: its kind is decided from its name AND its bytes, a CSV is read in its own encoding with its own delimiter, a workbook is
 * inflated under a cap before the reader sees it, and the size and the number of rows are bounded (a larger file is refused, never cut).
 */


export type ImportFileFormat = 'csv' | 'xlsx';

const ZIP_SIGNATURE = [0x50, 0x4b]; // an .xlsx workbook is a zip archive: "PK"

export function detectImportFormat(fileName: string | null, content: Buffer): ImportFileFormat {
  if (content.length === 0) throw new BadRequestException('The file is empty.');
  if (content.length > FILE_IMPORT_LIMITS.maxBytes) throw new BadRequestException(`The file is larger than ${FILE_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB. Split it into several files.`);
  const extension = (fileName ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const isZip = content[0] === ZIP_SIGNATURE[0] && content[1] === ZIP_SIGNATURE[1];
  if (extension === 'xlsx') {
    if (!isZip) throw new BadRequestException('The file is named .xlsx but is not an Excel workbook.');
    return 'xlsx';
  }
  if (extension === 'csv') {
    // a CSV is text: a NUL byte in the head means a binary file under a text name (UTF-16 text, which Excel writes as "Unicode Text", has them by nature and says so with its byte-order mark)
    const utf16 = content.length >= 2 && content[0] === 0xff && content[1] === 0xfe;
    if (isZip || (!utf16 && content.subarray(0, 4096).includes(0))) throw new BadRequestException('The file is named .csv but is not a text file.');
    return 'csv';
  }
  throw new BadRequestException('Unsupported file format: send a .csv or .xlsx file.');
}

/** The rows of the file under its header (the first row), each with where it is in the file. Throws a 400 saying why when the file cannot be read or holds nothing. */
export async function readImportFile(content: Buffer, fileName: string | null): Promise<FileRow[]> {
  const format = detectImportFormat(fileName, content);
  let rows: FileRow[];
  try {
    // what the file may be is decided first: a workbook that inflates beyond reason is refused before the reader sees it
    if (format === 'xlsx') assertSafeWorkbook(content);
    const records = format === 'xlsx' ? await parseXlsx(content) : await parseCsv(content, sniffCsv(content));
    rows = records.map((record, index) => ({
      // the sheet's own row number for a workbook; a CSV counts its data rows, so the header is row 1 and the first record row 2
      ref: format === 'xlsx' ? record.ref : `row ${index + 2}`,
      data: record.data as Record<string, string>,
    }));
  } catch (error) {
    if (error instanceof PayloadParseError) throw new BadRequestException(error.message);
    throw error;
  }
  if (rows.length === 0) throw new BadRequestException('The file has a header but no rows.');
  if (rows.length > FILE_IMPORT_LIMITS.maxRows) throw new BadRequestException(`The file has more than ${FILE_IMPORT_LIMITS.maxRows} rows. Split it into several files.`);
  return rows;
}
