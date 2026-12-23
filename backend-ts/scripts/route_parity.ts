import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../src/app.js';
import { compareRouteParity, type PythonRouteSnapshot } from '../src/openapi.js';

const here = dirname(fileURLToPath(import.meta.url));
const snapshotPath = resolve(here, '../../tests/api_surface_snapshot.json');
const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as PythonRouteSnapshot;

const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
try {
  const parity = compareRouteParity(built.openapi.routes, snapshot);
  const percentage = ((parity.implemented / parity.pythonTotal) * 100).toFixed(2);
  console.log(`TS OpenAPI parity: ${parity.implemented}/${parity.pythonTotal} operations (${percentage}%), unknown=${parity.unknown.length}, missing=${parity.missing.length}`);
  console.log(`TS routes: ${parity.tsTotal}, Python openapi paths: ${snapshot.openapi_path_count}`);
  if (parity.unknown.length > 0) {
    console.error('Unknown TS routes (not in Python snapshot):');
    for (const key of parity.unknown) console.error(`  ${key}`);
    process.exitCode = 1;
  }
  if (process.argv.includes('--missing')) {
    console.log('Missing routes:');
    for (const key of parity.missing) console.log(`  ${key}`);
  }
} finally {
  await built.app.close();
  await built.db.destroy();
}
