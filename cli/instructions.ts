import { randomUUID } from 'node:crypto';
import { chmod, cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { DesiredState, InstructionFilename, InstructionLocation, Instructions, Receipt, SkillFile } from '../shared/types.ts';
import { skillRevision } from '../shared/library.ts';
import { instructionEnabled, instructionKey } from '../shared/instructions.ts';
import { portableFilesRevision } from './file-state.ts';
import { discoverConfigurationRoots, homePath, type ProfileDiscoveryOptions } from './profiles.ts';
import type { RecoveryArchive } from './recovery.ts';
import type { AgentTarget } from './sync.ts';
import { acquireLock, renameReplacing } from './atomic.ts';

const limit = 256 * 1024;
interface Entry { skillId: string; agent: string; profile?: string; project?: string; path: string; filename: InstructionFilename; revision: string; hash: string; portableHash?: string; pointer?: string; observed?: boolean; originalBackup?: string; transaction?: string }
interface Canonical { path: string; hash: string; portableHash?: string; revision: string; transaction?: string }
interface Ledger { installs: Record<string, Entry>; canonicals: Record<string, Canonical> }
interface Transaction { path: string; stage: string; old: string; hadOld: boolean; id: string; key: string; skillId: string; filename: InstructionFilename; expectedHash: string; canonical?: boolean }
function excludedDestination(
  desired: DesiredState,
  destination: { agent: string; profile?: string; project?: string },
) {
  return (desired.excludedAgents ?? []).some(excluded =>
    excluded.agent === destination.agent && excluded.profile === destination.profile &&
    excluded.project === destination.project);
}
const ledgerPath = (home: string) => join(home, 'instructions-ledger.json');
async function json<T>(path: string, fallback: T): Promise<T> {
  return readFile(path, 'utf8').then(s => JSON.parse(s) as T).catch(e => { if (e.code === 'ENOENT') return fallback; throw e; });
}
async function atomicJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value, null, 2), {mode:0o600});
  await renameReplacing(temp,path);
}
async function snapshot(path: string, filename: InstructionFilename) {
  const info = await lstat(path).catch(e => { if (e.code === 'ENOENT') return undefined; throw e; });
  if (!info) return {exists:false, files:[] as SkillFile[], hash:'', pointer:undefined as string|undefined};
  const resolved = await stat(path); // A dangling link is a failure, never an empty file.
  if (!resolved.isFile()) throw new Error('Instruction destination is not a regular file; it was preserved.');
  if (resolved.size > limit) throw new Error('Instruction file exceeds 256 KiB and was preserved.');
  const data = await readFile(path);
  if (data.length > limit || data.includes(0) || !Buffer.from(data.toString('utf8')).equals(data))
    throw new Error('Instructions must be UTF-8 text without NUL bytes; this file was preserved.');
  const files: SkillFile[] = [{path:filename, content:data.toString('utf8'), mode:resolved.mode & 0o777}];
  return {exists:true, files, hash:skillRevision(files), portableHash:portableFilesRevision(files), pointer:info.isSymbolicLink() ? await readlink(path) : undefined};
}

async function sameManagedInstruction(
  home: string,
  entry: Entry | undefined,
  current: { pointer?: string },
  path: string,
) {
  if (!entry || entry.observed || entry.path !== path || !entry.pointer || !current.pointer) return false;
  const canonicalPath = join(home, 'instructions', entry.skillId, entry.filename);
  const canonical = await lstat(canonicalPath).catch(() => undefined);
  if (!canonical?.isFile() || canonical.isSymbolicLink()) return false;
  const destination = await lstat(path).catch(() => undefined);
  if (!destination?.isSymbolicLink()) return false;
  const [destinationPath, managedPath] = await Promise.all([
    realpath(path).catch(() => undefined),
    realpath(canonicalPath).catch(() => undefined),
  ]);
  return destinationPath !== undefined && managedPath !== undefined && destinationPath === managedPath;
}

// Physical identity of a file: its parent directory resolved, so a directory alias
// names the same location while the file itself may still be a link.
async function physicalPath(path: string) {
  return join(await realpath(dirname(path)).catch(() => resolve(dirname(path))), basename(path));
}

/** Physical identities of every link this path passes through, after the path itself. */
async function linkTargets(path: string) {
  const chain = [await physicalPath(path)];
  while (chain.length < 40) {
    const current = chain[chain.length-1];
    const pointer = await readlink(current).catch(() => undefined);
    if (pointer === undefined) break;
    const next = await physicalPath(resolve(dirname(current),pointer));
    if (chain.includes(next)) break;
    chain.push(next);
  }
  return chain.slice(1);
}

async function stageLink(path: string, target: string) {
  const stage = path + '.equip-stage-' + randomUUID();
  try {await symlink(process.platform === 'win32' ? target : relative(await realpath(dirname(path)),await realpath(target)),stage,'file');}
  catch (error) {
    if (!['EPERM','EACCES','ENOTSUP','EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    await cp(target,stage);
  }
  return {stage, pointer:(await lstat(stage)).isSymbolicLink() ? await readlink(stage) : undefined};
}

async function stageFile(path: string, file: SkillFile) {
  const stage = path + '.equip-stage-' + randomUUID();
  await writeFile(stage,file.content,{mode:file.mode ?? 0o644});
  await chmod(stage,file.mode ?? 0o644);
  return stage;
}

async function materialize(path: string, file: SkillFile) {
  await rename(await stageFile(path,file),path);
}

async function instructionRemovalOrder(installs: Record<string, Entry>) {
  const entries = Object.entries(installs);
  const keysByPath = new Map<string,string[]>();
  for (const [key,entry] of entries) {
    const path = await physicalPath(entry.path);
    keysByPath.set(path,[...(keysByPath.get(path) ?? []),key]);
  }
  const targets = new Map<string,string[]>();
  const incoming = new Map(entries.map(([key]) => [key,0]));
  for (const [key,entry] of entries) {
    const targetKeys = [...new Set((await linkTargets(entry.path)).flatMap(path => keysByPath.get(path) ?? []))]
      .filter(targetKey => targetKey !== key);
    if (!targetKeys.length) continue;
    targets.set(key,targetKeys);
    for (const targetKey of targetKeys) incoming.set(targetKey,(incoming.get(targetKey) ?? 0)+1);
  }
  const pending = entries.filter(([key]) => incoming.get(key) === 0);
  const ordered: Array<[string,Entry]> = [];
  const added = new Set<string>();
  while (pending.length) {
    const item = pending.shift()!;
    const [key] = item;
    if (added.has(key)) continue;
    added.add(key);ordered.push(item);
    for (const targetKey of targets.get(key) ?? []) {
      const remaining = (incoming.get(targetKey) ?? 0)-1;incoming.set(targetKey,remaining);
      if (remaining === 0) pending.push(entries.find(([candidate]) => candidate === targetKey)!);
    }
  }
  return [...ordered,...entries.filter(([key]) => !added.has(key))];
}

export async function discoverInstructionLocations(targets: AgentTarget[], options: ProfileDiscoveryOptions & { autoDetect?: boolean } = {}): Promise<InstructionLocation[]> {
  const roots = await discoverConfigurationRoots(options);
  const locations: InstructionLocation[] = [];
  if (options.autoDetect !== false) {
    for (const root of roots) locations.push({agent:root.id, profile:root.profile,
      filename:root.id === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md',
      path:join(root.root, root.id === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md')});
  }
  const home = resolve(options.home ?? homedir());
  const environment = options.environment ?? (options.home ? {} : process.env);
  const configured = (variable: string, fallback: string) => homePath(home,environment[variable]?.trim() || fallback);
  // Upstream defines detected agents and their skill folders. These adapters describe
  // native global instruction loaders: the file, and the agent's own configuration
  // folder for agents that read skills from the shared ~/.agents/skills.
  const sharedSkills = join(home,'.agents','skills');
  const nativeFiles: Record<string,{filename:string;root:string}> = {
    'gemini-cli':{filename:'GEMINI.md',root:join(home,'.gemini')},
    'antigravity':{filename:'GEMINI.md',root:join(home,'.gemini')},
    'github-copilot':{filename:'copilot-instructions.md',root:join(home,'.copilot')},
    'opencode':{filename:'AGENTS.md',root:join(configured('XDG_CONFIG_HOME','.config'),'opencode')},
    'qwen-code':{filename:'QWEN.md',root:configured('QWEN_HOME','.qwen')},
    'mistral-vibe':{filename:'AGENTS.md',root:configured('VIBE_HOME','.vibe')},
    'windsurf':{filename:'global_rules.md',root:join(home,'.codeium/windsurf')},
  };
  for (const target of targets) {
    if (target.project) continue; // Project instructions are local, additive repository files.
    if (['claude-code','codex'].includes(target.id)) {
      if (options.autoDetect === false) {
        const filename = target.id === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md';
        const candidates = roots.filter(r => r.id === target.id && r.profile === target.profile);
        const fallback = target.id === 'codex' && resolve(target.path) === sharedSkills
          ? configured('CODEX_HOME','.codex') : dirname(target.path);
        for (const root of candidates.length ? candidates : [{root:fallback,profile:target.profile}])
          locations.push({agent:target.id, profile:root.profile, filename, path:join(root.root,filename)});
      }
      continue;
    }
    const native = nativeFiles[target.id];
    if (!native) continue;
    let filename = native.filename;
    let root = resolve(target.path) === sharedSkills ? native.root : dirname(target.path);
    if (target.id === 'antigravity' && root !== native.root) root = dirname(root);
    if (target.id === 'windsurf') root = join(root,'memories');
    let warning: string|undefined;
    if (target.id === 'gemini-cli' || target.id === 'qwen-code') {
      const settings = await json<{context?:{fileName?:unknown}}>(join(root,'settings.json'),{});
      const configured = settings.context?.fileName;
      const names = Array.isArray(configured) ? configured : configured ? [configured] : [];
      if (names.length && !names.includes(filename)) {
        const candidate = names.find(n => typeof n === 'string' && /^[A-Za-z0-9_.-]+\.md$/.test(n));
        if (candidate) filename = candidate as string;
        else warning = 'The configured context filenames do not include a supported Markdown file.';
      }
    }
    locations.push({agent:target.id,profile:target.profile,filename,path:join(root,filename),warning});
  }
  const unique = [...new Map(locations.map(l => [instructionKey(l.path,l), l])).values()];
  for (const location of unique) {
    const warnings: string[] = location.warning ? [location.warning] : [];
    if (location.filename === 'AGENTS.md' && await lstat(join(dirname(location.path),'AGENTS.override.md')).catch(() => null))
      warnings.push('AGENTS.override.md takes precedence over this file. Move or edit the override to use Equip instructions.');
    if (location.filename === 'CLAUDE.md' && location.project) {
      for (const name of ['CLAUDE.local.md','.claude/CLAUDE.md'])
        if (await lstat(join(location.project,name)).catch(() => null)) warnings.push(`${name} also supplies instructions for this project.`);
    }
    try {const current = await snapshot(location.path, "AGENTS.md"); if (current.exists) location.localFiles = current.files;}
    catch (error) {warnings.push((error as Error).message);}
    if (warnings.length) location.warning = warnings.join(' ');
  }
  return unique;
}

export interface InstructionUnavailable {
  agent: string;
  profile?: string;
  project?: string;
  reason: string;
}

/** Removes native destinations that cannot represent the current published instructions. */
export function supportedInstructionLocations(
  locations: InstructionLocation[],
  documents: Instructions[] = [],
  deviceId?: string,
): { locations: InstructionLocation[]; unavailable: InstructionUnavailable[] } {
  const active = documents.filter(document =>
    document.selected && document.enabled && Boolean(document.revision) &&
    document.files.length > 0 && document.scope === 'global');
  const unavailable: InstructionUnavailable[] = [];
  const supported = locations.filter(location => {
    if (location.agent !== 'windsurf') return true;
    const oversized = active.find(document =>
      instructionEnabled(document, location, deviceId) && document.files[0]?.content.length > 6000);
    if (!oversized) return true;
    unavailable.push({
      agent: location.agent,
      profile: location.profile,
      project: location.project,
      reason: `Windsurf global rules support up to 6,000 characters. "${oversized.title}" has ${oversized.files[0].content.length.toLocaleString()} characters. Skills continue to synchronize.`,
    });
    return false;
  });
  return { locations: supported, unavailable };
}

async function archiveFiles(archive:RecoveryArchive|undefined, skillId:string, files:SkillFile[], path:string) {
  if (!archive) throw new Error('Local instructions differ and recovery is unavailable. The local file was preserved.');
  await archive({skillId,kind:'instructions',files,path});
  if ((await snapshot(path,files[0].path as InstructionFilename)).portableHash !== portableFilesRevision(files))
    throw new Error('Local instructions changed during archival. The local file was preserved.');
}

async function recover(home: string, ledger: Ledger, archive?:RecoveryArchive) {
  const p = join(home,'instructions-transaction.json');
  const journal = await json<Transaction|undefined>(p,undefined);
  if (!journal) return;
  const entry = journal.canonical ? ledger.canonicals[journal.key] : ledger.installs[journal.key];
  const committed = entry?.transaction === journal.id;
  const old = await lstat(journal.old).catch(() => null);
  if (!committed && old) {
    const current = await snapshot(journal.path,journal.filename);
    if (current.exists && current.hash !== journal.expectedHash)
      await archiveFiles(archive,journal.skillId,current.files,journal.path);
    await rm(journal.path,{force:true});
    await rename(journal.old,journal.path);
  } else if (!committed && !journal.hadOld && !await lstat(journal.stage).catch(() => null)) {
    const current = await snapshot(journal.path,journal.filename);
    if (current.exists && current.hash !== journal.expectedHash)
      await archiveFiles(archive,journal.skillId,current.files,journal.path);
    await rm(journal.path,{force:true});
  }
  await rm(journal.stage,{force:true});
  if (committed) await rm(journal.old,{force:true});
  await rm(p,{force:true});
}

// expectedHash names the staged content, which differs from entry.hash when an
// entry keeps an older baseline for local edits it still has to publish. shared
// entries name the same physical file and commit with this replacement.
async function replaceFile(home: string, ledger: Ledger, key: string, destination: string, stage: string, entry: Entry|Canonical, filename:InstructionFilename, skillId:string, archive:RecoveryArchive|undefined,
  {canonical = false, expectedHash = entry.hash, shared = {}}: {canonical?: boolean; expectedHash?: string; shared?: Record<string,Entry>} = {}) {
  const transaction = randomUUID();
  const old = destination + '.equip-old-' + transaction;
  const hadOld = Boolean(await lstat(destination).catch(() => null));
  const journal: Transaction = {path:destination,stage,old,hadOld,id:transaction,key,skillId,filename,expectedHash,canonical};
  await atomicJson(join(home,'instructions-transaction.json'),journal);
  if (hadOld) await rename(destination,old);
  await rename(stage,destination);
  const uncommitted = {installs:{...ledger.installs},canonicals:{...ledger.canonicals}};
  entry.transaction = transaction;
  if (canonical) ledger.canonicals[key] = entry as Canonical;
  else Object.assign(ledger.installs,shared,{[key]:entry as Entry});
  try {await atomicJson(ledgerPath(home),ledger);}
  catch (error) {
    // Restore the in-memory ledger first: recovery must see this replacement as
    // uncommitted even when rollback fails and a caller retries recovery.
    ledger.installs = uncommitted.installs;ledger.canonicals = uncommitted.canonicals;
    await recover(home,ledger,archive);
    throw error;
  }
  await recover(home,ledger,archive);
}

export async function syncLocalInstructions(home: string, locations: InstructionLocation[], desired: DesiredState,
  publish: (payload:{instructionId:string; baseRevision:string; files:SkillFile[]}) => Promise<unknown>, deviceId?:string) {
  const errors: string[] = [];
  /** IDs of documents whose local edits did not reach Equip. */
  const unpublished: string[] = [];
  let changed = false;
  if (!desired.localSync || desired.disconnect || await lstat(join(home,'instructions-transaction.json')).catch(() => null)) return {changed,errors,unpublished};
  const ledger = await json<Ledger>(ledgerPath(home),{installs:{},canonicals:{}});
  for (const doc of desired.instructions ?? []) {
    const candidates: SkillFile[][] = [];
    let unknown = false;
    for (const location of locations.filter(l => instructionEnabled(doc,l,deviceId))) {
      const entry = ledger.installs[instructionKey(doc.id,location)];
      try {
        const current = await snapshot(location.path,doc.filename);
        const desiredPortableHash = portableFilesRevision(doc.files);
        if (!current.exists || current.portableHash === desiredPortableHash) continue;
        const samePointer = entry?.pointer === current.pointer || await sameManagedInstruction(home,entry,current,location.path);
        if (!entry || entry.revision !== doc.revision || !samePointer) unknown = true;
        else if (entry.portableHash ? current.portableHash !== entry.portableHash : current.hash !== entry.hash)
          candidates.push(current.files);
      } catch (error) {errors.push((error as Error).message);unpublished.push(doc.id);unknown = true;}
    }
    if (!candidates.length) continue;
    const hashes = new Set(candidates.map(portableFilesRevision));
    if (unknown || hashes.size > 1) {errors.push(`${doc.title}: different local versions need review.`);unpublished.push(doc.id);continue;}
    try {await publish({instructionId:doc.id,baseRevision:doc.revision,files:candidates[0]});changed = true;}
    catch (error) {errors.push(`${doc.title}: ${(error as Error).message}`);unpublished.push(doc.id);}
  }
  return {changed,errors,unpublished};
}

export async function synchronizeInstructions(desired: DesiredState, locations: InstructionLocation[], home: string, deviceId?: string, archive?:RecoveryArchive): Promise<Receipt[]> {
  await mkdir(home,{recursive:true});
  const release = acquireLock(join(home,'instructions-sync.lock.sqlite'),'Instruction synchronization is already running');
  try {
    const ledger = await json<Ledger>(ledgerPath(home),{installs:{},canonicals:{}});
    const targetsFor = (doc: Instructions) => locations.filter(l =>
      !excludedDestination(desired, l) && instructionEnabled(doc,l,deviceId) &&
      !Object.values(ledger.installs).some(entry => entry.skillId === doc.id &&
        entry.path === l.path && excludedDestination(desired,entry)));
    // One journal file records an interrupted replacement. Until it is recovered,
    // change nothing (a new journal would overwrite it) and fail every location
    // and pending removal, so callers such as disconnect never treat the pass as done.
    try {await recover(home,ledger,archive);}
    catch (error) {
      const journal = await json<Transaction|undefined>(join(home,'instructions-transaction.json'),undefined).catch(() => undefined);
      const path = journal?.path ?? join(home,'instructions-transaction.json');
      const message = `A previous replacement at ${path} could not be recovered: ${(error as Error).message}; Equip will retry on the next sync.`;
      const timestamp = new Date().toISOString();
      const keys = new Set<string>();
      const receipts: Receipt[] = [];
      for (const doc of desired.instructions ?? []) for (const location of targetsFor(doc)) {
        const key = instructionKey(doc.id,location);keys.add(key);
        receipts.push({kind:'instructions',skillId:doc.id,agent:location.agent,profile:location.profile,project:location.project,
          path:location.path,revision:ledger.installs[key]?.revision ?? '',status:'failed',message,timestamp});
      }
      for (const [key,entry] of Object.entries(ledger.installs)) if (!keys.has(key) && !excludedDestination(desired,entry))
        receipts.push({kind:'instructions',skillId:entry.skillId,agent:entry.agent,profile:entry.profile,project:entry.project,
          path:entry.path,revision:entry.revision,status:'failed',message,timestamp});
      if (!receipts.length) receipts.push({kind:'instructions',skillId:journal?.skillId ?? '',agent:'',path,revision:'',status:'failed',message,timestamp});
      return receipts;
    }
    // Retained destinations share one immutable snapshot for each old revision.
    for (const [key,entry] of Object.entries(ledger.installs)) {
      if (!excludedDestination(desired,entry) || !entry.pointer) continue;
      const current = await snapshot(entry.path,entry.filename);
      if (!current.exists) continue;
      const retained = join(home,'retained','instructions',entry.skillId,portableFilesRevision(current.files),entry.filename);
      if (!await lstat(retained).catch(()=>null)) {
        const retainedStage = retained+'.equip-stage-'+randomUUID();await mkdir(dirname(retained),{recursive:true});
        await writeFile(retainedStage,current.files[0].content,{mode:current.files[0].mode ?? 0o644});
        await rename(retainedStage,retained).catch(async error=>{await rm(retainedStage,{force:true});if(!await lstat(retained).catch(()=>null))throw error;});
      }
      const {stage,pointer:stagedPointer}=await stageLink(entry.path,retained);
      const retainedEntry={...entry,pointer:stagedPointer,hash:current.hash,portableHash:current.portableHash};
      if (process.platform==='win32' || !stagedPointer)
        await replaceFile(home,ledger,key,entry.path,stage,retainedEntry,entry.filename,entry.skillId,archive);
      else {await rename(stage,entry.path);ledger.installs[key]=retainedEntry;await atomicJson(ledgerPath(home),ledger);}
    }
    const receipts: Receipt[] = [];
    const wanted = new Set<string>();
    const released: Array<{path:string; filename:InstructionFilename}> = [];
    // Set when a failed replacement could not be rolled back: its journal is the
    // only record of the moved-aside file, so nothing else may change this pass.
    let halted: Error|undefined;
    const haltedMessage = () => `Instructions were not changed because an interrupted replacement could not be recovered: ${halted!.message}`;
    // Locations reported earlier in this pass that name an unrecovered file, through
    // any directory alias, no longer have it.
    const failReceiptsAt = async (path: string) => {
      const physical = await physicalPath(path);
      for (const receipt of receipts)
        if (receipt.kind === 'instructions' && receipt.path && await physicalPath(receipt.path) === physical)
          Object.assign(receipt,{status:'failed',message:haltedMessage()});
    };
    // Removing a location must not leave a surviving link to it dangling: enabled
    // managed locations link straight to the store, released ones keep a copy.
    const detachFrom = async (removedKey: string, removedPath: string) => {
      const removed = await physicalPath(removedPath);
      for (const [key,entry] of Object.entries(ledger.installs)) {
        if (key === removedKey || !wanted.has(key) || !(await linkTargets(entry.path)).includes(removed)) continue;
        const current = await snapshot(entry.path,entry.filename);
        const canonicalPath = join(home,'instructions',entry.skillId,entry.filename);
        // Compare with the store as it is now, so a local store edit never reaches this location.
        const canonical = await snapshot(canonicalPath,entry.filename).catch(() => undefined);
        const relink = canonical?.exists && !canonical.pointer && current.portableHash === canonical.portableHash;
        // A materialized copy keeps the entry's baseline so its local edits stay publishable.
        const {stage,pointer} = relink ? await stageLink(entry.path,canonicalPath) : {stage:await stageFile(entry.path,current.files[0]),pointer:undefined};
        // Directory aliases of this file change with it; each keeps its own baseline.
        const physical = await physicalPath(entry.path);
        const shared: Record<string,Entry> = {};
        for (const [otherKey,other] of Object.entries(ledger.installs))
          if (otherKey !== key && !other.observed && await physicalPath(other.path) === physical) shared[otherKey] = {...other,pointer};
        try {await replaceFile(home,ledger,key,entry.path,stage,{...entry,pointer},entry.filename,entry.skillId,archive,{expectedHash:relink ? canonical!.hash : current.hash,shared});}
        catch (error) {
          try {await recover(home,ledger,archive);await rm(stage,{force:true});}
          catch (recoveryError) {halted = recoveryError as Error;await failReceiptsAt(entry.path);}
          throw error;
        }
      }
      for (const {path,filename} of released)
        if ((await linkTargets(path)).includes(removed)) await materialize(path,(await snapshot(path,filename)).files[0]);
    };
    const selectedPaths = new Map<string,string>();
    const canonicalConflicts = new Map<string,SkillFile[]>();
    const docs = desired.instructions ?? [];
    for (const doc of docs) {
      if (!/^[A-Za-z0-9_-]+$/.test(doc.id) || !['CLAUDE.md','AGENTS.md'].includes(doc.filename) ||
          doc.files.length !== 1 || doc.files[0].path !== doc.filename || doc.files[0].encoding ||
          Buffer.byteLength(doc.files[0].content) > limit || doc.files[0].content.includes('\0'))
        throw new Error('Invalid instruction document in desired state');
      const targets = targetsFor(doc);
      if (!targets.length) continue;
      if (halted) {
        for (const location of targets) {
          const key = instructionKey(doc.id,location);wanted.add(key);
          receipts.push({kind:'instructions',skillId:doc.id,agent:location.agent,profile:location.profile,project:location.project,
            path:location.path,revision:ledger.installs[key]?.revision ?? '',status:'failed',message:haltedMessage(),timestamp:new Date().toISOString()});
        }
        continue;
      }
      const canonicalPath = join(home,'instructions',doc.id,doc.filename);
      const desiredHash = skillRevision(doc.files);
      const desiredPortableHash = portableFilesRevision(doc.files);
      let currentCanonical;
      try {currentCanonical = await snapshot(canonicalPath,doc.filename);}
      catch (error) {
        for (const location of targets) {
          const key = instructionKey(doc.id,location);wanted.add(key);
          receipts.push({kind:'instructions',skillId:doc.id,agent:location.agent,profile:location.profile,project:location.project,
            path:location.path,revision:ledger.installs[key]?.revision ?? '',status:'failed',message:(error as Error).message,timestamp:new Date().toISOString()});
        }
        continue;
      }
      const previousCanonical = ledger.canonicals[doc.id];
      const replaceRequested = (await Promise.all(targets.map(async location => {
        const key = instructionKey(doc.id,location);
        if (desired.instructionResolutions?.[key] !== 'replace') return false;
        const checked = desired.instructionResolutionChecks?.[key];
        if (!checked) return true;
        // Heartbeat snapshots can be stale: re-read before changing the shared
        // store, which would otherwise change every linked destination at once.
        try {return (await snapshot(location.path,doc.filename)).hash === checked;}
        catch {return false;}
      }))).some(Boolean);
      if (currentCanonical.exists && currentCanonical.pointer) {
        canonicalConflicts.set(doc.id,currentCanonical.files);
      } else if (currentCanonical.exists && currentCanonical.portableHash !== desiredPortableHash &&
          (!previousCanonical || (previousCanonical.portableHash
            ? currentCanonical.portableHash !== previousCanonical.portableHash
            : currentCanonical.hash !== previousCanonical.hash)) && !replaceRequested) {
        canonicalConflicts.set(doc.id,currentCanonical.files);
      } else if (currentCanonical.portableHash !== desiredPortableHash) {
        await mkdir(dirname(canonicalPath),{recursive:true});
        if (currentCanonical.exists && (!previousCanonical ||
            (previousCanonical.portableHash
              ? currentCanonical.portableHash !== previousCanonical.portableHash
              : currentCanonical.hash !== previousCanonical.hash)))
          await archiveFiles(archive,doc.id,currentCanonical.files,canonicalPath);
        const stage = canonicalPath + '.equip-stage-' + randomUUID();
        await writeFile(stage,doc.files[0].content,{mode:doc.files[0].mode ?? 0o644});
        await chmod(stage,doc.files[0].mode ?? 0o644);
        await replaceFile(home,ledger,doc.id,canonicalPath,stage,{path:canonicalPath,hash:desiredHash,portableHash:desiredPortableHash,revision:doc.revision},doc.filename,doc.id,archive,{canonical:true});
      } else {
        ledger.canonicals[doc.id] = {...previousCanonical,path:canonicalPath,hash:currentCanonical.hash,portableHash:desiredPortableHash,revision:doc.revision};
      }
      for (const location of targets) {
        const key = instructionKey(doc.id,location);
        wanted.add(key);
        const previous = ledger.installs[key] ?? Object.values(ledger.installs).find(e => e.skillId === doc.id && e.path === location.path && !e.observed);
        const base = {kind:'instructions' as const,skillId:doc.id,agent:location.agent,profile:location.profile,project:location.project,path:location.path,timestamp:new Date().toISOString()};
        if (halted) {receipts.push({...base,revision:previous?.revision ?? '',status:'failed',message:haltedMessage()});continue;}
        try {
          if (selectedPaths.has(location.path) && selectedPaths.get(location.path) !== doc.id) throw new Error('Two instruction documents select the same file. Disable one or change its destinations.');
          selectedPaths.set(location.path,doc.id);
          const current = await snapshot(location.path,doc.filename);
          let action = desired.instructionResolutions?.[key];
          const checked = desired.instructionResolutionChecks?.[key];
          if (action && checked && current.hash !== checked) {
            receipts.push({...base,revision:previous?.revision ?? '',status:'conflicted',message:'Local instructions changed after review. Review the new version.',localFiles:current.files});continue;
          }
          const canonicalConflict = canonicalConflicts.get(doc.id);
          if (action === 'preserve' || action === 'import') {
            delete ledger.installs[key];released.push({path:location.path,filename:doc.filename});
            receipts.push({...base,instructionResolution:action,revision:previous?.revision ?? '',status:'conflicted',message:action === 'import' ? 'Imported local instructions and released management' : 'Preserved local instructions and released management',localFiles:current.files});continue;
          }
          if (canonicalConflict) {
            receipts.push({...base,revision:previous?.revision ?? '',status:'conflicted',message:'Equip instruction store changed locally and was preserved.',localFiles:canonicalConflict});continue;
          }
          const currentDesired = current.portableHash === desiredPortableHash;
          const samePointer = !previous || previous.path === location.path &&
            (previous.pointer === current.pointer || await sameManagedInstruction(home,previous,current,location.path));
          const clean = previous && samePointer && (previous.portableHash
            ? current.portableHash === previous.portableHash
            : current.hash === previous.hash || currentDesired);
          if (current.exists && !currentDesired && (!clean || !samePointer) && action !== 'replace') {
            receipts.push({...base,revision:previous?.revision ?? '',status:'conflicted',managed:Boolean(previous && !previous.observed),message:previous ? 'Local instructions changed and were preserved.' : 'Preexisting instructions have no Equip baseline. Review which version to keep.',localFiles:current.files});continue;
          }
          const alreadyManaged = previous && !previous.observed && samePointer && currentDesired;
          const entry: Entry = {...base,filename:doc.filename,revision:doc.revision,hash:current.hash,portableHash:desiredPortableHash,pointer:current.pointer};
          // Matching preexisting files can be adopted without choosing between
          // versions. Also migrate older workers' observed entries to managed links.
          if (!alreadyManaged) {
            await mkdir(dirname(location.path),{recursive:true});
            if (current.exists && !currentDesired && !clean)
              await archiveFiles(archive,doc.id,current.files,location.path);
            const {stage,pointer} = await stageLink(location.path,canonicalPath);
            entry.pointer = pointer;
            entry.hash = desiredHash;
            await replaceFile(home,ledger,key,location.path,stage,entry,doc.filename,doc.id,archive);
          }
          ledger.installs[key] = entry;
          const shadowed = location.filename === 'AGENTS.md' && await lstat(join(dirname(location.path),'AGENTS.override.md')).catch(() => null);
          receipts.push({...base,revision:doc.revision,status:shadowed ? 'failed' : 'synchronized',managed:!entry.observed,
            ...(action === 'replace' ? {instructionResolution:action} : {}),
            ...(shadowed ? {message:'Installed, but AGENTS.override.md takes precedence. Move or edit the override to use Equip instructions.'} : location.warning ? {message:location.warning} : {})});
        } catch (error) {
          await recover(home,ledger,archive).catch(recoveryError => {halted = recoveryError as Error;});
          if (halted) await failReceiptsAt(location.path);
          receipts.push({...base,revision:previous?.revision ?? '',status:'failed',message:(error as Error).message});}
      }
    }
    // Files that stay (wanted, excluded, preserved, or imported) can be another
    // entry's file through a directory alias; that entry is released, not unlinked.
    const kept: Array<[string,string]> = [];
    for (const {path} of released) kept.push(['',await physicalPath(path)]);
    for (const [key,entry] of Object.entries(ledger.installs)) {
      const action = desired.instructionResolutions?.[key];
      if (wanted.has(key) || excludedDestination(desired,entry) || action === 'preserve' || action === 'import')
        kept.push([key,await physicalPath(entry.path)]);
    }
    for (const [key,entry] of await instructionRemovalOrder(ledger.installs)) {
      if (wanted.has(key)) continue;
      if (excludedDestination(desired, entry)) continue;
      const base = {kind:'instructions' as const,skillId:entry.skillId,agent:entry.agent,profile:entry.profile,project:entry.project,path:entry.path,revision:entry.revision,timestamp:new Date().toISOString()};
      if (halted) {receipts.push({...base,status:'failed',message:haltedMessage()});continue;}
      try {
        const physical = await physicalPath(entry.path);
        if (kept.some(([k,path]) => k !== key && path === physical)) {delete ledger.installs[key];continue;}
        const current = await snapshot(entry.path,entry.filename);
        const action = desired.instructionResolutions?.[key];
        const checked = desired.instructionResolutionChecks?.[key];
        const samePointer = current.pointer === entry.pointer || await sameManagedInstruction(home,entry,current,entry.path);
        if (checked && action && current.hash !== checked) {
          receipts.push({...base,status:'conflicted',localFiles:current.files,message:'Local instructions changed after review. Review the new version.'});continue;
        }
        if (!current.exists || entry.observed || action === 'preserve' || action === 'import') {
          delete ledger.installs[key];
          if (action === 'preserve' || action === 'import') released.push({path:entry.path,filename:entry.filename});
          receipts.push({...base,status:action === 'preserve' || action === 'import' ? 'conflicted' : 'synchronized',...(action ? {instructionResolution:action} : {}),localFiles:action ? current.files : undefined,message:'Released instructions; preexisting or preserved files retained.'});
        } else if ((entry.portableHash ? current.portableHash === entry.portableHash : current.hash === entry.hash) && samePointer || action === 'replace') {
          if ((entry.portableHash ? current.portableHash !== entry.portableHash : current.hash !== entry.hash) ||
              !samePointer)
            await archiveFiles(archive,entry.skillId,current.files,entry.path);
          await detachFrom(key,entry.path);
          await rm(entry.path,{force:true});
          delete ledger.installs[key];
          receipts.push({...base,status:'synchronized',...(action ? {instructionResolution:action} : {}),message:'Removed managed instructions.'});
        } else receipts.push({...base,status:'conflicted',message:'Managed instructions were not removed because local files changed.',localFiles:current.files});
      } catch (error) {receipts.push({...base,status:'failed',message:(error as Error).message});}
    }
    await atomicJson(ledgerPath(home),ledger);
    if (halted) return receipts;
    const retainedRoot=join(home,'retained','instructions');
    const referenced=new Set(await Promise.all(Object.values(ledger.installs).map(entry=>realpath(entry.path).catch(()=>''))));
    for(const documentDir of await readdir(retainedRoot,{withFileTypes:true}).catch(()=>[])) if(documentDir.isDirectory())
      for(const snapshotDir of await readdir(join(retainedRoot,documentDir.name),{withFileTypes:true}).catch(()=>[])) if(snapshotDir.isDirectory()) {
        const path=join(retainedRoot,documentDir.name,snapshotDir.name);
        const files=await readdir(path).catch(()=>[]);
        const used=(await Promise.all(files.map(file=>realpath(join(path,file)).catch(()=>'')))).some(file=>referenced.has(file));
        if(!used)await rm(path,{recursive:true,force:true});
      }
    return receipts;
  } finally {release();}
}
