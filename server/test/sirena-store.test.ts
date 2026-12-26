import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { markAsUntransferable } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { db, initDatabase, getSetting } from '../src/db/index.js';
import { EventService } from '../src/services/event.service.js';
import { exportSirenaSnapshot, openSirenaStore, sirenaFile } from '../src/services/sirena-store.js';
import { PanelArchiveService } from '../src/services/panel-archive.service.js';
import { deriveMigrationKeys, generateMigrationCode, openArchive, openArchiveStaged, sealArchive } from '../src/utils/migration-archive.js';
import { newDataDir, cleanupDataDirs, runCli } from './helpers/migration-cli.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { startTestServer } from './test-app.js';

let env: TestEnv;
const marker='plg_sirena_separate_database';
beforeAll(async ()=>{
  initDatabase();
  env=await startTestServer();
});
afterAll(async ()=>{
  await env.close();
  cleanupDataDirs();
});

function fixture() {
  const dir=newDataDir();
  const source=path.join(dir,'panel #.db'),target=path.join(dir,'sirena.db');
  const panel=new DatabaseSync(source);
  panel.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE servers(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO servers VALUES(15,'Alpha');
    CREATE TABLE plg_sirena_alerts(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT);
    CREATE TABLE plg_sirena_notes(alert_id INTEGER REFERENCES plg_sirena_alerts(id) ON DELETE CASCADE,note TEXT);
    CREATE INDEX idx_alerts_ts ON plg_sirena_alerts(ts);
    INSERT INTO plg_sirena_alerts(ts) VALUES('t'),('old');
    DELETE FROM plg_sirena_alerts WHERE id=2;
    INSERT INTO plg_sirena_notes VALUES(1,'содержимое');`);
  return {source,target,panel};
}

describe('Выделенная база Sirena',()=>{
  it('переносит журнал, индексы, ссылки и AUTOINCREMENT, оставляет реестр только для чтения',()=>{
    const {source,target,panel}=fixture();
    try {
      const current=openSirenaStore(panel,source,target);
      try {
        expect(panel.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'plg_sirena_*'").all()).toHaveLength(0);
        expect(current.db.prepare('SELECT * FROM plg_sirena_notes').get()).toEqual({alert_id:1,note:'содержимое'});
        expect(current.db.prepare("SELECT name FROM main.sqlite_master WHERE name='idx_alerts_ts'").get()).toBeDefined();
        expect(current.db.prepare('SELECT name FROM servers WHERE id=15').get()?.name).toBe('Alpha');
        expect(()=>current.db.exec("UPDATE panel.servers SET name='forbidden'")).toThrow(/readonly/i);
        expect(current.db.prepare("INSERT INTO plg_sirena_alerts(ts) VALUES('new')").run().lastInsertRowid).toBe(3);
        expect(()=>current.transaction(()=>{
          current.db.exec('DELETE FROM plg_sirena_alerts');
          current.transaction(()=>{throw new Error('test');});
        })).toThrow('test');
        expect(current.db.prepare('SELECT count(*) n FROM plg_sirena_notes').get()?.n).toBe(1);
        expect(current.db.prepare('PRAGMA main.journal_mode').get()?.journal_mode).toBe('wal');
        if(process.platform!=='win32')expect(fs.statSync(target).mode&0o777).toBe(0o600);
      } finally {current.close();}
      const again=openSirenaStore(panel,source,target);
      try {expect(again.db.prepare('SELECT count(*) n FROM plg_sirena_alerts').get()?.n).toBe(2);}
      finally {again.close();}
      fs.renameSync(target,target+'.prev');
      expect(()=>openSirenaStore(panel,source,target)).toThrow(/Отсутствует/);
      expect(fs.existsSync(target)).toBe(false);
    } finally {panel.close();}
  });

  it('после прерывания не удаляет расходящиеся данные',()=>{
    const {source,target,panel}=fixture();
    try {
      const old=new DatabaseSync(target);
      old.exec("PRAGMA user_version=1; CREATE TABLE plg_sirena_alerts(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT); INSERT INTO plg_sirena_alerts VALUES(1,'other')");
      old.close();
      expect(()=>openSirenaStore(panel,source,target)).toThrow();
      expect(panel.prepare('SELECT ts FROM plg_sirena_alerts WHERE id=1').get()?.ts).toBe('t');
      expect(panel.prepare('SELECT note FROM plg_sirena_notes').get()?.note).toBe('содержимое');
      expect(panel.prepare('SELECT value FROM settings WHERE key=?').get(marker)).toBeUndefined();
    } finally {panel.close();}
  });

  it('после отката старым установщиком сохраняет отдельную историю, затем переносит новые записи старой версии',()=>{
    const {source,target,panel}=fixture();
    const dir=path.dirname(target);
    const restore=path.join(dir,'restored.db');
    panel.prepare('VACUUM INTO ?').run(restore);
    try {
      const store=openSirenaStore(panel,source,target);
      try {store.db.exec("INSERT INTO plg_sirena_alerts(ts) VALUES('newer')");}
      finally {store.close();}
    } finally {panel.close();}
    const old=new DatabaseSync(restore);
    try {
      old.exec("INSERT INTO plg_sirena_alerts(ts) VALUES('after rollback')");
      const current=openSirenaStore(old,restore,target);
      try {
        expect(current.db.prepare('SELECT ts FROM plg_sirena_alerts ORDER BY id').all().map(r=>r.ts)).toEqual(['t','after rollback']);
        const backups=path.join(dir,'backups');
        const folders=fs.readdirSync(backups).filter(f=>f.startsWith('sirena-after-rollback-'));
        expect(folders).toHaveLength(1);
        const saved=new DatabaseSync(path.join(backups,folders[0],'sirena.db'),{readOnly:true});
        try {expect(saved.prepare('SELECT ts FROM plg_sirena_alerts WHERE id=3').get()?.ts).toBe('newer');}
        finally {saved.close();}
      } finally {current.close();}
    } finally {old.close();}
  });

  it('не присоединяет чужой WAL к новой базе',()=>{
    const {source,target,panel}=fixture();
    try {
      fs.writeFileSync(target+'-wal','fragment');
      expect(()=>openSirenaStore(panel,source,target)).toThrow(/части базы/);
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.readFileSync(target+'-wal','utf8')).toBe('fragment');
    } finally {panel.close();}
  });

  it('отклоняет лишнюю строку в копии и возобновляет только точный перенос',()=>{
    const {source,target,panel}=fixture();
    try {
      panel.exec(`CREATE TABLE plg_sirena_example(name TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
        INSERT INTO plg_sirena_example VALUES('a','тест');`);
      panel.prepare('VACUUM INTO ?').run(target);
      const copy=new DatabaseSync(target);
      copy.exec(`PRAGMA user_version=1; DROP TABLE servers; DROP TABLE settings;
        INSERT INTO plg_sirena_notes SELECT * FROM plg_sirena_notes;`);
      copy.close();
      expect(()=>openSirenaStore(panel,source,target)).toThrow(/изменились/);
      expect(panel.prepare('SELECT count(*) n FROM plg_sirena_notes').get()?.n).toBe(1);
      expect(panel.prepare('SELECT value FROM settings WHERE key=?').get(marker)).toBeUndefined();
      const fix=new DatabaseSync(target);
      fix.exec('DELETE FROM plg_sirena_notes WHERE rowid=2');
      fix.close();
      const current=openSirenaStore(panel,source,target);
      expect(current.db.prepare('SELECT value FROM plg_sirena_example').get()?.value).toBe('тест');
      current.db.exec('PRAGMA user_version=256');
      current.close();
      expect(()=>openSirenaStore(panel,source,target)).toThrow(/проверить/);
    } finally {panel.close();}
  });

  it('передаёт только происхождение, без заголовков и учётных данных, в закрытых полях журнала',async()=>{
    const admin=createAdminApi(env,'sirena-auditor');
    const response=await admin.api('/api/auth/login','POST',{username:'sirena-auditor',password:'TestPassword123!'});
    expect(response.status).toBe(200);
    const login=db.prepare("SELECT audit_actor,audit_ip,message FROM events WHERE type='auth.login' ORDER BY id DESC LIMIT 1").get();
    const res=await admin.api('/api/api-keys','POST',{name:'for-journal',scopes:['servers:read']});
    expect(res.status).toBeLessThan(300);
    expect(login?.audit_actor).toBe('admin:sirena-auditor');
    expect(login?.audit_ip).toBeTruthy();
    const event=db.prepare("SELECT * FROM events WHERE type='apikey.created' ORDER BY id DESC LIMIT 1").get();
    expect(event?.audit_actor).toBe('admin:sirena-auditor');
    expect(JSON.stringify(event)).not.toContain(res.body.key);
    expect(JSON.stringify(event)).not.toContain(admin.token);
    const list=EventService.list({limit:10});
    expect(list.items.some(row=>row.type==='apikey.created')).toBe(true);
    expect(JSON.stringify(list.items)).not.toContain('audit_');
  });

  it('проверяет обе базы и восстанавливает последнюю транзакцию WAL через настоящий CLI',async()=>{
    const store=openSirenaStore(db);
    const code=generateMigrationCode();
    const {encKey}=deriveMigrationKeys(code);
    let sealed: Buffer;
    try {
      store.db.exec('CREATE TABLE plg_sirena_events(id INTEGER PRIMARY KEY,title TEXT);');
      store.db.exec('CREATE TABLE plg_sirena_archives(body BLOB)');
      const chunk=randomBytes(2*1024**2+295);
      store.db.prepare('INSERT INTO plg_sirena_archives VALUES(?)').run(chunk);
      store.db.prepare('INSERT INTO plg_sirena_events VALUES(?,?)').run(1,'Дело');
      const snapshot=path.join(newDataDir(),'test.db');
      expect(exportSirenaSnapshot(snapshot)).toBeGreaterThan(chunk.length);
      expect(()=>exportSirenaSnapshot(snapshot)).toThrow();
      if(process.platform!=='win32')expect(fs.statSync(snapshot).mode&0o777).toBe(0o600);
      const read=new DatabaseSync(snapshot,{readOnly:true});
      try {
        expect(Buffer.from(read.prepare('SELECT body FROM plg_sirena_archives').get()?.body as Uint8Array).equals(chunk)).toBe(true);
        expect(read.prepare('SELECT title FROM plg_sirena_events').get()?.title).toBe('Дело');
      } finally {read.close();}
      expect(getSetting(marker)).toBe('1');
      expect(fs.existsSync(sirenaFile)).toBe(true);
      sealed=PanelArchiveService.create(encKey);
      expect(PanelArchiveService.verify(sealed,encKey).dbVersion).toBeGreaterThanOrEqual(57);
      const download=await PanelArchiveService.createScheduled(encKey);
      const {archive:scheduled,dbVersion}=await PanelArchiveService.verifyDownloaded(download,encKey);
      expect(dbVersion).toBeGreaterThanOrEqual(57);
      expect(download.byteLength).toBe(0);
      const shared=Buffer.concat([Buffer.from([8]),scheduled,Buffer.from([9])]);
      const fromSlice=await PanelArchiveService.verifyDownloaded(shared.subarray(1,-1),encKey);
      expect(fromSlice.archive.equals(scheduled)).toBe(true);
      expect(shared[0]).toBe(8);
      expect(shared.at(-1)).toBe(9);
      const fixed=Buffer.alloc(scheduled.length);
      scheduled.copy(fixed);
      markAsUntransferable(fixed.buffer);
      expect((await PanelArchiveService.verifyDownloaded(fixed,encKey)).archive.equals(scheduled)).toBe(true);
      expect(fixed.equals(scheduled)).toBe(true);
      expect(openArchive(scheduled,encKey).files['sirena.db']!.equals(openArchive(sealed,encKey).files['sirena.db']!)).toBe(true);
      const frame=openArchive(scheduled,encKey);
      const stage=path.join(newDataDir(),'stage.db');
      const bad=Buffer.from(scheduled);
      bad[bad.length-1]^=1;
      expect(()=>openArchiveStaged(bad,encKey,stage)).toThrow(/расшифровать/);
      expect(fs.existsSync(stage)).toBe(false);
      const staged=openArchiveStaged(scheduled,encKey,stage);
      expect(staged.files['sirena.db']).toBeUndefined();
      expect(staged.store).toBe(stage);
      if(process.platform!=='win32')expect(fs.statSync(stage).mode&0o777).toBe(0o600);
      expect(()=>openArchiveStaged(scheduled,encKey,stage)).toThrow();
      expect(fs.readFileSync(stage).equals(frame.files['sirena.db']!)).toBe(true);
      expect(()=>sealArchive(frame,encKey,{size:5,blocks:[]})).toThrow();
      delete frame.files['sirena.db'];
      expect(()=>sealArchive(frame,encKey,{size:5,blocks:[]})).toThrow();
      expect(()=>sealArchive(frame,encKey,{size:1024**3,blocks:[]})).toThrow();
      expect(()=>sealArchive(frame,encKey,{size:5,blocks:[Buffer.alloc(4)]})).toThrow();
      const content=openArchive(sealed,encKey);
      expect(content.files['sirena.db']?.length).toBeGreaterThan(0);
      content.files['sirena.db']=randomBytes(1024);
      expect(()=>PanelArchiveService.verify(sealArchive(content,encKey),encKey)).toThrow();
      delete content.files['sirena.db'];
      expect(()=>PanelArchiveService.verify(sealArchive(content,encKey),encKey)).toThrow(/база событий/i);
    } finally {store.close();}
    const broken=new DatabaseSync(sirenaFile);
    broken.exec('PRAGMA user_version=99');
    broken.close();
    try {
      expect(()=>PanelArchiveService.create(encKey)).toThrow(/базу событий/);
      await expect(PanelArchiveService.createScheduled(encKey)).rejects.toThrow(/базу событий/);
    } finally {
      const repaired=new DatabaseSync(sirenaFile);
      repaired.exec('PRAGMA user_version=1');
      repaired.close();
    }
    const dir=newDataDir(),file=path.join(dir,'backup.dpm');
    fs.writeFileSync(file,sealed);
    const out=await runCli(['file','--path',file],dir,{MIGRATION_CODE:code});
    expect(out.status,out.stderr).toBe(0);
    const restored=new DatabaseSync(path.join(dir,'sirena.db'),{readOnly:true});
    try {expect(restored.prepare('SELECT * FROM plg_sirena_events').all()).toEqual([{id:1,title:'Дело'}]);}
    finally {restored.close();}
  },20000);
});
