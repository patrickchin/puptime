// Source-derived Simulator inputs only. The hosted preparation verifies both exact Git trees.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { eventDataFromSql } from '../src/record-sql.ts';
import { assertNativeTransition } from './native-account-evidence.mjs';

const app = 'com.patrickchin.puptime';
const cuts = [
  { name: 'older', build: '34', source: '040251fc3b15076d27ebbd6ead98927b4ab0bd50', tree: '01a505afe8d49e1e533f8f93af0afada97b4c93c' },
  { name: 'newer', build: '35', source: '60069da9023313b9b4ac1e000c151a1b0f992517', tree: '93356c98304f3dc6615bd1d246e00d5b4aa58407' },
];

export function inspectBuild35SimulatorInputs(directory, origin, sha256) {
  assert.ok(directory && isAbsolute(directory));
  assert.equal(realpathSync(directory), directory);
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  const runtimes = cuts.map(cut => {
    const bundle = join(directory, cut.build, 'Puptime.app');
    assert.equal(realpathSync(bundle), bundle);
    const read = key => execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', join(bundle, 'Info.plist')], { encoding: 'utf8' }).trim();
    assert.equal(read('CFBundleIdentifier'), app);
    assert.equal(read('CFBundleShortVersionString'), '1.12.0');
    assert.equal(read('CFBundleVersion'), cut.build);
    assert.equal(read('ExpoWidgetsAppGroupIdentifier'), 'group.com.patrickchin.puptime');
    const platform = execFileSync('xcrun', ['vtool', '-show-build', join(bundle, 'Puptime')], { encoding: 'utf8' });
    assert.match(platform, /platform\s+IOSSIMULATOR/);
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
    assert.ok(readFileSync(join(bundle, 'main.jsbundle')).includes(Buffer.from(origin)));
    const proof = {
      ...cut,
      controlledJavaScriptSHA256: sha256(join(bundle, 'main.jsbundle')),
      resignedExecutableSHA256: sha256(join(bundle, 'Puptime')),
      catalogSHA256: sha256(join(bundle, 'Assets.car')),
    };
    return { ...cut, bundle, proof };
  });
  assert.equal(runtimes[0].proof.controlledJavaScriptSHA256, runtimes[1].proof.controlledJavaScriptSHA256);
  assert.notEqual(runtimes[0].proof.catalogSHA256, runtimes[1].proof.catalogSHA256);
  return { runtimes };
}

export function readUpgradeBackups(dataDirectory) {
  const directory = join(dataDirectory, 'Documents', 'activity-backups');
  if (!existsSync(directory)) return {};
  return Object.fromEntries(readdirSync(directory).map(name => {
    assert.match(name, /^bkp_[a-f0-9]{32}\.json$/);
    return [name, readFileSync(join(directory, name), 'utf8')];
  }));
}

const markerPath = dataDirectory => join(dataDirectory, 'Documents', 'puptime-build35-fixture-marker');

export function writeBuild35ContainerMarker(dataDirectory) {
  const marker = randomBytes(32);
  writeFileSync(markerPath(dataDirectory), marker, { flag: 'wx', mode: 0o600 });
  return marker;
}

export function assertBuild35ContainerMarker(dataDirectory, marker) {
  const file = openSync(markerPath(dataDirectory), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    assert.ok(info.isFile() && info.size === marker.length, 'Require a valid pre-upgrade container marker.');
    assert.ok(readFileSync(file).equals(marker), 'Require the original pre-upgrade container marker.');
  } finally {
    closeSync(file);
  }
}

export function assertBuild35Checkpoint(before, after, beforeFiles, afterFiles, installStarted) {
  const version = '1.12.0/35';
  assert.deepEqual(before.metadata.filter(row => row.key === 'backup_app_version').map(row => row.value), ['1.12.0/34']);
  const metadata = before.metadata.map(row => row.key === 'backup_app_version' ? { ...row, value: version } : row);
  assertNativeTransition(before, after, { metadata });

  assert.ok(Object.keys(beforeFiles).length, 'Require a backup written by the older runtime.');
  for (const [name, content] of Object.entries(beforeFiles)) assert.equal(afterFiles[name], content);
  const additions = Object.keys(afterFiles).filter(name => !Object.hasOwn(beforeFiles, name));
  assert.equal(additions.length, 1, 'Require exactly one new before-update checkpoint.');
  const raw = afterFiles[additions[0]];
  const backup = JSON.parse(raw);
  assert.equal(raw, JSON.stringify(backup));
  const [puppy] = before.puppies;
  const events = [...before.events]
    .sort((left, right) => right.at - left.at || Buffer.compare(Buffer.from(right.id), Buffer.from(left.id)))
    .map(({ id, ...row }) => ({ id, ...eventDataFromSql(row) }));
  assert.ok(Number.isSafeInteger(backup.createdAt) && backup.createdAt >= installStarted && backup.createdAt <= Date.now());
  assert.deepEqual(backup, {
    format: 'puptime-activity', version: 1, createdAt: backup.createdAt, petId: puppy.id,
    puppyName: puppy.name, reason: 'before-update', appVersion: version, events,
  });
}
