// Run with Playwright installed: node tests/tapes-browser.cjs
// All file operations use a disposable browser profile's private filesystem.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {chromium} = require('playwright');
const source = fs.readFileSync(path.join(__dirname, '../apps/Tapes.html'), 'utf8');
const marker = '/* ===================== Init ===================== */';
assert.ok(source.includes(marker));
const html = source.replace(marker, `globalThis.TapesTest = {
  getChildEntry, getProjectDir, getRecordingBlob, renameEntry,
  trashRecording, trashProject, fileStamp, verifyFileCopy, loadRecordingMetadata,
  resumePlayback, encodeWAV, state, playerEl, useTapesFolder, startRecorder,
  closeSummaryPlayer, summary, rec, validateRecordingName, validateProjectName,
  showNewRecordingSave, saveRecording, isPlaybackSpace, closeRecordingSaveDialog,
  playPeek, stopPeek, peekPlayer, setRecorderPaused, featureUnlocked, updateAchievements,
  saveFolderAchievements, loadFolderAchievements, planTrashTrim, TRASH_LIMIT_BYTES,
  get folderAchievements() { return folderAchievements; },
  get trashRetention() { return trashRetention; }
};\n${marker}`);

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end(html);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless: true,
    });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const results = await page.evaluate(async () => {
      const T = TapesTest, results = [];
      const check = (value, message) => { if (!value) throw Error(message); };
      const rejects = async (fn, name) => {
        try { await fn(); } catch (e) { check(e.name === name, `${e.name} instead of ${name}`); return; }
        throw Error(`Expected ${name}`);
      };
      // Model Android providers where resolve() cannot supply usable path components.
      FileSystemDirectoryHandle.prototype.resolve = async () => { throw Error('resolve must not be used'); };
      const storage = await navigator.storage.getDirectory();
      const rootName = 'tapes-verification-' + crypto.randomUUID();
      const root = await storage.getDirectoryHandle(rootName, {create: true});
      await T.useTapesFolder(root);
      try {
        const directory = await root.getDirectoryHandle('Project', {create: true});
        const file = await directory.getFileHandle('voice.wav', {create: true});
        const write = async (handle, data) => {
          const stream = await handle.createWritable(); await stream.write(data); await stream.close();
        };
        const wav = T.encodeWAV(new Float32Array(8000), 8000);
        await write(file, wav);
        const project = {name: 'Project', handle: directory, recordings: []};
        const recording = {id: 'voice', stamp: 'fixture', name: 'Voice', fileName: 'voice.wav', handle: file, duration: null};
        project.recordings.push(recording); T.state.projects = [project];
        check((await T.getRecordingBlob(project, recording)).size === wav.size, 'Recording unavailable');
        const recovered = await T.getChildEntry(directory, file, 'stale-name.wav');
        check(recovered.name === 'voice.wav', 'Stale filename did not recover by identity');
        results.push('File access and stale-name recovery work without resolve()');

        const elsewhere = await root.getDirectoryHandle('Elsewhere', {create: true});
        const foreign = await elsewhere.getFileHandle('voice.wav', {create: true});
        await rejects(() => T.getChildEntry(directory, foreign), 'NotFoundError');
        await rejects(() => T.trashRecording(project, {...recording, handle: foreign}, 'unused-stamp'), 'NotFoundError');
        check((await directory.getFileHandle('voice.wav')).kind === 'file', 'Wrong file deleted');
        const denied = {getFileHandle: async () => { throw new DOMException('Denied', 'NotAllowedError'); }};
        await rejects(() => T.getChildEntry(denied, file), 'NotAllowedError');
        results.push('Foreign same-name handles are rejected; permission errors are preserved');

        await T.loadRecordingMetadata(project, recording);
        check(!recording.audioError && Math.abs(recording.duration - 1) < .01, 'Valid WAV metadata failed');
        await write(file, 'not a WAV');
        await T.loadRecordingMetadata(project, recording, true);
        check(recording.audioErrorLabel === 'Audio decode failed', 'Decode error mislabeled');
        await write(file, wav);
        await T.loadRecordingMetadata(project, recording, true);
        check(!recording.audioError && recording.audioErrorMessage === '', 'Retry did not clear error');
        const missing = {...recording, id: 'missing', handle: foreign, duration: null};
        project.recordings.push(missing);
        await T.loadRecordingMetadata(project, missing);
        check(missing.audioErrorLabel === 'File access failed', 'Access error mislabeled');
        results.push('WAV metadata distinguishes access/decode errors and recovers on retry');

        const renamed = await T.renameEntry(directory, file, 'renamed.wav');
        check((await renamed.getFile()).size === wav.size, 'Rename changed WAV');
        await rejects(() => directory.getFileHandle('voice.wav'), 'NotFoundError');
        const movedProject = await T.renameEntry(root, directory, 'Renamed project');
        const movedFile = await movedProject.getFileHandle('renamed.wav');
        check((await movedFile.getFile()).size === wav.size, 'Project rename lost file');
        await rejects(() => root.getDirectoryHandle('Project'), 'NotFoundError');
        const originalBytes = await (await movedFile.getFile()).arrayBuffer();
        const stamp = T.fileStamp(await movedFile.getFile());
        await T.trashRecording({handle: movedProject, name: 'Renamed project'}, {handle: movedFile, fileName: 'renamed.wav'}, stamp);
        const trash = await root.getDirectoryHandle('trash');
        const backedUp = await (await trash.getFileHandle('renamed.wav')).getFile();
        check(backedUp.size === originalBytes.byteLength, 'Trash backup size changed');
        await T.verifyFileCopy(new Blob([originalBytes]), backedUp);
        await rejects(() => T.verifyFileCopy(new Blob(['ab']), new Blob(['ac'])), 'Error');
        const duplicate = await elsewhere.getFileHandle('renamed.wav', {create: true});
        await write(duplicate, wav);
        await T.trashRecording({handle: elsewhere, name: 'Elsewhere'}, {handle: duplicate, fileName: 'renamed.wav'}, T.fileStamp(await duplicate.getFile()));
        check((await (await trash.getFileHandle('renamed (2).wav')).getFile()).size === wav.size, 'Trash collision overwrote a backup');
        await rejects(() => movedProject.getFileHandle('renamed.wav'), 'NotFoundError');
        const nested = await movedProject.getDirectoryHandle('nested', {create: true});
        await write(await nested.getFileHandle('retained.wav', {create: true}), wav);
        await T.trashProject({handle: movedProject, name: 'Renamed project'});
        const projectBackup = await trash.getDirectoryHandle('Renamed project');
        const nestedBackup = await projectBackup.getDirectoryHandle('nested');
        check((await (await nestedBackup.getFileHandle('retained.wav')).getFile()).size === wav.size, 'Project trash lost nested WAV');
        for (const name of ['trash', 'TRASH']) {
          let rejected = false; try { T.validateProjectName(name); } catch { rejected = true; }
          check(rejected, 'Trash is accepted as a project name');
        }
        await rejects(() => root.getDirectoryHandle('Renamed project'), 'NotFoundError');
        results.push('Rename and trash preserve file/nested-project bytes; collisions keep both backups');

        const retentionFixture = await root.getDirectoryHandle('retention-check', {create: true});
        const tracked = await retentionFixture.getFileHandle('tracked.wav', {create: true});
        const untracked = await retentionFixture.getFileHandle('untracked.wav', {create: true});
        await write(tracked, '1234'); await write(untracked, '5678');
        const policy = {order: [{name: 'tracked.wav', handle: tracked, stamp: T.fileStamp(await tracked.getFile())}]};
        // Model near-capacity usage numerically without allocating a gigabyte.
        const incoming = T.TRASH_LIMIT_BYTES - 6;
        const planned = await T.planTrashTrim(retentionFixture, policy, incoming);
        check(planned.length === 1 && planned[0].name === 'tracked.wav', 'Cleanup selected an untracked item');
        await rejects(() => T.planTrashTrim(retentionFixture, policy, incoming, 'tracked.wav'), 'Error');
        await write(tracked, 'changed');
        await rejects(() => T.planTrashTrim(retentionFixture, policy, incoming), 'Error');
        check((await untracked.getFile()).size === 4 && (await tracked.getFile()).size === 7, 'Planning removed source files');
        results.push('Trash cleanup plans only tracked unchanged items and protects current backups');

        const icon = document.createElement('span'); icon.dataset.iconFor = 'play-test'; document.body.append(icon);
        const realPlay = T.playerEl.play;
        const alerts = []; window.alert = message => alerts.push(message);
        T.state.player.currentRecordingId = 'play-test';
        T.playerEl.play = async () => { throw new DOMException('Blocked', 'NotAllowedError'); };
        await T.resumePlayback('play-test');
        check(alerts.length === 1 && alerts[0].includes('NotAllowedError'), 'Playback failure not reported');
        check(icon.innerHTML.includes('<path'), 'Playback failure shows playing icon');
        T.playerEl.play = async () => {};
        Object.defineProperty(T.playerEl, 'paused', {configurable: true, value: false});
        await T.resumePlayback('play-test');
        check(icon.innerHTML.includes('<rect'), 'Successful play does not show pause icon');
        check(T.state.player.lastPlayedId === 'play-test', 'Last playback not remembered');
        delete T.playerEl.paused;
        T.playerEl.play = async () => { throw Error('Old request'); };
        T.state.player.currentRecordingId = 'other';
        await T.resumePlayback('play-test');
        check(alerts.length === 1, 'Stale playback failure generated an alert');
        T.playerEl.play = realPlay;
        results.push('Playback failures reset the icon and show details; stale failures are ignored');
      } finally {
        await storage.removeEntry(rootName, {recursive: true});
      }
      return results;
    });
    results.forEach(result => console.log('PASS:', result));
    await page.evaluate(async () => {
      const T = TapesTest;
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('merge-fixture', {create: true});
      const project = await folder.getDirectoryHandle('Merge project', {create: true});
      for (const [name, value] of [['First.wav', .2], ['Second.wav', .6]]) {
        const file = await project.getFileHandle(name, {create: true});
        const stream = await file.createWritable();
        await stream.write(T.encodeWAV(new Float32Array(8000).fill(value), 8000));
        await stream.close();
      }
      T.state.player.currentRecordingId = null;
      await T.useTapesFolder(folder);
      if (T.featureUnlocked('merge') || T.featureUnlocked('peek')) throw Error('Advanced features start unlocked');
      if (T.trashRetention.enabled) throw Error('Trash limit should default to off');
      // Supply measured library totals to test the unlock thresholds independently
      // of audio length and then run the file workflows with those earned unlocks.
      const realProjects = T.state.projects;
      const progress = T.folderAchievements;
      T.state.projects = Array.from({length: 5}, (_, p) => ({id: 'p'+p, name: 'p'+p,
        recordings: Array.from({length: 4}, (_, r) => {
          const id = `p${p}r${r}`;
          progress.durations.set(id, {stamp: 'measured', seconds: 120});
          return {id, stamp: 'measured'};
        })}));
      T.updateAchievements();
      for (const id of ['append', 'speed', 'summarise', 'merge', 'peek']) {
        if (!T.featureUnlocked(id)) throw Error('Qualified feature did not unlock: '+id);
      }
      await T.saveFolderAchievements(progress);
      const stored = await T.loadFolderAchievements(folder);
      if (stored.unlocked.size !== 5) throw Error('Unlocks did not persist');
      stored.abort.abort();
      T.state.projects = realProjects;
      window.fixtureFolder = folder;
    });
    console.log('PASS: Advanced features start locked, unlock for qualifying totals, and persist per folder; trash limit defaults off');
    await page.locator('[data-project-id]').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-duration-for]')].every(e => e.textContent === '00:01'));
    await page.locator('#btn-merge-recordings').click();
    // Select in reverse filename order to verify that merge follows selection order.
    const selections = page.locator('[data-merge-select]');
    await selections.filter({hasText: 'Second'}).click();
    await selections.filter({hasText: 'First'}).click();
    await page.locator('#btn-merge-selected').click();
    await page.waitForFunction(() => document.querySelector('#recorder-heading').textContent === 'Save merged recording');
    assert.equal(await page.evaluate(() => TapesTest.rec.pendingDuration), 2);
    assert.equal(await page.evaluate(() => Math.round(TapesTest.rec.pendingRawSamples[0] * 10)), 6);
    assert.equal(await page.evaluate(() => Math.round(TapesTest.rec.pendingRawSamples[Math.floor(TapesTest.rec.pendingRawSamples.length * .75)] * 10)), 2);
    await page.locator('#input-recording-name').fill('Combined.wav');
    await page.locator('#btn-save-new').click();
    await page.waitForFunction(() => TapesTest.state.view === 'view-project' && TapesTest.state.projects[0].recordings.length === 3);
    const saved = await page.evaluate(async () => {
      const dir = await fixtureFolder.getDirectoryHandle('Merge project');
      const file = await (await dir.getFileHandle('Combined.wav')).getFile();
      return {size: file.size, names: [...TapesTest.state.projects[0].recordings.map(r => r.fileName)]};
    });
    assert.ok(saved.size > 44);
    assert.deepEqual(saved.names.sort(), ['Combined.wav', 'First.wav', 'Second.wav']);
    console.log('PASS: Merge preserves selection order, saves a separate WAV, and keeps both originals');
    const first = await page.evaluate(() => TapesTest.state.projects[0].recordings.find(r => r.fileName === 'First.wav').id);
    await page.evaluate(id => TapesTest.startRecorder(null, id), first);
    assert.equal(await page.locator('#recorder-heading').textContent(), 'Summarise recording');
    assert.equal(await page.locator('#summary-source').isVisible(), true);
    assert.equal(await page.evaluate(() => TapesTest.summary.sourceId), first);
    for (const width of [390, 1440]) {
      await page.setViewportSize({width, height: 900});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    await page.locator('#btn-cancel-recorder').click();
    await page.waitForFunction(() => TapesTest.state.view === 'view-project');
    assert.equal(await page.evaluate(() => TapesTest.summary.sourceId), null);
    const names = await page.evaluate(() => {
      const T = TapesTest;
      const invalid = ['', '.wav', 'bad/name', 'CON', 'x'.repeat(81)];
      return {valid: T.validateRecordingName(' Example.wav '), rejected: invalid.map(name => {
        try { T.validateRecordingName(name); return false; } catch { return true; }
      })};
    });
    assert.equal(names.valid, 'Example'); assert.ok(names.rejected.every(Boolean));
    await page.evaluate(async () => {
      const T = TapesTest;
      const source = T.state.projects[0].recordings.find(r => r.fileName === 'First.wav');
      window.originalSummarySource = new Blob([await (await T.getRecordingBlob(T.state.projects[0], source)).arrayBuffer()]);
      await T.startRecorder(null, source.id);
      T.rec.pendingRawSamples = new Float32Array(4000).fill(.8);
      T.rec.pendingSampleRate = 8000;
      T.rec.pendingDuration = .5;
      T.showNewRecordingSave();
    });
    await page.locator('#btn-overwrite-summary').click();
    await page.locator('#modal-confirm').click();
    await page.waitForFunction(() => TapesTest.state.view === 'view-project');
    await page.evaluate(async () => {
      const T = TapesTest;
      const trash = await fixtureFolder.getDirectoryHandle('trash');
      const backup = await (await trash.getFileHandle('First.wav')).getFile();
      await T.verifyFileCopy(originalSummarySource, backup);
      const project = T.state.projects[0];
      const replaced = await T.getRecordingBlob(project, project.recordings.find(r => r.fileName === 'First.wav'));
      if (replaced.size !== 8044) throw Error('Summary replacement has wrong length');
      if (T.state.projects.some(p => p.name.toLowerCase() === 'trash')) throw Error('Trash appears as a project');
      const source = project.recordings.find(r => r.fileName === 'First.wav');
      await T.startRecorder(null, source.id);
      const writer = await source.handle.createWritable();
      await writer.write(T.encodeWAV(new Float32Array(2000).fill(.4), 8000));
      await writer.close();
      T.rec.pendingRawSamples = new Float32Array(1000).fill(.9);
      T.rec.pendingSampleRate = 8000;
      T.showNewRecordingSave();
      await T.saveRecording({fileName: T.summary.sourceFileName, overwrite: true});
      if (!T.rec.pendingRawSamples || !document.querySelector('#recording-name-error').textContent.includes('changed')) {
        throw Error('Changed original was not protected');
      }
      const current = await source.handle.getFile();
      if (current.size !== 4044) throw Error('Conflict overwrote current file');
      T.rec.pendingRawSamples = null;
      T.closeRecordingSaveDialog();
    });
    await page.locator('#btn-cancel-recorder').click();
    await page.waitForFunction(() => TapesTest.state.view === 'view-project');
    console.log('PASS: Summary overwrite backs up exact original bytes; changed source blocks overwrite and retains the take');
    const shortcutId = await page.evaluate(() => TapesTest.state.projects[0].recordings.find(r => r.fileName === 'Combined.wav').id);
    await page.locator(`[data-play-toggle="${shortcutId}"]`).click();
    await page.waitForFunction(() => !TapesTest.playerEl.paused);
    await page.locator('body').press('Space');
    await page.waitForFunction(() => TapesTest.playerEl.paused);
    await page.locator('body').press('Space');
    await page.waitForFunction(() => !TapesTest.playerEl.paused);
    assert.equal(await page.evaluate(() => TapesTest.isPlaybackSpace({code: 'Space', target: document.querySelector('#input-recording-name')})), false);
    console.log('PASS: Space toggles the last played recording and ignores text input');
    await page.evaluate(async () => {
      const T = TapesTest, project = T.state.projects[0];
      window.mergeOriginals = {};
      for (const name of ['Combined.wav', 'Second.wav']) {
        const recording = project.recordings.find(r => r.fileName === name);
        mergeOriginals[name] = new Blob([await (await T.getRecordingBlob(project, recording)).arrayBuffer()]);
      }
    });
    await page.locator('#btn-merge-recordings').click();
    await page.locator('[data-merge-select]').filter({hasText: 'Combined'}).click();
    await page.locator('[data-merge-select]').filter({hasText: 'Second'}).click();
    await page.locator('#btn-merge-selected').click();
    await page.waitForFunction(() => document.querySelector('#recording-save-dialog').open);
    await page.locator('#input-recording-name').fill('Merged and archived');
    await page.locator('#btn-save-merge-and-trash').click();
    assert.equal(await page.locator('#modal-backdrop').evaluate(el => el.open && el.classList.contains('centered')), true);
    await page.locator('#modal-confirm').click();
    await page.waitForFunction(() => TapesTest.state.view === 'view-project');
    await page.evaluate(async () => {
      const T = TapesTest, project = T.state.projects[0];
      const names = project.recordings.map(r => r.fileName).sort();
      if (names.join('|') !== 'First.wav|Merged and archived.wav') throw Error('Merge originals were not archived');
      const merged = await T.getRecordingBlob(project, project.recordings.find(r => r.fileName === 'Merged and archived.wav'));
      if (merged.size <= 44) throw Error('Merged WAV is empty');
      const trash = await fixtureFolder.getDirectoryHandle('trash');
      for (const [name, bytes] of Object.entries(mergeOriginals)) {
        await T.verifyFileCopy(bytes, await (await trash.getFileHandle(name)).getFile());
      }
    });
    console.log('PASS: Save-and-trash commits merged audio and preserves exact source bytes in trash');
    await page.evaluate(() => TapesTest.startRecorder(null));
    assert.equal(await page.locator('#recorder-project-name').textContent(), 'Merge project');
    await page.evaluate(async () => {
      const T = TapesTest, rec = T.rec;
      rec.active = true; rec.paused = true; rec.actualSampleRate = 8000;
      rec.chunks = [new Float32Array(40000).fill(.2), new Float32Array(40000).fill(.6)];
      rec.totalSamples = 80000;
      T.playPeek(5);
      const blob = await (await fetch(T.peekPlayer.src)).blob();
      if (blob.size !== 80044) throw Error('Peek does not contain the last five seconds');
      const bytes = new DataView(await blob.arrayBuffer());
      if (Math.abs(bytes.getInt16(44, true) / 32767 - .6) > .01) throw Error('Peek took the wrong samples');
      T.playPeek();
      const expanded = await (await fetch(T.peekPlayer.src)).blob();
      if (expanded.size !== 160044) throw Error('Second peek does not extend to ten seconds');
      const expandedBytes = new DataView(await expanded.arrayBuffer());
      if (Math.abs(expandedBytes.getInt16(44, true) / 32767 - .2) > .01) throw Error('Expanded peek took the wrong samples');
      if (rec.totalSamples !== 80000 || rec.chunks.length !== 2) throw Error('Peek changed captured audio');
      T.setRecorderPaused(false);
      if (rec.paused || T.peekPlayer.getAttribute('src')) throw Error('Resume did not stop preview');
      rec.active = false; rec.chunks = []; rec.totalSamples = 0;
    });
    await page.locator('#btn-cancel-recorder').click();
    await page.waitForFunction(() => TapesTest.state.view === 'view-project');
    console.log('PASS: Repeated peek expands from five to ten seconds, preserves captured audio, and stops on resume');
    await page.evaluate(async () => {
      TapesTest.state.tapesDirHandle = null;
      await (await navigator.storage.getDirectory()).removeEntry('merge-fixture', {recursive: true});
    });
    console.log('PASS: Summary setup/cancel, mobile layout, and WAV filename validation');
    assert.deepEqual(errors, [], 'Browser JavaScript errors');
  } finally {
    if (browser) await browser.close();
    await new Promise(r => server.close(r));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
