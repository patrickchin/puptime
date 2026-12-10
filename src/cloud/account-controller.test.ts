import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {createAuthClient} from 'better-auth/react';
import { createLocalDatabase,initializeLocalDatabase } from '../local/database.ts';
import { sqliteTestConnection } from '../local/sqlite-test-adapter.ts';
import { createLocalRuntime } from '../local/runtime-factory.ts';
import type { BackupGuard } from '../local/activity-backups.ts';
import { CloudApiError,createCloudApi,createSdkRequest,type CloudApi,type CloudAccountSummary } from './api.ts';
import {pushResponseSchema,type Revision} from './protocol.ts';
import { reconcileMutation } from './reconcile.ts';
import * as controllerModule from './account-controller.ts';
import {AccountDeletionError,type AccountDeletionApi} from './account-deletion.ts';
import {accountStatus,accountProblemKey} from './account-status.ts';
import type {CloudDiagnosticInput,RecordCloudDiagnostic} from './sync-diagnostics.ts';
const event={id:'one',type:'pee' as const,at:100,source:'app' as const};
async function fixture(t:TestContext,{pristine=false,exportCloud,beforeChange,deletion,diagnose}:{pristine?:boolean;exportCloud?:controllerModule.CloudExportAction;beforeChange?:BackupGuard;deletion?:AccountDeletionApi;diagnose?:RecordCloudDiagnostic}={}) {
 const database=await createLocalDatabase(sqliteTestConnection(':memory:'));t.after(()=>database.close());
 await initializeLocalDatabase(database,()=> 'pet-1');if(!pristine)await database.write(sql=>sql.runAsync('DELETE FROM routines'));
 const writes=new Set<()=>void>(),runtime=await createLocalRuntime(database,'pet-1',()=>{for(const fn of writes)fn();},beforeChange);
 const summary:CloudAccountSummary={user:{id:'account-1',email:'person@example.com',name:'Person'},cloud:{canSync:true,canExport:true},pets:[]};
 const state={credentials:false,summary,enrollCalls:0,pushCalls:0,pullCalls:0,signOutCalls:0,signOutFails:false,storageFails:false,requested:[] as string[],verifications:0,linkCalls:0,listCalls:0,linkedAccounts:[] as {userId:string;providerId:string}[]};
 const config={protocolVersion:1 as const,providers:{apple:false,google:true,email:true}};
 const api:CloudApi={config:async()=>config,account:async()=>{if(!state.credentials)throw new CloudApiError('auth-required',401);return structuredClone(state.summary);},enroll:async request=>{state.enrollCalls++;return {petId:request.confirmedPetId??request.localPetId};},push:async mutations=>{state.pushCalls++;return {accepted:[],rejected:mutations.map(mutation=>({operationId:mutation.operationId,error:'retry_later' as const}))};},pull:async after=>{state.pullCalls++;return {changes:[],cursor:after,hasMore:false};},history:async()=>({revisions:[]})};
 const identity:controllerModule.IdentityAdapter={requestEmail:async(email:string)=>{state.requested.push(email);return {error:null};},verifyEmail:async(_email:string,code:string)=>{state.verifications++;if(code!=='123456')return {error:{status:400,code:'INVALID_OTP'}};state.credentials=true;return {error:null};},signInSocial:async()=>{state.credentials=true;return {error:null};},linkSocial:async provider=>{state.linkCalls++;state.linkedAccounts.push({userId:state.summary.user.id,providerId:provider});return {error:null};},listAccounts:async()=>{state.listCalls++;return {data:structuredClone(state.linkedAccounts),error:null};},signOut:async()=>{state.signOutCalls++;if(!state.storageFails)state.credentials=false;return {error:state.signOutFails?{status:503,code:'NETWORK_ERROR'}:null};},hasCredentials:async()=>{if(state.storageFails)throw new Error('secure storage failed');return state.credentials;}};
 const timers:Array<{fn:()=>void;delay:number;cancelled:boolean}>=[];
 assert.equal(typeof controllerModule.createAccountController,'function');
 const controller=controllerModule.createAccountController({runtime,api,identity,exportCloud,deletion,diagnose,subscribeLocalWrites:(fn:()=>void)=>{writes.add(fn);return()=>{writes.delete(fn);};},defer:(fn:()=>void,delay:number)=>{const task={fn,delay,cancelled:false};timers.push(task);return()=>{task.cancelled=true;};},changed:()=>{}});
 t.after(()=>controller.stop());
 return {controller,runtime,state,api,identity,config,timers};
}

async function localTables(runtime:Awaited<ReturnType<typeof createLocalRuntime>>) {
 return runtime.database.read(async sql=>{
  const tables=await sql.getAllAsync<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  return Promise.all(tables.map(async({name})=>[name,await sql.getAllAsync(`SELECT * FROM "${name.replaceAll('"','""')}" ORDER BY rowid`)]));
 });
}

for(const endpoint of ['config','account'] as const)test(`a pending passive ${endpoint} query preserves owner/history/outbox without locking guest navigation`,async t=>{
 const f=await fixture(t);f.state.credentials=true;await f.controller.refresh();await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);
 const owner=await f.runtime.sync.status(f.runtime.petId);assert.equal(owner.accountId,'account-1');assert.ok(owner.pending>0);
 const before=await localTables(f.runtime);let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 if(endpoint==='config')f.api.config=async()=>{entered();await gate;return f.config;};
 else f.api.account=async()=>{entered();await gate;return structuredClone(f.state.summary);};
 const request=f.controller.refresh();await started;
 assert.equal(f.controller.read().busy,true);assert.equal(f.controller.read().accountActionPending,false);assert.deepEqual(await localTables(f.runtime),before);
 release();assert.equal(await request,'ok');assert.equal(f.controller.read().accountActionPending,false);
 assert.deepEqual(await localTables(f.runtime),before);assert.equal(f.state.credentials,true);assert.equal(f.state.enrollCalls,0);assert.equal(f.state.pushCalls,0);assert.equal(f.state.signOutCalls,0);
});

test('passive recovery attempts and offline refresh never become an account-action lock',async t=>{
 const f=await fixture(t);await f.runtime.storage.appendEvents([event]);const before=await localTables(f.runtime);
 f.api.config=async()=>{throw new CloudApiError('network');};f.controller.setActive(true);assert.equal(await f.controller.refresh(),'error');
 assert.equal(f.controller.read().accountActionPending,false);const recovery=f.timers.find(timer=>!timer.cancelled&&timer.delay===1000)!;assert.ok(recovery);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 f.api.config=async()=>{entered();await gate;throw new CloudApiError('network');};recovery.cancelled=true;recovery.fn();await started;
 assert.equal(f.controller.read().busy,true);assert.equal(f.controller.read().accountActionPending,false);assert.deepEqual(await localTables(f.runtime),before);
 release();for(let i=0;i<50&&f.controller.read().busy;i++)await tick();
 assert.equal(f.controller.read().busy,false);assert.equal(f.controller.read().accountActionPending,false);assert.ok(f.timers.some(timer=>!timer.cancelled&&timer.delay===2000));
 f.controller.setOnline(false);assert.equal(await f.controller.refresh(),'error');assert.equal(f.controller.read().accountActionPending,false);
 assert.deepEqual(await localTables(f.runtime),before);assert.equal(f.state.enrollCalls,0);assert.equal(f.state.pushCalls,0);
});

for(const action of ['email','verify','social','enable','restore','sign-out','delete'] as const)test(`a pending explicit ${action} action locks guest navigation and releases its lock on failure/cancellation`,async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});
 const signedIn=['enable','restore','sign-out','delete'].includes(action);f.state.credentials=signedIn;await f.controller.refresh();
 if(signedIn)await enrollLocal(f.runtime);if(action==='verify')assert.equal(await f.controller.requestEmail('qa@example.invalid'),'ok');await f.runtime.storage.appendEvents([event]);const before=await localTables(f.runtime);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 const held=async()=>{entered();await gate;};
 let request:Promise<controllerModule.AccountActionResult>;
 if(action==='email'){f.identity.requestEmail=async()=>{await held();return {error:{status:503}};};request=f.controller.requestEmail('qa@example.invalid');}
 else if(action==='verify'){f.identity.verifyEmail=async()=>{await held();return {error:{status:400}};};request=f.controller.verifyEmail('qa@example.invalid','123456');}
 else if(action==='social'){f.identity.signInSocial=async()=>{await held();return {error:null,cancelled:true};};request=f.controller.signInSocial('google');}
 else if(action==='sign-out'){f.identity.signOut=async()=>{await held();return {error:{status:500,code:'NATIVE_SIGN_OUT_FAILED'}};};request=f.controller.signOut({confirmPending:true});}
 else if(action==='delete'){d.deletion.check=async()=>{await held();throw new Error('Synthetic check failure');};request=f.controller.prepareDeletion();}
 else{f.api.account=async()=>{await held();throw new CloudApiError('network');};request=f.controller.enableCloud({mode:action==='restore'?'restore':'combine'});}
 assert.equal(f.controller.read().accountActionPending,true,'Queued actions lock immediately, before their first await.');await started;
 assert.equal(f.controller.read().busy,true);assert.equal(f.controller.read().accountActionPending,true);assert.deepEqual(await localTables(f.runtime),before);
 release();assert.equal(await request,action==='social'?'cancelled':'error');assert.equal(f.controller.read().accountActionPending,false);
 assert.equal(f.controller.read().problem,action==='social'?null:action==='email'?'server-error':action==='verify'?'invalid-code':action==='sign-out'?'sign-out-failed':action==='delete'?'local-storage':'network');
 assert.deepEqual(await localTables(f.runtime),before);assert.equal(f.state.credentials,signedIn);assert.equal(f.state.enrollCalls,0);assert.equal(f.state.pushCalls,0);
});

test('queued actions remain locked across an invalidated refresh and overlapping settlements',async t=>{
 const f=await fixture(t);await f.runtime.storage.appendEvents([event]);const before=await localTables(f.runtime);
 let releaseConfig!:(value:typeof f.config)=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
 f.api.config=()=>{entered();return new Promise(resolve=>{releaseConfig=resolve;});};
 const refresh=f.controller.refresh();await started;assert.equal(f.controller.read().accountActionPending,false);
 let releaseIdentity!:()=>void,identityEntered!:()=>void;const identityGate=new Promise<void>(resolve=>{releaseIdentity=resolve;}),identityStarted=new Promise<void>(resolve=>{identityEntered=resolve;});
 f.identity.requestEmail=async()=>{identityEntered();await identityGate;return {error:{status:503}};};
 const first=f.controller.requestEmail('qa@example.invalid');assert.equal(f.controller.read().accountActionPending,true);
 const second=f.controller.requestEmail('invalid');assert.equal(await second,'cancelled','The existing identity guard still rejects overlap.');assert.equal(f.controller.read().accountActionPending,true);
 f.api.config=async()=>f.config;releaseConfig(f.config);assert.equal(await refresh,'cancelled');await identityStarted;assert.equal(f.controller.read().accountActionPending,true);
 const last=f.controller.retry();assert.equal(f.controller.read().accountActionPending,true);
 let releaseAccount!:()=>void,accountEntered!:()=>void;const accountGate=new Promise<void>(resolve=>{releaseAccount=resolve;}),accountStarted=new Promise<void>(resolve=>{accountEntered=resolve;});
 f.api.account=async()=>{accountEntered();await accountGate;throw new CloudApiError('network');};releaseIdentity();assert.equal(await first,'error');await accountStarted;
 assert.equal(f.controller.read().accountActionPending,true,'Settling one action cannot unlock a later queued action.');
 releaseAccount();assert.equal(await last,'error');assert.equal(f.controller.read().accountActionPending,false);assert.deepEqual(await localTables(f.runtime),before);
 assert.equal(f.controller.read().problem,'network');assert.equal(f.state.enrollCalls,0);assert.equal(f.state.pushCalls,0);
});

test('invalid and disposed account actions settle without leaving a pending lock',async t=>{
 const f=await fixture(t);const before=await localTables(f.runtime);
 assert.equal(await f.controller.requestEmail('invalid'),'error');assert.equal(f.controller.read().problem,'invalid-email');assert.equal(f.controller.read().accountActionPending,false);
 f.controller.stop();assert.equal(await f.controller.retry(),'error');assert.equal(f.controller.read().accountActionPending,false);assert.deepEqual(await localTables(f.runtime),before);
});

test('a pending-work confirmation releases the action lock without detaching or clearing credentials',async t=>{
 const f=await fixture(t);f.state.credentials=true;await f.controller.refresh();await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);const before=await localTables(f.runtime);
 const request=f.controller.signOut({confirmPending:false});assert.equal(f.controller.read().accountActionPending,true);
 assert.equal(await request,'pending-confirmation-required');assert.equal(f.controller.read().accountActionPending,false);assert.equal(f.controller.read().problem,'pending-confirmation-required');
 assert.deepEqual(await localTables(f.runtime),before);assert.equal(f.state.credentials,true);assert.equal(f.state.signOutCalls,0);
});

test('identity adapter uses official explicit linking and normalizes only safe account fields',async()=>{
 const calls:unknown[]=[],sdk={emailOtp:{sendVerificationOtp:async()=>({error:null})},signIn:{emailOtp:async()=>({error:null}),social:async(input:unknown)=>{calls.push(input);return {error:null};}},signOut:async()=>({error:null}),getCookie:async()=> 'managed-cookie',linkSocial:async(input:unknown)=>{calls.push(input);return {error:null};},listAccounts:async()=>({data:[{userId:'owner',providerId:'google',accountId:'private-subject',accessToken:'private-token'}] as unknown,error:null})};
 const identity=controllerModule.createIdentityAdapter(sdk);
 await identity.signInSocial('google');await identity.linkSocial('apple');
 assert.deepEqual(calls,[{provider:'google',callbackURL:'puptime://account',errorCallbackURL:'puptime://account'},{provider:'apple',callbackURL:'puptime://account',errorCallbackURL:'puptime://account'}]);
 const playIdentity=controllerModule.createIdentityAdapter(sdk,{callbackURL:'org.puptime://account'});
 await playIdentity.signInSocial('google');await playIdentity.linkSocial('google');
 assert.deepEqual(calls.slice(2),Array.from({length:2},()=>({provider:'google',callbackURL:'org.puptime://account',errorCallbackURL:'org.puptime://account'})));
 assert.deepEqual(await identity.listAccounts(),{data:[{userId:'owner',providerId:'google'}],error:null});
 sdk.listAccounts=async()=>({data:[{providerId:'google'}],error:null});
 assert.deepEqual(await identity.listAccounts(),{data:null,error:{status:502,code:'INVALID_RESPONSE'}});
});

test('native Apple credentials use official SDK sign-in and explicit linking; cancellation or credential failure never dispatches',async()=>{
 const calls:unknown[]=[],sdk={emailOtp:{sendVerificationOtp:async()=>({error:null})},signIn:{emailOtp:async()=>({error:null}),social:async(input:unknown)=>{calls.push(['sign-in',input]);return {error:null};}},signOut:async()=>({error:null}),getCookie:async()=>'',linkSocial:async(input:unknown)=>{calls.push(['link',input]);return {error:null};},listAccounts:async()=>({data:[],error:null})};
 const idToken={token:'native-signed-token',nonce:'raw-nonce'};
 const identity=controllerModule.createIdentityAdapter(sdk,{appleIdToken:async()=>idToken});
 await identity.signInSocial('apple');await identity.linkSocial('apple');await identity.signInSocial('google');
 const input={provider:'apple',callbackURL:'puptime://account',errorCallbackURL:'puptime://account',idToken};
 assert.deepEqual(calls,[['sign-in',input],['link',input],['sign-in',{provider:'google',callbackURL:'puptime://account',errorCallbackURL:'puptime://account'}]]);
 const cancelled=controllerModule.createIdentityAdapter(sdk,{appleIdToken:async()=>null});
 assert.deepEqual(await cancelled.signInSocial('apple'),{error:null,cancelled:true});assert.deepEqual(await cancelled.linkSocial('apple'),{error:null,cancelled:true});
 const failed=controllerModule.createIdentityAdapter(sdk,{appleIdToken:async()=>{throw new Error('private native details');}});
 assert.deepEqual(await failed.signInSocial('apple'),{error:{status:400,code:'NATIVE_AUTH_FAILED'}});assert.equal(calls.length,3);
});

test('native Google credentials use official SDK sign-in and explicit linking without a browser or provider access token',async()=>{
 const calls:unknown[]=[],sdk={emailOtp:{sendVerificationOtp:async()=>({error:null})},signIn:{emailOtp:async()=>({error:null}),social:async(input:unknown)=>{calls.push(['sign-in',input]);return {error:null};}},signOut:async()=>({error:null}),getCookie:async()=>'',linkSocial:async(input:unknown)=>{calls.push(['link',input]);return {error:null};},listAccounts:async()=>({data:[],error:null})};
 const idToken={token:'native-google-id-token'},identity=controllerModule.createIdentityAdapter(sdk,{googleIdToken:async()=>idToken});
 await identity.signInSocial('google');await identity.linkSocial('google');
 const input={provider:'google',callbackURL:'puptime://account',errorCallbackURL:'puptime://account',idToken};
 assert.deepEqual(calls,[['sign-in',input],['link',input]]);
 const cancelled=controllerModule.createIdentityAdapter(sdk,{googleIdToken:async()=>null});assert.deepEqual(await cancelled.signInSocial('google'),{error:null,cancelled:true});assert.deepEqual(await cancelled.linkSocial('google'),{error:null,cancelled:true});
 const failed=controllerModule.createIdentityAdapter(sdk,{googleIdToken:async()=>{throw new Error('private Google SDK details');}});assert.deepEqual(await failed.signInSocial('google'),{error:{status:400,code:'NATIVE_AUTH_FAILED'}});assert.equal(calls.length,2);
});

test('native provider cleanup precedes SDK sign-out and a cleanup failure never discards the active session',async()=>{
 const calls:string[]=[],sdk={emailOtp:{sendVerificationOtp:async()=>({error:null})},signIn:{emailOtp:async()=>({error:null}),social:async()=>({error:null})},signOut:async()=>{calls.push('better-auth');return {error:null};},getCookie:async()=>'',linkSocial:async()=>({error:null}),listAccounts:async()=>({data:[],error:null})};
 const identity=controllerModule.createIdentityAdapter(sdk,{nativeSignOut:async()=>{calls.push('google-sdk');}});assert.deepEqual(await identity.signOut(),{error:null});assert.deepEqual(calls,['google-sdk','better-auth']);
 const failed=controllerModule.createIdentityAdapter(sdk,{nativeSignOut:async()=>{throw new Error('private Keychain failure');}});assert.deepEqual(await failed.signOut(),{error:{status:500,code:'NATIVE_SIGN_OUT_FAILED'}});assert.equal(calls.length,2);
});

test('failed native provider cleanup preserves the signed-in owner and pending queue for sign-out retry',async t=>{
 const {controller,runtime,state,identity}=await fixture(t);state.credentials=true;await controller.refresh();await controller.enableCloud({});await runtime.storage.appendEvents([event]);const before=await localTables(runtime);
 identity.signOut=async()=>({error:{status:500,code:'NATIVE_SIGN_OUT_FAILED'}});
 assert.equal(await controller.signOut({confirmPending:true}),'error');assert.equal(controller.read().problem,'sign-out-failed');assert.equal(controller.read().account!.user.id,'account-1');assert.deepEqual(await localTables(runtime),before);
 identity.signOut=async()=>{state.credentials=false;return {error:null};};assert.equal(await controller.signOut({confirmPending:true}),'ok');assert.equal(controller.read().account,null);
});

for(const provider of ['apple','google'] as const)test(`cancelled native ${provider} sign-in and linking keep every local table and account choice intact without an error`,async t=>{
 const {controller,runtime,state,identity,config}=await fixture(t);config.providers[provider]=true;await runtime.storage.appendEvents([event]);await controller.refresh();
 const before=await localTables(runtime);identity.signInSocial=async()=>({error:null,cancelled:true});
 assert.equal(await controller.signInSocial(provider),'cancelled');assert.equal(controller.read().problem,null);assert.equal(controller.read().busy,false);assert.equal(controller.read().account,null);assert.deepEqual(await localTables(runtime),before);
 state.credentials=true;await controller.refresh();identity.linkSocial=async()=>({error:null,cancelled:true});
 assert.equal(await controller.connectProvider(provider),'cancelled');assert.equal(controller.read().problem,null);assert.equal(controller.read().linkingProvider,null);assert.equal(controller.read().account!.user.id,'account-1');assert.deepEqual(await localTables(runtime),before);assert.equal(state.enrollCalls,0);assert.equal(state.pushCalls,0);
});

test('refresh and retry load connected providers only for configured signed-in identities',async t=>{
 const {controller,state,config}=await fixture(t);config.providers.google=false;state.credentials=true;
 assert.equal(await controller.refresh(),'ok');assert.equal(state.listCalls,0);assert.deepEqual(controller.read().linkedProviders,[]);
 config.providers.apple=true;state.linkedAccounts=[{userId:'account-1',providerId:'apple'},{userId:'account-1',providerId:'other'}];
 assert.equal(await controller.refresh(),'ok');assert.deepEqual(controller.read().linkedProviders,['apple']);
 state.linkedAccounts.push({userId:'account-1',providerId:'google'});
 assert.equal(await controller.retry(),'ok');assert.deepEqual(controller.read().linkedProviders,['apple','google']);
 state.credentials=false;await controller.refresh();assert.equal(controller.read().linkedProviders,null);
});

test('connecting a provider retains every local table and pending operation without activating cloud',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();
 const before=await localTables(runtime),status=await runtime.sync.status(runtime.petId);assert.ok(status.pending>0);
 assert.equal(await controller.connectProvider('google'),'ok');assert.deepEqual(controller.read().linkedProviders,['google']);assert.equal(controller.read().linkingProvider,null);
 assert.deepEqual(await localTables(runtime),before);assert.deepEqual(await runtime.sync.status(runtime.petId),status);
 assert.equal(state.signOutCalls,0);assert.equal(state.credentials,true);assert.equal(state.linkCalls,1);
 assert.equal(await controller.connectProvider('google'),'ok');assert.equal(state.linkCalls,1);
});

test('a signed-in local-only owner can connect a provider without enrollment or uploads',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await runtime.storage.appendEvents([event]);await controller.refresh();const before=await localTables(runtime);
 assert.equal(await controller.connectProvider('google'),'ok');assert.deepEqual(await localTables(runtime),before);assert.equal((await runtime.sync.status(runtime.petId)).state,'local');
});

test('an OAuth initiation response without a newly linked account is honestly incomplete',async t=>{
 const {controller,runtime,state,identity}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();const before=await localTables(runtime);
 identity.linkSocial=async()=>({error:null});
 assert.equal(await controller.connectProvider('google'),'error');assert.equal(controller.read().problem,'link-incomplete');assert.deepEqual(controller.read().linkedProviders,[]);
 assert.deepEqual(await localTables(runtime),before);assert.equal(state.credentials,true);assert.equal(state.signOutCalls,0);
});

test('returning from the provider browser does not erase the incomplete result with a queued foreground refresh',async t=>{
 const {controller,state,identity}=await fixture(t);state.credentials=true;controller.setActive(true);await controller.refresh();
 let release!:()=>void,started!:()=>void;const entered=new Promise<void>(resolve=>{started=resolve;});
 identity.linkSocial=async()=>{started();await new Promise<void>(resolve=>{release=resolve;});return {error:null};};
 const request=controller.connectProvider('google');await entered;controller.setActive(false);controller.setActive(true);release();
 assert.equal(await request,'error');await tick();assert.equal(controller.read().problem,'link-incomplete');
});

test('a lost linking reply stays unconfirmed until retry reconciles the same owner without replaying OAuth',async t=>{
 const {controller,runtime,state,identity}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();const before=await localTables(runtime);
 identity.linkSocial=async()=>{state.linkCalls++;state.linkedAccounts=[{userId:'account-1',providerId:'google'}];throw new Error('response lost');};
 assert.equal(await controller.connectProvider('google'),'error');assert.equal(controller.read().problem,'network');assert.deepEqual(controller.read().linkedProviders,[]);
 assert.equal(await controller.retry(),'ok');assert.deepEqual(controller.read().linkedProviders,['google']);assert.equal(state.linkCalls,1);assert.deepEqual(await localTables(runtime),before);
});

test('a delayed post-link provider list is fenced against a replacement local generation',async t=>{
 const {controller,runtime,state,identity}=await fixture(t);state.credentials=true;const owner=await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();
 let release!:(value:{data:{userId:string;providerId:string}[];error:null})=>void,started!:()=>void,count=0;const entered=new Promise<void>(resolve=>{started=resolve;});
 identity.listAccounts=async()=>{if(++count===1)return {data:[],error:null};started();return new Promise(resolve=>{release=resolve;});};
 const request=controller.connectProvider('google');await entered;await runtime.sync.detach({...owner,confirmedThrough:(await runtime.sync.status(runtime.petId)).pendingThrough});await runtime.sync.prepareAssociation({accountId:'account-1',localPetId:runtime.petId,deviceId:runtime.deviceId,enrollment:{operationId:'new-list-generation',deviceId:runtime.deviceId,localPetId:runtime.petId,name:'My puppy'}});const before=await localTables(runtime);
 release({data:[{userId:'account-1',providerId:'google'}],error:null});assert.equal(await request,'error');assert.equal(controller.read().problem,'account-mismatch');assert.equal(controller.read().linkedProviders,null);assert.deepEqual(await localTables(runtime),before);
});

test('duplicate linking taps dispatch once and preserve legitimate writes made while OAuth is open',async t=>{
 const {controller,runtime,state,identity}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();
 let release!:()=>void,started!:()=>void;const entered=new Promise<void>(resolve=>{started=resolve;});
 identity.linkSocial=async()=>{state.linkCalls++;started();await new Promise<void>(resolve=>{release=resolve;});state.linkedAccounts=[{userId:'account-1',providerId:'google'}];return {error:null};};
 const request=controller.connectProvider('google');await entered;assert.equal(controller.read().linkingProvider,'google');
 assert.equal(await controller.connectProvider('google'),'cancelled');assert.equal(await controller.signInSocial('google'),'cancelled');
 await runtime.storage.appendEvents([{...event,id:'written-during-oauth',at:200}]);const before=await localTables(runtime);release();assert.equal(await request,'ok');
 assert.equal(state.linkCalls,1);assert.deepEqual(await localTables(runtime),before);assert.equal((await runtime.storage.loadEvents()).length,2);
});

for(const change of ['session','owner','dispose','network','auth-expired'] as const)test(`a linking completion after ${change} cannot publish a stale connected state`,async t=>{
 const {controller,runtime,state,api,identity}=await fixture(t);state.credentials=true;const owner=await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();
 let release!:()=>void,started!:()=>void;const entered=new Promise<void>(resolve=>{started=resolve;});
 identity.linkSocial=async()=>{started();await new Promise<void>(resolve=>{release=resolve;});state.linkedAccounts=[{userId:'account-1',providerId:'google'}];return {error:null};};
 const request=controller.connectProvider('google');await entered;
 if(change==='session')state.summary={...state.summary,user:{...state.summary.user,id:'account-2'}};
 if(change==='owner'){await runtime.sync.detach({...owner,confirmedThrough:(await runtime.sync.status(runtime.petId)).pendingThrough});await runtime.sync.prepareAssociation({accountId:'account-1',localPetId:runtime.petId,deviceId:runtime.deviceId,enrollment:{operationId:'replacement-owner',deviceId:runtime.deviceId,localPetId:runtime.petId,name:'My puppy'}});}
 if(change==='network')controller.setOnline(false);
 if(change==='auth-expired')state.credentials=false;
 let laterAccountCalls=0;const original=api.account;api.account=async()=>{laterAccountCalls++;return original();};
 const listCalls=state.listCalls,before=await localTables(runtime);if(change==='dispose')controller.stop();const frozen=controller.read();
 release();assert.equal(await request,'error');assert.notDeepEqual(controller.read().linkedProviders,['google']);assert.deepEqual(await localTables(runtime),before);
 assert.equal(state.signOutCalls,0);
 if(change==='dispose'){assert.equal(controller.read(),frozen);assert.equal(laterAccountCalls,0);assert.equal(state.listCalls,listCalls);}
 if(change==='session'||change==='owner')assert.equal(controller.read().problem,'account-mismatch');
 if(change==='auth-expired'){assert.equal(controller.read().account,null);assert.equal(controller.read().problem,'auth-required');}
});

test('a provider list from another user or a failed verification never claims a new connection',async t=>{
 const {controller,state,identity}=await fixture(t);state.credentials=true;await controller.refresh();
 identity.linkSocial=async()=>({error:null});identity.listAccounts=async()=>({data:[{userId:'other-owner',providerId:'google'}],error:null});
 assert.equal(await controller.connectProvider('google'),'error');assert.equal(controller.read().problem,'account-mismatch');assert.equal(controller.read().linkedProviders,null);
 identity.listAccounts=async()=>({data:null,error:{status:503}});assert.equal(await controller.refresh(),'error');assert.equal(controller.read().linkedProviders,null);
 identity.listAccounts=async()=>{throw new Error('network');};assert.equal(await controller.refresh(),'error');assert.equal(controller.read().problem,'network');
});

test('provider linking rejects offline unavailable unauthenticated and mismatched owners before OAuth',async t=>{
 const {controller,runtime,state}=await fixture(t);await controller.refresh();assert.equal(await controller.connectProvider('google'),'error');
 state.credentials=true;await controller.refresh();assert.equal(await controller.connectProvider('apple'),'error');
 controller.setOnline(false);assert.equal(await controller.connectProvider('google'),'error');controller.setOnline(true);
 await runtime.sync.prepareAssociation({accountId:'different-owner',localPetId:runtime.petId,deviceId:runtime.deviceId,enrollment:{operationId:'wrong-owner',deviceId:runtime.deviceId,localPetId:runtime.petId,name:'My puppy'}});
 assert.equal(await controller.connectProvider('google'),'error');assert.equal(controller.read().problem,'account-mismatch');assert.equal(state.linkCalls,0);
});

test('an unconfirmed social browser sign-in keeps its input and explains the original-method path',async t=>{
 const {controller,runtime,identity}=await fixture(t);await controller.refresh();await controller.requestEmail('person@example.com');identity.signInSocial=async()=>({error:null});const before=await localTables(runtime);
 assert.equal(await controller.signInSocial('google'),'error');assert.equal(controller.read().problem,'social-incomplete');assert.equal(controller.read().codeSentTo,'person@example.com');assert.deepEqual(await localTables(runtime),before);
});

test('first-launch restore validates local work before associating local records',async t=>{
 const {controller,runtime,state}=await fixture(t,{pristine:true});
 state.credentials=true;state.summary.pets=[{id:'cloud-pet',name:'Basil',eventCount:2}];
 await runtime.storage.appendEvents([event]);await controller.refresh();
 assert.equal(await controller.enableCloud({confirmedPetId:'cloud-pet',mode:'restore'}),'confirmation-required');
 assert.equal((await runtime.sync.status('pet-1')).state,'local');
 assert.deepEqual(await runtime.storage.loadEvents(),[event]);
});

test('first-launch local fallback detaches a staged restore and keeps account credentials',async t=>{
 const {controller,runtime,state,timers}=await fixture(t,{pristine:true});
 state.credentials=true;state.summary.cloud={canSync:true,canExport:true};
 state.summary.pets=[{id:'cloud-pet',name:'Basil',eventCount:2}];await controller.refresh();
 assert.equal(await controller.enableCloud({confirmedPetId:'cloud-pet',mode:'restore'}),'ok');
 const status=await runtime.sync.status('pet-1');assert.ok(status.generation);
 const fence={generation:status.generation,accountId:'account-1'};
 await runtime.sync.stageBaseline({...fence,page:{changes:[],cursor:0,hasMore:false}});
 assert.equal(await controller.continueLocally(),'ok');
 assert.equal(state.credentials,true);assert.equal(state.signOutCalls,0);
 assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.equal(await runtime.sync.enrollmentState(),null);
 assert.equal((await runtime.storage.loadSchedule()).length,12);
 controller.setActive(true);await controller.refresh();await runtime.storage.appendEvents([event]);await controller.refresh();
 assert.equal(timers.filter(timer=>!timer.cancelled).length,0);
 assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 assert.equal((await runtime.sync.status('pet-1')).pending,0);
});

test('first-launch local fallback confirms pending work and never detaches after setup completed',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await controller.refresh();
 await controller.enableCloud({});const status=await runtime.sync.status('pet-1');assert.ok(status.generation);
 const fence={generation:status.generation,accountId:'account-1'};
 await runtime.sync.stageBaseline({...fence,page:{changes:[],cursor:0,hasMore:false}});
 await runtime.sync.completeAssociation({...fence,cloudPetId:'pet-1'});await runtime.storage.appendEvents([event]);await controller.refresh();
 const before=await runtime.sync.status('pet-1');assert.ok(before.pending>0);
 assert.equal(await controller.continueLocally(),'pending-confirmation-required');
 assert.deepEqual(await runtime.sync.status('pet-1'),before);
 await runtime.storage.completeOnboarding();
 assert.equal(await controller.continueLocally({confirmPending:true}),'cancelled');
 assert.deepEqual(await runtime.sync.status('pet-1'),before);assert.equal(state.credentials,true);
});

test('first-launch confirmed local fallback retains pending records without signing out',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await controller.refresh();await controller.enableCloud({});
 const status=await runtime.sync.status('pet-1');assert.ok(status.generation);const fence={generation:status.generation,accountId:'account-1'};
 await runtime.sync.stageBaseline({...fence,page:{changes:[],cursor:0,hasMore:false}});await runtime.sync.completeAssociation({...fence,cloudPetId:'pet-1'});
 await runtime.storage.appendEvents([event]);await controller.refresh();assert.ok((await runtime.sync.status('pet-1')).pending>0);
 assert.equal(await controller.continueLocally({confirmPending:true}),'ok');
 assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 assert.equal(state.credentials,true);assert.equal(state.signOutCalls,0);
});

test('first-launch restore confirmation pauses automatic retries until an explicit local decision',async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t,{pristine:true});
 state.credentials=true;state.summary.cloud={canSync:true,canExport:true};
 state.summary.pets=[{id:'cloud-pet',name:'Basil',eventCount:0}];await controller.refresh();
 let enrollments=0;api.enroll=async()=>{enrollments++;return {petId:'cloud-pet'};};
 api.pull=async after=>{await runtime.storage.appendEvents([event]);return {changes:[],cursor:after,hasMore:false};};
 await controller.enableCloud({confirmedPetId:'cloud-pet',mode:'restore'});controller.setActive(true);await controller.refresh();
 const task=timers.find(timer=>!timer.cancelled)!;assert.ok(task);task.cancelled=true;task.fn();await tick();
 assert.equal(controller.read().problem,'confirmation-required');assert.equal(enrollments,1);
 assert.equal(timers.filter(timer=>!timer.cancelled).length,0);
 await controller.refresh();assert.equal(timers.filter(timer=>!timer.cancelled).length,0);
 assert.equal(controller.read().problem,'confirmation-required');
 assert.equal(await controller.continueLocally(),'ok');assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 assert.equal((await runtime.sync.status('pet-1')).state,'local');
});

test('first-launch local recovery remains available without a configured identity client',async t=>{
 const {runtime}=await fixture(t,{pristine:true});
 assert.equal(typeof controllerModule.continueFirstLaunchLocally,'function');
 await runtime.sync.prepareAssociation({accountId:'account-1',localPetId:'pet-1',deviceId:runtime.deviceId,enrollment:{operationId:'offline-restore',deviceId:runtime.deviceId,localPetId:'pet-1',name:'Basil',confirmedPetId:'cloud-pet'},mode:'restore'});
 assert.equal(await controllerModule.continueFirstLaunchLocally(runtime),'ok');
 assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.equal((await runtime.storage.loadSchedule()).length,12);
 await runtime.storage.completeOnboarding();assert.equal(await controllerModule.continueFirstLaunchLocally(runtime),'cancelled');
});

test('first-launch duplicate email taps dispatch one request and keep the original challenge',async t=>{
 const {controller,state}=await fixture(t);await controller.refresh();
 assert.deepEqual(await Promise.all([controller.requestEmail('person@example.com'),controller.requestEmail('person@example.com')]),['ok','cancelled']);
 assert.deepEqual(state.requested,['person@example.com']);assert.equal(controller.read().codeSentTo,'person@example.com');
 assert.equal(controller.read().problem,null);
});

test('first-launch duplicate verification taps never replay a consumed code or replace successful sign-in with an error',async t=>{
 const {controller,state,runtime}=await fixture(t);await controller.refresh();await controller.requestEmail('person@example.com');
 assert.deepEqual(await Promise.all([controller.verifyEmail('person@example.com','123456'),controller.verifyEmail('person@example.com','123456')]),['ok','cancelled']);
 assert.equal(state.verifications,1);assert.equal(controller.read().account!.user.id,'account-1');assert.equal(controller.read().problem,null);
 assert.equal((await runtime.sync.status('pet-1')).state,'local');
});

test('first-launch duplicate social taps keep a successful account instead of reporting an account mismatch',async t=>{
 const {controller}=await fixture(t);await controller.refresh();
 assert.deepEqual(await Promise.all([controller.signInSocial('google'),controller.signInSocial('google')]),['ok','cancelled']);
 assert.equal(controller.read().account!.user.id,'account-1');assert.equal(controller.read().problem,null);
});

test('configuration and sign-in are optional and never implicitly upload or associate local history',async t=>{
 const {controller,runtime,state}=await fixture(t);await runtime.storage.appendEvents([event]);const before=await localTables(runtime);
 await controller.refresh();assert.equal(controller.read().account,null);assert.equal(controller.read().config!.providers.email,true);
 assert.equal(await controller.requestEmail('person@example.com'),'ok');assert.equal(controller.read().codeSentTo,'person@example.com');
 assert.equal(await controller.verifyEmail('person@example.com','123456'),'ok');assert.equal(controller.read().account!.user.id,'account-1');
 assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 assert.equal(controller.read().account!.cloud.canSync,true);assert.deepEqual([state.enrollCalls,state.pushCalls,state.pullCalls],[0,0,0]);assert.deepEqual(await localTables(runtime),before);
});

test('invalid fields, wrong codes and unavailable providers fail without replacing signup input or local data',async t=>{
 const {controller,state}=await fixture(t);await controller.refresh();
 assert.equal(await controller.requestEmail('bad email'),'error');assert.deepEqual(state.requested,[]);
 await controller.requestEmail('person@example.com');assert.equal(await controller.verifyEmail('person@example.com','000000'),'error');assert.equal(controller.read().problem,'invalid-code');assert.equal(controller.read().codeSentTo,'person@example.com');
 assert.equal(await controller.signInSocial('apple'),'error');assert.equal(controller.read().problem,'provider-unavailable');assert.equal(controller.read().account,null);
});

test('explicitly enabling cloud associates existing local history without a separate activation request',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await runtime.storage.appendEvents([event]);await controller.refresh();
 assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.deepEqual([state.enrollCalls,state.pushCalls,state.pullCalls],[0,0,0]);
 assert.equal(await controller.enableCloud({}),'ok');const saved=await runtime.sync.enrollmentState();
 assert.match(saved!.request.operationId,/^op_[a-f0-9]{32}$/);
 assert.equal(saved!.accountId,'account-1');assert.equal(saved!.request.localPetId,'pet-1');assert.equal((await runtime.sync.status('pet-1')).state,'preparing');
 assert.deepEqual(await runtime.storage.loadEvents(),[event]);assert.deepEqual([state.enrollCalls,state.pushCalls,state.pullCalls],[0,0,0]);
});

test('existing-cloud confirmation precedes durable local association',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;state.summary.pets=[{id:'cloud-pet',name:'Cloud puppy',eventCount:12}];await runtime.storage.appendEvents([event]);await controller.refresh();
 assert.equal(await controller.enableCloud({}),'confirmation-required');assert.equal((await runtime.sync.status('pet-1')).state,'local');
 assert.equal(await controller.enableCloud({confirmedPetId:'different'}),'confirmation-required');
 assert.equal(await controller.enableCloud({confirmedPetId:'cloud-pet'}),'ok');
 const saved=await runtime.sync.enrollmentState();assert.equal(saved!.request.confirmedPetId,'cloud-pet');assert.equal(saved!.accountId,'account-1');assert.equal((await runtime.sync.status('pet-1')).state,'preparing');
});

test('forbidden cloud access never prepares or uploads local history',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;state.summary.cloud={canSync:false,canExport:false};await runtime.storage.appendEvents([event]);await controller.refresh();const before=await localTables(runtime);
 assert.equal(await controller.enableCloud({}),'error');assert.equal(controller.read().problem,'forbidden');assert.equal((await runtime.sync.status('pet-1')).state,'local');
 assert.deepEqual(await localTables(runtime),before);assert.deepEqual([state.enrollCalls,state.pushCalls,state.pullCalls],[0,0,0]);
});

async function enrollLocal(runtime:Awaited<ReturnType<typeof createLocalRuntime>>) {
 const owner={...await runtime.sync.prepareAssociation({accountId:'account-1',localPetId:runtime.petId,deviceId:runtime.deviceId,enrollment:{operationId:'enroll-1',deviceId:runtime.deviceId,localPetId:runtime.petId,name:'My puppy'}}),accountId:'account-1'};
 await runtime.sync.stageBaseline({...owner,page:{changes:[],cursor:0,hasMore:false}});await runtime.sync.completeAssociation({...owner,cloudPetId:runtime.petId});return owner;
}

async function enrollSyncedLocal(runtime:Awaited<ReturnType<typeof createLocalRuntime>>) {
 const owner={...await runtime.sync.prepareAssociation({accountId:'account-1',localPetId:runtime.petId,deviceId:runtime.deviceId,enrollment:{operationId:'enroll-synced',deviceId:runtime.deviceId,localPetId:runtime.petId,name:'My puppy'}}),accountId:'account-1'};
 await runtime.sync.stageBaseline({...owner,page:{changes:[{id:runtime.petId,petId:runtime.petId,kind:'puppy',revision:1,sequence:1,deleted:false,updatedAt:100,data:{name:'My puppy'}}],cursor:1,hasMore:false}});
 await runtime.sync.completeAssociation({...owner,cloudPetId:runtime.petId});
 const accepted=(await runtime.sync.nextBatch(owner)).map((mutation,index)=>{
  const result=reconcileMutation(null,mutation,100),record={...result.record,revision:1,sequence:index+2};
  return {operationId:mutation.operationId,record,sequence:record.sequence,reason:result.reason};
 });
 await runtime.sync.applySync({...owner,accepted,page:{changes:accepted.map(result=>result.record),cursor:accepted.at(-1)?.sequence??1,hasMore:false}});
 assert.equal((await runtime.sync.status(runtime.petId)).pending,0);return owner;
}

test('pending sign-out needs explicit confirmation and keeps local history while detaching the cloud owner',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);await controller.refresh();
 assert.equal(await controller.signOut({}),'pending-confirmation-required');assert.equal(state.signOutCalls,0);assert.equal((await runtime.sync.status('pet-1')).state,'active');
 assert.equal(await controller.signOut({confirmPending:true}),'ok');assert.equal(controller.read().account,null);assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.deepEqual(await runtime.storage.loadEvents(),[event]);
});

for(const confirmPending of [false,true])test(`sign-out preserves new SQLite outbox work arriving while credentials clear (confirmed=${confirmPending})`,async t=>{
 const {controller,runtime,state,identity,timers}=await fixture(t);state.credentials=true;const owner=await enrollSyncedLocal(runtime);
 if(confirmPending)await runtime.storage.appendEvents([event]);
 await controller.refresh();const confirmed=await runtime.sync.status('pet-1');
 let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 identity.signOut=async()=>{state.signOutCalls++;entered();await waiting;state.credentials=false;return {error:null};};
 const request=controller.signOut({confirmPending,confirmedThrough:confirmed.pendingThrough});await started;
 const later={...event,id:'during-sign-out',at:200};await runtime.storage.appendEvents([later]);
 const pending=await runtime.sync.nextBatch(owner);release();
 assert.equal(await request,'pending-confirmation-required');assert.equal(state.credentials,false);assert.equal(controller.read().account,null);
 assert.equal(controller.read().problem,'pending-confirmation-required');assert.deepEqual(await runtime.sync.nextBatch(owner),pending);
 assert.equal((await runtime.sync.status('pet-1')).generation,owner.generation);assert.equal(timers.filter(timer=>!timer.cancelled).length,0);
 assert.ok((await runtime.storage.loadEvents()).some(value=>value.id===later.id));
 identity.signOut=async()=>{state.signOutCalls++;return {error:null};};
 const latest=await runtime.sync.status('pet-1');
 assert.equal(await controller.signOut({confirmPending:true,confirmedThrough:latest.pendingThrough}),'ok');
 assert.equal((await runtime.sync.status('pet-1')).state,'local');assert.ok((await runtime.storage.loadEvents()).some(value=>value.id===later.id));
});

test('a fresh explicit sign-in resumes the owner retained after a raced sign-out',async t=>{
 const {controller,runtime,state,identity,timers}=await fixture(t);state.credentials=true;const owner=await enrollSyncedLocal(runtime);await controller.refresh();
 identity.signOut=async()=>{state.credentials=false;await runtime.storage.appendEvents([event]);return {error:null};};
 assert.equal(await controller.signOut({}),'pending-confirmation-required');const pending=await runtime.sync.nextBatch(owner);
 assert.equal(await controller.signInSocial('google'),'ok');assert.equal(controller.read().account!.user.id,'account-1');
 controller.setActive(true);await controller.refresh();
 assert.equal(timers.filter(timer=>!timer.cancelled).length,1);assert.deepEqual(await runtime.sync.nextBatch(owner),pending);
});

test('sign-out rechecks writes queued during the required checkpoint before changing credentials',async t=>{
 let delay=false,entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 const {controller,runtime,state,timers}=await fixture(t,{beforeChange:async(_sql,reason)=>{if(delay&&reason==='account-change'){entered();await waiting;}}});
 state.credentials=true;const owner=await enrollSyncedLocal(runtime);controller.setActive(true);await controller.refresh();delay=true;
 const request=controller.signOut({});await started;
 const write=runtime.storage.appendEvents([event]);release();await write;
 assert.equal(await request,'pending-confirmation-required');assert.equal(state.signOutCalls,0);assert.equal(state.credentials,true);
 assert.equal((await runtime.sync.nextBatch(owner)).length,1);assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 assert.equal(timers.filter(timer=>!timer.cancelled).length,1);
});

test('a confirmation from before a new write cannot discard it on sign-out or first-launch local fallback',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;const owner=await enrollSyncedLocal(runtime);await controller.refresh();
 await runtime.storage.appendEvents([event]);const confirmed=await runtime.sync.status('pet-1');
 await runtime.storage.updateEvent(event.id,{note:'after dialog opened'});const pending=await runtime.sync.nextBatch(owner);
 assert.equal(await controller.signOut({confirmPending:true,confirmedThrough:confirmed.pendingThrough}),'pending-confirmation-required');
 assert.equal(state.signOutCalls,0);assert.equal(state.credentials,true);
 assert.equal(await controller.continueLocally({confirmPending:true,confirmedThrough:confirmed.pendingThrough}),'pending-confirmation-required');
 assert.deepEqual(await runtime.sync.nextBatch(owner),pending);
});

for(const confirmPending of [false,true])test(`first-launch local fallback guards writes committed between status and detach (confirmed=${confirmPending})`,async t=>{
 const {runtime}=await fixture(t);const owner=await enrollSyncedLocal(runtime);
 if(confirmPending)await runtime.storage.appendEvents([event]);
 const status=runtime.sync.status;let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 runtime.sync.status=async petId=>{const captured=await status(petId);entered();await waiting;return captured;};
 const request=controllerModule.continueFirstLaunchLocally(runtime,confirmPending);await started;
 const later={...event,id:'during-local-fallback',at:200};await runtime.storage.appendEvents([later]);
 const pending=await runtime.sync.nextBatch(owner);runtime.sync.status=status;release();
 assert.equal(await request,'pending-confirmation-required');assert.deepEqual(await runtime.sync.nextBatch(owner),pending);
 assert.equal((await status('pet-1')).generation,owner.generation);assert.ok((await runtime.storage.loadEvents()).some(value=>value.id===later.id));
});

test('offline SDK sign-out that already cleared credentials detaches locally and reports unconfirmed server revocation',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;state.signOutFails=true;await enrollLocal(runtime);await controller.refresh();
 assert.equal(await controller.signOut({confirmPending:true}),'ok');assert.equal(controller.read().account,null);assert.equal(controller.read().problem,'remote-sign-out-unconfirmed');assert.equal((await runtime.sync.status('pet-1')).state,'local');
});

test('secure storage failure never claims sign-out succeeded or starts another upload',async t=>{
 const {controller,runtime,state,timers}=await fixture(t);state.credentials=true;state.storageFails=true;state.signOutFails=true;await enrollLocal(runtime);await controller.refresh();
 assert.equal(await controller.signOut({confirmPending:true}),'error');assert.equal(controller.read().problem,'sign-out-failed');assert.ok(controller.read().account);assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

test('a different signed-in account never reassigns or uploads the old queue',async t=>{
 const {controller,runtime,state}=await fixture(t);state.credentials=true;await enrollLocal(runtime);state.summary.user.id='account-2';await controller.refresh();
 assert.equal(await controller.enableCloud({}),'error');assert.equal(controller.read().problem,'account-mismatch');assert.equal((await runtime.sync.status('pet-1')).accountId,'account-1');
});

const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
async function fireTimer(timers:Array<{fn:()=>void;delay:number;cancelled:boolean}>) {
 const pending=timers.filter(task=>!task.cancelled);assert.equal(pending.length,1);
 pending[0].cancelled=true;pending[0].fn();await tick();return pending[0];
}
for(const endpoint of ['config','account'] as const)test(`cold-start ${endpoint} outage recovers automatically and drains the original pending operations once`,async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t);state.credentials=true;
 const owner=await enrollLocal(runtime);await runtime.storage.appendEvents([event]);
 const pending=await runtime.sync.nextBatch(owner);assert.ok(pending.length>0);
 const before=await localTables(runtime);let unavailable=true;
 if(endpoint==='config'){const original=api.config;api.config=async()=>{if(unavailable)throw new CloudApiError('network');return original();};}
 else {const original=api.account;api.account=async()=>{if(unavailable)throw new CloudApiError('network');return original();};}
 const sent:string[]=[];let sequence=0;
 api.push=async mutations=>{state.pushCalls++;return pushResponseSchema.parse({accepted:mutations.map(mutation=>{
  sent.push(mutation.operationId);const result=reconcileMutation(null,mutation,1000);
  return {operationId:mutation.operationId,record:{...result.record,revision:1,sequence:++sequence},sequence,reason:result.reason};
 }),rejected:[]});};
 controller.setActive(true);assert.equal(await controller.refresh(),'error');
 assert.equal(controller.read().account,null);assert.deepEqual(await localTables(runtime),before);
 const recovery=timers.filter(task=>!task.cancelled);assert.equal(recovery.length,1);
 unavailable=false;recovery[0].cancelled=true;recovery[0].fn();await tick();
 for(let i=0;i<50&&controller.read().busy;i++)await tick();
 assert.equal(controller.read().account?.user.id,'account-1');
 const sync=timers.filter(task=>!task.cancelled);assert.equal(sync.length,1);
 sync[0].cancelled=true;sync[0].fn();for(let i=0;i<50&&controller.read().running;i++)await tick();
 assert.deepEqual(sent,pending.map(mutation=>mutation.operationId));assert.equal(new Set(sent).size,sent.length);
 assert.equal((await runtime.sync.status(runtime.petId)).pending,0);assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 assert.equal(state.enrollCalls,0);assert.equal(state.signOutCalls,0);assert.equal(state.credentials,true);
 assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

for(const [fault,delays] of [
 [new CloudApiError('network'),[1000,2000,4000,8000,16000,32000,60000,60000]],
 [new CloudApiError('server-error',503),[1000,2000]],
 [new CloudApiError('rate-limited',429,45000),[45000,45000]],
 [new CloudApiError('rate-limited',429,120000),[120000,120000]],
] as const)test(`refresh recovery backs off ${fault.category}/${fault.retryAfterMs} and respects the retry cap`,async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t);state.credentials=true;const original=api.config;
 await runtime.storage.appendEvents([event]);const before=await localTables(runtime);
 api.config=async()=>{throw fault;};controller.setActive(true);await controller.refresh();
 for(const delay of delays){assert.equal(timers.filter(task=>!task.cancelled)[0]?.delay,delay);await fireTimer(timers);}
 api.config=original;await fireTimer(timers);assert.equal(controller.read().account?.user.id,'account-1');
 assert.equal(timers.filter(task=>!task.cancelled).length,0);
 assert.deepEqual(await localTables(runtime),before);assert.equal(state.enrollCalls,0);assert.equal(state.pushCalls,0);
 api.config=async()=>{throw new CloudApiError('network');};await controller.refresh();
 assert.equal(timers.filter(task=>!task.cancelled)[0]?.delay,1000);
});

for(const endpoint of ['config','account'] as const)test(`the installed SDK ${endpoint} Retry-After header reaches the automatic recovery timer unchanged`,async t=>{
 const {controller,runtime,state,config,api,timers}=await fixture(t);state.credentials=true;await runtime.storage.appendEvents([event]);
 const before=await localTables(runtime),requests:string[]=[];let unavailable=true;
 const auth=createAuthClient({baseURL:'https://puptime.test',fetchOptions:{customFetchImpl:async(input,init)=>{
  const request=new Request(input,init),path=new URL(request.url).pathname;requests.push(path);assert.equal(new URL(request.url).origin,'https://puptime.test');
  if(path===`/api/${endpoint}`&&unavailable)return new Response(JSON.stringify({code:'RATE_LIMITED',message:'Private server detail'}),{status:429,headers:{'content-type':'application/json','retry-after':'120'}});
  return Response.json(path==='/api/config'?config:state.summary);
 }}});
 const cloud=createCloudApi(createSdkRequest((url,options)=>auth.$fetch(url,options),'https://puptime.test'));
 api.config=cloud.config;api.account=cloud.account;
 controller.setActive(true);assert.equal(await controller.refresh(),'error');assert.equal(controller.read().problem,'rate-limited');
 assert.equal(timers.filter(task=>!task.cancelled)[0]?.delay,120000);
 assert.deepEqual(requests,endpoint==='config'?['/api/config']:['/api/config','/api/account']);
 assert.deepEqual(await localTables(runtime),before);
 unavailable=false;await fireTimer(timers);assert.equal(controller.read().account?.user.id,'account-1');
 assert.equal(timers.filter(task=>!task.cancelled).length,0);assert.equal(state.enrollCalls,0);assert.equal(state.pushCalls,0);
 assert.deepEqual(await localTables(runtime),before);
});

for(const status of [0,503] as const)test(`refresh recovers a returned provider-list ${status} error without replaying identity actions`,async t=>{
 const {controller,runtime,state,identity,timers}=await fixture(t);state.credentials=true;await runtime.storage.appendEvents([event]);const before=await localTables(runtime);
 let unavailable=true,calls=0;identity.listAccounts=async()=>{calls++;return unavailable?{data:null,error:{status}}:{data:[{userId:'account-1',providerId:'google'}],error:null};};
 controller.setActive(true);assert.equal(await controller.refresh(),'error');assert.equal(controller.read().problem,status?'server-error':'network');
 assert.equal(timers.filter(task=>!task.cancelled)[0]?.delay,1000);unavailable=false;await fireTimer(timers);
 assert.deepEqual(controller.read().linkedProviders,['google']);assert.equal(calls,2);assert.equal(timers.filter(task=>!task.cancelled).length,0);
 assert.deepEqual(await localTables(runtime),before);assert.equal(state.enrollCalls,0);assert.equal(state.linkCalls,0);assert.equal(state.verifications,0);
});

test('a successful sync cannot discard the captured provider-list refresh recovery',async t=>{
 const {controller,runtime,state,api,identity,timers}=await fixture(t);state.credentials=true;await enrollLocal(runtime);
 let unavailable=true,calls=0,sequence=0;
 identity.listAccounts=async()=>{calls++;return unavailable?{data:null,error:{status:503}}:{data:[{userId:'account-1',providerId:'google'}],error:null};};
 api.push=async mutations=>pushResponseSchema.parse({accepted:mutations.map(mutation=>{
  const result=reconcileMutation(null,mutation,1000);return {operationId:mutation.operationId,record:{...result.record,revision:1,sequence:++sequence},sequence,reason:result.reason};
 }),rejected:[]});
 controller.setActive(true);assert.equal(await controller.refresh(),'error');
 const sync=timers.find(task=>!task.cancelled&&task.delay===0)!;assert.ok(sync);sync.cancelled=true;sync.fn();await tick();
 assert.equal(controller.read().run?.state,'synced');assert.equal(controller.read().problem,null);assert.equal(controller.read().linkedProviders,null);
 unavailable=false;await fireTimer(timers);assert.deepEqual(controller.read().linkedProviders,['google']);assert.equal(calls,2);
 assert.equal((await runtime.sync.status(runtime.petId)).pending,0);assert.equal(state.enrollCalls,0);
});

for(const response of [429,503,401,'invalid'] as const)test(`the installed SDK provider-list ${response} response preserves refresh retry scope and header timing`,async t=>{
 const {controller,runtime,state,identity,timers}=await fixture(t);state.credentials=true;await runtime.storage.appendEvents([event]);const before=await localTables(runtime);
 let unavailable=true,calls=0;
 const auth=createAuthClient({baseURL:'https://puptime.test',fetchOptions:{retry:0,customFetchImpl:async(input,init)=>{
  const request=new Request(input,init);assert.equal(request.url,'https://puptime.test/api/auth/list-accounts');assert.equal(request.method,'GET');calls++;
  if(unavailable&&response!=='invalid')return Response.json({code:'TEST_ERROR',message:'Private server detail'},{status:response,headers:{'retry-after':'120'}});
  return Response.json(unavailable?[{providerId:'google'}]:[]);
 }}});
 const unused=async()=>({error:null});
 identity.listAccounts=controllerModule.createIdentityAdapter({emailOtp:{sendVerificationOtp:unused},signIn:{emailOtp:unused,social:unused},linkSocial:unused,listAccounts:auth.listAccounts,signOut:unused,getCookie:async()=>''}).listAccounts;
 controller.setActive(true);assert.equal(await controller.refresh(),'error');
 if(response===401||response==='invalid'){
  assert.equal(controller.read().problem,response===401?'auth-required':'invalid-response');assert.equal(timers.filter(task=>!task.cancelled).length,0);assert.equal(calls,1);
 }else{
  assert.equal(controller.read().problem,response===429?'rate-limited':'server-error');assert.equal(timers.filter(task=>!task.cancelled)[0]?.delay,120000);
  unavailable=false;await fireTimer(timers);assert.deepEqual(controller.read().linkedProviders,[]);assert.equal(calls,2);
  let links=0;identity.linkSocial=async()=>{links++;unavailable=true;return {error:null};};
  assert.equal(await controller.connectProvider('google'),'error');const problem=response===429?'too-many-attempts':'server-error';
  assert.equal(controller.read().problem,problem);assert.equal(links,1);assert.equal(timers.filter(task=>!task.cancelled).length,0);
  const after=calls;await tick();assert.equal(calls,after);assert.equal(links,1);assert.equal(controller.read().problem,problem);
 }
 assert.deepEqual(await localTables(runtime),before);assert.equal(state.enrollCalls,0);assert.equal(state.pushCalls,0);
});

for(const fault of [new CloudApiError('auth-required',401),new CloudApiError('forbidden',403),new CloudApiError('invalid-response'),new Error('local failure')])test(`refresh does not retry terminal ${fault.message} failure`,async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);const before=await localTables(runtime);
 api.account=async()=>{throw fault;};controller.setActive(true);await controller.refresh();
 assert.equal(timers.filter(task=>!task.cancelled).length,0);assert.deepEqual(await localTables(runtime),before);
 assert.equal(controller.read().problem,fault instanceof CloudApiError?fault.category:'local-storage');
 assert.equal(state.credentials,true);assert.equal(state.enrollCalls,0);assert.equal(state.pushCalls,0);
});

test('a refresh retry coalesces concurrent refreshes and ignores its already-fired callback',async t=>{
 const {controller,state,api,timers}=await fixture(t);state.credentials=true;const config=await api.config();
 api.config=async()=>{throw new CloudApiError('network');};controller.setActive(true);await controller.refresh();
 let release!:(value:typeof config)=>void,entered!:()=>void,calls=0;const started=new Promise<void>(resolve=>{entered=resolve;});
 api.config=()=>{calls++;entered();return new Promise(resolve=>{release=resolve;});};
 const pending=timers.find(task=>!task.cancelled)!;pending.cancelled=true;pending.fn();await started;pending.fn();
 const first=controller.refresh();assert.equal(controller.refresh(),first);release(config);assert.equal(await first,'ok');
 assert.equal(calls,1);assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

for(const change of ['background','offline','dispose'] as const)test(`refresh recovery cancels and fences stale callbacks on ${change}`,async t=>{
 const {controller,state,api,timers}=await fixture(t);state.credentials=true;const original=api.config;let calls=0;
 api.config=async()=>{calls++;throw new CloudApiError('network');};controller.setActive(true);await controller.refresh();
 const pending=timers.find(task=>!task.cancelled)!;assert.ok(pending);
 if(change==='background')controller.setActive(false);if(change==='offline')controller.setOnline(false);if(change==='dispose')controller.stop();
 assert.equal(pending.cancelled,true);pending.fn();await tick();assert.equal(calls,1);
 assert.equal(timers.filter(task=>!task.cancelled).length,0);
 if(change!=='dispose'){
  api.config=original;if(change==='background')controller.setActive(true);else controller.setOnline(true);
  await tick();assert.equal(controller.read().account?.user.id,'account-1');assert.equal(timers.filter(task=>!task.cancelled).length,0);
 }
});

for(const action of ['email','link','enable','sign-out','export'] as const)test(`an explicit ${action} action cancels refresh recovery without replaying or hiding its result`,async t=>{
 let exports=0;
 const {controller,runtime,state,api,identity,timers}=await fixture(t,{exportCloud:async()=>{exports++;throw new Error('export failure');}});
 state.credentials=action!=='email';controller.setActive(true);await controller.refresh();const before=await localTables(runtime);
 api.config=async()=>{throw new CloudApiError('network');};await controller.refresh();const pending=timers.find(task=>!task.cancelled)!;assert.ok(pending);
 let calls=0,expected:string;
 if(action==='email'){identity.requestEmail=async()=>{calls++;throw new Error('lost reply');};expected='network';await controller.requestEmail('person@example.com');}
 else if(action==='link'){identity.linkSocial=async()=>{calls++;throw new Error('lost reply');};expected='network';await controller.connectProvider('google');}
 else if(action==='enable'){api.account=async()=>{calls++;throw new CloudApiError('forbidden',403);};expected='forbidden';await controller.enableCloud({});}
 else if(action==='sign-out'){state.signOutFails=true;state.storageFails=true;expected='sign-out-failed';await controller.signOut({confirmPending:true});calls=state.signOutCalls;}
 else {expected='export-failed';await controller.exportData();calls=exports;}
 assert.equal(calls,1);assert.equal(pending.cancelled,true);assert.equal(controller.read().problem,expected);
 pending.fn();await tick();assert.equal(controller.read().problem,expected);assert.equal(timers.filter(task=>!task.cancelled).length,0);
 assert.equal(calls,1);if(action==='sign-out')assert.equal(state.signOutCalls,1);if(action==='export')assert.equal(exports,1);
 assert.deepEqual(await localTables(runtime),before);assert.equal(state.enrollCalls,0);assert.equal(state.pushCalls,0);
});

test('a sync access denial supersedes a pending refresh retry without losing pending work',async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t);state.credentials=true;await enrollLocal(runtime);await runtime.storage.appendEvents([event]);
 controller.setActive(true);await controller.refresh();let configCalls=0;
 api.config=async()=>{configCalls++;throw new CloudApiError('network');};await controller.refresh();
 const recovery=timers.find(task=>!task.cancelled&&task.delay>0)!;assert.ok(recovery);
 state.summary.cloud.canSync=false;const sync=timers.find(task=>!task.cancelled&&task.delay===0)!;sync.cancelled=true;sync.fn();await tick();
 assert.equal(controller.read().problem,'forbidden');assert.ok((await runtime.sync.status(runtime.petId)).pending>0);
 recovery.cancelled=true;recovery.fn();await tick();assert.equal(configCalls,1);assert.equal(controller.read().problem,'forbidden');
 assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

test('a queued recovery invalidated by an account action makes no request and preserves the action error',async t=>{
 const {controller,api,timers}=await fixture(t);let calls=0;
 api.config=async()=>{calls++;throw new CloudApiError('network');};controller.setActive(true);await controller.refresh();
 const pending=timers.find(task=>!task.cancelled)!;pending.cancelled=true;pending.fn();
 assert.equal(await controller.requestEmail('invalid'),'error');await tick();
 assert.equal(calls,1);assert.equal(controller.read().problem,'invalid-email');assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

test('an in-flight recovery invalidated by an account action cannot load the account or schedule another retry',async t=>{
 const {controller,api,timers}=await fixture(t);const config=await api.config();
 api.config=async()=>{throw new CloudApiError('network');};controller.setActive(true);await controller.refresh();
 let release!:(value:typeof config)=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});let accountCalls=0;
 api.config=()=>{entered();return new Promise(resolve=>{release=resolve;});};api.account=async()=>{accountCalls++;throw new Error('stale account read');};
 const pending=timers.find(task=>!task.cancelled)!;pending.cancelled=true;pending.fn();await started;
 const action=controller.requestEmail('invalid');release(config);assert.equal(await action,'error');await tick();
 assert.equal(accountCalls,0);assert.equal(controller.read().problem,'invalid-email');assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

for(const response of ['success','auth-required'] as const)test(`an invalidated refresh ignores a deferred account ${response} response before publishing identity`,async t=>{
 const {controller,state,api,timers}=await fixture(t);state.credentials=true;controller.setActive(true);await controller.refresh();
 const account=structuredClone(controller.read().account),config=await api.config();
 api.config=async()=>{throw new CloudApiError('network');};await controller.refresh();api.config=async()=>config;
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
 api.account=()=>{entered();return new Promise((resolve,reject)=>{release=()=>response==='success'?resolve({...state.summary,user:{...state.summary.user,id:'replacement-user'}}):reject(new CloudApiError('auth-required',401));});};
 const pending=timers.find(task=>!task.cancelled)!;pending.cancelled=true;pending.fn();await started;const listCalls=state.listCalls;
 const action=controller.requestEmail('invalid');release();assert.equal(await action,'error');await tick();
 assert.deepEqual(controller.read().account,account);assert.equal(state.listCalls,listCalls);
 assert.equal(controller.read().problem,'invalid-email');assert.equal(timers.filter(task=>!task.cancelled).length,0);
});

for(const response of ['success','auth-required'] as const)test(`an invalidated refresh ignores a deferred provider ${response} response before publishing identity`,async t=>{
 const {controller,state,api,identity,timers}=await fixture(t);state.credentials=true;controller.setActive(true);await controller.refresh();
 const account=structuredClone(controller.read().account),config=await api.config();
 api.config=async()=>{throw new CloudApiError('network');};await controller.refresh();api.config=async()=>config;
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
 identity.listAccounts=()=>{entered();return new Promise(resolve=>{release=()=>resolve(response==='success'?{data:[{userId:'account-1',providerId:'google'}],error:null}:{data:null,error:{status:401}});});};
 const pending=timers.find(task=>!task.cancelled)!;pending.cancelled=true;pending.fn();await started;
 assert.equal(controller.read().linkedProviders,null);const action=controller.requestEmail('invalid');release();assert.equal(await action,'error');await tick();
 assert.deepEqual(controller.read().account,account);assert.equal(controller.read().linkedProviders,null);
 assert.equal(controller.read().problem,'invalid-email');assert.equal(timers.filter(task=>!task.cancelled).length,0);
});
test('foreground work coalesces local commits and stops timers on background, disconnection and disposal',async t=>{
 const {controller,runtime,state,timers}=await fixture(t);state.credentials=true;state.summary.cloud={canSync:true,canExport:true};await enrollLocal(runtime);await controller.refresh();
 controller.setActive(true);await controller.refresh();assert.equal(timers.filter(task=>!task.cancelled).length,1);
 await runtime.storage.appendEvents([event]);await runtime.storage.updateEvent(event.id,{note:'new'});await tick();assert.equal(timers.filter(task=>!task.cancelled).length,1);
 controller.setOnline(false);assert.equal(timers.filter(task=>!task.cancelled).length,0);
 controller.setOnline(true);await controller.refresh();assert.equal(timers.filter(task=>!task.cancelled).length,1);
 controller.setActive(false);assert.equal(timers.filter(task=>!task.cancelled).length,0);
 controller.stop();await runtime.storage.updateEvent(event.id,{note:'after stop'});await tick();assert.equal(timers.filter(task=>!task.cancelled).length,0);assert.equal((await runtime.storage.loadEvents())[0].note,'after stop');
});

test('sign-out aborts and awaits an in-flight runner before SDK credentials are cleared',async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t);state.credentials=true;state.summary.cloud={canSync:true,canExport:true};await enrollLocal(runtime);
 let entered=false,aborted=false;
 api.pull=async(_after,signal)=>{entered=true;return new Promise((_,reject)=>{signal!.addEventListener('abort',()=>{aborted=true;reject(signal!.reason);},{once:true});});};
 controller.setActive(true);await controller.refresh();const timer=timers.find(task=>!task.cancelled)!;timer.cancelled=true;timer.fn();await tick();assert.equal(entered,true);
 assert.equal(await controller.signOut({confirmPending:true}),'ok');assert.equal(aborted,true);assert.equal(state.credentials,false);assert.equal(controller.read().running,false);assert.equal((await runtime.sync.status('pet-1')).state,'local');
});

test('disposing during configuration loading prevents subsequent account and enrollment requests',async t=>{
 const {controller,state,api}=await fixture(t);state.credentials=true;
 let release:()=>void=()=>{};const waiting=new Promise<void>(resolve=>{release=resolve;});let accountCalls=0;
 const config=await api.config();api.config=async()=>{await waiting;return config;};api.account=async()=>{accountCalls++;return state.summary;};
 const request=controller.refresh();await tick();controller.stop();release();await request;
 assert.equal(accountCalls,0);
});
test('cold-start service failure still permits confirmed local sign-out of a saved association',async t=>{
 const {controller,runtime,state,api}=await fixture(t);state.credentials=true;state.signOutFails=true;
 await enrollLocal(runtime);await runtime.storage.appendEvents([event]);
 api.config=async()=>{throw new CloudApiError('network');};
 await controller.refresh();assert.equal(controller.read().account,null);assert.equal(controller.read().sync!.accountId,'account-1');
 assert.equal(await controller.signOut({}),'pending-confirmation-required');assert.equal(state.credentials,true);
 assert.equal(await controller.signOut({confirmPending:true}),'ok');assert.equal(state.credentials,false);assert.equal(controller.read().sync!.accountId,null);
 assert.deepEqual(await runtime.storage.loadEvents(),[event]);assert.equal(controller.read().problem,'remote-sign-out-unconfirmed');
});

test('automatic runner access denial pauses uploads without losing pending work',async t=>{
 const {controller,runtime,state,timers}=await fixture(t);
 state.credentials=true;state.summary.cloud={canSync:true,canExport:true};await enrollLocal(runtime);
 controller.setActive(true);await controller.refresh();
 state.summary.cloud={canSync:false,canExport:true};
 await runtime.storage.appendEvents([event]);await tick();
 const pending=timers.find(timer=>!timer.cancelled)!;pending.cancelled=true;pending.fn();
 for(let i=0;i<50&&controller.read().running;i++)await tick();
 assert.equal(controller.read().run!.state,'error');
 assert.equal(controller.read().problem,'forbidden');
 assert.ok(controller.read().sync!.pending>0);assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 const {accountStatus}=await import('./account-status.ts');assert.equal(accountStatus(controller.read()),'paused');
 assert.equal(timers.filter(timer=>!timer.cancelled).length,0);
});

test('another device winning first enrollment returns to explicit puppy confirmation without logout or losing local work',async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t);state.credentials=true;await runtime.storage.appendEvents([event]);
 const requests:Parameters<CloudApi['enroll']>[0][]=[];
 api.enroll=async request=>{requests.push(request);state.summary.pets=[{id:'other-device-pet',name:'Cloud puppy',eventCount:3}];throw new CloudApiError('conflict',409);};
 controller.setActive(true);await controller.refresh();assert.equal(await controller.enableCloud({}),'ok');
 const pending=timers.find(timer=>!timer.cancelled)!;pending.cancelled=true;pending.fn();
 for(let i=0;i<50&&controller.read().running;i++)await tick();
 assert.equal((await runtime.sync.status(runtime.petId)).state,'local');
 assert.equal(controller.read().problem,'confirmation-required');assert.equal(controller.read().account!.pets[0].id,'other-device-pet');
 assert.deepEqual(await runtime.storage.loadEvents(),[event]);
 await controller.retry();assert.equal(requests.length,1);
 assert.equal(await controller.enableCloud({}),'confirmation-required');assert.equal((await runtime.sync.status(runtime.petId)).state,'local');
 assert.equal(await controller.enableCloud({confirmedPetId:'other-device-pet'}),'ok');
 const saved=await runtime.sync.enrollmentState();assert.equal(saved!.request.confirmedPetId,'other-device-pet');
 assert.notEqual(saved!.request.operationId,requests[0].operationId);
});

const historical:Revision={recordId:'["event","cloud-1","one"]',revision:1,sequence:2,operationId:'server-first',deviceId:'other-device',acceptedAt:1000,baseRevision:0,intent:'create',proposal:{type:'pee',at:100,source:'app',note:'First'},before:null,after:{id:'["event","cloud-1","one"]',petId:'cloud-1',kind:'event',revision:1,sequence:2,deleted:false,updatedAt:1000,data:{type:'pee',at:100,source:'app',note:'First'}},reason:'created'};
async function historyFixture(t:TestContext){
 const f=await fixture(t);assert.equal(typeof f.controller.eventHistory,'function');
 f.state.credentials=true;f.state.summary.cloud={canSync:true,canExport:true};f.state.summary.pets=[{id:'cloud-1',name:'My puppy',eventCount:1}];
 const owner={...await f.runtime.sync.prepareAssociation({accountId:'account-1',localPetId:'pet-1',deviceId:f.runtime.deviceId,enrollment:{operationId:'history-enroll',deviceId:f.runtime.deviceId,localPetId:'pet-1',name:'My puppy',confirmedPetId:'cloud-1'}}),accountId:'account-1'};
 await f.runtime.sync.stageBaseline({...owner,page:{changes:[{id:'cloud-1',petId:'cloud-1',kind:'puppy',revision:1,sequence:1,deleted:false,updatedAt:1000,data:{name:'My puppy'}},{...historical.after,revision:2,sequence:3,updatedAt:2000,data:{type:'pee',at:100,source:'app',note:'Second'}}],cursor:3,hasMore:false}});
 await f.runtime.sync.completeAssociation({...owner,cloudPetId:'cloud-1'});await f.controller.refresh();return {...f,owner};
}

test('cloud history resolves only the enrolled record and leaves local versions and account status alone',async t=>{
 const {controller,runtime,api}=await historyFixture(t),signal=new AbortController().signal;let requests=0;
 api.history=async(recordId,beforeRevision,received)=>{requests++;assert.equal(recordId,'["event","cloud-1","one"]');assert.equal(beforeRevision,2);assert.equal(received,signal);return {revisions:[historical]};};
 const local=await runtime.history.eventPage('one');assert.deepEqual(await controller.eventHistory('one',2,signal),{revisions:[historical]});
 assert.equal(requests,1);assert.equal(controller.read().problem,null);assert.deepEqual(await runtime.history.eventPage('one'),local);
});

test('cloud history refuses unauthenticated unenrolled or offline requests while local history stays available',async t=>{
 const {controller,runtime,state,api}=await fixture(t);assert.equal(typeof controller.eventHistory,'function');let requests=0;api.history=async()=>{requests++;return {revisions:[]};};
 await runtime.storage.appendEvents([event]);await controller.refresh();
 await assert.rejects(controller.eventHistory('one'),error=>error instanceof CloudApiError&&error.category==='auth-required');
 state.credentials=true;state.summary.cloud={canSync:true,canExport:true};await controller.refresh();
 await assert.rejects(controller.eventHistory('one'),error=>error instanceof CloudApiError&&error.category==='forbidden');
 controller.setOnline(false);await assert.rejects(controller.eventHistory('one'),error=>error instanceof CloudApiError&&error.category==='network');
 assert.equal(requests,0);assert.equal((await runtime.history.eventPage('one')).entries.length,1);assert.deepEqual(await runtime.storage.loadEvents(),[event]);
});

test('a remote history access failure never replaces local history or the account problem state',async t=>{
 const {controller,runtime,api}=await historyFixture(t),before=await runtime.history.eventPage('one');
 api.history=async()=>{throw new CloudApiError('forbidden',403);};
 await assert.rejects(controller.eventHistory('one'),error=>error instanceof CloudApiError&&error.category==='forbidden');
 assert.deepEqual(await runtime.history.eventPage('one'),before);assert.equal(controller.read().problem,null);
});

for(const action of ['sign-out','account-switch','generation-change','dispose'] as const)test(`a cloud history response after ${action} cannot expose the old request result`,{timeout:5000},async t=>{
 const {controller,runtime,state,api,owner}=await historyFixture(t);let release!:(value:{revisions:Revision[]})=>void,started!:()=>void;
 const entered=new Promise<void>(resolve=>{started=resolve;});api.history=()=>{started();return new Promise(resolve=>{release=resolve;});};
 const request=controller.eventHistory('one');await Promise.race([entered,request.then(()=>assert.fail('The request must await its response.'))]);
 if(action==='sign-out')await controller.signOut({confirmPending:true});
 if(action==='account-switch'){state.summary={...state.summary,user:{...state.summary.user,id:'account-2'}};await controller.refresh();}
 if(action==='generation-change'){await runtime.sync.detach({...owner,confirmedThrough:(await runtime.sync.status(runtime.petId)).pendingThrough});await runtime.sync.prepareAssociation({accountId:'account-1',localPetId:'pet-1',deviceId:runtime.deviceId,enrollment:{operationId:'new-generation',deviceId:runtime.deviceId,localPetId:'pet-1',name:'My puppy',confirmedPetId:'cloud-1'}});}
 if(action==='dispose')controller.stop();
 release({revisions:[historical]});await assert.rejects(request,error=>error instanceof CloudApiError&&error.category==='conflict');
 assert.equal((await runtime.storage.loadEvents())[0].note,'Second');
});


test('cloud export preserves every local row and pending operation without enabling sync',async t=>{
 let calls=0;
 const f=await fixture(t,{exportCloud:async(expected,ready,signal)=>{calls++;assert.equal(expected,'account-1');assert.equal(signal?.aborted,false);assert.equal(await ready(),true);return 'shared';}});
 f.state.credentials=true;f.state.summary.cloud={canSync:false,canExport:true};await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);await f.controller.refresh();
 const before=await localTables(f.runtime);assert.equal(f.controller.read().account!.cloud.canSync,false);assert.ok(f.controller.read().sync!.pending>0);
 assert.equal(await f.controller.exportData(),'ok');assert.equal(calls,1);assert.deepEqual(await localTables(f.runtime),before);assert.equal(f.controller.read().exporting,false);assert.equal(f.controller.read().problem,null);
});

test('cloud export pauses an in-flight sync runner and ignores duplicate taps',async t=>{
 let entered!:()=>void,release!:()=>void,aborted=false,calls=0;const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 const f=await fixture(t,{exportCloud:async(_expected,ready)=>{calls++;assert.equal(aborted,true);entered();await waiting;assert.equal(await ready(),true);return 'shared';}});
 f.state.credentials=true;f.state.summary.cloud={canSync:true,canExport:true};await enrollLocal(f.runtime);
 f.api.pull=async(_after,signal)=>new Promise((_,reject)=>signal!.addEventListener('abort',()=>{aborted=true;reject(new Error('cancelled'));},{once:true}));
 f.controller.setActive(true);await f.controller.refresh();const timer=f.timers.find(task=>!task.cancelled)!;timer.cancelled=true;timer.fn();await tick();
 const download=f.controller.exportData();await started;assert.equal(f.controller.read().exporting,true);assert.equal(f.controller.read().running,false);
 assert.equal(await f.controller.exportData(),'cancelled');assert.equal(calls,1);release();assert.equal(await download,'ok');assert.equal(f.controller.read().exporting,false);
});

for(const change of ['account','generation','dispose','offline'] as const)test(`a cloud export after ${change} cannot share another ownership context`,async t=>{
 let entered!:()=>void,release!:()=>void,shares=0,signal:AbortSignal|undefined;const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 const f=await fixture(t,{exportCloud:async(_expected,ready,received)=>{signal=received;entered();await waiting;if(!await ready())return 'cancelled';shares++;return 'shared';}});
 f.state.credentials=true;await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);await f.controller.refresh();
 const pending=f.controller.exportData();await started;
 if(change==='account')f.state.summary={...f.state.summary,user:{...f.state.summary.user,id:'account-2'}};
 if(change==='generation'){const owner=await f.runtime.sync.status('pet-1');await f.runtime.sync.detach({generation:owner.generation!,accountId:owner.accountId!,confirmedThrough:owner.pendingThrough});}
 if(change==='dispose')f.controller.stop();if(change==='offline')f.controller.setOnline(false);
 const before=await localTables(f.runtime);release();assert.equal(await pending,'cancelled');assert.equal(shares,0);assert.deepEqual(await localTables(f.runtime),before);
 if(change==='dispose'||change==='offline')assert.equal(signal?.aborted,true);
 assert.equal(f.state.signOutCalls,0);
});

for(const fault of [new Error('Private file path must not escape'),new CloudApiError('network'),new CloudApiError('server-error',503),new CloudApiError('rate-limited',429)])test(`export ${fault.message} failure stays scoped to the export and preserves pending work`,async t=>{
 const f=await fixture(t,{exportCloud:async()=>{throw fault;}});f.state.credentials=true;f.state.summary.cloud={canSync:true,canExport:true};await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);f.controller.setActive(true);await f.controller.refresh();
 const before=await localTables(f.runtime);assert.equal(await f.controller.exportData(),'error');assert.equal(f.controller.read().problem,'export-failed');assert.equal(f.controller.read().account!.user.id,'account-1');assert.equal(f.controller.read().exporting,false);assert.deepEqual(await localTables(f.runtime),before);assert.equal(f.timers.filter(task=>!task.cancelled).length,1);
});

test('anonymous and offline accounts cannot dispatch a cloud export',async t=>{
 let calls=0;const f=await fixture(t,{exportCloud:async()=>{calls++;return 'shared';}});await f.runtime.storage.appendEvents([event]);await f.controller.refresh();const before=await localTables(f.runtime);
 assert.equal(await f.controller.exportData(),'error');assert.equal(f.controller.read().problem,'auth-required');f.state.credentials=true;await f.controller.refresh();f.controller.setOnline(false);assert.equal(await f.controller.exportData(),'error');assert.equal(f.controller.read().problem,'network');assert.equal(calls,0);assert.deepEqual(await localTables(f.runtime),before);
});

test('leaving the account screen cancels an export still queued behind refresh',async t=>{
 let calls=0,entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 const f=await fixture(t,{exportCloud:async()=>{calls++;return 'shared';}});f.state.credentials=true;await f.controller.refresh();const before=await localTables(f.runtime),account=f.api.account;
 f.api.account=async()=>{entered();await waiting;return account();};
 const refresh=f.controller.refresh();await started;const download=f.controller.exportData();f.controller.cancelExport();release();await refresh;
 assert.equal(await download,'cancelled');assert.equal(calls,0);assert.equal(f.controller.read().exporting,false);assert.deepEqual(await localTables(f.runtime),before);
});


test('required account checkpoint precedes credentials and blocks sign-in/sign-out on backup failure',async t=>{
 let failed=true,calls=0;
 const f=await fixture(t,{beforeChange:async(_sql,reason)=>{if(reason==='account-change'){calls++;if(failed)throw new Error('Backup unavailable');}}});
 await f.runtime.storage.appendEvents([event]);
 await f.controller.refresh();
 assert.equal(await f.controller.requestEmail('person@example.com'),'ok');
 assert.equal(await f.controller.verifyEmail('person@example.com','123456'),'error');
 assert.equal(f.state.verifications,0);assert.equal(f.state.credentials,false);
 assert.equal(await f.controller.signInSocial('google'),'error');assert.equal(f.state.credentials,false);
 failed=false;
 assert.equal(await f.controller.verifyEmail('person@example.com','123456'),'ok');assert.equal(f.state.credentials,true);
 failed=true;
 assert.equal(await f.controller.signOut({confirmPending:true}),'error');
 assert.equal(f.state.signOutCalls,0);assert.equal(f.state.credentials,true);
 assert.deepEqual(await f.runtime.storage.loadEvents(),[event]);
 failed=false;
 assert.equal(await f.controller.signOut({confirmPending:true}),'ok');assert.equal(f.state.signOutCalls,1);
 assert.ok(calls>=5);
});

function deletionFixture(){
 const state={stale:false,checks:0,codes:0,verifications:0,removals:0,lost:false,manual:false};
 const api:AccountDeletionApi={check:async()=>{state.checks++;if(state.stale)throw new AccountDeletionError('reauth');},requestCode:async()=>{state.codes++;},verify:async(_id,code)=>{state.verifications++;if(code!=='123456')throw new AccountDeletionError('code');state.stale=false;},remove:async(_id,before)=>{await before();state.removals++;if(state.lost)throw new AccountDeletionError('unconfirmed');return {appleManual:state.manual};}};
 return {deletion:api,state};
}
test('native deletion needs a current explicit confirmation and retains all populated local history',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;await f.controller.refresh();
 const events=Array.from({length:1000},(_,i)=>({...event,id:'local-'+i,at:100+i}));await f.runtime.storage.appendEvents(events);await f.controller.enableCloud({});
 const before=await f.runtime.storage.loadEvents();await f.controller.prepareDeletion('account-1');const confirmation=f.controller.read().deletion!;
 assert.equal(d.state.removals,0);await f.controller.cancelDeletion();assert.equal(await f.controller.confirmDeletion(confirmation),'cancelled');assert.equal(d.state.removals,0);
 await f.controller.prepareDeletion('account-1');const fresh=f.controller.read().deletion!;
 assert.deepEqual(await Promise.all([f.controller.confirmDeletion(fresh),f.controller.confirmDeletion(fresh)]),['ok','cancelled']);
 assert.equal(d.state.removals,1);assert.equal(f.controller.read().deleted,'done');assert.equal(f.controller.read().account,null);assert.equal((await f.runtime.sync.status(f.runtime.petId)).accountId,null);assert.deepEqual(await f.runtime.storage.loadEvents(),before);assert.equal(f.state.pushCalls,0);assert.equal(await f.runtime.database.read(sql=>sql.getFirstAsync("SELECT value FROM metadata WHERE key='cloud_account_deletion'")),null);
});
test('native stale-auth deletion verifies the original account and requires a new confirmation',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;await f.controller.refresh();d.state.stale=true;
 await f.controller.prepareDeletion();assert.equal(f.controller.read().deletion!.stage,'verify');await f.controller.requestDeletionCode();assert.equal(d.state.codes,1);
 await f.controller.verifyDeletionCode('000000');assert.equal(f.controller.read().problem,'invalid-code');assert.equal(f.controller.read().deletion!.stage,'verify');
 await f.controller.verifyDeletionCode('123456');assert.equal(f.controller.read().deletion!.stage,'confirm');assert.equal(d.state.removals,0);
 await f.controller.cancelDeletion();assert.equal(f.controller.read().deletion,null);assert.equal(d.state.removals,0);
});
test('an interrupted native deletion persists across controller recreation and fences every ordinary account action',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;await f.controller.refresh();await f.runtime.storage.appendEvents([event]);await f.controller.enableCloud({});const before=await f.runtime.storage.loadEvents(),owner=await f.runtime.sync.status(f.runtime.petId);
 d.state.lost=true;await f.controller.prepareDeletion();await f.controller.confirmDeletion(f.controller.read().deletion!);assert.equal(f.controller.read().deletion!.stage,'unconfirmed');assert.equal(d.state.removals,1);f.controller.stop();
 const next=controllerModule.createAccountController({runtime:f.runtime,api:f.api,identity:f.identity,deletion:d.deletion,subscribeLocalWrites:()=>()=>{},changed:()=>{}});t.after(()=>next.stop());
 f.api.account=async()=>{throw new Error('No account refresh during uncertain deletion');};await next.refresh();assert.equal(next.read().deletion!.accountId,'account-1');
 for(const request of [()=>next.requestEmail('new@example.invalid'),()=>next.signInSocial('google'),()=>next.enableCloud({}),()=>next.signOut({confirmPending:true}),()=>next.connectProvider('google')])assert.equal(await request(),'error');
 assert.deepEqual(await f.runtime.storage.loadEvents(),before);assert.equal((await f.runtime.sync.status(f.runtime.petId)).generation,owner.generation);assert.equal(f.state.requested.length,0);assert.equal(f.state.signOutCalls,0);
 const check=d.deletion.check;d.deletion.check=async()=>{throw new AccountDeletionError('mismatch');};await next.prepareDeletion();assert.equal(next.read().problem,'deletion-unconfirmed');d.deletion.check=check;
 d.state.lost=false;d.state.stale=true;await next.prepareDeletion();await next.requestDeletionCode();await next.verifyDeletionCode('123456');assert.equal(d.state.removals,1);await next.cancelDeletion();assert.equal(next.read().deletion!.stage,'unconfirmed');assert.equal(d.state.removals,1);
});
test('failed durable deletion storage and a changed local owner prevent native DELETE dispatch',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;await f.controller.refresh();await f.controller.prepareDeletion();
 const write=f.runtime.database.write;f.runtime.database.write=async()=>{throw new Error('Storage unavailable');};
 assert.equal(await f.controller.confirmDeletion(f.controller.read().deletion!),'error');assert.equal(d.state.removals,0);f.runtime.database.write=write;
 await f.controller.cancelDeletion();await f.controller.prepareDeletion();await f.runtime.sync.prepareAssociation({accountId:'other',localPetId:f.runtime.petId,deviceId:f.runtime.deviceId,enrollment:{operationId:'other-owner',deviceId:f.runtime.deviceId,localPetId:f.runtime.petId,name:'Other'}});
 assert.equal(await f.controller.confirmDeletion(f.controller.read().deletion!),'error');assert.equal(d.state.removals,0);
});
test('confirmed native deletion resumes local cleanup after restart without another DELETE',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;await f.controller.refresh();await f.runtime.storage.appendEvents([event]);await f.controller.enableCloud({});d.state.manual=true;await f.controller.prepareDeletion();f.state.storageFails=true;
 assert.equal(await f.controller.confirmDeletion(f.controller.read().deletion!),'error');assert.equal(d.state.removals,1);assert.equal(f.controller.read().deletion!.stage,'confirmed');f.controller.stop();f.state.storageFails=false;
 const next=controllerModule.createAccountController({runtime:f.runtime,api:f.api,identity:f.identity,deletion:d.deletion,subscribeLocalWrites:()=>()=>{},changed:()=>{}});t.after(()=>next.stop());await next.refresh();await next.prepareDeletion();
 assert.equal(d.state.removals,1);assert.equal(next.read().deleted,'apple-manual');assert.deepEqual(await f.runtime.storage.loadEvents(),[event]);
});

test('acknowledged deletion detaches an active queue including widget work saved while the reply is pending',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;
 await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);await f.controller.refresh();
 assert.equal((await f.runtime.sync.status(f.runtime.petId)).state,'active');
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
 const remove=d.deletion.remove;d.deletion.remove=async(id,before)=>{const reply=await remove(id,before);entered();await waiting;return reply;};
 await f.controller.prepareDeletion();const request=f.controller.confirmDeletion(f.controller.read().deletion!);await started;
 const widget={...event,id:'evt_during_deletion',at:200,source:'widget' as const};await f.runtime.storage.appendEvents([widget]);
 const before=await f.runtime.storage.loadEvents(),history=await f.runtime.database.read(sql=>sql.getAllAsync('SELECT * FROM local_revisions ORDER BY sequence'));release();assert.equal(await request,'ok');
 assert.deepEqual(await f.runtime.storage.loadEvents(),before);assert.equal((await f.runtime.sync.status(f.runtime.petId)).state,'local');
 assert.deepEqual(await f.runtime.database.read(sql=>sql.getAllAsync('SELECT * FROM local_revisions ORDER BY sequence')),history);
 assert.equal(f.controller.read().deleted,'done');assert.equal(f.state.signOutCalls,1);assert.equal(f.state.pushCalls,0);assert.equal(d.state.removals,1);
 assert.equal(await f.runtime.database.read(sql=>sql.getFirstAsync("SELECT value FROM metadata WHERE key='cloud_account_deletion'")),null);
});

test('a concurrent local write keeps confirmed deletion fenced until restart can finish detaching without another DELETE',async t=>{
 const d=deletionFixture(),f=await fixture(t,{deletion:d.deletion});f.state.credentials=true;
 await enrollLocal(f.runtime);await f.runtime.storage.appendEvents([event]);await f.controller.refresh();
 const owner=await f.runtime.sync.status(f.runtime.petId),detach=f.runtime.sync.detach;
 const widget={...event,id:'evt_after_deletion_snapshot',at:200,source:'widget' as const};
 f.runtime.sync.detach=async input=>{await f.runtime.storage.appendEvents([widget]);return detach(input);};
 await f.controller.prepareDeletion();assert.equal(await f.controller.confirmDeletion(f.controller.read().deletion!),'error');
 const before=await f.runtime.storage.loadEvents(),status=await f.runtime.sync.status(f.runtime.petId),history=await f.runtime.database.read(sql=>sql.getAllAsync('SELECT * FROM local_revisions ORDER BY sequence'));
 assert.equal(status.generation,owner.generation);assert.ok(status.pending>owner.pending);assert.equal(f.state.signOutCalls,0);
 assert.equal(f.controller.read().deleted,undefined);assert.equal(f.controller.read().deletion!.stage,'confirmed');assert.equal(f.controller.read().problem,'deletion-unconfirmed');
 const saved=await f.runtime.database.read(sql=>sql.getFirstAsync<{value:string}>("SELECT value FROM metadata WHERE key='cloud_account_deletion'"));assert.equal(JSON.parse(saved!.value).stage,'confirmed');
 f.runtime.sync.detach=detach;f.controller.stop();
 const next=controllerModule.createAccountController({runtime:f.runtime,api:f.api,identity:f.identity,deletion:d.deletion,subscribeLocalWrites:()=>()=>{},changed:()=>{}});t.after(()=>next.stop());
 await next.refresh();assert.equal(await next.prepareDeletion(),'ok');
 assert.equal(next.read().deleted,'done');assert.equal((await f.runtime.sync.status(f.runtime.petId)).state,'local');
 assert.deepEqual(await f.runtime.storage.loadEvents(),before);assert.equal(d.state.removals,1);assert.equal(f.state.pushCalls,0);assert.equal(f.state.signOutCalls,1);
 assert.deepEqual(await f.runtime.database.read(sql=>sql.getAllAsync('SELECT * FROM local_revisions ORDER BY sequence')),history);
 assert.equal(await f.runtime.database.read(sql=>sql.getFirstAsync("SELECT value FROM metadata WHERE key='cloud_account_deletion'")),null);
});

for(const status of [400,409] as const)test(`a rejected ${status} upload preserves the signed-in queue and reports sync diagnostics even if logging fails`,async t=>{
 const diagnostics:CloudDiagnosticInput[]=[];
 const {controller,runtime,state,api,timers}=await fixture(t,{diagnose:input=>{diagnostics.push(input);throw new Error('Diagnostic storage unavailable');}});
 state.credentials=true;state.linkedAccounts=[{userId:state.summary.user.id,providerId:'google'}];
 await enrollLocal(runtime);
 await runtime.storage.appendEvents(Array.from({length:75},(_,index)=>({...event,id:'evt_fixture_'+index,at:1000+index,source:'widget' as const})));
 const pending=(await runtime.sync.status(runtime.petId)).pending;
 api.push=async()=>{throw new CloudApiError(status===400?'invalid-request':'conflict',status);};
 controller.setActive(true);await controller.refresh();await fireTimer(timers);
 const snapshot=controller.read();
 assert.equal(snapshot.account?.user.id,state.summary.user.id);assert.deepEqual(snapshot.linkedProviders,['google']);
 assert.equal(snapshot.sync?.pending,pending);assert.equal((await runtime.storage.loadEvents()).length,75);assert.equal(state.signOutCalls,0);
 assert.equal(accountStatus(snapshot),'paused');assert.equal(accountProblemKey(snapshot.problem),'account.error.sync');
 assert.equal(accountProblemKey('sign-in-failed'),'account.error.signIn');
 assert.equal(snapshot.run?.state,'error');
 assert.deepEqual(diagnostics.at(-1),{event:'sync',result:'error',state:'error',category:status===400?'invalid-request':'conflict',pending,blocked:0});
 assert.ok(!JSON.stringify(diagnostics).includes('person@example.com'));
});

for(const cloud of [{id:'pet_unrelated',name:'Biscuit'},{id:'pet-1',name:'Maple'}])test(`named comparison still needs explicit confirmation for ${cloud.id}/${cloud.name}`,async t=>{
 const f=await fixture(t);f.state.credentials=true;await f.runtime.storage.savePuppyName('Biscuit');
 await f.runtime.storage.appendEvents(Array.from({length:120},(_,i)=>({...event,id:'evt_artificial_'+i,at:1000+i})));
 f.state.summary.pets=[{...cloud,eventCount:95}];await f.controller.refresh();
 assert.deepEqual(f.controller.read().local,{name:'Biscuit',eventCount:120,lastActivityAt:1119});
 const before=await localTables(f.runtime);
 assert.equal(await f.controller.enableCloud({expectedAccountId:'account-1'}),'confirmation-required');
 assert.deepEqual(await localTables(f.runtime),before);assert.deepEqual([f.state.enrollCalls,f.state.pushCalls,f.state.pullCalls],[0,0,0]);
 assert.equal(await f.controller.enableCloud({confirmedPetId:cloud.id,expectedAccountId:'account-1'}),'ok');
 assert.equal((await f.runtime.sync.enrollmentState())!.request.confirmedPetId,cloud.id);
 assert.deepEqual(await f.runtime.storage.loadEvents(),Array.from({length:120},(_,i)=>({...event,id:'evt_artificial_'+i,at:1000+i})).reverse());
});

test('a named-history confirmation cannot attach a newly authenticated account or a changed cloud puppy',async t=>{
 const f=await fixture(t);f.state.credentials=true;await f.runtime.storage.appendEvents([event]);
 f.state.summary.pets=[{id:'pet_cloud_reviewed',name:'Biscuit',eventCount:7}];await f.controller.refresh();
 const before=await localTables(f.runtime);
 f.state.summary.user={id:'account-2',email:'other@example.invalid',name:'Other account'};
 assert.equal(await f.controller.enableCloud({expectedAccountId:'account-1',confirmedPetId:'pet_cloud_reviewed'}),'error');
 assert.equal(f.controller.read().problem,'account-mismatch');
 f.state.summary.user={id:'account-1',email:'person@example.com',name:'Person'};f.state.summary.pets=[{id:'pet_cloud_replaced',name:'Biscuit',eventCount:7}];
 assert.equal(await f.controller.enableCloud({expectedAccountId:'account-1',confirmedPetId:'pet_cloud_reviewed'}),'confirmation-required');
 assert.deepEqual(await localTables(f.runtime),before);assert.deepEqual([f.state.enrollCalls,f.state.pushCalls,f.state.pullCalls],[0,0,0]);
});

test('first-launch named confirmation revalidates identity before replacing a paused restore',async t=>{
 const {controller,runtime,state,api,timers}=await fixture(t,{pristine:true});state.credentials=true;
 state.summary.pets=[{id:'pet_cloud_reviewed',name:'Basil',eventCount:0}];await controller.refresh();
 api.enroll=async()=>{state.enrollCalls++;return {petId:'pet_cloud_reviewed'};};
 api.pull=async after=>{state.pullCalls++;await runtime.storage.appendEvents([event]);return {changes:[],cursor:after,hasMore:false};};
 await controller.enableCloud({confirmedPetId:'pet_cloud_reviewed',mode:'restore'});controller.setActive(true);await controller.refresh();
 const task=timers.find(timer=>!timer.cancelled)!;task.cancelled=true;task.fn();await tick();
 assert.equal(controller.read().problem,'confirmation-required');controller.setActive(false);await tick();
 const status=await runtime.sync.status(runtime.petId),before=await localTables(runtime);
 const confirmation={mode:'combine' as const,expectedAccountId:'account-1',confirmedPetId:'pet_cloud_reviewed',confirmedThrough:status.pendingThrough};
 state.summary.user={id:'account-2',email:'other@example.invalid',name:'Other account'};
 assert.equal(await controller.enableCloud(confirmation),'error');assert.equal(controller.read().problem,'account-mismatch');assert.deepEqual(await localTables(runtime),before);
 state.summary.user={id:'account-1',email:'person@example.com',name:'Person'};state.summary.pets=[{id:'pet_cloud_replaced',name:'Basil',eventCount:0}];
 assert.equal(await controller.enableCloud(confirmation),'confirmation-required');assert.deepEqual(await localTables(runtime),before);
 assert.deepEqual([state.enrollCalls,state.pushCalls,state.pullCalls],[1,0,1]);
 state.summary.pets=[{id:'pet_cloud_reviewed',name:'Basil',eventCount:0}];
 // A paused restore keeps later writes locally without an outbox; combining must retain them.
 const newer={...event,id:'evt_after_confirmation',at:101};await runtime.storage.appendEvents([newer]);
 assert.equal(await controller.enableCloud(confirmation),'ok');assert.deepEqual(await runtime.storage.loadEvents(),[newer,event]);
 assert.equal((await runtime.sync.enrollmentState())!.request.confirmedPetId,'pet_cloud_reviewed');
 assert.notEqual((await runtime.sync.status(runtime.petId)).generation,status.generation);
 assert.deepEqual([state.enrollCalls,state.pushCalls,state.pullCalls],[1,0,1]);
});
