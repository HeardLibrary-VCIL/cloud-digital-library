import type { ConversionReport } from './convert.js';

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

/** The conversion report as Markdown: counts, failures, every column's fate, value warnings. */
export function reportMarkdown(
  title: string,
  report: ConversionReport,
  xsdErrors: readonly string[],
): string {
  const lines = [
    `# ${title}`,
    '',
    `Schema \`${report.schema}\`: ${report.rows} rows, ${report.converted} records converted, ` +
      `${report.failed.length} failed; MODS 3.8 XSD: ${xsdErrors.length === 0 ? 'valid' : `${xsdErrors.length} errors`}.`,
    '',
  ];
  if (report.failed.length > 0) {
    lines.push('## Failed rows', '', '| Row | Media | Issues |', '| --- | --- | --- |');
    for (const f of report.failed)
      lines.push(`| ${f.row} | ${cell(f.media)} | ${cell(f.issues.join('; '))} |`);
    lines.push('');
  }
  if (xsdErrors.length > 0) {
    lines.push('## XSD errors', '', ...xsdErrors.slice(0, 50).map((e) => `- ${cell(e)}`), '');
  }
  lines.push(
    `## Unmapped columns (${report.unmapped.filter((c) => c.filled > 0).length} with values)`,
    '',
    'Columns no rule of the schema reads: their values are **not** in the converted records.',
    '',
  );
  if (report.unmapped.length === 0) lines.push('None.', '');
  else {
    lines.push('| Column | Rows with a value | Examples |', '| --- | --- | --- |');
    for (const c of report.unmapped)
      lines.push(`| ${cell(c.header)} | ${c.filled} | ${cell(c.examples.join(' · '))} |`);
    lines.push('');
  }
  lines.push(
    '## Skipped columns',
    '',
    '| Column | Rows with a value | Why | Examples |',
    '| --- | --- | --- | --- |',
  );
  for (const c of report.skipped) {
    lines.push(
      `| ${cell(c.header)} | ${c.filled} | ${cell(c.reason)} | ${cell(c.examples.join(' · '))} |`,
    );
  }
  lines.push('', '## Value warnings', '');
  if (report.warnings.length === 0) lines.push('None.', '');
  else {
    lines.push('| Count | Warning | Examples (row, column: value) |', '| --- | --- | --- |');
    for (const w of report.warnings) {
      const examples = w.examples.map((e) => `${e.row}, ${e.header}: ${e.value}`).join(' · ');
      lines.push(`| ${w.count} | ${cell(w.message)} | ${cell(examples)} |`);
    }
    lines.push('');
  }
  lines.push(
    '## Mapped columns',
    '',
    '| Column | Target | Rows with a value |',
    '| --- | --- | --- |',
  );
  for (const c of report.mapped) lines.push(`| ${cell(c.header)} | ${c.target} | ${c.filled} |`);
  return `${lines.join('\n')}\n`;
}
