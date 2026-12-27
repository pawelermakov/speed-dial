import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { runSharedScenario, openExtension } from '../helpers/extension-driver.mjs';
import { uiAssertions } from '../helpers/ui-assertions.mjs';
import { switchDuringAccountLookup } from '../helpers/sync-helpers.mjs';
import {
  openData,
  dataClick,
  chooseBackup,
  captureBackup,
  reopenData,
  selectSections,
  openExport,
} from '../helpers/data-management-helpers.mjs';
const out = resolve('.browser-test/data-management');
await mkdir(out, { recursive: true });
async function check(name, { exec, until, key, resize, shot }) {
  await until(
    'return !!document.querySelector(".folder-root")&&!document.querySelector(".settings-trigger").disabled;',
  );
  await openData(exec, until);
  await openExport(exec, until);
  await selectSections(exec, ['Изображения закладок']);
  assert.equal(
    await exec(
      'return [...document.querySelectorAll(".data-management button")].find(e=>e.textContent.trim()==="Экспортировать").disabled;',
    ),
    true,
  );
  await dataClick(exec, 'Назад');
  await key('Escape');
  await until('return !document.querySelector(".data-management");');
  await exec(
    'window.api=globalThis.browser??chrome;window.errors=[];addEventListener("error",e=>errors.push(e.message));addEventListener("unhandledrejection",e=>errors.push(String(e.reason)));window.confirm=()=>{throw Error("System confirmation");};const {rootFolderId}=await api.storage.local.get("rootFolderId");window.source=(await api.bookmarks.create({parentId:rootFolderId,title:"Backup source"})).id;window.destination=(await api.bookmarks.create({parentId:rootFolderId,title:"Restore here"})).id;window.idA=(await api.bookmarks.create({parentId:source,title:"example.com",url:"https://example.com/"})).id;window.folderA=(await api.bookmarks.create({parentId:source,title:"Folder A"})).id;window.idB=(await api.bookmarks.create({parentId:folderA,title:"Duplicate",url:"https://example.com/"})).id;await api.bookmarks.create({parentId:source,title:"Empty folder"});window.testDB=await new Promise(resolve=>{const r=indexedDB.open("SpeedDialX");r.onsuccess=()=>resolve(r.result);});window.image=async color=>{const c=document.createElement("canvas");c.width=16;c.height=16;c.getContext("2d").fillStyle=color;c.getContext("2d").fillRect(0,0,16,16);return new Promise(r=>c.toBlob(r,"image/png"));};const red=await image("#ff0000"),blue=await image("#0000ff");await new Promise((resolve,reject)=>{const tx=testDB.transaction(["tileAssets","assets","autoNames"],"readwrite");tx.objectStore("tileAssets").put({bookmarkId:idA,url:"https://example.com/",thumbnail:red,favicon:red});tx.objectStore("tileAssets").put({bookmarkId:idB,url:"https://example.com/",thumbnail:blue});tx.objectStore("assets").put({key:"background",blob:blue});tx.objectStore("autoNames").put({bookmarkId:idA,url:"https://example.com/",token:"local-only"});tx.oncomplete=resolve;tx.onerror=reject;});await api.storage.local.set({rootFolderId:source});',
  );
  await until(
    'return document.querySelector(".folder-root")?.textContent.trim()==="Backup source";',
  );
  await openData(exec, until);
  assert.equal(await exec('return document.querySelectorAll("dialog[open]").length;'), 1);
  assert.equal(await exec('return !!document.querySelector(".settings");'), false);
  assert.equal(
    await exec('return document.querySelectorAll("textarea,.confirmation-dialog").length;'),
    0,
  );
  const backup = await captureBackup(exec, until);
  await exec(
    'window.duplicateFolders=[];const parent=(await api.bookmarks.get(source))[0].parentId;for(const title of ["Import target","Import target","Import target (2)"])duplicateFolders.push(await api.bookmarks.create({parentId:parent,title}));',
  );
  await exec(
    'window.bitmapOriginal=window.createImageBitmap;window.createImageBitmap=(...args)=>new Promise((resolve,reject)=>{window.releaseBitmap=()=>bitmapOriginal(...args).then(resolve,reject);});',
  );
  await openExport(exec, until);
  assert.equal(
    await exec('return document.querySelector(".data-management h3").textContent.trim();'),
    'Будет экспортировано:',
  );
  assert.equal(
    await exec(
      'return [...document.querySelectorAll(".export-summary .backup-option")].every(label=>label.getBoundingClientRect().height>=44&&label.querySelector("input").labels.length);',
    ),
    true,
  );
  await exec('document.querySelector(".export-summary input").focus();');
  await key('Space');
  assert.equal(
    await exec('return document.querySelector(".export-summary input").checked;'),
    false,
  );
  await key('Space');
  assert.equal(await exec('return document.querySelector(".export-summary input").checked;'), true);
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".export-summary .backup-detail")].map(e=>e.textContent.trim());',
    ),
    ['Закладки: 2 · Папки: 2', 'Эскизы: 2 · Иконки сайтов: 1'],
  );
  await exec(
    'window.afterPreview=(await api.bookmarks.create({parentId:source,title:"After preview",url:"https://after-preview.example/"})).id;',
  );
  await dataClick(exec, 'Экспортировать');
  await dataClick(exec, 'Экспортировать');
  await until(
    'return typeof releaseBitmap==="function"&&document.querySelector(".modal .close").disabled;',
  );
  await key('Escape');
  assert.equal(await exec('return !!document.querySelector(".data-management");'), true);
  await exec('window.createImageBitmap=bitmapOriginal;releaseBitmap();');
  await until(
    'return document.querySelector(".data-management [role=status]")?.textContent.includes("запущено");',
  );
  assert.equal(
    await exec('return document.querySelector(".data-result h3").textContent.trim();'),
    'Экспорт завершён',
  );
  assert.equal(
    await exec(
      'return document.querySelector(".data-result [role=status] .sr-only").textContent.includes("Экспортированы 3 изображения");',
    ),
    true,
  );
  assert.equal(
    await exec(
      'return JSON.parse(await (await fetch(backupDownload.url)).text()).entries.some(row=>row.title==="After preview");',
    ),
    false,
  );
  await exec('await api.bookmarks.remove(afterPreview);');
  await shot(name + '-export-result');
  await reopenData(exec, until);

  assert.equal(backup.version, 3);
  assert.deepEqual(
    backup.entries.map((e) => e.title),
    ['example.com', 'Folder A', 'Empty folder'],
  );
  assert.ok(backup.entries[0].autoName);
  assert.notEqual(backup.entries[0].thumbnail, backup.entries[1].children[0].thumbnail);
  assert.ok(backup.background);
  assert.ok(!JSON.stringify(backup).includes('local-only'));
  assert.match(await exec('return backupDownload.name;'), /^speed-dial-backup-.*.json$/);
  await chooseBackup(exec, { ...backup, version: 99 });
  await until(
    'return document.querySelector(".data-management [role=alert]")?.textContent.includes("версии 3");',
  );
  assert.equal(await exec('return (await api.bookmarks.getChildren(destination)).length;'), 0);
  await chooseBackup(exec, { ...backup, background: 'data:image/png;base64,PHN2Zy8+' });
  await until(
    'return document.querySelector(".data-management [role=alert]")?.textContent.includes("растровому");',
  );
  await chooseBackup(exec, backup, 'complete-backup.json');
  await until('return !!document.querySelector("#import-destination");');
  await exec(`const select=document.querySelector("#import-destination");
    select.value=destination;select.dispatchEvent(new Event("change",{bubbles:true}));
    await api.bookmarks.update(destination,{title:'Moved after preview'});`);
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-management [role=alert]")?.textContent.includes("Папка изменена");',
  );
  assert.equal(await exec('return (await api.bookmarks.getChildren(destination)).length;'), 0);
  await until(
    'return document.querySelector("#import-destination").selectedOptions[0]?.textContent.includes("Moved after preview");',
  );
  await dataClick(exec, 'Назад');
  await exec('await api.bookmarks.update(destination,{title:"Restore here"});');
  // The same label can refer to different parents. Also change the folder
  // after the confirmation read has taken its snapshot.
  await exec(
    'window.home=(await api.bookmarks.create({parentId:duplicateFolders[0].id,title:"Home"})).id;',
  );
  const simple = { version: 3, entries: [{ title: 'Test entry', url: 'https://audit.invalid/' }] };
  // A new literal suffix can take over the preview label without moving the selected folder.
  await chooseBackup(exec, simple);
  await until('return !!document.querySelector("#import-destination");');
  await exec(`const e=document.querySelector("#import-destination");
    window.conflict=await api.bookmarks.create({parentId:duplicateFolders[1].parentId,title:"Import target (3)"});
    e.value=duplicateFolders[1].id;e.dispatchEvent(new Event("change",{bubbles:true}));`);
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-management [role=alert]")?.textContent.includes("Выберите папку заново")&&!document.querySelector("#import-destination").disabled;',
  );
  assert.equal(await exec('return document.querySelector("#import-destination").value;'), '');
  assert.deepEqual(await exec('return api.bookmarks.getChildren(duplicateFolders[1].id);'), []);
  await exec(`const e=document.querySelector("#import-destination");
    e.value=conflict.id;e.dispatchEvent(new Event("change",{bubbles:true}));`);
  await dataClick(exec, 'Импортировать');
  await until('return !!document.querySelector(".result-stats");');
  assert.deepEqual(
    await exec('return (await api.bookmarks.getChildren(conflict.id)).map(row=>row.url);'),
    [simple.entries[0].url],
  );
  await exec('await api.bookmarks.removeTree(conflict.id);');
  await reopenData(exec, until);
  for (const duringRead of [false, true]) {
    await chooseBackup(exec, simple);
    await until('return !!document.querySelector("#import-destination");');
    await exec(
      `const e=document.querySelector("#import-destination");
      e.value=home;e.dispatchEvent(new Event("change",{bubbles:true}));
      if(!arguments[0]) await api.bookmarks.move(home,{parentId:duplicateFolders[1].id});
      else {
        const get=api.bookmarks.getTree.bind(api.bookmarks);
        api.bookmarks.getTree=async()=>{
          api.bookmarks.getTree=get;
          const snapshot=await get();
          await api.bookmarks.update(home,{title:"Moved during read"});
          return snapshot;
        };
      }`,
      duringRead,
    );
    await dataClick(exec, 'Импортировать');
    await until(
      'return document.querySelector(".data-management [role=alert]")?.textContent.includes("Папка изменена");',
    );
    assert.deepEqual(await exec('return api.bookmarks.getChildren(home);'), []);
    await dataClick(exec, 'Назад');
  }
  await chooseBackup(exec, simple);
  await until('return !!document.querySelector("#import-destination");');
  await exec(`const e=document.querySelector("#import-destination");
    e.value=home;e.dispatchEvent(new Event("change",{bubbles:true}));
    await api.bookmarks.removeTree(home);
    window.retryButton=()=>[...document.querySelectorAll(".data-management button")].find(b=>b.textContent.trim()==="Импортировать");`);
  await dataClick(exec, 'Импортировать');
  await until(
    'return !!document.querySelector(".data-management [role=alert]")&&!document.querySelector("#import-destination").disabled;',
  );
  assert.equal(await exec('return document.querySelector("#import-destination").value;'), '');
  assert.equal(await exec('return retryButton().disabled;'), true);
  await exec(
    'retryButton().click();const e=document.querySelector("#import-destination");e.value=destination;e.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await until('return !retryButton().disabled;');
  await dataClick(exec, 'Импортировать');
  await until('return !!document.querySelector(".result-stats");');
  assert.deepEqual(
    await exec('return (await api.bookmarks.getChildren(destination)).map(n=>n.title);'),
    ['Test entry'],
  );
  await exec('await api.bookmarks.remove((await api.bookmarks.getChildren(destination))[0].id);');
  await reopenData(exec, until);
  await chooseBackup(exec, backup, 'complete-backup.json');
  await until('return !!document.querySelector("#import-destination");');
  assert.equal(
    await exec('return document.querySelector(".data-management h3").textContent.trim();'),
    'Будет импортировано:',
  );
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".import-summary .backup-option>span")].map(e=>e.firstChild.textContent.trim());',
    ),
    ['Закладки и папки', 'Изображения закладок', 'Настройки', 'Фон'],
  );
  assert.equal(
    await exec('return document.querySelectorAll(".import-summary input:checked").length;'),
    4,
  );
  assert.deepEqual(
    await exec(
      'return duplicateFolders.map(row=>[...document.querySelector("#import-destination").options].find(option=>option.value===row.id).textContent.split(" / ").at(-1));',
    ),
    ['Import target', 'Import target (3)', 'Import target (2)'],
  );
  await resize(320, 800);
  assert.equal(
    await exec(
      'return document.querySelector(".data-management").closest("dialog").scrollWidth<=innerWidth;',
    ),
    true,
  );
  assert.equal(
    await exec(
      'const modal=document.querySelector(".modal");return modal.scrollWidth<=modal.clientWidth;',
    ),
    true,
  );
  await shot(name + '-import-preview-320');

  assert.equal(
    await exec(
      'return document.querySelector(".data-management").textContent.includes("Браузер может синхронизировать изменения");',
    ),
    false,
  );
  await dataClick(exec, 'Назад');
  assert.equal(await exec('return (await api.bookmarks.getChildren(destination)).length;'), 0);
  for (const theme of ['light', 'dark'])
    for (const width of [320, 360, 1280]) {
      await exec(
        'const {settings}=await api.storage.local.get("settings");await api.storage.local.set({settings:{value:{...(settings?.value??arguments[1]),theme:arguments[0]}}});',
        theme,
        backup.settings,
      );
      await until('return document.documentElement.dataset.theme===' + JSON.stringify(theme) + ';');
      await resize(width, 800);
      await shot(name + '-' + theme + '-' + width + '-home');
      assert.equal(
        await exec(
          'const d=document.querySelector(".data-management").closest("dialog");return d.scrollWidth<=innerWidth&&[...d.querySelectorAll("button")].every(e=>e.getBoundingClientRect().right<=innerWidth);',
        ),
        true,
      );
      await dataClick(exec, 'Сбросить настройки и кэш');
      assert.equal(
        await exec(
          'return !document.querySelector(".confirmation-dialog")&&!!document.querySelector(".data-management");',
        ),
        true,
      );
      await shot(name + '-' + theme + '-' + width + '-reset');
      await dataClick(exec, 'Отмена');
    }
  await chooseBackup(exec, backup);
  await until('return !!document.querySelector("#import-destination");');
  await exec(
    'const e=document.querySelector("#import-destination");e.value=destination;e.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await shot(name + '-import');
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-management [role=status]")?.textContent.includes("Добавлены 2 закладки. Добавлены 2 папки");',
  );
  assert.equal(
    await exec('return !document.querySelector(".data-management [role=alert]");'),
    true,
  );
  await until('return document.activeElement?.textContent.trim()==="Готово";');
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".result-stats dd")].map(e=>Number(e.textContent));',
    ),
    [2, 2, 3],
  );
  await shot(name + '-import-result');
  assert.equal(
    await exec(
      'const rows=await api.bookmarks.getChildren(destination);const a=rows[0],b=(await api.bookmarks.getChildren(rows[1].id))[0];const get=(id)=>new Promise(r=>{const q=testDB.transaction("tileAssets").objectStore("tileAssets").get([id,"https://example.com/"]);q.onsuccess=()=>r(q.result);});const x=await get(a.id),y=await get(b.id);return a.id!==idA&&b.id!==idB&&String(new Uint8Array(await x.thumbnail.arrayBuffer()))!==String(new Uint8Array(await y.thumbnail.arrayBuffer()));',
    ),
    true,
  );

  await exec(
    'window.beforeRepeat=JSON.stringify((await api.bookmarks.getSubTree(destination))[0]);await new Promise((resolve,reject)=>{const tx=testDB.transaction("tileAssets","readwrite");tx.objectStore("tileAssets").clear();tx.oncomplete=resolve;tx.onerror=reject;});',
  );
  await reopenData(exec, until);
  await chooseBackup(exec, backup);
  await until('return !!document.querySelector("#import-destination");');
  await exec(
    'const e=document.querySelector("#import-destination");e.value=destination;e.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-management [role=status]")?.textContent.includes("Восстановлены 3 изображения. Настройки и фон применены.");',
  );
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".result-stats div")].map(e=>e.textContent.trim());',
    ),
    ['Изображения3'],
  );
  assert.equal(
    await exec(
      'return document.querySelector(".data-management [role=status]").textContent.includes(": 0");',
    ),
    false,
  );
  assert.equal(
    await exec(
      'return JSON.stringify((await api.bookmarks.getSubTree(destination))[0])===beforeRepeat;',
    ),
    true,
  );
  await exec(
    'window.restoredRows=await new Promise(r=>{const q=testDB.transaction("tileAssets").objectStore("tileAssets").getAll();q.onsuccess=()=>r(q.result);});',
  );
  assert.equal(await exec('return restoredRows.length;'), 2);
  await exec('await api.storage.local.set({rootFolderId:destination});');
  await until(
    'return document.querySelector(".folder-root")?.textContent.trim()==="Restore here";',
  );
  await reopenData(exec, until);
  await openExport(exec, until);
  await selectSections(exec, []);
  assert.equal(
    await exec(
      'return [...document.querySelectorAll(".data-management button")].find(e=>e.textContent.trim()==="Экспортировать").disabled;',
    ),
    true,
  );
  await selectSections(exec, ['Изображения закладок']);
  await resize(320, 800);
  await shot(name + '-export-images-320');
  await exec('window.backupDownload=null;');
  assert.equal(await exec('return window.backupDownload;'), null);
  // Simulate a cache that became unreadable after the preview was prepared.
  await exec(
    'window.readBlob=Blob.prototype.arrayBuffer;Blob.prototype.arrayBuffer=async()=>new ArrayBuffer(0);',
  );
  try {
    await dataClick(exec, 'Экспортировать');
    await until(
      'return document.querySelector(".data-management").textContent.includes("Нет данных для экспорта");',
    );
    assert.equal(await exec('return window.backupDownload;'), null);
  } finally {
    await exec('Blob.prototype.arrayBuffer=readBlob;');
  }
  await dataClick(exec, 'Экспортировать');
  await until(
    'return !!backupDownload&&document.querySelector(".data-management [role=status]")?.textContent.includes("запущено");',
  );
  const imagesOnly = await exec(
    'return JSON.parse(await (await fetch(backupDownload.url)).text());',
  );
  assert.equal(imagesOnly.bookmarks, false);
  assert.equal(Object.hasOwn(imagesOnly, 'settings'), false);
  assert.equal(Object.hasOwn(imagesOnly, 'background'), false);
  assert.ok(imagesOnly.entries.length);
  await exec('await api.storage.local.set({rootFolderId:source});');
  await until(
    'return document.querySelector(".folder-root")?.textContent.trim()==="Backup source";',
  );
  await reopenData(exec, until);
  await chooseBackup(exec, imagesOnly);
  await until('return !!document.querySelector("#import-destination");');
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".backup-option input")].map(e=>({checked:e.checked,disabled:e.disabled}));',
    ),
    [
      { checked: false, disabled: true },
      { checked: true, disabled: false },
      { checked: false, disabled: true },
      { checked: false, disabled: true },
    ],
  );
  await selectSections(exec, []);
  assert.equal(
    await exec(
      'return [...document.querySelectorAll(".data-management button")].find(e=>e.textContent.trim()==="Импортировать").disabled;',
    ),
    true,
  );
  await selectSections(exec, ['Изображения закладок']);
  await exec(
    'const e=document.querySelector("#import-destination");e.value=destination;e.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await shot(name + '-import-images-320');
  await dataClick(exec, 'Импортировать');
  await until('return !!document.querySelector(".data-result");');
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".result-stats div")].map(e=>e.textContent.trim());',
    ),
    ['Изображения3'],
  );
  assert.equal(
    await exec(
      'return document.querySelector(".data-result").textContent.includes("Настройки и фон применены");',
    ),
    false,
  );
  assert.equal(
    await exec(
      'return JSON.stringify((await api.bookmarks.getSubTree(destination))[0])===beforeRepeat;',
    ),
    true,
  );
  await reopenData(exec, until);
  await chooseBackup(exec, backup);
  await until('return !!document.querySelector(".import-summary");');
  await selectSections(exec, ['Закладки и папки']);
  await exec(
    'const e=document.querySelector("#import-destination");e.value=destination;e.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-result")?.textContent.includes("Новых данных нет.");',
  );
  assert.equal(await exec('return !!document.querySelector(".result-stats");'), false);
  await reopenData(exec, until);
  await openExport(exec, until);
  await selectSections(exec, ['Настройки']);
  await exec('window.backupDownload=null;');
  await dataClick(exec, 'Экспортировать');
  await until(
    'return !!backupDownload&&document.querySelector(".data-management [role=status]")?.textContent.includes("запущено");',
  );
  const settingsOnly = await exec(
    'return JSON.parse(await (await fetch(backupDownload.url)).text());',
  );
  assert.equal(settingsOnly.bookmarks, false);
  assert.deepEqual(settingsOnly.entries, []);
  assert.equal(Object.hasOwn(settingsOnly, 'background'), false);
  assert.ok(settingsOnly.settings);
  await reopenData(exec, until);
  await chooseBackup(exec, settingsOnly);
  await until('return !!document.querySelector(".import-summary");');
  assert.equal(await exec('return !!document.querySelector("#import-destination");'), false);
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-result [role=status]")?.textContent.includes("Настройки применены.");',
  );
  assert.equal(await exec('return !!document.querySelector(".result-stats");'), false);
  await reopenData(exec, until);
  await chooseBackup(exec, {
    ...backup,
    entries: [
      { title: 'Partial saved', url: 'https://partial.example/' },
      { title: 'Stop here', url: 'https://stop.example/' },
    ],
  });
  await until('return !!document.querySelector("#import-destination");');
  assert.equal(
    await exec('return document.querySelector("#import-destination").value;'),
    await exec('return source;'),
  );
  await exec(
    'const e=document.querySelector("#import-destination");e.value=destination;e.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await exec(
    'window.originalCreate=api.bookmarks.create;api.bookmarks.create=async input=>{if(input.title==="Stop here")throw Error("Controlled partial import");return originalCreate.call(api.bookmarks,input);};',
  );
  await dataClick(exec, 'Импортировать');
  await until(
    'return document.querySelector(".data-management [role=alert]")?.textContent.includes("Controlled partial import");',
  );
  assert.ok(
    (
      await exec('return document.querySelector(".data-management [role=status]").textContent;')
    ).includes('Добавлена 1 закладка.'),
  );
  assert.deepEqual(
    await exec(
      'return [...document.querySelectorAll(".result-stats div")].map(e=>e.textContent.trim());',
    ),
    ['Закладки1'],
  );
  assert.equal(
    await exec(
      'return document.querySelector(".data-management [role=status]").textContent.includes("Настройки и фон применены");',
    ),
    false,
  );
  await exec('api.bookmarks.create=originalCreate;');
  for (const theme of ['light', 'dark'])
    for (const width of [320, 360, 1280]) {
      await exec(
        'const {settings}=await api.storage.local.get("settings");await api.storage.local.set({settings:{value:{...settings.value,theme:arguments[0]}}});',
        theme,
      );
      await until('return document.documentElement.dataset.theme===' + JSON.stringify(theme) + ';');
      await resize(width, 800);
      assert.equal(
        await exec(
          'const d=document.querySelector(".data-result").closest("dialog");return d.scrollWidth<=innerWidth;',
        ),
        true,
      );
      await shot(name + '-' + theme + '-' + width + '-partial-result');
    }

  await key('Escape');
  await until('return !document.querySelector(".data-management");');
  await until('return document.activeElement?.matches(".settings-trigger");');
  await openData(exec, until);
  await dataClick(exec, 'Сбросить настройки и кэш');
  await key('Escape');
  await until('return !document.querySelector(".data-management");');
  assert.equal(
    await exec(
      'return await new Promise(r=>{const q=testDB.transaction("tileAssets").objectStore("tileAssets").count();q.onsuccess=()=>r(q.result);});',
    ),
    2,
  );
  await openData(exec, until);
  await dataClick(exec, 'Сбросить настройки и кэш');
  await dataClick(exec, 'Сбросить');
  await until(
    'return document.querySelector(".data-management [role=status]")?.textContent.includes("Закладки и выбранная папка сохранены");',
  );
  await shot(name + '-reset-result');
  await until('return document.activeElement?.textContent.trim()==="Готово";');
  assert.equal(await exec('return (await api.bookmarks.getChildren(destination)).length;'), 4);
  assert.equal(
    await exec('return (await api.storage.local.get("rootFolderId")).rootFolderId;'),
    await exec('return source;'),
  );
  assert.equal(
    await exec(
      'return await new Promise(r=>{const q=testDB.transaction("tileAssets").objectStore("tileAssets").count();q.onsuccess=()=>r(q.result);});',
    ),
    0,
  );
  await dataClick(exec, 'Готово');
  await until('return !document.querySelector(".data-management");');
  await until('return document.activeElement?.matches(".settings-trigger");');
  await openData(exec, until);
  assert.deepEqual(await exec('return errors;'), []);
  console.log(
    'PASS ' +
      name +
      ': complete/selected backup sections, settings-only and image-only transfer, empty-selection guard, repeat import restores images without duplicate bookmarks/folders, duplicate-URL images/new IDs, version rejection, decode rejection, cancel, busy/double-click/Escape, partial import, explicit destination, embedded reset, focus, themes and 320/360/1280',
  );
  return backup;
}

async function checkInterruptedImport(driver, exec, until, backup) {
  const retry = () =>
    driver.evaluate(() =>
      (globalThis.browser ?? chrome).runtime.sendMessage({
        type: 'settings-sync',
        action: 'retry',
      }),
    );
  const readState = () =>
    driver.evaluate(async () => {
      const api = globalThis.browser ?? chrome;
      const local = await api.storage.local.get([
        'settings',
        'settingsSyncOutbox.v1',
        'settingsSyncUnassigned.v1',
      ]);
      const sync = await api.storage.sync.get('settings.v1.width');
      return {
        local: local.settings?.value.width,
        sync: sync['settings.v1.width'],
        pending: local['settingsSyncOutbox.v1'] ?? null,
        unassigned: local['settingsSyncUnassigned.v1'] ?? null,
      };
    });
  const original = { local: 72, sync: 72, pending: null, unassigned: null };
  assert.equal((await retry())?.ok, true);
  await driver.evaluate(() =>
    (globalThis.browser ?? chrome).storage.sync.set({ 'settings.v1.width': 72 }),
  );
  await driver.poll(readState).toEqual(original);
  await driver.reload();
  await openData(exec, until);

  const background = await driver.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const context = canvas.getContext('2d');
    context.fillStyle = '#00ff00';
    context.fillRect(0, 0, 16, 16);
    return canvas.toDataURL('image/png');
  });
  assert.ok(backup.background);
  assert.notEqual(background, backup.background);
  await chooseBackup(exec, {
    version: 3,
    bookmarks: false,
    entries: [],
    settings: { ...backup.settings, width: 81 },
    background,
  });
  await until('return !!document.querySelector(".import-summary");');
  await driver.evaluate(() => {
    const prototype = window.IDBObjectStore.prototype;
    const put = prototype.put;
    prototype.put = function (item, ...args) {
      if (this.name === 'assets' && item?.key === 'background') {
        window.document.documentElement.dataset.testBackgroundWritePaused = 'true';
        // Leave the write pending until this page unloads.
        return {};
      }
      return put.call(this, item, ...args);
    };
  });
  await dataClick(exec, 'Импортировать');
  await until('return document.documentElement.dataset.testBackgroundWritePaused === "true";');
  const interrupted = await readState();

  await driver.reload();
  assert.equal((await retry())?.ok, true);
  assert.deepEqual(await readState(), original);
  assert.deepEqual(interrupted, original);
  await openData(exec, until);
  const restored = await captureBackup(exec, until);
  assert.equal(restored.background, backup.background);
}

async function checkResetAccountChange(driver, exec, until, backup) {
  const setAccount = (id) =>
    driver.evaluate((id) => chrome.storage.local.set({ resetAccount: id }), id);
  const mockIdentity = (api = globalThis.chrome) => {
    api.permissions.contains = async () => true;
    api.identity.getProfileUserInfo = async () => {
      const { resetAccount } = await api.storage.local.get('resetAccount');
      if (typeof window !== 'undefined') window.lastResetAccount = resetAccount;
      return { id: resetAccount, email: resetAccount + '@example.invalid' };
    };
  };
  const retry = () =>
    driver.evaluate(() => chrome.runtime.sendMessage({ type: 'settings-sync', action: 'retry' }));
  const readState = () =>
    driver.evaluate(async () => ({
      local: await chrome.storage.local.get([
        'rootFolderId',
        'settings',
        'settingsSyncOutbox.v1',
        'settingsSyncUnassigned.v1',
      ]),
      sync: await chrome.storage.sync.get(null),
      bookmarks: await chrome.bookmarks.getTree(),
    }));

  await setAccount('reset-a');
  await driver.evaluateBackground(mockIdentity);
  await driver.evaluate(mockIdentity);
  assert.equal((await retry())?.ok, true);
  const original = await readState();
  assert.equal(original.sync['settings.v1.width'], 72);
  await chooseBackup(exec, {
    version: 3,
    bookmarks: false,
    entries: [],
    settings: { ...backup.settings, width: 81 },
  });
  await until('return !!document.querySelector(".import-summary");');
  await switchDuringAccountLookup(
    driver,
    () => dataClick(exec, 'Импортировать'),
    () => setAccount('reset-b'),
  );
  await uiAssertions(driver).containsText(
    '.data-management [role=alert]',
    'Аккаунт Sync изменился или недоступен. Выберите файл повторно',
  );
  assert.equal((await retry())?.ok, true);
  assert.deepEqual(await readState(), original);
  await dataClick(exec, 'Назад');
  await dataClick(exec, 'Сбросить настройки и кэш');
  await until(
    'return document.querySelector(".data-management h3")?.textContent.includes("Сбросить");',
  );
  await switchDuringAccountLookup(
    driver,
    () => dataClick(exec, 'Сбросить'),
    () => setAccount('reset-a'),
  );
  await uiAssertions(driver).containsText(
    '.data-management [role=alert]',
    'Подтвердите сброс повторно',
  );
  assert.equal((await retry())?.ok, true);
  assert.deepEqual(await readState(), original);
  await driver.evaluate(() => {
    void navigator.locks.request(
      'speed-dial-data',
      () =>
        new Promise((release) => {
          window.releaseResetLock = release;
        }),
    );
  });
  await until('return typeof window.releaseResetLock === "function";');
  try {
    await driver.evaluate(() => delete window.lastResetAccount);
    await dataClick(exec, 'Сбросить');
    await until('return window.lastResetAccount === "reset-a";');
    await setAccount('reset-b');
    await driver.evaluate(() => chrome.storage.sync.set({ 'settings.v1.width': 98 }));
  } finally {
    await driver.evaluate(() => window.releaseResetLock());
  }

  await until('return !!document.querySelector(".data-management [role=alert], .data-result");');
  const dialogState = await exec(
    'return {error:document.querySelector(".data-management [role=alert]")?.textContent.trim(),complete:!!document.querySelector(".data-result")};',
  );
  assert.equal((await retry())?.ok, true);
  original.local.settings.value.width = 98;
  original.sync['settings.v1.width'] = 98;
  assert.deepEqual(await readState(), original);
  assert.deepEqual(dialogState, {
    error: 'Аккаунт Sync изменился или недоступен. Подтвердите сброс повторно.',
    complete: false,
  });

  await dataClick(exec, 'Отмена');
  const restored = await captureBackup(exec, until);
  assert.equal(restored.background, backup.background);
  assert.deepEqual(restored.entries, backup.entries);
}

await runSharedScenario('data-management', async (browser, driver) => {
  const { exec, click, download, shot, caseDone } = driver,
    ui = uiAssertions(driver);
  const backup = await check(browser, driver);
  caseDone('backup-behavior');
  await exec('HTMLAnchorElement.prototype.click=backupOriginalClick;');
  const file = await download(async () => {
    await click('button[aria-label="Экспорт"]');
    await click(await ui.byText('.data-management button', 'Экспортировать'));
  });
  assert.match(file.filename, /^speed-dial-backup-.*[.]json$/);
  assert.equal(JSON.parse(file.bytes.toString()).version, 3);
  // Exercise the native download adapter twice with the same target filename.
  // Deleting its previous file must not make the next download invisible.
  for (let attempt = 0; attempt < 2; attempt++) {
    const repeated = await download(() =>
      driver.evaluate(() => {
        const url = URL.createObjectURL(
          new Blob(['{"repeat":true}'], { type: 'application/json' }),
        );
        const link = document.createElement('a');
        link.href = url;
        link.download = 'native-repeat.json';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }),
    );
    assert.equal(repeated.filename, 'native-repeat.json');
    assert.deepEqual(JSON.parse(repeated.bytes.toString()), { repeat: true });
  }
  caseDone('native-download');
  const fresh = await openExtension(browser);
  try {
    const freshExec = (body, ...args) =>
      fresh.evaluate(
        new Function('args', 'return (async function(){' + body + '}).apply(null,args)'),
        args,
      );
    const freshUntil = (body) => fresh.poll(() => freshExec(body)).toBeTruthy();
    await fresh.ready();
    await openData(freshExec, freshUntil);
    const path = resolve(
      out,
      `native-import-${browser}-${crypto.randomUUID()}`,
      'complete-backup.json',
    );
    await mkdir(resolve(path, '..'), { recursive: true });
    await writeFile(path, JSON.stringify(backup));
    await fresh.setInputFiles('.data-management input[type=file]', path);
    const target = uiAssertions(fresh);
    await fresh.click(await target.byText('.data-management button', 'Импортировать'));
    await freshUntil(
      'return document.querySelector(".data-management [role=status]")?.textContent.includes("Добавлены 2 закладки. Добавлены 2 папки");',
    );
    assert.equal(
      await freshExec('return !!document.querySelector(".data-management [role=alert]");'),
      false,
    );
    assert.equal(
      await freshExec(
        'const api=globalThis.browser??chrome,root=(await api.storage.local.get("rootFolderId")).rootFolderId,rows=await api.bookmarks.getChildren(root);return rows.some(e=>e.title==="example.com")&&rows.some(e=>e.title==="Folder A");',
      ),
      true,
    );
    await shot('fresh-profile', { targetDriver: fresh });
    assert.deepEqual(await fresh.errors(), []);
    caseDone('native-clean-profile-import');
    await reopenData(freshExec, freshUntil);
    const nativeRows = [
      {
        title: 'Browser settings',
        url: browser === 'chrome' ? 'chrome://settings/' : 'about:config',
      },
      { title: 'Local manual', url: 'file:///C:/Manual%20v2.pdf' },
    ];
    await freshExec(
      'const api=globalThis.browser??chrome,{rootFolderId}=await api.storage.local.get("rootFolderId");for(const row of args[0])await api.bookmarks.create({...row,parentId:rootFolderId});',
      nativeRows,
    );
    const mixed = await captureBackup(freshExec, freshUntil);
    assert.deepEqual(
      mixed.entries.filter((row) => nativeRows.some(({ title }) => title === row.title)),
      nativeRows,
    );
    await checkInterruptedImport(fresh, freshExec, freshUntil, mixed);
    if (browser === 'chrome') await checkResetAccountChange(fresh, freshExec, freshUntil, mixed);
  } finally {
    await fresh.close();
  }
  assert.deepEqual(await driver.errors(), []);
  console.log(
    'PASS ' +
      browser +
      ' native JSON download/filename and complete backup restored through native file input in a clean profile',
  );
});
