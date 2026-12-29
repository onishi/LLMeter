import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { metric } from './accounts.mjs';

const { rate_limits: limits } = JSON.parse(readFileSync(0, 'utf8'));
const metrics = [
  ['5時間', limits?.five_hour],
  ['7日間', limits?.seven_day],
]
  .map(([label, w]) => metric(label, w?.used_percentage, w?.resets_at))
  .filter(Boolean);
if (metrics.length) {
  const file = join(process.argv[2], 'meter.json');
  const temp = file + '.' + process.pid;
  writeFileSync(
    temp,
    JSON.stringify({ observedAt: new Date().toISOString(), metrics }),
    { mode: 0o600 },
  );
  renameSync(temp, file);
  console.log(
    metrics
      .map((m) => m.label + ' 残り ' + m.remainingPercent + '%')
      .join('  '),
  );
}
