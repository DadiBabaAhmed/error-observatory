/**
 * Validates every line of a Contract A log file.
 * Usage: npm run check:log -- [path]   (default: $LOG_FILE or /var/log/app/app.json)
 */
import fs from 'node:fs';
import { validateContractA } from '../test/support/contract-a.js';

const file = process.argv[2] ?? process.env.LOG_FILE ?? '/var/log/app/app.json';
const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');

let invalid = 0;
lines.forEach((line, index) => {
  const problems = validateContractA(line);
  if (problems.length > 0) {
    invalid++;
    console.log(`line ${index + 1}: ${problems.join('; ')}`);
  }
});

console.log(`${file}: ${lines.length} lines, ${lines.length - invalid} valid, ${invalid} invalid`);
process.exitCode = invalid === 0 && lines.length > 0 ? 0 : 1;
