import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Real integration fixture, never included in the checkout or public web build.
export const filename = 'v0.1.0_openluat-air780ehv.binpkg';
export const binpkg = await readFile(process.env.OPENLUAT_BINPKG ||
  new URL('../../board-catalog/firmware/' + filename, import.meta.url)).catch(error => {
  if (error.code !== 'ENOENT' || process.env.OPENLUAT_BINPKG) throw error;
  return null;
});
export const release = {
  version: '0.1.0', status: 'published', prerelease: true, source_filename: 'airbase.binpkg',
  bin_url: './firmware/' + filename, byte_length: 5019528,
  sha256: 'b897fe8eeac732303f211ba67b34198f4aa5ded831bb38f75131ce488a158b24',
};
if (binpkg && (binpkg.length !== release.byte_length || createHash('sha256').update(binpkg).digest('hex') !== release.sha256)) {
  throw new Error('Expected the original Air780EHV v0.1.0 airbase.binpkg test fixture.');
}
export const withPackage = binpkg ? test : (name, callback) =>
  test(name, { skip: 'Set OPENLUAT_BINPKG to the reviewed Air780EHV v0.1.0 package.' }, callback);
