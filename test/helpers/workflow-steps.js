import { readFileSync } from 'node:fs';

// Extract the `run: |` script of a named workflow step, dedented.
export function step(workflow, name) {
  const section = workflow.split(`      - name: ${name}\n`)[1];
  if (!section) throw new Error(`missing step: ${name}`);
  return section.split('        run: |\n')[1]
    .split('\n').reduce((lines, line) => {
      if (lines.done) return lines;
      if (line.startsWith('          ')) lines.push(line.slice(10));
      else lines.done = true;
      return lines;
    }, []).join('\n');
}

// Parse a GITHUB_OUTPUT file into an object: `key=value` lines, and
// multi-line values written as `key<<delimiter`, the value, `delimiter`.
export function outputs(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const entries = [];
  while (lines.length) {
    const line = lines.shift();
    if (!line) continue;
    const heredoc = line.match(/^([^=]+?)<<(.+)$/);
    if (!heredoc) {
      entries.push(line.split(/=(.*)/s).slice(0, 2));
      continue;
    }
    const end = lines.indexOf(heredoc[2]);
    if (end < 0) throw new Error(`unterminated output: ${heredoc[1]}`);
    entries.push([heredoc[1], lines.splice(0, end + 1).slice(0, -1).join('\n')]);
  }
  return Object.fromEntries(entries);
}
