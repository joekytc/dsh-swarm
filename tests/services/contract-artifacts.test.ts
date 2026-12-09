import * as fs from 'node:fs/promises';
vi.mock('node:fs/promises', async importOriginal => ({...await importOriginal<typeof import('node:fs/promises')>(), link: vi.fn((...args: Parameters<typeof fs.link>) => actualFs.link(...args)), open: vi.fn((...args: Parameters<typeof fs.open>) => actualFs.open(...args))}));
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
async function fixture() { const root = await realpath(await mkdtemp(join(tmpdir(), 'artifacts-'))); roots.push(root); return { root, store: new FileContractArtifactStore(root) }; }
it('persists canonical JSON across restart and rejects corruption', async () => {
 const {root,store}=await fixture(); const ref=await store.putJson({b:2,a:1});
 expect(await store.putJson({a:1,b:2})).toEqual(ref);
 expect(await new FileContractArtifactStore(root).readJson(ref)).toEqual({a:1,b:2});
 await writeFile(join(root,ref.path),'bad'); await expect(store.readJson(ref)).rejects.toThrow();
});
it('rejects unsafe values and paths', async () => {
 const {store}=await fixture(); for(const value of [undefined,NaN,{x:undefined},new Date()]) await expect(store.putJson(value)).rejects.toThrow();
 await expect(store.putOutput('../escape','stdout',{text:'x',truncated:false})).rejects.toThrow();
});
it('preserves output and refuses replacement', async () => {
 const {root,store}=await fixture(); const ref=await store.putOutput('run','stdout',{text:'tail',truncated:true});
 expect(ref.complete).toBe(false); expect(await readFile(join(root,ref.path),'utf8')).toBe('tail');
 expect(await store.putOutput('run','stdout',{text:'tail',truncated:true})).toEqual(ref);
 await expect(store.putOutput('run','stdout',{text:'other',truncated:true})).rejects.toThrow();
});
it('copies complete spill bytes and rejects symlinks', async () => {
 const {root,store}=await fixture(); const spill=join(root,'spill'); await writeFile(spill,'whole output');
 const ref=await store.putOutput('run','stderr',{text:'tail',truncated:true,spillPath:spill});
 expect(ref.complete).toBe(true); expect(await readFile(join(root,ref.path),'utf8')).toBe('whole output');
 await symlink(spill,join(root,'link')); await expect(store.putOutput('other','stdout',{text:'',truncated:true,spillPath:join(root,'link')})).rejects.toThrow();
});

it('verifies output identity and rejects changed or missing bytes', async () => {
 const {root,store}=await fixture(); const ref=await store.putOutput('verified','stdout',{text:'test result',truncated:false});
 expect(await store.verifyOutput('verified','stdout',ref)).toBe(true);
 expect(await store.verifyOutput('other','stdout',ref)).toBe(false);
 await writeFile(join(root,ref.path),'replaced');
 expect(await store.verifyOutput('verified','stdout',ref)).toBe(false);
});
it('reads only complete, hash-bound output from the requested run', async () => {
 const {root,store}=await fixture(); const ref=await store.putOutput('bound','stdout',{text:'exact output',truncated:false});
 expect(await store.readOutput('bound','stdout',ref)).toBe('exact output');
 await expect(store.readOutput('other','stdout',ref)).rejects.toThrow();
 await expect(store.readOutput('bound','stdout',{...ref,complete:false})).rejects.toThrow();
 await writeFile(join(root,ref.path),'modified');
 await expect(store.readOutput('bound','stdout',ref)).rejects.toThrow();
});
it('rejects extra reference fields', async () => { const {store}=await fixture(); const ref=await store.putJson({a:1}); await expect(store.readJson({...ref, extra:true} as typeof ref)).rejects.toThrow(); });

it('accepts the operating system temporary directory alias', async () => {
 const root=await mkdtemp(join(tmpdir(),'artifact-alias-')); roots.push(root);
 const store=new FileContractArtifactStore(root); const ref=await store.putJson({ok:true});
 expect(await store.readJson(ref)).toEqual({ok:true});
});
it('rejects forged reference types and fields', async () => {
 const {store}=await fixture(); const ref=await store.putJson({ok:true});
 for(const bad of [{...ref,complete:1},{...ref,mediaType:'text/plain'},{...ref,path:'../x'},{...ref,sha256:'x'},{path:ref.path},Object.assign(Object.create({}),ref)]) await expect(store.readJson(bad as typeof ref)).rejects.toThrow();
});
it('concurrent identical writes preserve complete bytes', async () => {
 const {root,store}=await fixture(); const refs=await Promise.all(Array.from({length:8},()=>store.putJson({payload:'x'.repeat(10000)})));
 expect(new Set(refs.map(ref=>ref.path)).size).toBe(1); expect(await readFile(join(root,refs[0].path),'utf8')).toBe(JSON.stringify({payload:'x'.repeat(10000)}));
});
it('rejects storage directory symlinks and disk path failures', async () => {
 const {root,store}=await fixture(); const other=await fixture(); await symlink(other.root,join(root,'objects'));
 await expect(store.putJson({x:1})).rejects.toThrow();
 await writeFile(join(root,'runs'),'blocked'); await expect(store.putOutput('run','stdout',{text:'bytes',truncated:false})).rejects.toThrow();
 expect(await readFile(join(root,'runs'),'utf8')).toBe('blocked');
});

it('accepts spill paths under the OS alias', async () => {
 const {root,store}=await fixture(); const alias=await mkdtemp(join(tmpdir(),'spill-alias-')); roots.push(alias); const spill=join(alias,'output'); await writeFile(spill,'complete');
 const ref=await store.putOutput('alias','stdout',{text:'tail',truncated:true,spillPath:spill}); expect(await readFile(join(root,ref.path),'utf8')).toBe('complete');
});
it('does not publish on temp write or link failure', async () => {
 const {root,store}=await fixture();
 vi.mocked(fs.link).mockRejectedValueOnce(Object.assign(new Error('disk failure'),{code:'EIO'}));
 await expect(store.putOutput('failed','stdout',{text:'complete',truncated:false})).rejects.toThrow('disk failure');
 await expect(readFile(join(root,'runs/failed/stdout.log'))).rejects.toThrow();
 vi.mocked(fs.open).mockImplementationOnce(async (...args) => { const file=await actualFs.open(...args); vi.spyOn(file,'writeFile').mockRejectedValueOnce(new Error('write failure')); return file; });
 await expect(store.putOutput('writefailed','stdout',{text:'complete',truncated:false})).rejects.toThrow('write failure');
 await expect(readFile(join(root,'runs/writefailed/stdout.log'))).rejects.toThrow();
});
it('rejects a spill changed while streaming', async () => {
 const {root,store}=await fixture(); const spill=join(root,'changing'); await writeFile(spill,'initial');
 vi.mocked(fs.open).mockImplementationOnce(async (...args) => { const file=await actualFs.open(...args); const original=file.createReadStream.bind(file); vi.spyOn(file,'createReadStream').mockImplementation(options => { const stream=original(options); stream.once('data',()=>{stream.pause(); actualFs.writeFile(spill,'changed content').then(()=>stream.resume());}); return stream; }); return file; });
 await expect(store.putOutput('changed','stdout',{text:'tail',truncated:true,spillPath:spill})).rejects.toThrow('Spill changed');
 await expect(readFile(join(root,'runs/changed/stdout.log'))).rejects.toThrow();
});

it('rejects ancestor replacement at the open boundary', async () => {
 const {root,store}=await fixture(); const outside=await fixture();
 vi.mocked(fs.open).mockImplementationOnce(async (...args) => { await actualFs.rename(join(root,'objects'),join(root,'original-objects')); await symlink(outside.root,join(root,'objects')); return actualFs.open(...args); });
 await expect(store.putJson({boundary:true})).rejects.toThrow();
 expect(await actualFs.readdir(outside.root)).toEqual([]);
});
it('rejects root identity replacement between calls', async () => {
 const {root,store}=await fixture(); await store.putJson({before:true}); await actualFs.rename(root,root+'-old'); roots.push(root+'-old'); await actualFs.mkdir(root);
 await expect(store.putJson({after:true})).rejects.toThrow();
});

it('rejects root replacement before the first operation', async () => {
 const {root,store}=await fixture(); const original=root+'-old';
 await actualFs.rename(root,original); roots.push(original); await actualFs.mkdir(root);
 await expect(store.putJson({after:true})).rejects.toThrow();
 expect(await actualFs.readdir(root)).toEqual([]);
 expect(await actualFs.readdir(original)).toEqual([]);
});

it('rejects reading an identical artifact through a replacement root', async () => {
 const {root,store}=await fixture(); const ref=await store.putJson({retained:true}); const original=root+'-old';
 const bytes=await actualFs.readFile(join(root,ref.path));
 await actualFs.rename(root,original); roots.push(original); await actualFs.mkdir(root);
 await expect(store.readJson(ref)).rejects.toThrow();
 expect(await actualFs.readdir(root)).toEqual([]);
 expect(await actualFs.readFile(join(original,ref.path))).toEqual(bytes);
 await actualFs.mkdir(join(root,'objects')); await actualFs.writeFile(join(root,ref.path),bytes);
 await expect(store.readJson(ref)).rejects.toThrow();
 expect(await actualFs.readFile(join(root,ref.path))).toEqual(bytes);
 expect(await actualFs.readFile(join(original,ref.path))).toEqual(bytes);
});

it.each([false,true])('rejects output writes through a replacement root without touching either directory (spill=%s)', async spillCopy => {
 const {root,store}=await fixture(); const ref=await store.putOutput('before','stdout',{text:'retained output',truncated:false});
 const spill=join(root,'spill'); await actualFs.writeFile(spill,'complete spill'); const original=root+'-old';
 await actualFs.rename(root,original); roots.push(original); await actualFs.mkdir(root);
 await expect(store.putOutput('after','stdout',spillCopy
  ? {text:'tail',truncated:true,spillPath:join(original,'spill')}
  : {text:'new output',truncated:false})).rejects.toThrow();
 expect(await actualFs.readdir(root)).toEqual([]);
 expect(await actualFs.readFile(join(original,ref.path),'utf8')).toBe('retained output');
 expect(await actualFs.readFile(join(original,'spill'),'utf8')).toBe('complete spill');
 expect(await actualFs.readdir(join(original,'runs'))).toEqual(['before']);
});

it('continues using the same root after legitimate directory contents change', async () => {
 const {root,store}=await fixture(); const ref=await store.putJson({before:true});
 await actualFs.mkdir(join(root,'unrelated')); await actualFs.writeFile(join(root,'unrelated','note'),'new internal file');
 const next=await store.putJson({after:true});
 const output=await store.putOutput('continued','stdout',{text:'continued output',truncated:false});
 expect(await store.readJson(ref)).toEqual({before:true});
 expect(await store.readJson(next)).toEqual({after:true});
 expect(await actualFs.readFile(join(root,output.path),'utf8')).toBe('continued output');
 expect(await new FileContractArtifactStore(root).readJson(ref)).toEqual({before:true});
 expect(await new FileContractArtifactStore(root).readJson(next)).toEqual({after:true});
});

it('cleans real handles and temp files after pipeline write failure', async () => {
 const {root,store}=await fixture(); const spill=join(root,'broken-spill'); await writeFile(spill,'x'.repeat(200000));
 const handles: Awaited<ReturnType<typeof fs.open>>[]=[];
 vi.mocked(fs.open).mockImplementation(async (...args) => { const handle=await actualFs.open(...args); handles.push(handle); if(args[1]==='wx') { vi.spyOn(handle,'writeFile').mockRejectedValueOnce(new Error('stream write failure')); const close=handle.close.bind(handle); vi.spyOn(handle,'close').mockImplementationOnce(async()=>{await close(); throw new Error('close failure');}); } return handle; });
 try { await expect(store.putOutput('broken','stdout',{text:'tail',truncated:true,spillPath:spill})).rejects.toThrow('stream write failure'); }
 finally { vi.mocked(fs.open).mockImplementation((...args)=>actualFs.open(...args)); }
 expect(handles.length).toBe(2); for(const handle of handles) expect(handle.fd).toBe(-1);
 expect(await actualFs.readdir(join(root,'runs/broken'))).toEqual([]);
});

it('preserves the pipeline error when a real source close also rejects', async () => {
 const {root,store}=await fixture(); const spill=join(root,'source-close-spill'); await writeFile(spill,'x'.repeat(200000));
 const handles: Awaited<ReturnType<typeof fs.open>>[]=[];
 const primaryError=new Error('source pipeline write failure'); const sourceCloseError=new Error('source close failure'); let sourceCloseCalls=0;
 vi.mocked(fs.open).mockImplementation(async (...args) => {
  const handle=await actualFs.open(...args); handles.push(handle);
  if(args[1]==='wx') vi.spyOn(handle,'writeFile').mockRejectedValueOnce(primaryError);
  else {
   const close=handle.close.bind(handle);
   vi.spyOn(handle,'close').mockImplementation(async()=>{ sourceCloseCalls++; await close(); if(sourceCloseCalls===2) throw sourceCloseError; });
  }
  return handle;
 });
 try {
  await expect(store.putOutput('source-close-failed','stdout',{text:'tail',truncated:true,spillPath:spill})).rejects.toBe(primaryError);
 } finally { vi.mocked(fs.open).mockImplementation((...args)=>actualFs.open(...args)); }
 expect(sourceCloseCalls).toBe(2);
 expect(handles).toHaveLength(2); for(const handle of handles) expect(handle.fd).toBe(-1);
 const destination=join(root,'runs/source-close-failed');
 expect(await actualFs.readdir(destination)).toEqual([]);
 await expect(actualFs.readFile(join(destination,'stdout.log'))).rejects.toThrow();
});
